/* eslint-disable no-await-in-loop -- one bundle or build at a time: each writes over the last, or runs esbuild */
import { test } from 'node:test'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { Config } from '@exodus/stasis-core/config'
import { buildCommand } from '../stasis/src/cmd/build.js'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { bundlePlan, configEntries, readConfigDefine, readConfigEntries } from '../stasis/src/cmd/bundle-options.js'
import { pathsOf } from './bundle-cmd.helper.js'
import { readBundle, readBundleJson, readJson, readLockfile, writeBundleJson, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// The entries, define and production of a stasis.config.json, and the builds of one bundle each its own options.

const configure = (dir, config) => writeTree(dir, { 'stasis.config.json': config })

// A project with an app entry (platform files, for --metro) and a Node CLI entry.
const project = (dir, entries) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'index.js': "require('./a')\n",
  'a.ios.js': "module.exports = 'ios'\n",
  'a.android.js': "module.exports = 'android'\n",
  'cli.js': "require('./b')\n",
  'b.js': 'module.exports = 1\n',
  'stasis.config.json': entries && { entries },
})

const metro = { metro: true, platforms: ['ios'] }

// What `stasis bundle ...entries` with the flags `values` builds in `cwd`: the config's entries where none is given.
const plan = (cwd, entries, values = {}) => {
  const config = readConfigEntries(cwd)
  return bundlePlan({ cwd, entries: entries ?? configEntries(config), values, config })
}
const buildsOf = ({ builds }, ...options) => builds.map((build) => [build.entries, ...options.map((name) => build[name])])
const setThere = (flag, entry) => ({ message: `--${flag} can't be given for ${entry}, whose options stasis.config.json's entries set: set it there` })

// The bundle bundleCommand() writes, and the one `stasis bundle ...args` does.
const bundleIn = async (cwd, options) => {
  await bundleCommand({ cwd, ...options })
  return readBundle(join(cwd, options.output ?? 'stasis.code.br'))
}
const cliBundle = async (t, cwd, ...args) => {
  const { status, stderr } = await runCli(['bundle', ...args], { cwd })
  t.assert.equal(status, 0, stderr)
  return readBundle(join(cwd, 'stasis.code.br'))
}

const valuesOf = (config) => [...config].map(([key, { values }]) => [key, values])

// --- The config's entries ---------------------------------------------------------------------

test('readConfigEntries is null without a stasis.config.json or its entries', withTmp((t, tmp) => {
  for (const config of [undefined, { scope: 'full' }, { lock: 'frozen', extra: ['a.js'] }]) {
    configure(tmp, config)
    t.assert.equal(readConfigEntries(tmp), null, JSON.stringify(config))
  }
}))

test('readConfigEntries reads each entry\'s options as the flags they alias', withTmp((t, tmp) => {
  const cli = 'node_modules/@react-native-community/cli/build/bin.js'
  configure(tmp, { entries: {
    './src/index.js': { metro: true, 'metro-resolver': true, flow: true, jsx: false, platforms: ['ios', 'android'], resources: 'png,svg' },
    [cli]: { metro: false, conditions: ['node', 'require'] },
  } })
  t.assert.deepStrictEqual([...readConfigEntries(tmp)], [
    ['src/index.js', { entry: './src/index.js', values: { metro: true, 'metro-resolver': true, flow: true, platforms: ['ios,android'], resources: 'png,svg' } }],
    // React Native's CLI beside a `metro: true` entry: the build's.
    [cli, { entry: cli, values: { conditions: 'node,require' }, reason: 'build', metroTool: true }],
  ])
}))

test('readConfigEntries refuses what is no entry\'s options', withTmp((t, tmp) => {
  for (const [entries, message] of [
    [['index.js'], /entries must be an object of each entry's stasis bundle options/u],
    [{ '../index.js': {} }, /entries "\.\.\/index\.js": an entry must be a path relative to the directory of stasis\.config\.json/u],
    [{ '/abs/index.js': {} }, /an entry must be a path relative/u],
    [{ 'index.js': {}, './index.js': {} }, /entries "\.\/index\.js" names the same entry as "index\.js"/u],
    [{ 'index.js': true }, /entries "index\.js" must be an object of stasis bundle options/u],
    [{ 'index.js': { minify: true } }, /entries "index\.js": unknown option "minify"/u],
    [{ 'index.js': { output: 'x.br' } }, /output is the bundle's option, not an entry's: pass --output/u],
    [{ 'index.js': { 'lockfile-only': true } }, /lockfile-only is the bundle's option, not an entry's: pass --lockfile-only/u],
    [{ 'index.js': { metro: 'yes' } }, /metro must be true or false/u],
    [{ 'index.js': { platforms: 3 } }, /platforms must be a string or an array of strings/u],
    [{ 'index.js': { tsconfig: ['a.json'] } }, /tsconfig must be a string$/u],
    [{ 'cli.js': { reason: 'runtime' } }, 'stasis.config.json: entries "cli.js": reason must be "build", "tool" or "test", got "runtime"'],
    [{ 'index.js': { define: { __DEV__: false } } }, /entries "index\.js": define must be a string or an array of strings/u],
  ]) {
    configure(tmp, { entries })
    t.assert.throws(() => readConfigEntries(tmp), { message }, JSON.stringify(entries))
  }
  configure(tmp, '{')
  t.assert.throws(() => readConfigEntries(tmp), { message: 'stasis.config.json is not valid JSON' })
}))

// Two apps and what no pattern takes: a dot directory's, and a dependency's.
const apps = (dir, config) => writeTree(dir, {
  'package.json': { name: 'apps', version: '1.0.0' },
  'apps/b/src/index.js': "require('./own')\n",
  'apps/b/src/own.js': 'module.exports = 2\n',
  'apps/a/src/index.js': "require('../../../lib/shared')\n",
  'apps/a/src/worker.ts': 'export default 1\n',
  'apps/.cache/src/index.js': '',
  'apps/a/node_modules/dep/index.js': '',
  'lib/shared.js': 'module.exports = 1\n',
  'stasis.config.json': config,
})

test('readConfigEntries takes a glob pattern as the paths it matches, each an entry of its options', withTmp((t, tmp) => {
  apps(tmp)
  const read = (entries, config) => {
    configure(tmp, { ...config, entries })
    return readConfigEntries(tmp)
  }
  t.assert.deepStrictEqual([...read({ 'apps/*/src/index.js': { jsx: true }, 'lib/shared.js': {} })], [
    ['apps/a/src/index.js', { entry: 'apps/*/src/index.js', values: { jsx: true } }],
    ['apps/b/src/index.js', { entry: 'apps/*/src/index.js', values: { jsx: true } }],
    ['lib/shared.js', { entry: 'lib/shared.js', values: {} }],
  ], 'sorted, no dot directory')
  // As Node's glob reads it, past a leading `./`; `**` skips a node_modules, and no pattern reaches into one.
  for (const [pattern, keys] of [
    ['apps/**/index.js', ['apps/a/src/index.js', 'apps/b/src/index.js']],
    ['apps/*/node_modules/*/index.js', ['apps/*/node_modules/*/index.js']],
    ['./apps/*/src/*.{js,ts}', ['apps/a/src/index.js', 'apps/a/src/worker.ts', 'apps/b/src/index.js', 'apps/b/src/own.js']],
    ['apps/!(a)/src/[io]*.js', ['apps/b/src/index.js', 'apps/b/src/own.js']],
    ['apps/.*/src/index.js', ['apps/.cache/src/index.js']],
  ]) t.assert.deepStrictEqual([...read({ [pattern]: {} }).keys()], keys, pattern)
  // Matching nothing, it stands for itself, as a shell's: a missing entry, or a file of that very name.
  t.assert.deepStrictEqual([...read({ 'nope/*/index.js': { jsx: true } })], [['nope/*/index.js', { entry: 'nope/*/index.js', values: { jsx: true } }]])
  writeTree(tmp, { 'app/[id].js': '' })
  t.assert.deepStrictEqual([...read({ './app/[id].js': {} })], [['app/[id].js', { entry: './app/[id].js', values: {} }]])
  // The config's own define is each JS match's, and an entry's rules are held once.
  const typed = read({ 'apps/a/src/*': { allowedPaths: ['apps/a'] }, 'contracts/*.sol': {} }, { define: 'A=1' })
  t.assert.deepStrictEqual(valuesOf(typed), [['apps/a/src/index.js', { define: ['A=1'] }], ['apps/a/src/worker.ts', { define: ['A=1'] }], ['contracts/*.sol', {}]])
  t.assert.equal(typed.get('apps/a/src/index.js').policy, typed.get('apps/a/src/worker.ts').policy)
  // With no entry given: each as written, a pattern's as matched.
  t.assert.deepStrictEqual(configEntries(read({ './lib/shared.js': {}, 'apps/*/src/index.js': {}, 'nope/*.js': {} })), ['./lib/shared.js', 'apps/a/src/index.js', 'apps/b/src/index.js', 'nope/*.js'])
  t.assert.deepStrictEqual(configEntries(null), [])
}))

test('readConfigEntries refuses two keys naming the same file, a pattern and a path or two patterns, and a pattern walking through . or .. or matching out of the directory', withTmp((t, tmp) => {
  apps(tmp)
  const refused = (entries, message) => {
    configure(tmp, { entries })
    t.assert.throws(() => readConfigEntries(tmp), { message })
  }
  refused({ 'apps/*/src/index.js': {}, 'apps/b/src/index.js': { jsx: true } }, 'stasis.config.json: entries "apps/b/src/index.js" names the same entry as "apps/*/src/index.js": apps/b/src/index.js')
  refused({ './apps/b/src/index.js': {}, 'apps/*/src/index.js': {} }, 'stasis.config.json: entries "apps/*/src/index.js" names the same entry as "./apps/b/src/index.js": apps/b/src/index.js')
  refused({ 'apps/*/src/index.js': {}, 'apps/**/*.ts': {}, 'apps/{a,c}/src/*.js': {} }, 'stasis.config.json: entries "apps/{a,c}/src/*.js" names the same entry as "apps/*/src/index.js": apps/a/src/index.js')
  // A path's `..` is resolved; a pattern's would be walked by the glob alone, which `stasis build` has none of.
  configure(tmp, { entries: { './apps/a/../b/src/index.js': {} } })
  t.assert.deepStrictEqual([...readConfigEntries(tmp).keys()], ['apps/b/src/index.js'])
  for (const pattern of ['apps/*/../a/src/index.js', '{apps/a,lib}/../lib/shared.js', '{./apps,lib}/*.js', './apps/./*/src/index.js', '{..,apps}/*.js']) {
    refused({ [pattern]: {} }, `stasis.config.json: entries ${JSON.stringify(pattern)}: a glob pattern may hold no . or .. segment but a leading ./`)
  }
  const outside = /an entry must be a path relative to the directory of stasis\.config\.json, within it$/u
  refused({ '../*.js': {} }, outside)
  writeTree(tmp, { 'sub/a.js': '', 'sub/stasis.config.json': { entries: { '..{,x}/lib/*.js': {} } } })
  t.assert.throws(() => readConfigEntries(join(tmp, 'sub')), { message: outside }, 'a brace list building a .. to climb out')
}))

// --- The builds they plan ---------------------------------------------------------------------

test('bundlePlan builds what a pattern matches with its options, an entry given among them too', withTmp((t, tmp) => {
  apps(tmp, { entries: { 'apps/*/src/index.js': { jsx: true, allowedPaths: ['apps', 'lib'] }, 'apps/a/src/*.ts': { typescript: true }, 'lib/*.js': { jsx: true } } })
  t.assert.deepStrictEqual(plan(tmp).builds.map((b) => [b.entries, b.jsx, b.typescript, b.policy?.label]), [
    [['apps/a/src/index.js', 'apps/b/src/index.js'], true, false, 'stasis.config.json: entries "apps/*/src/index.js"'],
    [['apps/a/src/worker.ts'], false, true, undefined],
    [['lib/shared.js'], true, false, undefined],
  ])
  t.assert.deepStrictEqual(buildsOf(plan(tmp, ['./apps/b/src/index.js']), 'jsx'), [[['./apps/b/src/index.js'], true]])
  t.assert.throws(() => plan(tmp, ['apps/b/src/index.js'], { flow: true }), setThere('flow', 'apps/b/src/index.js'))
  t.assert.throws(() => plan(tmp, ['apps/b/src/index.js', 'apps/b/src/own.js']),
    { message: "stasis.config.json's entries name apps/b/src/index.js but not apps/b/src/own.js: bundle either the entries it names or others, not both" })
  // The pattern itself, given, is no entry it names: a shell would have expanded it.
  t.assert.deepStrictEqual(plan(tmp, ['apps/*/src/index.js'], { flow: true }).entries, ['apps/*/src/index.js'])
}))

test('bundlePlan builds unnamed entries with the flags, as without the config', withTmp(async (t, tmp) => {
  project(tmp, { 'index.js': metro })
  const { entries, jsx, metro: byMetro, output, builds } = plan(tmp, ['cli.js'], { jsx: true, output: 'x.br' })
  t.assert.deepStrictEqual([entries, jsx, byMetro, output, builds], [['cli.js'], true, false, 'x.br', undefined])
  // Its consent rules don't apply either: a flag that runs the project's code is just the flag.
  const consented = plan(tmp, ['cli.js', 'b.js'], { ...metro, 'metro-resolver': true, babel: true })
  t.assert.deepStrictEqual([consented.entries, consented.metroResolver, consented.babel], [['cli.js', 'b.js'], true, true])
  t.assert.deepStrictEqual((await bundleIn(tmp, plan(tmp, ['cli.js'], { mainFields: 'main' }))).reason, { bundle: ['b.js', 'cli.js'] })
}))

test('bundlePlan builds named entries with their own options, the same ones together', withTmp((t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: ['ios', 'android'], jsx: true }, 'cli.js': { metro: false }, 'b.js': {} })
  const planned = plan(tmp, ['index.js', 'cli.js', './b.js'], { lockfile: 'l.json', add: true })
  t.assert.deepStrictEqual([planned.entries, planned.lockfile, planned.add], [undefined, 'l.json', true])
  t.assert.deepStrictEqual(buildsOf(planned, 'metro', 'platforms', 'jsx'), [
    [['index.js'], true, ['ios', 'android'], true],
    [['cli.js', './b.js'], false, [], false],
  ])
}))

test('bundlePlan refuses flags for named entries, and naming only some', withTmp((t, tmp) => {
  project(tmp, { 'index.js': metro, 'cli.js': {} })
  t.assert.throws(() => plan(tmp, ['index.js'], { jsx: true }), setThere('jsx', 'index.js'))
  t.assert.throws(() => plan(tmp, ['index.js', 'b.js']),
    { message: "stasis.config.json's entries name index.js but not b.js: bundle either the entries it names or others, not both" })
  configure(tmp, { entries: { 'index.js': { metro: true } } })
  t.assert.throws(() => plan(tmp, ['index.js']), { message: 'stasis.config.json: entries "index.js": --metro requires --platforms' })
}))

test('bundlePlan takes an option that runs the project\'s code from the config only with its flag as consent', withTmp((t, tmp) => {
  project(tmp, { 'index.js': { ...metro, 'metro-resolver': true }, 'cli.js': metro, 'b.js': {} })
  // Set for an entry, but not given.
  t.assert.throws(() => plan(tmp, ['index.js', 'cli.js']),
    { message: 'stasis.config.json: entries "index.js" sets metro-resolver, which runs the project\'s metro-resolver: pass --metro-resolver to allow it' })
  // Given, but set for none of the entries.
  t.assert.throws(() => plan(tmp, ['cli.js', 'b.js'], { 'metro-resolver': true }),
    { message: "--metro-resolver is given, but stasis.config.json's entries set metro-resolver for none of cli.js, b.js" })
  t.assert.throws(() => plan(tmp, ['index.js'], { 'metro-resolver': true, babel: true }),
    { message: "--babel is given, but stasis.config.json's entries set babel for none of index.js" })
  // Given, and set for some: it applies to those alone.
  t.assert.deepStrictEqual(buildsOf(plan(tmp, ['index.js', 'cli.js'], { 'metro-resolver': true }), 'metroResolver'), [[['index.js'], true], [['cli.js'], false]])
  configure(tmp, { entries: { 'index.js': { ...metro, babel: true } } })
  t.assert.throws(() => plan(tmp), { message: 'stasis.config.json: entries "index.js" sets babel, which runs the project\'s Babel config: pass --babel to allow it' })
  // cargo-target runs rustc: its consent is the flag with the same value.
  configure(tmp, { entries: { 'a.rs': { 'cargo-target': 'host' }, 'b.rs': {} } })
  t.assert.throws(() => plan(tmp, ['a.rs']),
    { message: 'stasis.config.json: entries "a.rs" sets cargo-target=host, which runs rustc: pass --cargo-target=host to allow it' })
  t.assert.throws(() => plan(tmp, ['a.rs', 'b.rs'], { 'cargo-target': 'aarch64-apple-darwin' }),
    { message: "--cargo-target=aarch64-apple-darwin is given, but stasis.config.json's entries set cargo-target=aarch64-apple-darwin for none of a.rs, b.rs" })
  t.assert.deepStrictEqual(buildsOf(plan(tmp, ['a.rs', 'b.rs'], { 'cargo-target': 'host' }), 'cargoTarget'), [[['a.rs'], 'host'], [['b.rs'], null]])
}))

test('bundlePlan takes an entry\'s flow and babel-aliases from the config alone, as neither runs the project\'s code', withTmp((t, tmp) => {
  // Its Flow types are stripped with stasis's own flow-remove-types; its aliases are a JSON file, read.
  project(tmp, { 'index.js': { ...metro, 'babel-aliases': 'aliases.json' }, 'cli.js': { flow: true }, 'b.js': {} })
  t.assert.deepStrictEqual(buildsOf(plan(tmp), 'flow', 'babelAliases'), [
    [['index.js'], true, 'aliases.json'], // flow as Metro has it
    [['cli.js'], true, undefined],
    [['b.js'], false, undefined],
  ])
  // Options like any other: set there, not as a flag.
  t.assert.throws(() => plan(tmp, ['cli.js'], { flow: true }), setThere('flow', 'cli.js'))
  t.assert.throws(() => plan(tmp, ['index.js'], { 'babel-aliases': 'aliases.json' }), setThere('babel-aliases', 'index.js'))
  configure(tmp, { entries: { 'index.js': { 'babel-aliases': 'aliases.json' } } })
  t.assert.throws(() => plan(tmp), { message: 'stasis.config.json: entries "index.js": --babel-aliases is only valid with --metro' })
}))

// --- Bundles of several builds ----------------------------------------------------------------

test('bundleCommand builds each of builds and writes their union: bundle:metro beside bundle', withTmp(async (t, tmp) => {
  project(tmp)
  const bundle = await bundleIn(tmp, {
    lockfile: 'stasis.lock.json',
    builds: [{ entries: ['index.js'], metro: true, platforms: ['ios', 'android'] }, { entries: ['cli.js'] }],
  })
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['cli.js', 'index.js'])
  t.assert.deepStrictEqual(bundle.reason, { 'bundle': ['b.js', 'cli.js'], 'bundle:metro': ['a.android.js', 'a.ios.js', 'index.js'] })
  // The lockfile attests both builds' files.
  const lock = readLockfile(join(tmp, 'stasis.lock.json'))
  t.assert.deepStrictEqual(Object.keys(lock.modules.get('.').files).toSorted(), ['a.android.js', 'a.ios.js', 'b.js', 'cli.js', 'index.js'])
}))

test('bundleCommand refuses builds with entries, or whose bundles are rooted apart', withTmp(async (t, tmp) => {
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['index.js'], builds: [{ entries: ['cli.js'] }] }),
    { message: "bundleCommand: entries can't be combined with builds (each build sets its own)" })
  // A workspace package: a Node build's paths are relative to the workspace root, a Metro build's to cwd.
  writeTree(tmp, { 'package.json': { name: 'root', version: '1.0.0' } })
  const pkg = join(tmp, 'pkg')
  project(pkg)
  await t.assert.rejects(bundleCommand({ cwd: pkg, builds: [{ entries: ['index.js'], ...metro }, { entries: ['cli.js'] }] }),
    { message: /^bundleCommand: index\.js and cli\.js can't be bundled together: their bundles' paths are relative to different roots/u })
}))

// `pkg`'s file for each condition, whose `where` is its name; and a project of `entries` logging what shared.js takes
// from it, by its `exports`.
const pkg = {
  node: 'node_modules/pkg/index.js',
  browser: 'node_modules/pkg/index.browser.js',
  development: 'node_modules/pkg/index.dev.js',
  worker: 'node_modules/pkg/index.worker.js',
}
const conditional = (dir, exports, entries) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0', type: 'module' },
  'node_modules/pkg/package.json': { name: 'pkg', version: '1.0.0', exports },
  ...Object.fromEntries(Object.entries(pkg).map(([where, path]) => [path, `export const where = '${where}'\n`])),
  'shared.js': "export { where } from 'pkg'\n",
  ...Object.fromEntries(entries.map((entry) => [entry, "import { where } from './shared.js'\nconsole.log(where)\n"])),
})

// What `parent` imports as `spec` in each of the `imports` of a bundle or lockfile, by its conditions.
const edgesOf = (imports, parent = 'shared.js', spec = 'pkg') => Object.fromEntries([...imports].map(([key, byParent]) => [key, byParent.get(parent)?.get(spec)]).filter(([, to]) => to))

// Vite's production client build, and the key its resolution of an edge builds resolve apart is under; and a Node
// build's two, with its own conditions.
const vite = { conditions: ['browser', 'production'], mainFields: ['browser', 'module', 'jsnext:main', 'jsnext', 'main'] }
const viteKey = 'module, browser, production (mainFields: browser, module, jsnext:main, jsnext, main)'
const nodeKeys = (target, extra = []) => ({
  [['node', 'import', 'module-sync', 'node-addons', ...extra].join(', ')]: target,
  [['require', 'node', 'node-addons', ...extra, 'module-sync'].join(', ')]: target,
})

// What `stasis build` of `entry` writes, as a bundler's build unless `options` say.
const buildOf = async (cwd, artifact, entry, options) => {
  const output = join(cwd, 'out', artifact, entry)
  await buildCommand({ cwd, artifact, entry, platform: 'browser', output, ...options })
  return readFileSync(output, 'utf8')
}
const asNode = { platform: 'node' }

// The bundle in `cwd` as one from before entryOptions, which records none.
const writeUnrecorded = (cwd) => writeBundleJson(join(cwd, 'unrecorded.code.br'), { ...readBundleJson(join(cwd, 'stasis.code.br')), entryOptions: undefined })

// `stasis run ...args` prints `expected`, under each of `nodeOptions`.
const stasisRun = (cwd, args, nodeOptions = '') => runCli(['run', ...args], { cwd, env: { NODE_OPTIONS: nodeOptions } })
const runs = (t, cwd, args, expected, nodeOptions) => Promise.all(nodeOptions.map(async (options) => {
  const { stdout, stderr } = await stasisRun(cwd, args, options)
  t.assert.equal(stdout, expected, `${options}: ${stderr}`)
}))

cliTest('bundleCommand keeps an edge builds resolve apart: none under `*`, a bundler\'s under its conditions and mainFields, each Node build\'s under its own conditions', withTmp(async (t, tmp) => {
  conditional(tmp, { browser: './index.browser.js', default: './index.js' }, ['app.js', 'api.js', 'worker.js'])
  const app = { entries: ['app.js'], ...vite }
  const api = { entries: ['api.js'] }
  const worker = (options) => ({ entries: ['worker.js'], ...options })
  const both = { [viteKey]: pkg.browser, ...nodeKeys(pkg.node) }
  for (const builds of [[app, api], [api, app]]) {
    t.assert.deepStrictEqual(edgesOf((await bundleIn(tmp, { lockfile: 'stasis.lock.json', builds })).imports), both)
    t.assert.deepStrictEqual(edgesOf(readLockfile(join(tmp, 'stasis.lock.json')).imports), both)
  }
  // Each takes its own: Node by its conditions, or others no key records, never the bundler's; stasis build as a bundler,
  // or as Node under --platform=node.
  await runs(t, tmp, ['--lock=ignore', '--bundle=load', 'api.js'], 'node\n', ['', '--conditions=development', '--no-addons'])
  t.assert.match(await buildOf(tmp, 'stasis.code.br', 'app.js'), /where = "browser"/u)
  t.assert.match(await buildOf(tmp, 'stasis.code.br', 'api.js', asNode), /where = "node"/u)
  // The lockfile alone holds a Node run to Node's resolutions, not the bundler's.
  rmSync(join(tmp, 'stasis.code.br'))
  await runs(t, tmp, ['--lock=frozen', 'api.js'], 'node\n', ['--conditions=development'])
  // Node builds whose conditions differ, each under its own.
  rmSync(join(tmp, 'stasis.lock.json'))
  const { imports: apart } = await bundleIn(tmp, { builds: [api, worker({ conditions: ['browser'] })] })
  t.assert.deepStrictEqual(edgesOf(apart), { ...nodeKeys(pkg.node), ...nodeKeys(pkg.browser, ['browser']) })
  t.assert.equal(apart.get('*').has('shared.js'), false)
  // Bundlers' apart each under its own, which stasis build of an entry takes as the bundle records its build.
  const main = { mainFields: ['main'] }
  const recorded = await bundleIn(tmp, { builds: [app, worker(main)] })
  t.assert.deepStrictEqual(edgesOf(recorded.imports), { [viteKey]: pkg.browser, 'module (mainFields: main)': pkg.node })
  t.assert.deepStrictEqual(Object.fromEntries(recorded.entryOptions), { 'app.js': vite, 'worker.js': main })
  t.assert.match(await buildOf(tmp, 'stasis.code.br', 'app.js'), /where = "browser"/u)
  t.assert.match(await buildOf(tmp, 'stasis.code.br', 'worker.js'), /where = "node"/u)
  // Of a bundle recording none, it is told to name it.
  writeUnrecorded(tmp)
  await t.assert.rejects(buildOf(tmp, 'unrecorded.code.br', 'app.js'), (error) => {
    t.assert.deepStrictEqual(error.cause.errors.map((e) => e.detail?.keys.toSorted()), [['module (mainFields: main)', viteKey]])
    return true
  })
  t.assert.match(await buildOf(tmp, 'unrecorded.code.br', 'app.js', vite), /where = "browser"/u)
  t.assert.match(await buildOf(tmp, 'unrecorded.code.br', 'worker.js', main), /where = "node"/u)

  // --add keeps them so where the bundle there keeps an edge apart, and refuses where its `*` edge could be either's.
  await bundleIn(tmp, { builds: [app, api] })
  const added = { ...both, ...nodeKeys(pkg.node, ['worker']) }
  t.assert.deepStrictEqual(edgesOf((await bundleIn(tmp, { add: true, ...worker({ conditions: ['worker'] }) })).imports), added)
  t.assert.deepStrictEqual(edgesOf((await bundleIn(tmp, { add: true, ...worker() })).imports), added)
  t.assert.deepStrictEqual(edgesOf((await bundleIn(tmp, { add: true, ...worker(main) })).imports), { ...added, 'module (mainFields: main)': pkg.node })
  await bundleIn(tmp, app)
  await t.assert.rejects(bundleCommand({ cwd: tmp, add: true, ...api }), {
    message: "bundleCommand: pkg from shared.js resolves to node_modules/pkg/index.browser.js in stasis.code.br, which records none of its builds as resolving it so, and apart in this one: bundle api.js, app.js in one run, which keeps each build's resolution",
  })
}))

// `dual`, which resolves apart by require() and import(), and legacy.cjs, which takes it by both.
const dual = {
  'package.json': { name: 'app', version: '1.0.0', type: 'module' },
  'node_modules/dual/package.json': { name: 'dual', version: '1.0.0', exports: { require: './c.cjs', import: './m.js' } },
  'node_modules/dual/c.cjs': "module.exports = 'cjs'\n",
  'node_modules/dual/m.js': "export default 'esm'\n",
  'legacy.cjs': "const cjs = require('dual')\nmodule.exports = import('dual').then((esm) => [esm.default, cjs])\n",
}
const dualEdges = {
  'node, import, module-sync, node-addons': 'node_modules/dual/m.js',
  'require, node, node-addons, module-sync': 'node_modules/dual/c.cjs',
}

cliTest('a frozen lockfile holds a Node run under conditions no key records to the import and the require() its edges resolve apart', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...dual, 'api.js': "import both from './legacy.cjs'\nconsole.log(...await both)\n" })
  await bundleCommand({ cwd: tmp, lockfile: 'stasis.lock.json', builds: [{ entries: ['api.js'] }] })
  t.assert.deepStrictEqual(edgesOf(readLockfile(join(tmp, 'stasis.lock.json')).imports, 'legacy.cjs', 'dual'), dualEdges)
  rmSync(join(tmp, 'stasis.code.br'))
  await runs(t, tmp, ['--lock=frozen', 'api.js'], 'esm cjs\n', ['', '--conditions=development'])
}))

cliTest('bundleCommand keeps a bundler\'s resolution apart where a Node build resolves an edge under require() and import() apart, or misses it', withTmp(async (t, tmp) => {
  const logs = "import both from './legacy.cjs'\nimport { web } from './probe.js'\nconsole.log(...await both, web)\n"
  writeTree(tmp, {
    ...dual,
    'node_modules/web/package.json': { name: 'web', version: '1.0.0', exports: { browser: './web.js' } },
    'node_modules/web/web.js': "export default 'web'\n",
    'probe.js': "export const web = await import('web').then(() => 'served', () => 'missed')\n",
    'app.js': logs,
    'api.js': logs,
    'worker.js': logs,
  })
  const { imports } = await bundleIn(tmp, { builds: [{ entries: ['app.js'], ...vite }, { entries: ['api.js'] }] })
  t.assert.deepStrictEqual(edgesOf(imports, 'legacy.cjs', 'dual'), { [viteKey]: 'node_modules/dual/c.cjs', ...dualEdges })
  t.assert.deepStrictEqual(edgesOf(imports, 'probe.js', 'web'), { [viteKey]: 'node_modules/web/web.js' })
  // Under conditions no key records, Node's resolution by its context, and its miss a miss.
  await runs(t, tmp, ['--lock=ignore', '--bundle=load', 'api.js'], 'esm cjs missed\n', ['', '--conditions=development'])
  // --add keeps an edge the bundle there keeps apart so, a Node build resolving it as the bundler does included.
  const { imports: added } = await bundleIn(tmp, { add: true, entries: ['worker.js'], conditions: ['browser'] })
  t.assert.equal(added.get('*').get('probe.js')?.has('web') ?? false, false)
  await runs(t, tmp, ['--lock=ignore', '--bundle=load', 'worker.js'], 'esm cjs served\n', ['--conditions=browser'])
  // So a later --add finds none of its own under `*`.
  await bundleCommand({ cwd: tmp, add: true, entries: ['api.js'] })
}))

// --- What a bundle records of its entries' builds ---------------------------------------------

const optionsOf = (dir, artifact = 'stasis.code.br') => (artifact.endsWith('.json')
  ? readJson(join(dir, artifact)).entryOptions
  : Object.fromEntries(readBundle(join(dir, artifact)).entryOptions))

// Entries of a bundler's build, another's, and Node's.
const worker = { conditions: ['worker'], mainFields: ['browser', 'module', 'main'] }
const workers = (dir) => {
  conditional(dir, { worker: './index.worker.js', browser: './index.browser.js', default: './index.js' }, ['app.js', 'worker.js', 'api.js'])
  configure(dir, { entries: { 'app.js': vite, 'worker.js': { conditions: 'worker', mainFields: 'browser,module,main' }, 'api.js': {} } })
}
// A plain Node build's entry records none.
const recordedOfWorkers = { 'app.js': vite, 'worker.js': worker }

test('stasis build of an entry looks its imports up as the bundle or lockfile records its build, the config not carried', withTmp(async (t, tmp) => {
  workers(tmp)
  const bundle = await bundleIn(tmp, plan(tmp, undefined, { lockfile: 'stasis.lock.json' }))
  t.assert.equal(bundle.sources.has('stasis.config.json'), false)
  const each = {
    [viteKey]: pkg.browser,
    'module, worker (mainFields: browser, module, main)': pkg.worker,
    ...nodeKeys(pkg.node),
  }
  t.assert.deepStrictEqual(edgesOf(bundle.imports), each)
  t.assert.deepStrictEqual(edgesOf(readLockfile(join(tmp, 'stasis.lock.json')).imports), each)
  for (const [artifact, kind] of [['stasis.code.br', 'bundle'], ['stasis.lock.json', 'lockfile']]) {
    t.assert.deepStrictEqual(optionsOf(tmp, artifact), recordedOfWorkers, artifact)
    for (const [entry, where, shown, options] of [
      ['app.js', /where = "browser"/u, '--conditions=browser,production --mainFields=browser,module,jsnext:main,jsnext,main'],
      ['worker.js', /where = "worker"/u, '--conditions=worker --mainFields=browser,module,main'],
      ['api.js', /where = "node"/u, null, asNode],
    ]) {
      const { result: built, warnings } = await captureWarningsAsync(() => buildOf(tmp, artifact, entry, options))
      t.assert.match(built, where, `${artifact} ${entry}`)
      t.assert.deepStrictEqual(warnings, [
        ...shown === null ? [] : [`[stasis] ${entry}: ${shown}, as ${artifact} records its build`],
        `[stasis] Built ${entry} from ${kind} ${artifact} to ${join(tmp, 'out', artifact, entry)}`,
      ])
    }
  }
}))

cliTest('stasis run takes a Node build\'s of what a bundle resolves apart, never a bundler\'s, and keeps what it records of the entries; stasis build, the build its flags name', withTmp(async (t, tmp) => {
  workers(tmp)
  await bundleCommand({ cwd: tmp, ...plan(tmp, undefined, { lockfile: 'stasis.lock.json' }) })
  // A bundler's condition named or not.
  await runs(t, tmp, ['--lock=frozen', '--bundle=load', 'api.js'], 'node\n', ['', '--conditions=worker'])
  const build = (...flags) => runCli(['build', '--output=out/app.js', '--platform=browser', ...flags, 'stasis.code.br', 'app.js'], { cwd: tmp })
  const named = await build('--conditions=worker', '--mainFields=browser,module,main')
  t.assert.equal(named.status, 0, named.stderr)
  t.assert.match(readFileSync(join(tmp, 'out/app.js'), 'utf8'), /where = "worker"/u)
  // A run that rewrites the lockfile and bundle.
  const run = await stasisRun(tmp, ['--lock=add', '--bundle=add', 'api.js'])
  t.assert.equal(run.status, 0, run.stderr)
  for (const artifact of ['stasis.lock.json', 'stasis.code.br']) t.assert.deepStrictEqual(optionsOf(tmp, artifact), recordedOfWorkers, artifact)
  // An entry bundled two ways records none: stasis build is told to name one.
  rmSync(join(tmp, 'stasis.lock.json'))
  await bundleCommand({ cwd: tmp, builds: [{ entries: ['app.js'], ...vite }, { entries: ['app.js'], ...worker }, { entries: ['worker.js'], ...worker }] })
  t.assert.deepStrictEqual(optionsOf(tmp), { 'worker.js': worker })
  const unnamed = await build()
  t.assert.notEqual(unnamed.status, 0)
  t.assert.match(unnamed.stderr, /name the entry's, as it was bundled, with --conditions=browser,production --mainFields=browser,module,jsnext:main,jsnext,main or --conditions=worker --mainFields=browser,module,main/u)
}))

test('a bundle records no entry\'s conditions in node_modules scope, which names no entry, and --add keeps the records in a lockfile it writes anew', withTmp(async (t, tmp) => {
  conditional(tmp, { browser: './index.browser.js', default: './index.js' }, [])
  const logs = "import { where } from 'pkg'\nconsole.log(where)\n"
  writeTree(tmp, { 'app.js': logs, 'api.js': logs })
  await bundleCommand({ cwd: tmp, entries: ['app.js'], scope: 'node_modules', conditions: ['browser'] })
  t.assert.deepStrictEqual(optionsOf(tmp), {})
  rmSync(join(tmp, 'stasis.code.br'))

  await bundleCommand({ cwd: tmp, entries: ['app.js'], ...vite, lockfile: 'stasis.lock.json' })
  t.assert.deepStrictEqual(optionsOf(tmp, 'stasis.lock.json'), { 'app.js': vite })
  // lock = replace writes the lockfile anew from the bundle there and the build.
  await bundleCommand({ cwd: tmp, entries: ['api.js'], add: true, lockfile: 'stasis.lock.json', env: { ...process.env, EXODUS_STASIS_LOCK: 'replace' } })
  for (const artifact of ['stasis.lock.json', 'stasis.code.br']) t.assert.deepStrictEqual(optionsOf(tmp, artifact), { 'app.js': vite }, artifact)
}))

cliTest('an entry\'s vite resolves as `vite build`\'s client does, its dev server\'s where NODE_ENV is development, beside its conditions, and stasis build takes it', withTmp(async (t, tmp) => {
  const logs = "import { where } from './shared.js'\nimport { field } from 'legacy'\nconsole.log(where, field)\n"
  conditional(tmp, { worker: './index.worker.js', browser: { development: './index.dev.js', default: './index.browser.js' }, default: './index.js' }, [])
  writeTree(tmp, {
    // No exports: Vite's mainFields take `jsnext:main` before `main`.
    'node_modules/legacy/package.json': { name: 'legacy', version: '1.0.0', type: 'module', main: 'index.js', 'jsnext:main': 'index.jsnext.js' },
    'node_modules/legacy/index.js': "export const field = 'main'\n",
    'node_modules/legacy/index.jsnext.js': "export const field = 'jsnext'\n",
    'app.js': logs,
    'dev.js': logs,
    'worker.js': logs,
  })
  // Carried (`extra`), so stasis build reads each entry's options.
  configure(tmp, { extra: [], entries: { 'app.js': { vite: true }, 'dev.js': { vite: true, define: 'process.env.NODE_ENV="development"' }, 'worker.js': { vite: true, conditions: 'worker' } } })
  const recorded = await bundleIn(tmp, plan(tmp, undefined, { lockfile: 'stasis.lock.json' }))
  const fields = 'mainFields: browser, module, jsnext:main, jsnext, main'
  const each = {
    [viteKey]: pkg.browser,
    [`module, browser, development (${fields})`]: pkg.development,
    [`module, browser, production, worker (${fields})`]: pkg.worker,
  }
  t.assert.deepStrictEqual(edgesOf(recorded.imports), each)
  t.assert.deepStrictEqual(edgesOf(readLockfile(join(tmp, 'stasis.lock.json')).imports), each)
  for (const entry of ['app.js', 'dev.js', 'worker.js']) t.assert.equal(recorded.imports.get('*').get(entry).get('legacy'), 'node_modules/legacy/index.jsnext.js', entry)
  const options = { 'app.js': vite, 'dev.js': { ...vite, conditions: ['browser', 'development'] }, 'worker.js': { ...vite, conditions: ['browser', 'production', 'worker'] } }
  for (const artifact of ['stasis.code.br', 'stasis.lock.json']) t.assert.deepStrictEqual(optionsOf(tmp, artifact), options, artifact)
  // As the bundle records each build, then, recording none, as the config it carries sets each entry.
  writeUnrecorded(tmp)
  for (const artifact of ['stasis.code.br', 'unrecorded.code.br']) {
    for (const [entry, built] of [
      ['app.js', /where = "browser"[^]*field = "jsnext"/u],
      ['dev.js', /where = "development"[^]*field = "jsnext"/u],
      ['worker.js', /where = "worker"[^]*field = "jsnext"/u],
    ]) t.assert.match(await buildOf(tmp, artifact, entry), built, `${artifact} ${entry}`)
  }
  // The flag, for an entry the config doesn't name, which the lockfile there would hold to its entries.
  rmSync(join(tmp, 'stasis.lock.json'))
  const flagged = await cliBundle(t, tmp, '--vite', 'shared.js')
  t.assert.equal(flagged.imports.get('*').get('shared.js').get('pkg'), pkg.browser)
  t.assert.deepStrictEqual(Object.fromEntries(flagged.entryOptions), { 'shared.js': vite })
}))

test('vite refuses what names another resolution: --metro, --next, --mainFields, a narrower scope, an entry not JS', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'package.json': { name: 'app', version: '1.0.0' }, 'app.js': '', 'lib.sol': 'contract A {}\n' })
  // The flags, and where they differ, bundleCommand's options.
  for (const [values, message, options = values] of [
    [metro, "--vite can't be combined with --metro"],
    [{ next: true }, "--vite can't be combined with --next"],
    [{ mainFields: 'main' }, "--mainFields can't be combined with --vite, whose mainFields are Vite's", { mainFields: ['main'] }],
    [{ scope: 'node_modules' }, "--vite can't be combined with --scope=node_modules"],
  ]) {
    t.assert.throws(() => plan(tmp, ['app.js'], { vite: true, ...values }), { message })
    await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['app.js'], vite: true, ...options }), { message: `bundleCommand: ${message}` })
  }
  t.assert.throws(() => plan(tmp, ['lib.sol'], { vite: true }), { message: '--vite is only valid for JS bundles' })
  configure(tmp, { scope: 'node_modules' })
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['app.js'], vite: true }), { message: 'bundleCommand: stasis.config.json sets scope "node_modules", which --vite doesn\'t support; pass --scope=full' })
}))

// --- The consumers a bundle's `reason` names, and the config's extra --------------------------

const metroConfigs = ['metro.config.js', 'react-native.config.js']
const writeMetroConfigs = (dir) => writeTree(dir, Object.fromEntries(metroConfigs.map((path) => [path, 'module.exports = {}\n'])))

test('bundleCommand carries an entry\'s Metro, React Native and Babel configs where it builds with --metro', withTmp(async (t, tmp) => {
  project(tmp)
  writeMetroConfigs(tmp)
  writeTree(tmp, { 'babel.config.js': 'module.exports = {}\n', 'aliases.json': {} })
  const app = { entries: ['index.js'], ...metro }
  const cli = { entries: ['cli.js'] }
  // The configs under `bundle:metro:build`: they're the Metro build's, not the source Metro bundles.
  t.assert.deepStrictEqual((await bundleIn(tmp, { lockfile: 'a.lock.json', builds: [app, cli] })).reason, {
    'bundle': ['b.js', 'cli.js'],
    'bundle:metro': ['a.ios.js', 'index.js'],
    'bundle:metro:build': metroConfigs,
  })
  t.assert.ok(Object.hasOwn(readLockfile(join(tmp, 'a.lock.json')).modules.get('.').files, 'metro.config.js'), 'the lockfile attests a config too')
  // The Babel config with --babel-aliases (or --babel); a Node build alone carries none of them.
  const { reason } = await bundleIn(tmp, { builds: [{ ...app, babelAliases: 'aliases.json' }, cli] })
  t.assert.ok(reason['bundle:metro:build'].includes('babel.config.js'))
  t.assert.deepStrictEqual(pathsOf(await bundleIn(tmp, { builds: [cli] })), ['b.js', 'cli.js'])
}))

test('an entry\'s reason suffixes its own consumer; what its build pulls in keeps its own', withTmp(async (t, tmp) => {
  project(tmp)
  writeMetroConfigs(tmp)
  const reasonOf = async (entries) => {
    configure(tmp, { entries })
    return (await bundleIn(tmp, plan(tmp))).reason
  }
  t.assert.deepStrictEqual(await reasonOf({ 'index.js': metro, 'cli.js': {} }), {
    'bundle': ['b.js', 'cli.js'], 'bundle:metro': ['a.ios.js', 'index.js'], 'bundle:metro:build': metroConfigs,
  })
  t.assert.deepStrictEqual(await reasonOf({ 'index.js': { ...metro, reason: 'tool' }, 'cli.js': { reason: 'build' } }), {
    'bundle:build': ['b.js', 'cli.js'], 'bundle:metro:build': metroConfigs, 'bundle:metro:tool': ['a.ios.js', 'index.js'],
  })
  // A --metro build's own graph joins what its configs reach.
  t.assert.deepStrictEqual(await reasonOf({ 'index.js': { ...metro, reason: 'build' }, 'cli.js': { reason: 'tool' } }), {
    'bundle:metro:build': ['a.ios.js', 'index.js', ...metroConfigs], 'bundle:tool': ['b.js', 'cli.js'],
  })
  // React Native's CLI and scripts are named Metro's: `bundle:metro:build`, or with a reason set, `bundle:metro:<reason>`.
  writeTree(tmp, {
    'node_modules/react-native/package.json': { name: 'react-native', version: '1.0.0' },
    'node_modules/react-native/cli.js': '', 'node_modules/react-native/scripts/codegen.js': '',
  })
  t.assert.deepStrictEqual(await reasonOf({ 'index.js': metro, './node_modules/react-native/cli.js': {}, './node_modules/react-native/scripts/codegen.js': { reason: 'tool' }, 'cli.js': { reason: 'build' } }), {
    'bundle:build': ['b.js', 'cli.js'], 'bundle:metro': ['a.ios.js', 'index.js'],
    'bundle:metro:build': [...metroConfigs, 'node_modules/react-native/cli.js'], 'bundle:metro:tool': ['node_modules/react-native/scripts/codegen.js'],
  })
  // Entries of another reason are built apart, as entries of other options are.
  configure(tmp, { entries: { 'index.js': { reason: 'build' }, 'cli.js': {} } })
  t.assert.deepStrictEqual(buildsOf(plan(tmp), 'reason'), [[['index.js'], 'build'], [['cli.js'], undefined]])
}))

test('beside a `metro: true` entry, the reason of React Native\'s CLI and scripts is "build" where none is set', withTmp((t, tmp) => {
  writeTree(tmp, { 'node_modules/@react-native-community/cli/build/bin.js': '' })
  const reasonsOf = (entries) => {
    configure(tmp, { entries })
    return Object.fromEntries([...readConfigEntries(tmp)].map(([key, { reason }]) => [key, reason]))
  }
  const tools = {
    './node_modules/react-native/cli.js': {}, './node_modules/react-native/scripts/bundle.js': {},
    './node_modules/react-native/scripts/codegen.js': { reason: 'tool' }, 'node_modules/@react-native-community/cli/build/*.js': {},
    'node_modules/other/cli.js': {}, 'cli.js': {},
  }
  t.assert.deepStrictEqual(reasonsOf({ 'index.js': metro, ...tools }), {
    'index.js': undefined, 'node_modules/react-native/cli.js': 'build', 'node_modules/react-native/scripts/bundle.js': 'build',
    'node_modules/react-native/scripts/codegen.js': 'tool', 'node_modules/@react-native-community/cli/build/*.js': 'build',
    'node_modules/other/cli.js': undefined, 'cli.js': undefined,
  })
  t.assert.deepStrictEqual(Object.values(reasonsOf(tools)), [undefined, undefined, 'tool', undefined, undefined, undefined])
}))

cliTest('CLI: stasis bundle takes no --reason: an entry\'s is stasis.config.json\'s alone', withTmp(async (t, tmp) => {
  project(tmp)
  const { status, stderr } = await runCli(['bundle', '--reason=build', 'cli.js'], { cwd: tmp })
  t.assert.notEqual(status, 0)
  t.assert.match(stderr, /--reason/u)
}))

cliTest('stasis run names its own consumer by the entry reason of what it runs', withTmp(async (t, tmp) => {
  project(tmp, { 'cli.js': { reason: 'build' }, 'index.js': metro })
  const reasonOf = async (entry) => {
    const { status, stderr } = await stasisRun(tmp, ['--lock=add', '--bundle=add', entry])
    t.assert.equal(status, 0, stderr)
    return readBundle(join(tmp, 'stasis.code.br')).reason
  }
  t.assert.deepStrictEqual(await reasonOf('cli.js'), { 'run:build': ['b.js', 'cli.js'] })
  // Another run adding to the bundle keeps its own name, an entry setting no reason `run`.
  writeTree(tmp, { 'app.js': "require('./b')\n" })
  t.assert.deepStrictEqual(await reasonOf('app.js'), { 'run': ['app.js', 'b.js'], 'run:build': ['b.js', 'cli.js'] })
}))

test('bundleCommand adds the config\'s extra once, beside each build\'s own consumer, keeping the repo its builds detect', withTmp(async (t, tmp) => {
  project(tmp)
  const commit = 'a'.repeat(40)
  writeTree(tmp, { 'tool.js': 'module.exports = 2\n', '.git/config': '[remote "origin"]\n\turl = git@github.com:o/app.git\n', '.git/HEAD': `${commit}\n` })
  configure(tmp, { extra: ['tool.js'] })
  const app = { entries: ['index.js'], ...metro }
  const cli = { entries: ['cli.js'] }
  // A --metro build's files stay bundle:metro's alone.
  const byMetro = { 'bundle:metro': ['a.ios.js', 'index.js'] }
  const byNode = { bundle: ['b.js', 'cli.js'] }
  for (const [label, options, reason] of [
    ['one entry', cli, byNode],
    ['one entry, by Metro', app, byMetro],
    ['one build', { builds: [cli] }, byNode],
    ['two builds', { builds: [app, cli] }, { ...byNode, ...byMetro }],
  ]) {
    const bundle = await bundleIn(tmp, options)
    t.assert.deepStrictEqual(bundle.reason, { ...reason, extra: ['stasis.config.json', 'tool.js'] }, label)
    t.assert.deepStrictEqual({ ...bundle.repo }, { github: 'o/app', directory: '', commit }, label)
  }
}))

test('bundleCommand adds builds\' extra by the config\'s resources, whatever their number and order', withTmp(async (t, tmp) => {
  project(tmp)
  writeTree(tmp, { 'logo.png': 'png\n' })
  configure(tmp, { extra: ['logo.png'] })
  const builds = [{ entries: ['index.js'], ...metro, resources: ['png'] }, { entries: ['cli.js'] }]
  // An entry's `resources` is its graph's, not the bundle's: neither order takes logo.png by it, nor that entry alone.
  for (const refused of [builds, builds.toReversed(), builds.slice(0, 1)]) {
    await t.assert.rejects(bundleCommand({ cwd: tmp, builds: refused }), /logo\.png/u)
  }
  configure(tmp, { extra: ['logo.png'], resources: ['png'] })
  const bundle = await bundleIn(tmp, { builds })
  t.assert.equal((await bundleIn(tmp, { builds: builds.toReversed() })).serialize(), bundle.serialize())
  t.assert.deepStrictEqual(bundle.reason.extra, ['logo.png', 'stasis.config.json'])
  t.assert.equal(bundle.formats.get('logo.png'), 'resource')
}))

test('Config takes stasis bundle\'s entries and define, and nothing from them', (t) => {
  const config = new Config({ env: {}, lock: 'add', bundle: 'add' })
  config.loadConfig(JSON.stringify({ entries: { 'index.js': { metro: true } }, define: ['__DEV__=false'], scope: 'full' }))
  t.assert.deepStrictEqual([config.lock, config.bundleMode, config.scope], ['add', 'add', 'full'])
  t.assert.throws(() => new Config({ env: {}, lock: 'add' }).loadConfig(JSON.stringify({ bundle: { 'index.js': {} } })), /bundle can not be set here/u)
})

// --- Entries of several languages -------------------------------------------------------------

const js = { 'package.json': { name: 'app', version: '1.0.0' }, 'src/a.js': "require('./b.js')\n", 'src/b.js': '' }
// A Foundry project: src/A.sol imports dep/D.sol by remappings.txt.
const solidity = {
  'foundry.toml': '[profile.default]\nlibs = ["dependencies"]\n\n[dependencies]\n',
  'remappings.txt': 'dep/=lib/dep/\n',
  'lib/dep/D.sol': 'pragma solidity ^0.8.0;\ncontract D {}\n',
  'src/A.sol': 'pragma solidity ^0.8.0;\nimport "dep/D.sol";\ncontract A {}\n',
}
const rust = {
  'rs/Cargo.toml': '[package]\nname = "rs"\nversion = "0.1.0"\nedition = "2021"\n',
  'rs/Cargo.lock': '# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "rs"\nversion = "0.1.0"\n',
  'rs/src/lib.rs': 'mod m;\n',
  'rs/src/m.rs': '',
}

test('bundlePlan builds JS, Solidity and Rust entries apart, a build of each language, their flags valid for each', withTmp((t, tmp) => {
  writeTree(tmp, { ...js, ...solidity, 'x.php': '<?php\n' })
  const both = plan(tmp, ['src/a.js', 'src/A.sol', 'src'], { output: 'x.br' })
  t.assert.deepStrictEqual([both.entries, both.output], [undefined, 'x.br'])
  t.assert.deepStrictEqual(buildsOf(both), [[['src/a.js']], [['src/A.sol', 'src']]], 'a directory entry is Solidity')
  t.assert.equal(plan(tmp, ['src/a.js', 'src/A.sol'], { deptree: true }).deptree, true)
  t.assert.deepStrictEqual(buildsOf(plan(tmp, ['src/a.js', 'rs/src/lib.rs', 'src', 'rs/src/main.rs'], { deptree: true })), [[['src/a.js']], [['rs/src/lib.rs', 'rs/src/main.rs']], [['src']]])
  t.assert.deepStrictEqual(buildsOf(plan(tmp, ['rs/src/lib.rs', 'src/A.sol'])), [[['rs/src/lib.rs']], [['src/A.sol']]])
  // A flag of one language alone: refused. A lockfile is the union's.
  for (const [entry, values, message] of [
    ['rs/src/lib.rs', { 'cargo-features': 'x' }, '--cargo-features is only valid for Rust bundles, and src/a.js is not of one'],
    ['src/A.sol', { conditions: 'x' }, '--conditions is only valid for JS bundles, and src/A.sol is not of one'],
  ]) t.assert.throws(() => plan(tmp, ['src/a.js', entry], values), { message: `${message}: give each language's entries' options apart, in stasis.config.json's entries` })
  t.assert.equal(plan(tmp, ['src/a.js', 'src/A.sol', 'rs/src/lib.rs'], { lockfile: 'l.json' }).lockfile, 'l.json')
  // Other languages together still not.
  t.assert.throws(() => plan(tmp, ['src/a.js', 'x.php']), /^Error: bundle entries must all be \.sol, .* or mix \.js\/.*, \.sol and \.rs$/u)
  // stasis.config.json's entries of both, with the same options: one build of each all the same.
  configure(tmp, { entries: { 'src/a.js': {}, 'src/A.sol': {} } })
  t.assert.deepStrictEqual(buildsOf(plan(tmp)), [[['src/a.js']], [['src/A.sol']]])
}))

for (const [language, files, entry, paths] of [
  ['Solidity', solidity, 'src/A.sol', ['lib/dep/D.sol', 'src/A.sol', 'src/a.js', 'src/b.js']], // D.sol by the remapping
  ['Rust', rust, 'rs/src/lib.rs', ['rs/src/lib.rs', 'rs/src/m.rs', 'src/a.js', 'src/b.js']],
]) {
  cliTest(`CLI: stasis bundle bundles JS and ${language} entries together, each as its own bundle would, given or named in stasis.config.json`, withTmp(async (t, tmp) => {
    writeTree(tmp, { ...js, ...files })
    const both = await cliBundle(t, tmp, 'src/a.js', entry)
    t.assert.deepStrictEqual([...both.entries].toSorted(), [entry, 'src/a.js'].toSorted())
    t.assert.deepStrictEqual(pathsOf(both), paths)
    const own = await bundleIn(tmp, plan(tmp, ['src/a.js']))
    const other = await bundleIn(tmp, plan(tmp, [entry]))
    t.assert.deepStrictEqual(both.sources, new Map([...own.sources, ...other.sources]))
    configure(tmp, { entries: { 'src/a.js': {}, [entry]: {} } })
    t.assert.deepStrictEqual((await bundleIn(tmp, plan(tmp))).sources, both.sources)
  }))
}

// --- define and production --------------------------------------------------------------------

const NODE_ENV = 'process.env.NODE_ENV'
const PRODUCTION = { __DEV__: false, [NODE_ENV]: 'production' }
const DEFINE_BESIDE = { message: "--define can't be given, as stasis.config.json's define gives every entry's: set it there" }

test('readConfigEntries reads an entry\'s define as the --define flags it gives, each one whole', withTmp((t, tmp) => {
  const define = ['__DEV__=false', `${NODE_ENV}="production,min"`]
  configure(tmp, { entries: { 'index.js': { define }, 'cli.js': { define: '__DEV__=true' } } })
  t.assert.deepStrictEqual(valuesOf(readConfigEntries(tmp)), [['index.js', { define }], ['cli.js', { define: ['__DEV__=true'] }]])
}))

test('bundlePlan parses --define, and builds entries whose defines differ apart', withTmp((t, tmp) => {
  const { define } = plan(tmp, ['index.js'], { define: ['__DEV__=false', `${NODE_ENV}="production"`, 'LEVEL=2', 'TAG=null'] })
  t.assert.deepStrictEqual(define, { ...PRODUCTION, LEVEL: 2, TAG: null })
  t.assert.equal(plan(tmp, ['index.js']).define, undefined)
  for (const [given, message, entry = 'index.js'] of [
    [['__DEV__'], '--define must be KEY=VALUE, not "__DEV__"'],
    [['=false'], '--define must be KEY=VALUE, not "=false"'],
    [[`${NODE_ENV}=production`], '--define\'s value for process.env.NODE_ENV must be JSON (a quoted string, a number, true, false or null), not "production"'],
    [['__DEV__=[]'], '--define\'s value for __DEV__ must be a string, number, boolean or null, not []'],
    [['process.env["X"]=1'], '--define names an identifier or a dotted path of them, not "process.env[\\"X\\"]"'],
    [['A=1', 'A=2'], '--define gives A a value twice'],
    [['A=1'], '--define is only valid for JS bundles', 'src/A.sol'],
  ]) t.assert.throws(() => plan(tmp, [entry], { define: given }), { message })

  configure(tmp, { entries: { 'index.js': { define: ['__DEV__=false'] }, 'cli.js': { define: '__DEV__=true' }, 'b.js': { define: ['__DEV__=false'] } } })
  t.assert.deepStrictEqual(buildsOf(plan(tmp), 'define'), [[['index.js', 'b.js'], { __DEV__: false }], [['cli.js'], { __DEV__: true }]])
  t.assert.throws(() => plan(tmp, ['index.js'], { define: ['__DEV__=true'] }), setThere('define', 'index.js'))
  configure(tmp, { entries: { 'index.js': { define: [] } } })
  t.assert.throws(() => plan(tmp), { message: 'stasis.config.json: entries "index.js": --define must give at least one KEY=VALUE' })
}))

test("readConfigEntries gives every JS entry the config's own define, which no entry's own may be beside", withTmp((t, tmp) => {
  const define = ['__DEV__=false', `${NODE_ENV}="production"`]
  configure(tmp, { define, entries: { 'src/a.js': { jsx: true }, 'src/b.js': {}, 'src/A.sol': {} } })
  t.assert.deepStrictEqual(valuesOf(readConfigEntries(tmp)), [['src/a.js', { jsx: true, define }], ['src/b.js', { define }], ['src/A.sol', {}]])
  t.assert.deepStrictEqual(readConfigDefine(tmp), define)
  // Without entries too: it is every entry's, named there or not.
  configure(tmp, { define: '__DEV__=false' })
  t.assert.equal(readConfigEntries(tmp), null)
  t.assert.deepStrictEqual(readConfigDefine(tmp), ['__DEV__=false'])
  t.assert.equal(readConfigDefine(join(tmp, 'src')), undefined)
  for (const [config, message] of [
    // An entry's own, whichever entry, and whatever it gives.
    [{ define: '__DEV__=false', entries: { 'src/a.js': {}, 'src/b.js': { define: [] } } }, 'define can\'t be combined with entries "src/b.js"\'s define'],
    [{ define: { __DEV__: false } }, 'define must be a string or an array of strings'],
    [{ define: [] }, 'define: --define must give at least one KEY=VALUE'],
    [{ define: ['__DEV__=yes'] }, 'define: --define\'s value for __DEV__ must be JSON (a quoted string, a number, true, false or null), not "yes"'],
  ]) {
    configure(tmp, config)
    for (const read of [readConfigEntries, readConfigDefine]) t.assert.throws(() => read(tmp), { message: `stasis.config.json: ${message}` })
  }
}))

test("bundlePlan builds every JS entry with the config's own define, named in its entries or not, and refuses --define beside it", withTmp((t, tmp) => {
  configure(tmp, { define: ['__DEV__=false'], entries: { 'src/a.js': { jsx: true }, 'src/b.js': {} } })
  t.assert.deepStrictEqual(buildsOf(plan(tmp), 'jsx', 'define'), [[['src/a.js'], true, { __DEV__: false }], [['src/b.js'], false, { __DEV__: false }]])
  t.assert.throws(() => plan(tmp, ['src/a.js'], { define: ['__DEV__=false'] }), DEFINE_BESIDE)
  // Entries it names none of: of a config naming others, or none.
  const unnamed = plan(tmp, ['src/c.js'], { jsx: true })
  t.assert.deepStrictEqual([unnamed.entries, unnamed.jsx, unnamed.define], [['src/c.js'], true, { __DEV__: false }])
  configure(tmp, { define: '__DEV__=false' })
  // Only the JS ones: a .sol entry has no defines.
  t.assert.deepStrictEqual(buildsOf(plan(tmp, ['src/a.js', 'src/A.sol']), 'define'), [[['src/a.js'], { __DEV__: false }], [['src/A.sol'], undefined]])
  t.assert.equal(plan(tmp, ['src/A.sol']).define, undefined)
  for (const entry of ['src/a.js', 'src/A.sol']) t.assert.throws(() => plan(tmp, [entry], { define: ['__DEV__=false'] }), DEFINE_BESIDE, entry)
}))

test("bundlePlan defines __DEV__ as false and process.env.NODE_ENV as \"production\" for every JS entry where the config sets production, beneath the config's define, an entry's or --define", withTmp((t, tmp) => {
  const planned = (config, entries, define) => {
    configure(tmp, config)
    return plan(tmp, entries, define && { define })
  }
  const production = true
  for (const [config, given, define] of [
    [{ production }, undefined, PRODUCTION],
    // Beside a define of another name.
    [{ production }, ['LEVEL=2'], { ...PRODUCTION, LEVEL: 2 }],
    [{ production, define: 'LEVEL=2' }, undefined, { ...PRODUCTION, LEVEL: 2 }],
    // A define of either name replaces that one alone: the config's, --define, or an entry's.
    [{ production, define: `${NODE_ENV}="development"` }, undefined, { __DEV__: false, [NODE_ENV]: 'development' }],
    [{ production, define: '__DEV__=true' }, undefined, { __DEV__: true, [NODE_ENV]: 'production' }],
    [{ production }, [`${NODE_ENV}="development"`], { __DEV__: false, [NODE_ENV]: 'development' }],
    [{ production }, ['__DEV__=true'], { __DEV__: true, [NODE_ENV]: 'production' }],
    [{ production }, ['__DEV__=true', `${NODE_ENV}="development"`], { __DEV__: true, [NODE_ENV]: 'development' }],
    [{ production: false }, undefined, undefined],
  ]) t.assert.deepStrictEqual(planned(config, ['src/a.js'], given).define, define, JSON.stringify([config, given]))
  t.assert.deepStrictEqual(buildsOf(planned({ production, entries: { 'src/a.js': { define: [`${NODE_ENV}=null`, '__DEV__=null'] }, 'src/b.js': { jsx: true } } }), 'define'), [
    [['src/a.js'], { __DEV__: null, [NODE_ENV]: null }],
    [['src/b.js'], PRODUCTION],
  ])
  // JS entries alone: a .sol entry has no defines.
  t.assert.deepStrictEqual(buildsOf(planned({ production }, ['src/a.js', 'src/A.sol']), 'define'), [[['src/a.js'], PRODUCTION], [['src/A.sol'], undefined]])
  t.assert.equal(planned({ production }, ['src/A.sol']).define, undefined)
  t.assert.throws(() => planned({ production: 'yes' }, ['src/a.js']), (err) => err instanceof TypeError && err.message === 'stasis.config.json: production must be true or false, got "yes"')
}))

// index.js takes dev.js in development, notProd.js out of production, and b.js always.
const branches = "if (__DEV__) require('./dev.js')\nif (process.env.NODE_ENV !== 'production') require('./notProd.js')\nrequire('./b.js')\n"
const branching = (dir, files) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'index.js': branches,
  'dev.js': 'module.exports = 1\n',
  'notProd.js': 'module.exports = 1\n',
  'b.js': 'module.exports = 1\n',
  ...files,
})
// The paths of the bundle the CLI would write in `dir` under `config`.
const bundledUnder = async (dir, config, entries, values) => {
  configure(dir, config)
  return pathsOf(await bundleIn(dir, plan(dir, entries, values)))
}

cliTest('CLI: stasis bundle --define leaves out the imports of the branches it keeps from running', withTmp(async (t, tmp) => {
  branching(tmp)
  t.assert.deepStrictEqual(pathsOf(await cliBundle(t, tmp, '--define=__DEV__=false', '--define', 'process.env.NODE_ENV="production"', 'index.js')), ['b.js', 'index.js'])
  // stasis.config.json's entries give it too.
  t.assert.deepStrictEqual(await bundledUnder(tmp, { entries: { 'index.js': { define: ['__DEV__=true'] } } }), ['b.js', 'dev.js', 'index.js', 'notProd.js'])
}))

cliTest("CLI: stasis bundle leaves out what __DEV__ and process.env.NODE_ENV !== 'production' import where stasis.config.json sets production", withTmp(async (t, tmp) => {
  branching(tmp, { 'stasis.config.json': { production: true } })
  t.assert.deepStrictEqual(pathsOf(await cliBundle(t, tmp, 'index.js')), ['b.js', 'index.js'])
  for (const [config, define, paths] of [
    [{ production: true }, ['LEVEL=2'], ['b.js', 'index.js']],
    [{ production: true }, ['__DEV__=true'], ['b.js', 'dev.js', 'index.js']],
    [{ production: true }, [`${NODE_ENV}="development"`], ['b.js', 'index.js', 'notProd.js']],
    [{ production: true, define: ['__DEV__=true', `${NODE_ENV}="development"`] }, undefined, ['b.js', 'dev.js', 'index.js', 'notProd.js']],
    [{}, undefined, ['b.js', 'dev.js', 'index.js', 'notProd.js']],
  ]) t.assert.deepStrictEqual(await bundledUnder(tmp, config, ['index.js'], define && { define }), paths, JSON.stringify([config, define]))
}))

cliTest("CLI: stasis bundle builds every entry with stasis.config.json's own define, named in its entries or not", withTmp(async (t, tmp) => {
  const define = ['__DEV__=false', `${NODE_ENV}="production"`]
  branching(tmp, { 'cli.js': "if (__DEV__) import('./dev.js')\n", 'stasis.config.json': { define } })
  t.assert.deepStrictEqual(pathsOf(await cliBundle(t, tmp, 'index.js', 'cli.js')), ['b.js', 'cli.js', 'index.js'])
  t.assert.deepStrictEqual(await bundledUnder(tmp, { define, entries: { 'index.js': {}, 'cli.js': {} } }), ['b.js', 'cli.js', 'index.js'])
  // Under --metro, in the place of its default for the name it gives.
  t.assert.deepStrictEqual(await bundledUnder(tmp, { define: '__DEV__=true', entries: { 'index.js': metro } }), ['b.js', 'dev.js', 'index.js'])
}))

cliTest('CLI: stasis bundle builds an entry stasis.config.json sets metro for, or --metro, with JSX, Flow and Metro\'s release defines', withTmp(async (t, tmp) => {
  branching(tmp, {
    'index.js': `// @flow\nconst f = (x: number): number => x\n${branches}module.exports = <View>{f(1)}</View>\n`,
    'stasis.config.json': { entries: { 'index.js': metro } },
  })
  t.assert.deepStrictEqual(pathsOf(await cliBundle(t, tmp)), ['b.js', 'index.js'])
  // The entry's define takes the place of the default for its name alone.
  t.assert.deepStrictEqual(await bundledUnder(tmp, { entries: { 'index.js': { ...metro, define: '__DEV__=true' } } }), ['b.js', 'dev.js', 'index.js'])
  // And as flags.
  t.assert.deepStrictEqual(await bundledUnder(tmp, {}, ['index.js'], metro), ['b.js', 'index.js'])
}))

// --- stasis bundle of the config's entries ----------------------------------------------------

cliTest('CLI: stasis bundle alone bundles the entries stasis.config.json names, each with its options', withTmp(async (t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: ['ios', 'android'] }, 'cli.js': { metro: false } })
  const bundle = await cliBundle(t, tmp)
  t.assert.deepStrictEqual(Object.keys(bundle.reason), ['bundle', 'bundle:metro'])
  t.assert.deepStrictEqual(bundle.reason['bundle:metro'], ['a.android.js', 'a.ios.js', 'index.js'])
  // As naming them would.
  t.assert.equal((await bundleIn(tmp, plan(tmp, ['index.js', 'cli.js']))).serialize(), bundle.serialize())
}))

cliTest('CLI: stasis bundle alone bundles what a glob pattern in stasis.config.json\'s entries matches, as naming each would', withTmp(async (t, tmp) => {
  apps(tmp, { entries: { 'apps/*/src/index.js': { jsx: true } } })
  const bundle = await cliBundle(t, tmp)
  t.assert.deepStrictEqual([...bundle.entries], ['apps/a/src/index.js', 'apps/b/src/index.js'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['apps/a/src/index.js', 'apps/b/src/index.js', 'apps/b/src/own.js', 'lib/shared.js'])
  t.assert.equal((await bundleIn(tmp, plan(tmp, ['apps/a/src/index.js', 'apps/b/src/index.js']))).serialize(), bundle.serialize())
  // One of them, with its options there.
  t.assert.deepStrictEqual(pathsOf(await bundleIn(tmp, plan(tmp, ['apps/b/src/index.js']))), ['apps/b/src/index.js', 'apps/b/src/own.js'])
  // A pattern matching nothing is a missing entry.
  configure(tmp, { entries: { 'nope/*/index.js': {} } })
  await t.assert.rejects(bundleCommand({ cwd: tmp, ...plan(tmp) }), { message: /^entry not found: .*nope\/\*\/index\.js$/u })
}))

cliTest('CLI: stasis bundle --lockfile-only writes the lockfile of the entries stasis.config.json names alone', withTmp(async (t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: ['ios', 'android'] }, 'cli.js': { metro: false } })
  const { status, stderr } = await runCli(['bundle', '--lockfile=only.lock.json', '--lockfile-only'], { cwd: tmp })
  t.assert.equal(status, 0, stderr)
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')), 'no bundle written')
  t.assert.deepStrictEqual([...readLockfile(join(tmp, 'only.lock.json')).entries].toSorted(), ['cli.js', 'index.js'])
  // The one a build writing the bundle too writes beside it.
  await bundleCommand({ cwd: tmp, ...plan(tmp, undefined, { lockfile: 'beside.lock.json' }) })
  t.assert.equal(readFileSync(join(tmp, 'only.lock.json'), 'utf8'), readFileSync(join(tmp, 'beside.lock.json'), 'utf8'))
}))

cliTest('CLI: stasis bundle refuses a flag for an entry stasis.config.json names, and a config whose define is beside an entry\'s, writing nothing', withTmp(async (t, tmp) => {
  project(tmp)
  for (const [config, args, message] of [
    [{ entries: { 'index.js': metro } }, ['--jsx', 'index.js'], "--jsx can't be given for index.js, whose options stasis.config.json's entries set: set it there"],
    [{ define: '__DEV__=false', entries: { 'index.js': {}, 'cli.js': { define: '__DEV__=true' } } }, [], 'stasis.config.json: define can\'t be combined with entries "cli.js"\'s define'],
  ]) {
    configure(tmp, config)
    const { status, stderr } = await runCli(['bundle', ...args], { cwd: tmp })
    t.assert.equal(status, 1)
    t.assert.equal(stderr, `Error: ${message}\nRun 'stasis --help' for usage.\n`)
    t.assert.equal(existsSync(join(tmp, 'stasis.code.br')), false)
  }
}))

cliTest('CLI: stasis bundle strips an entry\'s Flow types with stasis\'s own flow-remove-types, no --flow given', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'index.js': 'import type { T } from "./types.js"\nimport { dep } from "./dep.js"\nexport const v: number = dep\n',
    'dep.js': 'export const dep = 1\n',
    'types.js': 'export const T = 1\n',
    'stasis.config.json': { entries: { 'index.js': { flow: true } } },
    // The project's own copy, which marks itself loaded: never the one stasis runs.
    'node_modules/flow-remove-types/package.json': { name: 'flow-remove-types', version: '2.0.0', main: 'index.js' },
    'node_modules/flow-remove-types/index.js': "require('fs').writeFileSync(require('path').join(__dirname, 'loaded'), '')\nmodule.exports = () => { throw new Error('the project copy') }\n",
  })
  t.assert.deepStrictEqual((await cliBundle(t, tmp)).reason, { bundle: ['dep.js', 'index.js'] })
  t.assert.equal(existsSync(join(tmp, 'node_modules/flow-remove-types/loaded')), false)
}))

runCliTests()
