import { test } from 'node:test'
import { createHash } from 'node:crypto'

import { buildVfsBundle, loadNodeModules } from '../stasis/src/vfs-bundle.js'
import { BOGUS, pnpmLock, registryProject } from './lockfiles.helper.js'
import { lockfile, under, vfsOf } from './vfs.helper.js'

// @exodus/stasis/vfs-bundle with pnpm, over a project held in a Vfs, which @preventive/deptree reads the lockfile, the
// package.json of every project, the workspace's settings files and the patches and local directories they name from,
// for the pnpm to reproduce. No lockfile here has a registry package to fetch.

const load = (files, options) => loadNodeModules({ vfs: vfsOf(files), packageManager: 'pnpm', ...options })
const build = (options) => buildVfsBundle({ packageManager: 'pnpm', ...options })
const entriesBuilt = async (options) => [...(await build(options)).bundle.entries]
const sourcesBuilt = async (options) => [...(await build(options)).bundle.sources.keys()]

const pkg = (name, more) => ({ name, version: '1.0.0', ...more })
const P = { 'package.json': pkg('p'), 'pnpm-lock.yaml': lockfile('.') }
const A = { ...P, 'src/a.js': 'module.exports = 1\n' }
// A registry package that no lockfile here lets be fetched.
const MS = { name: 'ms', version: '2.1.3', integrity: BOGUS }

test('pnpm: lays out, into a Vfs of its own, the lockfile of cwd or the nearest parent, as the pnpm packageManager pins, pnpm 10 without one', async (t) => {
  const vfs = vfsOf({ ...P, 'src/deep/a.js': '' })
  const tree = await loadNodeModules({ vfs, packageManager: 'pnpm', cwd: '/src/deep' })
  t.assert.deepStrictEqual([tree.root, tree.packageManagerVersion], ['/', '10.33.4'])
  t.assert.notEqual(tree.vfs, vfs)
  t.assert.equal(tree.vfs.isDirectory('/node_modules/.pnpm'), true)
  t.assert.equal(vfs.isDirectory('/node_modules'), false, 'the project\'s Vfs is only read')
  t.assert.equal(tree.host.stat('/src/deep/a.js').isFile(), true)
  t.assert.equal(tree.host.stat('/node_modules/.pnpm').isDirectory(), true)
  t.assert.deepStrictEqual([tree.stats.projects, tree.stats.snapshots, tree.stats.tarballs], [1, 0, 0])
  t.assert.equal((await loadNodeModules({ vfs, packageManager: 'pnpm' })).stats.projects, 1, 'so it can be laid out from again')

  const version = async (files, options) => (await load(files, options)).packageManagerVersion
  const pinned = (packageManager) => ({ ...P, 'package.json': pkg('p', { packageManager }) })
  t.assert.equal(await version(pinned('pnpm@11.28.2+sha512.abc')), '11.28.2')
  t.assert.equal(await version(pinned('pnpm@11.28.2+sha512.abc'), { packageManagerVersion: '11.28.2' }), '11.28.2')
  // A pnpm other than the one it pins is what deptree refuses, as pnpm would switch to that one.
  await t.assert.rejects(load(pinned('pnpm@11.28.2+sha512.abc'), { packageManagerVersion: '10.33.4' }), /packageManager: the project is installed by pnpm 11\.28\.2/u)
  // pnpm 10 on.
  await Promise.all(['9.15.0', '9.15.9+sha512.abc', '8.15.9'].map((pin) => t.assert.rejects(load(pinned(`pnpm@${pin}`)), { message: `/package.json: packageManager: pnpm "${pin.split('+')[0]}" is not supported: only pnpm 10 and later are` }, pin)))
  await t.assert.rejects(load(P, { packageManagerVersion: '9.15.9' }), { message: 'packageManagerVersion: pnpm "9.15.9" is not supported: only pnpm 10 and later are' })
  // Any pnpm 12, an early one too (deptree refuses only what it installs otherwise), and none after, the one installed
  // where the project pins none.
  t.assert.equal(await version(P, { packageManagerVersion: '12.8.1' }), '12.8.1')
  t.assert.equal(await version(P, { packageManagerVersion: '12.0.0' }), '12.0.0')
  await t.assert.rejects(load(P, { packageManagerVersion: '13.0.0' }), /host\.pnpm: pnpm "13\.0\.0" is not supported: only pnpm 10, 11 and 12 are/u)
})

test('pnpm: reads every project pnpm finds and every one the lockfile has, and the workspace settings', async (t) => {
  const unlisted = { 'package.json': pkg('root'), 'pnpm-lock.yaml': lockfile('.', 'pkg'), 'pkg/package.json': pkg('pkg') }
  // Without pnpm-workspace.yaml's packages, pkg is no project pnpm would install.
  await t.assert.rejects(load(unlisted), /importers\["pkg"\]: pnpm-workspace\.yaml's packages are not set/u)
  const files = { ...unlisted, 'pnpm-workspace.yaml': 'packages:\n  - pkg\n  - new\n' }
  const projects = async (extra, options) => (await load({ ...files, ...extra }, options)).stats.projects
  t.assert.equal(await projects(), 2)
  // A project the lockfile does not have yet: with no dependencies pnpm installs it, with any the lockfile is not up to
  // date.
  t.assert.equal(await projects({ 'new/package.json': pkg('new') }), 3)
  await t.assert.rejects(projects({ 'new/package.json': pkg('new', { dependencies: { pkg: 'workspace:*' } }) }), /manifests\["new"\]: the lockfile is not up to date with this package\.json/u)
  await t.assert.rejects(projects({ 'pkg/package.json': undefined }), /importers\["pkg"\]: the package\.json of this project is not given/u)
  // pnpm 10's hoisted layout, with no virtual store, is laid out where each copy of a package is its own (copy, clone or
  // clone-or-copy), and refused where pnpm would hardlink them from its store, as `auto` does; a linker of neither
  // layout is refused at the setting.
  const hoisted = await load({ ...files, '.npmrc': 'node-linker=hoisted\npackage-import-method=copy\n' })
  t.assert.equal(hoisted.vfs.isDirectory('/node_modules/.pnpm'), false)
  await t.assert.rejects(projects({ '.npmrc': 'node-linker=hoisted\n' }), /packageImportMethod: "auto" is not supported with the hoisted layout/u)
  await t.assert.rejects(projects({ '.npmrc': 'node-linker=pnp\n' }), /\.npmrc:1: node-linker: "pnp" is not supported/u)
  // cwd may be in any project pnpm finds, or below a package.json that is only a `type` marker.
  t.assert.equal(await projects({ 'new/package.json': pkg('new') }, { cwd: '/new' }), 3)
  t.assert.equal(await projects({ 'src/package.json': { type: 'module' } }, { cwd: '/src' }), 2)
  // A workspace is installed from its root, whatever pnpm-lock.yaml is nearer.
  const stray = { 'pkg/pnpm-lock.yaml': lockfile('.') }
  const { root, stats } = await load({ ...files, ...stray }, { cwd: '/pkg' })
  t.assert.deepStrictEqual([root, stats.projects], ['/', 2])
  await t.assert.rejects(projects({ ...stray, 'pnpm-lock.yaml': undefined }, { cwd: '/pkg' }), { message: 'no pnpm-lock.yaml found in /, where /pkg is installed from' })
  // A project pnpm finds through a link would have its node_modules laid out where the link leads.
  await t.assert.rejects(projects({ 'elsewhere/new/package.json': pkg('new'), 'new': { symlink: 'elsewhere/new' } }), /pnpm finds a project through this link/u)
})

test('pnpm: hands deptree the patch files the settings name', async (t) => {
  const files = { ...P, 'pnpm-workspace.yaml': 'patchedDependencies:\n  ms@2.1.3: patches/ms.patch\n' }
  // Unreadable, it is not given, and deptree says so; read, it is held to the lockfile, which names none.
  await t.assert.rejects(load(files), /patchedDependencies\["ms@2\.1\.3"\]: the patch "patches\/ms\.patch" is not given/u)
  await t.assert.rejects(load({ ...files, 'patches/ms.patch': 'diff --git a/index.js b/index.js\n' }), /patchedDependencies: the patches differ/u)
  // With pnpm 10, the root package.json's pnpm.patchedDependencies replaces the workspace's, whose patch is then no
  // setting's; pnpm 11 reads the workspace's alone.
  const patch = 'diff --git a/a b/a\n'
  const both = { ...files, 'package.json': pkg('p', { pnpm: { patchedDependencies: { 'ms@2.1.3': 'patches/own.patch' } } }), 'patches/ms.patch': patch, 'patches/own.patch': 'diff --git a/b b/b\n' }
  await t.assert.rejects(load(both), /the patches differ: .* patches\/own\.patch" in the settings/u)
  const hash = createHash('sha256').update(patch).digest('hex')
  await t.assert.rejects(load(both, { packageManagerVersion: '11.28.2' }), new RegExp(`the patches differ: .* "${hash}" in the settings`, 'u'))
})

test('pnpm: refuses what is no lockfile for the project, naming the file', async (t) => {
  await t.assert.rejects(load({ 'package.json': pkg('p') }), /^Error: no pnpm-lock\.yaml found in \/ or any parent directory/u)
  const deeper = await load(under('p', P), { cwd: '/p' })
  t.assert.equal(deeper.root, '/p', 'the lockfile need not be at the root of the Vfs')
  t.assert.equal(deeper.host.stat('/p/node_modules/.pnpm').isDirectory(), true)
  await t.assert.rejects(load({ ...P, 'pnpm-lock.yaml': "lockfileVersion: '6.0'\n" }), (err) => err.message.startsWith('pnpm-lock.yaml: lockfileVersion: unsupported version') && err.cause?.name === 'LockfileError')
  // pnpm 11's env document, with nothing installed yet.
  await t.assert.rejects(load({ ...P, 'pnpm-lock.yaml': "---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    configDependencies: {}\n---\n" }), /^DeptreeError: pnpm-lock\.yaml: it holds the env document pnpm 11 writes alone/u)
  // The project cwd is in has to be one the lockfile installs.
  await t.assert.rejects(load({ ...P, 'nested/package.json': pkg('nested'), 'nested/src/a.js': '' }, { cwd: '/nested/src' }), { message: "/pnpm-lock.yaml does not install /nested: it is none of the lockfile's projects" })
  await t.assert.rejects(loadNodeModules({ vfs: new Map(), packageManager: 'pnpm' }), /^TypeError: loadNodeModules: vfs must be a @preventive\/vfs Vfs holding the project/u)
})

test('pnpm: links a directory a `link:` override names, and installs one a `file:` override names', async (t) => {
  const overriding = (protocol, options) => ({
    'package.json': pkg('p', { dependencies: { foo: '^1.0.0' }, pnpm: { overrides: { foo: `${protocol}:./vendor/foo` } } }),
    'pnpm-lock.yaml': pnpmLock({ '.': { dependencies: { foo: `${protocol}:vendor/foo` } } }, { overrides: { foo: `${protocol}:./vendor/foo` }, ...options }),
  })
  const link = overriding('link')
  await t.assert.rejects(load(link), /overrides\["foo"\]: "vendor\/foo" is not in the project given/u)
  const foo = { 'vendor/foo/package.json': pkg('foo', { main: 'index.js' }), 'vendor/foo/index.js': 'module.exports = 1\n', 'vendor/foo/node_modules/x/i.js': '' }
  t.assert.equal((await load({ ...link, ...foo })).vfs.readlink('/node_modules/foo'), '../vendor/foo')
  const { vfs } = await load({ ...overriding('file', { packages: { 'foo@file:vendor/foo': { directory: 'vendor/foo' } } }), ...foo })
  t.assert.deepStrictEqual(vfs.readdir('/node_modules/.pnpm/foo@file+vendor+foo/node_modules/foo'), ['index.js', 'package.json'], 'its node_modules left out, as pnpm leaves it out')
  t.assert.deepStrictEqual(vfs.readdir('/'), ['node_modules'], 'the tree alone')
})

// A project whose root depends on vendor/prod, and on vendor/devonly as a devDependency, each by `link:`; and on ms as
// one, where `ms`.
const devProject = (config, { ms = false } = {}) => {
  const devDependencies = { devonly: 'link:vendor/devonly', ...(ms ? { ms: MS.version } : {}) }
  return {
    'package.json': pkg('p', { dependencies: { prod: 'link:vendor/prod' }, devDependencies }),
    'pnpm-lock.yaml': pnpmLock({ '.': { dependencies: { prod: 'link:vendor/prod' }, devDependencies } }, ms ? { packages: { 'ms@2.1.3': MS } } : {}),
    'vendor/prod/package.json': pkg('prod'),
    'vendor/prod/index.js': 'module.exports = 1\n',
    'vendor/devonly/package.json': pkg('devonly'),
    'vendor/devonly/index.js': 'module.exports = 2\n',
    'index.js': "module.exports = require('prod')\n",
    'stasis.config.json': config,
  }
}
const PRODUCTION = ['.pnpm', 'prod']
const WITH_DEV = ['.pnpm', 'devonly', 'prod']

test("pnpm: leaves out what devDependencies alone reach where stasis.config.json's installDevDependencies is false, as pnpm install --prod does", async (t) => {
  const installed = async (files, options) => (await load(files, options)).vfs.readdir('/node_modules')
  await Promise.all([undefined, {}, { installDevDependencies: true }].map(async (config) => t.assert.deepStrictEqual(await installed(devProject(config)), WITH_DEV, JSON.stringify(config))))
  const without = { installDevDependencies: false }
  const tree = await load(devProject(without))
  t.assert.deepStrictEqual(tree.vfs.readdir('/node_modules'), PRODUCTION)
  t.assert.equal(tree.host.resolve('/index.js', 'prod'), '/vendor/prod/index.js')
  t.assert.throws(() => tree.host.resolve('/index.js', 'devonly'), { code: 'MODULE_NOT_FOUND' })
  // The stasis.config.json of cwd, as buildVfsBundle reads it: another directory's says nothing.
  const below = { ...devProject(), 'src/stasis.config.json': without }
  t.assert.deepStrictEqual(await installed(below), WITH_DEV)
  t.assert.deepStrictEqual(await installed(below, { cwd: '/src' }), PRODUCTION)

  // buildVfsBundle lays out the same tree, lazily too: a devDependency's tarball is never fetched, so one that would not
  // match the lockfile is never refused.
  const built = (config, options) => build({ vfs: vfsOf(devProject(config, { ms: true })), entries: ['index.js'], ...options })
  await Promise.all([false, true].map(async (lazy) => {
    const { bundle, stats } = await built(without, { lazy })
    t.assert.deepStrictEqual([...bundle.sources.keys()], ['index.js', 'vendor/prod/index.js'], `lazy: ${lazy}`)
    t.assert.deepStrictEqual({ installed: stats.installed, links: stats.links, tarballs: stats.tarballs }, { installed: 0, links: 1, tarballs: 0 }, `lazy: ${lazy}`)
  }))
  t.assert.deepStrictEqual((await built(undefined, { lazy: true })).stats.installed, 1, 'which a tree with devDependencies installs')
})

test("pnpm: stasis.config.json's production lays out a production install unless installDevDependencies is true, and builds with __DEV__ defined as false and process.env.NODE_ENV as \"production\"", async (t) => {
  // Reaching devonly unless built for production, by either name.
  const app = (config) => ({ ...devProject(config), 'index.js': "if (__DEV__ || process.env.NODE_ENV !== 'production') require('devonly')\nmodule.exports = require('prod')\n" })
  await Promise.all([
    [{ production: true }, PRODUCTION],
    [{ production: true, installDevDependencies: true }, WITH_DEV],
    [{ production: false }, WITH_DEV],
    [{ production: true, installDevDependencies: false }, PRODUCTION],
  ].map(async ([config, installed]) => t.assert.deepStrictEqual((await load(app(config))).vfs.readdir('/node_modules'), installed, JSON.stringify(config))))

  const entries = ['index.js']
  const configured = { 'index.js': {} }
  const withDev = { production: true, installDevDependencies: true }
  const cases = [
    // Its define leaves out the branch the production install has no devonly for, named in the config's entries or not.
    [{ production: true }, { entries }, false],
    [{ production: true, entries: configured }, {}, false],
    [withDev, { entries }, false],
    // A define of either name replaces that one, the config's, an entry's or one given: the build then reaches devonly.
    ...[['process.env.NODE_ENV="development"', { 'process.env.NODE_ENV': 'development' }], ['__DEV__=true', { __DEV__: true }]].flatMap(([dev, define]) => [
      [{ ...withDev, define: dev }, { entries }, true],
      [{ ...withDev, entries: { 'index.js': { define: dev } } }, {}, true],
      [withDev, { entries, define }, true],
    ]),
    // A define given is held to the config's as each would build, beneath production's.
    [{ production: true, define: 'LEVEL=2' }, { entries, define: { LEVEL: 2 } }, false],
    [{ production: true, entries: configured }, { define: { __DEV__: false } }, false],
  ]
  await Promise.all(cases.map(async ([config, options, dev]) => {
    t.assert.deepStrictEqual(await sourcesBuilt({ vfs: vfsOf(app(config)), ...options }), ['index.js', ...(dev ? ['vendor/devonly/index.js'] : []), 'vendor/prod/index.js'], JSON.stringify([config, options]))
  }))
  await t.assert.rejects(build({ vfs: vfsOf(app({ production: true, entries: configured })), define: { __DEV__: true } }),
    { message: 'buildVfsBundle: --define=__DEV__=true is given, but stasis.config.json\'s entries build "index.js" with --define=__DEV__=false --define=process.env.NODE_ENV="production"' })
})

test('installDevDependencies and production of stasis.config.json are true or false, refused before anything is fetched', async (t) => {
  await Promise.all([['installDevDependencies', 'false'], ['installDevDependencies', 0], ['installDevDependencies', null], ['production', 'yes']].flatMap(([field, value]) => {
    const files = devProject({ [field]: value }, { ms: true })
    const refused = { name: 'TypeError', message: `stasis.config.json: ${field} must be true or false, got ${JSON.stringify(value)}` }
    return [t.assert.rejects(load(files), refused), t.assert.rejects(build({ vfs: vfsOf(files), entries: ['index.js'] }), refused)]
  }))
})

test('buildVfsBundle checks its entries first, reads no EXODUS_STASIS_* setting and keeps no State', async (t) => {
  // Refused before the tree, whose tarball would not match, is laid out; for a project under a node_modules directory
  // too.
  const files = registryProject('pnpm', [MS])
  await t.assert.rejects(build({ vfs: vfsOf(files), entries: ['src/typo.js'] }), /^Error: entry not found: \/src\/typo\.js/u)
  await t.assert.rejects(build({ vfs: vfsOf(under('vendor/node_modules/app', files)), cwd: '/vendor/node_modules/app', entries: ['src/typo.js'] }), /^Error: entry not found: \/vendor\/node_modules\/app\/src\/typo\.js/u)
  await t.assert.rejects(build({ vfs: vfsOf({ ...files, 'src/a.js': '' }), entries: ['src/a.js'], repo: { github: 'ExodusOSS/stasis', commit: 'abc' } }), /invalid bundle repo\.commit: "abc"/u)

  // A bundleFile the project's stasis.config.json names is no write target of a build, which writes nothing; and no
  // `env` a caller passes brings EXODUS_STASIS_* back.
  const vfs = vfsOf({ ...A, 'stasis.config.json': { bundleFile: 'out.br' }, 'src/b.js': 'module.exports = 2\n' })
  const states = () => globalThis[Symbol.for('@exodus/stasis-core/states')]?.size ?? 0
  const before = states()
  const env = process.env.EXODUS_STASIS_BUNDLE
  process.env.EXODUS_STASIS_BUNDLE = 'add'
  try {
    t.assert.deepStrictEqual(await entriesBuilt({ vfs, entries: ['src/a.js'] }), ['src/a.js'])
    t.assert.deepStrictEqual(await entriesBuilt({ vfs, entries: ['src/b.js'] }), ['src/b.js'], 'one project Vfs, built from twice')
    t.assert.deepStrictEqual(await entriesBuilt({ vfs, entries: ['src/a.js'], env: undefined }), ['src/a.js'])
    t.assert.deepStrictEqual(await entriesBuilt({ vfs, entries: ['src/a.js'], env: process.env }), ['src/a.js'])
  } finally {
    if (env === undefined) delete process.env.EXODUS_STASIS_BUNDLE
    else process.env.EXODUS_STASIS_BUNDLE = env
  }
  t.assert.equal(states(), before)
})

test('buildVfsBundle builds from a cwd named through a link, and for a project under a node_modules directory', async (t) => {
  t.assert.deepStrictEqual(await entriesBuilt({ vfs: vfsOf({ ...under('p', A), 'alias': { symlink: 'p' } }), cwd: '/alias', entries: ['src/a.js'] }), ['src/a.js'])

  const vendored = { ...under('vendor/node_modules/app', A), 'vendor/node_modules/other/index.js': '' }
  t.assert.deepStrictEqual(await entriesBuilt({ vfs: vfsOf(vendored), cwd: '/vendor/node_modules/app', entries: ['src/a.js'] }), ['src/a.js'])
  const { host } = await load(vendored, { cwd: '/vendor/node_modules/app' })
  t.assert.equal(host.stat('/vendor/node_modules/app/src/a.js').isFile(), true)
  t.assert.equal(host.stat('/vendor/node_modules/other/index.js'), null, 'what else that node_modules holds is above the root')
  t.assert.deepStrictEqual(host.readdir('/vendor/node_modules').map((d) => d.name), ['app'])
})

test('buildVfsBundle refuses, and never hangs on, a file with no package.json naming a package up to the root of the Vfs', { timeout: 30_000 }, async (t) => {
  await t.assert.rejects(build({ vfs: vfsOf({ ...A, 'package.json': { type: 'commonjs' } }), entries: ['src/a.js'] }), /No package\.json with a name found for/u)
})

// w, a package of the workspace, linked into the root's node_modules, `manifest` its package.json.
const withWorkspacePackage = (manifest) => ({
  'package.json': pkg('p', { dependencies: { w: 'workspace:*' } }),
  'pnpm-workspace.yaml': 'packages:\n  - w\n',
  'pnpm-lock.yaml': pnpmLock({ '.': { dependencies: { w: ['workspace:*', 'link:w'] } }, 'w': {} }),
  'w/package.json': manifest,
  'w/i.js': 'module.exports = 2\n',
  'src/a.js': "require('w')\n",
})

test('buildVfsBundle reads every package.json past a byte order mark, as Node does', async (t) => {
  const bom = (value) => `\uFEFF${JSON.stringify(value)}\n`
  const entries = ['src/a.js']
  t.assert.equal((await load({ ...P, 'package.json': bom(pkg('p', { packageManager: 'pnpm@11.28.2' })) })).packageManagerVersion, '11.28.2', 'the pin')
  const marked = await build({ vfs: vfsOf({ ...P, 'src/package.json': bom({ type: 'module' }), 'src/a.js': 'export default 1\n' }), entries })
  t.assert.deepStrictEqual([...marked.bundle.formats], [['src/a.js', 'module']], 'a `type` marker')
  t.assert.deepStrictEqual(await sourcesBuilt({ vfs: vfsOf(withWorkspacePackage(bom(pkg('w', { main: 'i.js' })))), entries }), ['src/a.js', 'w/i.js'], 'a package State buckets')
})

test('buildVfsBundle with metro carries the native surface of a workspace package pnpm links into node_modules', async (t) => {
  // w is reached by its real path, w/, out of node_modules, but it's linked there: a dependency.
  const files = { ...withWorkspacePackage(pkg('w', { main: 'i.js' })), 'w/android/build.gradle': '// gradle\n' }
  t.assert.deepStrictEqual((await sourcesBuilt({ vfs: vfsOf(files), entries: ['src/a.js'], metro: true, platforms: ['android'] })).toSorted(), ['src/a.js', 'w/android/build.gradle', 'w/i.js', 'w/package.json'])
})

test('buildVfsBundle walks up past a `type` marker to a package.json, refusing one that is no JSON object', async (t) => {
  const files = { ...P, 'src/sub/package.json': { type: 'module' }, 'src/sub/a.js': 'export default 1\n' }
  await t.assert.rejects(build({ vfs: vfsOf({ ...files, 'src/package.json': 'null\n' }), entries: ['src/sub/a.js'] }), (err) => err.code === 'ERR_INVALID_PACKAGE_CONFIG' && err.message.includes('/src/package.json'))
  const { bundle } = await build({ vfs: vfsOf({ ...files, 'src/package.json/x': '' }), entries: ['src/sub/a.js'] })
  t.assert.deepStrictEqual([...bundle.modules].map(([dir, { name }]) => [dir, name]), [['.', 'p']], 'a directory named package.json is passed over')
})

test('buildVfsBundle puts `repo` on the Bundle, never on its lockfile, over what it detects', async (t) => {
  const repo = { github: 'ExodusOSS/stasis', directory: 'packages/p', commit: 'a'.repeat(40) }
  const built = (files, options) => build({ vfs: vfsOf(files), entries: ['src/a.js'], ...options })
  const { bundle, lockfile: lock } = await built(A, { repo })
  t.assert.deepStrictEqual({ ...bundle.repo }, repo)
  t.assert.deepStrictEqual(JSON.parse(bundle.serialize()).repo, repo)
  t.assert.doesNotMatch(lock.serialize(), /ExodusOSS/u)
  t.assert.deepStrictEqual({ ...bundle.reason }, { bundle: ['src/a.js'] })
  t.assert.deepStrictEqual((await built(A, { repo, mainFields: ['main'] })).bundle.repo, bundle.repo, 'with mainFields too')
  t.assert.equal((await built(A)).bundle.repo, undefined)

  // Detected in the Vfs, as `stasis bundle` detects it on disk, under what is given.
  const declared = { ...A, 'package.json': pkg('p', { repository: 'github:ExodusOSS/stasis' }) }
  t.assert.deepStrictEqual({ ...(await built(declared)).bundle.repo }, { github: 'ExodusOSS/stasis' }, 'a manifest places it nowhere')
  t.assert.deepStrictEqual({ ...(await built(declared, { mainFields: ['main'] })).bundle.repo }, { github: 'ExodusOSS/stasis' })
  t.assert.deepStrictEqual((await built(declared, { repo })).bundle.repo, bundle.repo)
})

test('buildVfsBundle resolves mainFields and metro from where a pnpm-installed package really lies, as Node does', async (t) => {
  // dep is linked into node_modules from .pnpm, beside a link to its own dependency sib, which it finds only from its
  // real path there: the top-level link's directory holds no sib. (Both are directories `file:` overrides name, so
  // nothing is fetched.)
  const overrides = { dep: 'file:./vendor/dep', sib: 'file:./vendor/sib' }
  const files = {
    'package.json': pkg('p', { dependencies: { dep: '^1.0.0' }, pnpm: { overrides } }),
    'pnpm-lock.yaml': pnpmLock({ '.': { dependencies: { dep: 'file:vendor/dep' } } }, {
      overrides,
      packages: {
        'dep@file:vendor/dep': { directory: 'vendor/dep', dependencies: { sib: 'file:vendor/sib' } },
        'sib@file:vendor/sib': { directory: 'vendor/sib' },
      },
    }),
    'vendor/dep/package.json': pkg('dep', { main: './index.js', browser: { './index.js': './browser.js' }, dependencies: { sib: '^2.0.0' } }),
    'vendor/dep/index.js': "module.exports = require('sib')\n",
    'vendor/dep/browser.js': "module.exports = require('sib')\n",
    'vendor/sib/package.json': { name: 'sib', version: '2.0.0', main: './index.js' },
    'vendor/sib/index.js': "module.exports = 'sib'\n",
    'src/a.js': "require('dep')\n",
  }
  const dep = 'node_modules/.pnpm/dep@file+vendor+dep/node_modules/dep'
  const sib = 'node_modules/.pnpm/sib@file+vendor+sib/node_modules/sib'
  const { vfs: tree } = await load(files)
  t.assert.equal(tree.readlink('/node_modules/dep'), '.pnpm/dep@file+vendor+dep/node_modules/dep')
  t.assert.equal(tree.isDirectory('/node_modules/sib'), false, 'sib is no top-level dependency')
  await Promise.all([
    ['index.js', {}],
    ['browser.js', { mainFields: ['browser', 'main'] }],
    ['browser.js', { metro: true, platforms: ['ios', 'android'] }],
  ].map(async ([main, options]) => {
    const { bundle } = await build({ vfs: vfsOf(files), entries: ['src/a.js'], ...options })
    const imports = Object.fromEntries([...bundle.imports.get('*')].map(([parent, specs]) => [parent, Object.fromEntries(specs)]))
    t.assert.deepStrictEqual(imports, { 'src/a.js': { dep: `${dep}/${main}` }, [`${dep}/${main}`]: { sib: `${sib}/index.js` } }, JSON.stringify(options))
    // Keyed alike, as the bundlers key them.
    t.assert.deepStrictEqual([...bundle.modules.keys()].filter((dir) => dir !== '.').toSorted(), [dep, sib])
  }))
})
