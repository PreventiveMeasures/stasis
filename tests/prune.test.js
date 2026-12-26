import { test } from 'node:test'
import { existsSync, linkSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { prune } from '@exodus/stasis-core/prune'
import { State } from '@exodus/stasis-core/state'
import { sha512integrity } from '@exodus/stasis-core/state-util'
import { snapshot } from './extract.helper.js'
import { fixturePath, readJson, writeTree } from './files.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

const read = (...path) => readFileSync(join(...path), 'utf8')
const isLink = (...path) => lstatSync(join(...path)).isSymbolicLink()

// A project in `root` of `modules`, by directory: their `tracked` files, which the lockfile attests, and `untracked`
// ones; and of `files` of no module.
const writeProject = (root, modules, files = {}) => {
  const locked = {}
  for (const [dir, { name, version = '1.0.0', tracked, untracked = {} }] of Object.entries(modules)) {
    writeTree(join(root, dir), { ...tracked, ...untracked })
    locked[dir] = { name, version, files: Object.fromEntries(Object.entries(tracked).map(([rel, content]) => [rel, sha512integrity(content)])) }
  }
  writeTree(root, { ...files, 'stasis.lock.json': { version: 0, config: { scope: 'node_modules' }, modules: locked, imports: {}, formats: {} } })
}
const WORKSPACE = { 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' }
// A module of an index.js alone, and a project of one.
const moduleOf = (name, untracked) => ({ name, tracked: { 'index.js': '1\n' }, untracked })
const PKG = { 'node_modules/pkg': moduleOf('pkg') }

const GLOBAL_STORE = 'npm_config_enable_global_virtual_store'
const setGlobalStore = (t, value) => {
  const saved = process.env[GLOBAL_STORE]
  process.env[GLOBAL_STORE] = value
  t.after(() => {
    if (saved === undefined) delete process.env[GLOBAL_STORE]
    else process.env[GLOBAL_STORE] = saved
  })
}

// prune must refuse `root` by `message`, leaving all there is under `dir` as it was.
const assertRefused = (t, root, message, dir = root) => {
  const before = snapshot(dir)
  t.assert.throws(() => prune({ root }), message)
  t.assert.deepStrictEqual(snapshot(dir), before)
}

const FIXTURE = fixturePath('prune')

test('keeps lockfile files, validates hashes, removes others, cleans empty dirs', withCopy(FIXTURE, (t, root) => {
  // As a prune that crashed leaves behind.
  const stale = 'node_modules/widget/package.json.stasis-99999-0.tmp'
  writeTree(root, { [stale]: '{}\n' })
  const result = prune({ root })
  t.assert.deepStrictEqual(Object.fromEntries(Object.entries(result).map(([what, files]) => [what, files.toSorted()])), {
    validated: ['node_modules/loose/index.js', 'node_modules/widget/index.js', 'node_modules/widget/package.json'],
    // A package.json the lockfile records no hash of is kept where it lists the module, and removed where it doesn't.
    kept: ['node_modules/loose/index.js', 'node_modules/loose/package.json', 'node_modules/widget/index.js', 'node_modules/widget/package.json'],
    minimized: ['node_modules/loose/package.json'],
    removed: ['node_modules/extra/index.js', 'node_modules/extra/package.json', 'node_modules/orphan/nested/file.txt', 'node_modules/widget/extra.js', stale],
  })
  t.assert.deepStrictEqual(Object.keys(snapshot(join(root, 'node_modules'))), ['loose', 'loose/index.js', 'loose/package.json', 'widget', 'widget/index.js', 'widget/package.json'])
  t.assert.deepStrictEqual(readJson(join(root, 'node_modules/loose/package.json')), { name: 'loose', version: '0.1.0' })
  // One it does record is content it attests: never minimised, or even formatted.
  t.assert.equal(read(root, 'node_modules/widget/package.json'), read(FIXTURE, 'node_modules/widget/package.json'))
}))

test('is idempotent: a second prune removes and rewrites nothing', withCopy(FIXTURE, (t, root) => {
  prune({ root })
  const before = snapshot(root)
  const { removed, minimized } = prune({ root })
  t.assert.deepStrictEqual([removed, minimized], [[], []])
  t.assert.deepStrictEqual(snapshot(root), before)
}))

test('throws when a tracked file has a wrong hash, not touching the tree', withCopy(FIXTURE, (t, root) => {
  writeTree(root, { 'node_modules/widget/index.js': 'export const x = 2\n' })
  assertRefused(t, root, /hash mismatch for 1 file\(s\):\n {2}node_modules\/widget\/index\.js: expected sha512-/u)
}))

test('throws when a lockfile file is missing on disk, not touching the tree', withCopy(FIXTURE, (t, root) => {
  rmSync(join(root, 'node_modules/widget/index.js'))
  assertRefused(t, root, /missing on disk/u)
}))

test('throws when stasis.lock.json is missing', withCopy(FIXTURE, (t, root) => {
  rmSync(join(root, 'stasis.lock.json'))
  assertRefused(t, root, /stasis\.lock\.json not found/u)
}))

test('throws when pnpm enableGlobalVirtualStore is enabled', withCopy(FIXTURE, (t, root) => {
  setGlobalStore(t, 'true')
  assertRefused(t, root, /enableGlobalVirtualStore must be false/u)
}))

for (const value of ['false', '']) {
  test(`accepts pnpm enableGlobalVirtualStore explicitly set to '${value}'`, withCopy(FIXTURE, (t, root) => {
    setGlobalStore(t, value)
    t.assert.doesNotThrow(() => prune({ root }))
  }))
}

// --- what is kept of a package.json the lockfile records no hash of ---

// In a package of `files`, prune must rewrite each of `manifests` (a path -> what is there, and what is kept of it).
const assertMinimized = (t, root, files, manifests) => {
  const paths = Object.keys(manifests)
  const untracked = Object.fromEntries(paths.map((path) => [path, manifests[path][0]]))
  writeProject(root, { 'node_modules/pkg': { name: 'pkg', tracked: Object.fromEntries(files.map((file) => [file, `${file}\n`])), untracked: { ...untracked, 'secret.js': 's\n' } } })
  const { minimized, removed } = prune({ root })
  t.assert.deepStrictEqual(minimized.toSorted(), paths.map((path) => `node_modules/pkg/${path}`).toSorted())
  t.assert.deepStrictEqual(removed, ['node_modules/pkg/secret.js'])
  for (const path of paths) t.assert.deepStrictEqual(readJson(join(root, 'node_modules/pkg', path)), manifests[path][1], path)
}

// Far beyond the recursion cap.
const deep = Array.from({ length: 500 }).reduce((inner) => ({ default: inner }), './index.js')

// The files of a package, its package.json, and what is kept of that beside the lockfile's name and version.
const MANIFESTS = {
  'rewrites a dependency package.json to the minimal, lockfile-derived fields': [
    ['index.js', 'esm.js', 'browser.js', 'rn.js', 'cli.js', 'sub.js', 'effect.js', 'util.js'],
    {
      name: 'on-disk-name',
      version: '9.9.9',
      license: 'MIT',
      type: 'module',
      main: './index.js',
      module: './esm.js',
      browser: { './index.js': './browser.js', 'node:fs': false, './gone.js': './also-gone.js' },
      'react-native': './rn.js',
      bin: { pkg: './cli.js', gone: './missing.js' },
      sideEffects: ['./effect.js', '*.css', './missing.js'],
      exports: { '.': { import: './index.js', require: './missing.cjs' }, './sub': './sub.js', './gone': './missing.js' },
      imports: { '#dep': 'other-pkg', '#util': './util.js', '#gone': './missing.js' },
      scripts: { postinstall: 'node evil.js' },
      dependencies: { lodash: '^4' },
      engines: { node: '>=18' },
      funding: 'https://example.com',
    },
    {
      license: 'MIT',
      type: 'module',
      main: './index.js',
      module: './esm.js',
      browser: { './index.js': './browser.js', 'node:fs': false },
      'react-native': './rn.js',
      bin: { pkg: './cli.js' },
      sideEffects: ['./effect.js', '*.css'],
      exports: { '.': { import: './index.js' }, './sub': './sub.js' },
      imports: { '#dep': 'other-pkg', '#util': './util.js' },
    },
  ],
  'drops a non-ASCII license, and a non module/commonjs type': [['index.js'], { license: 'See LICENSE © 2020', type: 'commonjs-typescript' }, {}],
  'drops a license of 64 bytes, not the type': [['index.js'], { license: 'x'.repeat(64), type: 'module' }, { type: 'module' }],
  'drops a license holding a control character, not the type': [['index.js'], { license: 'MIT\u0007', type: 'commonjs' }, { type: 'commonjs' }],
  'keeps an SPDX expression': [['index.js'], { license: '(MIT OR Apache-2.0)' }, { license: '(MIT OR Apache-2.0)' }],
  'filters exports fallback arrays and bare targets, keeps null block targets': [
    ['index.js', 'sub.js'],
    {
      exports: {
        '.': ['./missing.js', './index.js'],
        './all-gone': ['./gone1.js', './gone2.js'],
        './blocked': null,
        './bare': 'some-pkg', // invalid in exports
        './sub': './sub.js',
      },
    },
    { exports: { '.': ['./index.js'], './blocked': null, './sub': './sub.js' } },
  ],
  'matches exports/imports targets verbatim and drops escaping ones': [
    ['real.js', 'lib/index.js'],
    {
      exports: {
        '.': './real.js',
        './dir': './lib', // Node resolves no extension or index of an exports target
        './glob': './lib/*',
        './escape': '../../elsewhere/*.js',
      },
      imports: { '#ok': './real.js', '#esc': '../../secret.js' },
    },
    { exports: { '.': './real.js', './glob': './lib/*' }, imports: { '#ok': './real.js' } },
  ],
  'drops an over-deep exports tree instead of crashing': [['index.js'], { exports: { '.': deep } }, {}],
  'drops bin and module entirely when nothing points at a present file': [['index.js'], { module: './gone.js', bin: { a: './gone1.js', b: './gone2.js' } }, {}],
  'keeps jsnext:main/jsnext/source entry fields, filtered to present files': [
    ['esm.js', 'src.js'],
    { 'jsnext:main': './esm.js', jsnext: './gone.js', source: './src.js' },
    { 'jsnext:main': './esm.js', source: './src.js' },
  ],
}
for (const [name, [files, manifest, kept]] of Object.entries(MANIFESTS)) {
  test(name, withTmp((t, root) => assertMinimized(t, root, files, { 'package.json': [manifest, { name: 'pkg', version: '1.0.0', ...kept }] })))
}

test('keeps nested package.json markers (type + filtered exports/imports), instead of pruning them', withTmp((t, root) => {
  // Without its marker, a .js file in dist/cjs reverts to the package root's ESM type. A marker's paths are from its own
  // directory, and it keeps nothing of a package's identity.
  assertMinimized(t, root, ['dist/cjs/index.js', 'dist/cjs/extra.js', 'dist/cjs/util.js', 'dist/esm/index.js'], {
    'dist/cjs/package.json': [{
      type: 'commonjs',
      name: 'junk',
      sideEffects: false,
      main: './index.js',
      module: './extra.js',
      source: './util.js',
      'jsnext:main': './gone.js',
      browser: { './index.js': './extra.js', './gone.js': './missing.js', 'node:fs': false },
      'react-native': './util.js',
      exports: { '.': './index.js', './extra': './extra.js', './gone': './missing.js' },
      imports: { '#u': './util.js', '#dep': 'lodash', '#gone': './missing.js' },
    }, {
      type: 'commonjs',
      main: './index.js',
      module: './extra.js',
      source: './util.js',
      browser: { './index.js': './extra.js', 'node:fs': false },
      'react-native': './util.js',
      exports: { '.': './index.js', './extra': './extra.js' },
      imports: { '#u': './util.js', '#dep': 'lodash' },
    }],
    'dist/esm/package.json': [{ type: 'weird' }, {}],
  })
}))

test('classifies scoped packages and nested node_modules (root vs nested marker)', withTmp((t, root) => {
  const wrong = { name: 'wrong', version: '0', scripts: {} }
  writeProject(root, {
    'node_modules/@scope/pkg': {
      name: '@scope/pkg',
      version: '2.0.0',
      tracked: { 'index.js': '1\n', 'dist/cjs/index.js': '2\n' },
      untracked: { 'package.json': { ...wrong, type: 'module' }, 'dist/cjs/package.json': { type: 'commonjs', name: 'junk', main: './index.js' } },
    },
    // The innermost node_modules is the owner.
    'node_modules/a/node_modules/b': { ...moduleOf('b', { 'package.json': wrong }), version: '3.0.0' },
  })
  prune({ root })
  const kept = (dir) => readJson(join(root, 'node_modules', dir, 'package.json'))
  t.assert.deepStrictEqual(kept('@scope/pkg'), { name: '@scope/pkg', version: '2.0.0', type: 'module' })
  t.assert.deepStrictEqual(kept('@scope/pkg/dist/cjs'), { type: 'commonjs', main: './index.js' })
  t.assert.deepStrictEqual(kept('a/node_modules/b'), { name: 'b', version: '3.0.0' })
}))

test('rewrites a package.json by replacing it, leaving hardlinked store copies untouched', withTmp((t, root) => {
  writeProject(root, { 'node_modules/pkg': moduleOf('pkg', { 'package.json': { name: 'pkg', version: '1.0.0', scripts: { evil: 'x' } } }) })
  // As pnpm's store: the installed package.json is a hard link of the store's.
  const installed = join(root, 'node_modules/pkg/package.json')
  const store = join(root, 'store-copy.json')
  linkSync(installed, store)
  const inStore = read(store)

  t.assert.deepStrictEqual(prune({ root }).minimized, ['node_modules/pkg/package.json'])
  t.assert.deepStrictEqual(readJson(installed), { name: 'pkg', version: '1.0.0' })
  t.assert.equal(read(store), inStore)
}))

// --- symlinks ---

const STORED = 'node_modules/.pnpm/pkg@1.0.0/node_modules/pkg'
const JUNK = 'node_modules/.pnpm/junk@1.0.0/node_modules/junk/index.js'

for (const [where, links, files] of [
  ['', { 'node_modules/pkg': '.pnpm/pkg@1.0.0/node_modules/pkg' }],
  [" and a workspace package's", { 'node_modules/pkg': '.pnpm/pkg@1.0.0/node_modules/pkg', 'packages/app/node_modules/pkg': `../../../${STORED}` }, WORKSPACE],
]) {
  test(`leaves the root's${where} symlinks into the pnpm store in place, and prunes unreferenced store files`, withTmp((t, root) => {
    writeProject(root, { [STORED]: moduleOf('pkg', { 'junk.js': 'x\n' }) }, {
      ...files, [JUNK]: 'junk\n', ...Object.fromEntries(Object.entries(links).map(([path, symlink]) => [path, { symlink }])),
    })
    const { removed, validated } = prune({ root })
    t.assert.deepStrictEqual(validated, [`${STORED}/index.js`])
    t.assert.deepStrictEqual(removed.toSorted(), [JUNK, `${STORED}/junk.js`])
    for (const link of Object.keys(links)) {
      t.assert.ok(isLink(root, link), link)
      t.assert.equal(read(root, link, 'index.js'), '1\n')
    }
  }))
}

test('leaves a dangling symlink in place (points at nothing, cannot leak)', withTmp((t, root) => {
  writeProject(root, PKG, { 'node_modules/dangling': { symlink: './does-not-exist' } })
  t.assert.doesNotThrow(() => prune({ root }))
  t.assert.ok(isLink(root, 'node_modules/dangling'))
}))

// Bytes nothing attests, which a link left in place would make reachable from the pruned tree. `target` from node_modules/,
// or an absolute path from the test's directory.
for (const [what, target, message, files] of [
  ['a workspace package outside node_modules', '../packages/wsp', /symlink escapes node_modules/u],
  ['a file outside the project', '/external/secret.txt', /symlink escapes node_modules/u],
  ['a directory outside the project', '/external', /symlink escapes node_modules/u],
  ['a file outside the pnpm workspace', '/external/secret.txt', /symlink escapes the workspace/u, WORKSPACE],
]) {
  test(`fails on a symlink to ${what}, before touching disk`, withTmp((t, tmp) => {
    const root = join(tmp, 'project')
    writeTree(tmp, { 'external/secret.txt': 'secret\n' })
    writeProject(root, { 'node_modules/pkg': moduleOf('pkg', { 'stray.js': 'export const s = 1\n' }) }, {
      ...files,
      'packages/wsp/index.js': 'unattested\n',
      'node_modules/leak': { symlink: target.startsWith('/') ? join(tmp, target) : target },
    })
    assertRefused(t, root, message, tmp)
  }))
}

test('never walks a node_modules that is itself a link, so nothing outside the project is pruned', withTmp((t, tmp) => {
  writeTree(tmp, { 'elsewhere/keep.txt': 'not the project\'s\n' })
  writeProject(join(tmp, 'project'), {}, { node_modules: { symlink: join(tmp, 'elsewhere') } })
  t.assert.deepStrictEqual(prune({ root: join(tmp, 'project') }).removed, [])
  t.assert.ok(existsSync(join(tmp, 'elsewhere/keep.txt')))
}))

test('pnpm workspace: prunes every package node_modules, never touches sources outside them, linked in or not', withTmp((t, root) => {
  const sources = { 'packages/app/package.json': '{"name":"app","version":"1.0.0","scripts":{}}', 'packages/app/src/main.js': 'source\n', 'packages/lib/index.js': 'lib\n' }
  writeProject(root, {
    'node_modules/dep': moduleOf('dep', { 'junk.js': 'x\n' }),
    'packages/app/node_modules/inner': moduleOf('inner', { 'junk.js': 'y\n' }),
  }, { ...WORKSPACE, ...sources, 'node_modules/@scope/lib': { symlink: '../../packages/lib' } })
  const { removed, validated } = prune({ root })
  t.assert.deepStrictEqual(removed.toSorted(), ['node_modules/dep/junk.js', 'packages/app/node_modules/inner/junk.js'])
  t.assert.deepStrictEqual(validated.toSorted(), ['node_modules/dep/index.js', 'packages/app/node_modules/inner/index.js'])
  for (const [path, text] of Object.entries(sources)) t.assert.equal(read(root, path), text)
  t.assert.ok(isLink(root, 'node_modules/@scope/lib'), 'a sibling package may be linked in, though nothing here attests it')
}))

test('takes a `stasis run --fs` directory listing for no file, nor for content it attests of the files it names', withTmp((t, root) => {
  writeTree(root, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'node_modules/dep/package.json': { name: 'dep', version: '2.0.0' },
    'node_modules/dep/index.js': 'module.exports = 1\n',
    'node_modules/dep/locales/a.json': '{"a":1}\n',
    'node_modules/dep/locales/b.json': '{"b":2}\n',
  })
  const url = (path) => pathToFileURL(join(root, path)).toString()
  const state = new State(root, { scope: 'full', lock: 'add', bundle: 'none' })
  state.addFile(url('node_modules/dep/index.js'))
  state.addFile(url('node_modules/dep/locales/a.json'))
  // A subdirectory's listing is among its package's files, a package root's as its ''.
  state.addFsDir(url('node_modules/dep/locales'), ['a.json', 'b.json'])
  state.addFsDir(url('node_modules/dep'), ['index.js', 'locales', 'package.json'])
  state.write()

  const { validated, removed } = prune({ root })
  t.assert.deepStrictEqual(validated.toSorted(), ['node_modules/dep/index.js', 'node_modules/dep/locales/a.json'])
  t.assert.deepStrictEqual(removed, ['node_modules/dep/locales/b.json'])
  t.assert.deepStrictEqual(readdirSync(join(root, 'node_modules/dep/locales')), ['a.json'])
}))
