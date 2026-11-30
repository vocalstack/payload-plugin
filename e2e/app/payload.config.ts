// The smallest Payload project that can use the plugin: editors who sign in, one
// upload collection for audio, SQLite in a file. Nothing here is specific to the test
// except where the data lives and which VocalStack the plugin talks to.
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { vocalstackPlugin } from '@vocalstack/payload'
import { buildConfig } from 'payload'

const dir = path.dirname(fileURLToPath(import.meta.url))
const data = process.env.E2E_DATA_DIR || path.resolve(dir, '../.data')
mkdirSync(data, { recursive: true })

export default buildConfig({
  admin: { importMap: { baseDir: dir }, user: 'users' },
  collections: [
    { slug: 'users', auth: true, fields: [] },
    {
      slug: 'media',
      fields: [{ name: 'title', type: 'text' }],
      upload: { mimeTypes: ['audio/*'], staticDir: path.join(data, 'media') },
    },
  ],
  db: sqliteAdapter({ client: { url: `file:${path.join(data, 'payload.db')}` } }),
  plugins: [
    vocalstackPlugin({
      // The API key is not set here: the test connects it the way an editor does, in the admin.
      apiURL: process.env.VOCALSTACK_API_URL,
      readings: { overrides: (c) => ({ ...c, upload: { mimeTypes: ['audio/mpeg'], staticDir: path.join(data, 'readings') } }) },
      // No call to npm from the test.
      updateCheck: false,
    }),
  ],
  // Not a secret: this project only ever runs on this machine, on a database deleted before each run.
  secret: 'vocalstack-payload-e2e',
  telemetry: false,
  typescript: { autoGenerate: false },
})
