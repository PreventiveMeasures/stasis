import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'

import { Vfs, buildVfsBundle, loadNodeModules } from '../stasis/src/vfs-bundle.js'

// @exodus/stasis/vfs-bundle with pnpm, over a project held in a Vfs, which @preventive/deptree reads the
// lockfile, the package.json of every project, the workspace's settings files and the patches and
// local directories they name from, for the pnpm to reproduce. Every lockfile here locks no registry
// package, so nothing is fetched.

const load = (options) => loadNodeModules({ packageManager: 'pnpm', ...options })
const build = (options) => buildVfsBundle({ packageManager: 'pnpm', ...options })

const write = (vfs, files) => {
  for (const [rel, text] of Object.entries(files)) {
    vfs.mkdir(posix.dirname(`/${rel}`), { recursive: true })
    vfs.writeFile(`/${rel}`, typeof text === 'string' ? text : `${JSON.stringify(text)}\n`)
  }
  return vfs
}
const project = (files) => write(new Vfs(), files)

const lockfile = (...importers) => ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'importers:', '', ...importers.map((id) => `  ${id}: {}`), ''].join('\n')

const overrideLockfile = (spec, version) => ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'overrides:', `  foo: ${spec}`, '', 'importers:', '', '  .:', '    dependencies:', '      foo:', `        specifier: ${version}`, `        version: ${version}`, ''].join('\n')
const FILE_OVERRIDE = `${overrideLockfile('file:./vendor/foo', 'file:vendor/foo')}\npackages:\n\n  foo@file:vendor/foo:\n    resolution: {directory: vendor/foo, type: directory}\n\nsnapshots:\n\n  foo@file:vendor/foo: {}\n`

test('pnpm: lays out, into a Vfs of its own, the lockfile of cwd or the nearest parent, as the pnpm packageManager pins, pnpm 10 without one', async (t) => {
  const files = { 'package.json': { name: 'p', version: '1.0.0' }, 'pnpm-lock.yaml': lockfile('.'), 'src/deep/a.js': '' }
  const vfs = project(files)
  const tree = await load({ vfs, cwd: '/src/deep' })
  t.assert.equal(tree.root, '/')
  t.assert.notEqual(tree.vfs, vfs)
  t.assert.equal(tree.vfs.isDirectory('/node_modules/.pnpm'), true)
  t.assert.equal(vfs.isDirectory('/node_modules'), false, 'the project\'s Vfs is only read')
  t.assert.equal(tree.host.stat('/src/deep/a.js').isFile(), true)
  t.assert.equal(tree.host.stat('/node_modules/.pnpm').isDirectory(), true)
  t.assert.equal((await load({ vfs })).stats.projects, 1, 'so it can be laid out from again')
  t.assert.equal(tree.packageManagerVersion, '10.33.4')
  t.assert.deepStrictEqual({ projects: tree.stats.projects, snapshots: tree.stats.snapshots, tarballs: tree.stats.tarballs }, { projects: 1, snapshots: 0, tarballs: 0 })

  files['package.json'] = { name: 'p', version: '1.0.0', packageManager: 'pnpm@11.28.2+sha512.abc' }
  t.assert.equal((await load({ vfs: project(files) })).packageManagerVersion, '11.28.2')
  t.assert.equal((await load({ vfs: project(files), packageManagerVersion: '11.28.2' })).packageManagerVersion, '11.28.2')
  // A pnpm other than the one it pins is what deptree refuses, as pnpm would switch to that one.
  await t.assert.rejects(load({ vfs: project(files), packageManagerVersion: '10.33.4' }), /packageManager: the project is installed by pnpm 11\.28\.2/u)
  // pnpm 10 on.
  for (const pinned of ['9.15.0', '9.15.9+sha512.abc', '8.15.9']) {
    files['package.json'] = { name: 'p', version: '1.0.0', packageManager: `pnpm@${pinned}` }
    // eslint-disable-next-line no-await-in-loop -- one pin at a time
    await t.assert.rejects(load({ vfs: project(files) }), (err) => err.message === `/package.json: packageManager: pnpm "${pinned.split('+')[0]}" is not supported: only pnpm 10 and later are`, pinned)
  }
  // Any pnpm 12, an early one too (deptree refuses only what it installs otherwise), and none after,
  // the one installed where the project pins none.
  files['package.json'] = { name: 'p', version: '1.0.0' }
  await t.assert.rejects(load({ vfs: project(files), packageManagerVersion: '9.15.9' }), (err) => err.message === 'packageManagerVersion: pnpm "9.15.9" is not supported: only pnpm 10 and later are')
  t.assert.equal((await load({ vfs: project(files), packageManagerVersion: '12.8.1' })).packageManagerVersion, '12.8.1')
  t.assert.equal((await load({ vfs: project(files), packageManagerVersion: '12.0.0' })).packageManagerVersion, '12.0.0')
  await t.assert.rejects(load({ vfs: project(files), packageManagerVersion: '13.0.0' }), /host\.pnpm: pnpm "13\.0\.0" is not supported: only pnpm 10, 11 and 12 are/u)
})

test('pnpm: reads every project pnpm finds and every one the lockfile has, and the workspace settings', async (t) => {
  const files = { 'package.json': { name: 'root', version: '1.0.0' }, 'pnpm-lock.yaml': lockfile('.', 'pkg'), 'pkg/package.json': { name: 'pkg', version: '1.0.0' } }
  // Without pnpm-workspace.yaml's packages, pkg is no project pnpm would install.
  await t.assert.rejects(load({ vfs: project(files) }), /importers\["pkg"\]: pnpm-workspace\.yaml's packages are not set/u)
  files['pnpm-workspace.yaml'] = 'packages:\n  - pkg\n  - new\n'
  t.assert.equal((await load({ vfs: project(files) })).stats.projects, 2)
  // A project the lockfile does not have yet: with no dependencies pnpm installs it, with any the
  // lockfile is not up to date.
  t.assert.equal((await load({ vfs: project({ ...files, 'new/package.json': { name: 'new', version: '1.0.0' } }) })).stats.projects, 3)
  await t.assert.rejects(load({ vfs: project({ ...files, 'new/package.json': { name: 'new', version: '1.0.0', dependencies: { pkg: 'workspace:*' } } }) }), /manifests\["new"\]: the lockfile is not up to date with this package\.json/u)
  const { 'pkg/package.json': _pkg, ...withoutPkg } = files
  await t.assert.rejects(load({ vfs: project(withoutPkg) }), /importers\["pkg"\]: the package\.json of this project is not given/u)
  // pnpm 10's hoisted layout, with no virtual store, is laid out where each copy of a package is its
  // own (copy, clone or clone-or-copy), and refused where pnpm would hardlink them from its store, as
  // `auto` does; a linker of neither layout is refused at the setting.
  const hoisted = await load({ vfs: project({ ...files, '.npmrc': 'node-linker=hoisted\npackage-import-method=copy\n' }) })
  t.assert.equal(hoisted.vfs.isDirectory('/node_modules/.pnpm'), false)
  await t.assert.rejects(load({ vfs: project({ ...files, '.npmrc': 'node-linker=hoisted\n' }) }), /packageImportMethod: "auto" is not supported with the hoisted layout/u)
  await t.assert.rejects(load({ vfs: project({ ...files, '.npmrc': 'node-linker=pnp\n' }) }), /\.npmrc:1: node-linker: "pnp" is not supported/u)
  // cwd may be in any project pnpm finds, or below a package.json that is only a `type` marker.
  t.assert.equal((await load({ vfs: project({ ...files, 'new/package.json': { name: 'new', version: '1.0.0' } }), cwd: '/new' })).stats.projects, 3)
  t.assert.equal((await load({ vfs: project({ ...files, 'src/package.json': { type: 'module' } }), cwd: '/src' })).stats.projects, 2)
  // A workspace is installed from its root, whatever pnpm-lock.yaml is nearer.
  const stray = await load({ vfs: project({ ...files, 'pkg/pnpm-lock.yaml': lockfile('.') }), cwd: '/pkg' })
  t.assert.deepStrictEqual([stray.root, stray.stats.projects], ['/', 2])
  const { 'pnpm-lock.yaml': _, ...unlocked } = files
  await t.assert.rejects(load({ vfs: project({ ...unlocked, 'pkg/pnpm-lock.yaml': lockfile('.') }), cwd: '/pkg' }), (err) => err.message === 'no pnpm-lock.yaml found in /, where /pkg is installed from')
  // A project pnpm finds through a link would have its node_modules laid out where the link leads.
  const linked = project(files)
  write(linked, { 'elsewhere/new/package.json': { name: 'new', version: '1.0.0' } })
  linked.symlink('elsewhere/new', '/new')
  await t.assert.rejects(load({ vfs: linked }), /pnpm finds a project through this link/u)
})

test('pnpm: hands deptree the patch files the settings name', async (t) => {
  const files = { 'package.json': { name: 'p', version: '1.0.0' }, 'pnpm-lock.yaml': lockfile('.'), 'pnpm-workspace.yaml': 'patchedDependencies:\n  ms@2.1.3: patches/ms.patch\n' }
  // Unreadable, it is not given, and deptree says so; read, it is held to the lockfile, which names none.
  await t.assert.rejects(load({ vfs: project(files) }), /patchedDependencies\["ms@2\.1\.3"\]: the patch "patches\/ms\.patch" is not given/u)
  await t.assert.rejects(load({ vfs: project({ ...files, 'patches/ms.patch': 'diff --git a/index.js b/index.js\n' }) }), /patchedDependencies: the patches differ/u)
  // With pnpm 10, the root package.json's pnpm.patchedDependencies replaces the workspace's, whose
  // patch is then no setting's; pnpm 11 reads the workspace's alone.
  const both = { ...files, 'package.json': { name: 'p', version: '1.0.0', pnpm: { patchedDependencies: { 'ms@2.1.3': 'patches/own.patch' } } }, 'patches/ms.patch': 'diff --git a/a b/a\n', 'patches/own.patch': 'diff --git a/b b/b\n' }
  await t.assert.rejects(load({ vfs: project(both) }), /the patches differ: .* patches\/own\.patch" in the settings/u)
  const hash = createHash('sha256').update(both['patches/ms.patch']).digest('hex')
  await t.assert.rejects(load({ vfs: project(both), packageManagerVersion: '11.28.2' }), new RegExp(`the patches differ: .* "${hash}" in the settings`, 'u'))
})

test('pnpm: refuses what is no lockfile for the project, naming the file', async (t) => {
  await t.assert.rejects(load({ vfs: project({ 'package.json': { name: 'p', version: '1.0.0' } }) }), /^Error: no pnpm-lock\.yaml found in \/ or any parent directory/u)
  const deeper = await load({ vfs: project({ 'p/package.json': { name: 'p', version: '1.0.0' }, 'p/pnpm-lock.yaml': lockfile('.') }), cwd: '/p' })
  t.assert.equal(deeper.root, '/p', 'the lockfile need not be at the root of the Vfs')
  t.assert.equal(deeper.host.stat('/p/node_modules/.pnpm').isDirectory(), true)
  await t.assert.rejects(load({ vfs: project({ 'package.json': { name: 'p', version: '1.0.0' }, 'pnpm-lock.yaml': "lockfileVersion: '6.0'\n" }) }), (err) => err.message.startsWith('pnpm-lock.yaml: lockfileVersion: unsupported version') && err.cause?.name === 'LockfileError')
  // pnpm 11's env document, with nothing installed yet.
  const env = ['---', "lockfileVersion: '9.0'", 'importers:', '  .:', '    configDependencies: {}', '---', ''].join('\n')
  await t.assert.rejects(load({ vfs: project({ 'package.json': { name: 'p', version: '1.0.0' }, 'pnpm-lock.yaml': env }) }), /^DeptreeError: pnpm-lock\.yaml: it holds the env document pnpm 11 writes alone/u)
  // The project cwd is in has to be one the lockfile installs.
  const nested = project({ 'package.json': { name: 'outer', version: '1.0.0' }, 'pnpm-lock.yaml': lockfile('.'), 'nested/package.json': { name: 'nested', version: '1.0.0' }, 'nested/src/a.js': '' })
  await t.assert.rejects(load({ vfs: nested, cwd: '/nested/src' }), (err) => err.message === "/pnpm-lock.yaml does not install /nested: it is none of the lockfile's projects")
  await t.assert.rejects(load({ vfs: new Map() }), /^TypeError: loadNodeModules: vfs must be a @preventive\/vfs Vfs holding the project/u)
})

test('pnpm: links a directory a `link:` override names, and installs one a `file:` override names', async (t) => {
  const link = { 'package.json': { name: 'p', version: '1.0.0', dependencies: { foo: '^1.0.0' }, pnpm: { overrides: { foo: 'link:./vendor/foo' } } }, 'pnpm-lock.yaml': overrideLockfile('link:./vendor/foo', 'link:vendor/foo') }
  await t.assert.rejects(load({ vfs: project(link) }), /overrides\["foo"\]: "vendor\/foo" is not in the project given/u)
  const foo = { 'vendor/foo/package.json': { name: 'foo', version: '1.0.0', main: 'index.js' }, 'vendor/foo/index.js': 'module.exports = 1\n', 'vendor/foo/node_modules/x/i.js': '' }
  t.assert.equal((await load({ vfs: project({ ...link, ...foo }) })).vfs.readlink('/node_modules/foo'), '../vendor/foo')
  const file = { ...link, ...foo, 'package.json': { ...link['package.json'], pnpm: { overrides: { foo: 'file:./vendor/foo' } } }, 'pnpm-lock.yaml': FILE_OVERRIDE }
  const { vfs } = await load({ vfs: project(file) })
  t.assert.deepStrictEqual(vfs.readdir('/node_modules/.pnpm/foo@file+vendor+foo/node_modules/foo'), ['index.js', 'package.json'], 'its node_modules left out, as pnpm leaves it out')
  t.assert.deepStrictEqual(vfs.readdir('/'), ['node_modules'], 'the tree alone')
})

// A project whose root depends on vendor/prod, and on vendor/devonly as a devDependency, each by
// `link:`; and on the ms of `more`'s lockfile lines, where given.
const devProject = (config, { manifest = {}, importer = [], more = [] } = {}) => project({
  'package.json': { name: 'p', version: '1.0.0', dependencies: { prod: 'link:vendor/prod' }, devDependencies: { devonly: 'link:vendor/devonly', ...manifest } },
  'pnpm-lock.yaml': ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'importers:', '', '  .:', '    dependencies:', '      prod:', '        specifier: link:vendor/prod', '        version: link:vendor/prod', '    devDependencies:', '      devonly:', '        specifier: link:vendor/devonly', '        version: link:vendor/devonly', ...importer, '', ...more].join('\n'),
  'vendor/prod/package.json': { name: 'prod', version: '1.0.0' },
  'vendor/prod/index.js': 'module.exports = 1\n',
  'vendor/devonly/package.json': { name: 'devonly', version: '1.0.0' },
  'vendor/devonly/index.js': 'module.exports = 2\n',
  'index.js': "module.exports = require('prod')\n",
  ...config === undefined ? {} : { 'stasis.config.json': config },
})

test("pnpm: leaves out what devDependencies alone reach where stasis.config.json's installDevDependencies is false, as pnpm install --prod does", async (t) => {
  const configs = [undefined, {}, { installDevDependencies: true }]
  const trees = await Promise.all(configs.map((config) => load({ vfs: devProject(config) })))
  for (const [i, { vfs }] of trees.entries()) t.assert.deepStrictEqual(vfs.readdir('/node_modules'), ['.pnpm', 'devonly', 'prod'], JSON.stringify(configs[i]))
  const production = devProject({ installDevDependencies: false })
  const tree = await load({ vfs: production })
  t.assert.deepStrictEqual(tree.vfs.readdir('/node_modules'), ['.pnpm', 'prod'])
  t.assert.equal(tree.host.resolve('/index.js', 'prod'), '/vendor/prod/index.js')
  t.assert.throws(() => tree.host.resolve('/index.js', 'devonly'), { code: 'MODULE_NOT_FOUND' })
  // The stasis.config.json of cwd, as buildVfsBundle reads it: another directory's says nothing.
  t.assert.deepStrictEqual((await load({ vfs: write(devProject(undefined), { 'src/stasis.config.json': { installDevDependencies: false } }) })).vfs.readdir('/node_modules'), ['.pnpm', 'devonly', 'prod'])
  t.assert.deepStrictEqual((await load({ vfs: write(devProject(undefined), { 'src/stasis.config.json': { installDevDependencies: false } }), cwd: '/src' })).vfs.readdir('/node_modules'), ['.pnpm', 'prod'])

  // buildVfsBundle lays out the same tree, lazily too: a devDependency's tarball is never fetched,
  // so one that would not match the lockfile is never refused.
  const bogus = `sha512-${'A'.repeat(86)}==`
  const ms = { manifest: { ms: '2.1.3' }, importer: ['      ms:', '        specifier: 2.1.3', '        version: 2.1.3'], more: ['packages:', '', '  ms@2.1.3:', `    resolution: {integrity: ${bogus}}`, '', 'snapshots:', '', '  ms@2.1.3: {}', ''] }
  const builts = await Promise.all([false, true].map((lazy) => build({ vfs: devProject({ installDevDependencies: false }, ms), entries: ['index.js'], lazy })))
  for (const [lazy, built] of builts.entries()) {
    t.assert.deepStrictEqual([...built.bundle.sources.keys()], ['index.js', 'vendor/prod/index.js'])
    t.assert.deepStrictEqual({ installed: built.stats.installed, links: built.stats.links, tarballs: built.stats.tarballs }, { installed: 0, links: 1, tarballs: 0 }, `lazy: ${Boolean(lazy)}`)
  }
  t.assert.deepStrictEqual((await build({ vfs: devProject(undefined, ms), entries: ['index.js'], lazy: true })).stats.installed, 1, 'which a tree with devDependencies installs')

  // Anything but a boolean is refused before anything is fetched.
  await Promise.all(['false', 0, null].flatMap((installDevDependencies) => {
    const message = `stasis.config.json: installDevDependencies must be true or false, got ${JSON.stringify(installDevDependencies)}`
    const refused = (err) => err instanceof TypeError && err.message === message
    return [t.assert.rejects(load({ vfs: devProject({ installDevDependencies }, ms) }), refused), t.assert.rejects(build({ vfs: devProject({ installDevDependencies }, ms), entries: ['index.js'] }), refused)]
  }))
})

test("pnpm: stasis.config.json's production lays out a production install unless installDevDependencies is true, and builds with __DEV__ defined as false and process.env.NODE_ENV as \"production\"", async (t) => {
  // Reaching devonly unless built for production, by either name.
  const app = (config) => write(devProject(config), { 'index.js': "if (__DEV__ || process.env.NODE_ENV !== 'production') require('devonly')\nmodule.exports = require('prod')\n" })
  const layouts = [[{ production: true }, ['.pnpm', 'prod']], [{ production: true, installDevDependencies: true }, ['.pnpm', 'devonly', 'prod']], [{ production: false }, ['.pnpm', 'devonly', 'prod']], [{ production: true, installDevDependencies: false }, ['.pnpm', 'prod']]]
  const trees = await Promise.all(layouts.map(([config]) => load({ vfs: app(config) })))
  for (const [i, { vfs }] of trees.entries()) t.assert.deepStrictEqual(vfs.readdir('/node_modules'), layouts[i][1], JSON.stringify(layouts[i][0]))

  const sources = async (config, options = {}) => [...(await build({ vfs: app(config), ...options })).bundle.sources.keys()]
  // Its define leaves out the branch the production install has no devonly for, named in the config's entries or not.
  t.assert.deepStrictEqual(await sources({ production: true }, { entries: ['index.js'] }), ['index.js', 'vendor/prod/index.js'])
  t.assert.deepStrictEqual(await sources({ production: true, entries: { 'index.js': {} } }), ['index.js', 'vendor/prod/index.js'])
  t.assert.deepStrictEqual(await sources({ production: true, installDevDependencies: true }, { entries: ['index.js'] }), ['index.js', 'vendor/prod/index.js'])
  // A define of either name replaces that one, the config's, an entry's or one given: the build then reaches devonly.
  const withDev = ['index.js', 'vendor/devonly/index.js', 'vendor/prod/index.js']
  for (const dev of ['process.env.NODE_ENV="development"', '__DEV__=true']) {
    const [key, value] = dev.split('=')
    // eslint-disable-next-line no-await-in-loop -- one build at a time
    t.assert.deepStrictEqual(await sources({ production: true, installDevDependencies: true, define: dev }, { entries: ['index.js'] }), withDev, dev)
    // eslint-disable-next-line no-await-in-loop -- one build at a time
    t.assert.deepStrictEqual(await sources({ production: true, installDevDependencies: true, entries: { 'index.js': { define: dev } } }), withDev, dev)
    // eslint-disable-next-line no-await-in-loop -- one build at a time
    t.assert.deepStrictEqual(await sources({ production: true, installDevDependencies: true }, { entries: ['index.js'], define: { [key]: JSON.parse(value) } }), withDev, dev)
  }
  // A define given is held to the config's as each would build, beneath production's.
  t.assert.deepStrictEqual(await sources({ production: true, define: 'LEVEL=2' }, { entries: ['index.js'], define: { LEVEL: 2 } }), ['index.js', 'vendor/prod/index.js'])
  t.assert.deepStrictEqual(await sources({ production: true, entries: { 'index.js': {} } }, { define: { __DEV__: false } }), ['index.js', 'vendor/prod/index.js'])
  await t.assert.rejects(build({ vfs: app({ production: true, entries: { 'index.js': {} } }), define: { __DEV__: true } }),
    (err) => err.message === 'buildVfsBundle: --define=__DEV__=true is given, but stasis.config.json\'s entries build "index.js" with --define=__DEV__=false --define=process.env.NODE_ENV="production"')

  const refused = (err) => err instanceof TypeError && err.message === 'stasis.config.json: production must be true or false, got "yes"'
  await Promise.all([t.assert.rejects(load({ vfs: app({ production: 'yes' }) }), refused), t.assert.rejects(build({ vfs: app({ production: 'yes' }), entries: ['index.js'] }), refused)])
})

test('buildVfsBundle checks its entries first, reads no EXODUS_STASIS_* setting and keeps no State', async (t) => {
  const bogus = `sha512-${'A'.repeat(86)}==`
  const files = {
    'package.json': { name: 'p', version: '1.0.0', dependencies: { ms: '2.1.3' } },
    'pnpm-lock.yaml': ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'importers:', '', '  .:', '    dependencies:', '      ms:', '        specifier: 2.1.3', '        version: 2.1.3', '', 'packages:', '', '  ms@2.1.3:', `    resolution: {integrity: ${bogus}}`, '', 'snapshots:', '', '  ms@2.1.3: {}', ''].join('\n'),
  }
  // Refused before the tree, whose tarball would not match, is laid out; for a project under a
  // node_modules directory too.
  await t.assert.rejects(build({ vfs: project(files), entries: ['src/typo.js'] }), /^Error: entry not found: \/src\/typo\.js/u)
  const vendored = project(Object.fromEntries(Object.entries(files).map(([rel, text]) => [`vendor/node_modules/app/${rel}`, text])))
  await t.assert.rejects(build({ vfs: vendored, cwd: '/vendor/node_modules/app', entries: ['src/typo.js'] }), /^Error: entry not found: \/vendor\/node_modules\/app\/src\/typo\.js/u)
  await t.assert.rejects(build({ vfs: project({ ...files, 'src/a.js': '' }), entries: ['src/a.js'], repo: { github: 'ExodusOSS/stasis', commit: 'abc' } }), /invalid bundle repo\.commit: "abc"/u)

  // A bundleFile the project's stasis.config.json names is no write target of a build, which writes
  // nothing; and no `env` a caller passes brings EXODUS_STASIS_* back.
  const vfs = project({ 'package.json': { name: 'p', version: '1.0.0' }, 'pnpm-lock.yaml': lockfile('.'), 'stasis.config.json': { bundleFile: 'out.br' }, 'src/a.js': 'module.exports = 1\n', 'src/b.js': 'module.exports = 2\n' })
  const states = globalThis[Symbol.for('@exodus/stasis-core/states')]?.size ?? 0
  const env = process.env.EXODUS_STASIS_BUNDLE
  process.env.EXODUS_STASIS_BUNDLE = 'add'
  try {
    t.assert.deepStrictEqual([...(await build({ vfs, entries: ['src/a.js'] })).bundle.entries], ['src/a.js'])
    t.assert.deepStrictEqual([...(await build({ vfs, entries: ['src/b.js'] })).bundle.entries], ['src/b.js'], 'one project Vfs, built from twice')
    t.assert.deepStrictEqual([...(await build({ vfs, entries: ['src/a.js'], env: undefined })).bundle.entries], ['src/a.js'])
    t.assert.deepStrictEqual([...(await build({ vfs, entries: ['src/a.js'], env: process.env })).bundle.entries], ['src/a.js'])
  } finally {
    if (env === undefined) delete process.env.EXODUS_STASIS_BUNDLE
    else process.env.EXODUS_STASIS_BUNDLE = env
  }
  t.assert.equal(globalThis[Symbol.for('@exodus/stasis-core/states')]?.size ?? 0, states)
})

test('buildVfsBundle builds from a cwd named through a link, and for a project under a node_modules directory', async (t) => {
  const files = { 'p/package.json': { name: 'p', version: '1.0.0' }, 'p/pnpm-lock.yaml': lockfile('.'), 'p/src/a.js': 'module.exports = 1\n' }
  const aliased = project(files)
  aliased.symlink('p', '/alias')
  t.assert.deepStrictEqual([...(await build({ vfs: aliased, cwd: '/alias', entries: ['src/a.js'] })).bundle.entries], ['src/a.js'])

  const vendored = project(Object.fromEntries(Object.entries(files).map(([rel, text]) => [rel.replace(/^p\//u, 'vendor/node_modules/app/'), text])))
  write(vendored, { 'vendor/node_modules/other/index.js': '' })
  t.assert.deepStrictEqual([...(await build({ vfs: vendored, cwd: '/vendor/node_modules/app', entries: ['src/a.js'] })).bundle.entries], ['src/a.js'])
  const { host } = await load({ vfs: vendored, cwd: '/vendor/node_modules/app' })
  t.assert.equal(host.stat('/vendor/node_modules/app/src/a.js').isFile(), true)
  t.assert.equal(host.stat('/vendor/node_modules/other/index.js'), null, 'what else that node_modules holds is above the root')
  t.assert.deepStrictEqual(host.readdir('/vendor/node_modules').map((d) => d.name), ['app'])
})

test('buildVfsBundle refuses, and never hangs on, a file with no package.json naming a package up to the root of the Vfs', { timeout: 30_000 }, async (t) => {
  const vfs = project({ 'package.json': { type: 'commonjs' }, 'pnpm-lock.yaml': lockfile('.'), 'src/a.js': 'module.exports = 1\n' })
  await t.assert.rejects(build({ vfs, entries: ['src/a.js'] }), /No package\.json with a name found for/u)
})

test('buildVfsBundle reads every package.json past a byte order mark, as Node does', async (t) => {
  const bom = (value) => `\uFEFF${JSON.stringify(value)}\n`
  const pinned = project({ 'package.json': bom({ name: 'p', version: '1.0.0', packageManager: 'pnpm@11.28.2' }), 'pnpm-lock.yaml': lockfile('.'), 'src/a.js': 'module.exports = 1\n' })
  t.assert.equal((await load({ vfs: pinned })).packageManagerVersion, '11.28.2', 'the pin')
  const marked = project({ 'package.json': { name: 'p', version: '1.0.0' }, 'pnpm-lock.yaml': lockfile('.'), 'src/package.json': bom({ type: 'module' }), 'src/a.js': 'export default 1\n' })
  t.assert.deepStrictEqual([...(await build({ vfs: marked, entries: ['src/a.js'] })).bundle.formats], [['src/a.js', 'module']], 'a `type` marker')
  const workspace = project({
    'package.json': { name: 'p', version: '1.0.0', dependencies: { w: 'workspace:*' } },
    'pnpm-workspace.yaml': 'packages:\n  - w\n',
    'pnpm-lock.yaml': ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'importers:', '', '  .:', '    dependencies:', '      w:', '        specifier: workspace:*', '        version: link:w', '', '  w: {}', ''].join('\n'),
    'w/package.json': bom({ name: 'w', version: '1.0.0', main: 'i.js' }),
    'w/i.js': 'module.exports = 2\n',
    'src/a.js': "require('w')\n",
  })
  t.assert.deepStrictEqual([...(await build({ vfs: workspace, entries: ['src/a.js'] })).bundle.sources.keys()], ['src/a.js', 'w/i.js'], 'a package State buckets')
})

test('buildVfsBundle walks up past a `type` marker to a package.json, refusing one that is no JSON object', async (t) => {
  const files = { 'package.json': { name: 'p', version: '1.0.0' }, 'pnpm-lock.yaml': lockfile('.'), 'src/sub/package.json': { type: 'module' }, 'src/sub/a.js': 'export default 1\n' }
  await t.assert.rejects(build({ vfs: project({ ...files, 'src/package.json': 'null\n' }), entries: ['src/sub/a.js'] }), (err) => err.code === 'ERR_INVALID_PACKAGE_CONFIG' && err.message.includes('/src/package.json'))
  const built = await build({ vfs: project({ ...files, 'src/package.json/x': '' }), entries: ['src/sub/a.js'] })
  t.assert.deepStrictEqual([...built.bundle.modules].map(([dir, { name }]) => [dir, name]), [['.', 'p']], 'a directory named package.json is passed over')
})

test('buildVfsBundle puts `repo` on the Bundle, never on its lockfile, over what it detects', async (t) => {
  const vfs = project({ 'package.json': { name: 'p', version: '1.0.0' }, 'pnpm-lock.yaml': lockfile('.'), 'src/a.js': 'module.exports = 1\n' })
  const repo = { commit: 'a'.repeat(40), directory: 'packages/p', github: 'ExodusOSS/stasis' }
  const built = await build({ vfs, entries: ['src/a.js'], repo })
  t.assert.deepStrictEqual({ ...built.bundle.repo }, { github: 'ExodusOSS/stasis', directory: 'packages/p', commit: 'a'.repeat(40) })
  t.assert.deepStrictEqual(JSON.parse(built.bundle.serialize()).repo, { ...built.bundle.repo })
  t.assert.doesNotMatch(built.lockfile.serialize(), /ExodusOSS/u)
  t.assert.deepStrictEqual({ ...built.bundle.reason }, { bundle: ['src/a.js'] })
  const resolved = await build({ vfs, entries: ['src/a.js'], mainFields: ['main'], repo })
  t.assert.deepStrictEqual(resolved.bundle.repo, built.bundle.repo, 'with mainFields too')
  t.assert.equal((await build({ vfs, entries: ['src/a.js'] })).bundle.repo, undefined)

  // Detected in the Vfs, as `stasis bundle` detects it on disk, under what is given.
  const declared = project({ 'package.json': { name: 'p', version: '1.0.0', repository: 'github:ExodusOSS/stasis' }, 'pnpm-lock.yaml': lockfile('.'), 'src/a.js': 'module.exports = 1\n' })
  t.assert.deepStrictEqual({ ...(await build({ vfs: declared, entries: ['src/a.js'] })).bundle.repo }, { github: 'ExodusOSS/stasis' }, 'a manifest places it nowhere')
  t.assert.deepStrictEqual({ ...(await build({ vfs: declared, entries: ['src/a.js'], mainFields: ['main'] })).bundle.repo }, { github: 'ExodusOSS/stasis' })
  t.assert.deepStrictEqual((await build({ vfs: declared, entries: ['src/a.js'], repo })).bundle.repo, built.bundle.repo)
})

test('buildVfsBundle resolves mainFields and metro from where a pnpm-installed package really lies, as Node does', async (t) => {
  // dep is linked into node_modules from .pnpm, beside a link to its own dependency sib, which it
  // finds only from its real path there: the top-level link's directory holds no sib. (Both are
  // directories `file:` overrides name, so nothing is fetched.)
  const files = {
    'package.json': { name: 'p', version: '1.0.0', dependencies: { dep: '^1.0.0' }, pnpm: { overrides: { dep: 'file:./vendor/dep', sib: 'file:./vendor/sib' } } },
    'pnpm-lock.yaml': ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'overrides:', '  dep: file:./vendor/dep', '  sib: file:./vendor/sib', '', 'importers:', '', '  .:', '    dependencies:', '      dep:', '        specifier: file:vendor/dep', '        version: file:vendor/dep', '', 'packages:', '', '  dep@file:vendor/dep:', '    resolution: {directory: vendor/dep, type: directory}', '', '  sib@file:vendor/sib:', '    resolution: {directory: vendor/sib, type: directory}', '', 'snapshots:', '', '  dep@file:vendor/dep:', '    dependencies:', '      sib: file:vendor/sib', '', '  sib@file:vendor/sib: {}', ''].join('\n'),
    'vendor/dep/package.json': { name: 'dep', version: '1.0.0', main: './index.js', browser: { './index.js': './browser.js' }, dependencies: { sib: '^2.0.0' } },
    'vendor/dep/index.js': "module.exports = require('sib')\n",
    'vendor/dep/browser.js': "module.exports = require('sib')\n",
    'vendor/sib/package.json': { name: 'sib', version: '2.0.0', main: './index.js' },
    'vendor/sib/index.js': "module.exports = 'sib'\n",
    'src/a.js': "require('dep')\n",
  }
  const dep = 'node_modules/.pnpm/dep@file+vendor+dep/node_modules/dep'
  const sib = 'node_modules/.pnpm/sib@file+vendor+sib/node_modules/sib'
  const { vfs: tree } = await load({ vfs: project(files) })
  t.assert.equal(tree.readlink('/node_modules/dep'), '.pnpm/dep@file+vendor+dep/node_modules/dep')
  t.assert.equal(tree.isDirectory('/node_modules/sib'), false, 'sib is no top-level dependency')
  const [node, fields, metro] = await Promise.all([{}, { mainFields: ['browser', 'main'] }, { metro: true, platforms: ['ios', 'android'] }]
    .map((options) => build({ vfs: project(files), entries: ['src/a.js'], ...options })))
  const imports = ({ bundle }) => Object.fromEntries([...bundle.imports.get('*')].map(([parent, specs]) => [parent, Object.fromEntries(specs)]))
  t.assert.deepStrictEqual(imports(node), { 'src/a.js': { dep: `${dep}/index.js` }, [`${dep}/index.js`]: { sib: `${sib}/index.js` } })
  for (const built of [fields, metro]) {
    t.assert.deepStrictEqual(imports(built), { 'src/a.js': { dep: `${dep}/browser.js` }, [`${dep}/browser.js`]: { sib: `${sib}/index.js` } })
  }
  // Keyed alike, as the bundlers key them.
  for (const { bundle } of [node, fields, metro]) t.assert.deepStrictEqual([...bundle.modules.keys()].filter((dir) => dir !== '.').toSorted(), [dep, sib])
})

test('buildVfsBundle with metro carries the native surface of a workspace package pnpm links into node_modules', async (t) => {
  // w is reached by its real path, w/, out of node_modules, but it's linked there: a dependency.
  const files = {
    'package.json': { name: 'p', version: '1.0.0', dependencies: { w: 'workspace:*' } },
    'pnpm-workspace.yaml': 'packages:\n  - w\n',
    'pnpm-lock.yaml': ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'importers:', '', '  .:', '    dependencies:', '      w:', '        specifier: workspace:*', '        version: link:w', '', '  w: {}', ''].join('\n'),
    'w/package.json': { name: 'w', version: '1.0.0', main: 'i.js' },
    'w/i.js': 'module.exports = 2\n',
    'w/android/build.gradle': '// gradle\n',
    'src/a.js': "require('w')\n",
  }
  const { bundle } = await build({ vfs: project(files), entries: ['src/a.js'], metro: true, platforms: ['android'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/a.js', 'w/android/build.gradle', 'w/i.js', 'w/package.json'])
})
