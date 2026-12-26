import { join } from 'node:path'

import { fixturePath } from './files.helper.js'
import { spawnNode } from './spawn.helper.js'

// Builds by the StasisMetro plugin, for metro.test.js and metro-transformer.test.js.

const helper = join(import.meta.dirname, 'metro-run.helper.js')

export const fullFixture = fixturePath('metro-full')
export const nmFixture = fixturePath('metro-nm')

// The fixtures' module graphs, as metro-run.helper.js takes one.
export const FULL_GRAPH = { deps: { 'src/entry.js': { './hello.js': 'src/hello.js' } } }
export const NM_GRAPH = { deps: { 'src/entry.js': { 'fake-esm-pkg': 'node_modules/fake-esm-pkg/index.js', './helper.js': 'src/helper.js' } } }

const bundleFile = (dir, bundle) => (bundle === undefined || bundle === 'none' ? undefined : join(dir, 'snapshot.br'))

// The env `stasis run` exports for its options, its bundle being snapshot.br in `dir`.
export const stasisEnv = (dir, { lock, bundle, scope = 'full' }) => ({
  EXODUS_STASIS_LOCK: lock,
  EXODUS_STASIS_SCOPE: lock && scope,
  EXODUS_STASIS_BUNDLE: bundle,
  EXODUS_STASIS_BUNDLE_FILE: bundleFile(dir, bundle),
})

// Runs metro-run.helper.js in the project `dir`, under stasis's options as `stasis run` exports them (`lock`, `bundle`,
// `scope`) or as the plugin's own (`options`), with child-process capture on, which a capture requires.
export const runMetro = (dir, { entry = 'src/entry.js', graph = FULL_GRAPH, options, env, ...stasis } = {}) =>
  spawnNode([helper, entry], {
    cwd: dir,
    env: {
      ...stasisEnv(dir, stasis),
      EXODUS_STASIS_CHILD_PROCESS: '1',
      STASIS_TEST_METRO_GRAPH: JSON.stringify(graph),
      STASIS_TEST_PLUGIN_OPTIONS: options && JSON.stringify({ bundleFile: bundleFile(dir, options.bundle), ...options }),
      ...env,
    },
  })
