// Name rules of the --fs hooks (stasis-core/src/fs.js), through the genuine ones:
//   - a skipped name (`.env`, `*.map`) is NON-EXISTENT to every reader, readdir included, in the sync and the async forms
//     alike: a listing that answers would contradict a stat that says ENOENT, and that of a `.env` directory is still a
//     sweep of secrets;
//   - a `..`-prefixed in-root name (`..cache`) is an ordinary path, captured and served: no parent-directory escape.
import { test } from 'node:test'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { hooks, withHooks } from './fs-hooks.helper.js'
import { capturing, fileURL, loading } from './fs-state.helper.js'

const ENOENT = { code: 'ENOENT' }

test('capture: a listing of a skipped name is ENOENT in every readdir form, and nothing is recorded', withHooks({ '.env/secret.txt': 'hunter2\n' }, async (t, dir) => {
  const state = capturing(dir)
  hooks.state = state
  const envDir = join(dir, '.env')
  t.assert.throws(() => fs.readdirSync(envDir), ENOENT)
  t.assert.throws(() => fs.readdirSync(envDir, { withFileTypes: true }), ENOENT)
  await t.assert.rejects(promisify(fs.readdir)(envDir), ENOENT)
  await t.assert.rejects(promisify(fs.readdir)(envDir, { withFileTypes: true }), ENOENT)
  await t.assert.rejects(fs.promises.readdir(envDir), ENOENT)
  t.assert.throws(() => fs.statSync(envDir), ENOENT)
  t.assert.equal(fs.existsSync(envDir), false)
  t.assert.equal(state.getFsStat(fileURL(dir, '.env')), undefined, 'a skipped listing must not be recorded')
  t.assert.equal(hooks.aborted, null)
}))

test('capture + load: a `..`-prefixed in-root name is captured and then served, not read as an escape', withHooks({ '..cache/data.txt': 'cached\n' }, async (t, dir) => {
  const cacheDir = join(dir, '..cache')
  const dataFile = join(cacheDir, 'data.txt')
  const reads = () => {
    t.assert.deepStrictEqual(fs.readdirSync(cacheDir), ['data.txt'])
    t.assert.equal(fs.readFileSync(dataFile, 'utf8'), 'cached\n')
    t.assert.equal(fs.statSync(dataFile).isFile(), true)
  }

  // A declared resource, so the bundle carries no code and needs no entry to be loadable.
  const capture = capturing(dir, { resources: ['txt'] })
  hooks.state = capture
  reads()
  hooks.state = null
  t.assert.equal(capture.getFsStat(fileURL(dir, '..cache')), 'directory', 'the listing is captured')
  t.assert.equal(capture.getFsStat(fileURL(dir, '..cache/data.txt')), 'file', 'the read is captured')
  t.assert.equal(hooks.aborted, null)
  capture.write()

  fs.rmSync(cacheDir, { recursive: true })
  hooks.state = loading(dir, { resources: ['txt'] })
  reads()
  t.assert.equal(fs.existsSync(dataFile), true)
  t.assert.deepStrictEqual(await fs.promises.readdir(cacheDir), ['data.txt'])
}))
