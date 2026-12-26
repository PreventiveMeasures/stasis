import { test } from 'node:test'

import { buildVfsBundle, loadNodeModules } from '../stasis/src/vfs-bundle.js'
import { YARN_LOCK } from './lockfiles.helper.js'
import { vfsOf } from './vfs.helper.js'

// @exodus/stasis/vfs-bundle with yarn 1, over a project held in a Vfs, which @preventive/deptree reads the yarn.lock,
// the package.json of the root and of every workspace, and the .yarnrc and .npmrc from. No lockfile here has a registry
// package to fetch.

const load = (files, options) => loadNodeModules({ vfs: vfsOf(files), packageManager: 'yarn1', ...options })

const pkg = (name, more) => ({ name, version: '1.0.0', ...more })
const ROOT = { 'package.json': pkg('p'), 'yarn.lock': YARN_LOCK }

test('yarn1: lays out, into a Vfs of its own, the yarn.lock of cwd or the nearest parent, as the yarn packageManager pins, yarn 1.22.22 without one', async (t) => {
  const vfs = vfsOf({ ...ROOT, 'src/deep/a.js': '' })
  const tree = await loadNodeModules({ vfs, packageManager: 'yarn1', cwd: '/src/deep' })
  t.assert.deepStrictEqual([tree.packageManager, tree.packageManagerVersion, tree.root, [...tree.projects]], ['yarn1', '1.22.22', '/', ['.']])
  t.assert.deepStrictEqual(tree.vfs.readdir('/'), ['node_modules'])
  t.assert.equal(vfs.isDirectory('/node_modules'), false, 'the project\'s Vfs is only read')
  t.assert.equal(tree.host.stat('/src/deep/a.js').isFile(), true)

  const pinned = (packageManager) => ({ ...ROOT, 'package.json': pkg('p', { packageManager }) })
  t.assert.equal((await load(pinned('yarn@1.22.19'))).packageManagerVersion, '1.22.19')
  t.assert.equal((await load(pinned('yarn@1.22.19'), { packageManagerVersion: '1.22.19' })).packageManagerVersion, '1.22.19')
  await t.assert.rejects(load(pinned('yarn@1.22.19'), { packageManagerVersion: '1.22.22' }), /packageManager: the project is installed by yarn 1\.22\.19, which corepack runs, not 1\.22\.22/u)
  await t.assert.rejects(load(pinned('yarn@4.5.0')), /host\.yarn: yarn "4\.5\.0" is not supported: only yarn 1\.22\.x is/u)
  await t.assert.rejects(load(pinned('pnpm@10.33.4')), /packageManager: "pnpm@10\.33\.4" is not yarn at an exact version/u)
})

test('yarn1: links each workspace, and cwd may be in any of them', async (t) => {
  const files = {
    'package.json': pkg('root', { private: true, workspaces: ['packages/*'] }),
    'yarn.lock': YARN_LOCK,
    'packages/a/package.json': pkg('a'),
    'packages/a/index.js': 'module.exports = 1\n',
    'packages/b/package.json': pkg('b', { dependencies: { a: '1.0.0' } }),
    'packages/b/index.js': 'require("a")\n',
  }
  const tree = await load(files, { cwd: '/packages/b' })
  t.assert.deepStrictEqual([...tree.projects], ['.', 'packages/a', 'packages/b'])
  t.assert.equal(tree.stats.links, 2)
  t.assert.equal(tree.vfs.readlink('/node_modules/a'), '../packages/a')
  t.assert.equal(tree.host.resolve('/packages/b/index.js', 'a'), '/packages/a/index.js')
  // Below a package.json that is only a `type` marker, still the root's; a package of its own, not.
  t.assert.deepStrictEqual([...(await load({ ...files, 'src/package.json': { type: 'module' } }, { cwd: '/src' })).projects], ['.', 'packages/a', 'packages/b'])
  await t.assert.rejects(load({ ...files, 'tools/package.json': pkg('tools') }, { cwd: '/tools' }), { message: "/yarn.lock does not install /tools: it is none of the lockfile's projects" })
  // A workspace is installed from the root that declares it, whatever yarn.lock is nearer; a package that is no
  // workspace, from its own.
  t.assert.equal((await load({ ...files, 'packages/b/yarn.lock': YARN_LOCK }, { cwd: '/packages/b' })).root, '/')
  const website = await load({ ...files, 'website/package.json': pkg('website'), 'website/yarn.lock': YARN_LOCK }, { cwd: '/website' })
  t.assert.deepStrictEqual([website.root, [...website.projects]], ['/website', ['.']])
})

test("yarn1: leaves out what devDependencies alone reach where stasis.config.json's installDevDependencies is false, as yarn install --production does", async (t) => {
  const files = (config) => ({
    'package.json': pkg('p', { dependencies: { prod: 'file:vendor/prod' }, devDependencies: { devonly: 'file:vendor/devonly' } }),
    'yarn.lock': `${YARN_LOCK}"devonly@file:vendor/devonly":\n  version "1.0.0"\n\n"prod@file:vendor/prod":\n  version "1.0.0"\n`,
    'vendor/prod/package.json': pkg('prod'),
    'vendor/prod/index.js': 'module.exports = 1\n',
    'vendor/devonly/package.json': pkg('devonly'),
    'vendor/devonly/index.js': 'module.exports = 2\n',
    'index.js': "module.exports = require('prod')\n",
    'stasis.config.json': config,
  })
  const without = { installDevDependencies: false }
  await Promise.all([[undefined, ['devonly', 'prod']], [{ installDevDependencies: true }, ['devonly', 'prod']], [without, ['prod']]].map(async ([config, installed]) => {
    t.assert.deepStrictEqual((await load(files(config))).vfs.readdir('/node_modules'), installed, JSON.stringify(config))
  }))
  const built = await buildVfsBundle({ vfs: vfsOf(files(without)), entries: ['index.js'] })
  t.assert.deepStrictEqual([built.packageManager, [...built.bundle.sources.keys()], built.stats.installed], ['yarn1', ['index.js', 'node_modules/prod/index.js'], 1])
  // yarn's own setting for it is still refused: it would change what the project's own install does.
  await t.assert.rejects(load({ ...files(without), '.yarnrc': '--production true\n' }), /\.yarnrc:1: "--production" is a setting not supported here/u)
})

test('yarn1: refuses, naming the file, what it cannot reproduce', async (t) => {
  const { 'yarn.lock': _, ...unlocked } = ROOT
  await t.assert.rejects(load(unlocked), /^Error: no yarn\.lock found in \/ or any parent directory/u)
  await t.assert.rejects(load({ ...unlocked, 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" }), /^Error: no yarn\.lock found/u, 'packageManager says which lockfile is read')
  await t.assert.rejects(load({ ...ROOT, 'yarn.lock': `${YARN_LOCK}foo@^1:\n  version "1.0.0"\n   bad\n` }), (err) => err.message.startsWith('/yarn.lock: expected 2 spaces of indentation') && err.cause?.name === 'LockfileError')
  await t.assert.rejects(load({ ...ROOT, 'package.json': pkg('p', { dependencies: { ms: '2.1.3' } }) }), /^Error: \/yarn\.lock: manifests\["\."\]\.dependencies\.ms: "ms@2\.1\.3" is not a pattern of the lockfile/u)
  await t.assert.rejects(load({ ...ROOT, '.yarnrc': '--production true\n' }), /\.yarnrc:1: "--production" is a setting not supported here/u)
})

test('packageManager is one of those reproduced', async (t) => {
  const vfs = vfsOf(ROOT)
  await Promise.all(['yarn', 'bun', 'soldeer'].map((packageManager) => t.assert.rejects(loadNodeModules({ vfs, packageManager }), /^TypeError: loadNodeModules: packageManager must be one of 'pnpm', 'yarn1', 'npm'$/u, packageManager)))
  await t.assert.rejects(buildVfsBundle({ vfs, packageManager: 'bun', entries: ['a.js'] }), /^TypeError: buildVfsBundle: packageManager must be one of 'pnpm', 'yarn1', 'npm', 'soldeer', 'cargo'$/u)
  await t.assert.rejects(buildVfsBundle({ vfs, packageManager: 'yarn1', entries: ['a.rs'] }), /^Error: buildVfsBundle: only JS and Solidity bundles are built with yarn1$/u)
  await t.assert.rejects(buildVfsBundle({ vfs, packageManager: 'soldeer', entries: ['a.js'] }), /^Error: buildVfsBundle: only Solidity bundles are built with soldeer$/u)
})
