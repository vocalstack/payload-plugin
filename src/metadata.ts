import type { CollectionSlug, Payload, PayloadRequest } from 'payload'

import { createHash } from 'node:crypto'

import type { ArrayRow, AudioFieldConfig, MetadataArgs, MetadataPatch, MetadataSync, VocalStackFieldData, VocalStackPluginOptions } from './types.js'

import { type MetadataBody, VocalStackAPI, VocalStackAPIError } from './api.js'

/** What a transcription should carry in VocalStack, from its document. */
export type Desired = { metadata: MetadataBody; tags: string[] }

/** A transcription's place: the upload document itself, or one row of an array field. */
export type Place = { collection: CollectionSlug; doc: Record<string, unknown>; field?: string; id: number | string; row?: ArrayRow }

/** The tag name rule VocalStack applies. */
const TAG_MAX = 40

/** `<collection>:<id>`, or `<collection>:<id>:<row id>` for an audio row: unique in the site, so in the workspace too. */
export const defaultExternalId = (place: Pick<Place, 'collection' | 'id' | 'row'>) =>
  place.row?.id ? `${place.collection}:${place.id}:${place.row.id}` : `${place.collection}:${place.id}`

function clean(patch: MetadataPatch): MetadataBody {
  const out: MetadataBody = {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (key === 'custom') {
      if (!value || typeof value !== 'object') continue
      const custom: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined) custom[k] = v
      if (Object.keys(custom).length) out.custom = custom
      continue
    }
    out[key] = value instanceof Date ? value.toISOString() : value
  }
  return out
}

/** Names trimmed, one of each however it is cased, in the order given. */
export function tagNames(names: unknown): { names: string[]; refused: string[] } {
  const seen = new Set<string>()
  const out: string[] = []
  const refused: string[] = []
  for (const raw of Array.isArray(names) ? names : []) {
    if (typeof raw !== 'string') continue
    const name = raw.trim().replace(/\s+/g, ' ')
    if (!name) continue
    if (name.length > TAG_MAX) {
      refused.push(name)
      continue
    }
    if (seen.has(name.toLowerCase())) continue
    seen.add(name.toLowerCase())
    out.push(name)
  }
  return { names: out, refused }
}

/** Whether the site asked for anything in VocalStack beyond the transcript (the default `externalId` counts). */
export const syncsMetadata = (options: VocalStackPluginOptions) =>
  options.externalId !== false || Boolean(options.metadata || options.tags || options.externalURL || options.metadataFields?.length)

/** The metadata and tags the site wants on this transcription, from its options. */
export async function desiredFor(options: VocalStackPluginOptions, place: Place, req: PayloadRequest): Promise<Desired | undefined> {
  if (!syncsMetadata(options)) return undefined
  const args: MetadataArgs = { collection: place.collection, doc: place.doc, field: place.field, req, row: place.row }
  // A `metadata` that answers nothing opts this transcription out: no metadata, no externalId, no tags.
  const own = options.metadata ? await options.metadata(args) : {}
  if (own === undefined || own === null) return undefined
  const metadata: MetadataPatch = {}
  if (options.externalId !== false) {
    const id = options.externalId ? await options.externalId(args) : defaultExternalId(place)
    if (id !== undefined) metadata.externalId = id
  }
  if (options.externalURL) {
    const url = await options.externalURL(args)
    if (url !== undefined) metadata.externalUrl = url
  }
  const merged = clean({ ...metadata, ...own, custom: own.custom })
  return { metadata: merged, tags: tagNames(options.tags ? await options.tags(args) : []).names }
}

/** Keys sorted all the way down, so equal metadata always hashes the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]))
  return value
}

export const hashOf = (metadata: MetadataBody) => createHash('sha256').update(JSON.stringify(canonical(metadata))).digest('hex').slice(0, 32)

const hasMetadata = (m: MetadataBody | undefined) => Boolean(m && Object.keys(m).length)

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** VocalStack refused the externalId: another transcription of the workspace has it. */
const takenId = (err: unknown) => err instanceof VocalStackAPIError && err.status === 409 && /externalid/i.test(err.message)

/** VocalStack refused the metadata itself (a value of the wrong type, a key that may not make fields), not the transcription. */
const refusedMetadata = (err: unknown) => err instanceof VocalStackAPIError && (err.status === 400 || err.status === 403 || err.status === 409 || err.status === 422)

/** Workspace fields made or set once per key, per server. */
const fieldsReady = new Map<string, Promise<void>>()

/** The `metadataFields` the site relies on: made when missing, their label and `public` set as given. */
export function ensureFields(api: VocalStackAPI, options: VocalStackPluginOptions): Promise<void> {
  const specs = options.metadataFields ?? []
  if (!specs.length) return Promise.resolve()
  const key = api.keyId
  let ready = fieldsReady.get(key)
  if (!ready) {
    ready = (async () => {
      const fields = await api.metadataFields()
      for (const spec of specs) {
        const found = fields.find((f) => f.key.toLowerCase() === spec.key.toLowerCase())
        if (!found) {
          await api.createMetadataField({ key: spec.key, label: spec.label, options: spec.options, public: spec.public ?? false, type: spec.type })
          continue
        }
        const patch: { label?: string; public?: boolean } = {}
        if (!found.system && spec.label && found.label !== spec.label) patch.label = spec.label
        if (spec.public !== undefined && found.public !== spec.public) patch.public = spec.public
        if (Object.keys(patch).length) await api.updateMetadataField(found.id, patch)
      }
    })()
    fieldsReady.set(key, ready)
    ready.catch(() => fieldsReady.delete(key))
  }
  return ready
}

/** Forget which workspaces have their fields (tests). */
export const forgetFields = () => fieldsReady.clear()

/**
 * Make a transcription with its metadata. Metadata never stops a transcription: when VocalStack refuses it,
 * the transcription is made without it (and the reason kept, for the next save to try again). An `externalId`
 * still held by the place's earlier transcription (it is being transcribed again) is taken off that one first.
 */
export async function createWithMetadata<T>(
  api: VocalStackAPI,
  desired: Desired | undefined,
  previous: null | string | undefined,
  create: (metadata: MetadataBody | undefined, attempt: number) => Promise<T>,
): Promise<{ error?: string; metadata?: MetadataBody; tx: T }> {
  const metadata = desired?.metadata
  if (!hasMetadata(metadata)) return { tx: await create(undefined, 0) }
  try {
    return { metadata, tx: await create(metadata, 0) }
  } catch (err) {
    if (takenId(err) && previous) {
      const freed = await api.updateMetadata(previous, { externalId: null }).then(
        () => true,
        () => false,
      )
      if (freed) {
        try {
          return { metadata, tx: await create(metadata, 1) }
        } catch (again) {
          if (!refusedMetadata(again)) throw again
          err = again
        }
      }
    }
    if (!refusedMetadata(err)) throw err
    return { error: errorText(err), tx: await create(undefined, 2) }
  }
}

/** Tags the plugin should add and take off, against what it put on before. */
function tagChanges(want: string[], had: string[], force: boolean) {
  const lower = (list: string[]) => new Set(list.map((t) => t.toLowerCase()))
  const wanted = lower(want)
  const before = lower(had)
  return { add: want.filter((t) => force || !before.has(t.toLowerCase())), remove: had.filter((t) => !wanted.has(t.toLowerCase())) }
}

/**
 * Bring a transcription's metadata and tags in VocalStack up to what its document says. Sends nothing
 * when the last sync already sent the same (unless `force`). Answers the sync to save on the field, or
 * `undefined` when there is nothing to save.
 */
export async function pushMetadata(
  api: VocalStackAPI,
  transcriptionId: string,
  desired: Desired,
  before: MetadataSync | null | undefined,
  opts: { force?: boolean; metadata?: { error?: string; sent?: MetadataBody } } = {},
): Promise<{ changed: boolean; sync: MetadataSync }> {
  const prev = before?.transcriptionId === transcriptionId ? before : undefined
  const hash = hashOf(desired.metadata)
  const errors: string[] = []
  let sentHash = prev?.hash ?? null
  let changed = false

  if (opts.metadata) {
    // Sent with the new transcription.
    sentHash = opts.metadata.sent ? hashOf(opts.metadata.sent) : null
    if (opts.metadata.error) errors.push(opts.metadata.error)
  } else if (opts.force || sentHash !== hash) {
    if (hasMetadata(desired.metadata)) {
      try {
        await api.updateMetadata(transcriptionId, desired.metadata)
        sentHash = hash
        changed = true
      } catch (err) {
        if (!takenId(err) && !refusedMetadata(err)) throw err
        sentHash = null
        errors.push(errorText(err))
      }
    } else sentHash = hash
  }

  let tags = prev?.tags ?? []
  const { add, remove } = tagChanges(desired.tags, tags, Boolean(opts.force))
  if (add.length || remove.length) {
    try {
      await api.tagTranscription(transcriptionId, add, remove)
      tags = desired.tags
      changed = true
    } catch (err) {
      if (!(err instanceof VocalStackAPIError) || err.status >= 500 || err.status === 401) throw err
      errors.push(errorText(err))
    }
  }

  const error = errors.join(' ') || null
  const same = prev && prev.hash === sentHash && (prev.error ?? null) === error && prev.tags.join('\n') === tags.join('\n')
  const sync: MetadataSync = { at: same ? prev.at : new Date().toISOString(), error, hash: sentHash, tags, transcriptionId }
  return { changed: changed || !same, sync }
}

/** Every transcription a document holds: the upload itself, and each audio row. */
export function placesOf(collection: CollectionSlug, doc: Record<string, unknown>, isUpload: boolean, rowFields: AudioFieldConfig[]): (Place & { data: VocalStackFieldData })[] {
  const out: (Place & { data: VocalStackFieldData })[] = []
  const id = doc.id as number | string
  const data = doc.vocalstack as null | undefined | VocalStackFieldData
  if (isUpload && data?.transcriptionId) out.push({ collection, data, doc, id })
  for (const config of rowFields) {
    for (const row of (doc[config.field] as ArrayRow[] | undefined) ?? []) {
      if (row?.id && row.vocalstack?.transcriptionId) out.push({ collection, data: row.vocalstack, doc, field: config.field, id, row })
    }
  }
  return out
}

/** Transcriptions that exist in VocalStack: started or finished (a failed start may have none). */
export const syncable = (data: VocalStackFieldData | null | undefined) => Boolean(data?.transcriptionId && (data.status === 'done' || data.status === 'processing'))

/** Set on the plugin's own saves, so they do not start a metadata sync. */
export const OWN_SAVE = 'vocalstackOwnSave'

/** What `syncMetadata` needs to know about the plugin's collections, kept on the Payload config. */
export type Registry = { collections: Record<string, { isUpload: boolean; rowFields: AudioFieldConfig[] }>; options: VocalStackPluginOptions }

export const registryOf = (payload: Payload): Registry | undefined => (payload.config.custom as undefined | { vocalstack?: Registry })?.vocalstack
