// Test harness: a webpack build with the StasisWebpack plugin, the cwd its project root, writing the stasis state after.
// See tests/plugin-run.helper.js for the options every such harness takes.
//
// Usage: node tests/webpack-run.helper.js <entry>
// STASIS_TEST_WEBPACK=5 -- build with webpack 5 (tests/webpack5.test.js) rather than 4 (tests/webpack.test.js).

import { resolve, join } from 'node:path'
import { rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'

import { entriesOf, jsonEnv, pluginOptions, preload, writePreload } from './plugin-run.helper.js'

// Loaders (e.g. file-loader) live in the workspace node_modules, not the temp build dir,
// so point webpack's loader resolver there.
const workspaceNodeModules = join(import.meta.dirname, '..', 'node_modules')

const entries = entriesOf(1)
preload()
const { default: webpack } = await import(process.env.STASIS_TEST_WEBPACK === '5' ? 'webpack5' : 'webpack')
const { StasisWebpack } = await import('../stasis/src/webpack.js')

// STASIS_TEST_WEBPACK_RULES (JSON) -- optional module.rules, e.g. routing png/svg
// through file-loader so the build mirrors a real asset-copying config. Each rule's
// `test` arrives as a string and is revived into a RegExp (JSON can't carry one).
const rules = jsonEnv('WEBPACK_RULES')?.map((r) => (typeof r.test === 'string' ? { ...r, test: new RegExp(r.test) } : r))

// STASIS_TEST_WEBPACK_OUTDIR -- when set, webpack writes its build output to this
// directory (instead of a throwaway tmpdir). Used by round-trip tests that need to
// compare capture-mode output against load-mode output byte-for-byte.
const outdirEnv = process.env.STASIS_TEST_WEBPACK_OUTDIR
const dist = outdirEnv ?? await mkdtemp(join(tmpdir(), 'stasis-webpack-test-'))
// STASIS_TEST_WEBPACK_TARGET -- override webpack's `target` (default 'node'), e.g.
// 'electron-main' to exercise a target whose externals preset externalizes 'electron'.
const target = process.env.STASIS_TEST_WEBPACK_TARGET || 'node'
// STASIS_TEST_WEBPACK_EXTERNALS (JSON) -- optional webpack `externals` (e.g.
// { "some-lib": "commonjs some-lib" }) so the build externalizes a bare module by
// user config rather than a target preset -- the generic "externalized, not bundled,
// not an edge" case the load-mode defer must handle for ANY external.
const externals = jsonEnv('WEBPACK_EXTERNALS')
try {
  const compiler = webpack({
    mode: 'none',
    target,
    entry: resolve(process.cwd(), entries[0]),
    output: { path: dist, filename: 'bundle.js' },
    ...(externals ? { externals } : {}),
    ...(rules ? { module: { rules }, resolveLoader: { modules: [workspaceNodeModules, 'node_modules'] } } : {}),
    plugins: [new StasisWebpack(pluginOptions)],
  })

  const stats = await promisify(compiler.run.bind(compiler))()
  if (stats.hasErrors()) {
    console.error(stats.toString({ colors: false, errors: true, errorDetails: true }))
    process.exit(1)
  }
} finally {
  if (!outdirEnv) await rm(dist, { recursive: true, force: true })
}

writePreload()
