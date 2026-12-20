import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { compress } from '@preventive/archive/compression.js'
import { pack } from '@preventive/archive/tar.js'

import { Vfs, buildGitHubBundle, buildVfsBundle } from '../stasis/src/vfs-bundle.js'
import { fakeClient } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'

// Solidity built of a JS lockfile's tree, its imports resolved through node_modules as Hardhat's and forge's are, alone
// or beside JS entries. The packages are kept in a cache store of the test's, so nothing is fetched.

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'stasis', 'bin', 'stasis.js')
const encoder = new TextEncoder()
const json = (value) => `${JSON.stringify(value, null, 2)}\n`
const GITHUB = 'ExodusOSS/example'
const SHA = 'a'.repeat(40)

async function published(name, files, manifest = {}) {
  const all = { 'package.json': json({ name, version: '1.0.0', ...manifest }), ...files }
  const tarball = await compress(pack(Object.entries(all).map(([path, text]) => ({ name: `package/${path}`, data: encoder.encode(text), mode: 0o644 }))), 'gzip')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  const url = `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-1.0.0.tgz`
  return { name, tarball, integrity, url, document: { name, version: '1.0.0', dist: { tarball: url, integrity } } }
}

const OZ_FILES = { 'token/Token.sol': 'pragma solidity ^0.8.0;\nimport "../utils/Ctx.sol";\ncontract Token {}\n', 'utils/Ctx.sol': 'pragma solidity ^0.8.0;\n' }
const PACKAGES = await Promise.all([
  published('@oz/contracts', OZ_FILES),
  published('lib-js', { 'index.js': 'module.exports = 1\n' }, { main: 'index.js' }),
])
const OZ = PACKAGES[0]

function store() {
  const calls = []
  const kept = new Map(PACKAGES.flatMap(({ name, tarball, document }) => [[`npm/tarballs ${name}@1.0.0`, tarball], [`npm/versions ${name}@1.0.0`, document]]))
  return {
    calls,
    async read(type, key) {
      calls.push(`${type} ${key}`)
      return kept.get(`${type} ${key}`)
    },
    async write() {},
  }
}
// The packages a bundle holds, by name: pnpm's are under node_modules/.pnpm/.
const packagesOf = ({ modules }) => [...modules.keys()].filter((dir) => dir !== '.').map((dir) => dir.split('node_modules/').at(-1)).toSorted()
const tarballs = ({ calls }) => calls.filter((call) => call.startsWith('npm/tarballs ')).map((call) => call.slice('npm/tarballs '.length, -'@1.0.0'.length)).toSorted()

const DEPENDENCIES = Object.fromEntries(PACKAGES.map(({ name }) => [name, '1.0.0']))
const LOCKFILES = {
  pnpm: ['pnpm-lock.yaml', [
    "lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '',
    'importers:', '', '  .:', '    dependencies:', ...PACKAGES.flatMap(({ name }) => [`      '${name}':`, '        specifier: 1.0.0', '        version: 1.0.0']), '',
    'packages:', '', ...PACKAGES.flatMap(({ name, integrity }) => [`  '${name}@1.0.0':`, `    resolution: {integrity: ${integrity}}`, '']),
    'snapshots:', '', ...PACKAGES.flatMap(({ name }) => [`  '${name}@1.0.0': {}`, '']),
  ].join('\n')],
  npm: ['package-lock.json', json({
    name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: { '': { name: 'p', version: '1.0.0', dependencies: DEPENDENCIES }, ...Object.fromEntries(PACKAGES.map(({ name, url, integrity }) => [`node_modules/${name}`, { version: '1.0.0', resolved: url, integrity }])) },
  })],
}

const SOURCES = {
  'contracts/A.sol': 'pragma solidity ^0.8.0;\nimport "@oz/contracts/token/Token.sol";\ncontract A is Token {}\n',
  'src/index.js': "module.exports = require('lib-js')\n",
}
const projectFiles = (packageManager, extra = {}) => {
  const [name, text] = LOCKFILES[packageManager]
  return { 'package.json': json({ name: 'p', version: '1.0.0', dependencies: DEPENDENCIES }), [name]: text, ...SOURCES, ...extra }
}
const vfsOf = (files) => {
  const vfs = new Vfs()
  for (const [path, text] of Object.entries(files)) {
    vfs.mkdir(posix.dirname(`/${path}`), { recursive: true })
    vfs.writeFile(`/${path}`, text)
  }
  return vfs
}
const configured = (entries) => ({ 'stasis.config.json': json({ entries: Object.fromEntries(entries.map((entry) => [entry, {}])) }) })

for (const packageManager of ['pnpm', 'npm']) {
  test(`${packageManager}: a .sol entry imports a package's .sol files from the tree's node_modules, pinned to the lockfile`, async (t) => {
    const cache = store()
    const built = await buildVfsBundle({ vfs: vfsOf(projectFiles(packageManager)), entries: ['contracts/A.sol'], cache, lazy: false })
    t.assert.equal(built.packageManager, packageManager)
    t.assert.deepStrictEqual([...built.bundle.sources.keys()], ['contracts/A.sol', 'node_modules/@oz/contracts/token/Token.sol', 'node_modules/@oz/contracts/utils/Ctx.sol'])
    const { name, version, ecosystem, integrity } = built.bundle.modules.get('node_modules/@oz/contracts')
    t.assert.deepStrictEqual({ name, version, ecosystem, integrity }, { name: '@oz/contracts', version: '1.0.0', ecosystem: 'npm', integrity: OZ.integrity })
    // Lazily, only the package it imports is fetched, for the same bundle.
    const lazy = store()
    t.assert.equal((await buildVfsBundle({ vfs: vfsOf(projectFiles(packageManager)), entries: ['contracts/A.sol'], cache: lazy, lazy: true })).bundle.serialize(), built.bundle.serialize())
    t.assert.deepStrictEqual(tarballs(lazy), ['@oz/contracts'])
  })

  test(`${packageManager}: JS and Solidity entries, given together or in stasis.config.json, are built of one tree and merged`, async (t) => {
    const entries = ['src/index.js', 'contracts/A.sol']
    const given = await buildVfsBundle({ vfs: vfsOf(projectFiles(packageManager)), entries, cache: store() })
    t.assert.deepStrictEqual([...given.bundle.entries].toSorted(), entries.toSorted())
    t.assert.deepStrictEqual(packagesOf(given.bundle), ['@oz/contracts', 'lib-js'])
    t.assert.deepStrictEqual(given.packageManagers, [packageManager])
    const fromConfig = await buildVfsBundle({ vfs: vfsOf(projectFiles(packageManager, configured(entries))), cache: store() })
    t.assert.deepStrictEqual(Object.keys(JSON.parse(fromConfig.bundle.serialize()).modules), Object.keys(JSON.parse(given.bundle.serialize()).modules))
    // Prisma Clients are generated for the JS builds: asked for, a Solidity build beside one is no refusal.
    await buildVfsBundle({ vfs: vfsOf(projectFiles(packageManager)), entries, cache: store(), generate: ['prisma'] })
    await t.assert.rejects(buildVfsBundle({ vfs: vfsOf(projectFiles(packageManager)), entries: ['contracts/A.sol'], cache: store(), generate: ['prisma'] }), /^Error: buildVfsBundle: --generate is only valid for JS bundles$/u)
    // A JS option is the JS entries' alone, as `stasis bundle` takes it.
    await t.assert.rejects(buildVfsBundle({ vfs: vfsOf(projectFiles(packageManager)), entries, cache: store(), typescript: true }), /^Error: buildVfsBundle: --typescript is only valid for JS bundles$/u)
  })
}

test('buildGitHubBundle builds .sol entries of a JS lockfile, its path from the package.json nearest it, alone or beside JS ones', async (t) => {
  const files = { 'package.json': json({ name: 'root', version: '1.0.0', private: true }), ...Object.fromEntries(Object.entries(projectFiles('npm')).map(([path, text]) => [`app/${path}`, text])) }
  const build = (options) => buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(files), cache: store(), ...options })
  const fromPath = await build({ path: 'app/contracts/A.sol' })
  t.assert.deepStrictEqual([fromPath.packageManager, fromPath.directory, [...fromPath.bundle.entries]], ['npm', 'app', ['contracts/A.sol']])
  t.assert.equal(fromPath.bundle.serialize(), (await build({ directory: 'app', entries: ['contracts/A.sol'] })).bundle.serialize())
  const mixed = await build({ path: 'app/contracts/A.sol', entries: ['src/index.js'] })
  t.assert.deepStrictEqual([...mixed.bundle.entries].toSorted(), ['contracts/A.sol', 'src/index.js'])
  t.assert.deepStrictEqual(packagesOf(mixed.bundle), ['@oz/contracts', 'lib-js'])
})

test('stasis bundle --deptree builds .sol entries of a JS lockfile, beside JS ones, as from the installed tree', withTmp(async (t, tmp) => {
  // A workspace package ships the .sol files, so nothing is fetched.
  const lock = {
    name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'p', version: '1.0.0', workspaces: ['packages/*'] },
      'node_modules/@oz/contracts': { resolved: 'packages/oz', link: true },
      'packages/oz': { name: '@oz/contracts', version: '1.0.0' },
    },
  }
  const files = {
    'package.json': json({ name: 'p', version: '1.0.0', workspaces: ['packages/*'] }),
    'package-lock.json': json(lock),
    'packages/oz/package.json': json({ name: '@oz/contracts', version: '1.0.0', main: 'index.js' }),
    'packages/oz/index.js': 'module.exports = 1\n',
    ...Object.fromEntries(Object.entries(OZ_FILES).map(([path, text]) => [`packages/oz/${path}`, text])),
    'contracts/A.sol': SOURCES['contracts/A.sol'],
    'src/index.js': "module.exports = require('@oz/contracts')\n",
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, path)), { recursive: true })
    writeFileSync(join(tmp, path), text)
  }
  const bundled = async (output, ...args) => {
    const child = spawn(process.execPath, [cli, 'bundle', `--output=${output}`, ...args], { cwd: tmp })
    const stderr = []
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    const [status] = await once(child, 'close')
    t.assert.equal(status, 0, Buffer.concat(stderr).toString('utf8'))
    return brotliDecompressSync(readFileSync(join(tmp, output))).toString('utf8')
  }
  const entries = [['contracts/A.sol'], ['src/index.js', 'contracts/A.sol']]
  const laidOut = await Promise.all(entries.map((given, i) => bundled(`deptree-${i}.br`, '--deptree', ...given)))
  const mixed = JSON.parse(laidOut[1])
  t.assert.deepStrictEqual(mixed.entries.toSorted(), ['contracts/A.sol', 'src/index.js'])
  t.assert.deepStrictEqual(Object.keys(mixed.formats).toSorted(), ['contracts/A.sol', 'node_modules/@oz/contracts/token/Token.sol', 'node_modules/@oz/contracts/utils/Ctx.sol', 'packages/oz/index.js', 'src/index.js'])
  // Installed, as npm links the workspace package.
  mkdirSync(join(tmp, 'node_modules', '@oz'), { recursive: true })
  symlinkSync('../../packages/oz', join(tmp, 'node_modules', '@oz', 'contracts'))
  t.assert.deepStrictEqual(await Promise.all(entries.map((given, i) => bundled(`installed-${i}.br`, ...given))), laidOut)
}))
