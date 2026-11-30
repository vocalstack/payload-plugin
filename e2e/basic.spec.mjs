/**
 * The basic project, in a real browser: an editor signs in to the Payload admin, connects
 * VocalStack, uploads an audio file, clicks Transcribe, watches it progress and gets the
 * transcript, saved on the document. Run by e2e/run.sh, which packs the plugin, installs
 * it in e2e/app and starts that app (and the fake VocalStack, unless a real one is given).
 *
 * Env: APP_URL, FAKE_URL (unset against a real VocalStack), VOCALSTACK_API_KEY, AUDIO,
 * JOB_TIMEOUT_MS, CHROME_PATH (optional), LOGS (on the fake, a screenshot goes there when a step fails).
 */
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

import { chromium } from 'playwright-core'

const APP = process.env.APP_URL ?? 'http://127.0.0.1:4611'
const FAKE = process.env.FAKE_URL || undefined
const KEY = process.env.VOCALSTACK_API_KEY || 'vs_key_basic_project'
const AUDIO = process.env.AUDIO ?? new URL('./fixtures/hello.mp3', import.meta.url).pathname
const LOGS = process.env.LOGS ?? new URL('./.logs', import.meta.url).pathname
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS ?? (FAKE ? 60_000 : 300_000))
const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const EDITOR = { email: 'editor@example.test', password: 'basic-project-e2e' }
/** What the fake answers for every file; a real VocalStack hears the fixture say the same. */
const FAKE_TRANSCRIPT = 'Hello from the basic project. This short recording checks that Payload and VocalStack work together.'

const results = []
async function step(name, page, fn) {
  const started = Date.now()
  try {
    const note = await fn()
    results.push({ name, ok: true })
    console.log(`PASS  ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)${note ? `\n      ${note}` : ''}`)
  } catch (err) {
    results.push({ name, ok: false })
    console.log(`FAIL  ${name}\n      ${String(err.message).split('\n').join('\n      ')}`)
    // Only on the fake: against a real VocalStack the page may show the API key being pasted.
    if (FAKE) await page.screenshot({ fullPage: true, path: join(LOGS, 'failed.png') }).catch(() => undefined)
    throw err
  }
}
const words = (text) => text.trim().split(/\s+/).filter(Boolean)

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
const context = await browser.newContext({ viewport: { height: 1000, width: 1400 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(e.message))
/** The plugin's own endpoints as the admin called them: "POST /api/media/1/vocalstack/transcribe 202". */
const pluginCalls = []
page.on('response', (r) => {
  const path = new URL(r.url()).pathname
  if (path.includes('/vocalstack/')) pluginCalls.push(`${r.request().method()} ${path} ${r.status()}`)
})
/** The document as Payload's REST API gives it to the signed-in editor. */
const stored = async (id) => (await context.request.get(`${APP}/api/media/${id}?depth=0`)).json()

let id
let saved
const STEPS = 8
try {
  await step('The project boots with the plugin', page, async () => {
    const init = await (await context.request.get(`${APP}/api/users/init`)).json()
    assert.equal(init.initialized, false, 'the database should be new: run.sh deletes it before each run')
    // The plugin's endpoints are mounted, and closed to someone who is not signed in.
    const anonymous = await context.request.get(`${APP}/api/vocalstack/connection`)
    assert.equal(anonymous.status(), 401)
    const first = await context.request.post(`${APP}/api/users/first-register`, { data: EDITOR })
    assert.equal(first.status(), 200, await first.text())
    await context.clearCookies()
  })

  await step('Sign in', page, async () => {
    await page.goto(`${APP}/admin/login`)
    await page.locator('input[name="email"]').fill(EDITOR.email)
    await page.locator('input[name="password"]').fill(EDITOR.password)
    await page.locator('form button[type="submit"]').click()
    await page.waitForURL((url) => url.pathname === '/admin', { timeout: 60_000 })
    // The plugin's upload collection for readings, and its settings, are in the admin's navigation.
    await page.getByRole('link', { name: 'Media' }).first().waitFor({ timeout: 60_000 })
    const me = await (await context.request.get(`${APP}/api/users/me`)).json()
    assert.equal(me.user?.email, EDITOR.email)
  })

  await step('Connect VocalStack', page, async () => {
    await page.goto(`${APP}/admin/globals/vocalstack`)
    await page.getByPlaceholder('vs_key_…').fill(KEY)
    await page.getByRole('button', { name: 'Save key' }).click()
    await page.getByText(/Connected to VocalStack/).first().waitFor({ timeout: 30_000 })
    const connection = await (await context.request.get(`${APP}/api/vocalstack/connection`)).json()
    assert.equal(connection.connected, true)
    assert.equal(connection.source, 'admin')
    assert.ok(connection.workspace?.id, 'the connection names its workspace')
    if (FAKE) assert.equal(connection.account, 'Basic project')
    // The key itself never comes back to the browser.
    const settings = await (await context.request.get(`${APP}/api/globals/vocalstack`)).text()
    assert.ok(!settings.includes(KEY), 'the API key is readable over REST')
    return `connected as ${connection.account}`
  })

  await step('Upload the audio', page, async () => {
    await page.goto(`${APP}/admin/collections/media/create`)
    await page.locator('input[type="file"]').setInputFiles(AUDIO)
    await page.locator('#action-save').click()
    await page.waitForURL((url) => /\/admin\/collections\/media\/\d+$/.test(url.pathname), { timeout: 60_000 })
    id = page.url().split('/').pop()
    const doc = await stored(id)
    assert.match(doc.mimeType, /^audio\//)
    assert.equal(doc.filesize, statSync(AUDIO).size)
    assert.equal(doc.vocalstack.status, 'idle')
    return `media ${id}: ${doc.filename}, ${doc.filesize} bytes`
  })

  const transcribe = page.getByRole('button', { exact: true, name: 'Transcribe' })
  const stop = page.getByRole('button', { exact: true, name: 'Stop' })

  await step('Transcribe', page, async () => {
    // Enabled only once the button has asked the plugin's connection endpoint from the browser.
    await transcribe.waitFor({ timeout: 60_000 })
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Transcribe' && !b.disabled), null, { timeout: 30_000 })
    const started = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/media/${id}/vocalstack/transcribe`, { timeout: 60_000 })
    await transcribe.click()
    assert.equal((await started).status(), 202)
    await stop.waitFor({ timeout: 30_000 })
    const doc = await stored(id)
    assert.equal(doc.vocalstack.status, 'processing')
    assert.ok(doc.vocalstack.transcriptionId)
    return `transcription ${doc.vocalstack.transcriptionId}`
  })

  await step('Progress shows', page, async () => {
    // "Queued…", then "Transcribing · 42% · 0:02 of 0:05", from the plugin's live stream.
    const line = page.getByText(/^(Queued|Fetching the file|Extracting audio|Transcribing)(…| · \d+%)/).first()
    await line.waitFor({ timeout: 30_000 })
    const seen = [await line.textContent()]
    if (FAKE) {
      const percent = page.getByText(/^Transcribing · \d+%/).first()
      await percent.waitFor({ timeout: 30_000 })
      seen.push(await percent.textContent())
    }
    assert.ok(pluginCalls.some((c) => c === `GET /api/media/${id}/vocalstack/stream 200`), pluginCalls.join('\n'))
    return seen.join(' → ')
  })

  await step('Transcript saved', page, async () => {
    await page.getByRole('button', { exact: true, name: 'Transcribe again' }).waitFor({ timeout: JOB_TIMEOUT_MS })
    assert.equal(await stop.count(), 0)
    saved = (await stored(id)).vocalstack
    assert.equal(saved.status, 'done')
    assert.equal(saved.error, null)
    assert.ok(words(saved.transcript).length >= 5, `a transcript of at least five words, got "${saved.transcript}"`)
    if (FAKE) assert.equal(saved.transcript, FAKE_TRANSCRIPT)
    assert.ok(saved.sentences.length >= 1)
    for (const s of saved.sentences) {
      assert.ok(typeof s.start === 'number' && typeof s.end === 'number' && s.end > s.start, JSON.stringify(s).slice(0, 200))
      assert.ok(s.text)
    }
    assert.ok(saved.sentences.some((s) => s.words?.length), 'sentences carry their timed words')
    assert.equal(saved.sentences.map((s) => s.text).join(' '), saved.transcript)
    assert.ok(saved.language)
    assert.ok(!Number.isNaN(Date.parse(saved.transcribedAt)))
    // The field shows the words that were saved.
    const shown = await page.locator('.vs-w').allTextContents()
    assert.deepEqual(words(shown.join(' ')), words(saved.transcript))
    return `"${saved.transcript}" (${saved.language}, ${saved.sentences.length} sentences)`
  })

  await step('Still there after a reload', page, async () => {
    await page.reload()
    await page.getByRole('button', { exact: true, name: 'Transcribe again' }).waitFor({ timeout: 60_000 })
    await page.locator('.vs-w').first().waitFor({ timeout: 30_000 })
    assert.deepEqual(words((await page.locator('.vs-w').allTextContents()).join(' ')), words(saved.transcript))
    assert.deepEqual((await stored(id)).vocalstack, saved)
    if (!FAKE) return
    // What reached VocalStack: the key the editor pasted, the file's own bytes, and the plugin's name on every call.
    const calls = await (await fetch(`${FAKE}/__calls`)).json()
    const http = calls.filter((c) => c.method !== 'SOCKET')
    assert.ok(http.some((c) => c.method === 'GET' && c.path === '/v1/me'))
    const creates = http.filter((c) => c.method === 'POST' && c.path === '/v1/transcriptions')
    assert.equal(creates.length, 1)
    assert.deepEqual(creates[0].file, { bytes: statSync(AUDIO).size, name: basename(AUDIO), type: 'audio/mpeg' })
    assert.equal(creates[0].name, basename(AUDIO))
    assert.match(creates[0].idempotencyKey, new RegExp(`^payload:media:${id}:`))
    assert.ok(http.some((c) => c.path === `/v1/transcriptions/${saved.transcriptionId}/job` && c.state === 'done'))
    assert.ok(http.some((c) => c.path === `/v1/transcriptions/${saved.transcriptionId}/transcript`))
    assert.ok(calls.some((c) => c.method === 'SOCKET' && c.path === `/v1/transcriptions/${saved.transcriptionId}/subscribe`))
    for (const c of calls) assert.equal(c.key, KEY, `${c.method} ${c.path}`)
    for (const c of calls) assert.equal(c.userAgent, `VocalStack-Payload/${VERSION}`, `${c.method} ${c.path}`)
    return `${http.length} calls to VocalStack and the live socket, each as VocalStack-Payload/${VERSION}`
  })
} catch {
  // Reported by step().
} finally {
  await browser.close()
}

const failed = results.filter((r) => !r.ok)
if (pageErrors.length) console.log(`\nPage errors:\n  ${[...new Set(pageErrors)].join('\n  ')}`)
if (failed.length) console.log(`\nThe plugin's endpoints, as the admin called them:\n  ${pluginCalls.join('\n  ')}`)
console.log(`\n${results.length - failed.length}/${STEPS} steps passed against ${FAKE ? 'the fake VocalStack' : 'a real VocalStack'}.`)
process.exit(failed.length || results.length < STEPS ? 1 : 0)
