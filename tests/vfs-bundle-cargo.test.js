import { after, before, test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { buildRustBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { githubBundleCommand } from '../stasis/src/cmd/github-bundle.js'
import { buildGitHubBundle, buildVfsBundle, setCacheDir, suggestedEntries } from '../stasis/src/vfs-bundle.js'
import { cargoRoot } from '../stasis/src/vfs-bundle/cargo.js'
import { loadTree, vfsHost } from '../stasis/src/vfs-bundle/tree.js'
import { rustFixture } from './rust-fixtures.helper.js'
import { readProject } from './fixture-archive.helper.js'
import { fakeClient } from './vfs-bundle-github.helper.js'
import { json, lockfile, under, vfsOf } from './vfs.helper.js'
import { withTmp } from './tmp.helper.js'

// The fixture holds a real `cargo vendor` (1.97.0) of a two-crate workspace, and the .crate files it fetched, seeded
// into the cache so nothing is fetched. Oracle: that vendor/ + a plain `stasis bundle` gives the byte-identical bundle.

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'stasis', 'bin', 'stasis.js')
const fixture = rustFixture('cargo-bundle')
const ENTRIES = ['src/main.rs', 'crates/util/src/lib.rs']
const GITHUB = 'ExodusOSS/example'
const SHA = 'a'.repeat(40)

let cacheRoot
let installed
let files
const oracles = {}

// The project without vendor/, `extra` over it (an undefined one removing a file).
const projectVfs = (extra = {}) => vfsOf({ ...files, ...extra })

const build = (options) => buildVfsBundle({ vfs: projectVfs(), packageManager: 'cargo', entries: ENTRIES, ...options })

const lockedTo = (checksum) => files['Cargo.lock'].replace(/(name = "cfg-if"\n.*\n.*\nchecksum = ")[\da-f]+/u, `$1${checksum}`)

// Without the rustflags a build from disk reads, so the oracle is the project as it is.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:CARGO_|RUSTFLAGS$|RUSTC)/u.test(key)))

const bundleOnDisk = async (cwd, args, extraEnv = {}) => {
  const child = spawn(process.execPath, [cli, 'bundle', ...args, ...ENTRIES], { cwd, env: { ...cleanEnv(), ...extraEnv } })
  const stderr = []
  child.stderr.on('data', (d) => stderr.push(d))
  const [status] = await once(child, 'close')
  if (status !== 0) throw new Error(`stasis bundle ${args.join(' ')} failed in ${cwd}: ${Buffer.concat(stderr)}`)
}

// The archive keeps no modes: `cargo vendor` wrote each of these files 0644.
function listDisk(dir, rel = '') {
  const out = {}
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = posix.join(rel, entry.name)
    if (entry.isDirectory()) Object.assign(out, { [path]: 'directory' }, listDisk(dir, path))
    else out[path] = { mode: 0o644, data: readFileSync(join(dir, path)).toString('base64') }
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
  files = readProject(join(fixture, 'project'))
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
  t.assert.deepStrictEqual(tree.stats, { packages: 6, installed: 4, files: 53, bytes: 155_555 })
  t.assert.deepStrictEqual(listVfs(tree.vfs, '/vendor'), listDisk(join(fixture, 'vendor')))
  t.assert.deepStrictEqual(tree.vfs.readdir('/'), ['vendor'])
  t.assert.equal(vfs.isDirectory('/vendor'), false, "the project's Vfs is only read")
  t.assert.deepStrictEqual(tree.host.readdir('/').map((d) => d.name), ['Cargo.lock', 'Cargo.toml', 'crates', 'src', 'vendor'])
  t.assert.equal((await loadTree({ project: vfsHost(vfs), packageManager: 'cargo', cwd: '/crates/util/src' })).root, '/')
})

test('buildVfsBundle builds, from Cargo.lock alone, the byte-identical bundle a real `cargo vendor` yields', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const built = await build()
  t.assert.equal(built.bundle.serialize(), oracles.plain)
  const checksum = /name = "cfg-if"\n.*\n.*\nchecksum = "([\da-f]{64})"/u.exec(files['Cargo.lock'])[1]
  t.assert.equal(built.bundle.modules.get('vendor/cfg-if').integrity, `sha256-${Buffer.from(checksum, 'hex').toString('base64')}`)
  t.assert.equal(built.lockfile, undefined, 'a Rust bundle has no lockfile')
  t.assert.equal(built.packageManager, 'cargo')
  t.assert.deepStrictEqual(built.stats, { packages: 6, installed: 4, files: 53, bytes: 155_555, unpacked: 4 })
  t.assert.equal((await build({ cargoManifests: true })).bundle.serialize(), oracles.manifests, 'with the manifests too')
  t.assert.deepStrictEqual(warn.mock.calls.map((call) => call.arguments[0]).filter((line) => /features/u.test(line)), Array(2).fill("[stasis] Rust features from a replay of the manifests, not cargo's resolver: a build from a lockfile runs no rustc"))
})

test('stasis bundle --deptree builds, from a checkout without its vendor/, the byte-identical bundle, and writes nothing else in it', withTmp(async (t, checkout) => {
  // In this process, so the .crate files come from the cache seeded above.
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
  await cp(join(fixture, 'vendor'), join(checkout, 'vendor'), { recursive: true })
  await t.assert.rejects(bundleCommand({ cwd: checkout, entries: ENTRIES, deptree: true, env: {}, output: 'vendored.br' }), new RegExp(`^Error: ${RegExp.escape(join(checkout, 'vendor'))} is there already, and the tree is laid out from ${RegExp.escape(join(checkout, 'Cargo.lock'))} alone, over nothing installed: remove it first$`, 'u'))
  await rm(join(checkout, 'vendor'), { recursive: true })
  await t.assert.rejects(bundleCommand({ cwd: join(checkout, 'crates', 'util'), entries: ['src/lib.rs'], deptree: true, env: {}, output: 'util.br' }), new RegExp(`src/lib\\.rs is built from its Cargo workspace's root, ${RegExp.escape(checkout)}, which holds its vendor/: bundle from there, not ${RegExp.escape(join(checkout, 'crates', 'util'))}$`, 'u'))
}))

test('stasis bundle --deptree takes, of a Cargo.lock and a JS lockfile both installing cwd, the one the entries are built from', withTmp(async (t, checkout) => {
  await cp(join(fixture, 'project'), checkout, { recursive: true })
  await writeFile(join(checkout, 'package.json'), json({ name: 'p', version: '1.0.0' }))
  await writeFile(join(checkout, 'pnpm-lock.yaml'), lockfile('.'))
  await writeFile(join(checkout, 'index.js'), '')
  t.mock.method(console, 'warn', () => {})
  await bundleCommand({ cwd: checkout, entries: ENTRIES, deptree: true, env: {}, output: 'rust.br' })
  t.assert.equal(brotliDecompressSync(await readFile(join(checkout, 'rust.br'))).toString('utf8'), oracles.plain)
  await bundleCommand({ cwd: checkout, entries: ['index.js'], deptree: true, env: {}, output: 'js.br' })
  t.assert.deepStrictEqual(Object.keys(JSON.parse(brotliDecompressSync(await readFile(join(checkout, 'js.br'))).toString('utf8')).sources['.'].files), ['index.js'])
}))

test("the CLI's stasis bundle --deptree reads the .crate files from its cache (STASIS_CACHE_DIR), fetching nothing", withTmp(async (t, checkout) => {
  // A dead proxy: a build that fetched a .crate would fail.
  await cp(join(fixture, 'project'), checkout, { recursive: true })
  await bundleOnDisk(checkout, ['--deptree', '--output=out.br'], { STASIS_CACHE_DIR: cacheRoot, CARGO_HOME: join(checkout, 'no-cargo-home'), HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' })
  t.assert.equal(brotliDecompressSync(await readFile(join(checkout, 'out.br'))).toString('utf8'), oracles.plain)
}))

test('buildVfsBundle detects Cargo from Cargo.lock, and beside another lockfile takes the one the entries are built from', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const built = await build({ packageManager: undefined })
  t.assert.equal(built.packageManager, 'cargo')
  t.assert.equal(built.bundle.serialize(), oracles.plain)
  const yarn = { 'yarn.lock': '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\n', 'package.json': json({ name: 'p', version: '1.0.0' }), 'index.js': '' }
  const configured = (entries) => ({ 'stasis.config.json': json({ entries: Object.fromEntries(entries.map((entry) => [entry, {}])) }) })
  const rust = await build({ packageManager: undefined, vfs: projectVfs(yarn) })
  t.assert.equal(rust.packageManager, 'cargo')
  t.assert.equal(rust.bundle.serialize(), oracles.plain)
  const js = await build({ packageManager: undefined, vfs: projectVfs(yarn), entries: ['index.js'] })
  t.assert.equal(js.packageManager, 'yarn1')
  t.assert.deepStrictEqual([...js.bundle.sources.keys()], ['index.js'])
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: projectVfs({ ...yarn, ...configured(ENTRIES) }) }), ENTRIES)
  t.assert.equal((await buildVfsBundle({ vfs: projectVfs({ ...yarn, ...configured(ENTRIES) }) })).bundle.serialize(), oracles.plain)
  t.assert.equal((await buildVfsBundle({ vfs: projectVfs({ ...yarn, ...configured(['index.js']) }) })).packageManager, 'yarn1')
  const refusal = (name) => new RegExp(`^Error: ${name}: no packageManager given, and more than one lockfile installs /: /yarn\\.lock \\(yarn1\\), /Cargo\\.lock \\(cargo\\)$`, 'u')
  await t.assert.rejects(buildVfsBundle({ vfs: projectVfs({ ...yarn, ...configured([...ENTRIES, 'index.js']) }) }), refusal('buildVfsBundle'))
  await t.assert.rejects(suggestedEntries({ vfs: projectVfs(yarn) }), refusal('suggestedEntries'))
  const two = () => projectVfs({ ...yarn, 'pnpm-lock.yaml': lockfile('.') })
  await t.assert.rejects(build({ packageManager: undefined, vfs: two(), entries: ['index.js'] }), /^Error: buildVfsBundle: no packageManager given, and more than one lockfile installs \/: \/pnpm-lock\.yaml \(pnpm\), \/yarn\.lock \(yarn1\), \/Cargo\.lock \(cargo\)$/u)
  t.assert.equal((await build({ packageManager: undefined, vfs: two() })).packageManager, 'cargo')
  // No lockfile installs the root: each entry's own.
  const below = (entries) => vfsOf({ 'package.json': json({ name: 'root', version: '1.0.0', private: true }), ...configured(entries), ...under('app', { ...files, ...yarn }) })
  const rustBelow = await buildVfsBundle({ vfs: below(ENTRIES.map((entry) => `app/${entry}`)) })
  t.assert.deepStrictEqual(rustBelow.packageManagers, ['cargo'])
  for (const [path, content] of rust.bundle.sources) t.assert.equal(rustBelow.bundle.sources.get(`app/${path}`), content, path)
  t.assert.deepStrictEqual((await buildVfsBundle({ vfs: below(['app/index.js']) })).packageManagers, ['yarn1'])
})

test("suggestedEntries suggests each workspace member's library and binaries, which build the bundle the fixture's entries do", async (t) => {
  const entries = await suggestedEntries({ vfs: projectVfs() })
  t.assert.deepStrictEqual(entries, ['crates/util/src/lib.rs', 'src/main.rs'])
  t.mock.method(console, 'warn', () => {})
  t.assert.equal((await build({ entries })).bundle.serialize(), oracles.plain)
  const { repo: _, ...given } = JSON.parse((await buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(files) })).bundle.serialize())
  t.assert.deepStrictEqual(given, JSON.parse(oracles.plain))
})

test("suggestedEntries takes deptree's workspace members, and buildVfsBundle refuses an entry in a package of none", async (t) => {
  t.mock.method(console, 'warn', () => {})
  const pkg = (name) => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`
  const project = (members, exclude = []) => vfsOf({
    'Cargo.toml': `[workspace]\nmembers = ${JSON.stringify(members)}\nexclude = ${JSON.stringify(exclude)}\nresolver = "2"\n`,
    'Cargo.lock': 'version = 4\n\n[[package]]\nname = "a"\nversion = "0.1.0"\n',
    'a/Cargo.toml': pkg('a'),
    'a/src/lib.rs': '',
    'b/Cargo.toml': pkg('b'),
    'b/src/main.rs': 'fn main() {}\n',
  })
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: project(['a']) }), ['a/src/lib.rs'])
  await t.assert.rejects(suggestedEntries({ vfs: project(['*/**']) }), /^Error: \/Cargo\.lock: Cargo\.toml: workspace\.members\[0\]: "\*\/\*\*" has a `\*\*` or a `\[`, which is not supported$/u)
  // As `cargo build` in b/ refuses: "current package believes it's in a workspace when it's not". Excluded, the root's Cargo.lock doesn't lock it.
  const refused = /^Error: buildVfsBundle: \/b is none of the members of the Cargo workspace at \/$/u
  await t.assert.rejects(buildVfsBundle({ vfs: project(['a']), entries: ['b/src/main.rs'] }), refused)
  await t.assert.rejects(buildVfsBundle({ vfs: project(['a'], ['b']), entries: ['b/src/main.rs'] }), refused)
  t.assert.deepStrictEqual([...(await buildVfsBundle({ vfs: project(['a']), entries: ['a/src/lib.rs'] })).bundle.entries], ['a/src/lib.rs'])
})

test("suggestedEntries takes a member's path dependencies as members too, and a [[bin]] in place of the binary of its name", async (t) => {
  const workspace = (exclude) => ({
    'Cargo.toml': `[workspace]\nmembers = ["app"]\nexclude = ${JSON.stringify(exclude)}\n`,
    'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[[bin]]\nname = "app"\npath = "cli.rs"\n\n[dependencies]\nutil = { path = "../util" }\n',
    'app/cli.rs': '',
    'app/src/main.rs': '',
    'util/Cargo.toml': '[package]\nname = "util"\nversion = "0.1.0"\n',
    'util/src/bin/tool.rs': '',
  })
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: projectVfs(workspace([])) }), ['app/cli.rs', 'util/src/bin/tool.rs'])
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: projectVfs(workspace(['util'])) }), ['app/cli.rs'])
})

test('suggestedEntries takes the targets `cargo metadata` lists: a [lib] whatever autolib says, and no binary found where a 2015 package declares one', async (t) => {
  const pkg = (fields, targets) => ({
    'Cargo.toml': `[package]\nname = "a"\nversion = "0.1.0"\n${fields}\n${targets}`,
    'src/lib.rs': '',
    'src/main.rs': '',
    'src/bin/unused.rs': '',
    'cli.rs': '',
    'crates/util/Cargo.toml': undefined,
  })
  const suggested = (fields, targets) => suggestedEntries({ vfs: projectVfs(pkg(fields, targets)) })
  t.assert.deepStrictEqual(await suggested('autolib = false\nautobins = false', '[lib]\nname = "custom_name"\n'), ['src/lib.rs'])
  t.assert.deepStrictEqual(await suggested('', '[[bin]]\nname = "cli"\npath = "cli.rs"\n'), ['cli.rs', 'src/lib.rs'])
  t.assert.deepStrictEqual(await suggested('autobins = true', '[[bin]]\nname = "cli"\npath = "cli.rs"\n'), ['cli.rs', 'src/bin/unused.rs', 'src/lib.rs', 'src/main.rs'])
  t.assert.deepStrictEqual(await suggested('edition = "2021"', '[[bin]]\nname = "cli"\npath = "cli.rs"\n'), ['cli.rs', 'src/bin/unused.rs', 'src/lib.rs', 'src/main.rs'])
})

test('suggestedEntries leaves out a binary whose required-features are off, as `cargo build --workspace` skips it', async (t) => {
  const pkg = (features, bin = 'name = "tool"\nrequired-features = ["cli"]') => ({
    'Cargo.toml': `[package]\nname = "a"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "1"\n\n[features]\n${features}\n\n[[bin]]\n${bin}\n`,
    'src/lib.rs': '',
    'src/bin/tool.rs': '',
    'crates/util/Cargo.toml': undefined,
  })
  const suggested = (features, options = {}, bin = undefined, extra = {}) => suggestedEntries({ vfs: projectVfs({ ...pkg(features, bin), ...extra }), ...options })
  const all = ['src/bin/tool.rs', 'src/lib.rs', 'src/main.rs']
  const off = ['src/lib.rs', 'src/main.rs']
  t.assert.deepStrictEqual(await suggested('cli = []'), off)
  t.assert.deepStrictEqual(await suggested('cli = []\ndefault = ["cli"]'), all)
  t.assert.deepStrictEqual(await suggested('cli = []\ndefault = ["cli"]', { cargoNoDefaultFeatures: true }), off)
  t.assert.deepStrictEqual(await suggested('cli = []', { cargoFeatures: ['cli'] }), all)
  t.assert.deepStrictEqual(await suggested('cli = []', { cargoAllFeatures: true }), all)
  t.assert.deepStrictEqual(await suggested('cli = []\ndefault = ["cli"]', {}, 'name = "tool"\nrequired-features = ["cli", "gui"]'), off)
  t.assert.deepStrictEqual(await suggested('', {}, 'name = "tool"\nrequired-features = ["itoa/std"]'), all)
  // In place of the binary found at its path.
  t.assert.deepStrictEqual(await suggested('cli = []', {}, 'name = "cli"\npath = "src/main.rs"\nrequired-features = ["cli"]'), ['src/bin/tool.rs', 'src/lib.rs'])
  // The project's own vendor/ is not read, nor warned of.
  const stale = { 'vendor/itoa/Cargo.toml': '[package]\nname = "itoa"\nversion = "1.0.0"\n', 'vendor/itoa/.cargo-checksum.json': json({ files: { 'Cargo.toml': '0'.repeat(64) }, package: '0'.repeat(64) }) }
  const config = (directory) => ({ '.cargo/config.toml': `[source.crates-io]\nreplace-with = "vendored"\n\n[source.vendored]\ndirectory = "${directory}"\n` })
  const warn = t.mock.method(console, 'warn')
  t.assert.deepStrictEqual(await suggested('cli = []', {}, undefined, { ...stale, ...config('vendor') }), off)
  t.assert.equal(warn.mock.callCount(), 0)
  await t.assert.rejects(suggested('cli = []', {}, undefined, config('third_party')), /^Error: \/\.cargo\/config\.toml: crates\.io's packages are read from third_party/u)
  // The fixture's, built from its Cargo.lock.
  warn.mock.mockImplementation(() => {})
  const client = fakeClient({ ...files, 'Cargo.toml': `${files['Cargo.toml']}\n[features]\ncli = []\n\n[[bin]]\nname = "tool"\nrequired-features = ["cli"]\n`, 'src/bin/tool.rs': 'fn main() {}\n' })
  const built = async (options) => [...(await buildGitHubBundle({ github: GITHUB, sha: SHA, client, ...options })).bundle.entries]
  t.assert.deepStrictEqual(await built({}), ['crates/util/src/lib.rs', 'src/main.rs'])
  t.assert.deepStrictEqual(await built({ cargoFeatures: ['cli'] }), ['crates/util/src/lib.rs', 'src/bin/tool.rs', 'src/main.rs'])
})

test('suggestedEntries takes the features members turn on for each other', async (t) => {
  const suggested = (deps, options = {}, extra = {}) => suggestedEntries({
    vfs: projectVfs({
      'Cargo.toml': '[workspace]\nmembers = ["app", "util"]\nresolver = "2"\n',
      'app/Cargo.toml': `[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n${deps}\n`,
      'app/src/main.rs': '',
      'util/Cargo.toml': '[package]\nname = "util"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ncli = []\n\n[[bin]]\nname = "tool"\nrequired-features = ["cli"]\n',
      'util/src/lib.rs': '',
      'util/src/bin/tool.rs': '',
      ...extra,
    }),
    ...options,
  })
  const all = ['app/src/main.rs', 'util/src/bin/tool.rs', 'util/src/lib.rs']
  const off = ['app/src/main.rs', 'util/src/lib.rs']
  const util = 'util = { path = "../util" }'
  t.assert.deepStrictEqual(await suggested(`[dependencies]\n${util}`), off)
  t.assert.deepStrictEqual(await suggested('[dependencies]\nutil = { path = "../util", features = ["cli"] }'), all)
  t.assert.deepStrictEqual(await suggested(`[dependencies]\n${util}\n\n[features]\ndefault = ["util/cli"]`), all)
  t.assert.deepStrictEqual(await suggested('[dependencies]\nutil = { path = "../util", optional = true, features = ["cli"] }'), off)
  t.assert.deepStrictEqual(await suggested('[dependencies]\nutil = { path = "../util", optional = true, features = ["cli"] }\n\n[features]\ndefault = ["util"]'), all)
  t.assert.deepStrictEqual(await suggested(`[dependencies]\n${util}`, { cargoFeatures: ['util/cli'] }), all)
  t.assert.deepStrictEqual(await suggested(`[dependencies]\n${util}\n\n[target.'cfg(windows)'.dependencies]\nutil = { path = "../util", features = ["cli"] }`), all)
  // A crates.io package not laid out yet may turn on a [patch]ed one's, and through it its dependencies'.
  const patched = (name) => ({ 'Cargo.toml': `[workspace]\nmembers = ["app", "util"]\nresolver = "2"\n\n[patch.crates-io]\n${name} = { path = "${name}" }\n` })
  t.assert.deepStrictEqual(await suggested(`[dependencies]\n${util}`, {}, patched('util')), all)
  const bridge = { 'bridge/Cargo.toml': '[package]\nname = "bridge"\nversion = "0.1.0"\n\n[dependencies]\nutil = { path = "../util" }\n\n[features]\nfull = ["util/cli"]\n', 'bridge/src/lib.rs': '' }
  t.assert.deepStrictEqual(await suggested(`[dependencies]\n${util}`, {}, { ...patched('bridge'), ...bridge }), all)
  t.assert.deepStrictEqual(await suggested(`[dependencies]\n${util}`, {}, { 'util/src/lib.rs': undefined }), ['app/src/main.rs'])
})

test('buildGitHubBundle builds with the features every member turns on, as `cargo build --workspace`, the entries it takes and with cargo-workspace', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const pkg = (name, rest = '') => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`
  const lock = (name, deps = []) => `[[package]]\nname = "${name}"\nversion = "0.1.0"\ndependencies = ${JSON.stringify(deps)}\n`
  const project = {
    'Cargo.toml': '[workspace]\nmembers = ["app", "shared", "tool"]\nresolver = "2"\n',
    'Cargo.lock': `version = 4\n\n${[lock('app', ['shared']), lock('shared'), lock('tool', ['shared'])].join('\n')}`,
    'app/Cargo.toml': pkg('app', '\n[dependencies]\nshared = { path = "../shared" }\n'),
    'app/src/main.rs': 'fn main() {}\n',
    'shared/Cargo.toml': pkg('shared', '\n[features]\nextra = []\n'),
    'shared/src/lib.rs': '#[cfg(feature = "extra")]\nmod extra;\n',
    'shared/src/extra.rs': '',
    // Its one binary is skipped, its dependency's feature on all the same.
    'tool/Cargo.toml': pkg('tool', '\n[dependencies]\nshared = { path = "../shared", features = ["extra"] }\n\n[features]\ncli = []\n\n[[bin]]\nname = "tool"\nrequired-features = ["cli"]\n'),
    'tool/src/main.rs': 'fn main() {}\n',
  }
  const github = async (options, extra = {}) => (await buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient({ ...project, ...extra }), ...options })).bundle
  const extraOf = async (options, extra) => (await github(options, extra)).sources.has('shared/src/extra.rs')
  const taken = await github()
  t.assert.deepStrictEqual([...taken.entries], ['app/src/main.rs', 'shared/src/lib.rs'])
  t.assert.ok(taken.sources.has('shared/src/extra.rs'))
  // Entries given are built as `stasis bundle` builds them: with their own packages' features, unless --cargo-workspace.
  const entries = [...taken.entries]
  t.assert.equal(await extraOf({ entries }), false)
  t.assert.equal(await extraOf({ entries, cargoWorkspace: true }), true)
  const config = (options) => ({ 'stasis.config.json': json({ entries: Object.fromEntries(entries.map((entry) => [entry, options])) }) })
  t.assert.equal(await extraOf({}, config({ 'cargo-workspace': true })), true)
  t.assert.equal(await extraOf({}, config({})), false)
  await t.assert.rejects(github({ cargoWorkspace: true }, config({})), /--cargo-workspace is given, but stasis\.config\.json's entries build "app\/src\/main\.rs" without --cargo-workspace$/u)
})

test("cargoRoot finds a package's workspace as cargo does: the one it names, else one above it that lists or doesn't exclude it", (t) => {
  const host = vfsHost(vfsOf({
    'Cargo.toml': '[workspace]\nmembers = ["crates/kept"]\nexclude = ["crates"]\n',
    'crates/kept/Cargo.toml': '[package]\nname = "kept"\n',
    'crates/out/Cargo.toml': '[package]\nname = "out"\n',
    'named/Cargo.toml': '[package]\nname = "named"\nworkspace = "../ws"\n',
    'ws/Cargo.toml': '[workspace]\nmembers = ["../named"]\n',
  }))
  t.assert.equal(cargoRoot(host, '/crates/kept/src'), '/')
  t.assert.equal(cargoRoot(host, '/crates/out'), '/crates/out')
  t.assert.equal(cargoRoot(host, '/named'), '/ws')
})

test('whatever the project holds as vendored is ignored: a tampered vendor/ does not reach the bundle', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const tampered = { 'vendor/cfg-if/src/lib.rs': '// TAMPERED\n', 'vendor/other/src/lib.rs': '', 'vendor/other/Cargo.toml': '[package]\nname = "other"\nversion = "1.0.0"\n' }
  t.assert.equal((await build({ vfs: projectVfs(tampered) })).bundle.serialize(), oracles.plain)
  t.assert.equal((await build({ vfs: projectVfs({ 'node_modules/x/index.rs': '' }) })).bundle.serialize(), oracles.plain)
})

test("buildVfsBundle with cargo takes a .cargo/config.toml's vendor/ source, and refuses, before anything is fetched, any other directory source", async (t) => {
  t.mock.method(console, 'warn', () => {})
  const config = (directory, at = '') => ({ [`${at}.cargo/config.toml`]: `[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "${directory}"\n` })
  t.assert.equal((await build({ vfs: projectVfs(config('vendor')) })).bundle.serialize(), oracles.plain, 'as `cargo vendor` says to write it')
  const refused = (file) => `${file}: crates.io's packages are read from third_party, and the tree is laid out in vendor/, where \`cargo vendor\` writes them`
  await t.assert.rejects(build({ vfs: projectVfs(config('third_party')), cache: false }), (err) => err.message === refused('/.cargo/config.toml'))
  // A member's, which the loader reads for an entry in it.
  const member = projectVfs({ ...config('third_party', 'crates/util/'), 'crates/util/third_party/scopeguard/src/lib.rs': '' })
  await t.assert.rejects(build({ vfs: member, entries: ['crates/util/src/lib.rs', 'src/main.rs'], cache: false }), (err) => err.message === refused('/crates/util/.cargo/config.toml'))
})

test("buildRustBundle fromLockfile reads crates.io's packages from vendor/ alone", withTmp(async (t, dir) => {
  await cp(join(fixture, 'project'), dir, { recursive: true })
  await mkdir(join(dir, '.cargo'))
  await writeFile(join(dir, '.cargo', 'config.toml'), '[source.crates-io]\nreplace-with = "mine"\n\n[source.mine]\ndirectory = "third_party"\n')
  await t.assert.rejects(buildRustBundle({ cwd: dir, entries: ENTRIES, env: {}, fromLockfile: true }), (err) => err.message === `${join(dir, '.cargo', 'config.toml')}: crates.io's packages are read from third_party, and the tree is laid out in vendor/, where \`cargo vendor\` writes them`)
}))

test("a .crate that does not match Cargo.lock's checksum fails closed", async (t) => {
  await t.assert.rejects(build({ vfs: projectVfs({ 'Cargo.lock': lockedTo('0'.repeat(64)) }) }), /^Error: \/Cargo\.lock: packages\["cfg-if 1\.0\.5 \(registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index\)"\]: getCrate: integrity mismatch for cfg-if@1\.0\.5/u)
})

test('buildVfsBundle with cargo refuses, naming the file, what it cannot reproduce, and what would run a program', async (t) => {
  const git = files['Cargo.lock'].replace(/(name = "cfg-if"\nversion = "1\.0\.5"\n)source = .*\nchecksum = .*\n/u, `$1source = "git+https://github.com/rust-lang/cfg-if?rev=${'0'.repeat(40)}#${'0'.repeat(40)}"\n`)
  await t.assert.rejects(build({ vfs: projectVfs({ 'Cargo.lock': git }) }), /^Error: \/Cargo\.lock: packages\["cfg-if 1\.0\.5 \(git\+https:.*\)"\]: a git dependency, which cargo vendor checks out with git, is not supported$/u)
  await t.assert.rejects(build({ vfs: projectVfs({ 'Cargo.lock': '[[package]\n' }) }), (err) => err.message.startsWith('/Cargo.lock: ') && err.cause?.name === 'TomlError')
  await t.assert.rejects(build({ packageManagerVersion: '1.80.0' }), /host\.cargo: cargo "1\.80\.0" is not supported: only cargo 1\.94\.0 to 1\.99\.x are$/u)
  await t.assert.rejects(build({ vfs: projectVfs({ 'Cargo.lock': undefined }) }), (err) => err.message === 'no Cargo.lock found in /, where / is installed from')
  await t.assert.rejects(build({ cargo: true }), /^Error: buildVfsBundle: cargo is not supported$/u)
  await t.assert.rejects(build({ cargoTarget: 'x86_64-unknown-linux-gnu' }), /^Error: buildVfsBundle: cargoTarget is not supported$/u)
  await t.assert.rejects(build({ cwd: '/crates/util', entries: ['src/lib.rs'] }), /^Error: buildVfsBundle: src\/lib\.rs is built from its Cargo workspace's root, \/, which holds its vendor\/: bundle from there, not \/crates\/util$/u)
})

test('a build from a lockfile never runs cargo or rustc, whoever asks for them', { skip: process.platform === 'win32' }, withTmp(async (t, bin) => {
  // A cargo and a rustc, on PATH and as $RUSTC, that leave a mark when run.
  const ran = join(bin, 'ran')
  await Promise.all(['cargo', 'rustc'].map((name) => writeFile(join(bin, name), `#!/bin/sh\necho ${name} >> '${ran}'\nexit 1\n`, { mode: 0o755 })))
  const env = { PATH: process.env.PATH, RUSTC: process.env.RUSTC }
  Object.assign(process.env, { PATH: `${bin}${delimiter}${process.env.PATH}`, RUSTC: join(bin, 'rustc') })
  t.after(() => {
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value
  })
  t.mock.method(console, 'warn', () => {})
  const refused = /cargo(?:Target)? is not supported$|sets cargo(?:-target)?, which runs (?:cargo|rustc)|^Error: createCargoContext: .* never runs$/u
  await Promise.all([{ cargo: true }, { cargoTarget: 'host' }, { cargoTarget: 'x86_64-unknown-linux-gnu' }].flatMap((asked) => {
    const config = { 'stasis.config.json': json({ entries: Object.fromEntries(ENTRIES.map((entry) => [entry, asked.cargo ? { cargo: true } : { 'cargo-target': asked.cargoTarget }])) }) }
    return [
      t.assert.rejects(build(asked), refused, JSON.stringify(asked)),
      t.assert.rejects(build({ vfs: projectVfs(config), entries: undefined }), refused, `stasis.config.json: ${JSON.stringify(asked)}`),
      t.assert.rejects(buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient({ ...files, ...config }) }), refused, `github: ${JSON.stringify(asked)}`),
      // The loader refuses them too, where nothing above did.
      t.assert.rejects(buildRustBundle({ cwd: '/', entries: ENTRIES, env: {}, host: vfsHost(projectVfs()), fromLockfile: true, cargo: Boolean(asked.cargo), cargoTarget: asked.cargoTarget ?? null }), refused, `loader: ${JSON.stringify(asked)}`),
    ]
  }))
  t.assert.equal((await build()).bundle.serialize(), oracles.plain)
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: projectVfs() }), ['crates/util/src/lib.rs', 'src/main.rs'])
  t.assert.equal(existsSync(ran) ? readFileSync(ran, 'utf8') : '', '', 'what ran')
}))

test('buildVfsBundle with cargo takes the features it is given, as a build from disk does', async (t) => {
  t.mock.method(console, 'warn', () => {})
  // The workspace's own packages have no default features.
  t.assert.equal((await build({ cargoNoDefaultFeatures: true })).bundle.serialize(), oracles.plain)
  await t.assert.rejects(build({ cargoFeatures: ['x'] }), /features: no package selected has "x"/u)
})

test('--lockfile-only writes a Rust bundle\'s lockfile where none is, the same of Cargo.lock as of vendor/, and reads none', withTmp(async (t, dir) => {
  t.mock.method(console, 'warn', () => {})
  const [laidOut, onDisk, github] = ['deptree', 'disk', 'github'].map((name) => join(dir, name))
  await Promise.all([cp(join(fixture, 'project'), laidOut, { recursive: true }), cp(installed, onDisk, { recursive: true }), mkdir(github)])
  // In this process, so the .crate files come from the cache seeded above.
  await bundleCommand({ cwd: laidOut, entries: ENTRIES, deptree: true, env: {}, lockfileOnly: true })
  await bundleCommand({ cwd: onDisk, entries: ENTRIES, env: {}, lockfileOnly: true })
  await githubBundleCommand({ cwd: github, env: {}, github: GITHUB, sha: SHA, packageManager: 'cargo', client: fakeClient(files), entries: ENTRIES, lockfile: 'stasis.lock.json', lockfileOnly: true })
  const written = await readFile(join(laidOut, 'stasis.lock.json'), 'utf8')
  t.assert.equal(await readFile(join(onDisk, 'stasis.lock.json'), 'utf8'), written)
  const { repo, ...fromGithub } = JSON.parse(await readFile(join(github, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual([fromGithub, repo], [JSON.parse(written), { github: GITHUB, directory: '', commit: SHA }])
  t.assert.deepStrictEqual(readdirSync(laidOut).toSorted(), [...readdirSync(join(fixture, 'project')), 'stasis.lock.json'].toSorted(), 'no bundle written')
  // The bundle's entries and crates, each held to Cargo.lock's checksum.
  const lock = Lockfile.parse(written)
  const bundle = Bundle.parse(oracles.plain)
  t.assert.deepStrictEqual([[...lock.entries], [...lock.modules.keys()]], [[...bundle.entries], [...bundle.modules.keys()]])
  for (const [crate, { integrity }] of bundle.modules) t.assert.equal(lock.modules.get(crate).integrity, integrity, crate)
  t.assert.ok(lock.modules.get('vendor/cfg-if').integrity.startsWith('sha256-'))
  // One there is not read, but refused.
  await t.assert.rejects(bundleCommand({ cwd: laidOut, entries: ENTRIES, deptree: true, env: {}, lockfileOnly: true }), { message: 'bundleCommand: stasis.lock.json is there, and no lockfile is read for a non-JS build: remove it to write it anew' })
  await t.assert.rejects(bundleCommand({ cwd: onDisk, entries: ENTRIES, env: {}, lockfile: 'stasis.lock.json', output: 'again.br' }), { message: 'bundleCommand: stasis.lock.json is there, and no lockfile is read for a non-JS build: remove it to write it anew' })
  await t.assert.rejects(githubBundleCommand({ cwd: github, env: {}, github: GITHUB, sha: SHA, packageManager: 'cargo', client: fakeClient(files), entries: ENTRIES, lockfile: 'stasis.lock.json', output: 'again.br' }), { message: 'githubBundleCommand: stasis.lock.json is there, and no lockfile is read for a non-JS build: remove it to write it anew' })
  t.assert.deepStrictEqual([onDisk, github].map((at) => readdirSync(at).includes('again.br')), [false, false], 'nothing written')
}))

test('buildVfsBundle with cargo puts `repo` on the Bundle', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const repo = { github: GITHUB, directory: 'programs/app', commit: SHA }
  t.assert.deepStrictEqual({ ...(await build({ repo })).bundle.repo }, repo)
})

// A JS project at the root, as an Anchor workspace's, with the fixture's Cargo workspace below it.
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
  const alone = await build()
  for (const [path, content] of alone.bundle.sources) t.assert.equal(built.bundle.sources.get(`programs/app/${path}`), content, path)
  for (const [bucket, { name, version, integrity }] of alone.bundle.modules) {
    const moved = built.bundle.modules.get(posix.join('programs/app', bucket))
    t.assert.deepStrictEqual({ name: moved.name, version: moved.version, integrity: moved.integrity }, { name, version, integrity }, bucket)
  }
  t.assert.deepStrictEqual({ ...built.bundle.repo }, { github: GITHUB, directory: '', commit: SHA })
})

// Two Cargo workspaces and a JS project, each installed by its own lockfile, with nothing to fetch.
const crate = (name, file) => ({
  'Cargo.toml': `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`,
  'Cargo.lock': `# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "${name}"\nversion = "0.1.0"\n`,
  [`src/${file}`]: '',
})
const threeTrees = (config) => ({
  'package.json': json({ name: 'root', version: '1.0.0', private: true }),
  'pnpm-lock.yaml': lockfile('.'),
  'app/src/index.js': 'module.exports = 1\n',
  ...under('a', crate('a', 'lib.rs')),
  ...under('b', crate('b', 'main.rs')),
  'stasis.config.json': json({ lockfiles: ['a/Cargo.lock', 'b/Cargo.lock', 'pnpm-lock.yaml'], ...config }),
})
const MIXED = ['a/src/*.rs', 'b/src/*.rs', 'app/src/index.js']
const BUILT = ['a/src/lib.rs', 'app/src/index.js', 'b/src/main.rs']

test('JS and Rust entries of the lockfiles stasis.config.json names, given or named there, are built of their trees and merged', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const named = await buildVfsBundle({ vfs: vfsOf(threeTrees({ entries: Object.fromEntries(MIXED.map((entry) => [entry, {}])) })) })
  t.assert.deepStrictEqual(named.packageManagers, ['cargo', 'cargo', 'pnpm'])
  // github-bundle expands a pattern given, as the shell would one given `stasis bundle`.
  const builds = await Promise.all([
    buildVfsBundle({ vfs: vfsOf(threeTrees()), entries: BUILT }),
    buildGitHubBundle({ github: GITHUB, sha: SHA, client: fakeClient(threeTrees()), entries: MIXED }),
  ])
  for (const { bundle, packageManagers } of [named, ...builds]) {
    t.assert.deepStrictEqual(packageManagers, ['cargo', 'cargo', 'pnpm'])
    t.assert.deepStrictEqual([[...bundle.entries].toSorted(), [...bundle.sources.keys()].toSorted()], [BUILT, BUILT])
  }
  // A flag of one language alone is refused, as `stasis bundle` refuses it.
  await t.assert.rejects(buildVfsBundle({ vfs: vfsOf(threeTrees()), entries: BUILT, cargoFeatures: ['x'] }), /^Error: buildVfsBundle: --cargo-features is only valid for Rust bundles$/u)
})

test('stasis bundle --deptree builds JS and Rust entries of the lockfiles stasis.config.json names, given or named there', withTmp(async (t, checkout) => {
  const bundled = async (config, args) => {
    for (const [path, text] of Object.entries(threeTrees(config))) {
      // eslint-disable-next-line no-await-in-loop -- one file at a time
      await mkdir(dirname(join(checkout, path)), { recursive: true })
      // eslint-disable-next-line no-await-in-loop -- one file at a time
      await writeFile(join(checkout, path), text)
    }
    const child = spawn(process.execPath, [cli, 'bundle', '--deptree', '--output=out.br', ...args], { cwd: checkout, env: cleanEnv() })
    const stderr = []
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    const [status] = await once(child, 'close')
    t.assert.equal(status, 0, Buffer.concat(stderr).toString('utf8'))
    const { entries, formats } = JSON.parse(brotliDecompressSync(await readFile(join(checkout, 'out.br'))).toString('utf8'))
    return [entries.toSorted(), Object.keys(formats).toSorted()]
  }
  t.assert.deepStrictEqual(await bundled({}, BUILT), [BUILT, BUILT])
  t.assert.deepStrictEqual(await bundled({ entries: Object.fromEntries(MIXED.map((entry) => [entry, {}])) }, []), [BUILT, BUILT])
}))

test('buildGitHubBundle builds a .rs path from its Cargo workspace, the directory holding its Cargo.lock', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const github = (client, options) => buildGitHubBundle({ github: GITHUB, sha: SHA, client, ...options })
  const fromDisk = JSON.parse((await build({ entries: ['src/main.rs'] })).bundle.serialize())
  const alone = await github(fakeClient(under('rust', files)), { path: 'rust/src/main.rs' })
  t.assert.equal(alone.packageManager, 'cargo')
  t.assert.deepStrictEqual({ ...alone.bundle.repo }, { github: GITHUB, directory: 'rust', commit: SHA })
  t.assert.deepStrictEqual({ ...JSON.parse(alone.bundle.serialize()), repo: undefined }, { ...fromDisk, repo: undefined })
  const given = await github(fakeClient(monorepo()), { path: 'programs/app/src/main.rs', packageManager: 'cargo' })
  t.assert.deepStrictEqual({ ...given.bundle.repo }, { github: GITHUB, directory: 'programs/app', commit: SHA })
  t.assert.equal(given.bundle.serialize(), (await github(fakeClient(monorepo()), { directory: 'programs/app', entries: ['src/main.rs'], packageManager: 'cargo' })).bundle.serialize())
  t.assert.deepStrictEqual({ ...JSON.parse(given.bundle.serialize()), repo: undefined }, { ...fromDisk, repo: undefined })
  // Only the subtree is fetched, as with cargo given.
  const tarballs = (client) => client.calls.filter(([method]) => method.endsWith('Tarball')).map(([method]) => method)
  const detected = fakeClient(monorepo())
  const built = await github(detected, { path: 'programs/app/src/main.rs' })
  t.assert.equal(built.packageManager, 'cargo')
  t.assert.equal(built.bundle.serialize(), given.bundle.serialize())
  t.assert.deepStrictEqual(tarballs(detected), ['getRepoTreeTarball'])
  t.assert.equal((await github(fakeClient(monorepo()), { directory: 'programs/app', entries: ['src/*.rs'] })).bundle.serialize(), given.bundle.serialize())
  const tests = monorepo({ 'programs/app/tests/app.js': 'module.exports = 2\n' })
  const js = await github(fakeClient(tests), { directory: 'programs/app', entries: ['tests/app.js'] })
  t.assert.equal(js.packageManager, 'pnpm')
  t.assert.deepStrictEqual([...js.bundle.sources.keys()], ['programs/app/tests/app.js'])
  await t.assert.rejects(github(fakeClient(tests), { directory: 'programs/app' }), /more than one lockfile installs \/programs\/app: \/pnpm-lock\.yaml \(pnpm\), \/programs\/app\/Cargo\.lock \(cargo\)$/u)
})
