import { describe, test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Config } from '@exodus/stasis-core/config'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { buildCommand } from '../stasis/src/cmd/build.js'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { bundlePlan, configEntries, readConfigDefine, readConfigEntries } from '../stasis/src/cmd/bundle-options.js'
import { withTmp } from './tmp.helper.js'

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'stasis', 'bin', 'stasis.js')

const writeTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content))
  }
}

// A project with an app entry (platform files, for --metro) and a Node CLI entry.
const project = (dir, entries) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'index.js': "require('./a')\n",
  'a.ios.js': "module.exports = 'ios'\n",
  'a.android.js': "module.exports = 'android'\n",
  'cli.js': "require('./b')\n",
  'b.js': 'module.exports = 1\n',
  ...(entries === undefined ? {} : { 'stasis.config.json': { entries } }),
})

const readBundle = (path) => Bundle.parse(brotliDecompressSync(readFileSync(path)).toString('utf8'))

// -> the CLI's exit status, stdout and stderr, given `args` in `cwd` under `env`.
const spawnCli = async (args, cwd, env) => {
  const child = spawn(process.execPath, [cli, ...args], { cwd, env })
  child.stdin.end()
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d))
  child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d))
  const [status] = await once(child, 'close')
  return { status, stdout, stderr }
}
const runCli = (args, cwd) => spawnCli(args, cwd, Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EXODUS_STASIS_'))))

// Tests that spawn the CLI register through cliTest and run after all the others, CONCURRENCY at a
// time (the describe at the bottom of this file), each in its own tmp.
const CONCURRENCY = 4 // matches CI runner cores, like the other spawning test files
const cliTests = []
const cliTest = (...args) => cliTests.push(args)

test('readConfigEntries is null without a stasis.config.json or its entries', withTmp((t, tmp) => {
  t.assert.equal(readConfigEntries(tmp), null)
  writeTree(tmp, { 'stasis.config.json': { scope: 'full' } })
  t.assert.equal(readConfigEntries(tmp), null)
  writeTree(tmp, { 'stasis.config.json': { lock: 'frozen', extra: ['a.js'] } })
  t.assert.equal(readConfigEntries(tmp), null)
}))

test('readConfigEntries reads each entry\'s options as the flags they alias', withTmp((t, tmp) => {
  writeTree(tmp, {
    'stasis.config.json': {
      entries: {
        './src/index.js': { metro: true, 'metro-resolver': true, flow: true, jsx: false, platforms: ['ios', 'android'], resources: 'png,svg' },
        'node_modules/@react-native-community/cli/build/bin.js': { metro: false, conditions: ['node', 'require'] },
      },
    },
  })
  t.assert.deepStrictEqual([...readConfigEntries(tmp)], [
    ['src/index.js', { entry: './src/index.js', values: { metro: true, 'metro-resolver': true, flow: true, platforms: ['ios,android'], resources: 'png,svg' } }],
    // React Native's CLI beside a `metro: true` entry: the build's.
    ['node_modules/@react-native-community/cli/build/bin.js', { entry: 'node_modules/@react-native-community/cli/build/bin.js', values: { conditions: 'node,require' }, reason: 'build', metroTool: true }],
  ])
}))

test('readConfigEntries refuses what is no entry\'s options', withTmp((t, tmp) => {
  const refused = (entries, message) => {
    writeTree(tmp, { 'stasis.config.json': { entries } })
    t.assert.throws(() => readConfigEntries(tmp), { message })
  }
  refused(['index.js'], /entries must be an object of each entry's stasis bundle options/u)
  refused({ '../index.js': {} }, /entries "\.\.\/index\.js": an entry must be a path relative to the directory of stasis\.config\.json/u)
  refused({ '/abs/index.js': {} }, /an entry must be a path relative/u)
  refused({ 'index.js': {}, './index.js': {} }, /entries "\.\/index\.js" names the same entry as "index\.js"/u)
  refused({ 'index.js': true }, /entries "index\.js" must be an object of stasis bundle options/u)
  refused({ 'index.js': { minify: true } }, /entries "index\.js": unknown option "minify"/u)
  refused({ 'index.js': { output: 'x.br' } }, /output is the bundle's option, not an entry's: pass --output/u)
  refused({ 'index.js': { 'lockfile-only': true } }, /lockfile-only is the bundle's option, not an entry's: pass --lockfile-only/u)
  refused({ 'index.js': { metro: 'yes' } }, /metro must be true or false/u)
  refused({ 'index.js': { platforms: 3 } }, /platforms must be a string or an array of strings/u)
  refused({ 'index.js': { tsconfig: ['a.json'] } }, /tsconfig must be a string$/u)
  writeTree(tmp, { 'stasis.config.json': '{' })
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
  const read = (entries, config) => {
    apps(tmp, { ...config, entries })
    return readConfigEntries(tmp)
  }
  t.assert.deepStrictEqual([...read({ 'apps/*/src/index.js': { jsx: true }, 'lib/shared.js': {} })], [
    ['apps/a/src/index.js', { entry: 'apps/*/src/index.js', values: { jsx: true } }],
    ['apps/b/src/index.js', { entry: 'apps/*/src/index.js', values: { jsx: true } }],
    ['lib/shared.js', { entry: 'lib/shared.js', values: {} }],
  ], 'sorted, no dot directory')
  const keys = (entries) => [...read(entries).keys()]
  // As Node's glob reads it, past a leading `./`; `**` skips a node_modules, and no pattern reaches into one.
  t.assert.deepStrictEqual(keys({ 'apps/**/index.js': {} }), ['apps/a/src/index.js', 'apps/b/src/index.js'])
  t.assert.deepStrictEqual(keys({ 'apps/*/node_modules/*/index.js': {} }), ['apps/*/node_modules/*/index.js'])
  t.assert.deepStrictEqual(keys({ './apps/*/src/*.{js,ts}': {} }), ['apps/a/src/index.js', 'apps/a/src/worker.ts', 'apps/b/src/index.js', 'apps/b/src/own.js'])
  t.assert.deepStrictEqual(keys({ 'apps/!(a)/src/[io]*.js': {} }), ['apps/b/src/index.js', 'apps/b/src/own.js'])
  t.assert.deepStrictEqual(keys({ 'apps/.*/src/index.js': {} }), ['apps/.cache/src/index.js'])
  // Matching nothing, it stands for itself, as a shell's: a missing entry, or a file of that very name.
  t.assert.deepStrictEqual([...read({ 'nope/*/index.js': { jsx: true } })], [['nope/*/index.js', { entry: 'nope/*/index.js', values: { jsx: true } }]])
  writeTree(tmp, { 'app/[id].js': '' })
  t.assert.deepStrictEqual([...read({ './app/[id].js': {} })], [['app/[id].js', { entry: './app/[id].js', values: {} }]])
  // The config's own define is each JS match's, and an entry's rules are held once.
  const typed = read({ 'apps/a/src/*': { allowedPaths: ['apps/a'] }, 'contracts/*.sol': {} }, { define: 'A=1' })
  t.assert.deepStrictEqual([...typed].map(([key, { values }]) => [key, values]), [['apps/a/src/index.js', { define: ['A=1'] }], ['apps/a/src/worker.ts', { define: ['A=1'] }], ['contracts/*.sol', {}]])
  t.assert.equal(typed.get('apps/a/src/index.js').policy, typed.get('apps/a/src/worker.ts').policy)
  // With no entry given: each as written, a pattern's as matched.
  t.assert.deepStrictEqual(configEntries(read({ './lib/shared.js': {}, 'apps/*/src/index.js': {}, 'nope/*.js': {} })), ['./lib/shared.js', 'apps/a/src/index.js', 'apps/b/src/index.js', 'nope/*.js'])
  t.assert.deepStrictEqual(configEntries(null), [])
}))

test('readConfigEntries refuses two keys naming the same file, a pattern and a path or two patterns, and a pattern walking through . or .. or matching out of the directory', withTmp((t, tmp) => {
  const refused = (entries, message) => {
    apps(tmp, { entries })
    t.assert.throws(() => readConfigEntries(tmp), { message })
  }
  refused({ 'apps/*/src/index.js': {}, 'apps/b/src/index.js': { jsx: true } }, 'stasis.config.json: entries "apps/b/src/index.js" names the same entry as "apps/*/src/index.js": apps/b/src/index.js')
  refused({ './apps/b/src/index.js': {}, 'apps/*/src/index.js': {} }, 'stasis.config.json: entries "apps/*/src/index.js" names the same entry as "./apps/b/src/index.js": apps/b/src/index.js')
  refused({ 'apps/*/src/index.js': {}, 'apps/**/*.ts': {}, 'apps/{a,c}/src/*.js': {} }, 'stasis.config.json: entries "apps/{a,c}/src/*.js" names the same entry as "apps/*/src/index.js": apps/a/src/index.js')
  // A path's `..` is resolved; a pattern's would be walked by the glob alone, which `stasis build` has none of.
  apps(tmp, { entries: { './apps/a/../b/src/index.js': {} } })
  t.assert.deepStrictEqual([...readConfigEntries(tmp).keys()], ['apps/b/src/index.js'])
  for (const pattern of ['apps/*/../a/src/index.js', '{apps/a,lib}/../lib/shared.js', '{./apps,lib}/*.js', './apps/./*/src/index.js', '{..,apps}/*.js']) {
    refused({ [pattern]: {} }, `stasis.config.json: entries ${JSON.stringify(pattern)}: a glob pattern may hold no . or .. segment but a leading ./`)
  }
  const outside = /an entry must be a path relative to the directory of stasis\.config\.json, within it$/u
  refused({ '../*.js': {} }, outside)
  writeTree(tmp, { 'sub/a.js': '', 'sub/stasis.config.json': { entries: { '..{,x}/lib/*.js': {} } } })
  t.assert.throws(() => readConfigEntries(join(tmp, 'sub')), { message: outside }, 'a brace list building a .. to climb out')
}))

test('bundlePlan builds what a pattern matches with its options, an entry given among them too', withTmp((t, tmp) => {
  apps(tmp, { entries: { 'apps/*/src/index.js': { jsx: true, allowedPaths: ['apps', 'lib'] }, 'apps/a/src/*.ts': { typescript: true }, 'lib/*.js': { jsx: true } } })
  const config = readConfigEntries(tmp)
  const plan = bundlePlan({ cwd: tmp, entries: configEntries(config), values: {}, config })
  t.assert.deepStrictEqual(plan.builds.map((b) => [b.entries, b.jsx, b.typescript, b.policy?.label]), [
    [['apps/a/src/index.js', 'apps/b/src/index.js'], true, false, 'stasis.config.json: entries "apps/*/src/index.js"'],
    [['apps/a/src/worker.ts'], false, true, undefined],
    [['lib/shared.js'], true, false, undefined],
  ])
  const one = bundlePlan({ cwd: tmp, entries: ['./apps/b/src/index.js'], values: {}, config })
  t.assert.deepStrictEqual(one.builds.map((b) => [b.entries, b.jsx]), [[['./apps/b/src/index.js'], true]])
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['apps/b/src/index.js'], values: { flow: true }, config }),
    { message: "--flow can't be given for apps/b/src/index.js, whose options stasis.config.json's entries set: set it there" })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['apps/b/src/index.js', 'apps/b/src/own.js'], values: {}, config }),
    { message: "stasis.config.json's entries name apps/b/src/index.js but not apps/b/src/own.js: bundle either the entries it names or others, not both" })
  // The pattern itself, given, is no entry it names: a shell would have expanded it.
  t.assert.deepStrictEqual(bundlePlan({ cwd: tmp, entries: ['apps/*/src/index.js'], values: { flow: true }, config }).entries, ['apps/*/src/index.js'])
}))

test('bundlePlan builds unnamed entries with the flags, as without the config', withTmp((t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: 'ios' } })
  const plan = bundlePlan({ cwd: tmp, entries: ['cli.js'], values: { jsx: true, output: 'x.br' }, config: readConfigEntries(tmp) })
  t.assert.deepStrictEqual(plan.entries, ['cli.js'])
  t.assert.equal(plan.jsx, true)
  t.assert.equal(plan.metro, false)
  t.assert.equal(plan.output, 'x.br')
  t.assert.equal(plan.builds, undefined)
  // Its consent rules don't apply either: a flag that runs the project's code is just the flag.
  const consented = bundlePlan({ cwd: tmp, entries: ['cli.js', 'b.js'], values: { metro: true, platforms: ['ios'], 'metro-resolver': true, babel: true }, config: readConfigEntries(tmp) })
  t.assert.deepStrictEqual([consented.entries, consented.metroResolver, consented.babel], [['cli.js', 'b.js'], true, true])
}))

test('bundlePlan builds named entries with their own options, the same ones together', withTmp((t, tmp) => {
  project(tmp, {
    'index.js': { metro: true, platforms: ['ios', 'android'], jsx: true },
    'cli.js': { metro: false },
    'b.js': {},
  })
  const plan = bundlePlan({ cwd: tmp, entries: ['index.js', 'cli.js', './b.js'], values: { lockfile: 'l.json', add: true }, config: readConfigEntries(tmp) })
  t.assert.equal(plan.entries, undefined)
  t.assert.deepStrictEqual([plan.lockfile, plan.add], ['l.json', true])
  t.assert.deepStrictEqual(plan.builds.map((b) => [b.entries, b.metro, b.platforms, b.jsx]), [
    [['index.js'], true, ['ios', 'android'], true],
    [['cli.js', './b.js'], false, [], false],
  ])
}))

test('bundlePlan refuses flags for named entries, and naming only some', withTmp((t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: 'ios' }, 'cli.js': {} })
  const config = readConfigEntries(tmp)
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js'], values: { jsx: true }, config }),
    { message: "--jsx can't be given for index.js, whose options stasis.config.json's entries set: set it there" })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js', 'b.js'], values: {}, config }),
    { message: "stasis.config.json's entries name index.js but not b.js: bundle either the entries it names or others, not both" })
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { metro: true } } } })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js'], values: {}, config: readConfigEntries(tmp) }),
    { message: 'stasis.config.json: entries "index.js": --metro requires --platforms' })
}))

test('bundlePlan takes an option that runs the project\'s code from the config only with its flag as consent', withTmp((t, tmp) => {
  project(tmp, {
    'index.js': { metro: true, platforms: 'ios', 'metro-resolver': true },
    'cli.js': { metro: true, platforms: 'ios' },
    'b.js': {},
  })
  const config = readConfigEntries(tmp)
  // Set for an entry, but not given.
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js', 'cli.js'], values: {}, config }),
    { message: 'stasis.config.json: entries "index.js" sets metro-resolver, which runs the project\'s metro-resolver: pass --metro-resolver to allow it' })
  // Given, but set for none of the entries.
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['cli.js', 'b.js'], values: { 'metro-resolver': true }, config }),
    { message: "--metro-resolver is given, but stasis.config.json's entries set metro-resolver for none of cli.js, b.js" })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js'], values: { 'metro-resolver': true, babel: true }, config }),
    { message: "--babel is given, but stasis.config.json's entries set babel for none of index.js" })
  // Given, and set for some: it applies to those alone.
  const plan = bundlePlan({ cwd: tmp, entries: ['index.js', 'cli.js'], values: { 'metro-resolver': true }, config })
  t.assert.deepStrictEqual(plan.builds.map((b) => [b.entries, b.metroResolver]), [[['index.js'], true], [['cli.js'], false]])
  // cargo-target runs rustc: its consent is the flag with the same value.
  writeTree(tmp, { 'stasis.config.json': { entries: { 'a.rs': { 'cargo-target': 'host' }, 'b.rs': {} } } })
  const rust = readConfigEntries(tmp)
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['a.rs'], values: {}, config: rust }),
    { message: 'stasis.config.json: entries "a.rs" sets cargo-target=host, which runs rustc: pass --cargo-target=host to allow it' })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['a.rs', 'b.rs'], values: { 'cargo-target': 'aarch64-apple-darwin' }, config: rust }),
    { message: "--cargo-target=aarch64-apple-darwin is given, but stasis.config.json's entries set cargo-target=aarch64-apple-darwin for none of a.rs, b.rs" })
  const targeted = bundlePlan({ cwd: tmp, entries: ['a.rs', 'b.rs'], values: { 'cargo-target': 'host' }, config: rust })
  t.assert.deepStrictEqual(targeted.builds.map((b) => [b.entries, b.cargoTarget]), [[['a.rs'], 'host'], [['b.rs'], null]])
}))

test('bundlePlan takes an entry\'s flow from the config alone, as stasis strips with its own flow-remove-types', withTmp((t, tmp) => {
  project(tmp, { 'index.js': { flow: true }, 'cli.js': {} })
  const config = readConfigEntries(tmp)
  const plan = bundlePlan({ cwd: tmp, entries: ['index.js', 'cli.js'], values: {}, config })
  t.assert.deepStrictEqual(plan.builds.map((b) => [b.entries, b.flow]), [[['index.js'], true], [['cli.js'], false]])
  // It is an entry's option like any other: set there, not as a flag.
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js'], values: { flow: true }, config }),
    { message: "--flow can't be given for index.js, whose options stasis.config.json's entries set: set it there" })
}))

test('bundlePlan takes an entry\'s babel-aliases from the config alone, as reading a JSON file runs nothing', withTmp((t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: 'ios', 'babel-aliases': 'aliases.json' } })
  const config = readConfigEntries(tmp)
  t.assert.equal(bundlePlan({ cwd: tmp, entries: ['index.js'], values: {}, config }).builds[0].babelAliases, 'aliases.json')
  // It is an entry's option like any other: set there, not as a flag.
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js'], values: { 'babel-aliases': 'aliases.json' }, config }),
    { message: "--babel-aliases can't be given for index.js, whose options stasis.config.json's entries set: set it there" })
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { 'babel-aliases': 'aliases.json' } } } })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js'], values: {}, config: readConfigEntries(tmp) }),
    { message: 'stasis.config.json: entries "index.js": --babel-aliases is only valid with --metro' })
}))

test('bundleCommand builds each of builds and writes their union: bundle:metro beside bundle', withTmp(async (t, tmp) => {
  project(tmp)
  await bundleCommand({
    cwd: tmp,
    lockfile: 'stasis.lock.json',
    builds: [
      { entries: ['index.js'], metro: true, platforms: ['ios', 'android'] },
      { entries: ['cli.js'] },
    ],
  })
  const bundle = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['cli.js', 'index.js'])
  t.assert.deepStrictEqual(bundle.reason, { 'bundle': ['b.js', 'cli.js'], 'bundle:metro': ['a.android.js', 'a.ios.js', 'index.js'] })
  // The lockfile attests both builds' files.
  const lock = Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(Object.keys(lock.modules.get('.').files).toSorted(), ['a.android.js', 'a.ios.js', 'b.js', 'cli.js', 'index.js'])
}))

// Vite's production client build, and the key its resolution of an edge builds resolve apart is under.
const vite = { conditions: ['browser', 'production'], mainFields: ['browser', 'module', 'jsnext:main', 'jsnext', 'main'] }
const viteKey = 'module, browser, production (mainFields: browser, module, jsnext:main, jsnext, main)'
const nodeKeys = (target, extra = []) => ({ [['node', 'import', 'module-sync', 'node-addons', ...extra].join(', ')]: target, [['require', 'node', 'node-addons', ...extra, 'module-sync'].join(', ')]: target })
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EXODUS_STASIS_') && key !== 'NODE_OPTIONS'))
const runIn = (cwd, args, nodeOptions = '') => spawnCli(['run', ...args], cwd, { ...cleanEnv, NODE_OPTIONS: nodeOptions })

cliTest('bundleCommand keeps an edge builds resolve apart: none under `*`, a bundler\'s under its conditions and mainFields, each Node build\'s under its own conditions', withTmp(async (t, tmp) => {
  const logs = "import { where } from './shared.js'\nconsole.log(where)\n"
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'node_modules/pkg/package.json': { name: 'pkg', version: '1.0.0', exports: { browser: './index.browser.js', default: './index.js' } },
    'node_modules/pkg/index.browser.js': "export const where = 'browser'\n",
    'node_modules/pkg/index.js': "export const where = 'node'\n",
    'shared.js': "export { where } from 'pkg'\n",
    'app.js': logs,
    'api.js': logs,
    'worker.js': logs,
  })
  const edge = (imports) => Object.fromEntries([...imports].map(([key, byParent]) => [key, byParent.get('shared.js')?.get('pkg')]).filter(([, to]) => to))
  const both = { [viteKey]: 'node_modules/pkg/index.browser.js', ...nodeKeys('node_modules/pkg/index.js') }
  for (const builds of [[{ entries: ['app.js'], ...vite }, { entries: ['api.js'] }], [{ entries: ['api.js'] }, { entries: ['app.js'], ...vite }]]) {
    // eslint-disable-next-line no-await-in-loop -- each order's bundle read before the next overwrites it
    await bundleCommand({ cwd: tmp, lockfile: 'stasis.lock.json', builds })
    t.assert.deepStrictEqual(edge(readBundle(join(tmp, 'stasis.code.br')).imports), both)
    t.assert.deepStrictEqual(edge(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).imports), both)
  }
  // Each takes its own: Node by its conditions, or others no key records, never the bundler's; stasis build as a bundler,
  // or as Node under --platform=node.
  await Promise.all(['', '--conditions=development', '--no-addons'].map(async (options) => {
    const run = await runIn(tmp, ['--lock=ignore', '--bundle=load', 'api.js'], options)
    t.assert.equal(run.stdout, 'node\n', `${options}: ${run.stderr}`)
  }))
  for (const [entry, platform, where] of [['app.js', 'browser', 'browser'], ['api.js', 'node', 'node']]) {
    // eslint-disable-next-line no-await-in-loop -- one esbuild at a time
    await buildCommand({ cwd: tmp, artifact: 'stasis.code.br', entry, platform, output: join(tmp, 'out', entry) })
    t.assert.match(readFileSync(join(tmp, 'out', entry), 'utf8'), new RegExp(`where = "${where}"`, 'u'), entry)
  }
  // The lockfile alone holds a Node run to Node's resolutions, not the bundler's.
  rmSync(join(tmp, 'stasis.code.br'))
  const frozen = await runIn(tmp, ['--lock=frozen', 'api.js'], '--conditions=development')
  t.assert.equal(frozen.stdout, 'node\n', frozen.stderr)
  // Node builds whose conditions differ, each under its own.
  rmSync(join(tmp, 'stasis.lock.json'))
  await bundleCommand({ cwd: tmp, builds: [{ entries: ['api.js'] }, { entries: ['worker.js'], conditions: ['browser'] }] })
  const apart = readBundle(join(tmp, 'stasis.code.br')).imports
  t.assert.deepStrictEqual(edge(apart), { ...nodeKeys('node_modules/pkg/index.js'), ...nodeKeys('node_modules/pkg/index.browser.js', ['browser']) })
  t.assert.equal(apart.get('*').has('shared.js'), false)
  // Bundlers' apart each under its own, which stasis build of an entry takes as the bundle records its build.
  await bundleCommand({ cwd: tmp, builds: [{ entries: ['app.js'], ...vite }, { entries: ['worker.js'], mainFields: ['main'] }] })
  const recorded = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(edge(recorded.imports), { [viteKey]: 'node_modules/pkg/index.browser.js', 'module (mainFields: main)': 'node_modules/pkg/index.js' })
  t.assert.deepStrictEqual(Object.fromEntries(recorded.entryOptions), { 'app.js': vite, 'worker.js': { mainFields: ['main'] } })
  for (const [entry, where] of [['app.js', 'browser'], ['worker.js', 'node']]) {
    // eslint-disable-next-line no-await-in-loop -- one esbuild at a time
    await buildCommand({ cwd: tmp, artifact: 'stasis.code.br', entry, platform: 'browser', output: join(tmp, 'out', entry) })
    t.assert.match(readFileSync(join(tmp, 'out', entry), 'utf8'), new RegExp(`where = "${where}"`, 'u'), entry)
  }
  // A bundle recording none (one from before entryOptions) has stasis build told to name it.
  recorded.entryOptions = new Map()
  writeFileSync(join(tmp, 'unrecorded.code.br'), brotliCompressSync(recorded.serialize()))
  await t.assert.rejects(buildCommand({ cwd: tmp, artifact: 'unrecorded.code.br', entry: 'app.js', platform: 'browser', output: join(tmp, 'out', 'app.js') }), (error) => {
    t.assert.deepStrictEqual(error.cause.errors.map((e) => e.detail?.keys.toSorted()), [['module (mainFields: main)', viteKey]])
    return true
  })
  for (const [entry, options, where] of [['app.js', vite, 'browser'], ['worker.js', { mainFields: ['main'] }, 'node']]) {
    // eslint-disable-next-line no-await-in-loop -- one esbuild at a time
    await buildCommand({ cwd: tmp, artifact: 'unrecorded.code.br', entry, platform: 'browser', output: join(tmp, 'out', entry), ...options })
    t.assert.match(readFileSync(join(tmp, 'out', entry), 'utf8'), new RegExp(`where = "${where}"`, 'u'), entry)
  }

  // --add keeps them so where the bundle there keeps an edge apart, and refuses where its `*` edge could be either's.
  await bundleCommand({ cwd: tmp, builds: [{ entries: ['app.js'], ...vite }, { entries: ['api.js'] }] })
  await bundleCommand({ cwd: tmp, add: true, entries: ['worker.js'], conditions: ['worker'] })
  t.assert.deepStrictEqual(edge(readBundle(join(tmp, 'stasis.code.br')).imports), { ...both, ...nodeKeys('node_modules/pkg/index.js', ['worker']) })
  await bundleCommand({ cwd: tmp, add: true, entries: ['worker.js'] })
  t.assert.deepStrictEqual(edge(readBundle(join(tmp, 'stasis.code.br')).imports), { ...both, ...nodeKeys('node_modules/pkg/index.js', ['worker']) })
  await bundleCommand({ cwd: tmp, add: true, entries: ['worker.js'], mainFields: ['main'] })
  t.assert.deepStrictEqual(edge(readBundle(join(tmp, 'stasis.code.br')).imports), { ...both, ...nodeKeys('node_modules/pkg/index.js', ['worker']), 'module (mainFields: main)': 'node_modules/pkg/index.js' })
  await bundleCommand({ cwd: tmp, entries: ['app.js'], ...vite })
  await t.assert.rejects(bundleCommand({ cwd: tmp, add: true, entries: ['api.js'] }), {
    message: "bundleCommand: pkg from shared.js resolves to node_modules/pkg/index.browser.js in stasis.code.br, which records none of its builds as resolving it so, and apart in this one: bundle api.js, app.js in one run, which keeps each build's resolution",
  })
}))

cliTest('a frozen lockfile holds a Node run under conditions no key records to the import and the require() its edges resolve apart', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'node_modules/dual/package.json': { name: 'dual', version: '1.0.0', exports: { require: './c.cjs', import: './m.js' } },
    'node_modules/dual/c.cjs': "module.exports = 'cjs'\n",
    'node_modules/dual/m.js': "export default 'esm'\n",
    'legacy.cjs': "const cjs = require('dual')\nmodule.exports = import('dual').then((esm) => [esm.default, cjs])\n",
    'api.js': "import both from './legacy.cjs'\nconsole.log(...await both)\n",
  })
  await bundleCommand({ cwd: tmp, lockfile: 'stasis.lock.json', builds: [{ entries: ['api.js'] }] })
  const imports = Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).imports
  t.assert.deepStrictEqual(Object.fromEntries([...imports].map(([key, byParent]) => [key, byParent.get('legacy.cjs')?.get('dual')]).filter(([, to]) => to)), {
    'node, import, module-sync, node-addons': 'node_modules/dual/m.js',
    'require, node, node-addons, module-sync': 'node_modules/dual/c.cjs',
  })
  rmSync(join(tmp, 'stasis.code.br'))
  await Promise.all(['', '--conditions=development'].map(async (options) => {
    const run = await runIn(tmp, ['--lock=frozen', 'api.js'], options)
    t.assert.equal(run.stdout, 'esm cjs\n', `${options}: ${run.stderr}`)
  }))
}))

cliTest('a config\'s bundler entries under different conditions share a bundle, and stasis build takes each\'s own', withTmp(async (t, tmp) => {
  const logs = "import { where } from './shared.js'\nconsole.log(where)\n"
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'node_modules/pkg/package.json': { name: 'pkg', version: '1.0.0', exports: { worker: './index.worker.js', browser: './index.browser.js', default: './index.js' } },
    'node_modules/pkg/index.browser.js': "export const where = 'browser'\n",
    'node_modules/pkg/index.worker.js': "export const where = 'worker'\n",
    'node_modules/pkg/index.js': "export const where = 'node'\n",
    'shared.js': "export { where } from 'pkg'\n",
    'app.js': logs,
    'worker.js': logs,
    'api.js': logs,
    // Carried (`extra`), so stasis build reads each entry's options.
    'stasis.config.json': { extra: [], entries: { 'app.js': vite, 'worker.js': { conditions: 'worker', mainFields: 'browser,module,main' }, 'api.js': {} } },
  })
  const bundled = await spawnCli(['bundle', '--lockfile=stasis.lock.json', 'app.js', 'worker.js', 'api.js'], tmp, cleanEnv)
  t.assert.equal(bundled.status, 0, bundled.stderr)
  const edge = (imports) => Object.fromEntries([...imports].map(([key, byParent]) => [key, byParent.get('shared.js')?.get('pkg')]).filter(([, to]) => to))
  const each = {
    [viteKey]: 'node_modules/pkg/index.browser.js',
    'module, worker (mainFields: browser, module, main)': 'node_modules/pkg/index.worker.js',
    ...nodeKeys('node_modules/pkg/index.js'),
  }
  t.assert.deepStrictEqual(edge(readBundle(join(tmp, 'stasis.code.br')).imports), each)
  t.assert.deepStrictEqual(edge(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).imports), each)
  for (const [entry, platform, where] of [['app.js', 'browser', 'browser'], ['worker.js', 'browser', 'worker'], ['api.js', 'node', 'node']]) {
    // eslint-disable-next-line no-await-in-loop -- one esbuild at a time
    await buildCommand({ cwd: tmp, artifact: 'stasis.code.br', entry, platform, output: join(tmp, 'out', entry) })
    t.assert.match(readFileSync(join(tmp, 'out', entry), 'utf8'), new RegExp(`where = "${where}"`, 'u'), entry)
  }
  // Never a bundler's, its condition named or not.
  await Promise.all(['', '--conditions=worker'].map(async (options) => {
    const run = await runIn(tmp, ['--lock=frozen', '--bundle=load', 'api.js'], options)
    t.assert.equal(run.stdout, 'node\n', `${options}: ${run.stderr}`)
  }))
}))

cliTest('stasis build of an entry looks its imports up as the bundle or lockfile records its build, the config not carried, unless flags name another', withTmp(async (t, tmp) => {
  const logs = "import { where } from './shared.js'\nconsole.log(where)\n"
  const worker = { conditions: ['worker'], mainFields: ['browser', 'module', 'main'] }
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'node_modules/pkg/package.json': { name: 'pkg', version: '1.0.0', exports: { worker: './index.worker.js', browser: './index.browser.js', default: './index.js' } },
    'node_modules/pkg/index.browser.js': "export const where = 'browser'\n",
    'node_modules/pkg/index.worker.js': "export const where = 'worker'\n",
    'node_modules/pkg/index.js': "export const where = 'node'\n",
    'shared.js': "export { where } from 'pkg'\n",
    'app.js': logs,
    'worker.js': logs,
    'api.js': logs,
    'stasis.config.json': { entries: { 'app.js': vite, 'worker.js': { conditions: 'worker', mainFields: 'browser,module,main' }, 'api.js': {} } },
  })
  const bundled = await spawnCli(['bundle', '--lockfile=stasis.lock.json', 'app.js', 'worker.js', 'api.js'], tmp, cleanEnv)
  t.assert.equal(bundled.status, 0, bundled.stderr)
  // A plain Node build's entry records none.
  const recorded = { 'app.js': vite, 'worker.js': worker }
  const bundle = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.equal(bundle.sources.has('stasis.config.json'), false)
  t.assert.deepStrictEqual(Object.fromEntries(bundle.entryOptions), recorded)
  t.assert.deepStrictEqual(JSON.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).entryOptions, recorded)
  const build = (artifact, entry, platform, ...flags) => spawnCli(['build', `--output=out/${artifact}/${entry}`, `--platform=${platform}`, ...flags, artifact, entry], tmp, cleanEnv)
  // Each into its own output.
  await Promise.all(['stasis.code.br', 'stasis.lock.json'].flatMap((artifact) => [
    ['app.js', 'browser', 'browser', '--conditions=browser,production --mainFields=browser,module,jsnext:main,jsnext,main'],
    ['worker.js', 'browser', 'worker', '--conditions=worker --mainFields=browser,module,main'],
    ['api.js', 'node', 'node'],
  ].map(async ([entry, platform, where, shown]) => {
    const built = await build(artifact, entry, platform)
    t.assert.equal(built.status, 0, built.stderr)
    t.assert.match(readFileSync(join(tmp, 'out', artifact, entry), 'utf8'), new RegExp(`where = "${where}"`, 'u'), `${artifact} ${entry}`)
    t.assert.equal(built.stderr.includes(`[stasis] ${entry}: ${shown}, as ${artifact} records its build`), shown !== undefined, built.stderr)
  })))
  // Flags name another build's.
  const named = await build('stasis.code.br', 'app.js', 'browser', '--conditions=worker', '--mainFields=browser,module,main')
  t.assert.equal(named.status, 0, named.stderr)
  t.assert.match(readFileSync(join(tmp, 'out', 'stasis.code.br', 'app.js'), 'utf8'), /where = "worker"/u)
  // A run that rewrites the lockfile and bundle keeps what they record of the entries they still name.
  const run = await runIn(tmp, ['--lock=add', '--bundle=add', 'api.js'])
  t.assert.equal(run.status, 0, run.stderr)
  t.assert.deepStrictEqual(JSON.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).entryOptions, recorded)
  t.assert.deepStrictEqual(Object.fromEntries(readBundle(join(tmp, 'stasis.code.br')).entryOptions), recorded)
  // An entry bundled two ways records none: stasis build is told to name one.
  rmSync(join(tmp, 'stasis.lock.json'))
  await bundleCommand({ cwd: tmp, builds: [{ entries: ['app.js'], ...vite }, { entries: ['app.js'], ...worker }, { entries: ['worker.js'], ...worker }] })
  t.assert.deepStrictEqual(Object.fromEntries(readBundle(join(tmp, 'stasis.code.br')).entryOptions), { 'worker.js': worker })
  const unnamed = await build('stasis.code.br', 'app.js', 'browser')
  t.assert.notEqual(unnamed.status, 0)
  t.assert.match(unnamed.stderr, /name the entry's, as it was bundled, with --conditions=browser,production --mainFields=browser,module,jsnext:main,jsnext,main or --conditions=worker --mainFields=browser,module,main/u)
}))

test('a bundle records no entry\'s conditions in node_modules scope, which names no entry, and --add keeps the records in a lockfile it writes anew', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'node_modules/pkg/package.json': { name: 'pkg', version: '1.0.0', exports: { browser: './index.browser.js', default: './index.js' } },
    'node_modules/pkg/index.browser.js': "export const where = 'browser'\n",
    'node_modules/pkg/index.js': "export const where = 'node'\n",
    'app.js': "import { where } from 'pkg'\nconsole.log(where)\n",
    'api.js': "import { where } from 'pkg'\nconsole.log(where)\n",
  })
  await bundleCommand({ cwd: tmp, entries: ['app.js'], scope: 'node_modules', conditions: ['browser'] })
  t.assert.equal(readBundle(join(tmp, 'stasis.code.br')).entryOptions.size, 0)
  rmSync(join(tmp, 'stasis.code.br'))

  const lockOf = () => JSON.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).entryOptions
  await bundleCommand({ cwd: tmp, entries: ['app.js'], ...vite, lockfile: 'stasis.lock.json' })
  t.assert.deepStrictEqual(lockOf(), { 'app.js': vite })
  // lock = replace writes the lockfile anew from the bundle there and the build.
  await bundleCommand({ cwd: tmp, entries: ['api.js'], add: true, lockfile: 'stasis.lock.json', env: { ...process.env, EXODUS_STASIS_LOCK: 'replace' } })
  t.assert.deepStrictEqual(lockOf(), { 'app.js': vite })
  t.assert.deepStrictEqual(Object.fromEntries(readBundle(join(tmp, 'stasis.code.br')).entryOptions), { 'app.js': vite })
}))

cliTest('an entry\'s vite resolves as `vite build`\'s client does, its dev server\'s where NODE_ENV is development, beside its conditions, and stasis build takes it', withTmp(async (t, tmp) => {
  const logs = "import { where } from './shared.js'\nimport { field } from 'legacy'\nconsole.log(where, field)\n"
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'node_modules/pkg/package.json': { name: 'pkg', version: '1.0.0', exports: { worker: './index.worker.js', browser: { development: './index.dev.js', default: './index.browser.js' }, default: './index.js' } },
    'node_modules/pkg/index.browser.js': "export const where = 'browser'\n",
    'node_modules/pkg/index.dev.js': "export const where = 'development'\n",
    'node_modules/pkg/index.worker.js': "export const where = 'worker'\n",
    'node_modules/pkg/index.js': "export const where = 'node'\n",
    // No exports: Vite's mainFields take `jsnext:main` before `main`.
    'node_modules/legacy/package.json': { name: 'legacy', version: '1.0.0', type: 'module', main: 'index.js', 'jsnext:main': 'index.jsnext.js' },
    'node_modules/legacy/index.js': "export const field = 'main'\n",
    'node_modules/legacy/index.jsnext.js': "export const field = 'jsnext'\n",
    'shared.js': "export { where } from 'pkg'\n",
    'app.js': logs,
    'dev.js': logs,
    'worker.js': logs,
    // Carried (`extra`), so stasis build reads each entry's options.
    'stasis.config.json': { extra: [], entries: { 'app.js': { vite: true }, 'dev.js': { vite: true, define: 'process.env.NODE_ENV="development"' }, 'worker.js': { vite: true, conditions: 'worker' } } },
  })
  const bundled = await spawnCli(['bundle', '--lockfile=stasis.lock.json'], tmp, cleanEnv)
  t.assert.equal(bundled.status, 0, bundled.stderr)
  const fields = 'mainFields: browser, module, jsnext:main, jsnext, main'
  const edge = (imports) => Object.fromEntries([...imports].map(([key, byParent]) => [key, byParent.get('shared.js')?.get('pkg')]).filter(([, to]) => to))
  const each = {
    [viteKey]: 'node_modules/pkg/index.browser.js',
    [`module, browser, development (${fields})`]: 'node_modules/pkg/index.dev.js',
    [`module, browser, production, worker (${fields})`]: 'node_modules/pkg/index.worker.js',
  }
  const recorded = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(edge(recorded.imports), each)
  t.assert.deepStrictEqual(edge(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).imports), each)
  for (const entry of ['app.js', 'dev.js', 'worker.js']) t.assert.equal(recorded.imports.get('*').get(entry).get('legacy'), 'node_modules/legacy/index.jsnext.js', entry)
  const options = { 'app.js': vite, 'dev.js': { ...vite, conditions: ['browser', 'development'] }, 'worker.js': { ...vite, conditions: ['browser', 'production', 'worker'] } }
  t.assert.deepStrictEqual(Object.fromEntries(recorded.entryOptions), options)
  t.assert.deepStrictEqual(JSON.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).entryOptions, options)
  // As the bundle records each build, then, recording none, as the config it carries sets each entry.
  recorded.entryOptions = new Map()
  writeFileSync(join(tmp, 'unrecorded.code.br'), brotliCompressSync(recorded.serialize()))
  for (const artifact of ['stasis.code.br', 'unrecorded.code.br']) {
    for (const [entry, where] of [['app.js', 'browser'], ['dev.js', 'development'], ['worker.js', 'worker']]) {
      const output = join(tmp, 'out', artifact, entry)
      // eslint-disable-next-line no-await-in-loop -- one esbuild at a time
      await buildCommand({ cwd: tmp, artifact, entry, platform: 'browser', output })
      t.assert.match(readFileSync(output, 'utf8'), new RegExp(`where = "${where}"[^]*field = "jsnext"`, 'u'), `${artifact} ${entry}`)
    }
  }
  // The flag, for an entry the config doesn't name, which the lockfile there would hold to its entries.
  rmSync(join(tmp, 'stasis.lock.json'))
  const flagged = await spawnCli(['bundle', '--vite', '--output=flagged.code.br', 'shared.js'], tmp, cleanEnv)
  t.assert.equal(flagged.status, 0, flagged.stderr)
  const alone = readBundle(join(tmp, 'flagged.code.br'))
  t.assert.equal(alone.imports.get('*').get('shared.js').get('pkg'), 'node_modules/pkg/index.browser.js')
  t.assert.deepStrictEqual(Object.fromEntries(alone.entryOptions), { 'shared.js': vite })
}))

test('vite refuses what names another resolution: --metro, --next, --mainFields, a narrower scope, an entry not JS', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'package.json': { name: 'app', version: '1.0.0' }, 'app.js': '', 'lib.sol': 'contract A {}\n' })
  for (const [values, message] of [
    [{ vite: true, metro: true, platforms: ['ios'] }, "--vite can't be combined with --metro"],
    [{ vite: true, next: true }, "--vite can't be combined with --next"],
    [{ vite: true, mainFields: 'main' }, "--mainFields can't be combined with --vite, whose mainFields are Vite's"],
    [{ vite: true, scope: 'node_modules' }, "--vite can't be combined with --scope=node_modules"],
  ]) {
    t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['app.js'], values }), { message })
    const { platforms, mainFields, ...rest } = values
    const given = { ...rest, ...platforms && { platforms }, ...mainFields && { mainFields: [mainFields] } }
    // eslint-disable-next-line no-await-in-loop -- each refused before anything is built
    await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['app.js'], ...given }), { message: `bundleCommand: ${message}` })
  }
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['lib.sol'], values: { vite: true } }), { message: '--vite is only valid for JS bundles' })
  writeTree(tmp, { 'stasis.config.json': { scope: 'node_modules' } })
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['app.js'], vite: true }), { message: 'bundleCommand: stasis.config.json sets scope "node_modules", which --vite doesn\'t support; pass --scope=full' })
}))

cliTest('bundleCommand keeps a bundler\'s resolution apart where a Node build resolves an edge under require() and import() apart, or misses it', withTmp(async (t, tmp) => {
  const logs = "import both from './legacy.cjs'\nimport { web } from './probe.js'\nconsole.log(...await both, web)\n"
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'node_modules/dual/package.json': { name: 'dual', version: '1.0.0', exports: { require: './c.cjs', import: './m.js' } },
    'node_modules/dual/c.cjs': "module.exports = 'cjs'\n",
    'node_modules/dual/m.js': "export default 'esm'\n",
    'node_modules/web/package.json': { name: 'web', version: '1.0.0', exports: { browser: './web.js' } },
    'node_modules/web/web.js': "export default 'web'\n",
    'legacy.cjs': "const cjs = require('dual')\nmodule.exports = import('dual').then((esm) => [esm.default, cjs])\n",
    'probe.js': "export const web = await import('web').then(() => 'served', () => 'missed')\n",
    'app.js': logs,
    'api.js': logs,
  })
  await bundleCommand({ cwd: tmp, builds: [{ entries: ['app.js'], ...vite }, { entries: ['api.js'] }] })
  const { imports } = readBundle(join(tmp, 'stasis.code.br'))
  const edges = (parent, spec) => Object.fromEntries([...imports].map(([key, byParent]) => [key, byParent.get(parent)?.get(spec)]).filter(([, to]) => to))
  t.assert.deepStrictEqual(edges('legacy.cjs', 'dual'), {
    [viteKey]: 'node_modules/dual/c.cjs',
    'node, import, module-sync, node-addons': 'node_modules/dual/m.js',
    'require, node, node-addons, module-sync': 'node_modules/dual/c.cjs',
  })
  t.assert.deepStrictEqual(edges('probe.js', 'web'), { [viteKey]: 'node_modules/web/web.js' })
  // Under conditions no key records, Node's resolution by its context, and its miss a miss.
  await Promise.all(['', '--conditions=development'].map(async (options) => {
    const run = await runIn(tmp, ['--lock=ignore', '--bundle=load', 'api.js'], options)
    t.assert.equal(run.stdout, 'esm cjs missed\n', `${options}: ${run.stderr}`)
  }))
  // --add keeps an edge the bundle there keeps apart so, a Node build resolving it as the bundler does included.
  writeTree(tmp, { 'worker.js': logs })
  await bundleCommand({ cwd: tmp, add: true, entries: ['worker.js'], conditions: ['browser'] })
  const added = readBundle(join(tmp, 'stasis.code.br')).imports
  t.assert.equal(added.get('*').get('probe.js')?.has('web') ?? false, false)
  t.assert.equal((await runIn(tmp, ['--lock=ignore', '--bundle=load', 'worker.js'], '--conditions=browser')).stdout, 'esm cjs served\n')
  // So a later --add finds none of its own under `*`.
  await bundleCommand({ cwd: tmp, add: true, entries: ['api.js'] })
}))

test('bundleCommand carries an entry\'s Metro, React Native and Babel configs where it builds with --metro', withTmp(async (t, tmp) => {
  project(tmp)
  writeTree(tmp, {
    'metro.config.js': 'module.exports = {}\n',
    'react-native.config.js': 'module.exports = {}\n',
    'babel.config.js': 'module.exports = {}\n',
    'aliases.json': {},
  })
  const metro = { entries: ['index.js'], metro: true, platforms: ['ios'] }
  await bundleCommand({ cwd: tmp, output: 'a.br', lockfile: 'a.lock.json', builds: [metro, { entries: ['cli.js'] }] })
  // The configs under `bundle:metro:build`: they're the Metro build's, not the source Metro bundles.
  t.assert.deepStrictEqual(readBundle(join(tmp, 'a.br')).reason, {
    'bundle': ['b.js', 'cli.js'],
    'bundle:metro': ['a.ios.js', 'index.js'],
    'bundle:metro:build': ['metro.config.js', 'react-native.config.js'],
  })
  const lock = Lockfile.parse(readFileSync(join(tmp, 'a.lock.json'), 'utf8'))
  t.assert.ok(Object.hasOwn(lock.modules.get('.').files, 'metro.config.js'), 'the lockfile attests a config too')
  // The Babel config with --babel-aliases (or --babel); a Node build alone carries none of them.
  await bundleCommand({ cwd: tmp, output: 'b.br', builds: [{ ...metro, babelAliases: 'aliases.json' }, { entries: ['cli.js'] }] })
  t.assert.ok(readBundle(join(tmp, 'b.br')).reason['bundle:metro:build'].includes('babel.config.js'))
  await bundleCommand({ cwd: tmp, output: 'c.br', builds: [{ entries: ['cli.js'] }] })
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'c.br')).sources.keys()].toSorted(), ['b.js', 'cli.js'])
}))

cliTest('an entry\'s reason suffixes its own consumer; what its build pulls in keeps its own', withTmp(async (t, tmp) => {
  project(tmp)
  writeTree(tmp, { 'metro.config.js': 'module.exports = {}\n', 'react-native.config.js': 'module.exports = {}\n' })
  const bundled = async (output, entries) => {
    writeTree(tmp, { 'stasis.config.json': { entries } })
    const config = readConfigEntries(tmp)
    await bundleCommand({ cwd: tmp, ...bundlePlan({ cwd: tmp, entries: configEntries(config), values: {}, config }), output })
    return readBundle(join(tmp, output)).reason
  }
  const metro = { metro: true, platforms: ['ios'] }
  const configs = ['metro.config.js', 'react-native.config.js']
  t.assert.deepStrictEqual(await bundled('unset.br', { 'index.js': metro, 'cli.js': {} }), {
    'bundle': ['b.js', 'cli.js'], 'bundle:metro': ['a.ios.js', 'index.js'], 'bundle:metro:build': configs,
  })
  t.assert.deepStrictEqual(await bundled('tool.br', { 'index.js': { ...metro, reason: 'tool' }, 'cli.js': { reason: 'build' } }), {
    'bundle:build': ['b.js', 'cli.js'], 'bundle:metro:build': configs, 'bundle:metro:tool': ['a.ios.js', 'index.js'],
  })
  // A --metro build's own graph joins what its configs reach.
  t.assert.deepStrictEqual(await bundled('build.br', { 'index.js': { ...metro, reason: 'build' }, 'cli.js': { reason: 'tool' } }), {
    'bundle:metro:build': ['a.ios.js', 'index.js', ...configs], 'bundle:tool': ['b.js', 'cli.js'],
  })
  // Entries of another reason are built apart, as entries of other options are.
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { reason: 'build' }, 'cli.js': {} } } })
  const config = readConfigEntries(tmp)
  t.assert.deepStrictEqual(bundlePlan({ cwd: tmp, entries: configEntries(config), values: {}, config }).builds.map((build) => [build.entries, build.reason]), [[['index.js'], 'build'], [['cli.js'], undefined]])
  writeTree(tmp, { 'stasis.config.json': { entries: { 'cli.js': { reason: 'runtime' } } } })
  t.assert.throws(() => readConfigEntries(tmp), { message: 'stasis.config.json: entries "cli.js": reason must be "build", "tool" or "test", got "runtime"' })
  // Beside a `metro: true` entry, React Native's CLI and scripts are Metro's build's where no reason is set.
  writeTree(tmp, {
    'node_modules/react-native/package.json': { name: 'react-native', version: '1.0.0' },
    'node_modules/react-native/cli.js': '', 'node_modules/react-native/scripts/bundle.js': '', 'node_modules/react-native/scripts/codegen.js': '',
    'node_modules/@react-native-community/cli/package.json': { name: '@react-native-community/cli', version: '1.0.0' },
    'node_modules/@react-native-community/cli/build/bin.js': '',
    'node_modules/other/package.json': { name: 'other', version: '1.0.0' }, 'node_modules/other/cli.js': '',
  })
  const reasonsOf = (entries) => {
    writeTree(tmp, { 'stasis.config.json': { entries } })
    return Object.fromEntries([...readConfigEntries(tmp)].map(([key, { reason }]) => [key, reason]))
  }
  const tools = {
    './node_modules/react-native/cli.js': {}, './node_modules/react-native/scripts/bundle.js': {},
    './node_modules/react-native/scripts/codegen.js': { reason: 'tool' }, 'node_modules/@react-native-community/cli/build/*.js': {},
    'node_modules/other/cli.js': {}, 'cli.js': {},
  }
  t.assert.deepStrictEqual(reasonsOf({ 'index.js': { metro: true, platforms: ['ios'] }, ...tools }), {
    'index.js': undefined, 'node_modules/react-native/cli.js': 'build', 'node_modules/react-native/scripts/bundle.js': 'build',
    'node_modules/react-native/scripts/codegen.js': 'tool', 'node_modules/@react-native-community/cli/build/*.js': 'build',
    'node_modules/other/cli.js': undefined, 'cli.js': undefined,
  })
  t.assert.deepStrictEqual(Object.values(reasonsOf(tools)), [undefined, undefined, 'tool', undefined, undefined, undefined])
  // Named Metro's: `bundle:metro:build`, and with a reason set, `bundle:metro:<reason>`.
  const reason = await bundled('rn.br', { 'index.js': metro, './node_modules/react-native/cli.js': {}, './node_modules/react-native/scripts/codegen.js': { reason: 'tool' }, 'cli.js': { reason: 'build' } })
  t.assert.deepStrictEqual(reason, {
    'bundle:build': ['b.js', 'cli.js'], 'bundle:metro': ['a.ios.js', 'index.js'],
    'bundle:metro:build': [...configs, 'node_modules/react-native/cli.js'], 'bundle:metro:tool': ['node_modules/react-native/scripts/codegen.js'],
  })
  // The config's alone: no flag gives it.
  writeTree(tmp, { 'stasis.config.json': {} })
  const refused = await runCli(['bundle', '--reason=build', 'cli.js'], tmp)
  t.assert.notEqual(refused.status, 0)
  t.assert.match(refused.stderr, /--reason/u)
}))

cliTest('stasis run names its own consumer by the entry reason of what it runs', withTmp(async (t, tmp) => {
  project(tmp, { 'cli.js': { reason: 'build' }, 'index.js': { metro: true, platforms: ['ios'] } })
  const run = async (entry) => {
    const ran = await runIn(tmp, ['--lock=add', '--bundle=add', entry])
    t.assert.equal(ran.status, 0, ran.stderr)
    return readBundle(join(tmp, 'stasis.code.br')).reason
  }
  t.assert.deepStrictEqual(await run('cli.js'), { 'run:build': ['b.js', 'cli.js'] })
  // Another run adding to the bundle keeps its own name, an entry setting no reason `run`.
  writeTree(tmp, { 'app.js': "require('./b')\n" })
  t.assert.deepStrictEqual(await run('app.js'), { 'run': ['app.js', 'b.js'], 'run:build': ['b.js', 'cli.js'] })
}))

test('bundleCommand adds the config\'s extra once, beside each build\'s own consumer', withTmp(async (t, tmp) => {
  project(tmp)
  writeTree(tmp, { 'tool.js': 'module.exports = 2\n', 'stasis.config.json': { extra: ['tool.js'] } })
  await bundleCommand({ cwd: tmp, output: 'metro.br', metro: true, platforms: ['ios'], entries: ['index.js'] })
  // A --metro build's files stay bundle:metro's alone.
  t.assert.deepStrictEqual(readBundle(join(tmp, 'metro.br')).reason, { 'bundle:metro': ['a.ios.js', 'index.js'], 'extra': ['stasis.config.json', 'tool.js'] })
  await bundleCommand({ cwd: tmp, output: 'both.br', builds: [{ entries: ['index.js'], metro: true, platforms: ['ios'] }, { entries: ['cli.js'] }] })
  t.assert.deepStrictEqual(readBundle(join(tmp, 'both.br')).reason, { 'bundle': ['b.js', 'cli.js'], 'bundle:metro': ['a.ios.js', 'index.js'], 'extra': ['stasis.config.json', 'tool.js'] })
}))

test('bundleCommand keeps the repo its builds detect where it adds the config\'s extra to them', withTmp(async (t, tmp) => {
  project(tmp)
  const commit = 'a'.repeat(40)
  writeTree(tmp, {
    'tool.js': 'module.exports = 2\n',
    'stasis.config.json': { extra: ['tool.js'] },
    '.git/config': '[remote "origin"]\n\turl = git@github.com:o/app.git\n',
    '.git/HEAD': `${commit}\n`,
  })
  const repo = { github: 'o/app', directory: '', commit }
  const cases = [
    ['one entry', { entries: ['cli.js'] }],
    ['one build', { builds: [{ entries: ['cli.js'] }] }],
    ['two builds', { builds: [{ entries: ['index.js'], metro: true, platforms: ['ios'] }, { entries: ['cli.js'] }] }],
  ]
  for (const [label, options] of cases) {
    // eslint-disable-next-line no-await-in-loop -- one build at a time, over the same tree
    await bundleCommand({ cwd: tmp, output: 'out.br', ...options })
    const bundle = readBundle(join(tmp, 'out.br'))
    t.assert.deepStrictEqual(bundle.reason.extra, ['stasis.config.json', 'tool.js'], `${label}: extra added`)
    t.assert.deepStrictEqual({ ...bundle.repo }, repo, `${label}: repo kept`)
  }
}))

test('bundleCommand adds builds\' extra by the config\'s resources, whatever their number and order', withTmp(async (t, tmp) => {
  project(tmp)
  writeTree(tmp, { 'logo.png': 'png\n', 'stasis.config.json': { extra: ['logo.png'] } })
  const builds = [{ entries: ['index.js'], metro: true, platforms: ['ios'], resources: ['png'] }, { entries: ['cli.js'] }]
  // An entry's `resources` is its graph's, not the bundle's: neither order takes logo.png by it,
  // nor that entry built alone.
  await t.assert.rejects(bundleCommand({ cwd: tmp, output: 'x.br', builds }), /logo\.png/u)
  await t.assert.rejects(bundleCommand({ cwd: tmp, output: 'x.br', builds: builds.toReversed() }), /logo\.png/u)
  await t.assert.rejects(bundleCommand({ cwd: tmp, output: 'x.br', builds: builds.slice(0, 1) }), /logo\.png/u)
  writeTree(tmp, { 'stasis.config.json': { extra: ['logo.png'], resources: ['png'] } })
  await bundleCommand({ cwd: tmp, output: 'a.br', builds })
  await bundleCommand({ cwd: tmp, output: 'b.br', builds: builds.toReversed() })
  t.assert.equal(readBundle(join(tmp, 'a.br')).serialize(), readBundle(join(tmp, 'b.br')).serialize())
  t.assert.deepStrictEqual(readBundle(join(tmp, 'a.br')).reason.extra, ['logo.png', 'stasis.config.json'])
  t.assert.equal(readBundle(join(tmp, 'a.br')).formats.get('logo.png'), 'resource')
}))

test('bundleCommand refuses builds with entries, or whose bundles are rooted apart', withTmp(async (t, tmp) => {
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['index.js'], builds: [{ entries: ['cli.js'] }] }),
    { message: "bundleCommand: entries can't be combined with builds (each build sets its own)" })
  // A workspace package: a Node build's paths are relative to the workspace root, a Metro build's to cwd.
  writeTree(tmp, { 'package.json': { name: 'root', version: '1.0.0' } })
  const pkg = join(tmp, 'pkg')
  project(pkg)
  await t.assert.rejects(bundleCommand({ cwd: pkg, builds: [{ entries: ['index.js'], metro: true, platforms: ['ios'] }, { entries: ['cli.js'] }] }),
    { message: /^bundleCommand: index\.js and cli\.js can't be bundled together: their bundles' paths are relative to different roots/u })
}))

test('Config takes stasis bundle\'s entries and define, and nothing from them', (t) => {
  const config = new Config({ env: {}, lock: 'add', bundle: 'add' })
  config.loadConfig(JSON.stringify({ entries: { 'index.js': { metro: true } }, define: ['__DEV__=false'], scope: 'full' }))
  t.assert.deepStrictEqual([config.lock, config.bundleMode, config.scope], ['add', 'add', 'full'])
  t.assert.throws(() => new Config({ env: {}, lock: 'add' }).loadConfig(JSON.stringify({ bundle: { 'index.js': {} } })), /bundle can not be set here/u)
})

cliTest('CLI: stasis bundle alone bundles the entries stasis.config.json names, each with its options', withTmp(async (t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: ['ios', 'android'] }, 'cli.js': { metro: false } })
  const r = await runCli(['bundle'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(Object.keys(bundle.reason), ['bundle', 'bundle:metro'])
  t.assert.deepStrictEqual(bundle.reason['bundle:metro'], ['a.android.js', 'a.ios.js', 'index.js'])
  // As naming them would.
  const named = await runCli(['bundle', '--output=named.br', 'index.js', 'cli.js'], tmp)
  t.assert.equal(named.status, 0, named.stderr)
  t.assert.equal(readBundle(join(tmp, 'named.br')).serialize(), bundle.serialize())
}))

cliTest('CLI: stasis bundle alone bundles what a glob pattern in stasis.config.json\'s entries matches, as naming each would', withTmp(async (t, tmp) => {
  apps(tmp, { entries: { 'apps/*/src/index.js': { jsx: true } } })
  const r = await runCli(['bundle'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual([...bundle.entries], ['apps/a/src/index.js', 'apps/b/src/index.js'])
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['apps/a/src/index.js', 'apps/b/src/index.js', 'apps/b/src/own.js', 'lib/shared.js'])
  const named = await runCli(['bundle', '--output=named.br', 'apps/a/src/index.js', 'apps/b/src/index.js'], tmp)
  t.assert.equal(named.status, 0, named.stderr)
  t.assert.equal(readBundle(join(tmp, 'named.br')).serialize(), bundle.serialize())
  // One of them, with its options there.
  const one = await runCli(['bundle', '--output=one.br', 'apps/b/src/index.js'], tmp)
  t.assert.equal(one.status, 0, one.stderr)
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'one.br')).sources.keys()].toSorted(), ['apps/b/src/index.js', 'apps/b/src/own.js'])
  // A pattern matching nothing is a missing entry.
  apps(tmp, { entries: { 'nope/*/index.js': {} } })
  const none = await runCli(['bundle'], tmp)
  t.assert.notEqual(none.status, 0)
  t.assert.match(none.stderr, /entry not found: .*nope\/\*\/index\.js/u)
}))

cliTest('CLI: stasis bundle --lockfile-only writes the lockfile of the entries stasis.config.json names alone', withTmp(async (t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: ['ios', 'android'] }, 'cli.js': { metro: false } })
  const r = await runCli(['bundle', '--lockfile=only.lock.json', '--lockfile-only'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')), 'no bundle written')
  // The one a build writing the bundle too writes beside it.
  const beside = await runCli(['bundle', '--lockfile=beside.lock.json'], tmp)
  t.assert.equal(beside.status, 0, beside.stderr)
  t.assert.equal(readFileSync(join(tmp, 'only.lock.json'), 'utf8'), readFileSync(join(tmp, 'beside.lock.json'), 'utf8'))
  t.assert.deepStrictEqual([...Lockfile.parse(readFileSync(join(tmp, 'only.lock.json'), 'utf8')).entries].toSorted(), ['cli.js', 'index.js'])
}))

cliTest('CLI: stasis bundle refuses a flag for an entry stasis.config.json names', withTmp(async (t, tmp) => {
  project(tmp, { 'index.js': { metro: true, platforms: 'ios' } })
  const r = await runCli(['bundle', '--jsx', 'index.js'], tmp)
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Error: --jsx can't be given for index\.js, whose options stasis\.config\.json's entries set/u)
  // An option that runs the project's code needs its flag as consent.
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { metro: true, platforms: 'ios', babel: true } } } })
  const unconsented = await runCli(['bundle'], tmp)
  t.assert.equal(unconsented.status, 1)
  t.assert.match(unconsented.stderr, /Error: stasis\.config\.json: entries "index\.js" sets babel, which runs the project's Babel config: pass --babel to allow it/u)
  // An entry it doesn't name takes flags, as without it.
  const plain = await runCli(['bundle', '--mainFields=main', '--output=plain.br', 'cli.js'], tmp)
  t.assert.equal(plain.status, 0, plain.stderr)
  t.assert.deepStrictEqual(Object.keys(readBundle(join(tmp, 'plain.br')).reason), ['bundle'])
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
  const r = await runCli(['bundle'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual(readBundle(join(tmp, 'stasis.code.br')).reason, { bundle: ['dep.js', 'index.js'] })
  t.assert.throws(() => readFileSync(join(tmp, 'node_modules/flow-remove-types/loaded')), { code: 'ENOENT' })
}))

cliTest('CLI: stasis bundle builds an entry stasis.config.json sets metro for, or --metro, with JSX, Flow and Metro\'s release defines', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0' },
    'index.js': "// @flow\nconst f = (x: number): number => x\nif (__DEV__) require('./dev.js')\nif (process.env.NODE_ENV !== 'production') require('./notProd.js')\nrequire('./b.js')\nmodule.exports = <View>{f(1)}</View>\n",
    'dev.js': 'module.exports = 1\n',
    'notProd.js': 'module.exports = 1\n',
    'b.js': 'module.exports = 1\n',
    'stasis.config.json': { entries: { 'index.js': { metro: true, platforms: ['ios'] } } },
  })
  const files = (bundle) => [...readBundle(join(tmp, bundle)).sources.keys()].toSorted()
  const configured = await runCli(['bundle', '--output=configured.br'], tmp)
  t.assert.equal(configured.status, 0, configured.stderr)
  t.assert.deepStrictEqual(files('configured.br'), ['b.js', 'index.js'])
  // The entry's define takes the place of the default for its name alone.
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { metro: true, platforms: ['ios'], define: '__DEV__=true' } } } })
  const dev = await runCli(['bundle', '--output=dev.br'], tmp)
  t.assert.equal(dev.status, 0, dev.stderr)
  t.assert.deepStrictEqual(files('dev.br'), ['b.js', 'dev.js', 'index.js'])
  // And as flags.
  writeTree(tmp, { 'stasis.config.json': {} })
  const flags = await runCli(['bundle', '--metro', '--platforms=ios', '--output=flags.br', 'index.js'], tmp)
  t.assert.equal(flags.status, 0, flags.stderr)
  t.assert.deepStrictEqual(files('flags.br'), ['b.js', 'index.js'])
}))

// A JS project with a Foundry one at its root: src/A.sol imports dep/D.sol by remappings.txt.
const mixed = (dir, config) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'src/a.js': "require('./b.js')\n",
  'src/b.js': '',
  'foundry.toml': '[profile.default]\nlibs = ["dependencies"]\n\n[dependencies]\n',
  'remappings.txt': 'dep/=lib/dep/\n',
  'lib/dep/D.sol': 'pragma solidity ^0.8.0;\ncontract D {}\n',
  'src/A.sol': 'pragma solidity ^0.8.0;\nimport "dep/D.sol";\ncontract A {}\n',
  ...(config === undefined ? {} : { 'stasis.config.json': config }),
})

test('bundlePlan builds JS, Solidity and Rust entries apart, a build of each language, their flags valid for each', withTmp((t, tmp) => {
  mixed(tmp)
  const plan = bundlePlan({ cwd: tmp, entries: ['src/a.js', 'src/A.sol', 'src'], values: { output: 'x.br' } })
  t.assert.equal(plan.entries, undefined)
  t.assert.equal(plan.output, 'x.br')
  t.assert.deepStrictEqual(plan.builds.map((build) => build.entries), [['src/a.js'], ['src/A.sol', 'src']], 'a directory entry is Solidity')
  t.assert.deepStrictEqual(bundlePlan({ cwd: tmp, entries: ['src/a.js', 'src/A.sol'], values: { deptree: true } }).deptree, true)
  const withRust = bundlePlan({ cwd: tmp, entries: ['src/a.js', 'rs/src/lib.rs', 'src', 'rs/src/main.rs'], values: { deptree: true } })
  t.assert.deepStrictEqual(withRust.builds.map((build) => build.entries), [['src/a.js'], ['rs/src/lib.rs', 'rs/src/main.rs'], ['src']])
  t.assert.deepStrictEqual(bundlePlan({ cwd: tmp, entries: ['rs/src/lib.rs', 'src/A.sol'], values: {} }).builds.map((build) => build.entries), [['rs/src/lib.rs'], ['src/A.sol']])
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['src/a.js', 'rs/src/lib.rs'], values: { 'cargo-features': 'x' } }), { message: "--cargo-features is only valid for Rust bundles, and src/a.js is not of one: give each language's entries' options apart, in stasis.config.json's entries" })
  // A flag of one language alone, or a lockfile, which no Solidity bundle has: refused.
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['src/a.js', 'src/A.sol'], values: { conditions: 'x' } }), { message: "--conditions is only valid for JS bundles, and src/A.sol is not of one: give each language's entries' options apart, in stasis.config.json's entries" })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['src/a.js', 'src/A.sol'], values: { lockfile: 'l.json' } }), { message: '--lockfile is only valid for JS bundles' })
  // Other languages together still not.
  writeTree(tmp, { 'x.php': '<?php\n' })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['src/a.js', 'x.php'], values: {} }), /^Error: bundle entries must all be \.sol, .* or mix \.js\/.*, \.sol and \.rs$/u)
  // stasis.config.json's entries of both, with the same options: one build of each all the same.
  mixed(tmp, { entries: { 'src/a.js': {}, 'src/A.sol': {} } })
  t.assert.deepStrictEqual(bundlePlan({ cwd: tmp, entries: ['src/a.js', 'src/A.sol'], values: {}, config: readConfigEntries(tmp) }).builds.map((build) => build.entries), [['src/a.js'], ['src/A.sol']])
}))

cliTest('CLI: stasis bundle bundles JS and Solidity entries together, each as its own bundle would, given or named in stasis.config.json', withTmp(async (t, tmp) => {
  mixed(tmp)
  const r = await runCli(['bundle', '--output=both.br', 'src/a.js', 'src/A.sol'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const both = readBundle(join(tmp, 'both.br'))
  t.assert.deepStrictEqual([...both.entries].toSorted(), ['src/A.sol', 'src/a.js'])
  t.assert.deepStrictEqual([...both.sources.keys()].toSorted(), ['lib/dep/D.sol', 'src/A.sol', 'src/a.js', 'src/b.js'], 'D.sol by the remapping')
  // Each language's files as its own bundle has them.
  for (const [entry, out] of [['src/a.js', 'js.br'], ['src/A.sol', 'sol.br']]) {
    // eslint-disable-next-line no-await-in-loop -- one bundle at a time
    t.assert.equal((await runCli(['bundle', `--output=${out}`, entry], tmp)).status, 0)
    for (const [path, content] of readBundle(join(tmp, out)).sources) t.assert.equal(both.sources.get(path), content, path)
  }
  // stasis.config.json's entries, bare: the same bundle.
  mixed(tmp, { entries: { 'src/a.js': {}, 'src/A.sol': {} } })
  const bare = await runCli(['bundle', '--output=bare.br'], tmp)
  t.assert.equal(bare.status, 0, bare.stderr)
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'bare.br')).sources.keys()].toSorted(), [...both.sources.keys()].toSorted())
}))

cliTest('CLI: stasis bundle bundles JS and Rust entries together, each as its own bundle would, given or named in stasis.config.json', withTmp(async (t, tmp) => {
  const layout = (config) => writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0' },
    'src/a.js': "require('./b.js')\n",
    'src/b.js': '',
    'rs/Cargo.toml': '[package]\nname = "rs"\nversion = "0.1.0"\nedition = "2021"\n',
    'rs/Cargo.lock': '# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "rs"\nversion = "0.1.0"\n',
    'rs/src/lib.rs': 'mod m;\n',
    'rs/src/m.rs': '',
    ...(config === undefined ? {} : { 'stasis.config.json': config }),
  })
  layout()
  const r = await runCli(['bundle', '--output=both.br', 'src/a.js', 'rs/src/lib.rs'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const both = readBundle(join(tmp, 'both.br'))
  t.assert.deepStrictEqual([...both.entries].toSorted(), ['rs/src/lib.rs', 'src/a.js'])
  t.assert.deepStrictEqual([...both.sources.keys()].toSorted(), ['rs/src/lib.rs', 'rs/src/m.rs', 'src/a.js', 'src/b.js'])
  for (const [entry, out] of [['src/a.js', 'js.br'], ['rs/src/lib.rs', 'rs.br']]) {
    // eslint-disable-next-line no-await-in-loop -- one bundle at a time
    t.assert.equal((await runCli(['bundle', `--output=${out}`, entry], tmp)).status, 0)
    for (const [path, content] of readBundle(join(tmp, out)).sources) t.assert.equal(both.sources.get(path), content, path)
  }
  layout({ entries: { 'src/a.js': {}, 'rs/src/lib.rs': {} } })
  const bare = await runCli(['bundle', '--output=bare.br'], tmp)
  t.assert.equal(bare.status, 0, bare.stderr)
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'bare.br')).sources.keys()].toSorted(), [...both.sources.keys()].toSorted())
}))

test('readConfigEntries reads an entry\'s define as the --define flags it gives, each one whole', withTmp((t, tmp) => {
  writeTree(tmp, {
    'stasis.config.json': {
      entries: {
        'index.js': { define: ['__DEV__=false', 'process.env.NODE_ENV="production,min"'] },
        'cli.js': { define: '__DEV__=true' },
      },
    },
  })
  t.assert.deepStrictEqual([...readConfigEntries(tmp)].map(([key, { values }]) => [key, values]), [
    ['index.js', { define: ['__DEV__=false', 'process.env.NODE_ENV="production,min"'] }],
    ['cli.js', { define: ['__DEV__=true'] }],
  ])
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { define: { __DEV__: false } } } } })
  t.assert.throws(() => readConfigEntries(tmp), /entries "index\.js": define must be a string or an array of strings/u)
}))

test('bundlePlan parses --define, and builds entries whose defines differ apart', withTmp((t, tmp) => {
  const plan = bundlePlan({ cwd: tmp, entries: ['index.js'], values: { define: ['__DEV__=false', 'process.env.NODE_ENV="production"', 'LEVEL=2', 'TAG=null'] } })
  t.assert.deepStrictEqual(plan.define, { __DEV__: false, 'process.env.NODE_ENV': 'production', LEVEL: 2, TAG: null })
  t.assert.equal(bundlePlan({ cwd: tmp, entries: ['index.js'], values: {} }).define, undefined)
  const refused = (values, entries, message) => t.assert.throws(() => bundlePlan({ cwd: tmp, entries, values }), { message })
  refused({ define: ['__DEV__'] }, ['index.js'], '--define must be KEY=VALUE, not "__DEV__"')
  refused({ define: ['=false'] }, ['index.js'], '--define must be KEY=VALUE, not "=false"')
  refused({ define: ['process.env.NODE_ENV=production'] }, ['index.js'],
    '--define\'s value for process.env.NODE_ENV must be JSON (a quoted string, a number, true, false or null), not "production"')
  refused({ define: ['__DEV__=[]'] }, ['index.js'], '--define\'s value for __DEV__ must be a string, number, boolean or null, not []')
  refused({ define: ['process.env["X"]=1'] }, ['index.js'], '--define names an identifier or a dotted path of them, not "process.env[\\"X\\"]"')
  refused({ define: ['A=1', 'A=2'] }, ['index.js'], '--define gives A a value twice')
  refused({ define: ['A=1'] }, ['src/A.sol'], '--define is only valid for JS bundles')

  project(tmp, {
    'index.js': { define: ['__DEV__=false'] },
    'cli.js': { define: '__DEV__=true' },
    'b.js': { define: ['__DEV__=false'] },
  })
  const builds = bundlePlan({ cwd: tmp, entries: ['index.js', 'cli.js', 'b.js'], values: {}, config: readConfigEntries(tmp) }).builds
  t.assert.deepStrictEqual(builds.map((b) => [b.entries, b.define]), [[['index.js', 'b.js'], { __DEV__: false }], [['cli.js'], { __DEV__: true }]])
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js'], values: { define: ['__DEV__=true'] }, config: readConfigEntries(tmp) }),
    { message: "--define can't be given for index.js, whose options stasis.config.json's entries set: set it there" })
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { define: [] } } } })
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['index.js'], values: {}, config: readConfigEntries(tmp) }),
    { message: 'stasis.config.json: entries "index.js": --define must give at least one KEY=VALUE' })
}))

cliTest('CLI: stasis bundle --define leaves out the imports of the branches it keeps from running', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0' },
    'index.js': "if (__DEV__) require('./dev.js')\nif (process.env.NODE_ENV !== 'production') require('./notProd.js')\nrequire('./b.js')\n",
    'dev.js': 'module.exports = 1\n',
    'notProd.js': 'module.exports = 1\n',
    'b.js': 'module.exports = 1\n',
  })
  const r = await runCli(['bundle', '--define=__DEV__=false', '--define', 'process.env.NODE_ENV="production"', '--output=release.br', 'index.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'release.br')).sources.keys()].toSorted(), ['b.js', 'index.js'])
  // stasis.config.json's entries give it too.
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { define: ['__DEV__=true'] } } } })
  const configured = await runCli(['bundle', '--output=dev.br'], tmp)
  t.assert.equal(configured.status, 0, configured.stderr)
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'dev.br')).sources.keys()].toSorted(), ['b.js', 'dev.js', 'index.js', 'notProd.js'])
  const bad = await runCli(['bundle', '--define=process.env.NODE_ENV=production', 'b.js'], tmp)
  t.assert.equal(bad.status, 1)
  t.assert.match(bad.stderr, /Error: --define's value for process\.env\.NODE_ENV must be JSON/u)
}))

test("readConfigEntries gives every JS entry the config's own define, which no entry's own may be beside", withTmp((t, tmp) => {
  const define = ['__DEV__=false', 'process.env.NODE_ENV="production"']
  mixed(tmp, { define, entries: { 'src/a.js': { jsx: true }, 'src/b.js': {}, 'src/A.sol': {} } })
  t.assert.deepStrictEqual([...readConfigEntries(tmp)].map(([key, { values }]) => [key, values]), [
    ['src/a.js', { jsx: true, define }],
    ['src/b.js', { define }],
    ['src/A.sol', {}],
  ])
  t.assert.deepStrictEqual(readConfigDefine(tmp), define)
  // Without entries too: it is every entry's, named there or not.
  writeTree(tmp, { 'stasis.config.json': { define: '__DEV__=false' } })
  t.assert.equal(readConfigEntries(tmp), null)
  t.assert.deepStrictEqual(readConfigDefine(tmp), ['__DEV__=false'])
  t.assert.equal(readConfigDefine(join(tmp, 'src')), undefined)
  const refused = (config, message) => {
    writeTree(tmp, { 'stasis.config.json': config })
    t.assert.throws(() => readConfigEntries(tmp), { message })
    t.assert.throws(() => readConfigDefine(tmp), { message })
  }
  // An entry's own, whichever entry, and whatever it gives.
  refused({ define: '__DEV__=false', entries: { 'src/a.js': {}, 'src/b.js': { define: [] } } },
    'stasis.config.json: define can\'t be combined with entries "src/b.js"\'s define')
  refused({ define: { __DEV__: false } }, 'stasis.config.json: define must be a string or an array of strings')
  refused({ define: [] }, 'stasis.config.json: define: --define must give at least one KEY=VALUE')
  refused({ define: ['__DEV__=yes'] }, 'stasis.config.json: define: --define\'s value for __DEV__ must be JSON (a quoted string, a number, true, false or null), not "yes"')
}))

test("bundlePlan builds every JS entry with the config's own define, named in its entries or not, and refuses --define beside it", withTmp((t, tmp) => {
  mixed(tmp, { define: ['__DEV__=false'], entries: { 'src/a.js': { jsx: true }, 'src/b.js': {} } })
  const named = bundlePlan({ cwd: tmp, entries: ['src/a.js', 'src/b.js'], values: {}, config: readConfigEntries(tmp) })
  t.assert.deepStrictEqual(named.builds.map((b) => [b.entries, b.jsx, b.define]), [[['src/a.js'], true, { __DEV__: false }], [['src/b.js'], false, { __DEV__: false }]])
  const message = "--define can't be given, as stasis.config.json's define gives every entry's: set it there"
  t.assert.throws(() => bundlePlan({ cwd: tmp, entries: ['src/a.js'], values: { define: ['__DEV__=false'] }, config: readConfigEntries(tmp) }), { message })
  // Entries it names none of: of a config naming others, or none.
  const unnamed = bundlePlan({ cwd: tmp, entries: ['src/c.js'], values: { jsx: true }, config: readConfigEntries(tmp) })
  t.assert.deepStrictEqual([unnamed.entries, unnamed.jsx, unnamed.define], [['src/c.js'], true, { __DEV__: false }])
  writeTree(tmp, { 'stasis.config.json': { define: '__DEV__=false' } })
  // Only the JS ones: a .sol entry has no defines.
  const both = bundlePlan({ cwd: tmp, entries: ['src/a.js', 'src/A.sol'], values: {}, config: readConfigEntries(tmp) })
  t.assert.deepStrictEqual(both.builds.map((b) => [b.entries, b.define]), [[['src/a.js'], { __DEV__: false }], [['src/A.sol'], undefined]])
  t.assert.equal(bundlePlan({ cwd: tmp, entries: ['src/A.sol'], values: {}, config: null }).define, undefined)
  for (const entries of [['src/a.js'], ['src/A.sol']]) {
    t.assert.throws(() => bundlePlan({ cwd: tmp, entries, values: { define: ['__DEV__=false'] }, config: null }), { message }, entries[0])
  }
}))

test("bundlePlan defines __DEV__ as false and process.env.NODE_ENV as \"production\" for every JS entry where the config sets production, beneath the config's define, an entry's or --define", withTmp((t, tmp) => {
  const NODE_ENV = 'process.env.NODE_ENV'
  const PRODUCTION = { __DEV__: false, [NODE_ENV]: 'production' }
  const plan = (config, values = {}, entries = ['src/a.js']) => {
    writeTree(tmp, { 'stasis.config.json': config })
    return bundlePlan({ cwd: tmp, entries, values, config: readConfigEntries(tmp) })
  }
  mixed(tmp)
  // Whether or not a define is given: beside one of another name.
  t.assert.deepStrictEqual(plan({ production: true }).define, PRODUCTION)
  t.assert.deepStrictEqual(plan({ production: true }, { define: ['LEVEL=2'] }).define, { ...PRODUCTION, LEVEL: 2 })
  t.assert.deepStrictEqual(plan({ production: true, define: 'LEVEL=2' }).define, { ...PRODUCTION, LEVEL: 2 })
  // A define of either name replaces that one alone: the config's, --define, or an entry's.
  t.assert.deepStrictEqual(plan({ production: true, define: `${NODE_ENV}="development"` }).define, { __DEV__: false, [NODE_ENV]: 'development' })
  t.assert.deepStrictEqual(plan({ production: true, define: '__DEV__=true' }).define, { __DEV__: true, [NODE_ENV]: 'production' })
  t.assert.deepStrictEqual(plan({ production: true }, { define: [`${NODE_ENV}="development"`] }).define, { __DEV__: false, [NODE_ENV]: 'development' })
  t.assert.deepStrictEqual(plan({ production: true }, { define: ['__DEV__=true'] }).define, { __DEV__: true, [NODE_ENV]: 'production' })
  t.assert.deepStrictEqual(plan({ production: true }, { define: ['__DEV__=true', `${NODE_ENV}="development"`] }).define, { __DEV__: true, [NODE_ENV]: 'development' })
  const named = plan({ production: true, entries: { 'src/a.js': { define: [`${NODE_ENV}=null`, '__DEV__=null'] }, 'src/b.js': { jsx: true } } }, {}, ['src/a.js', 'src/b.js'])
  t.assert.deepStrictEqual(named.builds.map((b) => [b.entries, b.define]), [[['src/a.js'], { __DEV__: null, [NODE_ENV]: null }], [['src/b.js'], PRODUCTION]])
  // JS entries alone: a .sol entry has no defines.
  const both = plan({ production: true }, {}, ['src/a.js', 'src/A.sol'])
  t.assert.deepStrictEqual(both.builds.map((b) => [b.entries, b.define]), [[['src/a.js'], PRODUCTION], [['src/A.sol'], undefined]])
  t.assert.equal(plan({ production: true }, {}, ['src/A.sol']).define, undefined)
  t.assert.equal(plan({ production: false }).define, undefined)
  t.assert.throws(() => plan({ production: 'yes' }), (err) => err instanceof TypeError && err.message === 'stasis.config.json: production must be true or false, got "yes"')
}))

cliTest("CLI: stasis bundle leaves out what __DEV__ and process.env.NODE_ENV !== 'production' import where stasis.config.json sets production", withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0' },
    'index.js': "if (__DEV__) require('./dev.js')\nif (process.env.NODE_ENV !== 'production') require('./notProd.js')\nrequire('./b.js')\n",
    'dev.js': 'module.exports = 1\n',
    'notProd.js': 'module.exports = 1\n',
    'b.js': 'module.exports = 1\n',
  })
  const bundled = async (config, args = []) => {
    writeTree(tmp, { 'stasis.config.json': config })
    const r = await runCli(['bundle', '--output=out.br', ...args, 'index.js'], tmp)
    t.assert.equal(r.status, 0, r.stderr)
    return [...readBundle(join(tmp, 'out.br')).sources.keys()].toSorted()
  }
  t.assert.deepStrictEqual(await bundled({ production: true }), ['b.js', 'index.js'])
  t.assert.deepStrictEqual(await bundled({ production: true }, ['--define=LEVEL=2']), ['b.js', 'index.js'])
  t.assert.deepStrictEqual(await bundled({ production: true }, ['--define=__DEV__=true']), ['b.js', 'dev.js', 'index.js'])
  t.assert.deepStrictEqual(await bundled({ production: true }, ['--define=process.env.NODE_ENV="development"']), ['b.js', 'index.js', 'notProd.js'])
  t.assert.deepStrictEqual(await bundled({ production: true, define: ['__DEV__=true', 'process.env.NODE_ENV="development"'] }), ['b.js', 'dev.js', 'index.js', 'notProd.js'])
  t.assert.deepStrictEqual(await bundled({}), ['b.js', 'dev.js', 'index.js', 'notProd.js'])
}))

cliTest("CLI: stasis bundle builds every entry with stasis.config.json's own define, named in its entries or not", withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0' },
    'index.js': "if (__DEV__) require('./dev.js')\nif (process.env.NODE_ENV !== 'production') require('./notProd.js')\nrequire('./b.js')\n",
    'cli.js': "if (__DEV__) import('./dev.js')\n",
    'dev.js': 'module.exports = 1\n',
    'notProd.js': 'module.exports = 1\n',
    'b.js': 'module.exports = 1\n',
  })
  const define = ['__DEV__=false', 'process.env.NODE_ENV="production"']
  const bundled = async (config, args) => {
    writeTree(tmp, { 'stasis.config.json': config })
    const r = await runCli(['bundle', '--output=out.br', ...args], tmp)
    t.assert.equal(r.status, 0, r.stderr)
    return [...readBundle(join(tmp, 'out.br')).sources.keys()].toSorted()
  }
  t.assert.deepStrictEqual(await bundled({ define }, ['index.js', 'cli.js']), ['b.js', 'cli.js', 'index.js'])
  t.assert.deepStrictEqual(await bundled({ define, entries: { 'index.js': {}, 'cli.js': {} } }, []), ['b.js', 'cli.js', 'index.js'])
  // Under --metro, in the place of its default for the name it gives.
  writeTree(tmp, { 'stasis.config.json': { define: '__DEV__=true', entries: { 'index.js': { metro: true, platforms: ['ios'] } } } })
  const metro = await runCli(['bundle', '--output=metro.br'], tmp)
  t.assert.equal(metro.status, 0, metro.stderr)
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'metro.br')).sources.keys()].toSorted(), ['b.js', 'dev.js', 'index.js'])
  const refused = async (config, args, message) => {
    writeTree(tmp, { 'stasis.config.json': config })
    const r = await runCli(['bundle', '--output=no.br', ...args], tmp)
    t.assert.equal(r.status, 1)
    t.assert.match(r.stderr, message)
    t.assert.equal(existsSync(join(tmp, 'no.br')), false)
  }
  await refused({ define }, ['--define=__DEV__=false', 'index.js'], /^Error: --define can't be given, as stasis\.config\.json's define gives every entry's: set it there$/mu)
  await refused({ define, entries: { 'index.js': {}, 'cli.js': { define: '__DEV__=true' } } }, ['index.js'], /^Error: stasis\.config\.json: define can't be combined with entries "cli\.js"'s define/mu)
}))

// Every cliTest above, after the in-process tests: each spawns its own CLI processes in its own tmp,
// so CONCURRENCY of them overlap.
describe('stasis CLI (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  for (const args of cliTests) test(...args)
})
