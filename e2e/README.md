# End-to-end test

A basic Payload 3 project with the plugin installed the way users install it (the packed
tarball), in Chromium: an editor signs in, connects VocalStack, uploads an audio file,
clicks Transcribe, watches it progress and gets the transcript, saved on the document.
No VocalStack account is needed, and no one has to click anything.

```sh
e2e/run.sh
```

By default VocalStack is a small fake (`fake-vocalstack.mjs`). To run the same test
against a real one:

```sh
VOCALSTACK_API_URL=https://api.vocalstack.com VOCALSTACK_API_KEY=vs_key_… e2e/run.sh
```

- `VOCALSTACK_API_KEY`: a key with Read and Write. Each run starts **one transcription** of a 6-second file, billed to the key's account.
- `AUDIO`: another speech recording to upload (default `fixtures/hello.mp3`; the fake's checks expect an MP3).
- `JOB_TIMEOUT_MS`: how long the transcript may take (default 60 s on the fake, 5 min on a real VocalStack).
- `CHROME_PATH`: a Chromium or Chrome binary. Default: Playwright's own Chromium (`pnpm exec playwright-core install chromium`).

The script exits non-zero if any step fails, and stops every server it started. Server
logs go to `e2e/.logs/`; on the fake, so does a screenshot of the page when a step fails.

## What runs

| Piece | Port | |
|---|---|---|
| `app/` | 4611 | The project: `next dev`, Payload with `users` and one upload collection (`media`, audio only), SQLite in `e2e/.data/` (deleted before each run), and `vocalstackPlugin({ apiURL })`. |
| `fake-vocalstack.mjs` | 4610 | The stand-in VocalStack API (Node built-ins only). Not started when `VOCALSTACK_API_URL` is set. |
| `basic.spec.mjs` | | The test (Playwright). |

`run.sh` builds the plugin, packs it with `pnpm pack`, installs that tarball in `app/`
(its own `pnpm-lock.yaml` pins everything else; after changing `app/package.json`, run `pnpm install` in `e2e/app` and commit it), and writes the admin's import map with
`payload generate:importmap`, as a new project does.

The app's address is `127.0.0.1`, which VocalStack refuses to fetch, so the plugin sends
the file's bytes itself, as it does for any upload that is not public.

### The fake VocalStack

It answers only what the plugin and the SDK ask during this flow, in the shapes of the
public contract (`https://api.vocalstack.com/v1/openapi.json`):

- `GET /v1/me`: the key's workspace;
- `POST /v1/transcriptions`: a file (multipart) or a link (JSON), answering the transcription with its job;
- `GET /v1/transcriptions/{id}/job`: queued, then transcribing, then done (6 s in all, `JOB_MS`);
- `GET /v1/transcriptions/{id}/transcript`: the first sentence while it runs, both once done, with timed words;
- the socket `/v1/transcriptions/{id}/subscribe`: `subscribe.ready`, then `job.progress` twice a second;
- `GET /v1/languages`: three languages, for the translations panel under a finished transcript.

It does not listen to the audio: every file gets the same two sentences (the ones the
fixture says). It accepts any `vs_key_…` key, records each call (`GET /__calls`: path,
key, `User-Agent`, the file's size), and logs anything else it is asked to `.logs/fake.log`.

## The steps

1. **The project boots with the plugin**: Payload starts on a new database, the plugin's endpoints are there and closed to someone not signed in; the first editor is registered.
2. **Sign in** through the admin's login form.
3. **Connect VocalStack**: paste the key under Settings → VocalStack; the panel says connected and names the workspace. The key is not readable over REST.
4. **Upload the audio** through the admin's file input; the document is `audio/*` with `vocalstack.status: idle`.
5. **Transcribe**: click the plugin's button on the edit view; the plugin answers 202 and the document has `status: processing` and a `transcriptionId`.
6. **Progress shows**: the phase line under the button, fed by the plugin's live stream (on the fake, with its percentage).
7. **Transcript saved**: the button reads "Transcribe again", and the document has `status: done`, the text (at least five words; on the fake, the exact text), timed sentences with words, a language and `transcribedAt`. The field shows the same words.
8. **Still there after a reload**. On the fake it then checks what VocalStack was sent: the pasted key on every call, the file's own bytes and name, one create, and `User-Agent: VocalStack-Payload/<package version>` on every call, the live socket included.

## What it does not cover

- a production build (`next build`): the app runs in `next dev`, where SQLite makes its tables by itself;
- Postgres or MongoDB, cloud storage adapters, and a public file URL that VocalStack fetches itself;
- one-click connect (the dashboard's consent screen), Stop, transcribing a list selection, array-row audio (`audioFields`);
- translations, readings and saved speakers;
- on the fake: recognition itself, live words as they are heard (the fake's socket sends progress only), and VocalStack's errors and limits.
