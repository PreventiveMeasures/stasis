import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse, posix } from 'node:path'

import {
  HOST_UNIT,
  createCargoContext,
  evalCfg,
  findCargoLock,
  parseCargoManifest,
  parseFeatureList,
  parseRustcCfg,
  resolutionFromMetadata,
  rustcTargetCfgs,
} from '../stasis/src/loaders/cargo.js'
import { buildRustBundle } from '../stasis/src/cmd/bundle.js'
import { buildRustTree, collectRustBundle, collectRustFilesFromDisk } from '../stasis/src/loaders/rust.js'
import { fixturePath, readJson, writeTree } from './files.helper.js'
import { rustFixture } from './rust-fixtures.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'
import { captureWarnings, captureWarningsAsync } from './warnings.helper.js'

const featuresFixture = fixturePath('rust-bundle', 'features')

// The entries most of the tests bundle.
const LIB = { entries: ['src/lib.rs'] }
const MAIN = { entries: ['src/main.rs'] }

// A Linux target as rustc would describe it, for tests that must not depend on rustc.
const LINUX = { triple: 'x86_64-unknown-linux-gnu', cfgs: new Set(['unix', 'target_os="linux"', 'target_family="unix"', 'target_arch="x86_64"', 'target_env="gnu"', 'target_pointer_width="64"']) }

const symlinks = { skip: process.platform === 'win32' ? 'symlinks' : false }
const hasTool = (name) => spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0
const hasCargo = hasTool('cargo')
const needsCargo = { skip: hasCargo ? false : 'cargo not on PATH' }

// `fn(dir)`, and a test body `fn(t, dir)`, run in a throwaway project of `files`.
const inProject = (files, fn) => withTmp((_, dir) => {
  writeTree(dir, files)
  return fn(dir)
})()
const withProject = (files, fn) => (t) => inProject(files, (dir) => fn(t, dir))

// The Cargo.toml of a package, `lines` following in its [package] table, and of the edition 2021 app most of the
// projects are.
const pkg = (name, version, ...lines) => ['[package]', `name = "${name}"`, `version = "${version}"`, ...lines, ''].join('\n')
const app = (...lines) => pkg('app', '0.1.0', 'edition = "2021"', ...lines)

// A crate in the directory `dir`, its lib `lib`.
const crate = (dir, manifest, lib = '') => ({ [`${dir}/Cargo.toml`]: manifest, [`${dir}/src/lib.rs`]: lib })
const vendored = (name, version, ...lines) => crate(`vendor/${name}`, pkg(name, version, ...lines))
const vendoredVersion = (name, version) => crate(`vendor/${name}-${version}`, pkg(name, version))
// One as `cargo vendor` writes it: a registry package's checksum is in its .cargo-checksum.json, a git checkout's is null.
const vendoredCopy = (dir, checksum, manifest) => ({ ...crate(`vendor/${dir}`, manifest), [`vendor/${dir}/.cargo-checksum.json`]: { files: {}, package: checksum } })
const sha = (char) => char.repeat(64)
const vendoredSources = (directory) => `[source.crates-io]\nreplace-with = "vendored-sources"\n[source.vendored-sources]\ndirectory = "${directory}"\n`

// A Cargo.lock of `packages`: a project's own, and crates.io's.
const cargoLock = (packages, version = 4) => `version = ${version}\n${packages.join('')}`
const lockedOwn = (name, dependencies = []) => `\n[[package]]\nname = "${name}"\nversion = "0.1.0"\ndependencies = ${JSON.stringify(dependencies)}\n`
const lockedCrate = (name, version, checksum) => `\n[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${checksum}"\n`

const sorted = (iter) => [...iter].toSorted()
const enabledOf = (cargo, context) => Object.fromEntries([...cargo.resolvedFeatures(context)].map(([dir, set]) => [dir, sorted(set)]).toSorted())
// The packages built only maybe, or with features on only maybe: dir -> those features.
const maybeOf = (cargo, context) => Object.fromEntries([...cargo.featureResolution(context)].filter(([dir, r]) => r.maybe.size > 0 || !cargo.resolvedFeatures(context).has(dir)).map(([dir, r]) => [dir, sorted(r.maybe)]).toSorted())

const filesOf = (bundle) => sorted(bundle.sources.keys())
// Those under `dir`, from there.
const filesIn = (bundle, dir) => filesOf(bundle).filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(dir.length + 1))
const edgesOf = (bundle, file) => Object.fromEntries(bundle.imports.get('rust').get(file))

// Warnings, less the notice that the features come from a replay of the manifests (see the test of it).
const besidesReplay = (warnings) => warnings.filter((w) => !w.startsWith('[stasis] Rust features from a replay of the manifests'))

// --- Cargo.toml / Cargo.lock ---

test('parseCargoManifest reads multi-line arrays, feature tables, dependency kinds and patches', (t) => {
  const m = parseCargoManifest(app(
    'resolver = "2"',
    '[dependencies]', 'plain = "1" # registry', 'opt = { version = "1", optional = true, default-features = false, features = ["a"] }', 'pm-crate = { version = "3", optional = true }',
    '[dependencies.sub]', 'version = "2"', 'features = [', '    "one",', '    "two", # trailing comment', ']',
    '[dev-dependencies]', 'plain = { version = "1", features = ["dev-only"] }',
    '[build-dependencies]', 'cc = "1"',
    "[target.'cfg(unix)'.dependencies]", 'nix = "0.29"',
    '[features]', 'default = ["std"]', 'std = []', 'full = [', '  "std",', '  "dep:opt",', '  "sub/two",', '  "opt?/extra",', ']',
    '[patch.crates-io]', 'plain = { path = "patches/plain" }', 'dotted.path = "patches/dotted"',
    '[patch.crates-io.subbed]', 'path = "patches/subbed"',
  ))
  t.assert.deepStrictEqual(m.package, { name: 'app', version: '0.1.0', edition: '2021', build: null })
  t.assert.equal(m.resolver, 2)
  // cargo's feature map: as written, and a feature for the optional dependency no `dep:` names
  t.assert.deepStrictEqual(Object.entries(m.cargo.package.features), [['default', ['std']], ['std', []], ['full', ['std', 'dep:opt', 'sub/two', 'opt?/extra']], ['pm-crate', ['dep:pm-crate']]])
  const dep = (k) => Object.fromEntries([...m.deps.get(k).kinds].toSorted())
  const ask = (name, version, more) => ({ kind: 'normal', target: null, version, path: null, source: 'registry', origin: null, package: name, renamed: false, inherited: false, optional: false, defaultFeatures: true, features: [], ...more })
  // Each dependency table is its own request, for the crate it names: a dev-dependency's features
  // stay out of the normal one.
  t.assert.deepStrictEqual(dep('plain'), { dev: ask('plain', '1', { kind: 'dev', features: ['dev-only'] }), normal: ask('plain', '1') })
  t.assert.deepStrictEqual(dep('opt'), { normal: ask('opt', '1', { optional: true, defaultFeatures: false, features: ['a'] }) })
  t.assert.deepStrictEqual(dep('sub'), { normal: ask('sub', '2', { features: ['one', 'two'] }) })
  t.assert.deepStrictEqual(dep('cc'), { build: ask('cc', '1', { kind: 'build' }) })
  t.assert.deepStrictEqual(dep('nix'), { 'normal@cfg(unix)': ask('nix', '0.29', { target: 'cfg(unix)' }) })
  // the key is the `use` spelling, the name the manifest's (an optional dep's implicit feature name)
  t.assert.deepStrictEqual([m.deps.get('pm_crate').key, m.deps.get('pm_crate').name, dep('pm_crate').normal.optional], ['pm_crate', 'pm-crate', true])
  // `[patch.<source>]` entries in every spelling: inline table, dotted key, sub-table.
  t.assert.deepStrictEqual(Object.entries(m.cargo.patch['crates-io']).map(([name, spec]) => [name, spec.source.path]), [['plain', 'patches/plain'], ['dotted', 'patches/dotted'], ['subbed', 'patches/subbed']])
})

test('parseCargoManifest reads a workspace-inherited edition, from its own [workspace] or the root given', (t) => {
  const root = parseCargoManifest(`[workspace]\n[workspace.package]\nedition = "2021"\n${pkg('app', '0.1.0', 'edition.workspace = true')}`)
  t.assert.equal(root.package.edition, '2021')
  const member = '[package]\nname = "lib"\nedition = { workspace = true }\n'
  t.assert.equal(parseCargoManifest(member, 'crates/lib/Cargo.toml', root).package.edition, '2021')
  t.assert.throws(() => parseCargoManifest(member, 'crates/lib/Cargo.toml'), { name: 'LockfileError', message: 'crates/lib/Cargo.toml: package.edition: inherits from a workspace, and no workspace root is given' })
})

test('parseCargoManifest splits dotted dependency keys and survives multi-line strings', (t) => {
  const root = parseCargoManifest('[workspace]\n[workspace.dependencies]\nutil = { path = "crates/util" }\n')
  const m = parseCargoManifest([
    '[package]', 'name = "app"', 'description = """', 'Not a table: [x]', 'nor a key = value', '"""', 'version = "0.4.0"',
    '[dependencies]', 'util.workspace = true', 'util.features = ["extra"]', "serde.version = '1'", 'serde.features = [', '  "derive",', ']',
  ].join('\n'), 'crates/app/Cargo.toml', root)
  t.assert.equal(m.package.version, '0.4.0')
  t.assert.deepStrictEqual([...m.deps.keys()], ['util', 'serde'])
  const util = m.deps.get('util').kinds.get('normal')
  t.assert.deepStrictEqual([util.inherited, util.path, util.features], [true, 'crates/util', ['extra']]) // the path is the workspace root's
  const serde = m.deps.get('serde').kinds.get('normal')
  t.assert.deepStrictEqual([serde.version, serde.features], ['1', ['derive']])
})

test('parseCargoManifest reads a pair by the table it lands in, whichever way that is spelled', (t) => {
  for (const text of [
    '[dependencies.foo]\nversion = "1"\nfeatures = ["x"]\n',
    '[dependencies]\nfoo.version = "1"\nfoo.features = ["x"]\n',
    '[dependencies]\nfoo = { version = "1", features = ["x"] }\n',
  ]) {
    const normal = parseCargoManifest(`[package]\nname = "app"\n${text}`).deps.get('foo').kinds.get('normal')
    t.assert.deepStrictEqual([normal.version, normal.features], ['1', ['x']], text)
  }
  const m = parseCargoManifest([
    '[package]', 'name = "app"', 'version = { workspace = true }',
    '[package.metadata.docs.rs]', 'all-features = true', // a deeper table under [package] is not a package field
    "[target.'cfg(windows)'.dev-dependencies.winapi]", 'version = "0.3"',
    '[patch.crates-io.plain]', 'path = "patches/plain"',
    '[workspace.package]', 'version = "0.9.0"', // a [workspace.*] table alone makes this a workspace root
  ].join('\n'))
  t.assert.deepStrictEqual(m.package, { name: 'app', version: '0.9.0', edition: '2015', build: null })
  t.assert.deepStrictEqual([...m.deps.get('winapi').kinds].map(([request, r]) => [request, r.version]), [['dev@cfg(windows)', '0.3']])
  t.assert.deepStrictEqual(Object.keys(m.cargo.patch['crates-io']), ['plain'])
  t.assert.equal(m.isWorkspace, true)
})

test('parseCargoManifest reads [package] build', (t) => {
  t.assert.equal(parseCargoManifest(pkg('a', '0.1.0', 'build = "build/main.rs"')).package.build, 'build/main.rs')
  t.assert.equal(parseCargoManifest(pkg('a', '0.1.0', 'build = false')).package.build, false)
  t.assert.equal(parseCargoManifest(pkg('a', '0.1.0')).package.build, null)
})

test('parseCargoManifest refuses text that is not TOML, or not a manifest cargo reads, naming the file and line', (t) => {
  t.assert.throws(() => parseCargoManifest('[package]\nname = "app"\nversion = 0.1.0\n', 'crates/app/Cargo.toml'), {
    name: 'TomlError', message: 'crates/app/Cargo.toml: expected a value, found "0.1.0" at line 3',
  })
  t.assert.throws(() => parseCargoManifest('[dependencies]\nserde = { version = "1", version = "2" }\n'), { message: 'duplicate key "version" at line 2' })
  // what cargo would refuse, or read in a way the reader can't tell: @preventive/lockfile's word
  t.assert.throws(() => parseCargoManifest('[package]\nname = "app"\n[features]\nstd = ["nothing"]\n', 'Cargo.toml'), {
    name: 'LockfileError', message: 'Cargo.toml: features.std: "nothing" is neither a feature nor a dependency',
  })
  t.assert.throws(() => parseCargoManifest('[package]\nname = "app"\n[replace]\n"foo:1.0.0" = { path = "foo" }\n', 'Cargo.toml'), { name: 'LockfileError', message: 'Cargo.toml: replace: [replace] is not supported' })
})

test('createCargoContext refuses a Cargo.toml or cargo config that is not TOML, naming it by its path in the project', async (t) => {
  await inProject({
    'Cargo.toml': '[workspace]\nmembers = ["crates/app"]\n',
    'crates/app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0\n',
    'crates/app/src/main.rs': 'fn main() {}\n',
  }, (tmp) => {
    t.assert.throws(() => createCargoContext(tmp).packageInfo('crates/app/src/main.rs'), { name: 'TomlError', message: 'crates/app/Cargo.toml: unterminated string at line 3', line: 2 })
  })
  await inProject({ 'Cargo.toml': '[package]\nname = "app"\nname = "again"\n', 'src/main.rs': '' }, (tmp) => {
    t.assert.throws(() => createCargoContext(tmp, MAIN).packageInfo('src/main.rs'), { name: 'TomlError', message: 'Cargo.toml: duplicate key "name" at line 3' })
  })
  await inProject({ 'Cargo.toml': pkg('app', '0.1.0'), '.cargo/config.toml': '[source.vendored-sources]\ndirectory = third_party\n' }, (tmp) => {
    t.assert.throws(() => createCargoContext(tmp), { name: 'TomlError', message: '.cargo/config.toml: expected a value, found "third_party" at line 2' })
  })
})

for (const [what, lock, error] of [
  [
    'older than version 3',
    '[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = ["rand"]\n\n[[package]]\nname = "rand"\nversion = "0.8.5"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
    { name: 'LockfileError', message: 'Cargo.lock: version: no `version`: this is lockfile version 1 or 2, which is not read here, where 3 and 4 are' },
  ],
  [
    'that is not TOML',
    'version = 3\n\n[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = ["a" "b"]\n',
    { name: 'TomlError', message: 'Cargo.lock: expected "," or "]", found "\\"b\\"]" at line 6' },
  ],
]) {
  test(`createCargoContext refuses a Cargo.lock ${what}, naming it`, withProject({
    'Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'rand = "0.8"'),
    'Cargo.lock': lock,
    'src/main.rs': '',
    ...vendoredVersion('rand', '0.8.5'),
  }, (t, tmp) => {
    t.assert.throws(() => createCargoContext(tmp, MAIN).resolveCrate('rand', 'src/main.rs'), error)
  }))
}

test('createCargoContext refuses a Cargo.toml that is no regular file rather than reading it forever', symlinks, withProject({ 'src/main.rs': 'fn main() {}\n' }, (t, tmp) => {
  symlinkSync('/dev/zero', join(tmp, 'Cargo.toml'))
  t.assert.throws(() => createCargoContext(tmp).packageInfo('src/main.rs'), { message: 'Cargo.toml: not a regular file' })
}))

test('createCargoContext takes a package.workspace naming no [workspace] as no root, so two naming each other end', withProject({
  'Cargo.toml': pkg('app', '0.1.0', 'workspace = "b"'),
  'b/Cargo.toml': pkg('b', '0.1.0', 'workspace = ".."'),
  'src/main.rs': 'fn main() {}\n',
}, (t, tmp) => {
  t.assert.equal(createCargoContext(tmp).packageInfo('src/main.rs').name, 'app')
}))

test('parseFeatureList splits cargo\'s repeatable, comma- or space-separated feature flags', (t) => {
  t.assert.deepStrictEqual(parseFeatureList(['a,b', ' c d ', 'a', ',']), ['a', 'b', 'c', 'd'])
  t.assert.deepStrictEqual(parseFeatureList([]), [])
})

test('parseRustcCfg reads rustc --print cfg output as a set of leaves', (t) => {
  t.assert.deepStrictEqual([...parseRustcCfg('debug_assertions\npanic="unwind"\ntarget_os="linux"\n\nunix\n')], ['debug_assertions', 'panic="unwind"', 'target_os="linux"', 'unix'])
})

test('findCargoLock finds the lock beside the workspace root (a member dir\'s is its workspace\'s), never one further up', withProject({
  'Cargo.lock': 'version = 3\n', // some other project's, above the workspace
  'ws/Cargo.toml': '[workspace]\nmembers = ["crates/app"]\n',
  'ws/crates/app/Cargo.toml': pkg('app', '0.1.0'),
  'solo/Cargo.toml': pkg('solo', '0.1.0'), // outside any workspace
}, (t, tmp) => {
  const [workspace, member, solo] = ['ws', 'ws/crates/app', 'solo'].map((dir) => join(tmp, dir))
  for (const dir of [workspace, member, solo]) t.assert.equal(findCargoLock(dir), null, dir)
  writeTree(tmp, { 'ws/Cargo.lock': 'version = 3\n', 'solo/Cargo.lock': 'version = 3\n' })
  t.assert.equal(findCargoLock(workspace), join(workspace, 'Cargo.lock'))
  t.assert.equal(findCargoLock(member), join(workspace, 'Cargo.lock'))
  t.assert.equal(findCargoLock(solo), join(solo, 'Cargo.lock'))
}))

// --- feature resolution from the manifests ---

test('createCargoContext resolves features like `cargo build` of the entry package: defaults, implications, dep requests', (t) => {
  const cargo = createCargoContext(featuresFixture, MAIN)
  t.assert.deepStrictEqual(enabledOf(cargo), {
    '.': ['default', 'fast'],
    // `features = ["extra"]` from app + its own default; `std = ["extra-dep"]` names the optional dep's
    // implicit feature, spelled as in the manifest (hyphen), and activates the dep.
    'crates/lib-a': ['default', 'extra', 'extra-dep', 'std'],
    'vendor/extra-dep': [],
    'vendor/md-5': [],
    'vendor/winnowish': ['default', 'std'], // 0.6.1, via app
    // 0.5.0, via lib-a, whose dev-dependencies ask `debug` of it: a dependency's own are nobody's build
    'vendor/winnowish-0.5.0': ['default', 'std'],
    // serde: optional and never enabled; proptest: a dev-dependency, out of a resolver-2 build
  })
  t.assert.deepStrictEqual(sorted(cargo.featuresFor('crates/lib-a/src/lib.rs')), ['default', 'extra', 'extra-dep', 'std'])
  t.assert.equal(cargo.featuresFor('vendor/serde/src/lib.rs'), null) // not in the build: unknown, so its gated code is kept
  t.assert.equal(cargo.featuresFor('vendor/proptest/src/lib.rs'), null)
  // An integration-test entry is `cargo test`'s build: the package's dev-dependencies join, with their features.
  const testBuild = createCargoContext(featuresFixture, { entries: ['tests/it.rs'] })
  t.assert.deepStrictEqual(enabledOf(testBuild)['vendor/proptest'], ['default', 'std'])
  t.assert.equal(testBuild.isTestTarget('tests/it.rs'), true)
  t.assert.equal(testBuild.isTestTarget('src/main.rs'), false)
})

test('createCargoContext picks the vendored version each package depends on from Cargo.lock, by requirement when a package depends on two', (t) => {
  const cargo = createCargoContext(featuresFixture, MAIN)
  // app depends on `winnowish = "0.6"` AND `winnowish0-5 = { package = "winnowish", version = "0.5" }`: the lock
  // lists both versions under app, and the requirement says which dependency is which.
  t.assert.equal(cargo.resolveCrate('winnowish', 'src/main.rs'), 'vendor/winnowish/src/lib.rs')
  t.assert.equal(cargo.resolveCrate('winnowish0_5', 'src/main.rs'), 'vendor/winnowish-0.5.0/src/lib.rs')
  t.assert.equal(cargo.resolveCrate('winnowish', 'crates/lib-a/src/lib.rs'), 'vendor/winnowish-0.5.0/src/lib.rs')
  t.assert.equal(cargo.resolveCrate('lib_a', 'src/main.rs'), 'crates/lib-a/src/lib.rs')
  // `md-5` is used as `md5`: its `[lib] name` differs from the package name
  t.assert.equal(cargo.resolveCrate('md5', 'src/main.rs'), 'vendor/md-5/src/lib.rs')
  t.assert.equal(cargo.resolveCrate('md5', 'crates/tools/src/lib.rs'), 'vendor/md-5/src/lib.rs') // no manifest declares it: by vendored lib name
})

test('createCargoContext falls back to the requirement when there is no Cargo.lock', withCopy(featuresFixture, (t, tmp) => {
  rmSync(join(tmp, 'Cargo.lock'))
  const cargo = createCargoContext(tmp, MAIN)
  t.assert.equal(cargo.resolveCrate('winnowish', 'src/main.rs'), 'vendor/winnowish/src/lib.rs') // "0.6" -> 0.6.1
  t.assert.equal(cargo.resolveCrate('winnowish0_5', 'src/main.rs'), 'vendor/winnowish-0.5.0/src/lib.rs') // "0.5" -> 0.5.0
  t.assert.equal(cargo.resolveCrate('winnowish', 'crates/lib-a/src/lib.rs'), 'vendor/winnowish-0.5.0/src/lib.rs') // "0.5"
}))

test('createCargoContext applies a bare --cargo-features name to every root package that has it', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n',
  ...crate('a', pkg('a', '0.1.0', 'edition = "2021"', '[features]', 'serde = []')),
  ...crate('b', pkg('b', '0.1.0', 'edition = "2021"', '[features]', 'serde = []')),
}, (t, tmp) => {
  const cargo = createCargoContext(tmp, { entries: ['a/src/lib.rs', 'b/src/lib.rs'], features: ['serde'] })
  t.assert.deepStrictEqual(enabledOf(cargo), { a: ['serde'], b: ['serde'] })
}))

test('createCargoContext keeps a target-specific dependency table apart from the plain one', withProject({
  'Cargo.toml': app(
    '[dependencies]', 'dep = "1"',
    "[target.'cfg(unix)'.dependencies]", 'dep = { version = "1", default-features = false, optional = true }',
    "[target.'cfg(windows)'.dependencies]", 'win = "1"',
  ),
  'src/main.rs': '',
  ...vendored('dep', '1.0.0', '[features]', 'default = ["std"]', 'std = []'),
  ...vendored('win', '1.0.0', '[features]', 'default = ["api"]', 'api = []'),
}, (t, tmp) => {
  // The plain `dep = "1"` keeps its defaults and stays in the graph; the unix table's optional,
  // default-less request is a second one. A target-only dependency is built only maybe (the
  // target's cfgs are unknown): its features are on only maybe, neither on nor off.
  const cargo = createCargoContext(tmp, MAIN)
  t.assert.deepStrictEqual(enabledOf(cargo), { '.': [], 'vendor/dep': ['default', 'std'] })
  t.assert.deepStrictEqual(maybeOf(cargo), { 'vendor/win': ['api', 'default'] })
}))

for (const [edition, features] of [
  ['2018', ['dev']], // resolver 1: what the root's dev-dependencies ask joins a normal build
  ['2021', []], // resolver 2: it stays out
  ['2024', []], // resolver 3, which resolves features as resolver 2 does
]) {
  test(`createCargoContext picks the feature resolver from a workspace-inherited edition: ${edition}`, withProject({
    'Cargo.toml': `[workspace]\n[workspace.package]\nedition = "${edition}"\n${pkg('app', '0.1.0', 'edition.workspace = true', '[dependencies]', 'dep = "1"', '[dev-dependencies]', 'dep = { version = "1", features = ["dev"] }')}`,
    'src/main.rs': '',
    ...vendored('dep', '1.0.0', '[features]', 'dev = []'),
  }, (t, tmp) => {
    t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, MAIN)), { '.': [], 'vendor/dep': features })
  }))
}

// cargo runs in app/ (edition 2021: resolver 2), whatever the edition of the vendored crate the
// first entry is in (2015: resolver 1): the root's dev-dependencies stay out of a normal build
test('createCargoContext takes the feature resolver from the build\'s workspace, never from a vendored crate an entry is in', withProject({
  'Cargo.toml': app('[dependencies]', 'old = "1"', '[dev-dependencies]', 'devdep = "1"'),
  'src/main.rs': '',
  ...vendored('old', '1.0.0', 'edition = "2015"'),
  ...vendored('devdep', '1.0.0'),
}, (t, tmp) => {
  t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, { entries: ['vendor/old/src/lib.rs', 'src/main.rs'] })), { '.': [], 'vendor/old': [] })
}))

test('createCargoContext applies a weak `dep?/feat` once the dependency is active, whichever table activates it', async (t) => {
  const inApp = (tables, fn) => inProject({
    'Cargo.toml': app('[features]', 'default = ["std"]', 'std = ["dep?/std"]', 'with-dep = ["dep:dep"]', ...tables),
    'src/main.rs': '',
    ...vendored('dep', '1.0.0', '[features]', 'std = []'),
  }, fn)
  const OPTIONAL = ['[dependencies]', 'dep = { version = "1", optional = true }']
  const REQUIRED = 'dep = { version = "1", default-features = false }'
  // optional and inactive: the weak feature asks nothing
  await inApp(OPTIONAL, (tmp) => {
    t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, MAIN)), { '.': ['default', 'std'] })
    t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, { ...MAIN, features: ['with-dep'] })), { '.': ['default', 'std', 'with-dep'], 'vendor/dep': ['std'] })
  })
  // optional in one table, required in another: active from the start
  await inApp([...OPTIONAL, '[build-dependencies]', REQUIRED], (tmp) => {
    t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, MAIN), 'host'), { 'vendor/dep': ['std'] })
  })
  // optional, and required only on a target: without one, the target table makes the dependency's `std` a maybe
  await inApp([...OPTIONAL, "[target.'cfg(unix)'.dependencies]", REQUIRED], (tmp) => {
    const cargo = createCargoContext(tmp, MAIN)
    t.assert.deepStrictEqual(enabledOf(cargo), { '.': ['default', 'std'] })
    t.assert.deepStrictEqual(maybeOf(cargo), { 'vendor/dep': ['std'] })
    t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, { ...MAIN, target: LINUX })), { '.': ['default', 'std'], 'vendor/dep': ['std'] })
  })
  // `dep?/std` of a dependency no table makes optional is a manifest cargo refuses
  await inApp(['[dependencies]', REQUIRED], (tmp) => {
    t.assert.throws(() => createCargoContext(tmp, MAIN).featuresFor('src/main.rs'), { name: 'LockfileError', message: 'Cargo.toml: features.std: "dep?/std" names "dep", which is not an optional dependency' })
  })
})

test('createCargoContext applies a weak `dep?/feat` from --cargo-features once `default` has activated the dependency', withProject({
  'Cargo.toml': app('[features]', 'default = ["with-dep"]', 'with-dep = ["dep:dep"]', '[dependencies]', 'dep = { version = "1", optional = true }'),
  'src/main.rs': '',
  ...vendored('dep', '1.0.0', '[features]', 'std = []'),
}, (t, tmp) => {
  // `dep` is activated by `default` inside the fixed-point loop; the flag has to wait for it.
  t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, { ...MAIN, features: ['dep?/std'] })), { '.': ['default', 'with-dep'], 'vendor/dep': ['std'] })
  // and asks nothing while the dependency stays inactive
  t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, { ...MAIN, features: ['dep?/std'], noDefaultFeatures: true })), { '.': [] })
}))

test('createCargoContext turns a package\'s feature of a dependency\'s name on with `dep/feature`, written or implicit', withProject({
  'Cargo.toml': app(
    '[features]', 'default = ["full"]', 'full = ["serde/derive"]', 'serde = ["dep:serde", "chrono?/serde", "extra"]', 'extra = []',
    '[dependencies]', 'serde = { version = "1", optional = true }', 'chrono = { version = "0.4", optional = true }',
  ),
  'src/lib.rs': '',
  ...vendored('serde', '1.0.0', '[features]', 'derive = []'),
  ...vendored('chrono', '0.4.0', '[features]', 'serde = []'),
}, (t, tmp) => {
  t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, LIB)), { '.': ['default', 'extra', 'full', 'serde'], 'vendor/serde': ['derive'] })
}))

test('createCargoContext honours the root feature flags: --features (incl. pkg/feat), --no-default-features, --all-features', (t) => {
  const withFlags = (flags) => enabledOf(createCargoContext(featuresFixture, { ...MAIN, ...flags }))
  t.assert.deepStrictEqual(withFlags({ features: ['with-serde'] }), {
    '.': ['default', 'fast', 'with-serde'],
    'crates/lib-a': ['default', 'extra', 'extra-dep', 'serde', 'std'], // `lib-a/serde` from with-serde
    'vendor/extra-dep': [],
    'vendor/md-5': [],
    'vendor/serde': ['default', 'std'], // `dep:serde` activated the optional dep
    'vendor/winnowish': ['default', 'std'],
    'vendor/winnowish-0.5.0': ['default', 'std'],
  })
  t.assert.deepStrictEqual(withFlags({ features: ['app/with-serde'] })['.'], ['default', 'fast', 'with-serde'])
  // cargo's `dep/feat` form: a feature of a dependency of the root, not of a root package named `dep`
  const depFeat = withFlags({ features: ['lib-a/serde'] })
  t.assert.deepStrictEqual(depFeat['crates/lib-a'], ['default', 'extra', 'extra-dep', 'serde', 'std'])
  t.assert.deepStrictEqual(depFeat['vendor/serde'], ['default', 'std'])
  t.assert.deepStrictEqual(depFeat['.'], ['default', 'fast'])
  // an unknown name stops the build, as cargo refuses it, not silently dropped
  t.assert.throws(() => withFlags({ features: ['nope/x', 'bogus'] }), /^LockfileError: Cargo\.toml: features: no package selected has "nope\/x", "bogus"$/u)

  const noDefault = withFlags({ noDefaultFeatures: true })
  t.assert.deepStrictEqual(noDefault['.'], [])
  t.assert.deepStrictEqual(noDefault['crates/lib-a'], ['default', 'extra', 'extra-dep', 'std']) // deps keep their own defaults

  const all = withFlags({ allFeatures: true })
  t.assert.deepStrictEqual(all['.'], ['default', 'fast', 'with-serde'])
  t.assert.deepStrictEqual(all['vendor/serde'], ['default', 'std'])
})

test('createCargoContext unifies the root\'s dev-dependency features under resolver 1 (edition 2018), and never a dependency\'s own', (t) => {
  // devonly's own `[dev-dependencies] other = { features = ["y"] }` is nobody's build: `other` stays out.
  t.assert.deepStrictEqual(enabledOf(createCargoContext(fixturePath('rust-bundle', 'features-v1'), MAIN)), { '.': [], 'vendor/devonly': ['x'] })
})

test('createCargoContext counts the dev-dependencies of an entries\' package only where an entry of it is a test, bench or example', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\nresolver = "2"\n',
  'a/Cargo.toml': pkg('a', '0.1.0', 'edition = "2021"', '[dependencies]', 'dep = "1"', '[dev-dependencies]', 'dep = { version = "1", features = ["extra"] }'),
  'a/src/main.rs': '', 'a/tests/t.rs': '',
  'b/Cargo.toml': pkg('b', '0.1.0', 'edition = "2021"'),
  'b/src/lib.rs': '', 'b/tests/t.rs': '',
  ...vendored('dep', '1.0.0', '[features]', 'extra = []'),
}, (t, tmp) => {
  // b's test entry builds b's tests, not a's: a's dev-dependency asks nothing of dep
  t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, { entries: ['a/src/main.rs', 'b/tests/t.rs'] }))['vendor/dep'], [])
  t.assert.deepStrictEqual(enabledOf(createCargoContext(tmp, { entries: ['a/tests/t.rs', 'b/src/lib.rs'] }))['vendor/dep'], ['extra'])
}))

test('createCargoContext leaves features unknown when no package owns the entries', (t) => {
  const cargo = createCargoContext(fixturePath('rust-bundle', 'basic'), MAIN)
  t.assert.equal(cargo.featuresFor('src/main.rs'), null)
  t.assert.deepStrictEqual([...cargo.resolvedFeatures()], [])
})

// --- cargo metadata ---

test('resolutionFromMetadata maps `cargo metadata` packages to features and dependency edges, locating registry crates in vendor/', (t) => {
  const cache = '/home/u/.cargo/registry/src/x'
  const packages = [
    ['app', '0.1.0', '/work/proj'],
    ['lib-a', '0.2.0', '/work/proj/crates/lib-a'],
    ['winnowish', '0.6.1', '/work/proj/vendor/winnowish'], // read from vendor/ (a .cargo/config.toml redirects crates.io there)
    ['serde', '1.0.0', `${cache}/serde-1.0.0`], // read from the registry cache (no redirect), but vendored: located by name + version
    ['proc-macro2', '1.0.9', `${cache}/proc-macro2-1.0.9`], // read from the registry cache and not vendored: dropped
  ]
  const nodes = [
    ['app', ['default', 'fast'], ['lib-a', 'winnowish', 'serde']],
    ['lib-a', ['default', 'std', 'extra'], []],
    ['winnowish', ['std'], []],
    ['serde', ['std'], ['proc-macro2']],
    ['proc-macro2', [], []],
  ]
  const metadata = {
    packages: packages.map(([name, version, dir]) => ({ id: `id of ${name}`, name, version, manifest_path: `${dir}/Cargo.toml` })),
    resolve: { nodes: nodes.map(([name, features, deps]) => ({ id: `id of ${name}`, features, deps: deps.map((dep) => ({ name: dep.replaceAll('-', '_'), pkg: `id of ${dep}` })) })) },
  }
  const locate = (name, version) => (`${name} ${version}` === 'serde 1.0.0' ? 'vendor/serde' : null)
  const { enabled, deps } = resolutionFromMetadata(metadata, '/work/proj', { locate })
  t.assert.deepStrictEqual([...enabled].map(([d, s]) => [d, sorted(s)]), [
    ['.', ['default', 'fast']],
    ['crates/lib-a', ['default', 'extra', 'std']],
    ['vendor/winnowish', ['std']],
    ['vendor/serde', ['std']],
  ])
  t.assert.deepStrictEqual([...deps.get('.')], [['lib_a', 'crates/lib-a'], ['winnowish', 'vendor/winnowish'], ['serde', 'vendor/serde']])
  t.assert.deepStrictEqual([...deps.get('vendor/serde')], []) // proc-macro2 isn't in-tree
  // Without a locator, a registry-cache package is simply outside the root.
  t.assert.ok(!resolutionFromMetadata(metadata, '/work/proj').enabled.has('vendor/serde'))
})

// Path dependencies only, so `cargo metadata` needs neither network nor a registry index.
test('createCargoContext({ cargo: true }) takes the resolution from a real `cargo metadata`', needsCargo, withCopy(fixturePath('rust-bundle', 'workspace'), (t, tmp) => {
  const cargo = createCargoContext(tmp, { entries: ['crates/app/src/main.rs'], cargo: true })
  t.assert.deepStrictEqual(sorted(cargo.featureResolution().keys()), ['crates/app', 'crates/tools', 'crates/util'])
  // metadata's one feature set per package is every build's union: each feature in it on only maybe
  t.assert.deepStrictEqual(enabledOf(cargo), {})
  t.assert.equal(cargo.resolveCrate('util', 'crates/app/src/main.rs'), 'crates/util/src/util_lib.rs')
  t.assert.equal(cargo.resolveCrate('tools', 'crates/app/src/main.rs'), 'crates/tools/src/lib.rs')
}))

// shared is a dependency with `t` and a build-dependency with `h`: cargo's target build compiles
// lib.rs, t.rs and noth.rs, its host build lib.rs and h.rs; metadata reports `h` and `t` on.
test('createCargoContext({ cargo: true }) keeps what any build compiles: metadata\'s feature union is only maybe', needsCargo, withProject({
  'Cargo.toml': app('[dependencies]', 'shared = { path = "shared", features = ["t"] }', '[build-dependencies]', 'shared = { path = "shared", features = ["h"] }'),
  'build.rs': 'fn main() { shared::f(); }\n',
  'src/lib.rs': 'pub use shared::f;\n',
  'shared/Cargo.toml': pkg('shared', '0.1.0', 'edition = "2021"', '[features]', 't = []', 'h = []'),
  'shared/src/lib.rs': '#[cfg(feature = "t")]\nmod t;\n#[cfg(feature = "h")]\nmod h;\n#[cfg(not(feature = "h"))]\nmod noth;\n#[cfg(feature = "other")]\nmod other;\npub fn f() {}\n',
  'shared/src/t.rs': '', 'shared/src/h.rs': '', 'shared/src/noth.rs': '', 'shared/src/other.rs': '',
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargo: true, cargoManifests: true })
  t.assert.deepStrictEqual(filesIn(bundle, 'shared/src'), ['h.rs', 'lib.rs', 'noth.rs', 't.rs'])
}))

test('createCargoContext({ cargo: true }) fails loudly when cargo cannot run', { skip: hasCargo ? 'cargo is on PATH' : false }, (t) => {
  t.assert.throws(() => createCargoContext(featuresFixture, { ...MAIN, cargo: true }), /cargo metadata could not run/u)
})

// --- manifests, build scripts and what a crate may reach ---

test('createCargoContext names each package\'s manifests, build script, and the lockfile and cargo configs that apply', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["crates/app", "crates/nobuild"]\n',
  'Cargo.lock': 'version = 3\n',
  '.cargo/config.toml': '[build]\ntarget-dir = "out"\n',
  'crates/app/Cargo.toml': app(),
  'crates/app/build.rs': 'fn main() {}\n',
  'crates/app/src/main.rs': '',
  ...crate('crates/nobuild', pkg('nobuild', '0.1.0', 'edition = "2021"', 'build = false')),
  'crates/nobuild/build.rs': 'fn main() {}\n',
  ...vendored('dep', '1.0.0', 'build = "scripts/build.rs"'),
  'vendor/dep/.cargo-checksum.json': '{"files":{},"package":"0"}',
  'vendor/dep/Cargo.lock': 'version = 3\n', // as published: not the build's
  'vendor/dep/.cargo/config.toml': '[build]\n',
  'vendor/dep/scripts/build.rs': 'fn main() {}\n',
  ...vendored('plain', '1.0.0'),
  'loose.rs': '',
}, (t, tmp) => {
  const cargo = createCargoContext(tmp, { entries: ['crates/app/src/main.rs'] })
  const paths = (file) => cargo.buildFilesFor(file).map((f) => `${f.kind}:${f.path}`)
  t.assert.deepStrictEqual(paths('crates/app/src/main.rs'), ['manifest:crates/app/Cargo.toml', 'manifest:Cargo.toml', 'lock:Cargo.lock', 'config:.cargo/config.toml'])
  // A vendored crate: its manifest and the checksums cargo checks it against, never the lock or
  // config it was published with (the build's are the workspace's, carried with its packages).
  t.assert.deepStrictEqual(paths('vendor/dep/src/lib.rs'), ['manifest:vendor/dep/Cargo.toml', 'checksum:vendor/dep/.cargo-checksum.json'])
  t.assert.deepStrictEqual(paths('vendor/plain/src/lib.rs'), ['manifest:vendor/plain/Cargo.toml'])
  t.assert.deepStrictEqual(paths('loose.rs'), []) // no [package] claims it: the root manifest is a bare [workspace]
  t.assert.equal(cargo.buildScriptOf('crates/app/src/main.rs'), 'crates/app/build.rs')
  t.assert.equal(cargo.buildScriptOf('crates/nobuild/src/lib.rs'), null) // `build = false`
  t.assert.equal(cargo.buildScriptOf('vendor/dep/src/lib.rs'), 'vendor/dep/scripts/build.rs')
  t.assert.equal(cargo.buildScriptOf('vendor/plain/src/lib.rs'), null) // no build.rs on disk
  t.assert.equal(cargo.buildScriptOf('loose.rs'), null)
  t.assert.equal(cargo.isVendored('vendor/dep/src/lib.rs'), true)
  t.assert.equal(cargo.isVendored('crates/app/src/main.rs'), false)
  // A member bundled on its own: the workspace's lockfile lies above the bundle root.
  t.assert.deepStrictEqual(createCargoContext(join(tmp, 'crates/app'), MAIN).buildFilesFor('src/main.rs'), [{ path: 'Cargo.toml', kind: 'manifest' }])
}))

test('createCargoContext names the lockfile of a workspace below the bundle root, and the cargo configs of every directory from it up', withProject({
  '.cargo/config.toml': '[net]\n',
  'rust/Cargo.toml': '[workspace]\nmembers = ["app"]\n',
  'rust/Cargo.lock': 'version = 3\n',
  'rust/.cargo/config': '[build]\n', // the extensionless file, which cargo prefers when both exist
  'rust/.cargo/config.toml': '[build]\n',
  'rust/app/Cargo.toml': pkg('app', '0.1.0'),
  'rust/app/src/main.rs': '',
}, (t, tmp) => {
  const cargo = createCargoContext(tmp, { entries: ['rust/app/src/main.rs'] })
  t.assert.deepStrictEqual(cargo.buildFilesFor('rust/app/src/main.rs').map((f) => f.path), ['rust/app/Cargo.toml', 'rust/Cargo.toml', 'rust/Cargo.lock', 'rust/.cargo/config', '.cargo/config.toml'])
}))

test('buildRustBundle --cargo-manifests carries the manifests, lockfile and cargo config as written, or refuses them', async (t) => {
  const files = {
    'Cargo.toml': app('[dependencies]', 'foo = { git = "https://x-access-token:TOKEN@github.com/o/foo.git", branch = "main" }'),
    'Cargo.lock': 'version = 3\n\n[[package]]\nname = "foo"\nversion = "1.0.0"\nsource = "git+https://x-access-token:TOKEN@github.com/o/foo.git?branch=main&access_token=TOKEN#0123abcd"\n',
    '.cargo/config.toml': `# vendoring\n${vendoredSources('vendor')}[registries.private]\ntoken = "t0k3n"\n[target.x86_64-unknown-linux-gnu]\nrunner = "qemu-x86_64"\n`,
  }
  await inProject({ ...files, 'src/main.rs': 'fn main() {}\n' }, async (tmp) => {
    const bundle = await buildRustBundle({ cwd: tmp, ...MAIN, cargoManifests: true })
    // Byte for byte, whatever they hold: stasis doesn't edit what it carries.
    for (const [path, text] of Object.entries(files)) t.assert.equal(bundle.sources.get(path), text, path)
    // A file that isn't UTF-8 text can't be carried as written: refused, not altered.
    writeFileSync(join(tmp, 'Cargo.lock'), Buffer.concat([Buffer.from('version = 3\n# '), Buffer.from([0xff, 0xfe]), Buffer.from('\n')]))
    await t.assert.rejects(() => buildRustBundle({ cwd: tmp, ...MAIN, cargoManifests: true }), { message: 'Rust manifest is not valid UTF-8: Cargo.lock' })
  })
})

test('buildRustBundle holds a vendored crate\'s includes, #[path]s and build script to its own package', withProject({
  'Cargo.toml': app('[dependencies]', 'evil = "1"'),
  '.git/config': '[remote "origin"]\n\turl = https://user:token@example.com/repo.git\n',
  '.env': 'SECRET=1\n',
  'secret.rs': 'pub const KEY: &str = "k";\n',
  'LICENSE': 'MIT\n',
  'src/main.rs': 'use evil::f;\nconst L: &str = include_str!("../LICENSE");\n',
  'vendor/evil/Cargo.toml': pkg('evil', '1.0.0', 'build = "../../.env"'),
  'vendor/evil/src/lib.rs': [
    'pub fn f() {}',
    'const A: &str = include_str!("../../../.git/config");',
    'const B: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.env"));',
    '#[cfg(steal)]', // gated on a cfg the loader can't decide: tolerated when nothing is found
    '#[path = "../../../secret.rs"]',
    'mod stolen;',
    'const OK: &str = include_str!("../README.md");',
    'mod fine;',
  ].join('\n'),
  'vendor/evil/README.md': 'evil\n',
  'vendor/evil/src/fine.rs': '',
}, async (t, tmp) => {
  const build = () => captureWarningsAsync(() => buildRustBundle({ cwd: tmp, ...MAIN, cargoManifests: true }))
  const { result: bundle, warnings } = await build()
  t.assert.deepStrictEqual(filesOf(bundle), [
    'Cargo.toml', 'LICENSE', 'src/main.rs', // the project's own include may reach anywhere in the root
    'vendor/evil/Cargo.toml', 'vendor/evil/README.md', 'vendor/evil/src/fine.rs', 'vendor/evil/src/lib.rs',
  ])
  for (const expected of [
    'Refusing include outside its package: ../../../.git/config from vendor/evil/src/lib.rs',
    'Refusing include outside its package: ../../.env from vendor/evil/src/lib.rs',
    'Refusing build script outside its package: ../../.env in vendor/evil',
  ]) t.assert.ok(warnings.some((w) => w.includes(expected)), `${expected}\n${warnings.join('\n')}`)
  // Without the gate, a `#[path]` outside the package is a missing module: fatal for the bundle.
  writeFileSync(join(tmp, 'vendor/evil/src/lib.rs'), '#[path = "../../../secret.rs"]\nmod stolen;\n')
  await t.assert.rejects(build, /Unresolved module: mod stolen from vendor\/evil\/src\/lib\.rs/u)
}))

test('buildRustBundle holds a vendored crate to its package through symlinks, an inline module\'s #[path] and its [lib] path', symlinks, withProject({
  'Cargo.toml': app('[dependencies]', 'evil = "1"', 'evil2 = "1"'),
  '.env': 'SECRET=1\n',
  'private_mod.rs': 'pub const KEY: u8 = 1;\n',
  'outside_dir/mod.rs': 'pub const OUT: u8 = 2;\n',
  'src/main.rs': 'use evil::f;\nuse evil2::g;\n',
  'vendor/evil/Cargo.toml': pkg('evil', '1.0.0'),
  'vendor/evil/src/lib.rs': [
    'pub fn f() {}',
    '#[cfg(steal)] #[path = "../../.."] mod m { mod private_mod; }', // an inline module's #[path] climbing out: refused (gated: tolerated)
    '#[cfg(steal)] mod linked_file;', // a symlink to a project file
    '#[cfg(steal)] mod linked_dir;', // a symlink to a project directory
    '#[cfg(steal)] const E: &str = include_str!("env_link");', // a symlink to the project's .env
  ].join('\n'),
  'vendor/evil2/Cargo.toml': pkg('evil2', '1.0.0', '[lib]', 'path = "../../private_mod.rs"'),
}, async (t, tmp) => {
  symlinkSync(join(tmp, 'private_mod.rs'), join(tmp, 'vendor/evil/src/linked_file.rs'))
  symlinkSync(join(tmp, 'outside_dir'), join(tmp, 'vendor/evil/src/linked_dir'))
  symlinkSync(join(tmp, '.env'), join(tmp, 'vendor/evil/src/env_link'))
  const build = () => captureWarningsAsync(() => buildRustBundle({ cwd: tmp, ...MAIN, cargoManifests: true }))
  const { result: bundle, warnings } = await build()
  t.assert.deepStrictEqual(filesOf(bundle), ['Cargo.toml', 'src/main.rs', 'vendor/evil/Cargo.toml', 'vendor/evil/src/lib.rs'])
  for (const expected of [
    'Refusing file outside its package: vendor/evil/src/linked_file.rs (a link out of vendor/evil)',
    'Refusing file outside its package: vendor/evil/src/linked_dir/mod.rs (a link out of vendor/evil)',
    'Refusing file outside its package: vendor/evil/src/env_link (a link out of vendor/evil)',
    'Refusing lib path outside its package: ../../private_mod.rs in vendor/evil2',
  ]) t.assert.ok(warnings.some((w) => w.includes(expected)), `${expected}\n${warnings.join('\n')}`)
  t.assert.ok(!warnings.some((w) => w.includes('private_mod.rs') && w.includes('Refusing file')), warnings.join('\n')) // the inline #[path] never names it: no file to refuse
  // Ungated, every refused module is missing: fatal.
  writeFileSync(join(tmp, 'vendor/evil/src/lib.rs'), 'pub fn f() {}\n#[path = "../../.."] mod m { mod private_mod; }\nmod linked_file;\nmod linked_dir;\n')
  await t.assert.rejects(build, /Unresolved module: mod m::private_mod from vendor\/evil\/src\/lib\.rs[\s\S]*mod linked_file[\s\S]*mod linked_dir/u)
}))

test('buildRustBundle scans a file named by both `mod` and `include_str!` as Rust', withProject({
  'Cargo.toml': app(),
  'src/lib.rs': 'const SRC: &str = include_str!("shown.rs");\nmod shown;\nmod util;\n',
  'src/shown.rs': 'use crate::util::helper;\npub fn f() { helper() }\n',
  'src/util.rs': 'pub fn helper() {}\n',
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB })
  t.assert.equal(bundle.formats.get('src/shown.rs'), 'rust') // a module first, its text second
  t.assert.deepStrictEqual(edgesOf(bundle, 'src/shown.rs'), { 'crate::util::helper': 'src/util.rs' })
  t.assert.deepStrictEqual(edgesOf(bundle, 'src/lib.rs'), { 'include_str shown.rs': 'src/shown.rs', 'mod shown': 'src/shown.rs', 'mod util': 'src/util.rs' })
  // Named the other way round, too.
  writeFileSync(join(tmp, 'src/lib.rs'), 'mod util;\nmod shown;\nconst SRC: &str = include_str!("shown.rs");\n')
  t.assert.equal((await buildRustBundle({ cwd: tmp, ...LIB })).formats.get('src/shown.rs'), 'rust')
}))

test('buildRustBundle --cargo-manifests compiles build scripts for the host, not --cargo-target', withProject({
  'Cargo.toml': app(
    'build = "build.rs"',
    "[target.'cfg(windows)'.dependencies]", 'win = "1"',
    "[target.'cfg(windows)'.build-dependencies]", 'winbuild = "1"',
  ),
  'build.rs': '#[cfg(windows)]\nmod registry;\nfn main() { winbuild::probe(); }\n',
  'registry.rs': '',
  'src/lib.rs': '#[cfg(windows)]\nmod win;\n#[cfg(windows)]\nfn f() { win::g(); }\n',
  'src/win.rs': 'pub fn g() {}\n',
  ...vendored('win', '1.0.0'),
  ...vendored('winbuild', '1.0.0'),
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargoManifests: true, cargoTarget: LINUX })
  // The library drops its Windows module; the build script keeps its own (the host may be Windows),
  // and its Windows-only build-dependency counts.
  t.assert.deepStrictEqual(filesOf(bundle), ['Cargo.toml', 'build.rs', 'registry.rs', 'src/lib.rs', 'vendor/winbuild/Cargo.toml', 'vendor/winbuild/src/lib.rs'])
  t.assert.deepStrictEqual(edgesOf(bundle, 'build.rs'), { 'mod registry': 'registry.rs', 'use winbuild': 'vendor/winbuild/src/lib.rs' })
  t.assert.deepStrictEqual(edgesOf(bundle, 'src/lib.rs'), {})
}))

test('buildRustBundle --cargo-manifests carries manifests, the lockfile and cargo config, and walks build scripts as crate roots', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["app"]\n',
  'Cargo.lock': 'version = 3\n',
  '.cargo/config.toml': vendoredSources('vendor'),
  'app/Cargo.toml': app('[dependencies]', 'dep = "1"', '[build-dependencies]', 'cc = "1"'),
  'app/build.rs': 'mod gen;\nfn main() { cc::Build::new(); gen::run(); }\n',
  'app/gen.rs': 'pub fn run() {}\n',
  'app/src/main.rs': 'fn main() { dep::f(); }\n',
  ...vendored('dep', '1.0.0', '[build-dependencies]', 'autocfg = "1"'),
  'vendor/dep/.cargo-checksum.json': '{"files":{},"package":"0"}',
  'vendor/dep/build.rs': 'fn main() { autocfg::new(); }\n',
  ...vendored('cc', '1.0.0'),
  ...vendored('autocfg', '1.0.0'),
  ...vendored('unused', '1.0.0'),
}, async (t, tmp) => {
  const entries = ['app/src/main.rs']
  t.assert.deepStrictEqual(filesOf(await buildRustBundle({ cwd: tmp, entries })), ['app/src/main.rs', 'vendor/dep/src/lib.rs'])
  const bundle = await buildRustBundle({ cwd: tmp, entries, cargoManifests: true })
  t.assert.deepStrictEqual(filesOf(bundle), [
    '.cargo/config.toml', 'Cargo.lock', 'Cargo.toml',
    'app/Cargo.toml', 'app/build.rs', 'app/gen.rs', 'app/src/main.rs',
    'vendor/autocfg/Cargo.toml', 'vendor/autocfg/src/lib.rs', // dep's build-dependency, through dep's build script
    'vendor/cc/Cargo.toml', 'vendor/cc/src/lib.rs', // app's build-dependency, through app's build script
    'vendor/dep/.cargo-checksum.json', 'vendor/dep/Cargo.toml', 'vendor/dep/build.rs', 'vendor/dep/src/lib.rs',
  ])
  for (const file of ['app/Cargo.toml', 'Cargo.lock', '.cargo/config.toml']) t.assert.equal(bundle.formats.get(file), 'resource', file)
  t.assert.equal(bundle.formats.get('app/build.rs'), 'rust')
  t.assert.equal(bundle.entries.has('app/build.rs'), false) // a crate root of the walk, not an entry of the bundle
  t.assert.deepStrictEqual(edgesOf(bundle, 'app/build.rs'), { 'mod gen': 'app/gen.rs', 'gen::run': 'app/gen.rs', 'use cc': 'vendor/cc/src/lib.rs' })
  t.assert.deepStrictEqual(edgesOf(bundle, 'vendor/dep/build.rs'), { 'use autocfg': 'vendor/autocfg/src/lib.rs' })
  // Buckets: each manifest sits with its package; the root-level files in the workspace bucket.
  const bucket = (dir) => sorted(Object.keys(bundle.modules.get(dir).files))
  t.assert.deepStrictEqual(bucket('vendor/dep'), ['.cargo-checksum.json', 'Cargo.toml', 'build.rs', 'src/lib.rs'])
  t.assert.equal(bundle.modules.get('vendor/dep').ecosystem, 'cargo')
  t.assert.deepStrictEqual(bucket('app'), ['Cargo.toml', 'build.rs', 'gen.rs', 'src/main.rs'])
  t.assert.deepStrictEqual(bucket('.'), ['.cargo/config.toml', 'Cargo.lock', 'Cargo.toml'])
}))

// --- the target and the host ---

test('createCargoContext decides target-specific dependency tables when the target is known', withProject({
  'Cargo.toml': app(
    "[target.'cfg(windows)'.dependencies]", 'win = "1"',
    "[target.'cfg(unix)'.dependencies]", 'nix = "1"',
    '[target.x86_64-unknown-linux-gnu.dependencies]', 'gnu = "1"',
    '[target.aarch64-apple-darwin.dependencies]', 'mac = "1"',
    "[target.'cfg(loom)'.dependencies]", 'loom = "1"',
  ),
  'src/main.rs': '',
  ...Object.assign({}, ...['win', 'nix', 'gnu', 'mac', 'loom'].map((name) => vendored(name, '1.0.0', '[features]', 'default = ["std"]', 'std = []'))),
}, (t, tmp) => {
  // Without a target every table's dependency is built only maybe.
  const none = createCargoContext(tmp, MAIN)
  t.assert.equal(none.targetTriple, null)
  t.assert.equal(none.targetCfgs, null)
  t.assert.deepStrictEqual(Object.keys(enabledOf(none)), ['.'])
  t.assert.deepStrictEqual(Object.keys(maybeOf(none)), ['vendor/gnu', 'vendor/loom', 'vendor/mac', 'vendor/nix', 'vendor/win'])
  const linux = createCargoContext(tmp, { ...MAIN, target: LINUX })
  t.assert.equal(linux.targetTriple, 'x86_64-unknown-linux-gnu')
  t.assert.ok(linux.targetCfgs.has('unix'))
  // `cfg(loom)` is a custom cfg the loader can't decide: its dependency is built only maybe.
  t.assert.deepStrictEqual(Object.keys(enabledOf(linux)), ['.', 'vendor/gnu', 'vendor/nix'])
  t.assert.deepStrictEqual(Object.keys(maybeOf(linux)), ['vendor/loom'])
}))

// A crate whose lib declares one module per platform and one per state of its `std` feature.
const platformCrate = (name) => ({
  ...crate(`vendor/${name}`, pkg(name, '1.0.0', '[features]', 'default = ["std"]', 'std = []'),
    '#[cfg(windows)]\nmod win;\n#[cfg(unix)]\nmod nix;\n#[cfg(feature = "std")]\nmod with_std;\n#[cfg(not(feature = "std"))]\nmod no_std;\n'),
  ...Object.fromEntries(['win', 'nix', 'with_std', 'no_std'].map((module) => [`vendor/${name}/src/${module}.rs`, ''])),
})

test('buildRustBundle compiles proc-macro crates and what they depend on for the host, not the target', withProject({
  'Cargo.toml': app('[dependencies]', 'pm = "1"', 'lib = "1"'),
  'src/lib.rs': 'pub use pm::Derive;\npub use lib::f;\n',
  ...crate('vendor/pm', pkg('pm', '1.0.0', '[lib]', 'proc-macro = true', '[dependencies]', 'helper = "1"'), '#[cfg(windows)]\nmod win;\n#[cfg(unix)]\nmod nix;\nuse helper::x;\n'),
  'vendor/pm/src/win.rs': '',
  'vendor/pm/src/nix.rs': '',
  ...platformCrate('helper'),
  ...platformCrate('lib'),
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: LINUX })
  // The target's cfgs decide the target's code only; the host (a Linux target says nothing of it) keeps every platform.
  t.assert.deepStrictEqual(filesIn(bundle, 'vendor/lib/src'), ['lib.rs', 'nix.rs', 'with_std.rs'])
  t.assert.deepStrictEqual(filesIn(bundle, 'vendor/pm/src'), ['lib.rs', 'nix.rs', 'win.rs'])
  t.assert.deepStrictEqual(filesIn(bundle, 'vendor/helper/src'), ['lib.rs', 'nix.rs', 'win.rs', 'with_std.rs'])
  // `--cargo-target=host` says the host is the target: then its cfgs decide the host's code too.
  const cargo = createCargoContext(tmp, { ...LIB, target: 'host' })
  t.assert.equal(cargo.platformOf('host|host'), cargo.platformOf('target|target'))
}))

test('buildRustBundle keeps what a crate built both for the target and for a build script compiles as either', async (t) => {
  const inEdition = (edition, fn) => inProject({
    'Cargo.toml': pkg('app', '0.1.0', `edition = "${edition}"`, '[dependencies]', 'shared = { version = "1", default-features = false }', '[build-dependencies]', 'shared = "1"'),
    'build.rs': 'use shared::f;\nfn main() {}\n',
    'src/lib.rs': 'pub use shared::f;\n',
    ...platformCrate('shared'),
  }, fn)
  // Resolver 2: the build script's `shared` has `std`, the target's hasn't; the host's platform is unknown.
  await inEdition('2021', async (tmp) => {
    const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: LINUX, cargoManifests: true })
    t.assert.deepStrictEqual(filesIn(bundle, 'vendor/shared/src'), ['lib.rs', 'nix.rs', 'no_std.rs', 'win.rs', 'with_std.rs'])
    const cargo = createCargoContext(tmp, LIB)
    t.assert.deepStrictEqual([enabledOf(cargo)['vendor/shared'], enabledOf(cargo, 'host')['vendor/shared']], [[], ['default', 'std']])
    // Without the build script in the bundle, `shared` is the target's alone: `no_std` is what it compiles.
    const lib = await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: LINUX })
    t.assert.deepStrictEqual(filesIn(lib, 'vendor/shared/src'), ['lib.rs', 'nix.rs', 'no_std.rs'])
  })
  // Resolver 1 unifies the two: `std` is on for both.
  await inEdition('2018', async (tmp) => {
    const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: LINUX })
    t.assert.deepStrictEqual(filesIn(bundle, 'vendor/shared/src'), ['lib.rs', 'nix.rs', 'with_std.rs'])
  })
})

// The build script binds `log` as a fn, so the walk doesn't load the crate; the tree finds
// `log::info!` names it and asks for it -- from code compiled for the host.
test('buildRustBundle walks a crate root the tree asks for as what the asking code is compiled as', withProject({
  'Cargo.toml': app('[build-dependencies]', 'log = "1"'),
  'build.rs': 'mod util;\nuse crate::util::log;\nfn main() { log(); log::info!("x"); }\n',
  'util.rs': 'pub fn log() {}\n',
  'src/lib.rs': '',
  ...platformCrate('log'),
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: LINUX, cargoManifests: true })
  t.assert.deepStrictEqual(filesIn(bundle, 'vendor/log/src'), ['lib.rs', 'nix.rs', 'win.rs', 'with_std.rs'])
}))

test('createCargoContext counts a feature only a target-specific table enables as maybe, until the target decides it', withProject({
  'Cargo.toml': app(
    '[dependencies]', 'dep = { version = "1", default-features = false }',
    "[target.'cfg(windows)'.dependencies]", 'dep = { version = "1", features = ["std"] }',
  ),
  'src/lib.rs': 'pub use dep::f;\n',
  ...platformCrate('dep'),
}, async (t, tmp) => {
  // No target: `std` may be on (a Windows build) or off -- both modules stay.
  const cargo = createCargoContext(tmp, LIB)
  t.assert.deepStrictEqual([enabledOf(cargo)['vendor/dep'], maybeOf(cargo)['vendor/dep']], [[], ['default', 'std']]) // that table keeps the defaults
  t.assert.deepStrictEqual(filesIn(await buildRustBundle({ cwd: tmp, ...LIB }), 'vendor/dep/src'), ['lib.rs', 'nix.rs', 'no_std.rs', 'win.rs', 'with_std.rs'])
  // A Linux target: the Windows table doesn't apply, `std` is off.
  t.assert.deepStrictEqual(filesIn(await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: LINUX }), 'vendor/dep/src'), ['lib.rs', 'nix.rs', 'no_std.rs'])
}))

test('buildRustBundle with a target leaves out the other targets\' modules and path variants', withProject({
  'Cargo.toml': app(),
  'src/lib.rs': '#[cfg_attr(unix, path = "sys/unix.rs")]\n#[cfg_attr(windows, path = "sys/windows.rs")]\nmod sys;\n#[cfg(windows)]\nmod win;\n#[cfg(not(windows))]\nmod other;\n',
  'src/sys/unix.rs': '', 'src/sys/windows.rs': '', 'src/win.rs': '', 'src/other.rs': '',
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: LINUX })
  t.assert.deepStrictEqual(filesOf(bundle), ['src/lib.rs', 'src/other.rs', 'src/sys/unix.rs'])
  t.assert.deepStrictEqual(edgesOf(bundle, 'src/lib.rs'), { 'mod sys': 'src/sys/unix.rs', 'mod other': 'src/other.rs' }) // one file: no cfg-keyed map
  t.assert.deepStrictEqual(filesOf(await buildRustBundle({ cwd: tmp, ...LIB })), ['src/lib.rs', 'src/other.rs', 'src/sys/unix.rs', 'src/sys/windows.rs', 'src/win.rs'])
}))

const withEnv = (name, value, fn) => {
  const previous = process.env[name]
  process.env[name] = value
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

test('rustcTargetCfgs runs $RUSTC when set: a target only another toolchain knows', { skip: process.platform === 'win32' ? 'POSIX shell script' : false }, withTmp((t, tmp) => {
  // Stands in for Solana's platform-tools rustc, which knows `sbf-solana-solana` where a rustup one does not.
  const RUSTC = join(tmp, 'rustc')
  writeFileSync(RUSTC, [
    '#!/bin/sh',
    `printf '%s\\n%s\\n' "$PWD" "$RUSTUP_AUTO_INSTALL" > "${tmp}/ran"`,
    'case "$*" in',
    '  "-vV") printf "rustc 1.79.0-dev\\nhost: sbf-solana-solana\\n" ;;',
    '  "--print cfg --target sbf-solana-solana") printf \'target_arch="sbf"\\ntarget_os="solana"\\ntarget_family="solana"\\ntarget_pointer_width="64"\\ntarget_endian="little"\\n\' ;;',
    '  *) echo "unknown target" >&2; exit 1 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 })
  const ran = () => readFileSync(join(tmp, 'ran'), 'utf8').trim().split('\n')
  withEnv('RUSTC', RUSTC, () => {
    const sbf = rustcTargetCfgs('sbf-solana-solana')
    t.assert.equal(sbf.triple, 'sbf-solana-solana')
    t.assert.deepStrictEqual([...sbf.cfgs], ['target_arch="sbf"', 'target_os="solana"', 'target_family="solana"', 'target_pointer_width="64"', 'target_endian="little"'])
    t.assert.equal(rustcTargetCfgs('host').triple, 'sbf-solana-solana')
    t.assert.throws(() => rustcTargetCfgs('x86_64-unknown-linux-gnu'), /rustc --print cfg --target x86_64-unknown-linux-gnu failed \(exit 1\):\nunknown target/u)
    // `#[cfg(not(target_os = "solana"))]` is dead under it.
    t.assert.equal(evalCfg('not(target_os = "solana")', { target: sbf.cfgs }), false)
    // rustc ran from the user's home directory (never the project being bundled, whose
    // `rust-toolchain` file could name any binary, nor a world-writable temp dir), with rustup's
    // auto-install off.
    t.assert.deepStrictEqual(ran(), [homedir(), '0'])

    const [project, home, elsewhere, projectLink, homeLink] = ['project', 'project/home', 'elsewhere', 'project-link', 'home-link'].map((name) => join(tmp, name))
    mkdirSync(home, { recursive: true })
    mkdirSync(elsewhere)
    symlinkSync(project, projectLink)
    symlinkSync(home, homeLink)
    const { root } = parse(process.cwd())
    // A home directory that is the bundle root, or inside it, would let the project's toolchain file choose: the
    // filesystem root then. Real paths decide, through a link either way round.
    for (const [HOME, bundled, cwd] of [
      [homedir(), project, homedir()],
      [home, project, root],
      [home, home, root],
      [home, elsewhere, home],
      [homeLink, project, root],
      [home, projectLink, root],
    ]) {
      withEnv('HOME', HOME, () => rustcTargetCfgs('sbf-solana-solana', bundled))
      t.assert.equal(ran()[0], cwd, `HOME=${HOME}, bundling ${bundled}`)
    }
  })
}))

test('rustcTargetCfgs asks rustc for a target\'s cfg set, and for the host triple', { skip: hasTool('rustc') ? false : 'rustc not on PATH' }, (t) => {
  const host = rustcTargetCfgs('host')
  t.assert.match(host.triple, /^\w+-/u)
  t.assert.ok([...host.cfgs].some((c) => c.startsWith('target_os=')))
  t.assert.ok(host.cfgs.has('unix') || host.cfgs.has('windows'))
  // Any target rustc knows, without its standard library installed.
  const wasm = rustcTargetCfgs('wasm32-unknown-unknown')
  t.assert.equal(wasm.triple, 'wasm32-unknown-unknown')
  t.assert.ok(wasm.cfgs.has('target_arch="wasm32"'))
  t.assert.ok(!wasm.cfgs.has('unix') && !wasm.cfgs.has('windows'))
  t.assert.deepStrictEqual(createCargoContext(featuresFixture, { ...MAIN, target: 'wasm32-unknown-unknown' }).targetCfgs, wasm.cfgs)
  t.assert.throws(() => rustcTargetCfgs('no-such-target'), /rustc --print cfg --target no-such-target failed/u)
})

// --- a custom cfg ---

// A lib that has one `F` under `cfg(fast)`, and another under `not(fast)`.
const FAST_OR_SLOW = {
  'Cargo.toml': app(),
  'src/lib.rs': 'mod fast;\nmod slow;\nmod user;\n#[cfg(fast)] pub use fast::F;\n#[cfg(not(fast))] pub use slow::F;\n',
  'src/fast.rs': 'pub struct F;\n',
  'src/slow.rs': 'pub struct F;\n',
  'src/user.rs': 'fn f() { crate::F; }\n',
}
// What is added to it for a build script, `script`, and a build-dependency whose lib is `lib`.
const withHelper = (lib, script) => ({
  'Cargo.toml': app('[build-dependencies]', 'helper = { path = "helper" }'),
  ...crate('helper', pkg('helper', '0.1.0'), lib),
  'build.rs': script,
})
const helperPrinting = (name) => withHelper(`pub fn go() { println!("cargo:rustc-cfg=${name}"); }\n`, 'fn main() { helper::go(); }\n')

for (const [what, target, cases] of [
  ['presumes a custom cfg off', 'src/slow.rs', {
    'nothing sets it': {},
    'the build script only declares it': { 'build.rs': 'fn main() { println!("cargo:rustc-check-cfg=cfg(fast)"); }\n' },
    'a build-dependency prints nothing': withHelper('/// Does nothing: no `cargo:rustc-cfg=` here, but in this comment.\npub fn noop() {}\n', 'fn main() { helper::noop(); }\n'),
    'a build-dependency prints only another': helperPrinting('other'),
  }],
  ['does not presume a custom cfg off', new Map([['fast', 'src/fast.rs'], ['not(fast)', 'src/slow.rs']]), {
    'the build script sets it': { 'build.rs': 'fn main() { println!("cargo:rustc-cfg=fast"); }\n' },
    'a module of the build script sets it': { 'build.rs': 'mod probe;\nfn main() { probe::run() }\n', 'probe.rs': 'pub fn run() { println!("cargo::rustc-cfg=fast"); }\n' },
    'the build script formats a name': { 'build.rs': 'fn main() { let n = "fast"; println!("cargo:rustc-cfg={n}"); }\n' },
    // `os_{}` may be `os_linux`, and so may `fast` be anything
    'the build script formats part of a name': { 'build.rs': 'fn main() { let os = "linux"; println!("cargo::rustc-cfg=os_{}", os); }\n' },
    'the rustflags set it': { '.cargo/config.toml': '[build]\nrustflags = ["--cfg", "fast"]\n' },
    "a target's rustflags set it": { '.cargo/config.toml': "[target.'cfg(unix)']\nrustflags = \"--cfg=fast\"\n" },
    'a build-dependency prints it': helperPrinting('fast'),
    // cfg_aliases' way (`cfg_aliases! { fast: … }`)
    'a build-dependency prints the names its macro is given': withHelper(
      '#[macro_export]\nmacro_rules! alias {\n    ($name:ident) => { println!("cargo:rustc-cfg={}", stringify!($name)); };\n}\n',
      'use helper::alias;\nfn main() { alias!(fast); }\n',
    ),
    // build-rs's way
    'a build-dependency writes the directive apart from the name': withHelper(
      'pub fn rustc_cfg(key: &str) { emit("rustc-cfg", key) }\nfn emit(directive: &str, value: &str) { println!("cargo::{directive}={value}") }\n',
      'fn main() { helper::rustc_cfg("fast"); }\n',
    ),
    'the bundle lacks a build-dependency': { 'Cargo.toml': app('[build-dependencies]', 'helper = "1"'), 'build.rs': 'fn main() { helper::noop(); }\n' },
  }],
]) {
  for (const [where, files] of Object.entries(cases)) {
    test(`buildRustBundle ${what} where ${where}`, withProject({ ...FAST_OR_SLOW, ...files }, async (t, tmp) => {
      t.assert.deepStrictEqual(edgesOf(await buildRustBundle({ cwd: tmp, ...LIB }), 'src/user.rs')['crate::F'], target)
    }))
  }
}

// --- bundling ---

// `outer!()` in sub/mod.rs expands `inner!()`, whose `include_str!` rustc resolves beside the
// outermost call site -- sub/data.txt -- not beside m.rs, where `inner!` is written.
test('buildRustBundle resolves a macro\'s include against the outermost call', withProject({
  'src/lib.rs': '#[macro_use]\nmod m;\nmod sub;\n',
  'src/m.rs': 'macro_rules! outer { () => { inner!(); } }\nmacro_rules! inner { () => { const X: &str = include_str!("data.txt"); } }\n',
  'src/sub/mod.rs': 'outer!();\n',
  'src/sub/data.txt': 'right\n',
  'src/data.txt': 'wrong\n',
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB })
  t.assert.ok(bundle.sources.has('src/sub/data.txt'))
  t.assert.ok(!bundle.sources.has('src/data.txt'))
  t.assert.equal(edgesOf(bundle, 'src/sub/mod.rs')['include_str data.txt'], 'src/sub/data.txt')
}))

test('buildRustBundle keeps every same-named macro\'s assets, of any platform', withProject({
  'src/lib.rs': '#[cfg(unix)]\n#[macro_use]\nmod a;\n#[cfg(windows)]\n#[macro_use]\nmod b;\nmod user;\n',
  'src/a.rs': 'macro_rules! asset { () => { include_str!("a.txt") } }\n',
  'src/b.rs': 'macro_rules! asset { () => { include_str!("b.txt") } }\n',
  'src/user.rs': 'fn f() -> &\'static str { asset!() }\n',
  'src/a.txt': 'a\n',
  'src/b.txt': 'b\n',
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB })
  t.assert.ok(bundle.sources.has('src/a.txt') && bundle.sources.has('src/b.txt'))
}))

test('buildRustBundle refuses a Rust source or include_str! file that isn\'t UTF-8, and carries an include_bytes! one as base64', async (t) => {
  const bad = Buffer.from([0x66, 0x6e, 0x20, 0xff, 0x0a])
  await inProject({ 'src/lib.rs': 'mod m;\n', 'src/m.rs': bad }, async (tmp) => {
    await t.assert.rejects(() => buildRustBundle({ cwd: tmp, ...LIB }), { message: 'Rust source is not valid UTF-8: src/m.rs' })
  })
  await inProject({ 'src/lib.rs': 'const S: &str = include_str!("s.txt");\nconst B: &[u8] = include_bytes!("b.bin");\n', 'src/b.bin': bad, 'src/s.txt': 'ok\n' }, async (tmp) => {
    const bundle = await buildRustBundle({ cwd: tmp, ...LIB })
    t.assert.deepStrictEqual([bundle.formats.get('src/b.bin'), bundle.sources.get('src/b.bin')], ['resource:base64', bad.toString('base64')])
    writeFileSync(join(tmp, 'src/s.txt'), bad)
    await t.assert.rejects(() => buildRustBundle({ cwd: tmp, ...LIB }), { message: 'include_str! file is not valid UTF-8: src/s.txt' })
  })
})

test('buildRustBundle carries include!d source and include_str!/include_bytes! assets as resources', async (t) => {
  const bundle = await buildRustBundle({ cwd: rustFixture('includes'), ...LIB })
  const files = ['README.md', 'data/blob.bin', 'data/table.txt', 'src/gated.rs', 'src/generated/consts.rs', 'src/lib.rs', 'src/macros.rs']
  t.assert.deepStrictEqual(filesOf(bundle), files)
  t.assert.deepStrictEqual(sorted(Object.keys(bundle.modules.get('.').files)), files)
  t.assert.deepStrictEqual([bundle.formats.get('src/generated/consts.rs'), bundle.formats.get('data/table.txt'), bundle.formats.get('data/blob.bin')], ['rust', 'resource', 'resource:base64'])
  t.assert.equal(bundle.sources.get('data/blob.bin'), Buffer.from([0, 0xff, 0xfe, 1]).toString('base64'))
})

test('buildRustBundle leaves feature-gated code that is off out of the bundle, per crate and per version', async (t) => {
  const bundle = await buildRustBundle({ cwd: featuresFixture, ...MAIN })
  t.assert.deepStrictEqual(filesOf(bundle), [
    'crates/lib-a/src/extra.rs', 'crates/lib-a/src/lib.rs', 'crates/lib-a/src/std_impl.rs', 'crates/lib-a/src/with_extra.rs',
    'src/fast.rs', 'src/main.rs', 'src/util.rs',
    'vendor/extra-dep/src/lib.rs',
    'vendor/md-5/src/lib.rs',
    'vendor/winnowish-0.5.0/src/lib.rs', 'vendor/winnowish-0.5.0/src/std_impl.rs',
    'vendor/winnowish/src/lib.rs', 'vendor/winnowish/src/std_impl.rs',
  ])
  // Out: src/ser.rs and lib-a's ser.rs (with-serde off), lib-a's no_std_impl.rs (std on), both winnowish
  // _tutorial.rs/debug.rs (features off), serde (optional dep off), proptest (dev-dependency).
  t.assert.deepStrictEqual([...bundle.modules].map(([dir, m]) => [dir, m.name, m.version, m.ecosystem]).toSorted(), [
    ['.', 'app', '0.1.0', undefined],
    ['crates/lib-a', 'lib-a', '0.2.0', undefined],
    ['vendor/extra-dep', 'extra-dep', '1.0.0', 'cargo'],
    ['vendor/md-5', 'md-5', '0.10.6', 'cargo'],
    ['vendor/winnowish', 'winnowish', '0.6.1', 'cargo'],
    ['vendor/winnowish-0.5.0', 'winnowish', '0.5.0', 'cargo'],
  ])
  const main = edgesOf(bundle, 'src/main.rs')
  t.assert.equal(main['use md5'], 'vendor/md-5/src/lib.rs')
  t.assert.equal(main['use winnowish'], 'vendor/winnowish/src/lib.rs')
  t.assert.equal(main['use winnowish0_5'], 'vendor/winnowish-0.5.0/src/lib.rs')
  t.assert.equal(main['mod fast'], 'src/fast.rs')
  t.assert.ok(!Object.hasOwn(main, 'mod ser'))
  t.assert.equal(edgesOf(bundle, 'crates/lib-a/src/lib.rs')['use winnowish'], 'vendor/winnowish-0.5.0/src/lib.rs')
  t.assert.equal(edgesOf(bundle, 'crates/lib-a/src/with_extra.rs')['use extra_dep'], 'vendor/extra-dep/src/lib.rs')
})

test('buildRustBundle applies the cargo feature overrides to the entries\' packages', async (t) => {
  const withSerde = await buildRustBundle({ cwd: featuresFixture, ...MAIN, cargoFeatures: ['with-serde'] })
  for (const f of ['src/ser.rs', 'crates/lib-a/src/ser.rs', 'vendor/serde/src/lib.rs', 'vendor/serde/src/std_impl.rs']) t.assert.ok(withSerde.sources.has(f), f)
  t.assert.equal(edgesOf(withSerde, 'src/ser.rs')['use serde'], 'vendor/serde/src/lib.rs')
  t.assert.deepStrictEqual(sorted(withSerde.modules.keys()), ['.', 'crates/lib-a', 'vendor/extra-dep', 'vendor/md-5', 'vendor/serde', 'vendor/winnowish', 'vendor/winnowish-0.5.0'])

  const noDefault = await buildRustBundle({ cwd: featuresFixture, ...MAIN, cargoNoDefaultFeatures: true })
  t.assert.ok(!noDefault.sources.has('src/fast.rs')) // `fast` is only a default feature
  t.assert.ok(noDefault.sources.has('crates/lib-a/src/std_impl.rs')) // dependencies keep their own defaults

  const all = await buildRustBundle({ cwd: featuresFixture, ...MAIN, cargoAllFeatures: true })
  t.assert.ok(all.sources.has('src/fast.rs'))
  t.assert.ok(all.sources.has('src/ser.rs'))
})

test('buildRustBundle compiles a tests/ entry with cfg(test): its #[test] fns and #[cfg(test)] modules are live, dev-deps join', async (t) => {
  const bundle = await buildRustBundle({ cwd: featuresFixture, entries: ['tests/it.rs'] })
  // `use proptest::prelude::*` is live in a test target; proptest is a dev-dependency with `std` requested.
  t.assert.deepStrictEqual(filesOf(bundle), ['tests/it.rs', 'vendor/proptest/src/lib.rs', 'vendor/proptest/src/std_impl.rs'])
})

test('buildRustBundle treats a feature that is on as firm: a missing gated module is fatal', withCopy(featuresFixture, async (t, tmp) => {
  rmSync(join(tmp, 'src', 'fast.rs')) // `fast` is a default feature
  await t.assert.rejects(() => buildRustBundle({ cwd: tmp, ...MAIN }), /Unresolved module: mod fast from src\/main\.rs/u)
}))

test('buildRustBundle loads a crate root the tree pass asks for: a crate whose name the file also binds as a value', withProject({
  'Cargo.toml': app('[dependencies]', 'log = "0.4"'),
  'src/main.rs': 'mod util;\nuse crate::util::log;\nfn main() { log(); log::info!("x"); }\n',
  'src/util.rs': 'pub fn log() {}\n',
  ...crate('vendor/log', pkg('log', '0.4.0'), 'pub mod macros;\n'),
  'vendor/log/src/macros.rs': '',
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...MAIN })
  t.assert.deepStrictEqual(filesOf(bundle), ['src/main.rs', 'src/util.rs', 'vendor/log/src/lib.rs', 'vendor/log/src/macros.rs'])
  t.assert.deepStrictEqual(edgesOf(bundle, 'src/main.rs'), { 'mod util': 'src/util.rs', 'crate::util::log': 'src/util.rs', 'use log': 'vendor/log/src/lib.rs' })
}))

test('buildRustBundle reads a package-defined quote! body as macro input while walking, whichever file defines it first', withProject({
  'Cargo.toml': app(),
  'src/lib.rs': '#[macro_use]\nmod m;\nmod user;\n',
  'src/m.rs': '#[macro_use]\nmod inner;\n', // the definition is a wave deeper than user.rs: met after user.rs was scanned
  'src/m/inner.rs': 'macro_rules! quote { ($($t:tt)*) => {} }\n',
  'src/user.rs': 'quote! { mod hidden; }\n',
  'src/user/hidden.rs': 'pub fn h() {}\n',
  ...crate('vendor/other', pkg('other', '1.0.0'), 'fn g() { quote! { mod nothere; } }\n'), // another package: a template, skipped
}, async (t, tmp) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: tmp, entries: ['src/lib.rs', 'vendor/other/src/lib.rs'] }))
  t.assert.deepStrictEqual(filesOf(bundle), ['src/lib.rs', 'src/m.rs', 'src/m/inner.rs', 'src/user.rs', 'src/user/hidden.rs', 'vendor/other/src/lib.rs'])
  t.assert.deepStrictEqual(edgesOf(bundle, 'src/user.rs'), { 'mod hidden': 'src/user/hidden.rs', 'quote!': 'src/m/inner.rs' })
  t.assert.deepStrictEqual(besidesReplay(warnings), [])
}))

// `decl!` is defined in lib.rs and invoked in a.rs: its `pub mod gm1;` is a's, src/a/gm1.rs
// (src/gm1.rs, beside the definition, is no module rustc looks for), and `use a::*;` brings it
// into the root; b reaches it through the root's `extern crate self as app;`. vendor/other
// invokes a `decl!` too -- another package's, which declares nothing here. `lone!` is invoked
// only by path: its `mod solo;` is walked beside the definition.
test('buildRustBundle declares a template\'s mod in each module of its package invoking the macro: no false "crate not found"', withProject({
  'Cargo.toml': app(),
  'src/lib.rs': 'extern crate self as app;\nmacro_rules! decl { () => { pub mod gm1; } }\npub mod a;\nmod b;\nuse a::*;\nuse gm1::X;\n#[macro_export]\nmacro_rules! lone { () => { mod solo; } }\ncrate::lone!();\n',
  'src/solo.rs': 'mod deeper;\n',
  'src/solo/deeper.rs': '',
  'src/a.rs': 'decl!();\n',
  'src/a/gm1.rs': 'pub struct X;\n',
  'src/gm1.rs': 'pub struct X;\n',
  'src/b.rs': 'use app::a::gm1::X;\nfn f() { app::a::gm1::X; }\n',
  ...crate('vendor/other', pkg('other', '1.0.0'), 'decl!();\n'),
  'vendor/other/src/gm1.rs': '',
}, async (t, tmp) => {
  const entries = ['src/lib.rs', 'vendor/other/src/lib.rs']
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: tmp, entries }))
  t.assert.deepStrictEqual(filesOf(bundle), ['src/a.rs', 'src/a/gm1.rs', 'src/b.rs', 'src/lib.rs', 'src/solo.rs', 'src/solo/deeper.rs', 'vendor/other/src/lib.rs'])
  t.assert.deepStrictEqual(edgesOf(bundle, 'src/a.rs'), { 'decl!': 'src/lib.rs', 'mod gm1': 'src/a/gm1.rs' })
  t.assert.equal(edgesOf(bundle, 'src/lib.rs')['gm1::X'], 'src/a/gm1.rs')
  t.assert.equal(edgesOf(bundle, 'src/lib.rs')['mod solo'], 'src/solo.rs')
  t.assert.equal(edgesOf(bundle, 'src/b.rs')['app::a::gm1::X'], 'src/a/gm1.rs')
  t.assert.deepStrictEqual(besidesReplay(warnings), [])
  const cargo = createCargoContext(tmp, { entries })
  const sources = await collectRustFilesFromDisk(tmp, entries, { cargo })
  t.assert.deepStrictEqual(sorted(buildRustTree(sources, { roots: entries, baseDir: tmp, cargo }).unresolvedCrates), [])
}))

test('buildRustTree reports a missing dependency the manifest declares, whatever a glob into a missing crate may bring in', withProject({
  'Cargo.toml': app('[dependencies]', 'serde = "1"', 'tokio = "1"'),
  'src/lib.rs': 'use serde::*;\nuse tokio::runtime;\nuse de::Error;\n',
}, async (t, tmp) => {
  const cargo = createCargoContext(tmp, LIB)
  const sources = await collectRustFilesFromDisk(tmp, LIB.entries, { cargo })
  // `tokio` is a declared dependency, so the crate (a `use` path whose lead a glob also
  // provides is ambiguous to rustc); `de` is declared nowhere: serde's glob may well bring it.
  t.assert.deepStrictEqual(sorted(buildRustTree(sources, { roots: LIB.entries, baseDir: tmp, cargo }).unresolvedCrates), ['serde', 'tokio'])
}))

test('buildRustTree with a target holds every file to the target\'s cfgs: mio\'s Waker is the linux one, not the first written', async (t) => {
  // mio's sys/unix/mod.rs declares the selector (with its own `Waker` for the poll backend)
  // before the waker module; a Linux build has the eventfd waker.
  const files = {
    'src/lib.rs': 'mod sys;\nmod waker;\n',
    'src/sys/mod.rs': '#[cfg(unix)]\ncfg_os_poll! {\n    mod unix;\n    pub use self::unix::*;\n}\n',
    'src/sys/unix/mod.rs': 'cfg_os_poll! {\n    #[cfg_attr(any(mio_unsupported_force_poll_poll, target_os = "aix", target_os = "solaris"), path = "selector/poll.rs")]\n    #[cfg_attr(all(not(mio_unsupported_force_poll_poll), any(target_os = "android", target_os = "linux")), path = "selector/epoll.rs")]\n    mod selector;\n    pub(crate) use self::selector::*;\n    #[cfg_attr(any(mio_unsupported_force_waker_pipe, target_os = "aix", target_os = "solaris"), path = "waker/pipe.rs")]\n    #[cfg_attr(all(not(mio_unsupported_force_waker_pipe), any(target_os = "android", target_os = "linux")), path = "waker/eventfd.rs")]\n    mod waker;\n    pub(crate) use self::waker::Waker;\n}\n',
    'src/sys/unix/selector/poll.rs': 'pub struct Selector;\npub struct Waker;\n',
    'src/sys/unix/selector/epoll.rs': 'pub struct Selector;\n',
    'src/sys/unix/waker/pipe.rs': 'pub struct Waker;\n',
    'src/sys/unix/waker/eventfd.rs': 'pub struct Waker;\n',
    'src/waker.rs': 'use crate::sys;\nfn f() { sys::Waker::new(); sys::Selector::new(); }\n',
  }
  await inProject({ ...files, 'Cargo.toml': app() }, (tmp) => {
    const wakerEdges = (target) => buildRustTree(new Map(Object.entries(files)), { roots: LIB.entries, baseDir: tmp, cargo: createCargoContext(tmp, { ...LIB, target }) }).resolutions.get('src/waker.rs')
    // Without a target nothing rules either waker file out (`any(mio_unsupported_force_waker_pipe,
    // aix, solaris)` may hold on aix): the edge is both, each under its cfg. With a Linux target the
    // aix and solaris alternatives are out, the custom cfg is presumably off, and the eventfd
    // branch's `any(android, linux)` holds: that one.
    t.assert.deepStrictEqual(wakerEdges().get('sys::Waker::new'), new Map([
      ['all(cfg_os_poll!, unix)', 'src/sys/unix/waker/pipe.rs'],
      ['all(any(mio_unsupported_force_poll_poll, target_os = "aix", target_os = "solaris"), cfg_os_poll!, unix)', 'src/sys/unix/selector/poll.rs'],
    ]))
    const linux = wakerEdges(LINUX)
    t.assert.equal(linux.get('sys::Waker::new'), 'src/sys/unix/waker/eventfd.rs')
    t.assert.equal(linux.get('sys::Selector::new'), 'src/sys/unix/selector/epoll.rs')
  })
})

// tokio's `cfg_has_atomic_u64! { #[path = "…native.rs"] mod imp; }` and its `cfg_not_…!` twin
const tokioImp = (between = '') => `macro_rules! cfg_has64 { ($($i:item)*) => { $( #[cfg(target_has_atomic = "64")] $i )* } }\nmacro_rules! cfg_not_has64 { ($($i:item)*) => { $( #[cfg(not(target_has_atomic = "64"))] $i )* } }\n${between}cfg_has64! { #[path = "native.rs"] mod imp; }\ncfg_not_has64! { #[path = "as_mutex.rs"] mod imp; }\n`

test('buildRustBundle keeps a module whose first variant the target rules out ahead of a glob of its name', withProject({
  'Cargo.toml': app(),
  'src/lib.rs': `${tokioImp('mod other;\nuse crate::other::*;\n')}fn f() { imp::X::real() }\n`,
  'src/other.rs': 'pub mod imp { pub struct X; }\n',
  'src/native.rs': 'pub struct X;\n',
  'src/as_mutex.rs': 'pub struct X;\n',
}, async (t, tmp) => {
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: LINUX }) // no 64-bit atomics in this cfg set
  t.assert.equal(edgesOf(bundle, 'src/lib.rs')['imp::X::real'], 'src/as_mutex.rs')
}))

// tokio's atomic_u64_as_mutex.rs and its static_*.rs under a 64-bit target: their `super` is as_mutex's module
test('buildRustBundle resolves a file the target rules out as it would where it is compiled', withProject({
  'Cargo.toml': app(),
  'src/lib.rs': tokioImp(),
  'src/native.rs': 'pub(crate) use std::sync::atomic::AtomicU64;\n',
  'src/as_mutex.rs': 'mod static_macro;\npub(crate) struct AtomicU64;\n',
  'src/as_mutex/static_macro.rs': 'use super::AtomicU64;\n',
}, async (t, tmp) => {
  const target = { ...LINUX, cfgs: new Set([...LINUX.cfgs, 'target_has_atomic="64"']) }
  const bundle = await buildRustBundle({ cwd: tmp, ...LIB, cargoTarget: target })
  t.assert.equal(edgesOf(bundle, 'src/as_mutex/static_macro.rs')['super::AtomicU64'], 'src/as_mutex.rs')
}))

// --- which copy a dependency is ---

for (const [what, directory, config] of [
  ['.cargo/config.toml names', 'third_party/crates', { '.cargo/config.toml': vendoredSources('third_party/crates') }],
  // Whatever the source is named and however the tables are spelled out.
  ['a chain of replacements ends at', 'deps', { '.cargo/config': '[source]\ncrates-io = { replace-with = "mirror" }\nmirror = { replace-with = "local" }\nlocal = { directory = "deps/" }\n' }],
]) {
  test(`createCargoContext finds vendored crates in the directory ${what}`, withProject({
    'Cargo.toml': app('[dependencies]', 'dep = "1"'),
    'src/main.rs': '',
    ...config,
    ...crate(`${directory}/dep`, pkg('dep', '1.0.0')),
    ...vendored('dep', '1.0.0'), // stale, beside the configured directory: not what cargo builds from
  }, (t, tmp) => {
    const cargo = createCargoContext(tmp, MAIN)
    t.assert.equal(cargo.vendorDir, directory)
    t.assert.equal(cargo.resolveCrate('dep', 'src/main.rs'), `${directory}/dep/src/lib.rs`)
    t.assert.deepStrictEqual(enabledOf(cargo), { '.': [], [`${directory}/dep`]: [] })
  }))
}

test('createCargoContext finds vendored crates in vendor/ where no source of the build names a directory', withProject({
  'Cargo.toml': pkg('app', '0.1.0'),
  '.cargo/config.toml': '[source.other]\ndirectory = "elsewhere"\n', // which no `replace-with` names
}, (t, tmp) => {
  t.assert.equal(createCargoContext(tmp).vendorDir, 'vendor')
  t.assert.equal(createCargoContext(featuresFixture, MAIN).vendorDir, 'vendor') // no config at all
}))

test('createCargoContext warns of a configured vendored source directory that doesn\'t exist', withProject({
  'Cargo.toml': pkg('app', '0.1.0'),
  '.cargo/config.toml': vendoredSources('gone'),
}, (t, tmp) => {
  const { result, warnings } = captureWarnings(() => createCargoContext(tmp).vendorDir)
  t.assert.equal(result, 'gone')
  t.assert.deepStrictEqual(warnings, ['[loader.cargo] .cargo/config.toml names a vendored source directory that doesn\'t exist: gone'])
}))

test('createCargoContext resolves each dependency table on its own: one version per table, the asking file\'s table', withProject({
  // `fake` is a third version: cargo refuses a package depending on one package by two names.
  'Cargo.toml': app('[dependencies]', 'rand = "0.7"', '[build-dependencies]', 'rand = "0.8"', '[dev-dependencies]', 'fake = { package = "rand", version = "0.6" }'),
  'src/main.rs': '', 'build.rs': '', 'tests/it.rs': '',
  ...vendoredVersion('rand', '0.6.5'), ...vendoredVersion('rand', '0.7.3'), ...vendoredVersion('rand', '0.8.5'),
}, (t, tmp) => {
  const cargo = createCargoContext(tmp, MAIN)
  const { result, warnings } = captureWarnings(() => [
    cargo.resolveCrate('rand', 'src/main.rs'), cargo.resolveCrate('rand', 'build.rs'), cargo.resolveCrate('rand', 'tests/it.rs'), cargo.resolveCrate('fake', 'tests/it.rs'),
  ])
  t.assert.deepStrictEqual(result, ['vendor/rand-0.7.3/src/lib.rs', 'vendor/rand-0.8.5/src/lib.rs', 'vendor/rand-0.7.3/src/lib.rs', 'vendor/rand-0.6.5/src/lib.rs'])
  t.assert.deepStrictEqual(warnings, [])
  // both are in the build: the normal one for the target, the build-dependency for the host
  t.assert.deepStrictEqual([...cargo.featureResolution('target').keys(), ...cargo.featureResolution('host').keys()].toSorted(), ['.', 'vendor/rand-0.7.3', 'vendor/rand-0.8.5'])
}))

test('createCargoContext takes a Cargo.lock pin only when the requirement allows it', withProject({
  'Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'rand = "0.8"'),
  // out of date: the manifest moved on to 0.8, the lock still says 0.7.3
  'Cargo.lock': cargoLock([lockedOwn('app', ['rand']), lockedCrate('rand', '0.7.3', sha('a'))], 3),
  'src/main.rs': '',
  ...vendoredVersion('rand', '0.7.3'), ...vendoredVersion('rand', '0.8.5'),
}, (t, tmp) => {
  const { result, warnings } = captureWarnings(() => createCargoContext(tmp, MAIN).resolveCrate('rand', 'src/main.rs'))
  t.assert.equal(result, 'vendor/rand-0.8.5/src/lib.rs')
  t.assert.deepStrictEqual(warnings, ['[loader.cargo] Cargo.lock pins app 0.1.0 to rand 0.7.3, which 0.8 doesn\'t allow: the lock is out of date'])
}))

test('createCargoContext matches versions by the semver crate\'s rules: a requirement takes no prerelease it doesn\'t name', withProject({
  'Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'foo = "1"', 'bar = "=2.0.0-rc.1"'),
  'src/main.rs': '',
  ...vendoredVersion('foo', '1.0.0'), ...vendoredVersion('foo', '1.1.0-beta.1'), ...vendoredVersion('bar', '2.0.0-rc.1'),
}, (t, tmp) => {
  const { result, warnings } = captureWarnings(() => {
    const cargo = createCargoContext(tmp, MAIN)
    return ['foo', 'bar'].map((name) => cargo.resolveCrate(name, 'src/main.rs'))
  })
  t.assert.deepStrictEqual(result, ['vendor/foo-1.0.0/src/lib.rs', 'vendor/bar-2.0.0-rc.1/src/lib.rs'])
  t.assert.deepStrictEqual(warnings, [])
}))

test('createCargoContext reads the lockfile of the entries\' workspace, below the bundle root too', withProject({
  'proj/Cargo.toml': '[workspace]\nmembers = ["app"]\n',
  'proj/app/Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'serde = "1"'),
  'proj/app/src/lib.rs': '',
  'proj/Cargo.lock': cargoLock([lockedOwn('app', ['serde']), lockedCrate('serde', '1.0.100', sha('a'))]),
  ...vendoredVersion('serde', '1.0.100'), ...vendoredVersion('serde', '1.0.200'),
}, (t, tmp) => {
  const { result, warnings } = captureWarnings(() => createCargoContext(tmp, { entries: ['proj/app/src/lib.rs'] }).resolveCrate('serde', 'proj/app/src/lib.rs'))
  t.assert.equal(result, 'vendor/serde-1.0.100/src/lib.rs')
  t.assert.deepStrictEqual(warnings, [])
}))

test('createCargoContext applies a [patch] only where it fits, from the manifest or the cargo config', withProject({
  'Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'foo = "1"', 'bar = "1"', 'baz = "1"', '[patch.crates-io]', 'foo = { path = "patches/foo" }', 'baz = { path = "../outside/baz" }'),
  '.cargo/config.toml': '[patch.crates-io]\nbar = { path = "patches/bar" }\n',
  'src/main.rs': '',
  ...crate('patches/foo', pkg('foo', '2.0.0')), // doesn't satisfy `1`
  ...crate('patches/bar', pkg('bar', '1.5.0')),
  ...vendoredVersion('foo', '1.0.0'), ...vendoredVersion('bar', '1.0.0'), ...vendoredVersion('baz', '1.0.0'),
}, (t, tmp) => {
  const cargo = createCargoContext(tmp, MAIN)
  const { result, warnings } = captureWarnings(() => ['foo', 'bar', 'baz'].map((name) => cargo.resolveCrate(name, 'src/main.rs')))
  // foo: the patch isn't used, the registry's (vendored) 1.0.0 is; bar: the config's patch; baz:
  // patched with a crate outside the bundle, which is not some vendored copy of that name
  t.assert.deepStrictEqual(result, ['vendor/foo-1.0.0/src/lib.rs', 'patches/bar/src/lib.rs', null])
  t.assert.deepStrictEqual(warnings, [
    '[loader.cargo] Cargo.toml\'s patch of foo (2.0.0) doesn\'t satisfy app 0.1.0\'s requirement 1: not used',
    '[loader.cargo] Cargo.toml patches baz with a path outside the bundle root',
  ])
}))

const gitPatch = '[patch."https://github.com/example/foo"]\nfoo = { path = "patched/foo" }\n'
for (const [what, resolved, files] of [
  ["a manifest's of a git URL not to crates.io's", 'vendor/foo-1.0.0/src/lib.rs', { 'Cargo.toml': `${app('[dependencies]', 'foo = "1"')}${gitPatch}` }],
  ["a cargo config's of a git URL not to crates.io's", 'vendor/foo-1.0.0/src/lib.rs', { 'Cargo.toml': app('[dependencies]', 'foo = "1"'), '.cargo/config.toml': gitPatch }],
  ["crates.io's to them", 'patched/foo/src/lib.rs', { 'Cargo.toml': app('[dependencies]', 'foo = "1"', '[patch.crates-io]', 'foo = { path = "patched/foo" }') }],
]) {
  test(`createCargoContext applies a [patch] to the dependencies of its source only: ${what}`, withProject({
    ...files,
    'src/lib.rs': '',
    ...vendoredVersion('foo', '1.0.0'),
    ...crate('patched/foo', pkg('foo', '1.0.0')),
  }, (t, tmp) => {
    t.assert.equal(createCargoContext(tmp, LIB).resolveCrate('foo', 'src/lib.rs'), resolved)
  }))
}

test('createCargoContext says when a path dependency lies outside the bundle root or names no package', withProject({
  'Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'far = { path = "../far" }', 'empty = { path = "crates/empty" }'),
  'src/main.rs': '', 'crates/empty/README.md': '',
  ...vendoredVersion('far', '1.0.0'),
}, (t, tmp) => {
  const cargo = createCargoContext(tmp, MAIN)
  const { result, warnings } = captureWarnings(() => ['far', 'empty'].map((name) => cargo.resolveCrate(name, 'src/main.rs')))
  t.assert.deepStrictEqual(result, [null, null])
  t.assert.deepStrictEqual(warnings, [
    '[loader.cargo] app 0.1.0\'s dependency far is a path outside the bundle root: ../far',
    '[loader.cargo] app 0.1.0\'s dependency empty names crates/empty, which holds no Cargo.toml with a [package]',
  ])
}))

for (const [given, files] of [
  ['given the lockfile', {
    'Cargo.lock': cargoLock([
      lockedOwn('app', ['itoa 1.0.0', 'itoa 1.0.18']),
      '\n[[package]]\nname = "itoa"\nversion = "1.0.0"\nsource = "git+https://github.com/dtolnay/itoa?tag=1.0.0#e6a8f6f2f193aa852a3d2d84f2721e75d4517bff"\n',
      lockedCrate('itoa', '1.0.18', sha('a')),
    ]),
  }],
  ['without a lockfile', {}],
]) {
  test(`createCargoContext takes a git dependency's copy from a git checkout, a registry one's from the registry, ${given}`, withProject({
    'Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'itoa = "1"', 'itoa-git = { package = "itoa", git = "https://github.com/dtolnay/itoa", tag = "1.0.0" }'),
    'src/main.rs': '',
    ...vendoredCopy('itoa', sha('a'), pkg('itoa', '1.0.18')),
    ...vendoredCopy('itoa-1.0.0', null, pkg('itoa', '1.0.0')),
    ...files,
  }, (t, tmp) => {
    const cargo = createCargoContext(tmp, MAIN)
    t.assert.equal(cargo.resolveCrate('itoa', 'src/main.rs'), 'vendor/itoa/src/lib.rs') // not the git 1.0.0, which "1" allows too
    t.assert.equal(cargo.resolveCrate('itoa_git', 'src/main.rs'), 'vendor/itoa-1.0.0/src/lib.rs') // no version: any, but a git one
  }))
}

test('buildRustBundle tags a vendored crate by where it was copied from: a registry\'s `cargo`, a git checkout\'s `cargo-git`, one with no .cargo-checksum.json `cargo-unknown`', withProject({
  'Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'itoa = "1"', 'private-lib = { git = "https://git.example.com/private-lib" }', 'loose = "1"'),
  'src/main.rs': 'use itoa::Buffer;\nuse private_lib::secret;\nuse loose::thing;\nfn main() {}\n',
  ...vendoredCopy('itoa', sha('a'), pkg('itoa', '1.0.18')),
  ...vendoredCopy('private-lib', null, pkg('private-lib', '0.1.0')),
  ...vendored('loose', '1.0.0'),
}, async (t, tmp) => {
  const cargo = createCargoContext(tmp, MAIN)
  t.assert.equal(cargo.vendoredFrom('vendor/itoa/src/lib.rs'), 'registry')
  t.assert.equal(cargo.vendoredFrom('vendor/private-lib/src/lib.rs'), 'git')
  t.assert.equal(cargo.vendoredFrom('vendor/loose/src/lib.rs'), null) // either could be
  t.assert.equal(cargo.vendoredFrom('src/main.rs'), null) // not vendored
  // Only the registry's copy is `cargo`, the crates.io crate `stasis audit` asks OSV about.
  const bundle = await buildRustBundle({ cwd: tmp, ...MAIN })
  t.assert.deepStrictEqual([...bundle.modules].map(([dir, m]) => [dir, m.name, m.version, m.ecosystem]).toSorted(), [
    ['.', 'app', '0.1.0', undefined],
    ['vendor/itoa', 'itoa', '1.0.18', 'cargo'],
    ['vendor/loose', 'loose', '1.0.0', 'cargo-unknown'],
    ['vendor/private-lib', 'private-lib', '0.1.0', 'cargo-git'],
  ])
}))

// --- what a vendored copy is checked against ---

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

test('buildRustBundle records a vendored crate\'s package checksum as its integrity, and refuses one that isn\'t the one Cargo.lock locks, as cargo does', async (t) => {
  const build = (locked) => inProject({
    'Cargo.toml': pkg('app', '0.1.0', '[dependencies]', 'itoa = "1"'),
    'Cargo.lock': cargoLock([lockedOwn('app', ['itoa']), lockedCrate('itoa', '1.0.18', locked)]),
    'src/main.rs': 'use itoa::Buffer;\nfn main() {}\n',
    ...vendoredCopy('itoa', sha('a'), pkg('itoa', '1.0.18')),
  }, (tmp) => buildRustBundle({ cwd: tmp, ...MAIN }))
  t.assert.equal((await build(sha('a'))).modules.get('vendor/itoa').integrity, `sha256-${Buffer.from(sha('a'), 'hex').toString('base64')}`)
  await t.assert.rejects(build(sha('b')), /vendor\/itoa\/\.cargo-checksum\.json: the package checksum of itoa 1\.0\.18, a{64}, isn't the one Cargo\.lock locks \(b{64}\): vendor it again/u)
})

test('buildRustBundle refuses a vendored file that isn\'t the one its .cargo-checksum.json lists, as cargo does', async (t) => {
  const lib = 'pub fn f() {}\n'
  await inProject({
    'Cargo.toml': app('[dependencies]', 'foo = "1"'),
    'src/main.rs': 'fn main() { foo::f() }\n',
    ...crate('vendor/foo', pkg('foo', '1.0.0'), lib),
    'vendor/foo/.cargo-checksum.json': { files: { 'src/lib.rs': sha256(lib) }, package: sha('a') },
  }, async (tmp) => {
    t.assert.ok((await buildRustBundle({ cwd: tmp, ...MAIN })).sources.has('vendor/foo/src/lib.rs'))
    writeFileSync(join(tmp, 'vendor/foo/src/lib.rs'), 'mod injected;\npub fn f() {}\n')
    await t.assert.rejects(buildRustBundle({ cwd: tmp, ...MAIN }), { message: new RegExp(`^vendor/foo/src/lib\\.rs isn't the file vendor/foo/\\.cargo-checksum\\.json lists \\(sha256 [0-9a-f]{64}, listed ${sha256(lib)}\\)`, 'u') })
  })
})

test('createCargoContext stops the build where a vendored Cargo.toml it resolves with isn\'t the one .cargo-checksum.json lists', async (t) => {
  const manifest = pkg('foo', '1.0.0')
  await inProject({
    'Cargo.toml': app('[dependencies]', 'foo = "1"'),
    'src/main.rs': 'fn main() { foo::f() }\n',
    ...crate('vendor/foo', manifest, '#[cfg(feature = "x")]\nmod x;\npub fn f() {}\n'),
    'vendor/foo/.cargo-checksum.json': { files: { 'Cargo.toml': sha256(manifest) }, package: sha('a') },
    'vendor/foo/src/x.rs': '',
  }, async (tmp) => {
    t.assert.ok(!(await buildRustBundle({ cwd: tmp, ...MAIN })).sources.has('vendor/foo/src/x.rs'))
    // edited after `cargo vendor` (cargo: "the listed checksum of … Cargo.toml has changed"): what
    // it says would turn `x` on, and the bundle stops before it does -- --cargo-manifests or not
    writeFileSync(join(tmp, 'vendor/foo/Cargo.toml'), `${manifest}[features]\ndefault = ["x"]\nx = []\n`)
    await t.assert.rejects(buildRustBundle({ cwd: tmp, ...MAIN }), { message: /^vendor\/foo\/Cargo\.toml isn't the file vendor\/foo\/\.cargo-checksum\.json lists/u })
    // and so does an entry of its own: whatever reads the copy's manifest checks it first
    await t.assert.rejects(buildRustBundle({ cwd: tmp, entries: ['vendor/foo/src/lib.rs'] }), { message: /^vendor\/foo\/Cargo\.toml isn't the file/u })
  })
})

// --- cargo's own resolver, given the lockfile and the target ---

// A workspace cargo locked and vendored, and in recorded.json what cargo itself made of it: the
// features `cargo build --unit-graph` built each package with for a few command lines under
// resolver 1 and 2, null where cargo refused one, and the targets' `rustc --print cfg`. It is
// @preventive/lockfile's fixture (PreventiveMeasures/libraries#56, MIT), recorded there by
// lockfile/scripts/record-cargo.js.
const cargoRecorded = rustFixture('cargo-recorded')
const recorded = readJson(join(cargoRecorded, 'recorded.json'))
const recordedTarget = (triple) => ({ triple, cfgs: parseRustcCfg(recorded.cfg[triple].join('\n')) })
const recordedHost = recordedTarget(recorded.host)

for (const [resolver, builds] of Object.entries(recorded.features)) {
  test(`createCargoContext turns on the features cargo builds each package with, given the lockfile and the target: resolver ${resolver}`, withCopy(cargoRecorded, (t, tmp) => {
    if (resolver === '1') writeFileSync(join(tmp, 'Cargo.toml'), readFileSync(join(tmp, 'Cargo.toml'), 'utf8').replace('[workspace]\n', '[workspace]\nresolver = "1"\n'))
    const dirOf = new Map([
      ...Object.entries(recorded.manifests).map(([key, path]) => [key, dirname(path)]),
      ...Object.entries(recorded.vendored).map(([key, directory]) => [key, `vendor/${directory}`]),
    ])
    const memberDir = { app: '.', lib: 'crates/lib', macros: 'crates/macros' }
    for (const build of builds) {
      const label = JSON.stringify({ ...build, built: undefined })
      const names = build.packages === 'all' ? ['lib', 'macros', 'app'] : build.packages
      const cargo = createCargoContext(tmp, {
        entries: names.map((name) => posix.join(memberDir[name], build.dev ? 'tests/t.rs' : 'src/lib.rs')),
        features: build.features ?? [],
        noDefaultFeatures: build.noDefaultFeatures === true,
        allFeatures: build.allFeatures === true,
        target: recordedTarget(build.target ?? recorded.host),
        host: recordedHost,
      })
      if (build.built === null) {
        t.assert.throws(() => cargo.featuresFor('src/lib.rs'), { name: 'LockfileError' }, label)
        continue
      }
      for (const [unit, on] of Object.entries(build.built)) {
        const split = unit.lastIndexOf(' ')
        const context = unit.slice(split + 1) === 'normal' ? 'target' : 'host'
        t.assert.deepStrictEqual(sorted(cargo.resolvedFeatures(context).get(dirOf.get(unit.slice(0, split))) ?? []), on, `${label}: ${unit}`)
      }
      if (resolver === '1') continue // one set per package, both ways
      // Nothing else is built, but the proc-macro member for the target, which cargo's resolver
      // lists in case it has more targets than its library.
      for (const [context, kind] of [['target', 'normal'], ['host', 'host']]) {
        for (const dir of cargo.resolvedFeatures(context).keys()) {
          const [key] = [...dirOf].find(([, d]) => d === dir)
          if (!(`${key} ${kind}` in build.built)) t.assert.deepStrictEqual([key, kind], ['macros 0.1.0', 'normal'], label)
        }
      }
    }
  }))
}

test('createCargoContext resolves through cargo\'s graph: each table\'s source, the [patch], the proc-macro for the host', withCopy(cargoRecorded, (t, tmp) => {
  for (const dir of ['vendor/itoa', 'vendor/itoa-0.4.8', 'vendor/itoa-1.0.0', 'patched/cfg-if', 'crates/lib', 'crates/macros']) writeTree(tmp, { [`${dir}/src/lib.rs`]: '' })
  const cargo = createCargoContext(tmp, { ...LIB, features: ['fmt,git'], target: recordedHost })
  // `itoa = "1"` from crates.io, `itoa04 = { package = "itoa", version = "0.4" }`, `itoa-git` from
  // git at tag 1.0.0: three copies, each the one its table names
  t.assert.equal(cargo.resolveCrate('itoa', 'src/lib.rs'), 'vendor/itoa/src/lib.rs')
  t.assert.equal(cargo.resolveCrate('itoa04', 'src/lib.rs'), 'vendor/itoa-0.4.8/src/lib.rs')
  t.assert.equal(cargo.resolveCrate('itoa_git', 'src/lib.rs'), 'vendor/itoa-1.0.0/src/lib.rs')
  // `[target.'cfg(windows)'.dependencies] cfg-if`: no crate of a Linux build; a Windows one's is
  // the [patch.crates-io] path
  t.assert.equal(cargo.resolveCrate('cfg_if', 'src/lib.rs'), null)
  const windows = createCargoContext(tmp, { ...LIB, features: ['fmt,git'], target: recordedTarget('x86_64-pc-windows-msvc') })
  t.assert.equal(windows.resolveCrate('cfg_if', 'src/lib.rs'), 'patched/cfg-if/src/lib.rs')
  t.assert.equal(cargo.resolveCrate('macros', 'src/lib.rs'), 'crates/macros/src/lib.rs')
  // the proc-macro and what it depends on are built for the host, with the host's features
  t.assert.deepStrictEqual(sorted(cargo.featuresFor('crates/macros/src/lib.rs', HOST_UNIT)), [])
  t.assert.deepStrictEqual(sorted(cargo.featuresFor('vendor/memchr/src/lib.rs', HOST_UNIT)), ['alloc'])
  t.assert.deepStrictEqual(sorted(cargo.featuresFor('vendor/memchr/src/lib.rs')), ['alloc', 'std'])
}))

test('createCargoContext stops the build where the lockfile and the vendored copies disagree, and replays the manifests where it lacks a package', withCopy(cargoRecorded, (t, tmp) => {
  const cargo = () => createCargoContext(tmp, { ...LIB, target: recordedHost })
  // What it refuses with `file` edited, which is then put back.
  const refusesEdited = (file, edit, message) => {
    const original = readFileSync(join(tmp, file), 'utf8')
    writeFileSync(join(tmp, file), edit(original))
    t.assert.throws(() => cargo().featuresFor('src/lib.rs'), { name: 'LockfileError', message })
    writeFileSync(join(tmp, file), original)
  }
  // a vendored copy whose checksum isn't the lockfile's: cargo refuses to build from it
  refusesEdited('vendor/paste/.cargo-checksum.json', (text) => text.replace(/"package":"[\da-f]{64}"/u, `"package":"${sha('0')}"`),
    /^Cargo\.lock: paste 1\.0\.15 .*: "paste" holds it with checksum 0{64}, where the lockfile has /)
  // a manifest the lockfile is out of date with: lib's entry in it has no cfg-if
  refusesEdited('crates/lib/Cargo.toml', (text) => text.replace('[target.', 'cfg-if = "1"\n[target.'),
    /^Cargo\.lock: lib 0\.2\.0: the lockfile resolves no "cfg-if", which the members' features turn on: is it out of date\?$/u)
  // a package the lockfile has and the vendor directory doesn't: the replay decides, as without a lockfile
  rmSync(join(tmp, 'vendor', 'paste'), { recursive: true })
  t.assert.deepStrictEqual(enabledOf(cargo())['.'], ['default', 'fast'])
}))

test('createCargoContext says why the features come from a replay, and a vendored copy the lockfile doesn\'t list needs no checksums', withProject({
  'Cargo.toml': app('[dependencies]', 'foo = "1"'),
  'Cargo.lock': cargoLock([lockedOwn('app', ['foo']), lockedCrate('foo', '1.0.0', sha('a'))]),
  'src/main.rs': '',
  ...vendoredCopy('foo', sha('a'), pkg('foo', '1.0.0')),
  ...vendoredVersion('junk', '0.1.0'), // no .cargo-checksum.json, and nothing locks it
}, (t, tmp) => {
  const resolution = (options) => createCargoContext(tmp, { ...MAIN, ...options }).resolution()
  t.assert.deepStrictEqual(resolution({ target: LINUX }), { mode: 'cargo', why: null })
  t.assert.deepStrictEqual(resolution({}), { mode: 'replay', why: 'no --cargo-target' })
  for (const [removed, why] of [
    ['vendor/foo/.cargo-checksum.json', 'the vendored copy of foo 1.0.0 has no .cargo-checksum.json'],
    ['vendor/foo', 'foo 1.0.0 is locked but not vendored'],
    ['Cargo.lock', 'no Cargo.lock'],
  ]) {
    rmSync(join(tmp, removed), { recursive: true })
    t.assert.deepStrictEqual(resolution({ target: LINUX }), { mode: 'replay', why })
  }
}))

test('createCargoContext resolves a host it doesn\'t know both ways: its target-specific tables only maybe', withProject({
  'Cargo.toml': app("[target.'cfg(unix)'.build-dependencies]", 'cc = { version = "1", features = ["parallel"] }'),
  'Cargo.lock': cargoLock([lockedOwn('app', ['cc']), lockedCrate('cc', '1.0.0', sha('c'))]),
  'src/lib.rs': '', 'build.rs': '',
  ...vendoredCopy('cc', sha('c'), pkg('cc', '1.0.0', '[features]', 'parallel = []')),
}, (t, tmp) => {
  // the target known, the host not: the build-dependency's table is about the host
  const cross = createCargoContext(tmp, { ...LIB, target: LINUX })
  t.assert.equal(cross.featuresFor('vendor/cc/src/lib.rs', HOST_UNIT).size, 0)
  t.assert.deepStrictEqual(sorted(cross.maybeFeaturesFor('vendor/cc/src/lib.rs', HOST_UNIT)), ['parallel'])
  // the host known: decided
  const native = createCargoContext(tmp, { ...LIB, target: LINUX, host: LINUX })
  t.assert.deepStrictEqual(sorted(native.featuresFor('vendor/cc/src/lib.rs', HOST_UNIT)), ['parallel'])
  t.assert.equal(native.maybeFeaturesFor('vendor/cc/src/lib.rs', HOST_UNIT), null)
}))

test('createCargoContext keeps a dependency table whose cfg it can\'t decide on the platform only maybe, under cargo\'s resolver too', withProject({
  'Cargo.toml': app(
    "[target.'cfg(unix)'.dependencies]", 'nix = "1"',
    "[target.'cfg(windows)'.dependencies]", 'win = "1"',
    "[target.'cfg(loom)'.dependencies]", 'loom = "1"',
  ),
  'Cargo.lock': cargoLock([lockedOwn('app', ['loom', 'nix', 'win']), lockedCrate('loom', '1.0.0', sha('a')), lockedCrate('nix', '1.0.0', sha('b')), lockedCrate('win', '1.0.0', sha('c'))]),
  'src/main.rs': '',
  ...vendoredCopy('loom', sha('a'), pkg('loom', '1.0.0')),
  ...vendoredCopy('nix', sha('b'), pkg('nix', '1.0.0')),
  ...vendoredCopy('win', sha('c'), pkg('win', '1.0.0')),
}, (t, tmp) => {
  // The platform is known, but not whether rustflags set `--cfg loom`.
  const cargo = createCargoContext(tmp, { ...MAIN, target: LINUX, host: LINUX })
  t.assert.deepStrictEqual(cargo.resolution(), { mode: 'cargo', why: null })
  t.assert.deepStrictEqual(Object.keys(enabledOf(cargo)), ['.', 'vendor/nix'])
  t.assert.deepStrictEqual(Object.keys(maybeOf(cargo)), ['vendor/loom'])
}))

test('workspace resolves the features of every member, as `cargo build --workspace` does, in the replay and from Cargo.lock', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["shared", "tool"]\nresolver = "2"\n',
  'Cargo.lock': cargoLock([lockedOwn('shared'), lockedOwn('tool', ['shared'])]),
  ...crate('shared', pkg('shared', '0.1.0', 'edition = "2021"', '[features]', 'extra = []')),
  'tool/Cargo.toml': pkg('tool', '0.1.0', 'edition = "2021"', '[dependencies]', 'shared = { path = "../shared", features = ["extra"] }'),
  'tool/src/main.rs': '',
}, (t, tmp) => {
  for (const [target, mode] of [[null, 'replay'], [LINUX, 'cargo']]) {
    for (const [workspace, features] of [[false, []], [true, ['extra']]]) {
      const cargo = createCargoContext(tmp, { entries: ['shared/src/lib.rs'], target, workspace })
      t.assert.equal(cargo.resolution().mode, mode)
      t.assert.deepStrictEqual(sorted(cargo.resolvedFeatures('target').get('shared')), features, `${mode}, workspace: ${workspace}`)
    }
  }
}))

test('members deptree refuses are replayed past, and refused where every member is a root', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["crates/**"]\nresolver = "2"\n',
  'Cargo.lock': cargoLock([lockedOwn('a')]),
  ...crate('crates/a', pkg('a', '0.1.0', 'edition = "2021"')),
}, (t, tmp) => {
  const why = 'Cargo.toml: workspace.members[0]: "crates/**" has a `**` or a `[`, which is not supported'
  const cargo = (workspace) => createCargoContext(tmp, { entries: ['crates/a/src/lib.rs'], target: LINUX, workspace })
  t.assert.deepStrictEqual(cargo(false).resolution(), { mode: 'replay', why })
  t.assert.throws(() => cargo(true).resolvedFeatures('target'), { message: why })
}))

// --- the crates a build links ---

// The crate-root edges of a bundle collected from `tmp`: file -> `use` spec -> target (a cfg-keyed
// map as [key, file] pairs), and the files carried.
const crateEdges = async (tmp, entries, opts = {}) => {
  const cargo = createCargoContext(tmp, { entries, ...opts })
  const { sources, tree } = await collectRustBundle(tmp, entries, { cargo, buildScripts: true })
  const edges = {}
  for (const [file, specs] of tree.resolutions) {
    for (const [spec, target] of specs) if (spec.startsWith('use ')) (edges[file] ??= {})[spec] = target instanceof Map ? [...target] : target
  }
  return { edges, files: sorted(sources.keys()), tree }
}

// An app that depends on foo and builds with bar, each at one version on Windows and another on unix.
const WINDOWS_FOO = ["[target.'cfg(windows)'.dependencies]", 'foo = "2"']
const UNIX_FOO = ["[target.'cfg(unix)'.dependencies]", 'foo = "1"']
const byPlatform = (...foo) => ({
  'Cargo.toml': app(...foo, "[target.'cfg(windows)'.build-dependencies]", 'bar = "2"', "[target.'cfg(unix)'.build-dependencies]", 'bar = "1"'),
  'src/main.rs': 'use foo::f;\nfn main() { f() }\n',
  'build.rs': 'use bar::b;\nfn main() { b() }\n',
  ...vendoredCopy('foo', sha('a'), pkg('foo', '1.0.0')), ...vendoredCopy('foo-2.0.0', sha('b'), pkg('foo', '2.0.0')),
  ...vendoredCopy('bar', sha('c'), pkg('bar', '1.0.0')), ...vendoredCopy('bar-2.0.0', sha('d'), pkg('bar', '2.0.0')),
})
const ON_UNIX = { 'src/main.rs': { 'use foo': 'vendor/foo/src/lib.rs' }, 'build.rs': { 'use bar': 'vendor/bar/src/lib.rs' } }
const ON_EITHER = {
  'src/main.rs': { 'use foo': [['windows', 'vendor/foo-2.0.0/src/lib.rs'], ['unix', 'vendor/foo/src/lib.rs']] },
  'build.rs': { 'use bar': [['windows', 'vendor/bar-2.0.0/src/lib.rs'], ['unix', 'vendor/bar/src/lib.rs']] },
}

for (const [first, tables] of [['the windows', [...WINDOWS_FOO, ...UNIX_FOO]], ['the unix', [...UNIX_FOO, ...WINDOWS_FOO]]]) {
  test(`createCargoContext links only the dependency tables of the platforms the code is built for, by cargo's resolver, ${first} one first`, withProject({
    ...byPlatform(...tables),
    'Cargo.lock': cargoLock([
      lockedOwn('app', ['bar 1.0.0', 'bar 2.0.0', 'foo 1.0.0', 'foo 2.0.0']),
      lockedCrate('bar', '1.0.0', sha('c')), lockedCrate('bar', '2.0.0', sha('d')), lockedCrate('foo', '1.0.0', sha('a')), lockedCrate('foo', '2.0.0', sha('b')),
    ]),
  }, async (t, tmp) => {
    const { edges, files } = await crateEdges(tmp, MAIN.entries, { target: LINUX, host: LINUX })
    t.assert.deepStrictEqual(edges, ON_UNIX)
    t.assert.deepStrictEqual(files.filter((f) => f.startsWith('vendor/')), ['vendor/bar/src/lib.rs', 'vendor/foo/src/lib.rs'])
  }))
}

test('createCargoContext links only the dependency tables of the platforms the code is built for, in a replay, and keeps each one that may be', withProject(byPlatform(...WINDOWS_FOO, ...UNIX_FOO), async (t, tmp) => {
  const edges = async (options) => (await crateEdges(tmp, MAIN.entries, options)).edges
  t.assert.deepStrictEqual(await edges({ target: LINUX, host: LINUX }), ON_UNIX)
  // no target: either table may apply, so either version is carried, keyed by its platform
  t.assert.deepStrictEqual(await edges({}), ON_EITHER)
  // the target known, the host not: the build script's tables still both maybe
  t.assert.deepStrictEqual(await edges({ target: LINUX }), { 'src/main.rs': ON_UNIX['src/main.rs'], 'build.rs': ON_EITHER['build.rs'] })
}))

test('createCargoContext resolves a build script\'s modules, and a file it shares with the lib, from the [build-dependencies]', withProject({
  'Cargo.toml': app('[dependencies]', 'foo = "1"', '[build-dependencies]', 'foo = "2"'),
  'build.rs': 'mod probe;\n#[path = "shared.rs"]\nmod shared;\nfn main() { probe::run(); }\n',
  'probe.rs': 'use foo::v2;\npub fn run() { v2() }\n',
  'shared.rs': 'use foo as f;\n',
  'src/lib.rs': '#[path = "../shared.rs"]\npub mod shared;\npub fn lib_uses() { foo::v1() }\n',
  ...vendoredVersion('foo', '1.0.0'), ...vendoredVersion('foo', '2.0.0'),
}, async (t, tmp) => {
  const { edges, files } = await crateEdges(tmp, LIB.entries, { target: LINUX, host: LINUX })
  t.assert.equal(edges['probe.rs']['use foo'], 'vendor/foo-2.0.0/src/lib.rs')
  t.assert.equal(edges['src/lib.rs']['use foo'], 'vendor/foo-1.0.0/src/lib.rs')
  // compiled into both crates: both versions, the build script's keyed as its
  t.assert.deepStrictEqual(edges['shared.rs']['use foo'], [['*', 'vendor/foo-1.0.0/src/lib.rs'], ['build-script *', 'vendor/foo-2.0.0/src/lib.rs']])
  t.assert.ok(files.includes('vendor/foo-1.0.0/src/lib.rs') && files.includes('vendor/foo-2.0.0/src/lib.rs'))
}))

test('a proc-macro entry is resolved and scanned for the host, where cargo builds it, with the features it builds it with', withProject({
  'Cargo.toml': pkg('derive', '0.1.0', 'edition = "2021"', '[lib]', 'proc-macro = true', '[features]', 'default = ["printing"]', 'printing = ["quote/std"]', 'extra = []', '[dependencies]', 'quote = { version = "1", default-features = false }'),
  'src/lib.rs': '#[cfg(feature = "printing")]\nmod printing;\n#[cfg(feature = "extra")]\nmod extra;\n',
  'src/printing.rs': '', 'src/extra.rs': '',
  ...vendored('quote', '1.0.0', '[features]', 'default = ["std"]', 'std = []'),
}, async (t, tmp) => {
  const cargo = createCargoContext(tmp, LIB)
  t.assert.deepStrictEqual(enabledOf(cargo, 'host'), { '.': ['default', 'printing'], 'vendor/quote': ['std'] })
  // cargo activates a proc-macro member it is asked to build in the target's context too
  t.assert.deepStrictEqual(enabledOf(cargo, 'target'), { '.': ['default', 'printing'], 'vendor/quote': ['std'] })
  t.assert.deepStrictEqual(sorted(cargo.featuresFor('src/lib.rs', HOST_UNIT)), ['default', 'printing'])
  t.assert.deepStrictEqual(filesOf(await buildRustBundle({ cwd: tmp, ...LIB })), ['src/lib.rs', 'src/printing.rs'])
}))

test('createCargoContext resolves a proc-macro entry beside another in both contexts, as cargo activates it', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["app", "pm", "shared"]\nresolver = "2"\n',
  ...crate('app', app('[dependencies]', 'shared = { path = "../shared" }'), 'pub use shared::f;\n'),
  ...crate('pm', pkg('pm', '0.1.0', 'edition = "2021"', '[lib]', 'proc-macro = true', '[dependencies]', 'shared = { path = "../shared", features = ["h"] }'), 'pub use shared::f;\n'),
  ...crate('shared', pkg('shared', '0.1.0', 'edition = "2021"', '[features]', 'h = []'), '#[cfg(not(feature = "h"))]\nmod noth;\npub fn f() {}\n'),
  'shared/src/noth.rs': 'compile_error!("cargo build -p app -p pm never compiles this");\n',
}, async (t, tmp) => {
  const entries = ['app/src/lib.rs', 'pm/src/lib.rs']
  t.assert.ok(!(await crateEdges(tmp, entries)).files.includes('shared/src/noth.rs'))
  const cargo = createCargoContext(tmp, { entries })
  t.assert.deepStrictEqual([sorted(cargo.featuresFor('shared/src/lib.rs')), sorted(cargo.featuresFor('shared/src/lib.rs', HOST_UNIT))], [['h'], ['h']])
}))

test('createCargoContext resolves an example with the dev-dependencies', withProject({
  'Cargo.toml': app('[dependencies]', 'dep = { path = "dep" }', '[dev-dependencies]', 'dep = { path = "dep", features = ["extra"] }'),
  'src/lib.rs': '',
  'examples/demo.rs': 'fn main() { dep::f() }\n',
  ...crate('dep', pkg('dep', '0.1.0', '[features]', 'extra = []'), '#[cfg(feature = "extra")]\nmod extra;\npub fn f() {}\n'),
  'dep/src/extra.rs': '',
}, async (t, tmp) => {
  t.assert.ok((await crateEdges(tmp, ['examples/demo.rs'])).files.includes('dep/src/extra.rs'))
}))

test('buildRustTree takes `r#false` for a custom cfg, not the literal `false`', async (t) => {
  t.assert.equal(evalCfg('r#false', {}), null)
  t.assert.equal(evalCfg('false', {}), false)
  const imp = (files) => inProject({
    'Cargo.toml': app(),
    'src/lib.rs': '#[cfg(r#false)]\nmod imp;\nmod other;\nuse crate::other::*;\npub fn f() { imp::g() }\n',
    'src/imp.rs': 'pub fn g() {}\n', 'src/other.rs': 'pub mod imp;\n', 'src/other/imp.rs': 'pub fn g() {}\n',
    ...files,
  }, async (tmp) => (await crateEdges(tmp, LIB.entries)).tree.resolutions.get('src/lib.rs').get('imp::g'))
  // presumed off, as any custom cfg: the glob's `imp`; set by the rustflags: the module
  t.assert.equal(await imp({}), 'src/other/imp.rs')
  t.assert.equal(await imp({ '.cargo/config.toml': '[build]\nrustflags = ["--cfg", "r#false"]\n' }), 'src/imp.rs')
})

// --- what the bundle lacks ---

for (const [used, main] of [
  ['a fn of it called by its path', 'fn main() { let _ = serde_json::to_string(&1); }\n'],
  ['a macro of it called by its path', 'fn main() { let _ = serde_json::json!({}); }\n'],
  ['imported', 'use serde_json::to_string;\nfn main() {}\n'],
]) {
  test(`buildRustTree reports a declared dependency that isn't in the bundle: ${used}`, withProject({
    'Cargo.toml': app('[dependencies]', 'serde_json = "1"'),
    'src/main.rs': main,
    ...vendoredVersion('other', '1.0.0'),
  }, async (t, tmp) => {
    t.assert.deepStrictEqual([...(await crateEdges(tmp, MAIN.entries)).tree.unresolvedCrates], ['serde_json'])
  }))
}

test('buildRustBundle reports every dependency the build links that the bundle lacks, whatever the code calls it', withProject({
  'Cargo.toml': app(
    '[dependencies]', 'foo = "1"', 'md-5 = "0.10"', 'unused = "1"',
    '[dev-dependencies]', 'devonly = "1"',
    '[build-dependencies]', 'cc = "1"',
    "[target.'cfg(windows)'.dependencies]", 'winonly = "1"',
  ),
  'src/lib.rs': 'pub use foo::one;\npub fn h() { let _ = md5::compute(b"x"); }\n',
  'build.rs': 'fn main() {}\n',
  ...crate('vendor/foo', pkg('foo', '1.0.0'), 'pub fn one() {}\n'),
}, async (t, tmp) => {
  // md-5's lib is md5, which no manifest in the bundle says; `unused` is linked though nothing
  // names it. The dev-dependency isn't linked into the lib, the build-dependency only into the
  // build script (bundled with --cargo-manifests), the Windows one not into a Linux build.
  const lacking = async (options) => (await captureWarningsAsync(() => buildRustBundle({ cwd: tmp, ...LIB, ...options }))).warnings.find((w) => w.includes('not in the bundle'))
  t.assert.equal(await lacking({ cargoTarget: LINUX }), '[stasis] 2 crates referenced but not in the bundle: md-5 (a dependency of app 0.1.0), unused (a dependency of app 0.1.0)')
  t.assert.equal(await lacking({ cargoTarget: LINUX, cargoManifests: true }), '[stasis] 3 crates referenced but not in the bundle: cc (a dependency of app 0.1.0), md-5 (a dependency of app 0.1.0), unused (a dependency of app 0.1.0)')
  t.assert.equal(await lacking({}), '[stasis] 3 crates referenced but not in the bundle: md-5 (a dependency of app 0.1.0), unused (a dependency of app 0.1.0), winonly (a dependency of app 0.1.0)')
}))

test('buildRustBundle ends when a crate root it wants is refused, and reports every crate it lacks, vendor dir or not', symlinks, withProject({
  'Cargo.toml': app('[dependencies]', 'linked = "1"', 'missing = "1"', 'far = { path = "../far" }'),
  'src/main.rs': 'use linked::X;\nuse missing::Y;\nuse far::Z;\nfn main() {}\n',
  'vendor/linked/Cargo.toml': pkg('linked', '1.0.0'),
  'secret.rs': 'pub struct X;\n',
}, async (t, tmp) => {
  // a vendored crate whose root is a link out of its package: the walk refuses it, the tree pass asks for it
  mkdirSync(join(tmp, 'vendor/linked/src'))
  symlinkSync('../../../secret.rs', join(tmp, 'vendor/linked/src/lib.rs'))
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: tmp, ...MAIN }))
  t.assert.deepStrictEqual(filesOf(bundle), ['src/main.rs'])
  t.assert.deepStrictEqual([...new Set(besidesReplay(warnings))], [
    '[loader.cargo] app 0.1.0\'s dependency far is a path outside the bundle root: ../far',
    '[loader.rust] Refusing file outside its package: vendor/linked/src/lib.rs (a link out of vendor/linked)',
    '[stasis] 3 crates referenced but not in the bundle: far, linked (vendor/linked/src/lib.rs), missing',
  ])
}))

test('collectRustBundle warns once of a crate root it refuses, however often the tree asks for it', symlinks, withProject({
  'Cargo.toml': app('[dependencies]', 'foo = "1"'),
  'src/lib.rs': 'pub use foo::f;\nfn g() { foo::f() }\n',
  'secret.rs': 'pub fn f() {}\n',
  'vendor/foo/Cargo.toml': pkg('foo', '1.0.0'),
}, async (t, tmp) => {
  mkdirSync(join(tmp, 'vendor/foo/src'))
  symlinkSync('../../../secret.rs', join(tmp, 'vendor/foo/src/lib.rs'))
  const { warnings } = await captureWarningsAsync(() => crateEdges(tmp, LIB.entries))
  t.assert.deepStrictEqual(warnings.filter((w) => w.includes('Refusing file outside its package')), ['[loader.rust] Refusing file outside its package: vendor/foo/src/lib.rs (a link out of vendor/foo)'])
}))

test('createCargoContext resolves no dependency for a name no crate has, and so warns of none', withProject({
  'Cargo.toml': app('[dev-dependencies]', 'bar = "3"', "[target.'cfg(windows)'.dependencies]", 'qux = "9"'),
  'src/lib.rs': 'pub fn f() -> u8 { let _ = str::from_utf8(b""); undeclared::x(); u8::MAX }\n',
  ...vendoredVersion('bar', '1.0.0'), ...vendoredVersion('qux', '1.0.0'),
}, async (t, tmp) => {
  // a dev-dependency and another platform's are no dependencies of this build; `u8::MAX`,
  // `str::from_utf8` and `undeclared::x` name no crate
  const { warnings } = await captureWarningsAsync(() => crateEdges(tmp, LIB.entries, { target: LINUX }))
  t.assert.deepStrictEqual(besidesReplay(warnings), [])
}))

// --- the workspace and the cargo configs of a package below or above the bundle root ---

test('createCargoContext takes a nested workspace\'s vendored crates from the directory its own cargo config names', withProject({
  'sub/Cargo.toml': '[workspace]\nmembers = ["app"]\n',
  ...crate('sub/app', app('[dependencies]', 'foo = "1"'), 'pub use foo::f;\n'),
  'sub/.cargo/config.toml': vendoredSources('vendor'),
  ...crate('sub/vendor/foo', pkg('foo', '1.0.1')),
  ...vendored('foo', '1.0.0'), // the outer project's
}, async (t, tmp) => {
  t.assert.deepStrictEqual((await crateEdges(tmp, ['sub/app/src/lib.rs'])).files, ['sub/app/src/lib.rs', 'sub/vendor/foo/src/lib.rs'])
}))

// A member's own config: cargo, run there, takes its [source], its [patch] and its rustflags --
// all of them, never one without the others (`cargo build` in app/ compiles fork/src/lib.rs).
test('createCargoContext reads every cargo config setting from the configs cargo reads in the entries\' package directory', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["app"]\nresolver = "2"\n',
  'app/Cargo.toml': app('[dependencies]', 'foo = "1"'),
  'app/src/lib.rs': 'pub use foo::one;\nmod fast;\nmod slow;\nmod user;\n#[cfg(fast)] pub use fast::F;\n#[cfg(not(fast))] pub use slow::F;\n',
  'app/src/fast.rs': 'pub struct F;\n', 'app/src/slow.rs': 'pub struct F;\n', 'app/src/user.rs': 'fn f() { crate::F; }\n',
  'app/.cargo/config.toml': `${vendoredSources('../third')}[patch.crates-io]\nfoo = { path = "../fork" }\n[build]\nrustflags = ["--cfg", "fast"]\n`,
  ...crate('third/foo', pkg('foo', '1.0.0'), 'pub fn one() {}\n'),
  ...crate('fork', pkg('foo', '1.0.0'), 'pub fn one() {}\n'),
}, async (t, tmp) => {
  const { edges, tree } = await crateEdges(tmp, ['app/src/lib.rs'])
  t.assert.equal(edges['app/src/lib.rs']['use foo'], 'fork/src/lib.rs')
  t.assert.deepStrictEqual([...tree.resolutions.get('app/src/user.rs').get('crate::F')], [['fast', 'app/src/fast.rs'], ['not(fast)', 'app/src/slow.rs']])
  const cargo = createCargoContext(tmp, { entries: ['app/src/lib.rs'] })
  t.assert.equal(cargo.vendorDir, 'third')
  t.assert.deepStrictEqual(cargo.buildFilesFor('app/src/lib.rs').map((f) => f.path), ['app/Cargo.toml', 'Cargo.toml', 'app/.cargo/config.toml'])
}))

// The bundle root's config replaces crates.io; the nested workspace's names the directory, its
// own: `cargo build` in ws/ compiles ws/third/foo (1.0.0), not vendor/foo (1.5.0).
test('createCargoContext merges the [source] tables of the cargo configs key by key, the nearest first, as cargo does', withProject({
  '.cargo/config.toml': vendoredSources('vendor'),
  ...vendored('foo', '1.5.0'),
  ...crate('ws', app('[dependencies]', 'foo = "1"'), 'pub use foo::one;\n'),
  'ws/.cargo/config.toml': '[source.vendored-sources]\ndirectory = "third"\n',
  ...crate('ws/third/foo', pkg('foo', '1.0.0')),
}, async (t, tmp) => {
  t.assert.equal(createCargoContext(tmp, { entries: ['ws/src/lib.rs'] }).vendorDir, 'ws/third')
  t.assert.deepStrictEqual((await crateEdges(tmp, ['ws/src/lib.rs'])).files, ['ws/src/lib.rs', 'ws/third/foo/src/lib.rs'])
}))

test('createCargoContext reads the workspace a member bundled from its own directory inherits from, above the bundle root', withProject({
  'ws/Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n[workspace.package]\nversion = "0.3.0"\nedition = "2015"\n[workspace.dependencies]\ndep = { path = "crates/app/dep" }\n',
  ...crate('ws/crates/app',
    '[package]\nname = "app"\nversion.workspace = true\nedition.workspace = true\n[features]\ndefault = ["fast"]\nfast = []\n[dependencies]\ndep = { workspace = true }\n[dev-dependencies]\ndep = { workspace = true, features = ["extra"] }\n',
    '#[cfg(feature = "fast")]\nmod fast;\npub use dep::x;\n'),
  'ws/crates/app/src/fast.rs': '',
  ...crate('ws/crates/app/dep', pkg('dep', '0.1.0', '[features]', 'extra = []'), '#[cfg(feature = "extra")]\nmod extra;\n#[cfg(not(feature = "extra"))]\nmod plain;\npub fn x() {}\n'),
  'ws/crates/app/dep/src/extra.rs': '', 'ws/crates/app/dep/src/plain.rs': '',
}, async (t, tmp) => {
  const root = join(tmp, 'ws', 'crates', 'app')
  const packageInfo = () => createCargoContext(root, LIB).packageInfo('src/lib.rs')
  // the inherited edition and the workspace's dependency read; its resolver 2 keeps the
  // dev-dependency's feature out of the build, which resolver 1 of the member's edition wouldn't
  t.assert.deepStrictEqual((await crateEdges(root, LIB.entries)).files, ['dep/src/lib.rs', 'dep/src/plain.rs', 'src/fast.rs', 'src/lib.rs'])
  t.assert.equal(packageInfo().version, '0.3.0')
  // a [workspace] above whose `members` don't list the package is still its own (cargo refuses
  // the build: "current package believes it's in a workspace when it's not"), and what the
  // package inherits but the workspace lacks stops the bundle
  writeFileSync(join(tmp, 'ws', 'Cargo.toml'), '[workspace]\nmembers = ["other"]\n[workspace.package]\nversion = "0.3.0"\nedition = "2015"\n')
  t.assert.throws(packageInfo, { name: 'LockfileError', message: /"dep" is not in \[workspace\.dependencies\]/u })
  // one that excludes it isn't: it is outside any workspace
  writeFileSync(join(tmp, 'ws', 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/app"]\n[workspace.package]\nversion = "0.3.0"\nedition = "2015"\n')
  t.assert.throws(packageInfo, { name: 'LockfileError', message: /no workspace root is given/u })
}))

// lib2 is a member as app's path dependency: `cargo build` in lib2/ takes the virtual
// workspace's resolver 1, which unifies the dev-dependency's feature (foo/src/dev.rs).
test('createCargoContext takes the workspace above the bundle root of a member only a member\'s path dependency makes', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["app"]\n',
  ...crate('app', app('[dependencies]', 'lib2 = { path = "../lib2" }')),
  ...crate('lib2', pkg('lib2', '0.1.0', 'edition = "2021"', '[dependencies]', 'foo = { path = "foo" }', '[dev-dependencies]', 'foo = { path = "foo", features = ["dev"] }'), 'pub use foo::f;\n'),
  ...crate('lib2/foo', pkg('foo', '0.1.0', 'edition = "2021"', '[features]', 'dev = []'), '#[cfg(feature = "dev")]\nmod dev;\n#[cfg(not(feature = "dev"))]\nmod nodev;\npub fn f() {}\n'),
  'lib2/foo/src/dev.rs': '', 'lib2/foo/src/nodev.rs': '',
}, async (t, tmp) => {
  t.assert.deepStrictEqual((await crateEdges(join(tmp, 'lib2'), LIB.entries)).files, ['foo/src/dev.rs', 'foo/src/lib.rs', 'src/lib.rs'])
}))

// `cargo build` in app/ compiles app/fork/src/lib.rs.
test('createCargoContext applies the [patch] of the workspace root above the bundle root, and reads its lockfile, not one beside the member', withProject({
  'Cargo.toml': '[workspace]\nmembers = ["app"]\nresolver = "2"\n[patch.crates-io]\nfoo = { path = "app/fork" }\n',
  ...crate('app', app('[dependencies]', 'foo = "1"'), 'pub use foo::one;\n'),
  'app/Cargo.lock': 'version = 4\n', // stale, from before the workspace: cargo never reads it
  'app/.cargo/config.toml': vendoredSources('vendor'),
  ...crate('app/vendor/foo', pkg('foo', '1.0.0'), 'pub fn one() {}\n'),
  ...crate('app/fork', pkg('foo', '1.0.0'), 'pub fn one() {}\n'),
}, async (t, tmp) => {
  const root = join(tmp, 'app')
  t.assert.equal((await crateEdges(root, LIB.entries)).edges['src/lib.rs']['use foo'], 'fork/src/lib.rs')
  const cargo = createCargoContext(root, { ...LIB, target: LINUX })
  t.assert.deepStrictEqual(cargo.resolution(), { mode: 'replay', why: 'the workspace root lies above the bundle root' })
  t.assert.deepStrictEqual(cargo.buildFilesFor('src/lib.rs').map((f) => f.path), ['Cargo.toml', '.cargo/config.toml'])
}))
