// StasisMetro records Metro's resolutions under Metro's key, never `*`, which every lookup missing its own key falls
// back to: a Node lookup the captured run never made (other conditions) would be served Metro's file.
//
// White-box, like metro-fs.test.js, in this file's own process: the loader's record of a file Node requires is made as
// hooks.js makes it, and a mock Metro graph is fed to the plugin's serializer as Metro would (see metro-run.helper.js).
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { State } from '@exodus/stasis-core/state'
import { bundlerLookupOf } from '@exodus/stasis-core/util'
import { StasisMetro } from '@exodus/stasis-plugins/metro'

import { withTmp } from './tmp.helper.js'

const METRO_KEY = 'react-native (mainFields: react-native, browser, main)'
const NODE_REQUIRE = ['require', 'node', 'node-addons']

test('a Metro capture keeps Metro\'s resolutions under its key: a Node lookup under conditions the run never saw takes Node\'s', withTmp(async (t, tmp) => {
  const files = {
    'package.json': JSON.stringify({ name: 'app', version: '1.0.0' }),
    'pnpm-workspace.yaml': 'packages: []\n',
    'src/entry.js': "require('./shared.js')\n",
    'src/shared.js': "module.exports = require('pkg')\n",
    'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', version: '1.0.0', main: 'index.js', 'react-native': 'index.native.js' }),
    'node_modules/pkg/index.js': "exports.where = 'node'\n",
    'node_modules/pkg/index.native.js': "exports.where = 'native'\n",
  }
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    writeFileSync(join(tmp, rel), text)
  }
  const url = (rel) => pathToFileURL(join(tmp, rel)).href

  const capture = new State(tmp, { preload: true, scope: 'full', lock: 'add', bundle: 'add', childProcess: true })
  // As the loader records metro.config.js requiring a file the app shares.
  for (const rel of ['src/shared.js', 'node_modules/pkg/index.js']) capture.addFile(url(rel), { source: readFileSync(join(tmp, rel)), format: 'commonjs' })
  capture.addImport(url('src/shared.js'), 'pkg', url('node_modules/pkg/index.js'), { conditions: NODE_REQUIRE, format: 'commonjs' })
  // Metro resolves the app's import of it by pkg's `react-native` field.
  const mod = (rel, deps = []) => [join(tmp, rel), { path: join(tmp, rel), dependencies: new Map(deps.map(([name, to], i) => [String(i), { absolutePath: join(tmp, to), data: { name } }])) }]
  new StasisMetro().serializerHook({
    dependencies: new Map([mod('src/entry.js', [['./shared.js', 'src/shared.js']]), mod('src/shared.js', [['pkg', 'node_modules/pkg/index.native.js']]), mod('node_modules/pkg/index.native.js')]),
    entryPoints: new Set([join(tmp, 'src/entry.js')]),
  })
  capture.write()

  const edges = (imports, parent, spec) => Object.fromEntries([...imports].map(([key, byParent]) => [key, byParent.get(parent)?.get(spec)]).filter(([, target]) => target !== undefined))
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual(edges(bundle.imports, 'src/shared.js', 'pkg'), { [NODE_REQUIRE.join(', ')]: 'node_modules/pkg/index.js', [METRO_KEY]: 'node_modules/pkg/index.native.js' })
  t.assert.deepStrictEqual(edges(bundle.imports, 'src/entry.js', './shared.js'), { [METRO_KEY]: 'src/shared.js' })
  const lock = JSON.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(lock.imports['*'], undefined)
  t.assert.equal(lock.imports[METRO_KEY]['src/shared.js'].pkg, 'node_modules/pkg/index.native.js')

  const load = new State(tmp, { bundle: 'load', lock: 'frozen' })
  const lookup = (options) => load.getImport(url('src/shared.js'), 'pkg', options).url
  for (const conditions of [NODE_REQUIRE, ['development', ...NODE_REQUIRE]]) {
    t.assert.equal(lookup({ conditions }), url('node_modules/pkg/index.js'), conditions.join(', '))
  }
  // Metro's own, and a bundler plugin's naming no conditions.
  t.assert.equal(lookup(bundlerLookupOf({ metro: true })), url('node_modules/pkg/index.native.js'))
  t.assert.equal(lookup({}), url('node_modules/pkg/index.native.js'))
}))
