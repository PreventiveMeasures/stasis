import { after, before, test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { Vfs, buildGitHubBundle, buildVfsBundle, setCacheDir, suggestedEntries } from '../stasis/src/vfs-bundle.js'
import { loadTree, vfsHost } from '../stasis/src/vfs-bundle/tree.js'
import { fakeClient, json, lockfile } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'

// @exodus/stasis/vfs-bundle with Cargo. The fixture's project is a workspace of a binary and a path
// crate, depending on cfg-if, itoa (twice: 1.x and, renamed, 0.4) and scopeguard from crates.io:
// registry/ holds the .crate files `cargo vendor` (1.97.0) fetched, and vendor/ what it wrote beside
// Cargo.lock. The .crate files are seeded into the cache, so nothing is fetched. The oracle: that
// vendor/ in the project + plain `stasis bundle` must produce the byte-identical bundle.

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'stasis', 'bin', 'stasis.js')
const fixture = join(here, 'fixtures', 'cargo-bundle')
const FILES = ['Cargo.toml', 'Cargo.lock', 'src/main.rs', 'crates/util/Cargo.toml', 'crates/util/src/lib.rs']
const ENTRIES = ['src/main.rs', 'crates/util/src/lib.rs']
const GITHUB = 'ExodusOSS/example'
const SHA = 'a'.repeat(40)

let cacheRoot
let installed
let files
const oracles = {}

// The fixture's project WITHOUT its vendor/, in a Vfs whose `/` is its root, with `extra` over it
// (an undefined one left out).
const projectVfs = (extra = {}) => {
  const vfs = new Vfs()
  for (const [path, text] of Object.entries({ ...files, ...extra })) {
    if (text === undefined) continue
    vfs.mkdir(posix.dirname(`/${path}`), { recursive: true })
    vfs.writeFile(`/${path}`, text)
  }
  return vfs
}

const build = (options) => buildVfsBundle({ vfs: projectVfs(), packageManager: 'cargo', entries: ENTRIES, ...options })

// Cargo.lock with cfg-if's checksum replaced.
const lockedTo = (checksum) => files['Cargo.lock'].replace(/(name = "cfg-if"\n.*\n.*\nchecksum = ")[\da-f]+/u, `$1${checksum}`)

// What the shell sets that a build from disk reads, left out: the oracle is the project as it is.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:CARGO_|RUSTFLAGS$|RUSTC)/u.test(key)))

const bundleOnDisk = async (cwd, args, extraEnv = {}) => {
  const child = spawn(process.execPath, [cli, 'bundle', ...args, ...ENTRIES], { cwd, env: { ...cleanEnv(), ...extraEnv } })
  const stderr = []
  child.stderr.on('data', (d) => stderr.push(d))
  const [status] = await once(child, 'close')
  if (status !== 0) throw new Error(`stasis bundle ${args.join(' ')} failed in ${cwd}: ${Buffer.concat(stderr)}`)
}

// path -> what a vendor/ holds there: a directory, or a file's mode and bytes.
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
  cacheRoot = await mkdtemp(join(tmpdir(), 'stasis-vfs-bundle-cargo-cache-'))
  // Where @preventive/upstream caches a .crate: by its name and version.
  await mkdir(join(cacheRoot, 'cargo', 'crates'), { recursive: true })
  await Promise.all(readdirSync(join(fixture, 'registry')).map((file) => {
    const [, name, version] = /^(.+)-(\d+\.\d+\.\d+)\.crate$/u.exec(file)
    return cp(join(fixture, 'registry', file), join(cacheRoot, 'cargo', 'crates', `${name}@${version}.crate`))
  }))
  setCacheDir(cacheRoot)
  files = Object.fromEntries(await Promise.all(FILES.map(async (f) => [f, await readFile(join(fixture, 'project', f), 'utf8')])))
  installed = await mkdtemp(join(tmpdir(), 'stasis-vfs-bundle-cargo-'))
  await cp(join(fixture, 'project'), installed, { recursive: true })
  await cp(join(fixture, 'vendor'), join(installed, 'vendor'), { recursive: true })
  await Promise.all([['plain', []], ['manifests', ['--cargo-manifests']]].map(async ([name, args]) => {
    await bundleOnDisk(installed, [`--output=${join(installed, `${name}.br`)}`, ...args])
    oracles[name] = brotliDecompressSync(await readFile(join(installed, `${name}.br`))).toString('utf8')
  }))
})

after(() => Promise.all([cacheRoot, installed].map((dir) => dir && rm(dir, { recursive: true, force: true }))))

test('cargo: lays out, into a Vfs of its own, the vendor/ a real `cargo vendor` makes', async (t) => {
  const vfs = projectVfs()
  const tree = await loadTree({ project: vfsHost(vfs), packageManager: 'cargo', cwd: '/src' })
  t.assert.deepStrictEqual([tree.root, [...tree.projects], tree.packageManagerVersion], ['/', ['.'], '1.99.0'])
  t.assert.deepStrictEqual(tree.stats, { packages: 6, vendored: 4, files: 53, bytes: 155_555 })
  t.assert.deepStrictEqual(listVfs(tree.vfs, '/vendor'), listDisk(join(fixture, 'vendor')))
  t.assert.deepStrictEqual(tree.vfs.readdir('/'), ['vendor'])
  t.assert.equal(vfs.isDirectory('/vendor'), false, "the project's Vfs is only read")
  t.assert.deepStrictEqual(tree.host.readdir('/').map((d) => d.name), ['Cargo.lock', 'Cargo.toml', 'crates', 'src', 'vendor'])
  // From a workspace member, the workspace's root, where its Cargo.lock is.
  t.assert.equal((await loadTree({ project: vfsHost(vfs), packageManager: 'cargo', cwd: '/crates/util/src' })).root, '/')
})

test('buildVfsBundle builds, from Cargo.lock alone, the byte-identical bundle a real `cargo vendor` yields', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const built = await build()
  t.assert.equal(built.bundle.serialize(), oracles.plain)
  // Each crate's integrity, the checksum Cargo.lock locks, as a build from disk records it too.
  const checksum = /name = "cfg-if"\n.*\n.*\nchecksum = "([\da-f]{64})"/u.exec(files['Cargo.lock'])[1]
  t.assert.equal(built.bundle.modules.get('vendor/cfg-if').integrity, `sha256-${Buffer.from(checksum, 'hex').toString('base64')}`)
  t.assert.equal(built.lockfile, undefined, 'a Rust bundle has no lockfile')
  t.assert.equal(built.packageManager, 'cargo')
  t.assert.deepStrictEqual(built.stats, { packages: 6, vendored: 4, files: 53, bytes: 155_555, unpacked: 4 })
  t.assert.equal((await build({ cargoManifests: true })).bundle.serialize(), oracles.manifests, 'with the manifests too')
  // No rustc runs: the features are the manifests' replay, as a build from disk without --cargo-target has them.
  t.assert.deepStrictEqual(warn.mock.calls.map((call) => call.arguments[0]).filter((line) => /features/u.test(line)), Array(2).fill("[stasis] Rust features from a replay of the manifests, not cargo's resolver: a build from a lockfile runs no rustc"))
})

test('stasis bundle --deptree builds, from a checkout without its vendor/, the byte-identical bundle, and writes nothing else in it', withTmp(async (t, checkout) => {
  // In this process, so the .crate files come from the cache seeded above, which holds them already:
  // none is written again.
  await cp(join(fixture, 'project'), checkout, { recursive: true })
  const crates = () => readdirSync(join(cacheRoot, 'cargo', 'crates'))
  const cached = crates()
  const warn = t.mock.method(console, 'warn', () => {})
  await bundleCommand({ cwd: checkout, entries: ENTRIES, deptree: true, env: {}, output: 'out.br' })
  await bundleCommand({ cwd: checkout, entries: ENTRIES, deptree: true, env: {}, output: 'manifests.br', cargoManifests: true })
  t.assert.equal(brotliDecompressSync(await readFile(join(checkout, 'out.br'))).toString('utf8'), oracles.plain)
  t.assert.equal(brotliDecompressSync(await readFile(join(checkout, 'manifests.br'))).toString('utf8'), oracles.manifests)
  t.assert.ok(warn.mock.calls.some((call) => call.arguments[0].startsWith('[stasis] Unpacked 4 of 4 packages: 53 files, ')))
  t.assert.deepStrictEqual(readdirSync(checkout).toSorted(), [...readdirSync(join(fixture, 'project')), 'manifests.br', 'out.br'].toSorted(), 'no vendor/ is written')
  t.assert.deepStrictEqual(crates(), cached)
  // Over a vendor/ already there, refused: the tree is laid out over nothing installed.
  await cp(join(fixture, 'vendor'), join(checkout, 'vendor'), { recursive: true })
  await t.assert.rejects(bundleCommand({ cwd: checkout, entries: ENTRIES, deptree: true, env: {}, output: 'vendored.br' }), new RegExp(`^Error: ${RegExp.escape(join(checkout, 'vendor'))} is there already, and the tree is laid out from ${RegExp.escape(join(checkout, 'Cargo.lock'))} alone, over nothing installed: remove it first$`, 'u'))
  await rm(join(checkout, 'vendor'), { recursive: true })
  // From a workspace member, refused before anything is fetched: the build reads vendor/ at the workspace's root.
  await t.assert.rejects(bundleCommand({ cwd: join(checkout, 'crates', 'util'), entries: ['src/lib.rs'], deptree: true, env: {}, output: 'util.br' }), new RegExp(`src/lib\\.rs is built from its Cargo workspace's root, ${RegExp.escape(checkout)}, which holds its vendor/: bundle from there, not ${RegExp.escape(join(checkout, 'crates', 'util'))}$`, 'u'))
}))

test("the CLI's stasis bundle --deptree reads the .crate files from its cache (STASIS_CACHE_DIR), fetching nothing", withTmp(async (t, checkout) => {
  // No registry is reachable: a build that fetched a .crate would fail.
  await cp(join(fixture, 'project'), checkout, { recursive: true })
  await bundleOnDisk(checkout, ['--deptree', '--output=out.br'], { STASIS_CACHE_DIR: cacheRoot, CARGO_HOME: join(checkout, 'no-cargo-home'), HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' })
  t.assert.equal(brotliDecompressSync(await readFile(join(checkout, 'out.br'))).toString('utf8'), oracles.plain)
  // --cargo and --cargo-target run cargo and rustc, which a build from a lockfile doesn't.
  for (const flag of ['--cargo', '--cargo-target=x86_64-unknown-linux-gnu']) {
    const child = spawn(process.execPath, [cli, 'bundle', '--deptree', flag, '--output=no.br', ...ENTRIES], { cwd: checkout, env: { ...cleanEnv(), STASIS_CACHE_DIR: cacheRoot } })
    const stderr = []
    child.stderr.on('data', (d) => stderr.push(d))
    // eslint-disable-next-line no-await-in-loop -- one run at a time
    const [status] = await once(child, 'close')
    t.assert.equal(status, 1, flag)
    t.assert.match(Buffer.concat(stderr).toString(), new RegExp(`${RegExp.escape(flag.split('=')[0])} can't be combined with --deptree`, 'u'), flag)
  }
}))

test('buildVfsBundle detects Cargo from Cargo.lock, and refuses to choose beside another lockfile', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const built = await build({ packageManager: undefined })
  t.assert.equal(built.packageManager, 'cargo')
  t.assert.equal(built.bundle.serialize(), oracles.plain)
  await t.assert.rejects(build({ packageManager: undefined, vfs: projectVfs({ 'yarn.lock': '# yarn lockfile v1\n' }) }), /^Error: buildVfsBundle: no packageManager given, and more than one lockfile installs \/: \/yarn\.lock \(yarn1\), \/Cargo\.lock \(cargo\)$/u)
})

test("suggestedEntries suggests each workspace member's library and binaries, which build the bundle the fixture's entries do", async (t) => {
  const entries = await suggestedEntries({ vfs: projectVfs() })
  t.assert.deepStrictEqual(entries, ['crates/util/src/lib.rs', 'src/main.rs'])
  t.mock.method(console, 'warn', () => {})
  t.assert.equal((await build({ entries })).bundle.serialize(), oracles.plain)
  // And buildGitHubBundle, given none, builds those.
  const { repo: _, ...given } = JSON.parse((await buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(files) })).bundle.serialize())
  t.assert.deepStrictEqual(given, JSON.parse(oracles.plain))
})

test('whatever the project holds as vendored is ignored: a tampered vendor/ does not reach the bundle', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const tampered = { 'vendor/cfg-if/src/lib.rs': '// TAMPERED\n', 'vendor/other/src/lib.rs': '', 'vendor/other/Cargo.toml': '[package]\nname = "other"\nversion = "1.0.0"\n' }
  t.assert.equal((await build({ vfs: projectVfs(tampered) })).bundle.serialize(), oracles.plain)
  // Nor a node_modules another package manager installed: Cargo reproduces none.
  t.assert.equal((await build({ vfs: projectVfs({ 'node_modules/x/index.rs': '' }) })).bundle.serialize(), oracles.plain)
})

test("buildVfsBundle with cargo takes a .cargo/config.toml's vendor/ source, and refuses, before anything is fetched, any other directory source", async (t) => {
  t.mock.method(console, 'warn', () => {})
  const config = (directory) => ({ '.cargo/config.toml': `[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "${directory}"\n` })
  t.assert.equal((await build({ vfs: projectVfs(config('vendor')) })).bundle.serialize(), oracles.plain, 'as `cargo vendor` says to write it')
  await t.assert.rejects(build({ vfs: projectVfs(config('third_party')), cache: false }), (err) => err.message === '/.cargo/config.toml: [source.vendored-sources] directory names third_party, and the tree is laid out in /vendor, as `cargo vendor` writes it')
})

test("a .crate that does not match Cargo.lock's checksum fails closed", async (t) => {
  await t.assert.rejects(build({ vfs: projectVfs({ 'Cargo.lock': lockedTo('0'.repeat(64)) }) }), /^Error: \/Cargo\.lock: packages\["cfg-if 1\.0\.5 \(registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index\)"\]: getCrate: integrity mismatch for cfg-if@1\.0\.5/u)
})

test('buildVfsBundle with cargo refuses, naming the file, what it cannot reproduce, and what would run a program', async (t) => {
  const git = files['Cargo.lock'].replace(/(name = "cfg-if"\nversion = "1\.0\.5"\n)source = .*\nchecksum = .*\n/u, `$1source = "git+https://github.com/rust-lang/cfg-if?rev=${'0'.repeat(40)}#${'0'.repeat(40)}"\n`)
  await t.assert.rejects(build({ vfs: projectVfs({ 'Cargo.lock': git }) }), /^Error: \/Cargo\.lock: packages\["cfg-if 1\.0\.5 \(git\+https:.*\)"\]: a git dependency, which cargo vendor checks out with git, is not supported$/u)
  await t.assert.rejects(build({ vfs: projectVfs({ 'Cargo.lock': '[[package]\n' }) }), (err) => err.message.startsWith('/Cargo.lock: ') && err.cause?.name === 'TomlError')
  await t.assert.rejects(build({ packageManagerVersion: '1.80.0' }), /host\.cargo: cargo "1\.80\.0" is not supported: only cargo 1\.94\.0 to 1\.99\.x are$/u)
  await t.assert.rejects(build({ vfs: projectVfs({ 'Cargo.lock': undefined }) }), (err) => err.message === 'no Cargo.lock found in /, where / is installed from')
  // cargo and rustc read the disk, not the tree.
  await t.assert.rejects(build({ cargo: true }), /^Error: buildVfsBundle: cargo is not supported$/u)
  await t.assert.rejects(build({ cargoTarget: 'x86_64-unknown-linux-gnu' }), /^Error: buildVfsBundle: cargoTarget is not supported$/u)
  // A workspace member is built from the workspace's root, whose vendor/ it reads.
  await t.assert.rejects(build({ cwd: '/crates/util', entries: ['src/lib.rs'] }), /^Error: buildVfsBundle: src\/lib\.rs is built from its Cargo workspace's root, \/, which holds its vendor\/: bundle from there, not \/crates\/util$/u)
})

test('buildVfsBundle with cargo takes the features it is given, as a build from disk does', async (t) => {
  t.mock.method(console, 'warn', () => {})
  // The workspace's packages have no default features of their own: the same files.
  t.assert.equal((await build({ cargoNoDefaultFeatures: true })).bundle.serialize(), oracles.plain)
  await t.assert.rejects(build({ cargoFeatures: ['x'] }), /features: no package selected has "x"/u)
})

test('buildVfsBundle with cargo puts `repo` on the Bundle', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const repo = { github: 'ExodusOSS/stasis', directory: 'tests/fixtures/cargo-bundle/project', commit: 'a'.repeat(40) }
  t.assert.deepStrictEqual({ ...(await build({ repo })).bundle.repo }, repo)
})

const under = (dir, tree) => Object.fromEntries(Object.entries(tree).map(([path, text]) => [`${dir}/${path}`, text]))

// A JS project at the repo's root, as an Anchor workspace's, and the fixture's Cargo workspace below it.
const monorepo = (extra = {}) => ({
  'package.json': json({ name: 'root', version: '1.0.0', private: true }),
  'pnpm-lock.yaml': lockfile('.'),
  'app/index.js': 'module.exports = 1\n',
  ...under('programs/app', files),
  ...extra,
})

test("buildGitHubBundle builds a Cargo workspace below a JS project's root, of the lockfiles stasis.config.json names", async (t) => {
  t.mock.method(console, 'warn', () => {})
  const config = { lockfiles: ['pnpm-lock.yaml', 'programs/app/Cargo.lock'], entries: { 'app/index.js': {}, 'programs/app/src/main.rs': {}, 'programs/app/crates/util/src/lib.rs': {} } }
  const client = fakeClient(monorepo({ 'stasis.config.json': json(config) }))
  const built = await buildGitHubBundle({ github: GITHUB, sha: SHA, client })
  t.assert.deepStrictEqual(built.packageManagers, ['pnpm', 'cargo'])
  t.assert.deepStrictEqual([...built.bundle.entries].toSorted(), ['app/index.js', 'programs/app/crates/util/src/lib.rs', 'programs/app/src/main.rs'])
  // The Rust part is the fixture's bundle, under programs/app.
  const alone = await build()
  for (const [path, content] of alone.bundle.sources) t.assert.equal(built.bundle.sources.get(`programs/app/${path}`), content, path)
  for (const [bucket, { name, version, integrity }] of alone.bundle.modules) {
    const moved = built.bundle.modules.get(posix.join('programs/app', bucket))
    t.assert.deepStrictEqual({ name: moved.name, version: moved.version, integrity: moved.integrity }, { name, version, integrity }, bucket)
  }
  t.assert.deepStrictEqual({ ...built.bundle.repo }, { github: GITHUB, directory: '', commit: SHA })
})

test('buildGitHubBundle builds a .rs path from its Cargo workspace, the directory holding its Cargo.lock', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const github = (client, options) => buildGitHubBundle({ github: GITHUB, sha: SHA, client, ...options })
  const fromDisk = JSON.parse((await build({ entries: ['src/main.rs'] })).bundle.serialize())
  // A Cargo workspace standing alone: its lockfile detected.
  const alone = await github(fakeClient(under('rust', files)), { path: 'rust/src/main.rs' })
  t.assert.equal(alone.packageManager, 'cargo')
  t.assert.deepStrictEqual({ ...alone.bundle.repo }, { github: GITHUB, directory: 'rust', commit: SHA })
  t.assert.deepStrictEqual({ ...JSON.parse(alone.bundle.serialize()), repo: undefined }, { ...fromDisk, repo: undefined })
  // Below a JS project's root, whose pnpm-lock.yaml installs that directory too: detection refuses to choose, as
  // it does for a Foundry project there, and the package manager given (or the lockfiles named) chooses.
  await t.assert.rejects(github(fakeClient(monorepo()), { path: 'programs/app/src/main.rs' }), /more than one lockfile installs \/programs\/app: \/pnpm-lock\.yaml \(pnpm\), \/programs\/app\/Cargo\.lock \(cargo\)$/u)
  const given = await github(fakeClient(monorepo()), { path: 'programs/app/src/main.rs', packageManager: 'cargo' })
  t.assert.deepStrictEqual({ ...given.bundle.repo }, { github: GITHUB, directory: 'programs/app', commit: SHA })
  t.assert.equal(given.bundle.serialize(), (await github(fakeClient(monorepo()), { directory: 'programs/app', entries: ['src/main.rs'], packageManager: 'cargo' })).bundle.serialize())
  t.assert.deepStrictEqual({ ...JSON.parse(given.bundle.serialize()), repo: undefined }, { ...fromDisk, repo: undefined })
})
