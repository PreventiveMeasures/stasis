import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { buildRustBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { assertGraph, bundleHere, packagesOf, pathsOf } from './bundle-cmd.helper.js'
import { fixturePath, readBundle, writeTree } from './files.helper.js'
import { rustFixture } from './rust-fixtures.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// What Rust bundles share with the other languages' is in bundle-cmd.test.js.

const rust = (project) => fixturePath('rust-bundle', project)

// What a build of a package with a Cargo.toml says, without --cargo or --cargo-target.
const REPLAYED = "[stasis] Rust features from a replay of the manifests, not cargo's resolver: no --cargo-target"
const CARGO_VENDOR = '[stasis] Registry dependencies are bundled only when vendored in-tree: run `cargo vendor` first.'

// --- Modules ---

const SYS = { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs', '*': 'src/sys.rs' }

for (const [what, project, entry, graph, warned = []] of [
  ['records mod edges and crate:: use edges', 'use-crate', 'src/main.rs', {
    'src/main.rs': { 'mod foo': 'src/foo.rs', 'mod bar': 'src/bar.rs', 'bar::run': 'src/bar.rs', 'crate::foo::Greeter': 'src/foo.rs' },
    'src/foo.rs': {},
    'src/bar.rs': { 'crate::foo::Greeter': 'src/foo.rs' },
  }],
  ['follows nested mods into stem subdirectories', 'nested', 'src/main.rs', {
    'src/main.rs': { 'mod foo': 'src/foo.rs', 'foo::bar::baz': 'src/foo/bar.rs' },
    'src/foo.rs': { 'mod bar': 'src/foo/bar.rs' },
    'src/foo/bar.rs': {},
  }],
  ['follows mod.rs-style submodules', 'mod-rs', 'src/main.rs', {
    'src/main.rs': { 'mod foo': 'src/foo/mod.rs', 'foo::bar::baz': 'src/foo/bar.rs' },
    'src/foo/mod.rs': { 'mod bar': 'src/foo/bar.rs' },
    'src/foo/bar.rs': {},
  }],
  ['bundles from a lib.rs crate root', 'lib', 'src/lib.rs', { 'src/lib.rs': { 'mod foo': 'src/foo.rs', 'mod bar': 'src/bar.rs' }, 'src/foo.rs': {}, 'src/bar.rs': {} }],
  ['does not follow inline mods', 'inline-mod', 'src/main.rs', { 'src/main.rs': { 'mod real': 'src/real.rs', 'real::y': 'src/real.rs' }, 'src/real.rs': {} }],
  ['resolves a mod declared inside inline modules under their directories', 'inline-nested', 'src/main.rs', {
    'src/main.rs': {
      'mod outer::inner': 'src/outer/inner.rs',
      'mod outer::deep::leaf': 'src/outer/deep/leaf.rs',
      'outer::inner::go': 'src/outer/inner.rs',
      'outer::deep::leaf::x': 'src/outer/deep/leaf.rs',
      'super::inner::go': 'src/outer/inner.rs',
    },
    'src/outer/inner.rs': {},
    'src/outer/deep/leaf.rs': {},
  }],
  ['does not bundle external crates that are not vendored', 'external-crate', 'src/main.rs', { 'src/main.rs': { 'mod local': 'src/local.rs', 'local::go': 'src/local.rs' }, 'src/local.rs': {} }, ['[stasis] 1 crate referenced but not in the bundle: serde', CARGO_VENDOR]],
  ['honours #[path] (crate root, non-root sibling, inside an inline module) and cfg_attr variants', 'path-attr', 'src/lib.rs', {
    'src/lib.rs': {
      'mod __private': 'src/private/mod.rs',
      'mod de': 'src/de.rs',
      'mod documented': 'src/documented.rs',
      'mod parse': 'src/parse.rs',
      'mod raw::inner': 'src/raw/mod.rs',
      'mod seed': 'src/de/seed.rs',
      'mod sys': SYS,
      inner: 'src/raw/mod.rs',
    },
    'src/de.rs': { 'crate::__private::helper': 'src/private/mod.rs', 'super::seed::Seed': 'src/de/seed.rs' },
    'src/de/seed.rs': { 'mod extra': 'src/de/extra.rs' },
    'src/de/extra.rs': {},
    'src/parse.rs': { 'mod discouraged': 'src/discouraged.rs' },
    'src/discouraged.rs': {},
    'src/documented.rs': {},
    'src/private/mod.rs': {},
    'src/raw/mod.rs': {},
    'src/sys.rs': {},
    'src/sys/unix.rs': {},
    'src/sys/windows.rs': {},
  }],
  // The .md files behind serde_with's generate_guide! are docs, not modules: not bundled, not an error.
  ['follows cfg_if!-style mods and tolerates macro-generated ones with no .rs file', 'macro-mods', 'src/main.rs', {
    'src/main.rs': {
      'mod imp_unix': 'src/imp_unix.rs',
      'mod imp_other': 'src/imp_other.rs',
      'mod real': 'src/real.rs',
      imp_unix: 'src/imp_unix.rs',
      imp_other: 'src/imp_other.rs',
      'imp::go': { unix: 'src/imp_unix.rs', 'not(unix)': 'src/imp_other.rs' },
      'real::r': 'src/real.rs',
    },
    'src/imp_unix.rs': {},
    'src/imp_other.rs': {},
    'src/real.rs': {},
  }],
  ['records edges for grouped/multi-line use trees, super::/self:: paths and one-line attributes', 'use-groups', 'src/main.rs', {
    'src/main.rs': {
      'mod macros': 'src/macros.rs', // `#[macro_use] mod macros;` on one line
      'm!': 'src/macros.rs',
      'mod after_string': 'src/after_string.rs', // after a `//` inside a string
      'mod b': 'src/b.rs', // after a nested block comment; `mod ghost`, in it, is none
      'mod a': 'src/a.rs',
      'mod config': 'src/config.rs',
      'mod errors': 'src/errors.rs',
      'mod net': 'src/net/mod.rs',
      'mod util': 'src/util.rs',
      'after_string::go': 'src/after_string.rs',
      'b::go': 'src/b.rs',
      'crate::config::Config': 'src/config.rs', // `use crate::{a::B, c::D}`
      'crate::errors::AppError': 'src/errors.rs',
      'crate::net::client::Client': 'src/net/client.rs', // multi-line group
      'crate::net::server::Server': 'src/net/server.rs',
      'crate::util::helper': 'src/util.rs', // `as` rename
      'crate::a': 'src/a.rs', // glob
    },
    'src/util.rs': { super: 'src/main.rs', 'super::config::Config': 'src/config.rs' },
    'src/net/mod.rs': { 'mod client': 'src/net/client.rs', 'mod server': 'src/net/server.rs', 'self::client::Client': 'src/net/client.rs' },
    'src/net/client.rs': { 'super::server::Server': 'src/net/server.rs' },
    'src/net/server.rs': {},
    'src/a.rs': {},
    'src/after_string.rs': {},
    'src/b.rs': {},
    'src/config.rs': {},
    'src/errors.rs': {},
    'src/macros.rs': {},
  }],
]) {
  test(`buildRustBundle ${what}`, async (t) => {
    const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: rust(project), entries: [entry] }))
    t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
    assertGraph(t, bundle, 'rust', graph)
    t.assert.deepStrictEqual(warnings, warned)
  })
}

test('bundleCommand round-trips a cfg-keyed mod target through Bundle.parse', withTmp(async (t, tmp) => {
  const output = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: rust('path-attr'), entries: ['src/lib.rs'], output })
  const sys = readBundle(output).imports.get('rust').get('src/lib.rs').get('mod sys')
  t.assert.ok(sys instanceof Map)
  t.assert.deepStrictEqual(Object.fromEntries(sys), SYS)
}))

test('buildRustBundle refuses a #[path] escaping the crate root as an unresolved module', async (t) => {
  await t.assert.rejects(() => buildRustBundle({ cwd: rust('path-attr-escape'), entries: ['src/main.rs'] }), { message: 'Rust bundle has unresolved modules:\n  Unresolved module: mod evil from src/main.rs' })
})

// --- Packages ---

test('buildRustBundle takes the workspace bucket name/version from package.json', async (t) => {
  const bundle = await buildRustBundle({ cwd: rust('with-package-json'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(packagesOf(bundle), { '.': ['rusty', '3.0.0', undefined, ['src/foo.rs', 'src/main.rs']] })
})

test('buildRustBundle collects a `cargo vendor` crate into its own bucket tagged `cargo`', async (t) => {
  // Reached by `use cool_lib::…`: its directory hyphenates the lib's snake_case name. Its Cargo.toml gives its name and version.
  const bundle = await buildRustBundle({ cwd: rust('with-vendored-crate'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(packagesOf(bundle), {
    '.': ['rust-bundle', '0.0.0', undefined, ['src/main.rs', 'src/util.rs']],
    'vendor/cool-lib': ['cool-lib', '0.4.2', 'cargo', ['src/inner.rs', 'src/lib.rs']],
  })
  t.assert.equal(bundle.imports.get('rust').get('src/main.rs').get('use cool_lib'), 'vendor/cool-lib/src/lib.rs')
})

test('buildRustBundle pulls the package\'s own lib in when a main.rs, src/bin or tests crate root uses it, bucketed by Cargo.toml', async (t) => {
  const lib = {
    'src/lib.rs': { 'mod cli': 'src/cli.rs', 'mod config': 'src/config.rs', 'cli::Args': 'src/cli.rs' },
    'src/cli.rs': { 'crate::config::Config': 'src/config.rs' },
    'src/config.rs': {},
  }
  for (const [entry, graph] of [
    ['src/main.rs', { 'src/main.rs': { 'use my_app': 'src/lib.rs' } }],
    // As crate roots, their modules are their siblings.
    ['src/bin/tool.rs', { 'src/bin/tool.rs': { 'use my_app': 'src/lib.rs', 'mod helper': 'src/bin/helper.rs', 'helper::go': 'src/bin/helper.rs' }, 'src/bin/helper.rs': {} }],
    ['tests/smoke.rs', {
      'tests/smoke.rs': { 'use my_app': 'src/lib.rs', 'mod common': 'tests/common/mod.rs', 'common::setup': 'tests/common/mod.rs', 'mod helpers': 'tests/helpers.rs' },
      'tests/common/mod.rs': {},
      'tests/helpers.rs': {},
    }],
  ]) {
    // eslint-disable-next-line no-await-in-loop -- one build per crate root
    const bundle = await buildRustBundle({ cwd: rust('lib-bin'), entries: [entry] })
    assertGraph(t, bundle, 'rust', { ...graph, ...lib })
    t.assert.deepStrictEqual(packagesOf(bundle), { '.': ['my-app', '0.1.0', undefined, pathsOf(bundle)] })
  }
})

test('buildRustBundle follows Cargo path dependencies across a workspace, one bucket per member', async (t) => {
  const bundle = await buildRustBundle({ cwd: rust('workspace'), entries: ['crates/app/src/main.rs'] })
  t.assert.deepStrictEqual(packagesOf(bundle), {
    'crates/app': ['app', '0.3.0', undefined, ['src/local.rs', 'src/main.rs']], // version.workspace = true -> [workspace.package]
    'crates/tools': ['dev-tools', '1.0.0', undefined, ['src/lib.rs']], // reached as `tools` (package = "dev-tools")
    'crates/util': ['util', '0.2.0', undefined, ['src/detail.rs', 'src/std_impl.rs', 'src/util_lib.rs']], // workspace = true dep with a [lib] path
  })
  const imports = bundle.imports.get('rust')
  t.assert.equal(imports.get('crates/app/src/main.rs').get('use util'), 'crates/util/src/util_lib.rs')
  t.assert.equal(imports.get('crates/app/src/main.rs').get('use tools'), 'crates/tools/src/lib.rs')
  t.assert.equal(imports.get('crates/util/src/util_lib.rs').get('mod detail'), 'crates/util/src/detail.rs')
})

test('buildRustBundle follows a vendored crate\'s vendored dependency and records the edge (extern crate … as)', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: rust('vendored-transitive'), entries: ['src/main.rs'] }))
  t.assert.deepStrictEqual(packagesOf(bundle), {
    '.': ['rust-bundle', '0.0.0', undefined, ['src/main.rs']],
    'vendor/alpha': ['alpha', '1.0.0', 'cargo', ['src/inner.rs', 'src/lib.rs']],
    'vendor/beta-lib': ['beta-lib', '2.0.0', 'cargo', ['src/lib.rs']],
    'vendor/delta': ['delta', '1.0.0', 'cargo', ['src/lib.rs']],
    'vendor/gamma': ['gamma', '1.0.0', 'cargo', ['src/lib.rs']],
  })
  assertGraph(t, bundle, 'rust', {
    'src/main.rs': {
      'use alpha': 'vendor/alpha/src/lib.rs',
      'use gamma': 'vendor/gamma/src/lib.rs', // `use gamma;`
      'use delta': 'vendor/delta/src/lib.rs', // `use delta::{self, D};`
    },
    'vendor/alpha/src/lib.rs': { 'use beta_lib': 'vendor/beta-lib/src/lib.rs', 'mod inner': 'vendor/alpha/src/inner.rs', 'inner::x': 'vendor/alpha/src/inner.rs', 'crate::inner::x': 'vendor/alpha/src/inner.rs' },
    'vendor/alpha/src/inner.rs': {},
    'vendor/beta-lib/src/lib.rs': {},
    'vendor/delta/src/lib.rs': {},
    'vendor/gamma/src/lib.rs': {},
  })
  // With a vendor/ there, no `cargo vendor` hint.
  t.assert.deepStrictEqual(warnings, ['[stasis] 1 crate referenced but not in the bundle: missing_crate'])
})

test('buildRustBundle leaves test/doc-only modules and the dev-deps they reach out of the bundle', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: rust('cfg-test'), entries: ['src/lib.rs'] }))
  t.assert.deepStrictEqual(warnings, [REPLAYED])
  // Not bundled: src/tests/mod.rs, src/prop/strategies.rs, src/doc_only.rs, src/sys/mock.rs, src/maybe.rs (its feature
  // is off), vendor/proptest, vendor/quickcheck, serde's test helpers.
  t.assert.deepStrictEqual(packagesOf(bundle), {
    '.': ['cfgtest', '0.1.0', undefined, ['src/backend.rs', 'src/lib.rs', 'src/real.rs', 'src/sys/unix.rs', 'src/sys/windows.rs']],
    'vendor/serde': ['serde', '1.0.0', 'cargo-unknown', ['src/lib.rs']],
  })
  const lib = bundle.imports.get('rust').get('src/lib.rs')
  t.assert.deepStrictEqual(Object.fromEntries(lib.get('mod sys')), { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs' })
  t.assert.equal(lib.get('mod backend'), 'src/backend.rs')
})

test('stasis bundle (rust) bundles what is in-tree and hints at `cargo vendor` when deps are referenced with no vendor/ dir', withTmp(async (t, tmp) => {
  const output = join(tmp, 'out.stasis.code.br')
  // Two short lines: the crates -- not std, not the local module `a` -- then the remedy (no absolute path).
  t.assert.deepStrictEqual(await bundleHere(['-o', output, 'src/main.rs'], rust('no-vendor')), [
    REPLAYED,
    '[stasis] 2 crates referenced but not in the bundle: serde, syn',
    CARGO_VENDOR,
    `[stasis] Bundled 2 files in 1 package from src to ${output}`,
  ])
  t.assert.deepStrictEqual(pathsOf(readBundle(output)), ['src/a.rs', 'src/main.rs'])
}))

// --- --cargo-* ---

test('stasis bundle --cargo-workspace takes the features of every workspace member, as `cargo build --workspace` does', withTmp(async (t, tmp) => {
  const pkg = (name, rest) => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n${rest}`
  writeTree(tmp, {
    'Cargo.toml': '[workspace]\nmembers = ["shared", "tool"]\nresolver = "2"\n',
    'shared/Cargo.toml': pkg('shared', '[features]\nextra = []\n'),
    'shared/src/lib.rs': '#[cfg(feature = "extra")]\nmod extra;\n',
    'shared/src/extra.rs': '',
    'tool/Cargo.toml': pkg('tool', '[dependencies]\nshared = { path = "../shared", features = ["extra"] }\n'),
    'tool/src/main.rs': 'fn main() {}\n',
  })
  const bundled = async (...flags) => {
    await bundleHere([...flags, '--output=out.br', 'shared/src/lib.rs'], tmp)
    return pathsOf(readBundle(join(tmp, 'out.br')))
  }
  t.assert.deepStrictEqual(await bundled(), ['shared/src/lib.rs'])
  t.assert.deepStrictEqual(await bundled('--cargo-workspace'), ['shared/src/extra.rs', 'shared/src/lib.rs'])
}))

test('stasis bundle --cargo-manifests adds the package manifest, lockfile and build script to a Rust bundle', withTmp(async (t, tmp) => {
  const output = join(tmp, 'out.stasis.code.br')
  const bundled = async (...flags) => {
    await bundleHere([...flags, '-o', output, 'src/lib.rs'], rustFixture('includes'))
    return readBundle(output)
  }
  const files = ['README.md', 'data/blob.bin', 'data/table.txt', 'src/gated.rs', 'src/generated/consts.rs', 'src/lib.rs', 'src/macros.rs']
  t.assert.deepStrictEqual(pathsOf(await bundled()), files)
  const bundle = await bundled('--cargo-manifests')
  t.assert.deepStrictEqual(pathsOf(bundle), ['Cargo.lock', 'Cargo.toml', 'build.rs', 'build/helper.rs', ...files].toSorted())
  t.assert.deepStrictEqual(Object.keys(packagesOf(bundle)), ['.'])
  t.assert.equal(bundle.formats.get('Cargo.toml'), 'resource')
  t.assert.equal(bundle.formats.get('build.rs'), 'rust')
  t.assert.equal(bundle.imports.get('rust').get('build.rs').get('mod helper'), 'build/helper.rs')
  t.assert.deepStrictEqual([...bundle.entries], ['src/lib.rs'])
}))

const hasRustc = spawnSync('rustc', ['--version'], { stdio: 'ignore' }).status === 0

test('stasis bundle --cargo-target keeps only the named target\'s #[cfg_attr(…, path)] variant', { skip: hasRustc ? false : 'rustc not on PATH' }, withTmp(async (t, tmp) => {
  const output = join(tmp, 'out.stasis.code.br')
  await bundleHere(['--cargo-target=x86_64-unknown-linux-gnu', '-o', output, 'src/lib.rs'], rust('path-attr'))
  const bundle = readBundle(output)
  // Neither the windows variant nor the default `src/sys.rs`: the unix `#[path]` applies outright.
  t.assert.deepStrictEqual(pathsOf(bundle).filter((path) => path.startsWith('src/sys')), ['src/sys/unix.rs'])
  t.assert.equal(bundle.imports.get('rust').get('src/lib.rs').get('mod sys'), 'src/sys/unix.rs')
}))

test('stasis bundle --cargo-features enables a root feature (repeatable, comma-separated)', withTmp(async (t, tmp) => {
  const output = join(tmp, 'out.stasis.code.br')
  const bundled = async (flags, counted) => {
    t.assert.deepStrictEqual(await bundleHere([...flags, '-o', output, 'src/main.rs'], rust('features')), [REPLAYED, `[stasis] Bundled ${counted} from . to ${output}`])
    return readBundle(output)
  }
  const plain = pathsOf(await bundled([], '13 files in 6 packages'))
  const withSerde = await bundled(['--cargo-features=with-serde', '--cargo-features', 'fast,'], '17 files in 7 packages')
  t.assert.deepStrictEqual(pathsOf(withSerde), [...plain, 'crates/lib-a/src/ser.rs', 'src/ser.rs', 'vendor/serde/src/lib.rs', 'vendor/serde/src/std_impl.rs'].toSorted())
  t.assert.equal(withSerde.modules.get('vendor/serde').ecosystem, 'cargo')
  t.assert.deepStrictEqual(pathsOf(await bundled(['--cargo-no-default-features'], '12 files in 6 packages')), plain.filter((path) => path !== 'src/fast.rs'))
}))

cliTest('CLI: EXODUS_STASIS_DEBUG=1 prints the resolved Rust features per package', async (t) => {
  const r = await runCli(['bundle', '-o', '/dev/null', 'src/main.rs'], { cwd: rust('features'), env: { EXODUS_STASIS_DEBUG: '1' } })
  t.assert.equal(r.status, 0, r.stderr)
  const lines = r.stderr.split('\n')
  for (const line of [
    '[stasis] Rust features (manifest replay, target), 6 packages:',
    '[stasis] Rust features (manifest replay, host), 0 packages:',
    '[stasis]   app@0.1.0 (.): default, fast',
    '[stasis]   lib-a@0.2.0 (crates/lib-a): default, extra, extra-dep, std',
    '[stasis]   extra-dep@1.0.0 (vendor/extra-dep): (none)',
    '[stasis]   winnowish@0.6.1 (vendor/winnowish): default, std',
    '[stasis]   winnowish@0.5.0 (vendor/winnowish-0.5.0): default, std',
  ]) t.assert.ok(lines.includes(line), `${line}\n${r.stderr}`)
})

runCliTests()
