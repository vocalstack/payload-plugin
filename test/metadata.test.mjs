// Metadata and tags: sent when a transcription is made, again when the document changes, and only then,
// against a stand-in Payload (sermons with audio rows) and a stand-in VocalStack API.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'

import { bulkEndpoints } from '../dist/endpoints/bulk.js'
import { metadataEndpoints } from '../dist/endpoints/metadata.js'
import { defaultExternalId, forgetFields, tagNames } from '../dist/metadata.js'

const API = 'https://api.test'
const realFetch = globalThis.fetch
const reply = (body, status = 200) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, status })

let docs
let calls
let tags
let created
let held
let answers

const row = (id, filename, vocalstack) => ({ id, filename, type: 'file', ...(vocalstack ? { vocalstack } : {}) })

async function bodyOf(input, init) {
  const body = init?.body ?? (input instanceof Request ? await input.text() : undefined)
  if (body instanceof FormData) return JSON.parse(body.get('options'))
  return typeof body === 'string' && body ? JSON.parse(body) : undefined
}

beforeEach(() => {
  forgetFields()
  calls = []
  created = []
  tags = [{ id: 'tag-old', name: 'Old series' }]
  held = new Map()
  docs = {
    1: { id: 1, preacher: 'John Smith', series: 'Romans', title: 'Romans 8', date: '2024-03-10T12:00:00.000Z', attachments: [row('a', 'romans8.mp3')] },
    2: { id: 2, preacher: 'Ann Lee', series: 'Psalms', title: 'Psalm 23', date: '2024-04-01T12:00:00.000Z', attachments: [row('b', 'ps23.mp3', { status: 'done', transcript: 'The Lord', transcriptionId: 'tx-done' })] },
  }
  answers = {}
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const body = await bodyOf(input, init)
    calls.push({ body, method, path: url.pathname })
    const own = answers[`${method} ${url.pathname}`]
    if (own) return own({ body })
    if (method === 'POST' && url.pathname === '/v1/transcriptions') {
      const ext = body?.metadata?.externalId
      if (ext && held.has(ext)) return reply({ code: 'conflict', message: 'another transcription in this workspace has that externalId' }, 409)
      const id = `tx-${created.length + 1}`
      created.push({ id, metadata: body?.metadata })
      if (ext) held.set(ext, id)
      return reply({ id, job: { progress: { pct: 0 }, state: 'queued', transcriptionId: id }, name: 'x' }, 201)
    }
    const patch = url.pathname.match(/^\/v1\/transcriptions\/([^/]+)$/)
    if (method === 'PATCH' && patch) {
      if (body.metadata?.externalId === null) for (const [k, v] of held) if (v === patch[1]) held.delete(k)
      return reply({ id: patch[1], metadata: body.metadata, name: 'x' })
    }
    if (method === 'GET' && url.pathname === '/v1/tags') return reply({ tags })
    if (method === 'POST' && url.pathname === '/v1/tags') {
      const tag = { id: `tag-${tags.length + 1}`, name: body.name }
      tags.push(tag)
      return reply(tag, 201)
    }
    if (method === 'POST' && /^\/v1\/tags\/[^/]+\/transcriptions$/.test(url.pathname)) return reply({})
    if (method === 'GET' && url.pathname === '/v1/metadata-fields') return reply({ fields: [{ id: 'recordedAt', key: 'recordedAt', label: 'Recorded', position: 0, public: false, system: true, type: 'datetime' }] })
    if (method === 'POST' && url.pathname === '/v1/metadata-fields') return reply({ id: 'f1', ...body, position: 9, system: false }, 201)
    if (method === 'PATCH' && url.pathname.startsWith('/v1/metadata-fields/')) return reply({})
    return reply({ code: 'not_found', message: `no route for ${url.pathname}` }, 404)
  }
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const payload = {
  collections: { sermons: { config: { access: {} } } },
  config: { serverURL: 'https://cms.test' },
  findByID: async ({ id }) => structuredClone(docs[id]) ?? Promise.reject(new Error('not found')),
  logger: { warn: () => {} },
  update: async ({ id, data }) => void (docs[id] = { ...docs[id], ...structuredClone(data) }),
}

const rowFields = [
  {
    audioURL: ({ row }) => (row.filename ? `https://files.test/${row.filename}` : undefined),
    collection: 'sermons',
    condition: (r) => r.type === 'file',
    field: 'attachments',
  },
]

const options = {
  apiKey: 'vs_key',
  apiURL: API,
  externalURL: ({ doc }) => `https://church.test/sermons/${doc.id}`,
  metadata: ({ doc }) => ({ recordedAt: new Date(doc.date), custom: { preacher: doc.preacher, sermonSeries: doc.series } }),
  tags: ({ doc }) => [doc.series, 'Sermon', ' sermon '],
}

const request = (body) => ({
  headers: new Headers(),
  json: async () => body,
  origin: 'https://cms.test',
  payload,
  routeParams: {},
  searchParams: new URLSearchParams(),
  user: { id: 1 },
})

const run = async (opts, endpoints, path, body) => {
  const endpoint = endpoints(opts).find((e) => e.path === path)
  const res = await endpoint.handler(request(body))
  return { body: await res.json(), status: res.status }
}
const transcribe = (opts, ids) => run(opts, (o) => bulkEndpoints('sermons', o, rowFields, false), '/vocalstack/transcribe-many', { ids })
const sync = (opts, ids, force) => run(opts, (o) => metadataEndpoints('sermons', o, rowFields, false), '/vocalstack/sync-metadata', { force, ids })

const tagCalls = () => calls.filter((c) => c.path.startsWith('/v1/tags/') && c.method === 'POST').map((c) => `${c.path.split('/')[3]} ${c.body.add ? `+${c.body.add}` : `-${c.body.remove}`}`)

test('a new transcription is made with its metadata and tags, and what was sent is kept', async () => {
  const { body } = await transcribe(options, [1])
  assert.equal(body.started, 1)
  assert.deepEqual(created[0].metadata, {
    custom: { preacher: 'John Smith', sermonSeries: 'Romans' },
    externalId: 'sermons:1:a',
    externalUrl: 'https://church.test/sermons/1',
    recordedAt: '2024-03-10T12:00:00.000Z',
  })
  assert.deepEqual(tagCalls(), ['tag-2 +tx-1', 'tag-3 +tx-1'], 'one tag per name however it is cased, made when missing')
  assert.deepEqual(tags.map((t) => t.name), ['Old series', 'Romans', 'Sermon'])
  const saved = docs[1].attachments[0].vocalstack
  assert.equal(saved.transcriptionId, 'tx-1')
  assert.equal(saved.metadataSync.transcriptionId, 'tx-1')
  assert.deepEqual(saved.metadataSync.tags, ['Romans', 'Sermon'])
  assert.ok(saved.metadataSync.hash)
  assert.equal(saved.metadataSync.error, null)
  assert.equal(JSON.stringify(saved.metadataSync).includes('vs_key'), false, 'nothing secret is stored')
})

test('without any metadata option, only the default externalId goes', async () => {
  await transcribe({ apiKey: 'vs_key', apiURL: API }, [1])
  assert.deepEqual(created[0].metadata, { externalId: 'sermons:1:a' })
  assert.deepEqual(tagCalls(), [])
  assert.equal(defaultExternalId({ collection: 'audio', id: 7 }), 'audio:7')
})

test('externalId: false sends no metadata at all', async () => {
  await transcribe({ apiKey: 'vs_key', apiURL: API, externalId: false }, [1])
  assert.equal(created[0].metadata, undefined)
  assert.equal(docs[1].attachments[0].vocalstack.metadataSync, undefined)
})

test('transcribing again takes the externalId off the earlier transcription', async () => {
  held.set('sermons:2:b', 'tx-done')
  docs[2].attachments[0].vocalstack.status = 'failed'
  const { body } = await transcribe(options, [2])
  assert.equal(body.started, 1)
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.path === '/v1/transcriptions/tx-done' && c.body.metadata.externalId === null))
  assert.equal(created[0].metadata.externalId, 'sermons:2:b')
  assert.equal(held.get('sermons:2:b'), 'tx-1')
})

test('metadata VocalStack refuses never stops the transcription', async () => {
  let tries = 0
  answers['POST /v1/transcriptions'] = ({ body }) => {
    tries++
    if (body.metadata) return reply({ code: 'invalid_options', message: 'preacher: not a number' }, 400)
    created.push({ id: 'tx-plain', metadata: undefined })
    return reply({ id: 'tx-plain', job: { progress: { pct: 0 }, state: 'queued', transcriptionId: 'tx-plain' }, name: 'x' }, 201)
  }
  const { body } = await transcribe(options, [1])
  assert.equal(body.started, 1)
  assert.equal(tries, 2)
  const saved = docs[1].attachments[0].vocalstack
  assert.equal(saved.transcriptionId, 'tx-plain')
  assert.equal(saved.metadataSync.hash, null, 'tried again on the next save')
  assert.match(saved.metadataSync.error, /not a number/)
})

test('a sync sends only what changed, and nothing when nothing did', async () => {
  let r = await sync(options, [2])
  assert.deepEqual(r.body, { failed: [], synced: 1, unchanged: 0 })
  const patches = () => calls.filter((c) => c.method === 'PATCH' && c.path === '/v1/transcriptions/tx-done')
  assert.equal(patches().length, 1)
  assert.equal(patches()[0].body.metadata.custom.preacher, 'Ann Lee')

  calls.length = 0
  r = await sync(options, [2])
  assert.deepEqual(r.body, { failed: [], synced: 0, unchanged: 1 })
  assert.equal(calls.length, 0, 'not one call to VocalStack')

  docs[2].series = 'Old series'
  calls.length = 0
  r = await sync(options, [2])
  assert.equal(r.body.synced, 1)
  assert.equal(patches().length, 1)
  assert.equal(patches()[0].body.metadata.custom.sermonSeries, 'Old series')
  assert.deepEqual(tagCalls(), ['tag-old +tx-done', 'tag-2 -tx-done'], 'the new series tag on, the one the plugin put on before off')
  assert.deepEqual(docs[2].attachments[0].vocalstack.metadataSync.tags, ['Old series', 'Sermon'])

  calls.length = 0
  r = await sync(options, [2], true)
  assert.equal(r.body.synced, 1, 'force sends it all again')
  assert.equal(patches().length, 1)
})

test('metadataFields are made once, before metadata is first written', async () => {
  const opts = {
    ...options,
    metadataFields: [
      { key: 'preacher', label: 'Preacher', public: true, type: 'choice' },
      { key: 'recordedAt', label: 'Date', public: true, type: 'date' },
    ],
  }
  await sync(opts, [2])
  await sync(opts, [2], true)
  assert.equal(calls.filter((c) => c.path === '/v1/metadata-fields').length, 2, 'one list and one create, once')
  assert.deepEqual(calls.find((c) => c.method === 'POST' && c.path === '/v1/metadata-fields').body, { key: 'preacher', label: 'Preacher', public: true, type: 'choice' })
  assert.deepEqual(calls.find((c) => c.method === 'PATCH' && c.path === '/v1/metadata-fields/recordedAt').body, { public: true }, 'a system field keeps its label')
})

test('a transcription VocalStack no longer has is reported, not thrown', async () => {
  answers['PATCH /v1/transcriptions/tx-done'] = () => reply({ code: 'not_found', message: 'no such transcription' }, 404)
  const r = await sync(options, [2])
  assert.equal(r.status, 200)
  assert.equal(r.body.failed.length, 1)
  assert.equal(r.body.failed[0].row, 'b')
})

test('tag names are trimmed, one of each, and over 40 characters refused', () => {
  assert.deepEqual(tagNames([' Romans ', 'romans', '', null, 'x'.repeat(41), 'Easter  Sunday']), { names: ['Romans', 'Easter Sunday'], refused: ['x'.repeat(41)] })
})

test('metadata answering undefined sends nothing for that transcription: no metadata, externalId or tags', async () => {
  await transcribe({ ...options, metadata: ({ collection }) => (collection === 'sermon-audio' ? {} : undefined) }, [1])
  assert.equal(created[0].metadata, undefined)
  assert.deepEqual(tagCalls(), [])
  assert.equal(docs[1].attachments[0].vocalstack.metadataSync, undefined)
  calls.length = 0
  const r = await sync({ ...options, metadata: () => undefined }, [2])
  assert.deepEqual(r.body, { failed: [], synced: 0, unchanged: 0 })
  assert.equal(calls.length, 0)
})

test('metadata answering {} sends only the defaults', async () => {
  await transcribe({ ...options, metadata: () => ({}), tags: undefined }, [1])
  assert.deepEqual(created[0].metadata, { externalId: 'sermons:1:a', externalUrl: 'https://church.test/sermons/1' })
})

test('null is sent as null, on create and on a change, to clear the key', async () => {
  const opts = { ...options, metadata: () => ({ description: null, custom: { preacher: null, sermonSeries: 'Romans' } }) }
  await transcribe(opts, [1])
  assert.deepEqual(created[0].metadata.custom, { preacher: null, sermonSeries: 'Romans' })
  assert.equal(created[0].metadata.description, null)
  await sync(opts, [2])
  const patch = calls.find((c) => c.method === 'PATCH' && c.path === '/v1/transcriptions/tx-done')
  assert.deepEqual(patch.body.metadata.custom, { preacher: null, sermonSeries: 'Romans' })
})
