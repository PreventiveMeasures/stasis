import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildBundle, buildRustBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { rustFixture } from './rust-fixtures.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'
import { fixturePath } from './files.helper.js'

const bashFixtures = fixturePath('bash-bundle')
const rustFixtures = fixturePath('rust-bundle')

// --- Rust bundles ---

test('buildRustBundle produces a Bundle with sources, formats, imports, entries', async (t) => {
  const cwd = join(rustFixtures, 'basic')
  const bundle = await buildRustBundle({ cwd, entries: ['src/main.rs'] })

  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
  t.assert.deepStrictEqual([...bundle.entries], ['src/main.rs'])

  t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'rust-bundle')
  t.assert.equal(workspace.version, '0.0.0')
  t.assert.deepStrictEqual(Object.keys(workspace.files).toSorted(), ['src/foo.rs', 'src/main.rs'])

  t.assert.equal(bundle.formats.get('src/main.rs'), 'rust')
  t.assert.equal(bundle.formats.get('src/foo.rs'), 'rust')

  t.assert.deepStrictEqual([...bundle.imports.keys()], ['rust'])
  t.assert.equal(bundle.imports.get('rust').get('src/main.rs').get('mod foo'), 'src/foo.rs')
})

test('buildRustBundle records mod edges and crate:: use edges', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'use-crate'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/bar.rs', 'src/foo.rs', 'src/main.rs'])
  const main = bundle.imports.get('rust').get('src/main.rs')
  t.assert.equal(main.get('mod foo'), 'src/foo.rs')
  t.assert.equal(main.get('mod bar'), 'src/bar.rs')
  t.assert.equal(main.get('crate::foo::Greeter'), 'src/foo.rs')
  t.assert.equal(bundle.imports.get('rust').get('src/bar.rs').get('crate::foo::Greeter'), 'src/foo.rs')
})

test('buildRustBundle follows nested mods into stem subdirectories', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'nested'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['src/foo.rs', 'src/foo/bar.rs', 'src/main.rs'],
  )
  t.assert.equal(bundle.imports.get('rust').get('src/foo.rs').get('mod bar'), 'src/foo/bar.rs')
})

test('buildRustBundle follows mod.rs-style submodules', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'mod-rs'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['src/foo/bar.rs', 'src/foo/mod.rs', 'src/main.rs'],
  )
})

test('buildRustBundle bundles from a lib.rs crate root', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'lib'), entries: ['src/lib.rs'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/bar.rs', 'src/foo.rs', 'src/lib.rs'])
  t.assert.equal(bundle.imports.get('rust').get('src/lib.rs').get('mod foo'), 'src/foo.rs')
  t.assert.equal(bundle.imports.get('rust').get('src/lib.rs').get('mod bar'), 'src/bar.rs')
})

test('buildRustBundle does not follow inline mods', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'inline-mod'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/main.rs', 'src/real.rs'])
})

test('buildRustBundle does not bundle external crates that are not vendored', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'external-crate'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/local.rs', 'src/main.rs'])
})

test('buildRustBundle collects a `cargo vendor` crate into its own bucket tagged `cargo`', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'with-vendored-crate'), entries: ['src/main.rs'] })

  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(), ['.', 'vendor/cool-lib'])

  // Workspace: the project's own code, no ecosystem.
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.ecosystem, undefined)
  t.assert.deepStrictEqual(Object.keys(workspace.files).toSorted(), ['src/main.rs', 'src/util.rs'])

  // Vendored crate: reached via `use cool_lib::…` (the on-disk package dir
  // hyphenates the crate's snake_case lib name), bucketed with name/version from
  // its Cargo.toml [package], and tagged `cargo`.
  const crate = bundle.modules.get('vendor/cool-lib')
  t.assert.equal(crate.name, 'cool-lib')
  t.assert.equal(crate.version, '0.4.2')
  t.assert.equal(crate.ecosystem, 'cargo')
  t.assert.deepStrictEqual(Object.keys(crate.files).toSorted(), ['src/inner.rs', 'src/lib.rs'])

  // The cross-crate dependency is recorded as a `use <crate>` edge to its root.
  t.assert.equal(
    bundle.imports.get('rust').get('src/main.rs').get('use cool_lib'),
    'vendor/cool-lib/src/lib.rs',
  )
})

test('buildRustBundle takes the workspace bucket name/version from package.json', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'with-package-json'), entries: ['src/main.rs'] })
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'rusty')
  t.assert.equal(workspace.version, '3.0.0')
})

test('buildRustBundle pulls the package\'s own lib in when main.rs uses it, bucketed by Cargo.toml', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'lib-bin'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/cli.rs', 'src/config.rs', 'src/lib.rs', 'src/main.rs'])
  t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'my-app')
  t.assert.equal(workspace.version, '0.1.0')
  t.assert.equal(workspace.ecosystem, undefined) // first-party: no ecosystem
  const imports = bundle.imports.get('rust')
  t.assert.equal(imports.get('src/main.rs').get('use my_app'), 'src/lib.rs')
  t.assert.equal(imports.get('src/lib.rs').get('mod cli'), 'src/cli.rs')
  t.assert.equal(imports.get('src/cli.rs').get('crate::config::Config'), 'src/config.rs')
})

test('buildRustBundle treats src/bin and tests entries as crate roots (sibling modules, own lib)', async (t) => {
  const bin = await buildRustBundle({ cwd: join(rustFixtures, 'lib-bin'), entries: ['src/bin/tool.rs'] })
  t.assert.deepStrictEqual([...bin.sources.keys()].toSorted(), ['src/bin/helper.rs', 'src/bin/tool.rs', 'src/cli.rs', 'src/config.rs', 'src/lib.rs'])
  t.assert.equal(bin.imports.get('rust').get('src/bin/tool.rs').get('mod helper'), 'src/bin/helper.rs')
  t.assert.equal(bin.imports.get('rust').get('src/bin/tool.rs').get('use my_app'), 'src/lib.rs')

  const it = await buildRustBundle({ cwd: join(rustFixtures, 'lib-bin'), entries: ['tests/smoke.rs'] })
  t.assert.deepStrictEqual([...it.sources.keys()].toSorted(), ['src/cli.rs', 'src/config.rs', 'src/lib.rs', 'tests/common/mod.rs', 'tests/helpers.rs', 'tests/smoke.rs'])
  t.assert.equal(it.imports.get('rust').get('tests/smoke.rs').get('mod common'), 'tests/common/mod.rs')
})

test('buildRustBundle follows Cargo path dependencies across a workspace, one bucket per member', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'workspace'), entries: ['crates/app/src/main.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'crates/app/src/local.rs', 'crates/app/src/main.rs', 'crates/tools/src/lib.rs', 'crates/util/src/detail.rs', 'crates/util/src/std_impl.rs', 'crates/util/src/util_lib.rs',
  ])
  const buckets = [...bundle.modules].map(([dir, m]) => [dir, m.name, m.version, m.ecosystem])
  t.assert.deepStrictEqual(buckets.toSorted(), [
    ['crates/app', 'app', '0.3.0', undefined], // version.workspace = true -> [workspace.package]
    ['crates/tools', 'dev-tools', '1.0.0', undefined], // reached as `tools` (package = "dev-tools")
    ['crates/util', 'util', '0.2.0', undefined], // workspace = true dep with a [lib] path
  ])
  const main = bundle.imports.get('rust').get('crates/app/src/main.rs')
  t.assert.equal(main.get('use util'), 'crates/util/src/util_lib.rs')
  t.assert.equal(main.get('use tools'), 'crates/tools/src/lib.rs')
  t.assert.equal(bundle.imports.get('rust').get('crates/util/src/util_lib.rs').get('mod detail'), 'crates/util/src/detail.rs')
})

test('buildRustBundle honours #[path] (crate root, non-root sibling, inside an inline module) and cfg_attr variants', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'path-attr'), entries: ['src/lib.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'src/de.rs', 'src/de/extra.rs', 'src/de/seed.rs', 'src/discouraged.rs', 'src/documented.rs', 'src/lib.rs', 'src/parse.rs', 'src/private/mod.rs',
    'src/raw/mod.rs', 'src/sys.rs', 'src/sys/unix.rs', 'src/sys/windows.rs',
  ])
  const lib = bundle.imports.get('rust').get('src/lib.rs')
  t.assert.equal(lib.get('mod __private'), 'src/private/mod.rs')
  t.assert.equal(lib.get('mod seed'), 'src/de/seed.rs')
  t.assert.equal(lib.get('mod raw::inner'), 'src/raw/mod.rs')
  t.assert.deepStrictEqual(Object.fromEntries(lib.get('mod sys')), { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs', '*': 'src/sys.rs' })
  t.assert.equal(bundle.imports.get('rust').get('src/parse.rs').get('mod discouraged'), 'src/discouraged.rs')
})

test('bundleCommand round-trips a cfg-keyed mod target through Bundle.parse', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(rustFixtures, 'path-attr'), entries: ['src/lib.rs'], output: outPath })
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const sys = parsed.imports.get('rust').get('src/lib.rs').get('mod sys')
  t.assert.ok(sys instanceof Map)
  t.assert.deepStrictEqual(Object.fromEntries(sys), { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs', '*': 'src/sys.rs' })
}))

test('buildRustBundle refuses a #[path] escaping the crate root as an unresolved module', async (t) => {
  await t.assert.rejects(
    () => buildRustBundle({ cwd: join(rustFixtures, 'path-attr-escape'), entries: ['src/main.rs'] }),
    /Rust bundle has unresolved modules[\s\S]*Unresolved module: mod evil from src\/main\.rs/u,
  )
})

test('buildRustBundle resolves a mod declared inside inline modules under their directories', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'inline-nested'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/main.rs', 'src/outer/deep/leaf.rs', 'src/outer/inner.rs'])
  const main = bundle.imports.get('rust').get('src/main.rs')
  t.assert.equal(main.get('mod outer::inner'), 'src/outer/inner.rs')
  t.assert.equal(main.get('mod outer::deep::leaf'), 'src/outer/deep/leaf.rs')
  t.assert.equal(main.get('outer::inner::go'), 'src/outer/inner.rs')
})

test('buildRustBundle leaves test/doc-only modules and the dev-deps they reach out of the bundle', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: join(rustFixtures, 'cfg-test'), entries: ['src/lib.rs'] }))
  t.assert.deepStrictEqual(warnings, ["[stasis] Rust features from a replay of the manifests, not cargo's resolver: no --cargo-target"])
  // Not bundled: src/tests/mod.rs, src/prop/strategies.rs, src/doc_only.rs, src/sys/mock.rs, src/maybe.rs (its feature
  // is off), vendor/proptest, vendor/quickcheck, serde's test helpers.
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'src/backend.rs', 'src/lib.rs', 'src/real.rs', 'src/sys/unix.rs', 'src/sys/windows.rs', 'vendor/serde/src/lib.rs',
  ])
  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(), ['.', 'vendor/serde'])
  const lib = bundle.imports.get('rust').get('src/lib.rs')
  t.assert.deepStrictEqual(Object.fromEntries(lib.get('mod sys')), { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs' })
  t.assert.equal(lib.get('mod backend'), 'src/backend.rs')
})

cliTest('CLI: bundle rejects --cargo for a non-Rust bundle', async (t) => {
  const r = await runCli(['bundle', '--cargo', 'main.sh'], { cwd: join(bashFixtures, 'basic') })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--cargo is only valid for Rust bundles/u)
})

test('buildBundle rejects --cargo for a non-Rust bundle', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'], cargo: true }),
    /--cargo is only valid for Rust bundles/u,
  )
})

cliTest('CLI: bundle rejects the --cargo-* feature flags for a non-Rust bundle, and an empty --cargo-features', async (t) => {
  const cwd = join(bashFixtures, 'basic')
  t.assert.match((await runCli(['bundle', '--cargo-features=x', 'main.sh'], { cwd })).stderr, /--cargo-features is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-no-default-features', 'main.sh'], { cwd })).stderr, /--cargo-no-default-features is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-all-features', 'main.sh'], { cwd })).stderr, /--cargo-all-features is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-target=host', 'main.sh'], { cwd })).stderr, /--cargo-target is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-manifests', 'main.sh'], { cwd })).stderr, /--cargo-manifests is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-workspace', 'main.sh'], { cwd })).stderr, /--cargo-workspace is only valid for Rust bundles/u)
  const empty = await runCli(['bundle', '--cargo-features=,', 'src/main.rs'], { cwd: join(rustFixtures, 'features') })
  t.assert.equal(empty.status, 1)
  t.assert.match(empty.stderr, /--cargo-features must list at least one feature/u)
  const target = await runCli(['bundle', '--cargo-target=x86_64 linux', 'src/main.rs'], { cwd: join(rustFixtures, 'features') })
  t.assert.equal(target.status, 1)
  t.assert.match(target.stderr, /--cargo-target must be a target triple or "host"/u)
})

cliTest('CLI: bundle --cargo-workspace takes the features of every workspace member, as `cargo build --workspace` does', withTmp(async (t, tmp) => {
  const pkg = (name, rest = '') => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`
  const files = {
    'Cargo.toml': '[workspace]\nmembers = ["shared", "tool"]\nresolver = "2"\n',
    'shared/Cargo.toml': pkg('shared', '\n[features]\nextra = []\n'),
    'shared/src/lib.rs': '#[cfg(feature = "extra")]\nmod extra;\n',
    'shared/src/extra.rs': '',
    'tool/Cargo.toml': pkg('tool', '\n[dependencies]\nshared = { path = "../shared", features = ["extra"] }\n'),
    'tool/src/main.rs': 'fn main() {}\n',
  }
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    writeFileSync(join(tmp, rel), text)
  }
  const bundled = async (...flags) => {
    const r = await runCli(['bundle', ...flags, '--output=out.br', 'shared/src/lib.rs'], { cwd: tmp })
    t.assert.equal(r.status, 0, r.stderr)
    return Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
  }
  t.assert.ok(!(await bundled()).sources.has('shared/src/extra.rs'))
  t.assert.ok((await bundled('--cargo-workspace')).sources.has('shared/src/extra.rs'))
}))

test('buildBundle rejects --cargo-target and --cargo-manifests for a non-Rust bundle', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'], cargoTarget: 'host' }),
    /--cargo-target is only valid for Rust bundles/u,
  )
  await t.assert.rejects(
    () => buildBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'], cargoManifests: true }),
    /--cargo-manifests is only valid for Rust bundles/u,
  )
})

cliTest('CLI: bundle --cargo-manifests adds the package manifest, lockfile and build script to a Rust bundle', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const cwd = rustFixture('includes')
  const plain = await runCli(['bundle', '-o', outPath, 'src/lib.rs'], { cwd })
  t.assert.equal(plain.status, 0, plain.stderr)
  t.assert.match(plain.stderr, /Bundled 7 files in 1 package/u)
  const withManifests = await runCli(['bundle', '--cargo-manifests', '-o', outPath, 'src/lib.rs'], { cwd })
  t.assert.equal(withManifests.status, 0, withManifests.stderr)
  t.assert.match(withManifests.stderr, /Bundled 11 files in 1 package/u)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), [
    'Cargo.lock', 'Cargo.toml', 'README.md', 'build.rs', 'build/helper.rs', 'data/blob.bin', 'data/table.txt',
    'src/gated.rs', 'src/generated/consts.rs', 'src/lib.rs', 'src/macros.rs',
  ])
  t.assert.equal(parsed.formats.get('Cargo.toml'), 'resource')
  t.assert.equal(parsed.formats.get('build.rs'), 'rust')
  t.assert.equal(parsed.imports.get('rust').get('build.rs').get('mod helper'), 'build/helper.rs')
  t.assert.deepStrictEqual([...parsed.entries], ['src/lib.rs'])
}))

const hasRustc = spawnSync('rustc', ['--version'], { stdio: 'ignore' }).status === 0

cliTest('CLI: bundle --cargo-target keeps only the named target\'s #[cfg_attr(…, path)] variant', { skip: hasRustc ? false : 'rustc not on PATH' }, withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '--cargo-target=x86_64-unknown-linux-gnu', '-o', outPath, 'src/lib.rs'], { cwd: join(rustFixtures, 'path-attr') })
  t.assert.equal(r.status, 0, r.stderr)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.ok(parsed.sources.has('src/sys/unix.rs'))
  // Neither the windows variant nor the default `src/sys.rs`: the unix `#[path]` applies outright.
  t.assert.ok(!parsed.sources.has('src/sys/windows.rs'))
  t.assert.ok(!parsed.sources.has('src/sys.rs'))
  t.assert.equal(parsed.imports.get('rust').get('src/lib.rs').get('mod sys'), 'src/sys/unix.rs')
}))

cliTest('CLI: EXODUS_STASIS_DEBUG=1 prints the resolved Rust features per package', async (t) => {
  const r = await runCli(['bundle', '-o', '/dev/null', 'src/main.rs'], { cwd: join(rustFixtures, 'features'), env: { EXODUS_STASIS_DEBUG: '1' } })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /^\[stasis\] Rust features \(manifest replay, target\), 6 packages:$/mu)
  t.assert.match(r.stderr, /^\[stasis\] Rust features \(manifest replay, host\), 0 packages:$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}app@0\.1\.0 \(\.\): default, fast$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}lib-a@0\.2\.0 \(crates\/lib-a\): default, extra, extra-dep, std$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}extra-dep@1\.0\.0 \(vendor\/extra-dep\): \(none\)$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}winnowish@0\.6\.1 \(vendor\/winnowish\): default, std$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}winnowish@0\.5\.0 \(vendor\/winnowish-0\.5\.0\): default, std$/mu)
  const quiet = await runCli(['bundle', '-o', '/dev/null', 'src/main.rs'], { cwd: join(rustFixtures, 'features') })
  t.assert.doesNotMatch(quiet.stderr, /Rust features \(/u)
})

cliTest('CLI: bundle --cargo-features enables a root feature (repeatable, comma-separated)', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const cwd = join(rustFixtures, 'features')
  const plain = await runCli(['bundle', '-o', outPath, 'src/main.rs'], { cwd })
  t.assert.equal(plain.status, 0, plain.stderr)
  t.assert.match(plain.stderr, /Bundled 13 files in 6 packages/u)
  const withSerde = await runCli(['bundle', '--cargo-features=with-serde', '--cargo-features', 'fast,', '-o', outPath, 'src/main.rs'], { cwd })
  t.assert.equal(withSerde.status, 0, withSerde.stderr)
  t.assert.match(withSerde.stderr, /Bundled 17 files in 7 packages/u)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.ok(parsed.sources.has('src/ser.rs'))
  t.assert.equal(parsed.modules.get('vendor/serde').ecosystem, 'cargo')
  const noDefault = await runCli(['bundle', '--cargo-no-default-features', '-o', outPath, 'src/main.rs'], { cwd })
  t.assert.equal(noDefault.status, 0, noDefault.stderr)
  t.assert.match(noDefault.stderr, /Bundled 12 files in 6 packages/u)
}))

test('buildRustBundle follows cfg_if!-style mods and tolerates macro-generated ones with no .rs file', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: join(rustFixtures, 'macro-mods'), entries: ['src/main.rs'] }))
  t.assert.deepStrictEqual(warnings, [])
  // The .md files behind serde_with's generate_guide! are docs, not modules: not bundled, not an error.
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/imp_other.rs', 'src/imp_unix.rs', 'src/main.rs', 'src/real.rs'])
  const main = bundle.imports.get('rust').get('src/main.rs')
  t.assert.equal(main.get('mod imp_unix'), 'src/imp_unix.rs')
  t.assert.equal(main.get('mod imp_other'), 'src/imp_other.rs')
})

test('buildRustBundle records edges for grouped/multi-line use trees, super::/self:: paths and one-line attributes', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'use-groups'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'src/a.rs', 'src/after_string.rs', 'src/b.rs', 'src/config.rs', 'src/errors.rs', 'src/macros.rs', 'src/main.rs',
    'src/net/client.rs', 'src/net/mod.rs', 'src/net/server.rs', 'src/util.rs',
  ])
  const imports = bundle.imports.get('rust')
  const main = imports.get('src/main.rs')
  t.assert.equal(main.get('mod macros'), 'src/macros.rs') // `#[macro_use] mod macros;` on one line
  t.assert.equal(main.get('mod after_string'), 'src/after_string.rs') // after a `//` inside a string
  t.assert.equal(main.get('mod b'), 'src/b.rs') // after a nested block comment
  t.assert.ok(!main.has('mod ghost'))
  t.assert.equal(main.get('crate::config::Config'), 'src/config.rs') // `use crate::{a::B, c::D}`
  t.assert.equal(main.get('crate::errors::AppError'), 'src/errors.rs')
  t.assert.equal(main.get('crate::net::client::Client'), 'src/net/client.rs') // multi-line group
  t.assert.equal(main.get('crate::util::helper'), 'src/util.rs') // `as` rename
  t.assert.equal(main.get('crate::a'), 'src/a.rs') // glob
  t.assert.equal(imports.get('src/util.rs').get('super::config::Config'), 'src/config.rs')
  t.assert.equal(imports.get('src/net/mod.rs').get('self::client::Client'), 'src/net/client.rs')
  t.assert.equal(imports.get('src/net/client.rs').get('super::server::Server'), 'src/net/server.rs')
})

test('buildRustBundle follows a vendored crate\'s vendored dependency and records the edge (extern crate … as)', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: join(rustFixtures, 'vendored-transitive'), entries: ['src/main.rs'] }))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'src/main.rs', 'vendor/alpha/src/inner.rs', 'vendor/alpha/src/lib.rs', 'vendor/beta-lib/src/lib.rs', 'vendor/delta/src/lib.rs', 'vendor/gamma/src/lib.rs',
  ])
  t.assert.deepStrictEqual([...bundle.modules].map(([dir, m]) => [dir, m.name, m.version, m.ecosystem]).toSorted(), [
    ['.', 'rust-bundle', '0.0.0', undefined],
    ['vendor/alpha', 'alpha', '1.0.0', 'cargo'],
    ['vendor/beta-lib', 'beta-lib', '2.0.0', 'cargo'],
    ['vendor/delta', 'delta', '1.0.0', 'cargo'],
    ['vendor/gamma', 'gamma', '1.0.0', 'cargo'],
  ])
  const imports = bundle.imports.get('rust')
  t.assert.equal(imports.get('src/main.rs').get('use alpha'), 'vendor/alpha/src/lib.rs')
  t.assert.equal(imports.get('src/main.rs').get('use gamma'), 'vendor/gamma/src/lib.rs') // `use gamma;`
  t.assert.equal(imports.get('src/main.rs').get('use delta'), 'vendor/delta/src/lib.rs') // `use delta::{self, D};`
  t.assert.equal(imports.get('vendor/alpha/src/lib.rs').get('use beta_lib'), 'vendor/beta-lib/src/lib.rs')
  t.assert.equal(imports.get('vendor/alpha/src/lib.rs').get('crate::inner::x'), 'vendor/alpha/src/inner.rs')
  // `use missing_crate::Nope` is unresolved, but with a vendor/ dir present there is no `cargo vendor` hint.
  t.assert.ok(!warnings.some((w) => w.includes('cargo vendor')), warnings.join('\n'))
})

test('buildRustBundle bundles what is in-tree and hints at `cargo vendor` when deps are referenced with no vendor/ dir', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: join(rustFixtures, 'no-vendor'), entries: ['src/main.rs'] }))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/a.rs', 'src/main.rs'])
  // Two short lines: the crates, then the remedy (no absolute path).
  const listed = warnings.find((w) => w.includes('referenced but not in the bundle'))
  t.assert.equal(listed, '[stasis] 2 crates referenced but not in the bundle: serde, syn') // not std, not the local module `a`
  const hint = warnings.find((w) => w.includes('cargo vendor'))
  t.assert.equal(hint, '[stasis] Registry dependencies are bundled only when vendored in-tree: run `cargo vendor` first.')
})

cliTest('CLI: bundle (rust) prints the `cargo vendor` hint to stderr and still exits 0', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/main.rs'], { cwd: join(rustFixtures, 'no-vendor') })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /^\[stasis\] 2 crates referenced but not in the bundle: serde, syn$/mu)
  t.assert.match(r.stderr, /^\[stasis\] Registry dependencies are bundled only when vendored in-tree: run `cargo vendor` first\.$/mu)
  t.assert.match(r.stderr, /Bundled 2 files in 1 package/u)
}))

test('buildRustBundle rejects an empty entry list', async (t) => {
  await t.assert.rejects(() => buildRustBundle({ cwd: join(rustFixtures, 'basic'), entries: [] }), /at least one entry/)
})

test('buildRustBundle rejects non-.rs entries', async (t) => {
  await t.assert.rejects(
    () => buildRustBundle({ cwd: join(rustFixtures, 'basic'), entries: ['src/main.js'] }),
    /not a \.rs file/,
  )
})

test('buildRustBundle throws when an entry is missing on disk', async (t) => {
  await t.assert.rejects(
    () => buildRustBundle({ cwd: join(rustFixtures, 'basic'), entries: ['src/nope.rs'] }),
    /Rust bundle has unresolved modules[\s\S]*nope\.rs/u,
  )
})

test('buildRustBundle throws on an unresolvable mod declaration', async (t) => {
  await t.assert.rejects(
    () => buildRustBundle({ cwd: join(rustFixtures, 'missing-mod'), entries: ['src/main.rs'] }),
    /Rust bundle has unresolved modules[\s\S]*Unresolved module: mod gone from src\/main\.rs/u,
  )
})

cliTest('CLI: bundle (rust) exits non-zero and writes no output on an unresolvable mod', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/main.rs'], { cwd: join(rustFixtures, 'missing-mod') })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Rust bundle has unresolved modules/)
  t.assert.match(r.stderr, /mod gone/)
  t.assert.ok(!existsSync(outPath), 'output must not be written when bundling fails')
}))

test('bundleCommand writes a rust Bundle that round-trips through Bundle.parse', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(rustFixtures, 'use-crate'), entries: ['src/main.rs'], output: outPath })
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/main.rs'])
  t.assert.deepStrictEqual(Object.keys(parsed.modules.get('.').files).toSorted(), ['src/bar.rs', 'src/foo.rs', 'src/main.rs'])
  t.assert.equal(parsed.formats.get('src/main.rs'), 'rust')
  t.assert.equal(parsed.imports.get('rust').get('src/main.rs').get('mod foo'), 'src/foo.rs')
}))

cliTest('CLI: bundle writes a brotli-compressed Bundle for a .rs entry', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/main.rs'], { cwd: join(rustFixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const buf = readFileSync(outPath)
  t.assert.notEqual(buf[0], 0x7b)
  const parsed = Bundle.parse(brotliDecompressSync(buf).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/main.rs'])
  t.assert.equal(parsed.imports.get('rust').get('src/main.rs').get('mod foo'), 'src/foo.rs')
}))

cliTest('CLI: bundle rejects mixing .rs and .php entries', async (t) => {
  const r = await runCli(['bundle', 'a.rs', 'b.php'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /bundle entries must all be \.sol/)
})

test('buildRustBundle refuses a symlink whose target escapes the crate root', withTmp(async (t, tmp) => {
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'secret.rs'), 'pub fn s() {}\n')
    mkdirSync(join(tmp, 'src'))
    writeFileSync(join(tmp, 'src', 'main.rs'), 'mod foo;\n')
    symlinkSync(join(outside, 'secret.rs'), join(tmp, 'src', 'foo.rs'))
    await t.assert.rejects(
      () => buildRustBundle({ cwd: tmp, entries: ['src/main.rs'] }),
      /symlink escaping bundle root/,
    )
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

runCliTests()
