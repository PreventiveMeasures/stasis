import { test } from 'node:test'

import { buildVfsBundle, loadNodeModules } from '../stasis/src/vfs-bundle.js'
import { lockfileRoot, vfsHost } from '../stasis/src/vfs-bundle/tree.js'
import { BOGUS, npmLock, registryProject } from './lockfiles.helper.js'
import { vfsOf } from './vfs.helper.js'

// @exodus/stasis/vfs-bundle with npm, over a project held in a Vfs, which @preventive/deptree reads the
// package-lock.json, the package.json of the root and of every workspace, and the .npmrc from. No lockfile here has a
// registry package to fetch.

const load = (files, options) => loadNodeModules({ vfs: vfsOf(files), packageManager: 'npm', ...options })
const layout = ({ root, projects }) => [root, [...projects]]
// The directory whose package-lock.json installs `cwd`.
const rootOf = (files, cwd, os) => lockfileRoot(vfsHost(vfsOf(files)), 'npm', cwd, os)

const pkg = (name, more) => ({ name, version: '1.0.0', ...more })
const ROOT = { 'package.json': pkg('p'), 'package-lock.json': npmLock(pkg('p')) }

// A root of the `workspaces` declared, and its lockfile, linking each package at `packages`, a directory -> its entry.
const workspaceRoot = (workspaces, packages) => ({
  'package.json': pkg('root', { private: true, workspaces }),
  'package-lock.json': npmLock(pkg('root', { workspaces: workspaces.packages ?? workspaces }), {
    ...Object.fromEntries(Object.keys(packages).map((dir) => [`node_modules/${dir.split('/').at(-1)}`, { resolved: dir, link: true }])),
    ...packages,
  }),
})

test('npm: lays out, into a Vfs of its own, the package-lock.json of cwd or the nearest parent, with npm 11.21.0 unless another is given', async (t) => {
  const vfs = vfsOf({ ...ROOT, 'src/deep/a.js': '' })
  const tree = await loadNodeModules({ vfs, packageManager: 'npm', cwd: '/src/deep' })
  t.assert.deepStrictEqual([tree.packageManager, tree.packageManagerVersion, ...layout(tree)], ['npm', '11.21.0', '/', ['.']])
  t.assert.equal(vfs.isDirectory('/node_modules'), false, 'the project\'s Vfs is only read')
  t.assert.equal(tree.host.stat('/src/deep/a.js').isFile(), true)
  // npm reads no packageManager, so one naming another npm changes nothing.
  t.assert.equal((await load({ ...ROOT, 'package.json': pkg('p', { packageManager: 'npm@10.9.4' }) })).packageManagerVersion, '11.21.0')
  t.assert.equal((await load(ROOT, { packageManagerVersion: '10.9.4' })).packageManagerVersion, '10.9.4')
  // Node 24.14.0's own npm, 11.9.0, is not one deptree reproduces, nor is npm 12.
  await t.assert.rejects(load(ROOT, { packageManagerVersion: '11.9.0' }), /host\.npm: npm "11\.9\.0" is not supported: only 10\.9\.3 to 10\.9\.9, and 11\.11\.1 to 11\.21\.0$/u)
  await t.assert.rejects(load(ROOT, { packageManagerVersion: '12.2.0' }), /host\.npm: npm "12\.2\.0" is not supported/u)
})

test('npm: links each workspace, and cwd may be in any of them', async (t) => {
  const files = {
    ...workspaceRoot(['packages/*'], { 'packages/a': { version: '1.0.0' }, 'packages/b': { version: '1.0.0', dependencies: { a: '1.0.0' } } }),
    'packages/a/package.json': pkg('a'),
    'packages/a/index.js': 'module.exports = 1\n',
    'packages/b/package.json': pkg('b', { dependencies: { a: '1.0.0' } }),
    'packages/b/index.js': 'require("a")\n',
  }
  const tree = await load(files, { cwd: '/packages/b' })
  t.assert.deepStrictEqual([...tree.projects], ['.', 'packages/a', 'packages/b'])
  t.assert.equal(tree.vfs.readlink('/node_modules/a'), '../packages/a')
  t.assert.equal(tree.host.resolve('/packages/b/index.js', 'a'), '/packages/a/index.js')
  // Below a package.json that is only a `type` marker, still the root's; a package of its own, not.
  t.assert.deepStrictEqual([...(await load({ ...files, 'src/package.json': { type: 'module' } }, { cwd: '/src' })).projects], ['.', 'packages/a', 'packages/b'])
  await t.assert.rejects(load({ ...files, 'tools/package.json': pkg('tools') }, { cwd: '/tools' }), { message: "/package-lock.json does not install /tools: it is none of the lockfile's projects" })
  // A workspace is installed from the root that declares it, whatever package-lock.json is nearer; a package that is no
  // workspace, from its own.
  t.assert.equal((await load({ ...files, 'packages/b/package-lock.json': npmLock(pkg('b')) }, { cwd: '/packages/b' })).root, '/')
  t.assert.deepStrictEqual(layout(await load({ ...files, 'website/package.json': pkg('website'), 'website/package-lock.json': npmLock(pkg('website')) }, { cwd: '/website' })), ['/website', ['.']])
})

test('npm: installs a package from the first directory above whose workspaces take it, as npm finds its prefix', async (t) => {
  // packages/a is a workspace of the root and declares workspaces of its own, as npm 11.21.0 locks it.
  const files = {
    ...workspaceRoot(['packages/*'], { 'packages/a': { version: '1.0.0', workspaces: ['examples/*'] } }),
    'packages/a/package.json': pkg('a', { workspaces: ['examples/*'] }),
    'packages/a/src/index.js': '',
    'packages/a/examples/e/package.json': pkg('e'),
  }
  // From a's code: the root, whose workspaces take a, not a for declaring some.
  const tree = await load(files, { cwd: '/packages/a/src' })
  t.assert.deepStrictEqual(layout(tree), ['/', ['.', 'packages/a']])
  t.assert.equal(tree.vfs.readlink('/node_modules/a'), '../packages/a')
  // From e: a, the first above whose workspaces take e, as `npm prefix` says there.
  t.assert.equal(rootOf(files, '/packages/a/examples/e'), null, 'a holds no package-lock.json')
  await t.assert.rejects(load(files, { cwd: '/packages/a/examples/e' }), /^Error: no package-lock\.json found in \/packages\/a, where \/packages\/a\/examples\/e is installed from$/u)
})

test('npm: takes a package.json with no name for a package where a workspace root takes it, as npm names it by its directory', async (t) => {
  // As npm 11.21.0 locks it, and as `npm prefix` says in b and below it: the root, not b's own package-lock.json; b is
  // no `type` marker.
  const files = {
    ...workspaceRoot(['packages/*'], { 'packages/b': { version: '1.0.0' } }),
    'packages/b/package.json': { version: '1.0.0' },
    'packages/b/package-lock.json': npmLock(pkg('b')),
    'packages/b/src/index.js': '',
  }
  for (const cwd of ['/packages/b', '/packages/b/src']) t.assert.equal(rootOf(files, cwd), '/', cwd)
  const tree = await load(files, { cwd: '/packages/b/src' })
  t.assert.deepStrictEqual(layout(tree), ['/', ['.', 'packages/b']])
  t.assert.equal(tree.vfs.readlink('/node_modules/b'), '../packages/b')
})

test('npm: fails, as npm does, past a package declaring workspaces that are no globs, and takes a falsy declaration for none', (t) => {
  // e is a workspace of the root, which npm 11.21.0's prefix walk reaches past mid -- unless mid's declaration fails it.
  const root = (workspaces) => rootOf({
    ...workspaceRoot(['mid/e'], {}),
    'mid/package.json': pkg('mid', { workspaces }),
    'mid/e/package.json': pkg('e'),
  }, '/mid/e')
  for (const workspaces of [null, false, 0, '', [], { packages: ['x'], nohoist: ['y'] }]) t.assert.equal(root(workspaces), '/', JSON.stringify(workspaces))
  for (const workspaces of ['e', true, {}, { packages: 'e' }, [1]]) t.assert.throws(() => root(workspaces), { message: '/mid/package.json: workspaces: expected a sequence of globs' }, JSON.stringify(workspaces))
})

test('npm: reads the nearest package-lock.json beside a package.json, as npm finds its prefix', async (t) => {
  // A package-lock.json in a directory holding no package.json is none npm reads: as `npm prefix` says there, it
  // installs from the package above.
  const below = { 'package.json': ROOT['package.json'], 'src/package-lock.json': npmLock({ name: 'other', version: '2.0.0' }), 'src/a.js': '' }
  const files = { ...below, ...ROOT }
  t.assert.equal(rootOf(files, '/src'), '/')
  t.assert.deepStrictEqual(layout(await load(files, { cwd: '/src' })), ['/', ['.']])
  await t.assert.rejects(load(below, { cwd: '/src' }), /^Error: no package-lock\.json found in \/src or any parent directory$/u)
  // One beside a `type` marker is, as npm takes the marker's directory for its prefix.
  t.assert.equal(rootOf({ ...files, 'src/package.json': { type: 'module' } }, '/src'), '/src')
})

test('npm: takes a root declaring its workspaces as yarn does, `{ packages: [...] }`, as npm does', (t) => {
  const files = {
    ...workspaceRoot({ packages: ['packages/*'] }, { 'packages/b': { version: '1.0.0' } }),
    'packages/b/package.json': pkg('b'),
    'packages/b/package-lock.json': npmLock(pkg('b')),
  }
  t.assert.equal(rootOf(files, '/packages/b'), '/', 'not the package-lock.json b holds')
})

test('npm: takes a workspace root for the os given, whose glob matches as npm\'s does there', async (t) => {
  // On macOS npm's glob takes `Packages/*` for packages/b, whatever the case: b is a workspace there, installed from the
  // root whatever package-lock.json it holds.
  const files = {
    ...workspaceRoot(['Packages/*'], { 'packages/b': { version: '1.0.0' } }),
    'packages/b/package.json': pkg('b'),
    'packages/b/package-lock.json': npmLock(pkg('b')),
    'packages/b/index.js': '',
  }
  t.assert.equal(rootOf(files, '/packages/b', 'darwin'), '/')
  // There the root's package-lock.json is read, not b's own -- which deptree's lockfile reader, matching the root's
  // workspaces by case, refuses.
  await t.assert.rejects(load(files, { cwd: '/packages/b', os: 'darwin' }), /^Error: \/package-lock\.json: packages\["node_modules\/b"\]: nothing installed leads to it/u)
  // On Linux the glob takes no workspace: b is installed from its own package-lock.json.
  t.assert.equal(rootOf(files, '/packages/b', 'linux'), '/packages/b')
  t.assert.deepStrictEqual(layout(await load(files, { cwd: '/packages/b', os: 'linux' })), ['/packages/b', ['.']])
})

test('npm: refuses, naming the file, what it cannot reproduce', async (t) => {
  const { 'package-lock.json': lock, ...unlocked } = ROOT
  await t.assert.rejects(load(unlocked), /^Error: no package-lock\.json found in \/ or any parent directory/u)
  await t.assert.rejects(load({ ...unlocked, 'yarn.lock': '# yarn lockfile v1\n' }), /^Error: no package-lock\.json found/u, 'packageManager says which lockfile is read')
  await t.assert.rejects(load({ ...ROOT, 'package-lock.json': JSON.stringify(JSON.parse(lock)) }), (err) => err.message.startsWith('/package-lock.json: expected "{" alone on the first line') && err.cause?.name === 'LockfileError')
  await t.assert.rejects(load({ ...ROOT, 'package.json': pkg('p', { dependencies: { ms: '2.1.3' } }) }), /manifests\["\."\]: asks for "ms" as prod "2\.1\.3", and the lockfile as nothing, which npm ci refuses or resolves again$/u)
  await t.assert.rejects(load({ ...ROOT, 'npm-shrinkwrap.json': lock }), /npm-shrinkwrap\.json: an npm-shrinkwrap\.json, which npm reads in place of package-lock\.json, is not supported$/u)
  await t.assert.rejects(load({ ...ROOT, '.npmrc': 'omit=dev\n' }), /\.npmrc:1: "omit" is a setting not supported here: it may change what npm installs$/u)
})

test("npm: leaves out what devDependencies alone reach where stasis.config.json's installDevDependencies is false, as npm ci --omit=dev does", async (t) => {
  // The devDependency is refused wherever it is fetched.
  const files = (config) => ({ ...registryProject('npm', [{ name: 'ms', version: '2.1.3', integrity: BOGUS, dev: true }]), 'index.js': 'module.exports = 1\n', 'stasis.config.json': config })
  const build = (config, lazy) => buildVfsBundle({ vfs: vfsOf(files(config)), entries: ['index.js'], lazy })
  const without = { installDevDependencies: false }
  const tree = await load(files(without))
  t.assert.equal(tree.vfs.isDirectory('/node_modules/ms'), false)
  t.assert.deepStrictEqual([tree.installed, tree.stats.installed, tree.stats.tarballs], [[], 0, 0])
  await Promise.all([false, true].map(async (lazy) => {
    const { packageManager, bundle, stats } = await build(without, lazy)
    t.assert.deepStrictEqual([packageManager, [...bundle.sources.keys()], stats.installed, stats.tarballs], ['npm', ['index.js'], 0, 0], `lazy: ${lazy}`)
  }))
  // Laid out lazily, so that nothing is fetched, a tree with devDependencies installs it.
  await Promise.all([undefined, { installDevDependencies: true }].map(async (config) => t.assert.equal((await build(config, true)).stats.installed, 1, JSON.stringify(config))))
  // npm's own setting for it is still refused: it would change what the project's own install does.
  await t.assert.rejects(load({ ...files(without), '.npmrc': 'omit=dev\n' }), /\.npmrc:1: "omit" is a setting not supported here/u)
})

test('npm: builds a JS bundle from the lockfile, detected where it alone installs cwd', async (t) => {
  const vfs = vfsOf({ ...ROOT, 'src/a.js': 'module.exports = 1\n', 'contracts/A.sol': 'pragma solidity ^0.8.0;\n' })
  for (const entry of ['src/a.js', 'contracts/A.sol']) {
    // eslint-disable-next-line no-await-in-loop -- one build at a time
    const { packageManager, bundle } = await buildVfsBundle({ vfs, entries: [entry] })
    t.assert.deepStrictEqual([packageManager, [...bundle.sources.keys()]], ['npm', [entry]])
  }
  await t.assert.rejects(buildVfsBundle({ vfs, packageManager: 'npm', entries: ['a.rs'] }), /^Error: buildVfsBundle: only JS and Solidity bundles are built with npm$/u)
})
