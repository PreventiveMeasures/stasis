import { after, before, test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { githubBundleCommand } from '../stasis/src/cmd/github-bundle.js'
import { Vfs, buildVfsBundle, setCacheDir, suggestedEntries } from '../stasis/src/vfs-bundle.js'
import { loadTree, vfsHost } from '../stasis/src/vfs-bundle/tree.js'
import { fakeClient } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'

// @exodus/stasis/vfs-bundle with Soldeer. The fixture's project depends on stasis-sol-lib, a package
// of its own whose zip (registry/) was served as Soldeer's registry serves one, to a real `soldeer
// install` (0.12.0): that wrote the project's soldeer.lock and remappings.txt, and the dependencies
// folder beside it. The zip is seeded into the cache, so nothing is fetched. The oracle: that
// dependencies folder in the project + plain `stasis bundle` must produce the byte-identical bundle.

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'stasis', 'bin', 'stasis.js')
const fixture = join(here, 'fixtures', 'soldeer-bundle')
const FILES = ['foundry.toml', 'soldeer.lock', 'remappings.txt', 'src/Counter.sol', 'test/Counter.t.sol', 'script/Counter.s.sol']
const ENTRIES = ['src', 'test', 'script']

let cacheRoot
let installed
let files
const oracles = {}

// The fixture's project WITHOUT its dependencies folder, in a Vfs whose `/` is its root, with
// `extra` over it (an undefined one left out).
const projectVfs = (extra = {}) => {
  const vfs = new Vfs()
  for (const [path, text] of Object.entries({ ...files, ...extra })) {
    if (text === undefined) continue
    vfs.mkdir(posix.dirname(`/${path}`), { recursive: true })
    vfs.writeFile(`/${path}`, text)
  }
  return vfs
}

const build = (options) => buildVfsBundle({ vfs: projectVfs(), packageManager: 'soldeer', entries: ENTRIES, ...options })

// The fixture's stasis-sol-lib as a git dependency at REV, as `forge soldeer install` writes one.
const REV = '0123456789abcdef0123456789abcdef01234567'
const gitDependency = () => ({
  'soldeer.lock': `[[dependencies]]\nname = "stasis-sol-lib"\nversion = "1.0.0"\ngit = "https://github.com/ExodusOSS/stasis-sol-lib.git"\nrev = "${REV}"\n`,
  'foundry.toml': files['foundry.toml'].replace('stasis-sol-lib = "1.0.0"', `stasis-sol-lib = { version = "1.0.0", git = "https://github.com/ExodusOSS/stasis-sol-lib.git", rev = "${REV}" }`),
})

const bundleOnDisk = async (cwd, args, extraEnv = {}) => {
  const { FOUNDRY_PROFILE: _p, FOUNDRY_REMAPPINGS: _r, DAPP_REMAPPINGS: _d, ...env } = process.env
  const child = spawn(process.execPath, [cli, 'bundle', ...args, ...ENTRIES], { cwd, env: { ...env, ...extraEnv } })
  const stderr = []
  child.stderr.on('data', (d) => stderr.push(d))
  const [status] = await once(child, 'close')
  if (status !== 0) throw new Error(`stasis bundle ${args.join(' ')} failed in ${cwd}: ${Buffer.concat(stderr)}`)
}

// path -> what a dependencies folder holds there: a directory, or a file's mode and bytes.
function listDisk(dir, rel = '') {
  const out = {}
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = posix.join(rel, entry.name)
    if (entry.isDirectory()) Object.assign(out, { [path]: 'directory' }, listDisk(dir, path))
    else out[path] = { mode: statSync(join(dir, path)).mode & 0o777, data: readFileSync(join(dir, path)).toString('base64') }
  }
  return out
}

function listVfs(vfs, dir) {
  const out = {}
  for (const name of vfs.readdir(dir)) {
    const path = posix.join(dir, name)
    const node = vfs.lstat(path)
    const key = path.slice(dir.length + 1)
    if (node.type === 'directory') Object.assign(out, { [key]: 'directory' }, Object.fromEntries(Object.entries(listVfs(vfs, path)).map(([p, v]) => [`${name}/${p}`, v])))
    else out[key] = { mode: node.mode, data: Buffer.from(vfs.readFile(path)).toString('base64') }
  }
  return out
}

before(async () => {
  cacheRoot = await mkdtemp(join(tmpdir(), 'stasis-vfs-bundle-soldeer-cache-'))
  // Where @preventive/upstream caches a Soldeer zip: by its name and version.
  await mkdir(join(cacheRoot, 'soldeer', 'zips'), { recursive: true })
  await cp(join(fixture, 'registry', 'stasis-sol-lib-1.0.0.zip'), join(cacheRoot, 'soldeer', 'zips', 'stasis-sol-lib@1.0.0.zip'))
  setCacheDir(cacheRoot)
  files = Object.fromEntries(await Promise.all(FILES.map(async (f) => [f, await readFile(join(fixture, 'project', f), 'utf8')])))
  installed = await mkdtemp(join(tmpdir(), 'stasis-vfs-bundle-soldeer-'))
  await cp(join(fixture, 'project'), installed, { recursive: true })
  await cp(join(fixture, 'dependencies'), join(installed, 'dependencies'), { recursive: true })
  await Promise.all([['plain', []], ['manifests', ['--manifests']]].map(async ([name, args]) => {
    await bundleOnDisk(installed, [`--output=${join(installed, `${name}.br`)}`, ...args])
    oracles[name] = brotliDecompressSync(await readFile(join(installed, `${name}.br`))).toString('utf8')
  }))
})

after(() => Promise.all([cacheRoot, installed].map((dir) => dir && rm(dir, { recursive: true, force: true }))))

test('soldeer: lays out, into a Vfs of its own, the dependencies folder a real install makes', async (t) => {
  const vfs = projectVfs()
  const tree = await loadTree({ project: vfsHost(vfs), packageManager: 'soldeer', cwd: '/src' })
  t.assert.deepStrictEqual([tree.root, [...tree.projects], tree.packageManagerVersion], ['/', ['.'], '0.12.0'])
  t.assert.deepStrictEqual(tree.stats, { dependencies: 1, files: 6, bytes: 637, links: 0 })
  t.assert.deepStrictEqual(listVfs(tree.vfs, '/dependencies'), listDisk(join(fixture, 'dependencies')))
  t.assert.deepStrictEqual(tree.vfs.readdir('/'), ['dependencies'])
  t.assert.equal(vfs.isDirectory('/dependencies'), false, 'the project\'s Vfs is only read')
  t.assert.deepStrictEqual(tree.host.readdir('/').map((d) => d.name), ['dependencies', 'foundry.toml', 'remappings.txt', 'script', 'soldeer.lock', 'src', 'test'])
  t.assert.equal(tree.host.stat('/dependencies/stasis-sol-lib-1.0.0/script/deploy.sh').mode & 0o777, 0o755)
})

test('buildVfsBundle builds, from soldeer.lock alone, the byte-identical bundle a real install yields', async (t) => {
  const built = await build()
  t.assert.equal(built.bundle.serialize(), oracles.plain)
  // Its zip's integrity, the checksum soldeer.lock locks, as a build from disk records it too.
  const checksum = /checksum = "([\da-f]{64})"/u.exec(files['soldeer.lock'])[1]
  t.assert.equal(built.bundle.modules.get('dependencies/stasis-sol-lib-1.0.0').integrity, `sha256-${Buffer.from(checksum, 'hex').toString('base64')}`)
  t.assert.equal(built.lockfile, undefined, 'a Solidity bundle has no lockfile')
  t.assert.deepStrictEqual(built.stats, { dependencies: 1, files: 6, bytes: 637, links: 0, unpacked: 1 })
  t.assert.equal((await build({ manifests: true })).bundle.serialize(), oracles.manifests, 'with the manifests too')
})

test('stasis bundle --deptree builds, from a checkout without its dependencies folder, the byte-identical bundle, and writes nothing else in it', withTmp(async (t, checkout) => {
  // In this process, so the zip comes from the cache seeded above, which holds it already: it is
  // not written again.
  await cp(join(fixture, 'project'), checkout, { recursive: true })
  const zips = () => readdirSync(join(cacheRoot, 'soldeer', 'zips'))
  const cached = zips()
  const warn = t.mock.method(console, 'warn', () => {})
  await bundleCommand({ cwd: checkout, entries: ENTRIES, deptree: true, env: {}, output: 'out.br' })
  await bundleCommand({ cwd: checkout, entries: ENTRIES, deptree: true, env: {}, output: 'manifests.br', manifests: true })
  t.assert.equal(brotliDecompressSync(await readFile(join(checkout, 'out.br'))).toString('utf8'), oracles.plain)
  t.assert.equal(brotliDecompressSync(await readFile(join(checkout, 'manifests.br'))).toString('utf8'), oracles.manifests)
  t.assert.match(warn.mock.calls[0].arguments[0], /^\[stasis\] Unpacked 1 of 1 packages: 6 files, /u)
  t.assert.deepStrictEqual(readdirSync(checkout).toSorted(), [...readdirSync(join(fixture, 'project')), 'manifests.br', 'out.br'].toSorted(), 'no dependencies folder is written')
  t.assert.deepStrictEqual(zips(), cached)
}))

test("the CLI's stasis bundle --deptree reads the zip from its cache (STASIS_CACHE_DIR), fetching nothing", withTmp(async (t, checkout) => {
  // stasis-sol-lib is on no registry: a build that fetched its zip would fail.
  await cp(join(fixture, 'project'), checkout, { recursive: true })
  await bundleOnDisk(checkout, ['--deptree', '--output=out.br'], { STASIS_CACHE_DIR: cacheRoot })
  t.assert.equal(brotliDecompressSync(await readFile(join(checkout, 'out.br'))).toString('utf8'), oracles.plain)
}))

test('stasis bundle --deptree of a Solidity build, which has no stasis lockfile, takes any lock mode', withTmp(async (t, checkout) => {
  await cp(join(fixture, 'project'), checkout, { recursive: true })
  t.mock.method(console, 'warn', () => {})
  for (const lock of ['replace', 'frozen']) {
    // eslint-disable-next-line no-await-in-loop -- one mode at a time
    await bundleCommand({ cwd: checkout, entries: ENTRIES, deptree: true, env: { EXODUS_STASIS_LOCK: lock }, output: `${lock}.br` })
    t.assert.equal(brotliDecompressSync(readFileSync(join(checkout, `${lock}.br`))).toString('utf8'), oracles.plain, lock)
  }
}))

test('--lockfile-only writes a Solidity bundle\'s lockfile where none is, the same of soldeer.lock as of the dependencies folder, and reads none', withTmp(async (t, dir) => {
  t.mock.method(console, 'warn', () => {})
  const [laidOut, onDisk, github] = ['deptree', 'disk', 'github'].map((name) => join(dir, name))
  await Promise.all([cp(join(fixture, 'project'), laidOut, { recursive: true }), cp(installed, onDisk, { recursive: true }), mkdir(github)])
  // In this process, so the zip comes from the cache seeded above.
  await bundleCommand({ cwd: laidOut, entries: ENTRIES, deptree: true, env: {}, lockfileOnly: true })
  await bundleCommand({ cwd: onDisk, entries: ENTRIES, env: {}, lockfileOnly: true })
  await githubBundleCommand({ cwd: github, env: {}, github: 'ExodusOSS/example', sha: 'a'.repeat(40), packageManager: 'soldeer', client: fakeClient(files), entries: ENTRIES, lockfile: 'stasis.lock.json', lockfileOnly: true })
  const written = await readFile(join(laidOut, 'stasis.lock.json'), 'utf8')
  t.assert.equal(await readFile(join(onDisk, 'stasis.lock.json'), 'utf8'), written)
  const { repo: _repo, ...fromGithub } = JSON.parse(await readFile(join(github, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(fromGithub, JSON.parse(written))
  t.assert.deepStrictEqual(readdirSync(laidOut).toSorted(), [...readdirSync(join(fixture, 'project')), 'stasis.lock.json'].toSorted(), 'no bundle written')
  // The bundle's entries and dependency, held to soldeer.lock's checksum.
  const lock = Lockfile.parse(written)
  const bundle = Bundle.parse(oracles.plain)
  t.assert.deepStrictEqual([[...lock.entries], [...lock.modules.keys()]], [[...bundle.entries], [...bundle.modules.keys()]])
  const dependency = 'dependencies/stasis-sol-lib-1.0.0'
  t.assert.equal(lock.modules.get(dependency).integrity, bundle.modules.get(dependency).integrity)
  t.assert.ok(lock.modules.get(dependency).integrity.startsWith('sha256-'))
  // One there is not read, but refused.
  await t.assert.rejects(bundleCommand({ cwd: laidOut, entries: ENTRIES, deptree: true, env: {}, lockfileOnly: true }), { message: 'bundleCommand: stasis.lock.json is there, and no lockfile is read for a Solidity or Rust build: remove it to write it anew' })
  await t.assert.rejects(bundleCommand({ cwd: onDisk, entries: ENTRIES, env: {}, lockfile: 'stasis.lock.json', output: 'again.br' }), { message: 'bundleCommand: stasis.lock.json is there, and no lockfile is read for a Solidity or Rust build: remove it to write it anew' })
  t.assert.ok(!readdirSync(onDisk).includes('again.br'), 'nothing written')
}))

test("stasis bundle --deptree --add holds what the bundle there records to the tree, a Soldeer zip's checksum, of a package it bundles none of too", withTmp(async (t, checkout) => {
  await cp(join(fixture, 'project'), checkout, { recursive: true })
  mkdirSync(join(checkout, 'alone'))
  writeFileSync(join(checkout, 'alone', 'Alone.sol'), 'pragma solidity ^0.8.20;\n\ncontract Alone {}\n')
  t.mock.method(console, 'warn', () => {})
  const LIB = 'dependencies/stasis-sol-lib-1.0.0'
  const add = (entries = ENTRIES, output = 'out.br') => bundleCommand({ cwd: checkout, entries, deptree: true, env: {}, output, add: true })
  const read = () => JSON.parse(brotliDecompressSync(readFileSync(join(checkout, 'out.br'))))
  await add()
  const { integrity } = read().sources[LIB]
  t.assert.match(integrity, /^sha256-/u)
  /* eslint-disable no-await-in-loop -- each build adds to the bundle the one before left */
  for (const entries of [ENTRIES, ['alone']]) {
    await add(entries)
    t.assert.equal(read().sources[LIB].integrity, integrity, `kept: ${entries}`)
    const other = read()
    other.sources[LIB].integrity = `sha256-${'A'.repeat(43)}=`
    writeFileSync(join(checkout, 'other.br'), brotliCompressSync(JSON.stringify(other)))
    await t.assert.rejects(add(entries, 'other.br'), /other\.br: module 'dependencies\/stasis-sol-lib-1\.0\.0' \(recorded vs installed\) integrity mismatch/u, `another: ${entries}`)
  }
  /* eslint-enable no-await-in-loop */
}))

test("buildVfsBundle with soldeer takes stasis.config.json's installDevDependencies, and leaves nothing out: Soldeer has no devDependencies", async (t) => {
  const values = [true, false]
  const builts = await Promise.all(values.map((installDevDependencies) => build({ vfs: projectVfs({ 'stasis.config.json': `${JSON.stringify({ installDevDependencies })}\n` }) })))
  for (const [i, built] of builts.entries()) t.assert.equal(built.bundle.serialize(), oracles.plain, `installDevDependencies: ${values[i]}`)
  await t.assert.rejects(build({ vfs: projectVfs({ 'stasis.config.json': '{"installDevDependencies":"no"}\n' }) }), /^TypeError: stasis\.config\.json: installDevDependencies must be true or false, got "no"$/u)
})

test('buildVfsBundle detects Soldeer from soldeer.lock, and refuses to choose beside another lockfile', async (t) => {
  const built = await build({ packageManager: undefined })
  t.assert.equal(built.packageManager, 'soldeer')
  t.assert.equal(built.bundle.serialize(), oracles.plain)
  await t.assert.rejects(build({ packageManager: undefined, vfs: projectVfs({ 'yarn.lock': '# yarn lockfile v1\n' }) }), /^Error: buildVfsBundle: no packageManager given, and more than one lockfile installs \/: \/yarn\.lock \(yarn1\), \/soldeer\.lock \(soldeer\)$/u)
})

test('buildVfsBundle builds with the default profile and no remappings from the environment, whatever env says', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const toml = files['foundry.toml'].replace('[profile.default]', '[profile.ci]\nremappings = ["stasis-sol-lib/=src/"]\n\n[profile.default]')
  const built = await build({ vfs: projectVfs({ 'foundry.toml': toml }), env: { FOUNDRY_PROFILE: 'ci', FOUNDRY_REMAPPINGS: 'stasis-sol-lib/=src/', DAPP_REMAPPINGS: 'stasis-sol-lib/=src/' } })
  t.assert.equal(built.bundle.serialize(), (await build({ vfs: projectVfs({ 'foundry.toml': toml }) })).bundle.serialize())
  t.assert.deepStrictEqual(warn.mock.calls.map((call) => call.arguments[0]).filter((line) => /environment/u.test(line)), [])
})

test('suggestedEntries suggests the .sol entry points, not its tests or scripts, which build the bundle src/ does', async (t) => {
  const entries = await suggestedEntries({ vfs: projectVfs() })
  t.assert.deepStrictEqual(entries, ['src/Counter.sol'])
  t.assert.equal((await build({ entries })).bundle.serialize(), (await build({ entries: ['src'] })).bundle.serialize())
})

test('whatever the project holds as installed is ignored: a tampered dependencies folder does not reach the bundle', async (t) => {
  const tampered = { 'dependencies/stasis-sol-lib-1.0.0/src/Lib.sol': 'library Lib {} // TAMPERED\n', 'dependencies/other-1.0.0/src/X.sol': '' }
  t.assert.equal((await build({ vfs: projectVfs(tampered) })).bundle.serialize(), oracles.plain)
  // Nor a node_modules another package manager installed: Soldeer reproduces none.
  const imported = projectVfs({ 'node_modules/@evil/pkg/X.sol': 'library X {}\n', 'src/Counter.sol': files['src/Counter.sol'].replace('import {Lib}', 'import "@evil/pkg/X.sol";\nimport {Lib}') })
  await t.assert.rejects(build({ vfs: imported }), /Unresolved import: @evil\/pkg\/X\.sol from src\/Counter\.sol/u)
})

test('soldeer: writes the remappings.txt `soldeer install` leaves, and refuses a foundry.toml it would edit', async (t) => {
  // Each remappings.txt here is the one a real `soldeer install` (0.12.0) left.
  const served = async (extra) => {
    const { host } = await loadTree({ project: vfsHost(projectVfs(extra)), packageManager: 'soldeer', cwd: '/' })
    return host.stat('/remappings.txt') === null ? null : host.readFile('/remappings.txt').toString()
  }
  const toml = (edit) => ({ 'foundry.toml': edit(files['foundry.toml']) })
  const settled = 'stasis-sol-lib/=dependencies/stasis-sol-lib-1.0.0/\n'
  t.assert.equal(await served(), settled)
  t.assert.equal(await served({ 'remappings.txt': undefined }), settled)
  t.assert.equal(await served({ 'remappings.txt': 'zzz/=lib/zzz/\nstasis-sol-lib/=dependencies/stasis-sol-lib-0.9.0/src/\r\nno-equals-line\nalpha/=src/\n' }), 'alpha/=src/\nstasis-sol-lib/=dependencies/stasis-sol-lib-0.9.0/src/\nstasis-sol-lib/=dependencies/stasis-sol-lib-1.0.0/\nzzz/=lib/zzz/\n')
  t.assert.equal(await served({ 'remappings.txt': 'other/=lib/stasis-sol-lib-1.0.0/src/\n' }), 'other/=dependencies/stasis-sol-lib-1.0.0/src/\n')
  t.assert.equal(await served({ 'remappings.txt': undefined, ...toml((text) => text.replace('remappings_version = false', 'remappings_version = true\nremappings_prefix = "@"')) }), '@stasis-sol-lib-1.0.0/=dependencies/stasis-sol-lib-1.0.0/\n')
  t.assert.equal(await served({ 'remappings.txt': 'zzz/=lib/zzz/\n', ...toml((text) => text.replace('remappings_version = false', 'remappings_version = false\nremappings_regenerate = true')) }), settled)
  // The bundle is built over it, as over the real install's.
  t.assert.equal((await build({ vfs: projectVfs({ 'remappings.txt': undefined }), manifests: true })).bundle.serialize(), oracles.manifests)

  // What it would edit in foundry.toml, which is not written here, is refused.
  await t.assert.rejects(served(toml((text) => text.replace('libs = ["dependencies"]\n', ''))), /^Error: \/foundry\.toml: \[profile\.default\] libs holds no "dependencies", which `soldeer install` adds$/u)
  const config = (text) => text.replace('remappings_version = false', 'remappings_version = false\nremappings_location = "config"')
  await t.assert.rejects(served({ 'remappings.txt': undefined, ...toml(config) }), /^Error: \/foundry\.toml: \[profile\.default\] remappings are not as `soldeer install` leaves them$/u)
  t.assert.equal(await served({ 'remappings.txt': undefined, ...toml((text) => config(text).replace('libs = ["dependencies"]', 'libs = ["dependencies"]\nremappings = ["stasis-sol-lib/=dependencies/stasis-sol-lib-1.0.0/"]')) }), null)
  await t.assert.rejects(served(toml(config)), /^Error: \/remappings\.txt: `soldeer install` removes it, as remappings_location is "config"$/u)
  // As is a remapping only Rust's semver could tell Soldeer rewrites.
  await t.assert.rejects(served({ 'remappings.txt': 'x/=dependencies/stasis-sol-lib-0.9.0/\n', ...toml((text) => text.replace('stasis-sol-lib = "1.0.0"', 'stasis-sol-lib = "^1.0.0"')) }), /"x\/=dependencies\/stasis-sol-lib-0\.9\.0\/" names stasis-sol-lib-0\.9\.0, which `soldeer install` may rewrite to dependencies\/stasis-sol-lib-1\.0\.0$/u)
})

test('a zip that does not match soldeer.lock\'s checksum fails closed', async (t) => {
  const lockfile = files['soldeer.lock'].replace(/checksum = "[\da-f]+"/u, `checksum = "${'0'.repeat(64)}"`)
  await t.assert.rejects(build({ vfs: projectVfs({ 'soldeer.lock': lockfile }) }), /dependencies\["stasis-sol-lib"\]: getZip: integrity mismatch/u)
})

test('soldeer: installs from the nearest foundry.toml or soldeer.toml, never above the git repository\'s root', async (t) => {
  const vfs = new Vfs()
  for (const [path, text] of Object.entries({ '/foundry.toml': files['foundry.toml'], '/soldeer.lock': files['soldeer.lock'], '/repo/sub/src/A.sol': '' })) {
    vfs.mkdir(posix.dirname(path), { recursive: true })
    vfs.writeFile(path, text)
  }
  t.assert.equal((await loadTree({ project: vfsHost(vfs), packageManager: 'soldeer', cwd: '/repo/sub/src' })).root, '/')
  // Soldeer reads no package.json: one between cwd and the root makes no project of its own.
  vfs.writeFile('/repo/sub/package.json', '{"name":"sub","version":"1.0.0"}\n')
  t.assert.equal((await loadTree({ project: vfsHost(vfs), packageManager: 'soldeer', cwd: '/repo/sub/src' })).root, '/')
  vfs.mkdir('/repo/.git')
  await t.assert.rejects(loadTree({ project: vfsHost(vfs), packageManager: 'soldeer', cwd: '/repo/sub/src' }), (err) => err.message === 'no soldeer.lock found in /repo, where /repo/sub/src is installed from')
})

test('buildVfsBundle with soldeer fetches a git dependency from GitHub through the client given', async (t) => {
  // GitHub's tarball of that commit's tree: the files the registry's zip of the same version holds.
  const checkout = Object.fromEntries(Object.entries(listDisk(join(fixture, 'dependencies', 'stasis-sol-lib-1.0.0')))
    .filter(([, node]) => node !== 'directory').map(([path, { data }]) => [path, Buffer.from(data, 'base64').toString('utf8')]))
  const client = fakeClient(checkout)
  const built = await build({ vfs: projectVfs(gitDependency()), client })
  // The tree read off the commit itself, and GitHub's tarball of that tree.
  t.assert.deepStrictEqual(client.calls, [['getCommitTree', 'ExodusOSS/stasis-sol-lib', REV], ['getRepoTreeTarball', 'ExodusOSS/stasis-sol-lib', 'tree:']])
  const json = JSON.parse(built.bundle.serialize())
  const dep = json.sources['dependencies/stasis-sol-lib-1.0.0']
  t.assert.deepStrictEqual(dep.repo, { github: 'ExodusOSS/stasis-sol-lib', directory: '', commit: REV }, 'the root of the repository it is fetched from, at the lockfile rev')
  delete dep.repo
  // A registry install's records its zip's integrity, which a git checkout has none of.
  const zipped = JSON.parse(oracles.plain)
  delete zipped.sources['dependencies/stasis-sol-lib-1.0.0'].integrity
  t.assert.deepStrictEqual(json, zipped, 'else the bundle a registry install of the same files yields')
})

test('buildVfsBundle with soldeer refuses, naming the file, what it cannot reproduce, and checks its entries first', async (t) => {
  const git = gitDependency()
  await t.assert.rejects(build({ vfs: projectVfs(git), entries: ['src/Typo.sol'] }), /^Error: entry not found: \/src\/Typo\.sol/u)
  // A git dependency is fetched through a client (deptree's `github`): with none, refused before any fetch.
  await t.assert.rejects(build({ vfs: projectVfs(git) }), /^TypeError: github must be a GitHub client from createClient, which a git dependency is fetched through/u)
  await t.assert.rejects(build({ vfs: projectVfs({ 'soldeer.lock': git['soldeer.lock'] }) }), (err) => err.message === '/soldeer.lock: config.dependencies["stasis-sol-lib"]: a registry dependency, whose entry is a git one')
  await t.assert.rejects(build({ vfs: projectVfs({ 'soldeer.lock': '[[dependencies]\n' }) }), (err) => err.message.startsWith('/soldeer.lock: ') && err.cause?.name === 'TomlError')
  await t.assert.rejects(build({ packageManagerVersion: '0.11.0' }), /host\.soldeer: Soldeer "0\.11\.0" is not supported/u)
  const { 'soldeer.lock': _, ...unlocked } = files
  const vfs = new Vfs()
  for (const [path, text] of Object.entries(unlocked)) {
    vfs.mkdir(posix.dirname(`/${path}`), { recursive: true })
    vfs.writeFile(`/${path}`, text)
  }
  await t.assert.rejects(buildVfsBundle({ vfs, packageManager: 'soldeer', entries: ENTRIES }), (err) => err.message === 'no soldeer.lock found in /, where / is installed from')
})

test('buildVfsBundle with soldeer puts `repo` on the Bundle', async (t) => {
  const repo = { github: 'ExodusOSS/stasis', directory: 'tests/fixtures/soldeer-bundle/project', commit: 'a'.repeat(40) }
  t.assert.deepStrictEqual({ ...(await build({ repo })).bundle.repo }, repo)
  t.assert.equal((await build()).bundle.repo, undefined)
})
