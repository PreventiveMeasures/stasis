import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'

import { compress } from '@preventive/archive/compression.js'
import { pack } from '@preventive/archive/tar.js'

import { Config } from '@exodus/stasis-core/config'
import { parseLockfilesOption } from '@exodus/stasis-core/util'
import { buildCommandBundle } from '../stasis/src/cmd/bundle.js'
import { buildGitHubBundle, buildVfsBundle, suggestedEntries } from '../stasis/src/vfs-bundle.js'
import { pinFromTree } from '../stasis/src/vfs-bundle/tree.js'
import { fakeClient, json, lockfile, under, vfsOf } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'

// stasis.config.json's `lockfiles`: the lockfiles a project's dependencies are laid out from, a tree
// of each, in place of the one detected. The packages are kept in a cache store of the test's, which
// answers for each, so nothing is fetched, and what it is asked tells what was. `used` is what the
// root project depends on, `tool` what tools/, a project of its own with its own lockfile, does.

const GITHUB = 'ExodusOSS/example'
const SHA = 'a'.repeat(40)
const encoder = new TextEncoder()

// A package as published: its tarball, as npm packs one, and the registry's document of it.
async function published(name, files) {
  const all = { 'package.json': json({ name, version: '1.0.0', main: 'index.js' }), ...files }
  const tarball = await compress(pack(Object.entries(all).map(([path, text]) => ({ name: `package/${path}`, data: encoder.encode(text), mode: 0o644 }))), 'gzip')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  return { name, tarball, integrity, document: { name, version: '1.0.0', dist: { tarball: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`, integrity } } }
}
const PACKAGES = Object.fromEntries((await Promise.all([
  published('used', { 'index.js': 'module.exports = 1\n' }),
  published('tool', { 'index.js': 'module.exports = 2\n' }),
])).map((pkg) => [pkg.name, pkg]))

// A store holding every package's tarball and document, which records what it is asked.
function store() {
  const calls = []
  const kept = new Map(Object.values(PACKAGES).flatMap(({ name, tarball, document }) => [[`npm/tarballs ${name}@1.0.0`, tarball], [`npm/versions ${name}@1.0.0`, document]]))
  return {
    calls,
    async read(type, key) {
      calls.push(`${type} ${key}`)
      return kept.get(`${type} ${key}`)
    },
    async write() {},
  }
}

// pnpm's lockfile of importers by id, each depending on the packages it names.
const pnpmLock = (importers) => {
  const names = [...new Set(Object.values(importers).flat())].toSorted()
  const importer = ([id, deps]) => (deps.length === 0 ? [`  ${id}: {}`, ''] : [`  ${id}:`, '    dependencies:', ...deps.flatMap((name) => [`      ${name}:`, '        specifier: 1.0.0', '        version: 1.0.0']), ''])
  return [
    "lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '',
    'importers:', '', ...Object.entries(importers).flatMap(importer),
    ...names.length === 0 ? [] : ['packages:', '', ...names.flatMap((name) => [`  ${name}@1.0.0:`, `    resolution: {integrity: ${PACKAGES[name].integrity}}`, '']), 'snapshots:', '', ...names.flatMap((name) => [`  ${name}@1.0.0: {}`, ''])],
  ].join('\n')
}
// npm's lockfile of the project `root`, depending on the packages it names.
const npmLock = (root, names) => {
  const packages = { '': { name: root, version: '1.0.0', ...names.length > 0 ? { dependencies: Object.fromEntries(names.map((name) => [name, '1.0.0'])) } : {} } }
  for (const name of names) packages[`node_modules/${name}`] = { version: '1.0.0', resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`, integrity: PACKAGES[name].integrity }
  return `${JSON.stringify({ name: root, version: '1.0.0', lockfileVersion: 3, requires: true, packages }, null, 2)}\n`
}
const manifest = (name, names = []) => json({ name, version: '1.0.0', ...names.length > 0 ? { dependencies: Object.fromEntries(names.map((dep) => [dep, '1.0.0'])) } : {} })
const SOLDEER = { 'foundry.toml': '[profile.default]\nlibs = ["dependencies"]\n\n[dependencies]\n', 'soldeer.lock': 'dependencies = []\n' }

// The root project, installed by pnpm, and tools/, by npm from its own lockfile, which no lockfile
// the root's detection finds installs.
const TWO = {
  'package.json': manifest('p', ['used']),
  'pnpm-lock.yaml': pnpmLock({ '.': ['used'] }),
  'src/a.js': "require('used')\n",
  'tools/package.json': manifest('tools', ['tool']),
  'tools/package-lock.json': npmLock('tools', ['tool']),
  'tools/cli.js': "require('tool')\n",
}
const LOCKFILES = ['pnpm-lock.yaml', 'tools/package-lock.json']
const configured = (files, config) => ({ ...files, 'stasis.config.json': json(config) })

test('parseLockfilesOption takes the paths, normalized, and refuses what names no lockfile file', (t) => {
  t.assert.equal(parseLockfilesOption('x', undefined), undefined)
  t.assert.deepStrictEqual(parseLockfilesOption('x', ['pnpm-lock.yaml', './ios/../contracts/soldeer.lock', '../../yarn.lock']), ['pnpm-lock.yaml', 'contracts/soldeer.lock', '../../yarn.lock'])
  for (const [value, message] of [
    ['pnpm-lock.yaml', /^TypeError: x: lockfiles must be a non-empty array of paths$/u],
    [[], /^TypeError: x: lockfiles must be a non-empty array of paths$/u],
    [[1], /^TypeError: x: lockfiles entry must be a non-empty string, got 1$/u],
    [[''], /^TypeError: x: lockfiles entry must be a non-empty string, got ""$/u],
    [['/repo/pnpm-lock.yaml'], /^Error: x: lockfiles entry '\/repo\/pnpm-lock\.yaml' must be a POSIX path relative to the directory holding stasis\.config\.json$/u],
    [['a\\pnpm-lock.yaml'], /must be a POSIX path relative to the directory holding stasis\.config\.json$/u],
    [['..'], /^Error: x: lockfiles entry '\.\.' must name a file$/u],
    [['a/'], /^Error: x: lockfiles entry 'a\/' must name a file$/u],
    [['a/pnpm-lock.yaml', './a/pnpm-lock.yaml'], /^Error: x: lockfiles names a\/pnpm-lock\.yaml twice$/u],
  ]) t.assert.throws(() => parseLockfilesOption('x', value), message, JSON.stringify(value))
})

test("stasis run takes stasis.config.json's lockfiles, which it takes nothing from, and refuses one malformed", (t) => {
  // Any name: which lockfiles a tree is laid out from is the tree's to say.
  new Config({ env: {} }).loadConfig(json({ lockfiles: ['pnpm-lock.yaml', 'ios/Podfile.lock'] }))
  t.assert.throws(() => new Config({ env: {} }).loadConfig(json({ lockfiles: 'pnpm-lock.yaml' })), /^TypeError: stasis\.config\.json: lockfiles must be a non-empty array of paths$/u)
})

test("buildVfsBundle lays out a tree of each lockfile stasis.config.json names, lazily or not, as one", async (t) => {
  const files = configured(TWO, { lockfiles: LOCKFILES, entries: { 'src/a.js': {}, 'tools/cli.js': {} } })
  const full = await buildVfsBundle({ vfs: vfsOf(files), cache: store(), lazy: false })
  // tools/'s tool of its own lockfile, npm's, and the root's used of pnpm's.
  t.assert.deepStrictEqual([...full.bundle.sources.keys()].toSorted(), ['node_modules/.pnpm/used@1.0.0/node_modules/used/index.js', 'src/a.js', 'tools/cli.js', 'tools/node_modules/tool/index.js'])
  t.assert.deepStrictEqual([...full.bundle.imports.get('*').get('tools/cli.js')], [['tool', 'tools/node_modules/tool/index.js']])
  t.assert.equal(full.packageManager, undefined, 'no one package manager')
  t.assert.deepStrictEqual(full.packageManagers, ['pnpm', 'npm'])
  t.assert.equal(full.root, '/')
  t.assert.deepStrictEqual({ unpacked: full.stats.unpacked, tarballs: full.stats.tarballs }, { unpacked: 2, tarballs: 2 }, 'the counts of both')
  for (const artifact of [full.bundle, full.lockfile]) t.assert.deepStrictEqual(Object.fromEntries([...artifact.modules.values()].filter(({ ecosystem }) => ecosystem === 'npm').map(({ name, integrity }) => [name, integrity])), { used: PACKAGES.used.integrity, tool: PACKAGES.tool.integrity }, "each tree's packages pinned by it, in the lockfile too")
  const cache = store()
  const lazy = await buildVfsBundle({ vfs: vfsOf(files), cache, lazy: true })
  t.assert.equal(lazy.bundle.serialize(), full.bundle.serialize())
  t.assert.equal(lazy.lockfile.serialize(), full.lockfile.serialize())
  t.assert.deepStrictEqual({ unpacked: lazy.stats.unpacked, tarballs: lazy.stats.tarballs }, { unpacked: 2, tarballs: 2 })
  // Lazily by default too, each tree unpacking what the build reads alone.
  const reached = configured(TWO, { lockfiles: LOCKFILES, entries: { 'src/a.js': {} } })
  const only = store()
  const built = await buildVfsBundle({ vfs: vfsOf(reached), cache: only })
  t.assert.ok(built.bundle.sources.has('node_modules/.pnpm/used@1.0.0/node_modules/used/index.js'))
  t.assert.deepStrictEqual(only.calls.filter((call) => call.startsWith('npm/tarballs ')), ['npm/tarballs used@1.0.0'], "tools/'s tool is never fetched")
  t.assert.equal(built.stats.unpacked, 1)
})

test('buildVfsBundle holds its build to the stasis.lock.json the project holds, by its lock mode', async (t) => {
  const files = { 'package.json': manifest('p', ['used']), 'pnpm-lock.yaml': pnpmLock({ '.': ['used'] }), 'src/a.js': "require('used')\n" }
  const build = (more, options) => buildVfsBundle({ vfs: vfsOf({ ...files, ...more }), entries: ['src/a.js'], cache: store(), ...options })
  const lock = (await build()).lockfile.serialize()
  await build({ 'stasis.lock.json': lock })
  // One recording src/a.js otherwise.
  const parsed = JSON.parse(lock)
  parsed.sources['.'].files['src/a.js'] = `sha512-${'B'.repeat(85)}A==`
  const other = `${JSON.stringify(parsed, null, 2)}\n`
  await t.assert.rejects(build({ 'stasis.lock.json': other }), /^Error: stasis\.lock\.json: content mismatch for 'src\/a\.js'$/u)
  await build({ 'stasis.lock.json': other }, { lock: 'ignore' })
  await build({ 'stasis.lock.json': other }, { lock: 'replace' })
  await t.assert.rejects(build({ 'stasis.lock.json': other }, { lock: 'none' }), /^Error: stasis\.lock\.json is there, which lock = none refuses$/u)
  await build({}, { lock: 'none' })
  await t.assert.rejects(build({ 'stasis.config.json': json({ lock: 'frozen' }) }), /^Error: stasis\.lock\.json isn't there, and lock = frozen holds the build to it$/u)
  await t.assert.rejects(build({}, { lock: 'sometimes' }), /Invalid lock: sometimes$/u)
  // A Solidity build, of no lockfile, is held to none.
  const sol = { ...SOLDEER, 'src/A.sol': 'pragma solidity ^0.8.0;\ncontract A {}\n' }
  const solidity = (more, options) => buildVfsBundle({ vfs: vfsOf({ ...sol, ...more }), entries: ['src/A.sol'], cache: store(), ...options })
  await solidity({}, { lock: 'frozen' })
  await solidity({ 'stasis.lock.json': lock }, { lock: 'none' })
})

test("a yarn 1 tree's packages record the integrity yarn.lock locks, and none it doesn't", async (t) => {
  const yarnLock = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\nused@1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/used/-/used-1.0.0.tgz"\n  integrity ${PACKAGES.used.integrity}\n`
  const built = await buildVfsBundle({ vfs: vfsOf({ 'package.json': manifest('p', ['used']), 'yarn.lock': yarnLock, 'src/a.js': "require('used')\n" }), entries: ['src/a.js'], cache: store() })
  t.assert.equal(built.bundle.modules.get('node_modules/used').integrity, PACKAGES.used.integrity)
  // Of a tree whose integrity isn't one yarn.lock locks, as yarn 1 takes the registry's: none.
  const bundle = { modules: new Map([['node_modules/used', { name: 'used', version: '1.0.0', ecosystem: 'npm', files: {} }]]) }
  pinFromTree(bundle, '/', { root: '/', installed: [{ path: 'node_modules/used', integrity: PACKAGES.used.integrity }], packageManager: 'yarn1', integrities: () => new Set() })
  t.assert.equal(bundle.modules.get('node_modules/used').integrity, undefined)
})

test("buildVfsBundle detects the one lockfile without stasis.config.json's lockfiles, which tools/'s is not", async (t) => {
  const built = await buildVfsBundle({ vfs: vfsOf(TWO), cache: store(), entries: ['src/a.js', 'tools/cli.js'] })
  t.assert.equal(built.packageManager, 'pnpm')
  t.assert.deepStrictEqual(built.packageManagers, ['pnpm'])
  t.assert.ok(!built.bundle.sources.has('tools/node_modules/tool/index.js'), 'no tree installs tools/')
})

test("buildVfsBundle builds JS and Solidity entries together of a pnpm tree and a Soldeer one", async (t) => {
  // A Foundry project at the JS project's root, its remapped dependency installed by Soldeer's tree.
  const files = {
    'package.json': manifest('p', ['used']),
    'pnpm-lock.yaml': pnpmLock({ '.': ['used'] }),
    'src/a.js': "require('used')\n",
    ...SOLDEER,
    'remappings.txt': 'dep/=lib/dep/\n',
    'lib/dep/D.sol': 'pragma solidity ^0.8.0;\ncontract D {}\n',
    'src/A.sol': 'pragma solidity ^0.8.0;\nimport "dep/D.sol";\ncontract A {}\n',
  }
  // Built apart, as entries of other languages are, their options the same, and their bundles merged.
  const entries = { 'src/a.js': {}, 'src/A.sol': {} }
  const lockfiles = ['pnpm-lock.yaml', 'soldeer.lock']
  const build = (config) => buildVfsBundle({ vfs: vfsOf(configured(files, config)), cache: store() })
  // Detected, neither: both install the root.
  await t.assert.rejects(build({ entries }), /^Error: buildVfsBundle: no packageManager given, and more than one lockfile installs \/: \/pnpm-lock\.yaml \(pnpm\), \/soldeer\.lock \(soldeer\)$/u)
  const built = await build({ lockfiles, entries })
  t.assert.deepStrictEqual([...built.bundle.entries].toSorted(), ['src/A.sol', 'src/a.js'])
  t.assert.ok(built.bundle.sources.has('node_modules/.pnpm/used@1.0.0/node_modules/used/index.js'))
  t.assert.ok(built.bundle.sources.has('lib/dep/D.sol'), 'by the remapping at the root')
  t.assert.deepStrictEqual(built.packageManagers, ['pnpm', 'soldeer'])
  // A lockfile of both builds, whichever comes first.
  const attested = ({ lockfile }) => [[...lockfile.entries].toSorted(), [...lockfile.modules].flatMap(([dir, info]) => Object.keys(info.files).map((file) => posix.join(dir, file))).toSorted()]
  const both = attested(built)
  t.assert.deepStrictEqual(both[0], ['src/A.sol', 'src/a.js'])
  t.assert.ok(['lib/dep/D.sol', 'node_modules/.pnpm/used@1.0.0/node_modules/used/index.js'].every((file) => both[1].includes(file)), both[1].join(', '))
  const reversed = Object.fromEntries(Object.entries(entries).toReversed())
  t.assert.deepStrictEqual(attested(await build({ lockfiles, entries: reversed })), both)
  // Without entries, none are taken: which kind is not the lockfiles' to say.
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: vfsOf(configured(files, { lockfiles })) }), [])
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: vfsOf(configured(files, { lockfiles, entries })) }), ['src/a.js', 'src/A.sol'])
})

test("buildVfsBundle builds the .sol entries of a Soldeer project below the root from its root, its bundle's paths under it", async (t) => {
  // Two Foundry projects below a JS project's root, each remapping `dep/` to a library of its own.
  const project = (lib) => ({
    ...SOLDEER,
    'remappings.txt': `dep/=lib/${lib}/\n`,
    [`lib/${lib}/D.sol`]: 'pragma solidity ^0.8.0;\ncontract D {}\n',
    'src/A.sol': 'pragma solidity ^0.8.0;\nimport "dep/D.sol";\ncontract A {}\n',
  })
  const files = {
    'package.json': manifest('p', ['used']),
    'pnpm-lock.yaml': pnpmLock({ '.': ['used'] }),
    'src/a.js': "require('used')\n",
    ...under('contracts', project('one')),
    ...under('vault', project('two')),
  }
  const lockfiles = ['pnpm-lock.yaml', 'contracts/soldeer.lock', 'vault/soldeer.lock']
  // Both .sol entries one build, of the same options, split by the project each is in.
  const entries = { 'src/a.js': {}, 'contracts/src/A.sol': {}, 'vault/src/A.sol': {} }
  const built = await buildVfsBundle({ vfs: vfsOf(configured(files, { lockfiles, entries })), cache: store() })
  t.assert.deepStrictEqual([...built.bundle.entries].toSorted(), ['contracts/src/A.sol', 'src/a.js', 'vault/src/A.sol'])
  const imported = (parent) => [...built.bundle.imports.values()].map((byParent) => byParent.get(parent)?.get('dep/D.sol')).find(Boolean)
  t.assert.equal(imported('contracts/src/A.sol'), 'contracts/lib/one/D.sol', "by contracts/'s remapping")
  t.assert.equal(imported('vault/src/A.sol'), 'vault/lib/two/D.sol', "by vault/'s")
  // A directory entry holding both, its .sol files each built by the project holding it.
  const whole = await buildVfsBundle({ vfs: vfsOf(configured(files, { lockfiles, entries: { 'src/a.js': {}, '.': {} } })), cache: store() })
  const wholeImported = (parent) => [...whole.bundle.imports.values()].map((byParent) => byParent.get(parent)?.get('dep/D.sol')).find(Boolean)
  t.assert.equal(wholeImported('contracts/src/A.sol'), 'contracts/lib/one/D.sol')
  t.assert.equal(wholeImported('vault/src/A.sol'), 'vault/lib/two/D.sol')
  // Each project's part is the bundle its own build from its directory gives, put under it.
  for (const dir of ['contracts', 'vault']) {
    // eslint-disable-next-line no-await-in-loop -- one build at a time
    const alone = await buildVfsBundle({ vfs: vfsOf(files), cwd: `/${dir}`, packageManager: 'soldeer', entries: ['src/A.sol'] })
    for (const [path, content] of alone.bundle.sources) t.assert.equal(built.bundle.sources.get(`${dir}/${path}`), content, `${dir}/${path}`)
    for (const [path, format] of alone.bundle.formats) t.assert.equal(built.bundle.formats.get(`${dir}/${path}`), format, `${dir}/${path}`)
    for (const [bucket, { name, version }] of alone.bundle.modules) t.assert.deepStrictEqual({ name, version }, { name: built.bundle.modules.get(posix.join(dir, bucket)).name, version: built.bundle.modules.get(posix.join(dir, bucket)).version }, bucket)
  }
})

test("buildVfsBundle takes a lockfile stasis.config.json names above it, its workspace root's, as the one detected", async (t) => {
  const files = {
    'package.json': json({ name: 'root', version: '1.0.0', private: true }),
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
    'pnpm-lock.yaml': pnpmLock({ '.': [], 'apps/p': ['used'] }),
    'apps/p/package.json': manifest('p', ['used']),
    'apps/p/src/a.js': "require('used')\n",
  }
  // Each with a stasis.config.json in apps/p, which roots the bundle there.
  const detected = await buildVfsBundle({ vfs: vfsOf({ ...files, 'apps/p/stasis.config.json': json({}) }), cwd: '/apps/p', entries: ['src/a.js'], cache: store() })
  const named = await buildVfsBundle({ vfs: vfsOf({ ...files, 'apps/p/stasis.config.json': json({ lockfiles: ['../../pnpm-lock.yaml'] }) }), cwd: '/apps/p', entries: ['src/a.js'], cache: store() })
  t.assert.equal(named.bundle.serialize(), detected.bundle.serialize())
  t.assert.equal(named.packageManager, 'pnpm')
  t.assert.deepStrictEqual(named.stats, detected.stats)
  t.assert.equal(named.root, detected.root)
})

test("buildVfsBundle and buildGitHubBundle take in what an entry given as a link imports from beside its target, as node resolves its main", async (t) => {
  const files = {
    'package.json': json({ name: 'root', version: '1.0.0', private: true }),
    'pnpm-workspace.yaml': 'packages:\n  - app\n',
    'pnpm-lock.yaml': pnpmLock({ '.': [], app: ['used'] }),
    'app/package.json': json({ name: 'app', version: '1.0.0', type: 'module', dependencies: { used: '1.0.0' } }),
    'app/a.js': "import used from 'used'\nimport './b.js'\n",
    'app/b.js': '',
    'entry.js': { symlink: 'app/a.js' },
  }
  const check = ({ bundle }) => {
    t.assert.deepStrictEqual([...bundle.entries], ['entry.js'])
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['app/b.js', 'entry.js', 'node_modules/.pnpm/used@1.0.0/node_modules/used/index.js'])
    t.assert.equal(bundle.formats.get('entry.js'), 'module')
  }
  check(await buildVfsBundle({ vfs: vfsOf(files), entries: ['entry.js'], cache: store() }))
  check(await buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(files), entries: ['entry.js'], cache: store() }))
  // In the format the target's own name gives it, not the link's.
  const named = { ...files, 'app/c.cjs': "require('used')\n", 'entry.mjs': { symlink: 'app/c.cjs' } }
  const { bundle } = await buildVfsBundle({ vfs: vfsOf(named), entries: ['entry.mjs'], cache: store() })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['entry.mjs', 'node_modules/.pnpm/used@1.0.0/node_modules/used/index.js'])
  t.assert.equal(bundle.formats.get('entry.mjs'), 'commonjs')
})

test("buildVfsBundle refuses stasis.config.json's lockfiles a tree can't be laid out of, before anything is fetched", async (t) => {
  const refused = async (files, options, message) => {
    const cache = store()
    await t.assert.rejects(buildVfsBundle({ vfs: vfsOf(files), cache, entries: ['src/a.js'], ...options }), message)
    t.assert.deepStrictEqual(cache.calls, [], 'nothing fetched')
  }
  // A lockfile no tree is laid out of (yet).
  await refused(configured({ ...TWO, 'ios/Podfile.lock': 'PODS: []\n' }, { lockfiles: ['pnpm-lock.yaml', 'ios/Podfile.lock'] }), {}, /^Error: buildVfsBundle: stasis\.config\.json's lockfiles names ios\/Podfile\.lock, which is none of pnpm-lock\.yaml, yarn\.lock, package-lock\.json, soldeer\.lock, Cargo\.lock$/u)
  // One above the root, which the Vfs has not: none is taken for it.
  await refused(configured(TWO, { lockfiles: ['pnpm-lock.yaml', '../tools/package-lock.json'] }), {}, /^Error: stasis\.config\.json's lockfiles names \.\.\/tools\/package-lock\.json, which climbs out of \/'s root$/u)
  // One that is not there.
  await refused(configured(TWO, { lockfiles: ['pnpm-lock.yaml', 'web/pnpm-lock.yaml'] }), {}, /^Error: stasis\.config\.json's lockfiles names web\/pnpm-lock\.yaml, which is no file in \/$/u)
  // One its package manager installs its directory from another's: the workspace's.
  const workspace = {
    'package.json': manifest('root'),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': lockfile('.', 'packages/q'),
    'packages/q/package.json': manifest('q'),
    'packages/q/pnpm-lock.yaml': lockfile('.'),
    'src/a.js': '',
  }
  await refused(configured(workspace, { lockfiles: ['pnpm-lock.yaml', 'packages/q/pnpm-lock.yaml'] }), {}, /^Error: stasis\.config\.json's lockfiles names packages\/q\/pnpm-lock\.yaml, but pnpm installs \/packages\/q from \/pnpm-lock\.yaml$/u)
  // Two installing the same node_modules: pnpm's and npm's of one project, and one of a project another's workspace holds.
  await refused(configured({ ...TWO, 'package-lock.json': npmLock('p', ['used']) }, { lockfiles: ['pnpm-lock.yaml', 'package-lock.json'] }), {}, /^Error: stasis\.config\.json's lockfiles names pnpm-lock\.yaml and package-lock\.json, which both install \/node_modules$/u)
  await refused(configured({ ...workspace, 'packages/q/package-lock.json': npmLock('q', []) }, { lockfiles: ['pnpm-lock.yaml', 'packages/q/package-lock.json'] }), {}, /^Error: stasis\.config\.json's lockfiles names pnpm-lock\.yaml and packages\/q\/package-lock\.json, which both install \/packages\/q\/node_modules$/u)
  // A pnpm older than any taken, pinned by the root package.json of its tree.
  await refused(configured({ ...TWO, 'package.json': json({ name: 'p', version: '1.0.0', packageManager: 'pnpm@9.15.0', dependencies: { used: '1.0.0' } }) }, { lockfiles: LOCKFILES }), {}, /^Error: \/package\.json: packageManager: pnpm "9\.15\.0" is not supported: only pnpm 10 and later are$/u)
  // A package manager given, which the lockfiles name in its place.
  await refused(configured(TWO, { lockfiles: LOCKFILES }), { packageManager: 'pnpm' }, /^Error: buildVfsBundle: packageManager is given, and stasis\.config\.json's lockfiles names the lockfiles to lay out$/u)
  // lazy, which a Soldeer tree can't be.
  await refused(configured({ ...TWO, ...under('contracts', SOLDEER) }, { lockfiles: ['pnpm-lock.yaml', 'contracts/soldeer.lock'] }), { lazy: true }, /^Error: buildVfsBundle: lazy is taken with pnpm and npm alone, not soldeer$/u)
  // Malformed.
  await refused(configured(TWO, { lockfiles: [] }), {}, /^TypeError: buildVfsBundle: stasis\.config\.json: lockfiles must be a non-empty array of paths$/u)
})

test("buildGitHubBundle lays out a tree of each lockfile stasis.config.json names, of the whole repo", async (t) => {
  const files = configured(TWO, { lockfiles: LOCKFILES, entries: { 'src/a.js': {}, 'tools/cli.js': {} } })
  const client = fakeClient(files)
  const built = await buildGitHubBundle({ github: GITHUB, sha: SHA, client, cache: store() })
  t.assert.ok(built.bundle.sources.has('tools/node_modules/tool/index.js'))
  t.assert.ok(built.bundle.sources.has('node_modules/.pnpm/used@1.0.0/node_modules/used/index.js'))
  t.assert.deepStrictEqual(built.packageManagers, ['pnpm', 'npm'])
  t.assert.deepStrictEqual(client.calls.map(([method]) => method), ['getRepoHead', 'compareCommits', 'listRepoDir', 'getRepoTarball'])
  // A directory that stands alone is downloaded alone, and then, its lockfiles named, the whole repo they may climb out of.
  const nested = fakeClient({ 'README.md': 'x\n', ...under('apps/x', files) })
  const alone = await buildGitHubBundle({ github: GITHUB, sha: SHA, client: nested, directory: 'apps/x', cache: store() })
  t.assert.deepStrictEqual([...alone.bundle.sources.keys()].toSorted(), [...built.bundle.sources.keys()].toSorted())
  t.assert.deepStrictEqual({ ...alone.bundle.repo }, { github: GITHUB, directory: 'apps/x', commit: SHA })
  t.assert.deepStrictEqual(nested.calls.map(([method, , , path]) => (method === 'listRepoDir' ? `${method} ${path}` : method)), ['getRepoHead', 'compareCommits', 'listRepoDir apps/x', 'listRepoDir apps', 'listRepoDir undefined', 'getRepoTreeTarball', 'getRepoTarball'])
  // No lockfile listed, but a stasis.config.json, which may name them: the tree tells.
  const unlisted = configured({ 'package.json': manifest('root'), 'app/package.json': manifest('app'), 'app/pnpm-lock.yaml': lockfile('.'), 'app/b.js': '' }, { lockfiles: ['app/pnpm-lock.yaml'], entries: { 'app/b.js': {} } })
  const told = await buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(unlisted) })
  t.assert.deepStrictEqual([...told.bundle.entries], ['app/b.js'])
  // ...and where it names none, the tree refuses as the listings would.
  const none = fakeClient({ 'package.json': manifest('p'), 'apps/p/stasis.config.json': json({}), 'apps/p/a.js': '' })
  await t.assert.rejects(buildGitHubBundle({ github: GITHUB, sha: SHA, client: none, directory: 'apps/p', entries: ['a.js'] }), new RegExp(`^Error: buildGitHubBundle: ${GITHUB}@${SHA}: no packageManager given, and none of pnpm-lock\\.yaml, yarn\\.lock, package-lock\\.json, soldeer\\.lock, Cargo\\.lock installs /apps/p$`, 'u'))
  t.assert.deepStrictEqual(none.calls.map(([method]) => method), ['getRepoHead', 'compareCommits', 'listRepoDir', 'listRepoDir', 'listRepoDir', 'getRepoTarball'])
})

// tools/ of TWO, below a root package.json that no lockfile installs.
const TOOLS = { 'package.json': manifest('root'), ...Object.fromEntries(Object.entries(TWO).filter(([path]) => path.startsWith('tools/'))) }
const APP = under('app', { 'package.json': manifest('app', ['used']), 'pnpm-lock.yaml': pnpmLock({ '.': ['used'] }), 'a.js': "require('used')\n" })

test('buildVfsBundle lays out, where no lockfile installs the directory, a tree of each lockfile installing an entry', async (t) => {
  const files = configured(TOOLS, { entries: { 'tools/cli.js': {} } })
  const built = await buildVfsBundle({ vfs: vfsOf(files), cache: store() })
  t.assert.deepStrictEqual([...built.bundle.sources.keys()].toSorted(), ['tools/cli.js', 'tools/node_modules/tool/index.js'])
  t.assert.deepStrictEqual(built.packageManagers, ['npm'])
  t.assert.equal(built.root, '/')
  // As stasis.config.json's lockfiles naming it lays it out.
  const named = await buildVfsBundle({ vfs: vfsOf(configured(TOOLS, { entries: { 'tools/cli.js': {} }, lockfiles: ['tools/package-lock.json'] })), cache: store() })
  t.assert.equal(built.bundle.serialize(), named.bundle.serialize())
  t.assert.equal(built.lockfile.serialize(), named.lockfile.serialize())
  // The entries given too, without a stasis.config.json; one tree of a lockfile installing several.
  const given = await buildVfsBundle({ vfs: vfsOf({ ...TOOLS, 'tools/more.js': '' }), cache: store(), entries: ['tools/cli.js', 'tools/more.js'] })
  t.assert.deepStrictEqual([...given.bundle.sources.keys()].toSorted(), ['tools/cli.js', 'tools/more.js', 'tools/node_modules/tool/index.js'])
  t.assert.deepStrictEqual(given.packageManagers, ['npm'])
  // A tree of each, in the order of the entries.
  const both = await buildVfsBundle({ vfs: vfsOf(configured({ ...TOOLS, ...APP }, { entries: { 'tools/cli.js': {}, 'app/a.js': {} } })), cache: store() })
  t.assert.deepStrictEqual(both.packageManagers, ['npm', 'pnpm'])
  t.assert.ok(both.bundle.sources.has('app/node_modules/.pnpm/used@1.0.0/node_modules/used/index.js'))
  t.assert.ok(both.bundle.sources.has('tools/node_modules/tool/index.js'))
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: vfsOf(files) }), ['tools/cli.js'])
  // An entry none installs is refused, as the directory is: the directory's own entry, or one below it.
  const refusal = (dir) => new RegExp(`^Error: buildVfsBundle: no packageManager given, and none of pnpm-lock\\.yaml, yarn\\.lock, package-lock\\.json, soldeer\\.lock, Cargo\\.lock installs ${dir}$`, 'u')
  await t.assert.rejects(buildVfsBundle({ vfs: vfsOf({ ...TOOLS, 'lib/x.js': '' }), cache: store(), entries: ['tools/cli.js', 'lib/x.js'] }), refusal('/lib'))
  await t.assert.rejects(buildVfsBundle({ vfs: vfsOf({ ...TOOLS, 'x.js': '' }), cache: store(), entries: ['tools/cli.js', 'x.js'] }), refusal('/'))
  // A package manager given is the directory's, laid out from there.
  await t.assert.rejects(buildVfsBundle({ vfs: vfsOf(files), cache: store(), packageManager: 'npm' }), /^Error: no package-lock\.json found in \/ or any parent directory$/u)
  // An entry in a package of its own the lockfile above doesn't install is refused, as that directory is; one in
  // a project of the lockfile's (a workspace member) is not.
  const nested = { ...TOOLS, ...APP, 'app/nested/package.json': manifest('nested'), 'app/nested/x.js': '' }
  const outside = /^Error: \/app\/pnpm-lock\.yaml does not install \/app\/nested: it is none of the lockfile's projects$/u
  await t.assert.rejects(buildVfsBundle({ vfs: vfsOf(nested), cache: store(), entries: ['tools/cli.js', 'app/nested/x.js'] }), outside)
  await t.assert.rejects(buildVfsBundle({ vfs: vfsOf(nested), cache: store(), cwd: '/app/nested', entries: ['x.js'] }), outside)
  const member = { ...nested, 'app/pnpm-workspace.yaml': 'packages:\n  - nested\n', 'app/pnpm-lock.yaml': pnpmLock({ '.': ['used'], nested: [] }) }
  const within = await buildVfsBundle({ vfs: vfsOf(member), cache: store(), entries: ['app/nested/x.js'] })
  t.assert.deepStrictEqual([...within.bundle.entries], ['app/nested/x.js'])
})

test('buildGitHubBundle lays out, where no lockfile installs the repo root, the lockfile installing the entry its stasis.config.json names', async (t) => {
  const files = configured(TOOLS, { entries: { 'tools/cli.js': {} } })
  const client = fakeClient(files)
  const built = await buildGitHubBundle({ github: GITHUB, sha: SHA, client, cache: store() })
  t.assert.deepStrictEqual([...built.bundle.sources.keys()].toSorted(), ['tools/cli.js', 'tools/node_modules/tool/index.js'])
  t.assert.deepStrictEqual({ ...built.bundle.repo }, { github: GITHUB, directory: '', commit: SHA })
  t.assert.equal(built.packageManager, 'npm')
  t.assert.deepStrictEqual(client.calls.map(([method]) => method), ['getRepoHead', 'compareCommits', 'listRepoDir', 'getRepoTarball'])
  t.assert.deepStrictEqual(await suggestedEntries({ github: GITHUB, sha: SHA, client: fakeClient(files) }), ['tools/cli.js'])
  // Given below the directory, with nothing listed: the tree tells.
  const given = await buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(TOOLS), cache: store(), entries: ['tools/cli.js'] })
  t.assert.deepStrictEqual([...given.bundle.sources.keys()].toSorted(), ['tools/cli.js', 'tools/node_modules/tool/index.js'])
  // With no package.json beside it, the stasis.config.json is refused, as `stasis bundle` and `stasis run` refuse it.
  const { 'package.json': _, ...bare } = files
  await t.assert.rejects(buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(bare), cache: store() }), /^Error: Unexpected stasis config without package\.json$/u)
})

test("buildVfsBundle and buildGitHubBundle lay out, where no lockfile installs the directory, the lockfile installing an entry's link's target", async (t) => {
  const files = { 'package.json': manifest('root'), ...APP, 'entry.js': { symlink: 'app/a.js' } }
  const sources = ['app/node_modules/.pnpm/used@1.0.0/node_modules/used/index.js', 'entry.js']
  const check = ({ bundle, packageManagers }) => {
    t.assert.deepStrictEqual([...bundle.entries], ['entry.js'])
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), sources)
    t.assert.deepStrictEqual(packageManagers, ['pnpm'])
  }
  check(await buildVfsBundle({ vfs: vfsOf(files), cache: store(), entries: ['entry.js'] }))
  // Given, the listing showing it a link: it may lead below, where no listing shows a lockfile.
  check(await buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(files), cache: store(), entries: ['entry.js'] }))
  check(await buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(configured(files, { entries: { 'entry.js': {} } })), cache: store() }))
  // A file there, no link, is refused from the listing, as the directory is.
  await t.assert.rejects(buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient({ ...files, 'entry.js': '' }), cache: store(), entries: ['entry.js'] }), new RegExp(`^Error: buildGitHubBundle: ${GITHUB}@${SHA}: no packageManager given, and none of pnpm-lock\\.yaml, yarn\\.lock, package-lock\\.json, soldeer\\.lock, Cargo\\.lock installs /$`, 'u'))
})

test("stasis bundle --deptree lays out the lockfiles stasis.config.json names, of which detection can't tell one", withTmp(async (t, tmp) => {
  const files = {
    'package.json': manifest('p'),
    'pnpm-lock.yaml': lockfile('.'),
    // Another package manager's, which detection can't tell from pnpm's.
    'yarn.lock': '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\n',
    'src/a.js': "require('./b.js')\n",
    'src/b.js': '',
    'tools/package.json': manifest('tools'),
    'tools/package-lock.json': npmLock('tools', []),
    'tools/cli.js': '',
  }
  const write = (more) => {
    for (const [rel, text] of Object.entries({ ...files, ...more })) {
      mkdirSync(dirname(join(tmp, rel)), { recursive: true })
      writeFileSync(join(tmp, rel), text)
    }
  }
  write({})
  const entries = ['src/a.js', 'tools/cli.js']
  await t.assert.rejects(buildCommandBundle({ cwd: tmp, deptree: true, entries }), /: --deptree lays out the dependencies from a lockfile, and more than one lockfile installs .*: .*\/pnpm-lock\.yaml \(pnpm\), .*\/yarn\.lock \(yarn1\)$/u)
  write({ 'stasis.config.json': json({ lockfiles: ['pnpm-lock.yaml', 'tools/package-lock.json'] }) })
  const bundle = await buildCommandBundle({ cwd: tmp, deptree: true, entries })
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['src/a.js', 'tools/cli.js'])
  t.assert.ok(bundle.sources.has('src/b.js'))
}))

test('stasis bundle --deptree lays out, where no lockfile installs the directory, the lockfile installing the entry', withTmp(async (t, tmp) => {
  for (const [rel, text] of Object.entries({ ...TOOLS, 'tools/package.json': manifest('tools'), 'tools/package-lock.json': npmLock('tools', []), 'tools/cli.js': '' })) {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    writeFileSync(join(tmp, rel), text)
  }
  const bundle = await buildCommandBundle({ cwd: tmp, deptree: true, entries: ['tools/cli.js'] })
  t.assert.deepStrictEqual([...bundle.entries], ['tools/cli.js'])
}))
