import { describe, test } from 'node:test'
import { existsSync, renameSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

import { repoPath, writeBundleJson, writeTree } from './files.helper.js'
import { ASSETS, dropLock, pluginOpts, pluginTests, readCaptured, readLock, sidecar, standalone, stasisEnv } from './plugin-tests.helper.js'
import { CONCURRENCY } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

const webpackTests = (env) => pluginTests({
  name: 'webpack',
  env,
  output: 'bundle.js',
  imported: (name) => new RegExp(`require\\("${name}"\\)`),
  missing: /Can't resolve '[^']*hello[^]*\/src\/hello\.js doesn't exist/,
})
const webpack = webpackTests()
const webpack5 = webpackTests({ STASIS_TEST_WEBPACK: '5' })

const ELECTRON = ['bundle=load defers externals (electron under target:electron-main) to webpack', ['electron'], { STASIS_TEST_WEBPACK_TARGET: 'electron-main' }]

// Two bs58 edges, one of them nested: example, a file: dependency linked in, requires its own bs58, and the top-level
// base58check requires the top-level one. By afterResolve, webpack 4 gives the latter's issuer as example/index.js still
// (resourceResolveData.context.issuer is an earlier resolution's), where it would conflict with example's own.
const nestedEdges = ({ build }) => withTmp(async (t, tmp) => {
  const pkg = (name, version, index) => ({ 'package.json': { name, version, main: 'index.js' }, 'index.js': index })
  writeTree(tmp, { 'package.json': { name: 'root', version: '0.0.0', private: true }, 'pnpm-workspace.yaml': '' })
  writeTree(join(tmp, 'node_modules/bs58'), pkg('bs58', '3.1.0', 'module.exports = { v: 3 }\n'))
  writeTree(join(tmp, 'node_modules/base58check'), pkg('base58check', '2.0.0', "const bs58 = require('bs58')\nmodule.exports = { v: 2, bs58 }\n"))
  writeTree(join(tmp, 'example'), pkg('example', '0.0.0', "require('bs58')\nrequire('base58check')\n"))
  writeTree(join(tmp, 'example/node_modules/bs58'), pkg('bs58', '6.0.0', 'module.exports = { v: 6 }\n'))
  symlinkSync('../example', join(tmp, 'node_modules/example'), 'dir')

  await build(t, tmp, stasisEnv({ lock: 'add' }), 'node_modules/example/index.js')
  t.assert.deepStrictEqual(readLock(tmp).imports['*'], {
    'example/index.js': { bs58: 'example/node_modules/bs58/index.js', base58check: 'node_modules/base58check/index.js' },
    'node_modules/base58check/index.js': { bs58: 'node_modules/bs58/index.js' },
  })
})

describe('StasisWebpack (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  const { build, capture, load, cleanDir, inFixture, leavesLockfile, rejects, defers } = webpack
  webpack.coreTests()
  webpack.sharedTests()

  defers('bundle=load defers Node built-ins to webpack instead of looking them up in the bundle', ['constants', 'path'])
  defers(...ELECTRON)
  defers('bundle=load defers a user-configured webpack `externals` entry to webpack', ['fake-external-lib'], {
    STASIS_TEST_WEBPACK_EXTERNALS: JSON.stringify({ 'fake-external-lib': 'commonjs fake-external-lib' }),
  })

  // Load mode takes the edges of the modules it serves only. In this scope src/ isn't, so webpack resolves its imports of a
  // package itself, on disk, before it is served the attested bytes: without node_modules there, the build fails. In full
  // scope the bundle suffices.
  test('node_modules scope bundle=load after node_modules is deleted: known architectural gap (TODO)', { skip: 'see comment' })

  // Without a preload in the plugin's stasis-core, a separate copy from the binary's, EXODUS_STASIS_LOCK still says that
  // `stasis run` covers the lockfile, and the plugin's State is a sidecar to it, at its own bundle and lockfile.
  test('no-ambient plugin under stasis run (env-var detected) accepts default lock=add', inFixture('full', async (t, dir) => {
    dropLock(dir)
    const lockFile = join(dir, 'sources.stasis.lock.json')
    const bundleFile = join(dir, 'sources.stasis.code.br')
    await build(t, dir, { ...standalone({ bundleFile }), ...stasisEnv({ lock: 'add', bundle: 'add' }), EXODUS_STASIS_LOCK_FILE: lockFile })
    t.assert.ok(existsSync(lockFile))
    t.assert.ok(existsSync(bundleFile))
    t.assert.ok(!existsSync(join(dir, 'stasis.lock.json')), "the binary's lockfile must be left to it")
  }))

  const frozenAssets = pluginOpts({ lock: 'frozen', resources: ASSETS })
  leavesLockfile('file-loader frozen run passes against the committed asset hashes', { fixture: 'assets', env: frozenAssets })
  rejects('file-loader frozen run rejects a tampered asset', {
    fixture: 'assets',
    files: { 'src/icon.svg': '<svg>tampered</svg>\n' },
    env: frozenAssets,
    reason: /Conflict for "src\/icon\.svg"/,
  })

  test('regression: webpack 4 stale rrd.context.issuer does not collapse two distinct (issuer, bs58) edges', nestedEdges(webpack))

  // ----- package.json "imports" subpaths rewritten by babel-plugin-module-resolver ---------
  //
  // webpack 4 has no imports-field support: `require('#app/abc.js')` builds only where a babel loader rewrites it, before
  // webpack's parser sees it, to `../abc.js`. The plugin patches the function module-resolver rewrites by, to key the edge
  // by the original, portable specifier: lib/utils.js's `mapPathString` in v3, which is installed here, and
  // lib/mapPath.js's default export in v4 and v5, faked.

  const BABEL_LOADER = `'use strict'
const babel = require('@babel/core')
const plugin = require.resolve('babel-plugin-module-resolver')
module.exports = function (source) {
  const alias = { '^(?:#app|#alt|~lib)/(.+)': './src/\\\\1' }
  return babel.transformSync(source, { babelrc: false, configFile: false, filename: this.resourcePath, plugins: [[plugin, { cwd: this.rootContext, alias }]] }).code
}
`
  const FAKE_V5 = {
    'node_modules/babel-plugin-module-resolver/package.json': { name: 'babel-plugin-module-resolver', version: '5.0.3' },
    'node_modules/babel-plugin-module-resolver/lib/mapPath.js': `'use strict'
exports.default = (nodePath, state) => nodePath.replaceWith({ value: nodePath.node.value.replace('#app', '..') })
`,
    'loader.cjs': `'use strict'
const mapPath = require('babel-plugin-module-resolver/lib/mapPath')
module.exports = function (source) {
  return source.replace(/'(#app\\/[^']+)'/, (_, value) => {
    const nodePath = { node: { value }, replaceWith(node) { this.node = node } }
    mapPath.default(nodePath, { file: { opts: { filename: this.resourcePath } } })
    return "'" + nodePath.node.value + "'"
  })
}
`,
  }

  const SUBPATH_ENTRY = 'src/nested/entry.js'
  // A project whose entry requires `specifiers`, each of src/abc.js, built with a loader -> its env. The node_modules are
  // this repository's unless `files` has its own, for the loader and the plugin to load the same module-resolver.
  const subpathProject = (dir, specifiers, files) => {
    writeTree(dir, {
      'package.json': { name: 'subpath-app', version: '0.0.0', private: true, imports: { '#app/*': './src/*', '#alt/*': './src/*' } },
      'pnpm-workspace.yaml': '',
      'src/abc.js': 'module.exports = 42\n',
      [SUBPATH_ENTRY]: `console.log(${specifiers.map((specifier) => `require('${specifier}')`).join(', ')})\n`,
      'loader.cjs': BABEL_LOADER,
      ...files,
    })
    if (!files) symlinkSync(repoPath('node_modules'), join(dir, 'node_modules'), 'dir')
    return { STASIS_TEST_WEBPACK_LOADER: join(dir, 'loader.cjs') }
  }

  for (const [title, specifiers, edges, files] of [
    ["module-resolver (v4v5) rewrite of a '#'-subpath is captured under the ORIGINAL key", ['#app/abc.js'], ['#app/abc.js'], FAKE_V5],
    ["REAL babel-plugin-module-resolver rewrite of a '#'-subpath is captured under the ORIGINAL key", ['#app/abc.js'], ['#app/abc.js']],
    // Any other alias is no subpath import, for a load to resolve by its name.
    ["module-resolver rewrite of a NON-'#' alias keeps webpack's resolved key", ['~lib/abc.js'], ['../abc.js']],
    ["two '#'-subpaths collapsing to one relative request both keep their original keys", ['#app/abc.js', '#alt/abc.js'], ['#app/abc.js', '#alt/abc.js']],
  ]) {
    test(title, withTmp(async (t, dir) => {
      const env = subpathProject(dir, specifiers, files)
      await build(t, dir, { ...stasisEnv({ lock: 'add' }), ...env }, SUBPATH_ENTRY)
      t.assert.deepStrictEqual(readLock(dir).imports['*'], { [SUBPATH_ENTRY]: Object.fromEntries(edges.map((edge) => [edge, 'src/abc.js'])) })
    }))
  }

  // The bundle holds the source as written, which no loader rewrites here: only the edge can resolve it. The output has the
  // request in its comments, so differs from the capture's.
  test("bundle=load resolves a '#'-subpath via the recovered key in a clean dir", withTmp(async (t, tmp) => {
    const dir = join(tmp, 'app')
    await capture(t, dir, subpathProject(dir, ['#app/abc.js']), SUBPATH_ENTRY)
    t.assert.match(await load(t, cleanDir(dir), {}, SUBPATH_ENTRY), /module\.exports = 42/)
  }))
})

// Smoke coverage of webpack 5, whose module factory hands the plugin's hooks data of another shape.
describe('StasisWebpack5 (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  const { build, capture, inFixture, cleanDir, roundTrip, defers } = webpack5
  webpack5.coreTests()

  defers('bundle=load defers bare and node:-prefixed builtins to webpack', ['constants', 'node:os'])
  defers(...ELECTRON)
  test('captures the file:-dep + nested-bs58 topology with correct edge attribution', nestedEdges(webpack5))

  // The sidecar's bundle has the edge to src/hello.js, and only the preload's the file.
  test('sidecar bundle=load serves an in-scope file the sidecar lacks from the parent bundle', inFixture('full', async (t, dir) => {
    const captured = await capture(t, dir)
    const clean = cleanDir(dir)
    const bundle = readCaptured(clean)
    delete bundle.sources['.'].files['src/hello.js']
    writeBundleJson(join(clean, 'sidecar.br'), bundle)
    const env = sidecar(...['snapshot.br', 'sidecar.br'].map((file) => ({ scope: 'full', lock: 'none', bundle: 'load', bundleFile: join(clean, file) })))
    t.assert.equal(await build(t, clean, env), captured)
  }))

  // An entry has no edge to redirect it by, so webpack's resolver stat()s src/ itself, which the bundle has to answer.
  test('bundle=load resolves a directory entry by stat-ing the in-bundle directory', inFixture('full', async (t, dir) => {
    renameSync(join(dir, 'src/entry.js'), join(dir, 'src/index.js'))
    dropLock(dir)
    await roundTrip(t, dir, {}, 'src')
  }))
})
