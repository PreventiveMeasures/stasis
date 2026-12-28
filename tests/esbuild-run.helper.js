// Test harness: an esbuild build with the StasisEsbuild plugin, the cwd its project root, into dist/, writing the stasis
// state after. See tests/plugin-run.helper.js for the options every such harness takes.
//
// Usage: node tests/esbuild-run.helper.js <entry>
// STASIS_TEST_ESBUILD_EXTERNAL (JSON array) -- esbuild's `external`, as esbuild has no preset for electron.
// STASIS_TEST_ESBUILD_ALIAS (JSON)          -- esbuild's `alias`.
// STASIS_TEST_ESBUILD_PLATFORM              -- esbuild's `platform`, node by default.
// STASIS_TEST_ESBUILD_PLAIN=1               -- build without the plugin, for the output a capture's must equal.
//                                              With STASIS_TEST_PRELOAD=0.

import { resolve } from 'node:path'
import * as esbuild from 'esbuild'

import { entriesOf, jsonEnv, pluginOptions, preload, writePreload } from './plugin-run.helper.js'

const [entry] = entriesOf(1)
preload()
const { StasisEsbuild } = await import('../stasis/src/esbuild.js')

await esbuild.build({
  entryPoints: [resolve(entry)],
  bundle: true,
  outdir: 'dist',
  platform: process.env.STASIS_TEST_ESBUILD_PLATFORM ?? 'node',
  format: 'esm',
  logLevel: 'silent',
  loader: { '.png': 'file', '.svg': 'file', '.woff2': 'file' },
  external: jsonEnv('ESBUILD_EXTERNAL'),
  alias: jsonEnv('ESBUILD_ALIAS'),
  plugins: process.env.STASIS_TEST_ESBUILD_PLAIN === '1' ? [] : [new StasisEsbuild(pluginOptions)],
})

writePreload()
