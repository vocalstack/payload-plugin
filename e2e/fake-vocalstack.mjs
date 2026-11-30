// A stand-in VocalStack API for the basic-project test: only the calls the plugin and the
// SDK make while a file is connected, transcribed and saved. Response shapes follow the
// public contract (https://api.vocalstack.com/v1/openapi.json): Transcription,
// TranscriptionJob, TranscriptSnapshot, the /v1/me answer and ApiErrorBody.
//
//   PORT=4610 node e2e/fake-vocalstack.mjs
//
// It does not listen to the audio: every job is queued for the first quarter of JOB_MS
// (default 6 s), then transcribing (with the first sentence readable), then done, with
// the transcript below. The live socket says the same, as `subscribe.ready` and
// `job.progress` frames. Any `vs_key_…` key is accepted. GET /__calls lists what was
// asked, for the test; anything it does not know answers 404 and is logged.
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

const PORT = Number(process.env.PORT || 4610)
const JOB_MS = Number(process.env.JOB_MS || 6000)

const SENTENCES = ['Hello from the basic project.', 'This short recording checks that Payload and VocalStack work together.']
const DURATION_S = 5.8

const WORKSPACE = { iconUrl: null, id: '7b0f4a52-0c4e-4f0a-9d53-5b8a54b7e001', name: 'Basic project', personal: false }
const PRINCIPAL = WORKSPACE.id
const KEY_ID = '7b0f4a52-0c4e-4f0a-9d53-5b8a54b7e002'

/** id -> { at, createdAt, name, source } */
const jobs = new Map()
const calls = []

const now = () => new Date().toISOString()

/** The lines as timed segments and sentences, one segment a sentence, words spread evenly. */
function lines(count) {
  const each = DURATION_S / SENTENCES.length
  const segments = []
  const sentences = []
  SENTENCES.slice(0, count).forEach((text, i) => {
    const start = Number((i * each).toFixed(2))
    const end = Number(((i + 1) * each - 0.2).toFixed(2))
    const tokens = text.split(' ')
    const step = (end - start) / tokens.length
    const words = tokens.map((t, w) => ({ end: Number((start + (w + 1) * step).toFixed(2)), prob: 0.98, start: Number((start + w * step).toFixed(2)), text: w ? ` ${t}` : t }))
    segments.push({ catchup: false, confidence: 0.98, corrected: false, end, language: 'en', seq: i, settled: true, speaker: 0, start, text, wallStart: start, words })
    sentences.push({ end, language: 'en', sentenceId: i, seqs: [i], settled: true, speaker: 0, start, status: 'final', text, wallStart: start })
  })
  return { segments, sentences }
}

/** How far the job is, 0..1. */
const share = (job) => Math.min(1, (Date.now() - job.at) / JOB_MS)

function stateOf(job) {
  const done = share(job)
  return done < 0.25 ? 'queued' : done < 1 ? 'transcribing' : 'done'
}

function progressOf(job) {
  const state = stateOf(job)
  const pct = state === 'queued' ? 0 : Math.round(share(job) * 100)
  return {
    pct,
    processedS: Number(((DURATION_S * pct) / 100).toFixed(2)),
    segmentsDone: state === 'done' ? SENTENCES.length : state === 'transcribing' ? 1 : 0,
    segmentsTotal: SENTENCES.length,
    totalS: state === 'queued' ? null : DURATION_S,
  }
}

function jobView(id, job) {
  const state = stateOf(job)
  const done = state === 'done'
  return {
    attempts: 1,
    createdAt: job.createdAt,
    error: null,
    errorCode: null,
    finishedAt: done ? now() : null,
    hasAudio: done,
    hasVideo: false,
    progress: progressOf(job),
    source: job.source,
    startedAt: state === 'queued' ? null : job.createdAt,
    state,
    transcriptionId: id,
    videoNotKept: false,
  }
}

function transcriptionView(id, job) {
  const done = stateOf(job) === 'done'
  return {
    broadcasts: [],
    code: id.slice(0, 8),
    createdAt: job.createdAt,
    durationS: done ? DURATION_S : null,
    id,
    job: jobView(id, job),
    kind: 'transcription',
    lifecycle: 'active',
    live: false,
    locked: false,
    name: job.name,
    origin: 'payload',
    ownerPrincipalId: PRINCIPAL,
    settings: { latencyMode: 'auto', maxDurationS: 7200, maxPauseS: 300, speakerLabels: 'auto', spokenLanguage: null, summary: false, summaryTranslations: false, title: false, translationTts: false, voiceCloning: false },
    shareUrl: `http://127.0.0.1:${PORT}/t/${id.slice(0, 8)}`,
    source: { kind: 'mic' },
    state: done ? 'finalized' : 'processing',
    tags: [],
    updatedAt: now(),
  }
}

function transcriptView(id, job) {
  const state = stateOf(job)
  const shown = lines(state === 'done' ? SENTENCES.length : state === 'transcribing' ? 1 : 0)
  return {
    lastSeq: shown.segments.length - 1,
    ...shown,
    spans: [{ idx: 0, mediaEnd: state === 'done' ? DURATION_S : null, mediaStart: 0, reason: 'start', wallEnd: null, wallStart: 0 }],
    speakerLabels: 'auto',
    speakers: shown.sentences.length ? [{ name: '', number: 1, speaker: 0 }] : [],
    state: state === 'done' ? 'finalized' : 'processing',
    transcriptionId: id,
  }
}

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const refuse = (res, status, code, message) => send(res, status, { code, data: {}, defined: true, message, requestId: randomUUID(), status })

const read = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })

/** The parts of a multipart/form-data body: [{ name, filename, type, data }]. */
function formParts(body, contentType) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType)
  if (!boundary) return []
  const mark = Buffer.from(`--${boundary[1] ?? boundary[2]}`)
  const parts = []
  let at = body.indexOf(mark)
  while (at !== -1) {
    const next = body.indexOf(mark, at + mark.length)
    if (next === -1) break
    const part = body.subarray(at + mark.length + 2, next - 2)
    const split = part.indexOf('\r\n\r\n')
    if (split !== -1) {
      const head = part.subarray(0, split).toString('utf8')
      parts.push({
        data: part.subarray(split + 4),
        filename: /filename="([^"]*)"/.exec(head)?.[1],
        name: /\bname="([^"]*)"/.exec(head)?.[1],
        type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1],
      })
    }
    at = next
  }
  return parts
}

async function create(req, res, call) {
  const body = await read(req)
  const type = req.headers['content-type'] ?? ''
  let options
  let source
  if (type.startsWith('multipart/form-data')) {
    const parts = formParts(body, type)
    const file = parts.find((p) => p.name === 'file')
    if (!file?.data.length) return refuse(res, 400, 'invalid_options', 'the form has no file')
    try {
      options = JSON.parse(parts.find((p) => p.name === 'options')?.data.toString('utf8') || '{}')
    } catch {
      return refuse(res, 400, 'invalid_options', 'options is not JSON')
    }
    source = { bytes: file.data.length, durationS: null, format: 'MP3', kind: 'file', mime: file.type ?? null, name: file.filename || 'upload', url: null }
    call.file = { bytes: file.data.length, name: file.filename, type: file.type }
  } else {
    try {
      options = JSON.parse(body.toString('utf8') || '{}')
    } catch {
      return refuse(res, 400, 'invalid_options', 'the body is not JSON')
    }
    if (typeof options.url !== 'string' || !options.url) return refuse(res, 400, 'invalid_options', 'send a file or a url')
    source = { bytes: null, durationS: null, format: null, kind: 'url', mime: null, name: options.url.split('/').pop() || 'link', url: options.url }
    call.url = options.url
  }
  call.name = options.name ?? null
  const id = randomUUID()
  const job = { at: Date.now(), createdAt: now(), name: options.name || source.name, source }
  jobs.set(id, job)
  send(res, 201, transcriptionView(id, job))
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const path = url.pathname
  if (req.method === 'GET' && path === '/__calls') return send(res, 200, calls)
  if (req.method === 'GET' && path === '/') return send(res, 200, { fake: 'vocalstack' })

  const auth = req.headers.authorization ?? ''
  const call = { idempotencyKey: req.headers['idempotency-key'] ?? null, key: auth.replace(/^Bearer\s+/i, ''), method: req.method, path, userAgent: req.headers['user-agent'] ?? null }
  calls.push(call)
  try {
    if (!/^Bearer vs_key_\S+$/.test(auth)) return refuse(res, 401, 'invalid_token', 'missing or unknown API key')

    if (req.method === 'GET' && path === '/v1/me') {
      return send(res, 200, { apiKeyId: KEY_ID, displayName: WORKSPACE.name, principalId: PRINCIPAL, principals: [PRINCIPAL], reach: 'account', scopes: ['read', 'write'], staff: false, userId: null, workspace: WORKSPACE })
    }
    if (req.method === 'POST' && path === '/v1/transcriptions') return await create(req, res, call)
    // The translations panel under a finished transcript asks which languages there are.
    if (req.method === 'GET' && path === '/v1/languages') {
      const language = (code, name, native) => ({ code, name, native, transcription: true, translation: true, voice: true })
      const languages = [language('en', 'English', 'English'), language('es', 'Spanish', 'Español'), language('fr', 'French', 'Français')]
      const codes = languages.map((l) => l.code)
      return send(res, 200, { languages, transcription: codes, translation: codes, voice: codes })
    }

    const one = /^\/v1\/transcriptions\/([^/]+)\/(job|transcript)$/.exec(path)
    if (req.method === 'GET' && one) {
      const id = decodeURIComponent(one[1])
      const job = jobs.get(id)
      if (!job) return refuse(res, 404, 'not_found', `no such transcription ${id}`)
      if (one[2] === 'transcript') return send(res, 200, transcriptView(id, job))
      call.state = stateOf(job)
      return send(res, 200, jobView(id, job))
    }

    console.log(`not faked: ${req.method} ${path}`)
    return refuse(res, 404, 'not_found', `no route for ${req.method} ${path}`)
  } catch (err) {
    console.log(`failed: ${req.method} ${path}: ${err?.stack ?? err}`)
    if (!res.headersSent) refuse(res, 500, 'internal', 'the fake failed; see its log')
    else res.end()
  }
})

/** One unmasked WebSocket frame from the server: text by default, or a close. */
function frame(payload, opcode = 1) {
  const data = Buffer.from(payload)
  const head = data.length < 126 ? Buffer.from([0x80 | opcode, data.length]) : Buffer.from([0x80 | opcode, 126, data.length >> 8, data.length & 255])
  return Buffer.concat([head, data])
}

// The live socket, /v1/transcriptions/{id}/subscribe: `subscribe.ready`, then the job's
// progress twice a second until it is done, then a normal close. Nothing the client
// sends is read, beyond noticing that it left.
server.on('upgrade', (req, socket) => {
  const path = new URL(req.url, `http://${req.headers.host}`).pathname
  const id = decodeURIComponent(/^\/v1\/transcriptions\/([^/]+)\/subscribe$/.exec(path)?.[1] ?? '')
  const job = jobs.get(id)
  const auth = req.headers.authorization ?? ''
  calls.push({ key: auth.replace(/^Bearer\s+/i, ''), method: 'SOCKET', path, userAgent: req.headers['user-agent'] ?? null })
  const status = !/^Bearer vs_key_\S+$/.test(auth) ? '401 Unauthorized' : !job || !req.headers['sec-websocket-key'] ? '404 Not Found' : undefined
  if (status) {
    if (status.startsWith('404')) console.log(`not faked: socket ${req.url}`)
    return socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
  }
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`)
  const say = (body) => socket.writable && socket.write(frame(JSON.stringify(body)))
  const progress = () => {
    const state = stateOf(job)
    say({ ...progressOf(job), state, transcriptionId: id, type: 'job.progress' })
    if (state !== 'done') return
    clearInterval(timer)
    socket.end(frame(Buffer.from([0x03, 0xe8]), 8))
  }
  say({ instance: 'fake', lastSeq: transcriptView(id, job).lastSeq, state: stateOf(job) === 'done' ? 'finalized' : 'processing', transcriptionId: id, type: 'subscribe.ready' })
  const timer = setInterval(progress, 500)
  progress()
  socket.on('error', () => undefined)
  socket.on('close', () => clearInterval(timer))
  // Any frame from the client that is a close (opcode 8) ends it; the rest is ignored.
  socket.on('data', (data) => (data[0] & 0x0f) === 8 && socket.end())
})

server.listen(PORT, '127.0.0.1', () => console.log(`fake VocalStack on http://127.0.0.1:${PORT}`))
