// What a State records of the files and edges it is given, serves of them, forwards to another process, and says of who
// brought them in.
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Bundle } from '@exodus/stasis-core/bundle'
import { State } from '@exodus/stasis-core/state'
// shard.js is internal to stasis-core: no package export.
import { SHARD_VERSION, serializeShard } from '../stasis-core/src/shard.js'
import { fixturePath, readBundle, readBundleJson, writeJson } from './files.helper.js'
import { fileURL } from './fs-state.helper.js'
import { withTmp, withTree } from './tmp.helper.js'

const root = fixturePath('state')
const foo = fileURL(root, 'src/foo.js')
const bar = fileURL(root, 'src/bar.js')
const FOO = 'export const a = 1\n'
const newState = () => new State(root, { bundle: 'add' })

const P = { name: 'p', version: '1.0.0' }
const withProject = (files, fn) => withTree({ 'package.json': P, ...files }, fn)
// States of a project in full scope: that of a run writing the lockfile alone, of a process it forked, of one writing the
// bundle alone, and of one served by it.
const locking = (dir, options) => new State(dir, { scope: 'full', lock: 'add', ...options })
const inChild = (dir, options) => locking(dir, { childProcess: true, ...options })
const bundling = (dir, options) => new State(dir, { scope: 'full', lock: 'none', bundle: 'add', ...options })
const loading = (dir, bundleFile) => new State(dir, { scope: 'full', lock: 'none', bundle: 'load', bundleFile })

// Writes the bundle at `bundleFile` of `dir`'s CommonJS `entry`, `files`, and `edges` of it, [specifier, target, lookup].
const writeBundleOf = (dir, bundleFile, { entry, files, edges }) => {
  const state = bundling(dir, { bundleFile })
  state.addFile(entry, { format: 'commonjs', isEntry: true })
  for (const file of files) state.addFile(file)
  for (const [specifier, target, lookup] of edges) state.addImport(entry, specifier, target, lookup)
  state.write()
}
const missing = { code: 'ERR_MODULE_NOT_FOUND' }

// Files the consumer `reason` loads or bundles; and ones the run reads through fs (--fs), as it does for a bundler.
const record = (state, dir, reason, ...files) => {
  for (const file of files) state.addFile(fileURL(dir, file), { format: 'module', reason })
}
const fsRead = (state, dir, ...files) => {
  for (const file of files) state.addFsFile(fileURL(dir, file), readFileSync(join(dir, file)))
}
const reasonOf = (state) => JSON.parse(state.sourceBundle.serialize()).reason

test('a State is rooted at the directory given, under its stasis.config.json', (t) => {
  const state = newState()
  t.assert.equal(state.root, root)
  const { scope, full, writeBundle, bundle } = state.config
  t.assert.deepStrictEqual({ scope, full, writeBundle, bundle }, { scope: 'full', full: true, writeBundle: true, bundle: true })
})

test('a new State holds nothing', (t) => {
  const { hashes, entries, sources, resources, formats, modules, imports } = newState()
  t.assert.deepStrictEqual({ hashes, entries, sources, resources, formats, modules, imports }, {
    hashes: new Map(), entries: new Set(), sources: new Map(), resources: new Map(), formats: new Map(), modules: new Map(), imports: new Map(),
  })
})

test('absolute() is a file URL\'s path, relative() that from the root, rejecting one outside it', (t) => {
  const state = newState()
  const path = join(root, 'src', 'foo.js')
  t.assert.equal(state.absolute(foo), path)
  t.assert.equal(state.relative(path), `src${sep}foo.js`)
  t.assert.throws(() => state.relative('/etc/passwd'))
})

test('addFile records the file, its hash, source and module, and getFile serves it', (t) => {
  const state = newState()
  state.addFile(foo, { format: 'module', isEntry: true })

  const hash = state.hashes.get('src/foo.js')
  t.assert.match(hash, /^sha512-/)
  t.assert.deepStrictEqual(state.entries, new Set(['src/foo.js']))
  t.assert.deepStrictEqual(state.formats, new Map([['src/foo.js', 'module']]))
  t.assert.deepStrictEqual(state.sources, new Map([['src/foo.js', FOO]]))
  // The project's own code is no dependency, and has no `ecosystem`.
  const { files, ...module } = state.modules.get('.')
  t.assert.deepStrictEqual(module, { name: 'stasis-test-root', version: '1.0.0' })
  t.assert.deepStrictEqual({ ...files }, { 'src/foo.js': hash })

  t.assert.deepStrictEqual(state.getFile(foo), { source: FOO, format: 'module' })
})

test('addFile is idempotent for identical content', (t) => {
  const state = newState()
  const add = () => state.addFile(foo, { format: 'module', isEntry: true })
  add()
  t.assert.doesNotThrow(add)
})

test('addFile verifies a source it is given against the disk, and reads the file where it is given none', withProject({ 'a.js': FOO }, (t, dir) => {
  const url = fileURL(dir, 'a.js')
  t.assert.throws(() => locking(dir).addFile(url, { source: Buffer.from('export const a = 999\n'), format: 'module' }))

  const state = locking(dir)
  state.addFile(url, { format: 'module' })
  t.assert.deepStrictEqual(Object.keys(JSON.parse(state.lockData).sources['.'].files), ['a.js'])
}))

test('the lockfile and the bundle are JSON of what was recorded', (t) => {
  const state = newState()
  state.addFile(foo, { format: 'module', isEntry: true })
  const recorded = { config: { scope: 'full' }, entries: ['src/foo.js'], modules: {}, formats: { 'src/foo.js': 'module' }, imports: {} }
  const sources = (contents) => ({ '.': { name: 'stasis-test-root', version: '1.0.0', files: { 'src/foo.js': contents } } })

  const lock = state.lockData
  t.assert.equal(lock.at(-1), '\n')
  t.assert.deepStrictEqual(JSON.parse(lock), { version: 0, ...recorded, sources: sources(state.hashes.get('src/foo.js')) })

  const text = state.sourceBundle.serialize()
  t.assert.equal(typeof text, 'string')
  const { repo: _ofThisCheckout, ...bundle } = JSON.parse(text)
  t.assert.deepStrictEqual(bundle, { version: 1, ...recorded, sources: sources(FOO) })
})

test('getImport serves the edge addImport recorded under the same conditions, and throws for one it did not', (t) => {
  const state = newState()
  state.addFile(bar, { format: 'module' })
  state.addImport(bar, './foo.js', foo, { format: 'module' })
  state.addImport(bar, 'foo-cond', foo, { conditions: ['node', 'import'] })

  t.assert.deepStrictEqual(state.getImport(bar, './foo.js'), { url: foo, format: 'module' })
  t.assert.ok(state.imports.has('node, import'))
  t.assert.equal(state.getImport(bar, 'foo-cond', { conditions: ['node', 'import'] }).url, foo)
  t.assert.throws(() => state.getImport(bar, './does-not-exist.js'), { code: 'ERR_MODULE_NOT_FOUND' })
})

test('addImport keeps apart the edges of one specifier by their import attributes, {} being none', (t) => {
  const state = newState()
  // The last two would be one key as `${name}=${value}`, joined.
  const edges = [[undefined, 'noattr.js'], [{ type: 'json' }, 'data.json'], [{ type: 'a,b' }, 'foo.js'], [{ type: 'a', b: '' }, 'bar.js']]
    .map(([importAttributes, file]) => [{ importAttributes }, fileURL(root, 'src', file)])
  const none = [{ importAttributes: {} }, edges[0][1]]
  for (const [options, url] of [...edges, none]) state.addImport(bar, './ambiguous', url, options)

  t.assert.deepStrictEqual([...state.imports.keys()], ['*', '* (with: {"type":"json"})', '* (with: {"type":"a,b"})', '* (with: {"b":"","type":"a"})'])
  for (const [options, url] of [...edges, none]) t.assert.equal(state.getImport(bar, './ambiguous', options).url, url)
})

test('addImport rejects condition strings containing "(" or ")"', (t) => {
  // As a key's import attributes follow its conditions in parentheses.
  t.assert.throws(() => newState().addImport(bar, './x', foo, { conditions: ['weird(cond)'] }), /conditions must not contain/)
})

// --- stat records, of a file's existence alone, and real formats ---
// addImport records a target's format with no bytes where the load hook never fires for it (a module the preload cached,
// as stasis-core's own), so either may be recorded first: the real format wins.

test('addFsStat yields to a real format addImport recorded for a byte-less target', (t) => {
  const state = newState()
  state.addImport(bar, './foo.js', foo, { format: 'module' })
  t.assert.ok(!state.hashes.has('src/foo.js') && !state.sources.has('src/foo.js'), 'precondition: no byte record')
  state.addFsStat(foo, 'file')
  t.assert.equal(state.formats.get('src/foo.js'), 'module')
})

test('addImport upgrades a stat record recorded before the target was ever resolved', (t) => {
  const state = newState()
  state.addFsStat(foo, 'file')
  t.assert.equal(state.formats.get('src/foo.js'), 'stat:file')
  state.addImport(bar, './foo.js', foo, { format: 'module' })
  t.assert.equal(state.formats.get('src/foo.js'), 'module')
})

test('getImport/getFormat mask a stat record out of the loader-format channel', (t) => {
  // Else the resolve hook would hand Node 'stat:file' as the format of a file only require.resolve()d and stat'd.
  const state = newState()
  state.addFsStat(foo, 'file')
  state.addImport(bar, './foo.js', foo, {})
  t.assert.equal(state.formats.get('src/foo.js'), 'stat:file', 'the record itself stays intact')
  t.assert.equal(state.getImport(bar, './foo.js').format, undefined, 'getImport masks stat:*')
  t.assert.equal(state.getFormat(foo), undefined, 'getFormat masks stat:*')
  t.assert.equal(state.getFsStat(foo), 'file', 'the stat shim channel still answers')
})

test('divergent stat kinds and divergent real formats still conflict', (t) => {
  const state = newState()
  state.addFsStat(foo, 'file')
  t.assert.throws(() => state.addFsStat(foo, 'directory'), /format conflict/)
  state.addImport(bar, './foo.js', foo, { format: 'module' })
  t.assert.throws(() => state.addImport(bar, './foo.js', foo, { format: 'commonjs' }), /format conflict/)
})

// --- absolute specifiers ---
// A CJS `require(require.resolve('./foo.js'))` (webpack's loader-runner does `require(loader.path)`) has the resolve hook
// given a path of this machine for a specifier. The edge is recorded, and looked up, by the path from the importing file.

const REQUIRE = { conditions: ['require', 'node'] }
const inRoot = (file) => join(root, ...file.split('/'))
for (const [what, edges, keys] of [
  ['is keyed by the path from the importing file, up from it too', [
    [inRoot('src/foo.js'), 'src/foo.js'],
    [inRoot('node_modules/a-loader/index.js'), 'node_modules/a-loader/index.js'],
    [inRoot('node_modules/b-loader/index.js'), 'node_modules/b-loader/index.js'],
  ], ['./foo.js', '../node_modules/a-loader/index.js', '../node_modules/b-loader/index.js']],
  ['outside the root is left as it is, as are bare and relative ones', [
    ['/etc/passwd', 'src/foo.js'], ['left-pad', 'src/foo.js'], ['./rel.js', 'src/foo.js'],
  ], ['/etc/passwd', 'left-pad', './rel.js']],
  // The former always starts with a `.`, and a bare specifier never does.
  ['does not collide with a bare one that is its path from the root', [
    ['lib/dep.js', 'node_modules/pkg/lib/dep.js'], [inRoot('lib/dep.js'), 'lib/dep.js'],
  ], ['lib/dep.js', '../lib/dep.js']],
  ['is one edge with a relative one of the same file', [
    ['./foo.js', 'src/foo.js'], [inRoot('src/foo.js'), 'src/foo.js'],
  ], ['./foo.js']],
]) {
  test(`an absolute specifier ${what}`, (t) => {
    const state = newState()
    for (const [specifier, file] of edges) t.assert.doesNotThrow(() => state.addImport(bar, specifier, fileURL(root, file), REQUIRE))

    t.assert.deepStrictEqual([...state.imports.get('require, node').get('src/bar.js').keys()], keys)
    for (const artifact of [state.lockfile, state.sourceBundle]) {
      t.assert.deepStrictEqual(Object.keys(JSON.parse(artifact.serialize()).imports['require, node']['src/bar.js']).toSorted(), keys.toSorted())
    }
    for (const [specifier, file] of edges) t.assert.equal(state.getImport(bar, specifier, REQUIRE).url, fileURL(root, file), specifier)
  })
}

test('getImport resolves an absolute specifier under conditions of its own by an edge recorded under `*`', (t) => {
  const state = newState()
  state.addImport(bar, inRoot('src/foo.js'), foo, { conditions: '*' }) // as a static bundle has its edges
  t.assert.equal(state.getImport(bar, inRoot('src/foo.js'), { conditions: ['node'] }).url, foo)
})

test('a frozen bundle attests an absolute-specifier edge: match passes, redirect fails closed', withTree({
  'package.json': { name: 'r', version: '1.0.0' },
  'node_modules/fakepkg/package.json': { name: 'fakepkg', version: '1.0.0' },
  'node_modules/fakepkg/index.js': 'module.exports = 1\n',
  'runner.cjs': 'module.exports = 1\n',
}, (t, dir) => {
  const runner = fileURL(dir, 'runner.cjs')
  const child = join(dir, 'node_modules', 'fakepkg', 'index.js')
  const childURL = fileURL(child)
  writeBundleOf(dir, undefined, { entry: runner, files: [childURL], edges: [[child, childURL, REQUIRE]] })

  const frozen = new State(dir, { scope: 'full', bundle: 'frozen' })
  t.assert.doesNotThrow(() => frozen.addImport(runner, child, childURL, REQUIRE))
  t.assert.equal(frozen.getImport(runner, child, REQUIRE).url, childURL)
  t.assert.throws(() => frozen.addImport(runner, child, runner, REQUIRE), /mismatches the frozen bundle/)
}))

// --- what a lookup is served of a bundle ---

test('getImport fails closed on a --metro per-platform edge, with no platform to pick one by', (t) => {
  const state = newState()
  state.imports.set('*', new Map([['src/bar.js', new Map([['./platformed', new Map([['android', 'src/foo.js'], ['ios', 'src/foo.js']])]])]]))
  t.assert.throws(() => state.getImport(bar, './platformed'), { code: 'ERR_STASIS_PLATFORM_SPECIFIC', message: /'\.\/platformed' from .* is platform-specific/ })
})

// An app of a dependency whose `exports` give a require() cjs.cjs, and an import esm.mjs.
const DUAL = fixturePath('bundle-context-diverge')
const app = fileURL(DUAL, 'src/entry.js')
const cjs = fileURL(DUAL, 'node_modules/dual/cjs.cjs')
const esm = fileURL(DUAL, 'node_modules/dual/esm.mjs')

// A lookup missing its exact conditions key falls back to the edge's targets under every key: a lone one serves any
// context, and divergent ones are settled by the keys of the lookup's context.
test('bundle=load settles a divergent edge by the lookup\'s context', withTmp((t, tmp) => {
  const bundleFile = join(tmp, 'stasis.code.br')
  writeBundleOf(DUAL, bundleFile, {
    entry: app,
    files: [cjs, esm],
    edges: [
      // As a --conditions=custom build keys them, under sets plain node never asks.
      ['dual', cjs, { conditions: ['require', 'node', 'custom'] }],
      ['dual', esm, { conditions: ['node', 'import', 'custom'] }],
      // As a capture records a require() that its replay can look up under import conditions.
      ['./captured', cjs, REQUIRE],
    ],
  })

  const load = loading(DUAL, bundleFile)
  t.assert.equal(load.getImport(app, 'dual', REQUIRE).url, cjs)
  t.assert.equal(load.getImport(app, 'dual', { conditions: ['node', 'import'] }).url, esm)
  t.assert.equal(load.resolveBundled(app, 'dual', { conditions: ['require'] }), fileURLToPath(cjs))
  // A lookup naming no context (the bundler plugins') can't pick one.
  t.assert.throws(() => load.getImport(app, 'dual'), missing)
  t.assert.equal(load.resolveBundled(app, 'dual'), undefined)
  t.assert.equal(load.getImport(app, './captured', { conditions: ['node', 'import'] }).url, cjs)
}))

// Where conditions decide a resolution (a bare or `#` specifier), bundle=load serves no lookup a key of the other context:
// that is another resolution, which Node may fail. Node asks an edge under its own context's conditions on every version
// and code path, the rest of the set varying by flag, so those differences are served.
test('bundle=load serves no lookup the other context\'s key where conditions decide the resolution', withTmp((t, tmp) => {
  const dir = fixturePath('bundle-context-miss')
  const parent = fileURL(dir, 'src/reqonly.js')
  const target = fileURL(dir, 'node_modules/reqonly/cjs.js')
  const requireSet = { conditions: ['require', 'node', 'node-addons', 'module-sync'] }
  const importSet = { conditions: ['node', 'import', 'module-sync', 'node-addons'] }
  const bundleFile = join(tmp, 'stasis.code.br')
  writeBundleOf(dir, bundleFile, { entry: parent, files: [target], edges: ['reqonly', '#internal', './relative'].map((specifier) => [specifier, target, requireSet]) })

  const load = loading(dir, bundleFile)
  t.assert.throws(() => load.getImport(parent, 'reqonly', importSet), missing)
  t.assert.throws(() => load.getImport(parent, '#internal', importSet), missing)
  t.assert.equal(load.resolveBundled(parent, 'reqonly', { conditions: ['import'] }), undefined)
  // The flags Node varies the rest of a set by: --no-addons, --conditions, require(esm) turned off.
  for (const conditions of [['require', 'node', 'module-sync'], ['require', 'node', 'node-addons', 'custom', 'module-sync'], ['require', 'node', 'node-addons']]) {
    t.assert.equal(load.getImport(parent, 'reqonly', { conditions }).url, target)
  }
  t.assert.equal(load.resolveBundled(parent, 'reqonly', { conditions: ['require'] }), fileURLToPath(target))
  // A relative edge reads no conditions, and a lookup naming none (the plugins', Metro's) takes any key.
  t.assert.equal(load.getImport(parent, './relative', importSet).url, target)
  t.assert.equal(load.getImport(parent, 'reqonly').url, target)
}))

// Where builds resolve an edge apart, a bundler's resolution is keyed `bundler`, none `*`: a lookup naming no conditions
// (a bundler's) takes it, Node's never does, nor is held to it, and a bundler's capture of it stays under it.
test('a bundler\'s key serves its lookups, and one naming no conditions where bundlers agree, never Node\'s', withTmp((t, tmp) => {
  const [node, bundler] = [cjs, esm]
  const browser = { conditions: ['module', 'browser'], mainFields: ['browser', 'main'] }
  const worker = { conditions: ['module', 'worker'], mainFields: ['main'] }
  const nodeImport = { conditions: ['node', 'import', 'module-sync', 'node-addons'] }
  // Under conditions no key records.
  const development = { conditions: ['node', 'import', 'development'] }
  const written = (name, edges) => {
    const bundleFile = join(tmp, name)
    writeBundleOf(DUAL, bundleFile, { entry: app, files: [node, bundler], edges: edges.map(([target, lookup]) => ['dual', target, lookup]) })
    return bundleFile
  }
  const bundleFile = written('one.br', [[bundler, browser], [node, nodeImport]])
  t.assert.deepStrictEqual([...readBundle(bundleFile).imports.keys()].toSorted(), ['module, browser (mainFields: browser, main)', 'node, import, module-sync, node-addons'])

  const load = loading(DUAL, bundleFile)
  t.assert.equal(load.getImport(app, 'dual').url, bundler)
  t.assert.equal(load.getImport(app, 'dual', browser).url, bundler)
  t.assert.throws(() => load.getImport(app, 'dual', worker), missing)
  t.assert.equal(load.getImport(app, 'dual', nodeImport).url, node)
  // By its context: the bundler's alone would be none.
  t.assert.equal(load.getImport(app, 'dual', development).url, node)
  t.assert.throws(() => load.getImport(app, 'dual', { conditions: ['require', 'node', 'development'] }), missing)
  // As Metro's resolution is checked against the bundle.
  t.assert.doesNotThrow(() => load.assertImport(app, 'dual', bundler, browser))
  t.assert.throws(() => load.assertImport(app, 'dual', node, browser), /mismatches the bundle/)
  t.assert.throws(() => load.assertImport(app, 'dual', bundler, worker), /is not attested by the bundle/)

  // A capture naming no conditions goes under the bundler key resolving it so, and is refused where none does.
  const frozen = new State(DUAL, { scope: 'full', lock: 'none', bundle: 'frozen', bundleFile })
  t.assert.doesNotThrow(() => frozen.addImport(app, 'dual', bundler))
  t.assert.equal(frozen.imports.get('*')?.get('src/entry.js')?.has('dual') ?? false, false, 'a bundler\'s capture stays under its key')
  t.assert.throws(() => frozen.addImport(app, 'dual', node), /the builds that keep it apart resolve it to node_modules\/dual\/esm\.mjs \(module, browser \(mainFields: browser, main\)\)/)
  t.assert.doesNotThrow(() => frozen.addImport(app, 'dual', node, development))
  t.assert.throws(() => frozen.addImport(app, 'dual', bundler, development), /mismatches the frozen bundle/)

  // Bundlers apart: each lookup by its own, and one naming none told to name one.
  const apart = loading(DUAL, written('apart.br', [[bundler, browser], [node, worker]]))
  t.assert.equal(apart.getImport(app, 'dual', browser).url, bundler)
  t.assert.equal(apart.getImport(app, 'dual', worker).url, node)
  t.assert.throws(() => apart.getImport(app, 'dual'), { code: 'ERR_STASIS_AMBIGUOUS_RESOLUTION' })
  t.assert.throws(() => apart.getImport(app, 'dual', nodeImport), missing)
}))

// --- which package a file is of: a directory's name, and links ---

test('a `foo_node_modules` directory is bucketed as a source, not an npm dependency', withTree({
  'package.json': { name: 'root', version: '1.0.0' },
  'node_modules/dep/package.json': { name: 'dep', version: '1.0.0' },
  'node_modules/dep/index.js': 'module.exports = 1\n',
  'foo_node_modules/dep/package.json': { name: 'foo-dep', version: '2.0.0' },
  'foo_node_modules/dep/index.js': 'module.exports = 2\n',
}, (t, dir) => {
  const state = new State(dir, { scope: 'full', bundle: 'add' })
  for (const parent of ['node_modules', 'foo_node_modules']) state.addFile(fileURL(dir, parent, 'dep/index.js'), { format: 'commonjs' })
  t.assert.deepStrictEqual([...state.modules].map(([at, { name, ecosystem }]) => [at, name, ecosystem]), [
    ['node_modules/dep', 'dep', 'npm'],
    ['foo_node_modules/dep', 'foo-dep', undefined],
  ])
}))

// A workspace package that pnpm links into node_modules is a source, recorded under its real path, beside a dependency.
const withWorkspaceLink = (scope, fn) => withTree({
  'package.json': { name: 'root', version: '1.0.0' },
  'stasis.config.json': { scope },
  'node_modules/dep/package.json': { name: 'dep', version: '1.0.0' },
  'node_modules/dep/index.js': 'export const d = 1\n',
  'packages/lib/package.json': { name: 'lib', version: '2.0.0' },
  'packages/lib/index.js': 'export const x = 1\n',
  'packages/lib/util.js': 'export const u = 1\n',
  'node_modules/lib': { symlink: '../packages/lib' },
}, fn)

test('a node_modules symlink to a workspace source is classified as a source, not a dependency', withWorkspaceLink('full', (t, dir) => {
  const state = new State(dir)
  state.addFile(fileURL(dir, 'node_modules/lib/index.js'), { format: 'module' })
  t.assert.deepStrictEqual([...state.modules].map(([at, { name, files }]) => [at, name, Object.keys(files)]), [['packages/lib', 'lib', ['index.js']]])
}))

test('in node_modules scope a dependency is bundled, and a workspace source symlinked into node_modules is not', withWorkspaceLink('node_modules', (t, dir) => {
  const state = new State(dir, { bundle: 'add' })
  const dep = fileURL(dir, 'node_modules/dep/index.js')
  const lib = fileURL(dir, 'node_modules/lib/index.js')
  // By which the loader hooks serve the one from the bundle, and leave the other to Node.
  t.assert.equal(state.inNodeModules(dep), true)
  t.assert.equal(state.inNodeModules(lib), false)

  for (const url of [dep, lib]) state.addFile(url, { format: 'module' })
  const { modules, sources } = JSON.parse(state.sourceBundle.serialize())
  t.assert.deepStrictEqual(Object.keys(modules), ['node_modules/dep'])
  t.assert.equal(sources, undefined)
}))

test('getImport reads an edge recorded under a symlinked workspace parent (canonical round-trip)', withWorkspaceLink('full', (t, dir) => {
  const state = new State(dir, { bundle: 'add' })
  const parent = fileURL(dir, 'node_modules/lib/index.js')
  const child = fileURL(dir, 'node_modules/lib/util.js')
  for (const url of [parent, child]) state.addFile(url, { format: 'module' })
  state.addImport(parent, './util.js', child, { format: 'module' })
  t.assert.equal(state.getImport(parent, './util.js').url, fileURL(dir, 'packages/lib/util.js'))
}))

const replacing = (dir) => new State(dir, { lock: 'replace', bundle: 'replace', env: {}, claim: false })

test("a file at a link's path is the package's holding that path, where its target's doesn't, in the format Node loads its target in", withTree({
  'package.json': { name: 'root', version: '1.0.0' },
  'node_modules/nice/package.json': { name: 'nice', version: '2.0.0' },
  'node_modules/nice/index.js': 'module.exports = 2\n',
  'app/package.json': { name: 'app', version: '1.0.0', type: 'module' },
  'app/index.js': 'export default 1\n',
  'lib/package.json': { name: 'lib', version: '1.0.0' },
  'shared.js': 'module.exports = 3\n',
  // Into an installed package, and into a sibling package of the project's: neither holds the link.
  'src/nice.js': { symlink: '../node_modules/nice/index.js' },
  'entry.js': { symlink: 'app/index.js' },
  // Out of a package, to a file of the root's, which holds the link: its package still.
  'lib/shared.js': { symlink: '../shared.js' },
}, (t, dir) => {
  const state = replacing(dir)
  for (const file of ['src/nice.js', 'entry.js', 'lib/shared.js']) state.addFile(fileURL(dir, file))
  t.assert.deepStrictEqual([...state.modules.keys()], ['.'])
  t.assert.deepStrictEqual(Object.keys(state.modules.get('.').files).toSorted(), ['entry.js', 'lib/shared.js', 'src/nice.js'])
  t.assert.deepStrictEqual(['src/nice.js', 'entry.js'].map((file) => state.formats.get(file)), ['commonjs', 'module'])
}))

test("an entry given as a link is in the format its target's name gives it, as node loads its main", withTree({
  'package.json': { name: 'root', version: '1.0.0' },
  'a.js': 'module.exports = 1\n',
  'b.mjs': 'export default 2\n',
  'entry.mjs': { symlink: 'a.js' },
  'entry.cjs': { symlink: 'b.mjs' },
}, (t, dir) => {
  const state = replacing(dir)
  for (const file of ['entry.mjs', 'entry.cjs']) state.addFile(fileURL(dir, file), { isEntry: true })
  t.assert.deepStrictEqual(['entry.mjs', 'entry.cjs'].map((file) => state.formats.get(file)), ['commonjs', 'module'])
}))

// --- lock=add ---

test('addFile throws on a format flip in lock=add (attested format changed, bytes unchanged)', withProject({ 'mod.js': 'const x = 1\n' }, (t, dir) => {
  const observing = (format) => {
    const state = locking(dir)
    state.addFile(fileURL(dir, 'mod.js'), { format })
    return state
  }
  observing('commonjs').write()

  // As a package.json's `type` changed would have it: a half-update recorded here, a frozen run would refuse.
  t.assert.throws(() => observing('module'), /format flip for mod\.js/)
  t.assert.equal(JSON.parse(observing('commonjs').lockData).formats['mod.js'], 'commonjs', 'matching format re-attested without error')
}))

test('a lockfile missing imports and/or formats is refused at parse, in every lock mode', withTree({ 'package.json': { name: 'fx', version: '0.0.0' } }, (t, dir) => {
  // Else lock=add would silently write what is stripped anew, of what one run observes.
  const { imports, formats, ...stripped } = {
    version: 0,
    config: { scope: 'full' },
    entries: ['entry.js'],
    sources: { '.': { name: 'fx', version: '0.0.0', files: { 'entry.js': 'sha512-AAAA' } } },
    modules: {},
    formats: { 'entry.js': 'module' },
    imports: {},
  }
  const writeLock = (facets) => writeJson(join(dir, 'stasis.lock.json'), { ...stripped, ...facets })
  const starting = (lock) => () => new State(dir, { scope: 'full', lock, bundle: 'none' })

  for (const facets of [{ formats }, { imports }, {}]) {
    writeLock(facets)
    for (const lock of ['frozen', 'add']) t.assert.throws(starting(lock), /must attest imports and formats/, `${lock}, of ${Object.keys(facets)}`)
  }
  writeLock({ imports, formats })
  t.assert.doesNotThrow(starting('frozen'))
}))

// --- shards: what a forked child (--child-process) observed, for the root's lockfile ---

test('mergeShard carries child-only resource + directory captures, not just code', withProject({
  'asset.bin': Buffer.from([0, 1, 2, 3, 255]), // not UTF-8
  'sub/a.txt': 'hi',
}, (t, dir) => {
  const child = inChild(dir, { resources: ['bin'] })
  child.addFile(fileURL(dir, 'asset.bin'), { resource: true })
  child.addFsDir(fileURL(dir, 'sub'), ['a.txt'])

  const main = locking(dir, { resources: ['bin'] })
  main.mergeShard(child.shardSnapshot())
  t.assert.deepStrictEqual(JSON.parse(main.lockData).formats, { 'asset.bin': 'resource:base64', sub: 'directory' })
}))

test('mergeShard records the project root listing without stasis artifacts, as the child captured it', withProject({
  'app.stasis.lock.json': '{}',
  'resources.stasis.br': '',
  'sub/a.txt': 'hi',
}, (t, dir) => {
  const child = inChild(dir)
  child.addFsDir(fileURL(dir), ['package.json', 'sub'])
  const main = locking(dir)
  main.mergeShard(child.shardSnapshot())
  t.assert.ok(child.hashes.has('.'))
  t.assert.equal(main.hashes.get('.'), child.hashes.get('.'))
}))

// The package.json has no `type`, so a `.js` is of the format the loader finds it in: a read of one (Babel's, of a
// worker's source) records none. The merge imposes no commonjs on it, which would conflict with the `module` of an import
// to come, nor drops the `module` of an import that was, which a frozen run would then refuse.
const read = (state, url) => state.addFsFile(url, Buffer.from(FOO))
const imported = (state, url) => state.addFile(url, { source: Buffer.from(FOO), format: 'module' })
for (const [what, { byChild, byRoot }, format] of [
  ['no format for a .js the child only read', { byChild: read }, undefined],
  ['the module format of a .js the child imported', { byChild: imported }, 'module'],
  ['the module format of a .js the child imported and the root only read', { byChild: imported, byRoot: read }, 'module'],
]) {
  test(`mergeShard carries ${what}`, withProject({ 'a.js': FOO }, (t, dir) => {
    const url = fileURL(dir, 'a.js')
    const main = locking(dir)
    byRoot?.(main, url)
    t.assert.equal(JSON.parse(main.lockData).formats['a.js'], undefined, 'precondition: the root has no format for it')
    const child = inChild(dir)
    byChild(child, url)
    const shard = child.shardSnapshot()
    t.assert.equal(JSON.parse(shard).formats['a.js'], format, 'precondition: what the child recorded')

    main.mergeShard(shard)
    t.assert.equal(JSON.parse(main.lockData).formats['a.js'], format)
    t.assert.ok(main.hashes.has('a.js'), 'the bytes are attested either way')
  }))
}

// A worker's shard with the whole baseline in it could outgrow MAX_SHARD_BYTES, to be dropped, and would have the root
// re-read every file of it.
test('shardSnapshot forwards only this-session observations, not the seeded lockfile baseline', withProject({ 'baseline.js': FOO, 'childonly.js': FOO }, (t, dir) => {
  const seed = locking(dir)
  seed.addFile(fileURL(dir, 'baseline.js'), { format: 'module' })
  seed.write()

  const child = inChild(dir)
  t.assert.ok(child.hashes.has('baseline.js'))
  child.addFile(fileURL(dir, 'childonly.js'), { format: 'module' })
  t.assert.deepStrictEqual(JSON.parse(child.shardSnapshot()).files, ['childonly.js'])
}))

test('shardSnapshot forwards imports/formats for observed files only, not a bundle-seeded baseline', withProject({ 'observed.js': FOO }, (t, dir) => {
  const child = inChild(dir)
  // As a bundle's load seeds them.
  child.formats.set('baseline.js', 'module')
  child.imports.set('*', new Map([['baseline.js', new Map([['./dep.js', 'dep.js']])]]))
  const url = fileURL(dir, 'observed.js')
  child.addFile(url, { format: 'module' })
  child.addImport(url, './self.js', url)

  const { formats, imports } = JSON.parse(child.shardSnapshot())
  t.assert.deepStrictEqual(formats, { 'observed.js': 'module' })
  t.assert.deepStrictEqual(imports, { '*': { 'observed.js': { './self.js': 'observed.js' } } })
}))

test('mergeShard refuses a shard it cannot trust to mean what it says', withProject({ 'a.js': FOO }, (t, dir) => {
  // The channel is signed, so what is wrong is a version skew (two stasis-core copies in one build) or corruption, which
  // taken loosely would reach the root's lockfile, for the next run to refuse once the good copy is gone.
  const main = locking(dir)
  const merging = (fields) => () => main.mergeShard(JSON.stringify({ version: SHARD_VERSION, scope: 'full', files: ['a.js'], formats: { 'a.js': 'module' }, imports: {}, ...fields }))
  t.assert.doesNotThrow(merging({}), 'the well-formed shard is the control')
  t.assert.throws(merging({ version: SHARD_VERSION + 1 }), /shard version/)
  t.assert.throws(merging({ formats: { 'a.js': 'not-a-format' } }), /shard format/)
  t.assert.throws(merging({ files: ['../outside.js'] }), /shard file/)
  t.assert.throws(merging({ scope: 'nonsense' }), /shard scope/)
}))

test('mergeShard skips a shard key whose on-disk path escapes the root via a symlink', withTree({
  'project/package.json': P,
  'project/ok/a.txt': 'hi',
  'external/SECRET.txt': 'secret',
  'project/leak': { symlink: '../external' },
}, (t, tmp) => {
  // The root lists each directory of a shard anew, from its own disk: through this link, one outside it.
  const main = locking(join(tmp, 'project'))
  main.mergeShard(serializeShard({
    scope: 'full',
    files: ['ok', 'leak'],
    formats: new Map([['ok', 'directory'], ['leak', 'directory']]),
    imports: new Map(),
  }))
  t.assert.equal(main.formats.get('ok'), 'directory')
  t.assert.ok(!main.hashes.has('leak'))
  t.assert.equal(main.formats.get('leak'), undefined)
}))

// --- a bundle's `reason`: the files of each consumer (the run, a plugin) that recorded any, where there are several ---

test('bundle records a `reason` map only when more than one consumer contributes', withProject({ 'a.js': '', 'b.js': '', 'c.js': '' }, (t, dir) => {
  const state = bundling(dir)
  record(state, dir, 'run', 'a.js')
  t.assert.equal(reasonOf(state), undefined, 'a single-consumer bundle omits reason')

  record(state, dir, 'metro', 'b.js', 'c.js')
  const expected = { run: ['a.js'], metro: ['b.js', 'c.js'] }
  t.assert.deepStrictEqual(reasonOf(state), expected)
  t.assert.deepStrictEqual(Object.keys(reasonOf(state)), ['metro', 'run'], 'sorted, not in the order recorded')
  t.assert.deepStrictEqual(Bundle.parse(state.sourceBundle.serialize()).reason, expected)
}))

test('bundle=add carries a loaded multi-consumer `reason` forward instead of dropping it', withProject({ 'a.js': '', 'b.js': '', 'c.js': '' }, (t, dir) => {
  const seed = bundling(dir)
  seed.addFile(fileURL(dir, 'a.js'), { format: 'module', isEntry: true })
  record(seed, dir, 'webpack', 'b.js')
  t.assert.deepStrictEqual(reasonOf(seed), { webpack: ['b.js'], run: ['a.js'] })
  seed.write()

  // A run with no plugin, which so records `run` alone.
  const rerun = bundling(dir)
  record(rerun, dir, 'run', 'a.js', 'c.js')
  t.assert.deepStrictEqual(reasonOf(rerun), { webpack: ['b.js'], run: ['a.js', 'c.js'] })
}))

const RN_CLI = 'node_modules/react-native/cli.js'
const RUN_ENTRIES = { 'tools/gen.js': { reason: 'build' }, 'tools/*.js': { reason: 'tool' }, 'app.js': {}, 'node_modules/x/cli.js': { reason: 'build' } }
const withRunEntries = (entries, fn) => withProject({
  'stasis.config.json': { entries },
  'app.js': '',
  'lib.js': '',
  'tools/gen.js': '',
  'tools/lint.js': '',
  'node_modules/x/package.json': { name: 'x', version: '1.0.0' },
  'node_modules/x/cli.js': '',
  'node_modules/.bin/x': { symlink: '../x/cli.js' },
  'node_modules/react-native/package.json': { name: 'react-native', version: '1.0.0' },
  [RN_CLI]: '',
}, fn)

for (const [what, { entries = RUN_ENTRIES, main, entry = main, bundled }, reason] of [
  ['a path is taken before a pattern', { main: 'tools/gen.js' }, { 'run:build': ['lib.js', 'tools/gen.js'] }],
  ['a pattern', { main: 'tools/lint.js' }, { 'run:tool': ['lib.js', 'tools/lint.js'] }],
  ['no reason, so a lone `run`, which is left out', { main: 'app.js' }, undefined],
  ['a link is named by where it leads', { main: 'node_modules/.bin/x', entry: 'node_modules/x/cli.js' }, { 'run:build': ['lib.js', 'node_modules/x/cli.js'] }],
  ["React Native's CLI is the build's beside a `metro: true` entry", { entries: { 'app.js': { metro: true }, [RN_CLI]: {} }, main: RN_CLI }, { 'run:build': ['lib.js', RN_CLI] }],
  ["React Native's CLI has no reason beside no such entry", { entries: { 'app.js': {}, [RN_CLI]: {} }, main: RN_CLI }, undefined],
  ["a plugin's consumer keeps its name", { main: 'tools/gen.js', bundled: 'app.js' }, { metro: ['app.js'], 'run:build': ['lib.js', 'tools/gen.js'] }],
  ["a State given no main (a build's) records `run`", { entry: 'tools/gen.js', bundled: 'app.js' }, { metro: ['app.js'], run: ['lib.js', 'tools/gen.js'] }],
]) {
  test(`a run is named by its main script's entry reason in stasis.config.json: ${what}`, withRunEntries(entries, (t, dir) => {
    const state = bundling(dir, { main: main && join(dir, main) })
    state.addFile(fileURL(dir, entry), { format: 'commonjs', isEntry: true })
    state.addFile(fileURL(dir, 'lib.js'), { format: 'commonjs' })
    if (bundled) state.addFile(fileURL(dir, bundled), { format: 'commonjs', reason: 'metro' })
    t.assert.deepStrictEqual(reasonOf(state), reason)
  }))
}

test('the reason a bundle holds is kept by a run of another one adding to it', withRunEntries(RUN_ENTRIES, (t, dir) => {
  const running = (main, bundleFile) => bundling(dir, { main: join(dir, main), bundleFile: join(dir, bundleFile), claim: false })
  const write = (main, bundleFile) => {
    const state = running(main, bundleFile)
    state.addFile(fileURL(dir, main), { format: 'commonjs', isEntry: true })
    state.write()
    return state
  }
  write('tools/gen.js', 'reasoned.br')
  t.assert.deepStrictEqual(reasonOf(running('app.js', 'reasoned.br')), { 'run:build': ['tools/gen.js'] })
  // A bundle of no map is a lone `run`'s.
  write('app.js', 'plain.br')
  t.assert.deepStrictEqual(reasonOf(write('tools/lint.js', 'plain.br')), { run: ['app.js'], 'run:tool': ['tools/lint.js'] })
}))

test('an entry\'s reason is one of build, tool and test', withRunEntries({ 'app.js': { reason: 'runtime' } }, (t, dir) => {
  t.assert.throws(() => bundling(dir, { main: join(dir, 'app.js') }), {
    message: 'stasis.config.json: entries "app.js": reason must be "build", "tool" or "test", got "runtime"',
  })
}))

// Packages, each of an index.js.
const depsOf = (...names) => Object.fromEntries(names.flatMap((name) => [
  [`node_modules/${name}/package.json`, { name, version: '1.0.0' }],
  [`node_modules/${name}/index.js`, ''],
]))

// webpack+babel under `stasis run --fs`: babel reads the app's source to transform it, which makes it no dependency of the
// run's. A file is no claim of the run's where it only read it, after a plugin attached, and a plugin bundles it.
test('bundle `reason`: run does not claim a file it only fs-reads AFTER a plugin attaches that the plugin bundles', withProject({ 'entry.js': '', 'early.js': '', 'app.js': '' }, (t, dir) => {
  const state = bundling(dir)
  record(state, dir, 'run', 'entry.js')
  fsRead(state, dir, 'early.js')
  state.markPluginAttached()
  fsRead(state, dir, 'app.js')
  record(state, dir, 'webpack', 'early.js', 'app.js')
  t.assert.deepStrictEqual(reasonOf(state), { run: ['early.js', 'entry.js'], webpack: ['app.js', 'early.js'] })
}))

test('bundle `reason`: `extra` naming a file run fs-read after a plugin attached is no plugin claim', withProject({
  'stasis.config.json': { extra: ['app.js'] },
  'entry.js': '',
  'app.js': '',
}, (t, dir) => {
  const state = bundling(dir)
  record(state, dir, 'run', 'entry.js')
  state.markPluginAttached()
  fsRead(state, dir, 'app.js')
  state.includeExtra()
  t.assert.deepStrictEqual(reasonOf(state), { run: ['app.js', 'entry.js'], extra: ['app.js', 'stasis.config.json'] })
}))

// Metro's resolver reads each dependency's package.json, and Metro bundles the package's code alone.
test('bundle `reason`: a package.json run only fs-reads AFTER a plugin attaches follows its package', withProject({
  'stasis.config.json': { extra: ['node_modules/tool/index.js'] },
  'entry.js': '',
  'again.js': '',
  ...depsOf('mdep', 'shared', 'early', 'again', 'tool'),
}, (t, dir) => {
  const state = bundling(dir)
  record(state, dir, 'run', 'entry.js', 'node_modules/shared/index.js')
  fsRead(state, dir, 'node_modules/early/package.json', 'node_modules/again/package.json', 'again.js')
  state.markPluginAttached()
  fsRead(state, dir, ...['mdep', 'shared', 'again', 'tool'].map((name) => `node_modules/${name}/package.json`), 'again.js', 'node_modules/tool/index.js')
  record(state, dir, 'metro', ...['mdep', 'shared', 'early', 'again'].map((name) => `node_modules/${name}/index.js`), 'again.js')
  state.includeExtra()

  t.assert.deepStrictEqual(reasonOf(state), {
    metro: [
      'again.js',
      'node_modules/again/index.js',
      'node_modules/again/package.json',
      'node_modules/early/index.js',
      'node_modules/mdep/index.js',
      'node_modules/mdep/package.json',
      'node_modules/shared/index.js',
      'node_modules/shared/package.json',
    ],
    // Not mdep's, of which the run has no other file. It read early's and again's before the plugin too, and tool is no
    // plugin's, as `extra` is none.
    run: [
      'again.js',
      'entry.js',
      'node_modules/again/package.json',
      'node_modules/early/package.json',
      'node_modules/shared/index.js',
      'node_modules/shared/package.json',
      'node_modules/tool/index.js',
      'node_modules/tool/package.json',
    ],
    extra: ['stasis.config.json', 'node_modules/tool/index.js'],
  })
}))

// --package-json adds manifests that nothing read, each for the consumers of the files it serves: downstream, files are
// sorted by consumer (the app's bundle, the toolchain).
const packageJSONBundle = (dir, capture) => {
  const bundleFile = join(dir, 'snapshot.br')
  const state = bundling(dir, { bundleFile, packageJSON: true })
  capture(state)
  state.write()
  return readBundleJson(bundleFile)
}

test('--package-json manifests inherit the consumers of their bucket', withProject({ 'entry.js': '', ...depsOf('mdep', 'shared') }, (t, dir) => {
  const { modules, reason } = packageJSONBundle(dir, (state) => {
    record(state, dir, 'run', 'entry.js', 'node_modules/shared/index.js')
    record(state, dir, 'metro', 'node_modules/mdep/index.js', 'node_modules/shared/index.js')
  })
  t.assert.deepStrictEqual(Object.keys(modules['node_modules/mdep'].files), ['index.js', 'package.json'])
  t.assert.deepStrictEqual(reason, {
    metro: ['node_modules/mdep/index.js', 'node_modules/mdep/package.json', 'node_modules/shared/index.js', 'node_modules/shared/package.json'],
    run: ['entry.js', 'package.json', 'node_modules/shared/index.js', 'node_modules/shared/package.json'],
  })
}))

test('--package-json carries the nearest package.json of a bundled file, for the consumers below it', withProject({
  'entry.js': '',
  ...depsOf('mdep'),
  // The package.json by which Node, and Metro's resolver, take the files below it.
  'node_modules/mdep/esm/package.json': { type: 'module' },
  'node_modules/mdep/esm/index.js': '',
  'node_modules/mdep/cjs/package.json': { type: 'commonjs' },
  'node_modules/mdep/cjs/index.js': '',
}, (t, dir) => {
  const { modules, reason } = packageJSONBundle(dir, (state) => {
    record(state, dir, 'run', 'entry.js', 'node_modules/mdep/index.js')
    record(state, dir, 'metro', 'node_modules/mdep/esm/index.js')
  })
  t.assert.deepStrictEqual(Object.keys(modules['node_modules/mdep'].files), ['index.js', 'package.json', 'esm/index.js', 'esm/package.json'])
  t.assert.deepStrictEqual(reason, {
    metro: ['node_modules/mdep/package.json', 'node_modules/mdep/esm/index.js', 'node_modules/mdep/esm/package.json'],
    run: ['entry.js', 'package.json', 'node_modules/mdep/index.js', 'node_modules/mdep/package.json'],
  })
}))

test('--package-json manifests do not inherit run from files it only fs-read for a plugin', withProject({ 'entry.js': '', ...depsOf('mdep') }, (t, dir) => {
  const { reason } = packageJSONBundle(dir, (state) => {
    record(state, dir, 'run', 'entry.js')
    state.markPluginAttached()
    fsRead(state, dir, 'node_modules/mdep/index.js')
    record(state, dir, 'metro', 'node_modules/mdep/index.js')
  })
  t.assert.deepStrictEqual(reason, {
    metro: ['node_modules/mdep/index.js', 'node_modules/mdep/package.json'],
    run: ['entry.js', 'package.json'],
  })
}))
