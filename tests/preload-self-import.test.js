// App code that imports the stasis-core which the preload loaded: a build script that uses State, or a bundler plugin.
// Node had its files in the module cache before install() registered the hooks, so neither the load hook ever sees them
// nor the resolve hook what they import. The capture backfills both as it is written (stasis-core/src/hooks.js), as its
// imports would otherwise name files that it lacks.

import { test } from 'node:test'
import { cpSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { readBundleJson, readJson, repoPath, writeBundleJson, writeTree } from './files.helper.js'
import { spawnNodeSync } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

const CORE = 'node_modules/@exodus/stasis-core'
const ENTRY = "import { State } from '@exodus/stasis-core/state'\nif (!State.preload) throw new Error('expected preload State')\n"

// In a project of `files` with a copy of stasis-core: a link to it would put its files outside the root.
const withProject = (files, fn) => withTmp((t, tmp) => {
  writeTree(tmp, { 'package.json': { name: 'self-import-repro', version: '0.0.0', private: true, type: 'module' }, ...files })
  cpSync(repoPath('stasis-core'), join(tmp, CORE), { recursive: true })
  return fn(t, tmp)
})

// entry.js under the project's own loader, its bundle at snapshot.br.
const run = (tmp, { lock, bundle }) => spawnNodeSync(['--import', pathToFileURL(join(tmp, CORE, 'src', 'loader.js')).href, 'entry.js'], {
  cwd: tmp,
  env: { EXODUS_STASIS_LOCK: lock, EXODUS_STASIS_SCOPE: 'full', EXODUS_STASIS_BUNDLE: bundle, EXODUS_STASIS_BUNDLE_FILE: join(tmp, 'snapshot.br') },
})
const capture = (t, tmp) => {
  const r = run(tmp, { lock: 'add', bundle: 'add' })
  t.assert.equal(r.status, 0, `capture stderr: ${r.stderr}`)
  return readBundleJson(join(tmp, 'snapshot.br'))
}

test('app code importing stasis-core (preload-cached) gets its files captured in the bundle, which a frozen run replays', withProject({ 'entry.js': ENTRY }, (t, tmp) => {
  const bundle = capture(t, tmp)
  const lock = readJson(join(tmp, 'stasis.lock.json'))
  const CONDITIONS = 'node, import, module-sync, node-addons'
  const entryEdge = { 'entry.js': { '@exodus/stasis-core/state': `${CORE}/src/state.js` } }
  t.assert.partialDeepStrictEqual(lock.imports[CONDITIONS], entryEdge)
  t.assert.partialDeepStrictEqual(bundle.imports[CONDITIONS], {
    ...entryEdge,
    [`${CORE}/src/state.js`]: {
      './config.js': `${CORE}/src/config.js`,
      './state-util.js': `${CORE}/src/state-util.js`,
      './package.cjs': `${CORE}/src/package.cjs`,
    },
    [`${CORE}/src/config.js`]: { './state-util.js': `${CORE}/src/state-util.js` },
    // CJS, with a require() of the version's package.json.
    [`${CORE}/src/package.cjs`]: { '../package.json': `${CORE}/package.json` },
  })
  for (const path of ['src/config.js', 'src/state.js', 'src/state-util.js', 'src/package.cjs', 'package.json']) {
    t.assert.ok(bundle.modules[CORE].files[path], `the bundle must carry ${path} (transitively reachable from state.js)`)
  }
  t.assert.ok(lock.modules[CORE].files['src/state.js']?.startsWith('sha512-'), 'lockfile must hash state.js (no dangling import reference)')

  const replay = run(tmp, { lock: 'frozen', bundle: 'frozen' })
  t.assert.equal(replay.status, 0, `frozen replay stderr: ${replay.stderr}`)
}))

test('bundle=frozen rejects a bundle missing stasis-core bytes for an attested edge', withProject({ 'entry.js': ENTRY }, (t, tmp) => {
  const bundle = capture(t, tmp)
  t.assert.ok(bundle.modules[CORE], 'sanity: bucket should be there before tamper')
  delete bundle.modules[CORE]
  writeBundleJson(join(tmp, 'snapshot.br'), bundle)
  rmSync(join(tmp, 'stasis.lock.json')) // for the bundle alone to be what refuses

  const r = run(tmp, { lock: 'none', bundle: 'frozen' })
  t.assert.notEqual(r.status, 0, 'frozen-bundle run must refuse a bundle missing referenced files')
  t.assert.match(r.stderr, /File not attested by the frozen bundle: node_modules\/@exodus\/stasis-core\/src\/state\.js/)
}))

test('backfilled stasis-core files are attributed to `run` in the bundle reason map', withProject({
  'extra.js': 'export const x = 1\n',
  // For a second consumer, as a bundle of one has no reason map.
  'entry.js': [
    "import { pathToFileURL } from 'node:url'",
    "import { State } from '@exodus/stasis-core/state'",
    "State.preload.addFile(pathToFileURL('extra.js').toString(), { format: 'module', reason: 'metro' })",
    '',
  ].join('\n'),
}, (t, tmp) => {
  // Nothing but the backfill records these files, so it must say what loaded them.
  const { reason, modules } = capture(t, tmp)
  t.assert.ok(reason, 'two consumers -> the reason map is emitted')
  t.assert.ok(reason.metro.includes('extra.js'), "the plugin-recorded file is metro's")
  const files = Object.keys(modules[CORE].files)
  t.assert.ok(files.length > 0, 'sanity: the backfill captured stasis-core files')
  for (const file of files) t.assert.ok(reason.run.includes(`${CORE}/${file}`), `${file} must be attributed to run, not float consumer-less`)
}))
