// Test harness: a webpack build with the StasisWebpack plugin, the cwd its project root, into dist/, writing the stasis
// state after. See tests/plugin-run.helper.js for the options every such harness takes.
//
// Usage: node tests/webpack-run.helper.js <entry>
// STASIS_TEST_WEBPACK=5                -- build with webpack 5 rather than 4.
// STASIS_TEST_WEBPACK_LOADER           -- the path of a loader to run on every .js file.
// STASIS_TEST_WEBPACK_TARGET           -- webpack's `target`, node by default.
// STASIS_TEST_WEBPACK_EXTERNALS (JSON) -- webpack's `externals`.
// STASIS_TEST_WEBPACK_REPLACE (JSON)   -- the pattern and replacement of a NormalModuleReplacementPlugin, after stasis's.
// STASIS_TEST_WEBPACK_IGNORE           -- the pattern of an IgnorePlugin, after stasis's.

import { resolve } from 'node:path'
import { promisify } from 'node:util'

import { repoPath } from './files.helper.js'
import { entriesOf, jsonEnv, pluginOptions, preload, writePreload } from './plugin-run.helper.js'

const [entry] = entriesOf(1)
preload()
const { default: webpack } = await import(process.env.STASIS_TEST_WEBPACK === '5' ? 'webpack5' : 'webpack')
const { StasisWebpack } = await import('../stasis/src/webpack.js')

const loader = process.env.STASIS_TEST_WEBPACK_LOADER
const replace = jsonEnv('WEBPACK_REPLACE')
const ignore = process.env.STASIS_TEST_WEBPACK_IGNORE
const compiler = webpack({
  mode: 'none',
  target: process.env.STASIS_TEST_WEBPACK_TARGET ?? 'node',
  entry: resolve(entry),
  output: { path: resolve('dist'), filename: 'bundle.js' },
  externals: jsonEnv('WEBPACK_EXTERNALS'),
  module: { rules: [{ test: /\.(?:png|svg)$/u, use: 'file-loader' }, ...(loader ? [{ test: /\.js$/u, use: loader }] : [])] },
  // The loaders are this repository's, not the project's.
  resolveLoader: { modules: [repoPath('node_modules')] },
  plugins: [
    new StasisWebpack(pluginOptions),
    ...(replace ? [new webpack.NormalModuleReplacementPlugin(new RegExp(replace[0], 'u'), replace[1])] : []),
    ...(ignore ? [new webpack.IgnorePlugin({ resourceRegExp: new RegExp(ignore, 'u') })] : []),
  ],
})

const stats = await promisify(compiler.run.bind(compiler))()
if (stats.hasErrors()) {
  console.error(stats.toString({ colors: false, errors: true, errorDetails: true }))
  process.exit(1)
}

writePreload()
