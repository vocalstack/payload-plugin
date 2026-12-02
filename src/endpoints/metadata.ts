import type { CollectionAfterChangeHook, CollectionSlug, Endpoint, Payload, PayloadRequest, Where } from 'payload'

import { after } from 'next/server.js'
import { createLocalReq } from 'payload'

import type { AudioFieldConfig, MetadataSyncResult, VocalStackFieldData, VocalStackPluginOptions } from '../types.js'

import { DEFAULT_API_URL, VocalStackAPI } from '../api.js'
import { desiredFor, ensureFields, OWN_SAVE, placesOf, pushMetadata, registryOf, syncable, syncsMetadata } from '../metadata.js'
import { resolveAPIKey } from '../settings.js'
import { apiError, canUpdate, locate } from './transcribe.js'

const json = (body: unknown, status = 200) => Response.json(body, { status })

type At = { field?: string; id: number | string; row?: string }

/** Documents one sync call takes; a long selection is sent in batches. */
export const SYNC_BATCH = 25

/**
 * Bring one transcription's metadata and tags in VocalStack up to its document, saving what was sent
 * on the field. `synced` when anything was sent, `unchanged` when VocalStack already had it.
 */
async function syncOne(
  req: PayloadRequest,
  api: VocalStackAPI,
  collection: CollectionSlug,
  options: VocalStackPluginOptions,
  rowFields: AudioFieldConfig[],
  at: At,
  force: boolean,
): Promise<'none' | 'synced' | 'unchanged'> {
  const target = await locate(req, collection, options, rowFields, 'admin', at)
  if (target instanceof Response || !syncable(target.data)) return 'none'
  const transcriptionId = target.data.transcriptionId as string
  const desired = await desiredFor(options, target, req)
  if (!desired) return 'none'
  await ensureFields(api, options)
  const { changed, sync } = await pushMetadata(api, transcriptionId, desired, target.data.metadataSync, { force })
  if (changed) {
    // Kept only while the field still holds that transcription (a new one may have been started meanwhile).
    await target.save((current: VocalStackFieldData) => (current.transcriptionId === transcriptionId ? { metadataSync: sync } : {}))
  }
  if (sync.error) throw new Error(sync.error)
  return changed ? 'synced' : 'unchanged'
}

/** Syncs running or asked for again, by transcription place. */
const running = new Map<string, { again: boolean }>()

function syncLater(payload: Payload, collection: CollectionSlug, options: VocalStackPluginOptions, rowFields: AudioFieldConfig[], at: At) {
  const key = `${collection}:${at.id}:${at.row ?? ''}`
  const now = running.get(key)
  if (now) {
    now.again = true
    return
  }
  const state = { again: false }
  running.set(key, state)
  const work = async () => {
    do {
      state.again = false
      const req = await createLocalReq({}, payload)
      const apiKey = await resolveAPIKey(req, options)
      if (!apiKey) return
      await syncOne(req, new VocalStackAPI(apiKey, options.apiURL ?? DEFAULT_API_URL), collection, options, rowFields, at, false)
    } while (state.again)
  }
  const run = () =>
    work()
      .catch((err) => payload.logger.warn({ err, msg: `VocalStack: could not update the metadata of ${key}` }))
      .finally(() => running.delete(key))
  try {
    // On a request: after the response, kept alive until done.
    after(run)
  } catch {
    void run()
  }
}

/**
 * A document saved with transcriptions on it: their metadata and tags are brought up to date in
 * VocalStack after the response (nothing is sent when nothing changed). The plugin's own saves are skipped.
 */
export const metadataAfterChange =
  (options: VocalStackPluginOptions, rowFields: AudioFieldConfig[], isUpload: boolean): CollectionAfterChangeHook =>
  ({ collection, context, doc, req }) => {
    if (context?.[OWN_SAVE] || !doc?.id || !syncsMetadata(options)) return doc
    for (const place of placesOf(collection.slug, doc, isUpload, rowFields)) {
      if (syncable(place.data)) syncLater(req.payload, collection.slug, options, rowFields, { field: place.field, id: place.id, row: place.row?.id ?? undefined })
    }
    return doc
  }

async function syncDocs(
  req: PayloadRequest,
  api: VocalStackAPI,
  collection: CollectionSlug,
  options: VocalStackPluginOptions,
  rowFields: AudioFieldConfig[],
  isUpload: boolean,
  docs: Record<string, unknown>[],
  force: boolean,
  result: MetadataSyncResult,
) {
  for (const doc of docs) {
    for (const place of placesOf(collection, doc, isUpload, rowFields)) {
      if (!syncable(place.data)) continue
      const at = { field: place.field, id: place.id, row: place.row?.id ?? undefined }
      try {
        const done = await syncOne(req, api, collection, options, rowFields, at, force)
        if (done === 'synced') result.synced++
        else if (done === 'unchanged') result.unchanged++
      } catch (err) {
        result.failed.push({ collection, error: err instanceof Error ? err.message : String(err), id: place.id, ...(at.row ? { row: at.row } : {}) })
      }
    }
  }
}

/** Documents of a collection that hold a transcription. */
const transcribedWhere = (isUpload: boolean, rowFields: AudioFieldConfig[]): Where => ({
  or: [
    ...(isUpload ? [{ 'vocalstack.transcriptionId': { exists: true } }] : []),
    ...rowFields.map((f) => ({ [`${f.field}.vocalstack.transcriptionId`]: { exists: true } })),
  ],
})

/**
 * Push metadata and tags for every transcribed document, for sites that transcribed before mapping them
 * (or changed the mapping). Run it from a script (`getPayload`) or a job. `force` sends everything again,
 * even what the last sync already sent.
 */
export async function syncMetadata(
  payload: Payload,
  opts: { collections?: CollectionSlug[]; force?: boolean; onProgress?: (result: MetadataSyncResult, collection: CollectionSlug) => void } = {},
): Promise<MetadataSyncResult> {
  const registry = registryOf(payload)
  if (!registry) throw new Error('syncMetadata: the VocalStack plugin is not in this Payload config.')
  const { options } = registry
  const result: MetadataSyncResult = { failed: [], synced: 0, unchanged: 0 }
  if (!syncsMetadata(options)) return result
  const req = await createLocalReq({}, payload)
  const apiKey = await resolveAPIKey(req, options)
  if (!apiKey) throw new Error('syncMetadata: VocalStack is not connected.')
  const api = new VocalStackAPI(apiKey, options.apiURL ?? DEFAULT_API_URL)
  for (const [collection, { isUpload, rowFields }] of Object.entries(registry.collections)) {
    if (opts.collections && !opts.collections.includes(collection as CollectionSlug)) continue
    for (let page = 1; ; page++) {
      const found = await payload.find({ collection: collection as CollectionSlug, depth: 0, limit: 50, overrideAccess: true, page, req, sort: 'id', where: transcribedWhere(isUpload, rowFields) })
      await syncDocs(req, api, collection as CollectionSlug, options, rowFields, isUpload, found.docs as Record<string, unknown>[], Boolean(opts.force), result)
      opts.onProgress?.(result, collection as CollectionSlug)
      if (!found.hasNextPage) break
    }
  }
  return result
}

/**
 * POST /api/<collection>/vocalstack/sync-metadata { ids, force? }: pushes the metadata and tags of
 * those documents' transcriptions, at most SYNC_BATCH documents per call.
 */
export function metadataEndpoints(collection: CollectionSlug, options: VocalStackPluginOptions, rowFields: AudioFieldConfig[], isUpload: boolean): Endpoint[] {
  return [
    {
      method: 'post',
      path: '/vocalstack/sync-metadata',
      handler: async (req) => {
        if (!req.user) return json({ error: 'Sign in first.' }, 401)
        if (options.access && !(await options.access({ req }))) return json({ error: 'You may not change these transcriptions.' }, 403)
        const body = (await req.json?.().catch(() => ({}))) as { force?: unknown; ids?: unknown }
        const ids = Array.isArray(body?.ids) ? body.ids.filter((id): id is number | string => typeof id === 'string' || typeof id === 'number') : []
        if (!ids.length) return json({ error: 'Choose what to sync.' }, 400)
        if (ids.length > SYNC_BATCH) return json({ error: `At most ${SYNC_BATCH} at a time.` }, 400)
        const apiKey = await resolveAPIKey(req, options)
        if (!apiKey) return json({ code: 'not_connected', error: 'Connect VocalStack first.' }, 409)
        const api = new VocalStackAPI(apiKey, options.apiURL ?? DEFAULT_API_URL)
        const result: MetadataSyncResult = { failed: [], synced: 0, unchanged: 0 }
        try {
          for (const id of ids) {
            if (!(await canUpdate(req, collection, id))) {
              result.failed.push({ collection, error: 'You may not change this.', id })
              continue
            }
            const doc = (await req.payload.findByID({ id, collection, depth: 0, overrideAccess: true, req }).catch(() => null)) as null | Record<string, unknown>
            if (doc) await syncDocs(req, api, collection, options, rowFields, isUpload, [doc], body.force === true, result)
          }
        } catch (err) {
          return apiError(err)
        }
        return json(result)
      },
    },
  ]
}
