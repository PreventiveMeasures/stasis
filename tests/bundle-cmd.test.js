import { test } from 'node:test'
import { cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, posix } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildBashBundle, buildBundle, buildPhpBundle, buildRustBundle, buildSolidityBundle, bundleCommand, outermostDir } from '../stasis/src/cmd/bundle.js'
import { bundleHere, importTarget, jsProject, pathsOf, planOf } from './bundle-cmd.helper.js'
import { fixturePath, readBundle, readBundleJson, readJson, readLockfile, repoPath, writeBundleJson, writeJson, writeTree } from './files.helper.js'
import { cleanEnv, cliTest, runCli, runCliTests, spawnNode } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

const solidity = (project) => fixturePath('solidity-bundle', project)
const conditionsFixture = fixturePath('bundle-conditions')

test('outermostDir returns the longest common parent directory, relative to cwd', (t) => {
  for (const [paths, cwd, expected] of [
    [['src/A.sol', 'src/B.sol'], '/cwd', 'src'],
    [['src/a/A.sol', 'src/a/b/B.sol'], '/cwd', 'src/a'],
    [['src/A.sol', 'lib/B.sol'], '/cwd', '.'],
    [['A.sol', 'B.sol'], '/cwd', '.'],
    [['src/A.sol'], '/cwd', 'src'],
    [[], '/cwd', '.'],
    // Out of cwd, as a remapping with a ../ leads.
    [['src/A.sol', '../deps/B.sol'], '/cwd', '..'],
    [['../../A.sol', '../../B.sol'], '/cwd/sub', '../..'],
    [['../deps/B.sol'], '/cwd', '../deps'],
  ]) t.assert.equal(outermostDir(paths, cwd), expected, JSON.stringify(paths))
})

test('buildBundle refuses a package.json it can\'t read on the walk up to a bucket\'s name, as it refuses a malformed one', withTmp(async (t, tmp) => {
  // pkg/sub/package.json marks a type only: the bucket's name is pkg/package.json's.
  writeTree(tmp, { '.git/HEAD': '', 'package.json': '{"name":"proj","version":"1.0.0"}', 'index.cjs': "require('./pkg/sub/a.js')\n", 'pkg/sub/package.json': '{"type":"commonjs"}', 'pkg/sub/a.js': '' })
  const build = () => buildBundle({ cwd: tmp, entries: ['index.cjs'] })
  writeFileSync(join(tmp, 'pkg/package.json'), '{ bad')
  await t.assert.rejects(build, { code: 'ERR_INVALID_PACKAGE_CONFIG' })
  rmSync(join(tmp, 'pkg/package.json'))
  symlinkSync('package.json', join(tmp, 'pkg/package.json'))
  await t.assert.rejects(build, { code: 'ERR_INVALID_PACKAGE_CONFIG' })
}))

test('buildBundle --mainFields refuses a root package.json that does not parse rather than recording workspace@0.0.0', withTmp(async (t, tmp) => {
  // Read nowhere else: a pnpm workspace's root (no tsconfig lookup reads it), an .mjs entry (no type lookup).
  writeTree(tmp, { 'pnpm-workspace.yaml': 'packages: []\n', 'package.json': '{"name":"root",}', 'index.mjs': 'export {}\n' })
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.mjs'], mainFields: ['main'] }), /^Error: package\.json is not valid JSON/u)
}))

test('buildBashBundle and buildRustBundle walk past a malformed package.json, as they always have', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'run.sh': '#!/bin/sh\n. ./sub/lib.sh\n',
    'sub/lib.sh': 'echo hi\n',
    'sub/package.json': '{ "name": "sub",\n}\n',
    'src/main.rs': 'mod a;\nfn main() {}\n',
    'src/a.rs': '',
    'src/package.json': '{ bad',
  })
  t.assert.deepStrictEqual(pathsOf(await buildBashBundle({ cwd: tmp, entries: ['run.sh'] })), ['run.sh', 'sub/lib.sh'])
  t.assert.deepStrictEqual(pathsOf(await buildRustBundle({ cwd: tmp, entries: ['src/main.rs'] })), ['src/a.rs', 'src/main.rs'])
}))

// --- What every language but JS shares ---

// Of tests/fixtures/<fixtures>/basic: `entry`, the one file it imports, as its bundle records the edge(s), and the format
// of both.
const LANGUAGES = {
  Solidity: { build: buildSolidityBundle, fixtures: 'solidity-bundle', format: 'solidity', entry: 'src/A.sol', edges: { './B.sol': 'src/B.sol' } },
  Php: { build: buildPhpBundle, fixtures: 'php-bundle', format: 'php', entry: 'src/A.php', edges: { './B.php': 'src/B.php' } },
  Bash: { build: buildBashBundle, fixtures: 'bash-bundle', format: 'shell', entry: 'main.sh', edges: { './lib.sh': 'lib.sh' } },
  Rust: { build: buildRustBundle, fixtures: 'rust-bundle', format: 'rust', entry: 'src/main.rs', edges: { 'mod foo': 'src/foo.rs', 'foo::hello': 'src/foo.rs' } },
}

for (const [language, { build, fixtures, format, entry, edges }] of Object.entries(LANGUAGES)) {
  const cwd = fixturePath(fixtures, 'basic')
  const files = [entry, Object.values(edges)[0]].toSorted()
  const perFile = (valueOf) => Object.fromEntries(files.map((file) => [file, valueOf(file)]))
  const expected = {
    version: Bundle.VERSION,
    config: { scope: 'full' },
    entries: [entry],
    formats: perFile(() => format),
    imports: { [format]: perFile((file) => (file === entry ? edges : {})) },
    reason: { bundle: files },
    // No manifest names the project: the fallback bucket.
    sources: { '.': { name: fixtures, version: '0.0.0', files: perFile((file) => readFileSync(join(cwd, file), 'utf8')) } },
    modules: {},
  }

  test(`build${language}Bundle, and buildBundle by the entry's extension, give a Bundle of an entry and what it imports`, async (t) => {
    for (const bundle of [await build({ cwd, entries: [`./${entry}`] }), await buildBundle({ cwd, entries: [entry] })]) {
      t.assert.ok(bundle instanceof Bundle)
      t.assert.deepStrictEqual(JSON.parse(bundle.serialize()), expected)
    }
  })

  cliTest(`CLI: bundle -o writes a brotli-compressed Bundle of ${entry}, in directories made for it, and a summary line`, withTmp(async (t, tmp) => {
    const outPath = join(tmp, 'nested', 'deeper', 'out.stasis.code.br')
    const r = await runCli(['bundle', '-o', outPath, entry], { cwd })
    t.assert.equal(r.status, 0, r.stderr)
    t.assert.equal(r.stderr, `[stasis] Bundled 2 files in 1 package from ${posix.dirname(entry)} to ${outPath}\n`)
    // bundleCommand alone names the checkout it bundled from.
    const { repo: _repo, ...written } = readBundleJson(outPath)
    t.assert.deepStrictEqual(written, expected)
  }))
}

// bundle-solidity.test.js has Solidity's. `entries`: those refused in basic/ -- none, one of another extension, one that
// escapes baseDir and one missing on disk. `missing`: a project whose entry imports what isn't there.
for (const [language, { entries, missing, unresolved, notUtf8 }] of Object.entries({
  Php: {
    entries: [
      [[], 'buildPhpBundle: at least one entry .php file is required'],
      [['src/A.txt'], 'buildPhpBundle: not a .php file: src/A.txt'],
      [['../missing/src/A.php'], 'Entry escapes baseDir: ../missing/src/A.php'],
      [['src/DoesNotExist.php'], 'PHP bundle has unresolved imports:\n  Missing entry: src/DoesNotExist.php'],
    ],
    missing: 'missing',
    unresolved: 'PHP bundle has unresolved imports:\n  Unresolved import: ./Nope.php from src/A.php',
    notUtf8: 'PHP source is not valid UTF-8: src/B.php',
  },
  Bash: {
    entries: [
      [[], 'buildBashBundle: at least one entry .sh/.bash file is required'],
      [['main.js'], 'buildBashBundle: not a .sh/.bash file: main.js'],
      [['../nested/main.sh'], 'Entry escapes baseDir: ../nested/main.sh'],
      [['nope.sh'], 'Bash bundle has unresolved scripts:\n  Missing entry: nope.sh'],
    ],
    missing: 'missing-dep',
    unresolved: 'Bash bundle has unresolved scripts:\n  Unresolved script: ./gone.sh from main.sh',
    notUtf8: 'Shell script is not valid UTF-8: lib.sh',
  },
  Rust: {
    entries: [
      [[], 'buildRustBundle: at least one entry .rs file is required'],
      [['src/main.js'], 'buildRustBundle: not a .rs file: src/main.js'],
      [['../nested/src/main.rs'], 'Entry escapes baseDir: ../nested/src/main.rs'],
      [['src/nope.rs'], 'Rust bundle has unresolved modules:\n  Missing entry: src/nope.rs'],
    ],
    missing: 'missing-mod',
    unresolved: 'Rust bundle has unresolved modules:\n  Unresolved module: mod gone from src/main.rs',
    notUtf8: 'Rust source is not valid UTF-8: src/foo.rs',
  },
})) {
  const { build, fixtures, entry, edges } = LANGUAGES[language]
  const cwd = fixturePath(fixtures, 'basic')
  const [imported] = Object.values(edges)

  test(`build${language}Bundle refuses no entry, one of another extension, one that escapes baseDir and one missing on disk`, async (t) => {
    await Promise.all(entries.map(([refused, message]) => t.assert.rejects(() => build({ cwd, entries: refused }), { message }, message)))
  })

  test(`build${language}Bundle throws on an import that isn't there, and bundleCommand writes no output`, withTmp(async (t, tmp) => {
    const outPath = join(tmp, 'out.stasis.code.br')
    await t.assert.rejects(() => bundleCommand({ cwd: fixturePath(fixtures, missing), entries: [entry], output: outPath }), { message: unresolved })
    t.assert.ok(!existsSync(outPath))
  }))

  test(`build${language}Bundle refuses a source that isn't UTF-8, rather than bundle it with U+FFFD in it`, withCopy(cwd, async (t, tmp) => {
    writeFileSync(join(tmp, imported), Buffer.from('caf\xe9\n', 'latin1'))
    await t.assert.rejects(() => build({ cwd: tmp, entries: [entry] }), { message: notUtf8 })
    // A byte-order mark is UTF-8: kept, as written.
    const marked = `\uFEFF${readFileSync(join(cwd, imported), 'utf8')}`
    writeFileSync(join(tmp, imported), marked)
    t.assert.equal((await build({ cwd: tmp, entries: [entry] })).sources.get(imported), marked)
  }))

  test(`build${language}Bundle refuses a symlink whose target escapes the bundle root`, withCopy(cwd, async (t, tmp) => {
    rmSync(join(tmp, imported))
    symlinkSync(join(cwd, imported), join(tmp, imported))
    await t.assert.rejects(() => build({ cwd: tmp, entries: [entry] }), { message: `Refusing to follow symlink escaping bundle root: ${imported} -> ${join(cwd, imported)}` })
  }))
}

// --- Entries and flags no bundle takes ---

cliTest('CLI: bundle with no files prints usage', async (t) => {
  const r = await runCli(['bundle'])
  t.assert.equal(r.status, 1)
  t.assert.equal(r.stderr, "Nothing to bundle: no entry file given\nRun 'stasis --help' for usage.\n")
})

cliTest('CLI: bundle prints what it refuses and exits 1, writing nothing', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'package.json': { name: 'lockfile-only', version: '1.0.0', type: 'module' }, 'a.js': 'export default 1\n' })
  const r = await runCli(['bundle', '--lockfile=l.json', '--lockfile-only', '--output=a.br', 'a.js'], { cwd: tmp })
  t.assert.deepStrictEqual([r.status, r.stdout, r.stderr], [1, '', "Error: --lockfile-only can't be combined with --output (no bundle is written)\nRun 'stasis --help' for usage.\n"])
  t.assert.deepStrictEqual(readdirSync(tmp).toSorted(), ['a.js', 'package.json'])
}))

test('stasis bundle refuses entries of languages not bundled together, and a flag of another language than theirs', (t) => {
  const mixed = 'bundle entries must all be .sol, all be .php, all be .js/.cjs/.mjs/.ts/.cts/.mts/.jsx/.tsx/.css, all be .sh/.bash, all be .rs, or all be .teal, or mix .js/.cjs/.mjs/.ts/.cts/.mts/.jsx/.tsx/.css, .sol and .rs'
  for (const [args, message] of [
    [['foo.txt'], mixed],
    [['a.sol', 'b.php'], mixed],
    [['a.php', 'b.js'], mixed],
    [['a.sh', 'b.js'], mixed],
    [['a.rs', 'b.php'], mixed],
    ...['a.js', 'a.php'].map((entry) => [['--mapping=remappings.txt', entry], '--mapping is only valid for .sol bundles']),
    ...['a.sol', 'a.php', 'a.sh'].map((entry) => [['--scope=full', entry], '--scope is only valid for JS bundles']),
    ...['--conditions=react-native', '--flow', '--jsx', '--package-json'].map((flag) => [[flag, 'a.sol'], `${flag.split('=')[0]} is only valid for JS bundles`]),
    ...['--cargo', '--cargo-features=x', '--cargo-no-default-features', '--cargo-all-features', '--cargo-target=host', '--cargo-manifests', '--cargo-workspace']
      .map((flag) => [[flag, 'a.sh'], `${flag.split('=')[0]} is only valid for Rust bundles`]),
    [['--conditions=', 'a.js'], '--conditions must list at least one condition name'],
    [['--cargo-features=,', 'a.rs'], '--cargo-features must list at least one feature'],
    [['--cargo-target=x86_64 linux', 'a.rs'], '--cargo-target must be a target triple or "host"'],
    [['--add', '--output=-', 'a.sol'], '--add cannot be combined with --output=-'],
    [['--lockfile=', '--lockfile-only', 'a.js'], "--lockfile can't be empty: give a path, or leave it out for the default name"],
    [['--lockfile-only', '--output=a.br', 'a.js'], "--lockfile-only can't be combined with --output (no bundle is written)"],
    [['--lockfile=l.json', '--lockfile-only', '--output=-', 'a.js'], "--lockfile-only can't be combined with --output (no bundle is written)"],
    [['--lockfile=l.json', '--lockfile-only', '--add', 'a.js'], "--lockfile-only can't be combined with --add (no bundle is merged into)"],
    [['--lockfile=l.json', '--lockfile-only', '--brotli-quality=3', 'a.js'], "--lockfile-only can't be combined with --brotli-quality (no bundle is compressed)"],
  ]) t.assert.throws(() => planOf(args, solidity('basic')), { message }, args.join(' '))
})

test('buildBundle refuses no entry, entries of two languages, an option of another language than theirs, and a define it can\'t fold', async (t) => {
  await Promise.all([
    [[], {}, 'at least one entry file is required'],
    [['a.sol', 'b.js'], {}, 'entries must all be .sol, all be .php, all be .js/.cjs/.mjs/.ts/.cts/.mts/.jsx/.tsx/.css, all be .sh/.bash, all be .rs, or all be .teal (no mixing)'],
    [['a.js'], { mappingFile: 'remappings.txt' }, '--mapping is only valid for .sol bundles'],
    [['a.sol'], { scope: 'full' }, '--scope is only valid for JS bundles'],
    [['a.sol'], { conditions: ['react-native'] }, '--conditions is only valid for JS bundles'],
    [['a.sol'], { define: { __DEV__: false } }, '--define is only valid for JS bundles'],
    [['a.sol'], { flow: true }, '--flow is only valid for JS bundles'],
    [['a.sol'], { packageJSON: true }, '--package-json is only valid for JS bundles'],
    [['a.sh'], { cargo: true }, '--cargo is only valid for Rust bundles'],
    [['a.sh'], { cargoTarget: 'host' }, '--cargo-target is only valid for Rust bundles'],
    [['a.sh'], { cargoManifests: true }, '--cargo-manifests is only valid for Rust bundles'],
    [['a.js'], { define: { __DEV__: [false] } }, "--define's value for __DEV__ must be a string, number, boolean or null, not [false]"],
  ].map(([entries, options, message]) => t.assert.rejects(() => buildBundle({ cwd: solidity('basic'), entries, ...options }), { message: `buildBundle: ${message}` }, message)))
})

test('bundleCommand refuses, before anything is built, --add to stdout, and lockfileOnly with an empty lockfile, output, add or brotliQuality', async (t) => {
  await Promise.all([
    [{ output: '-', add: true }, '--add cannot be combined with --output=-'],
    [{ lockfileOnly: true, lockfile: '' }, "--lockfile can't be empty: give a path, or leave it out for the default name"],
    [{ lockfileOnly: true, output: 'a.br' }, "--lockfile-only can't be combined with --output (no bundle is written)"],
    [{ lockfileOnly: true, lockfile: 'l.json', output: 'a.br' }, "--lockfile-only can't be combined with --output (no bundle is written)"],
    [{ lockfileOnly: true, lockfile: 'l.json', add: true }, "--lockfile-only can't be combined with --add (no bundle is merged into)"],
    [{ lockfileOnly: true, lockfile: 'l.json', brotliQuality: 3 }, "--lockfile-only can't be combined with --brotli-quality (no bundle is compressed)"],
  // An entry that isn't there: refused before it is looked for.
  ].map(([options, message]) => t.assert.rejects(() => bundleCommand({ cwd: solidity('basic'), entries: ['missing.js'], ...options }), { message: `bundleCommand: ${message}` }, message)))
})

// --- Where a bundle is written ---

cliTest('CLI: bundle exits non-zero and writes no output when there are unresolved imports', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.sol'], { cwd: solidity('missing') })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Solidity bundle has unresolved imports:\n {2}Unresolved import: @missing\/Nope\.sol from src\/A\.sol/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle writes stasis.code.br by default when no -o is given, and names it in its summary', withCopy(solidity('basic'), async (t, tmp) => {
  const r = await runCli(['bundle', 'src/A.sol'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.equal(r.stderr, '[stasis] Bundled 2 files in 1 package from src to stasis.code.br\n')
  const bundle = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual([...bundle.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['src/A.sol', 'src/B.sol'])
}))

cliTest('CLI: bundle --output=- writes the Bundle, brotli-compressed, to stdout alone, <stdout> in its summary', async (t) => {
  const cwd = solidity('basic')
  const r = await runCli(['bundle', '--output=-', 'src/A.sol'], { cwd, encoding: 'buffer' })
  t.assert.equal(r.status, 0, r.stderr.toString())
  t.assert.equal(r.stderr.toString(), '[stasis] Bundled 2 files in 1 package from src to <stdout>\n')
  t.assert.ok(!existsSync(join(cwd, 'stasis.code.br')))
  const bundle = Bundle.parse(brotliDecompressSync(r.stdout).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['src/A.sol', 'src/B.sol'])
})

test('bundleCommand\'s summary counts the files of every package, and names the directory all are in, "." where they share none', withTmp(async (t, tmp) => {
  const output = join(tmp, 'out.stasis.code.br')
  for (const [project, counted] of [['with-remappings-txt', '2 files in 1 package'], ['with-node-modules', '3 files in 3 packages']]) {
    // eslint-disable-next-line no-await-in-loop -- both write `output`
    const warnings = await bundleHere(['--mapping=remappings.txt', `--output=${output}`, 'src/A.sol'], solidity(project))
    t.assert.deepStrictEqual(warnings, [`[stasis] Bundled ${counted} from . to ${output}`])
  }
}))

test('bundleCommand replaces a file at the output whole, keeping its mode, and writes through a link, as to /dev/stdout', withTmp(async (t, tmp) => {
  const written = async (name) => {
    await bundleCommand({ cwd: solidity('basic'), entries: ['src/A.sol'], output: join(tmp, name) })
    return [...readBundle(join(tmp, name)).entries]
  }
  const outPath = join(tmp, 'out.code.br')
  writeFileSync(outPath, 'old\n', { mode: 0o600 })
  linkSync(outPath, join(tmp, 'other-name'))
  t.assert.deepStrictEqual(await written('out.code.br'), ['src/A.sol'])
  t.assert.equal(lstatSync(outPath).mode & 0o777, 0o600)
  // A new file, renamed over the old: a reader never meets half of it.
  t.assert.equal(readFileSync(join(tmp, 'other-name'), 'utf8'), 'old\n')
  t.assert.deepStrictEqual(readdirSync(tmp).toSorted(), ['other-name', 'out.code.br'])
  const target = join(tmp, 'target.code.br')
  symlinkSync(target, join(tmp, 'linked.code.br'))
  t.assert.deepStrictEqual(await written('linked.code.br'), ['src/A.sol'])
  t.assert.ok(lstatSync(join(tmp, 'linked.code.br')).isSymbolicLink())
  t.assert.deepStrictEqual([...readBundle(target).entries], ['src/A.sol'])
}))

// --- JS: the project's stasis.config.json and lockfile ---

test('bundleCommand (JS) inherits nothing from the bundle it replaces', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'stasis.config.json': { scope: 'full' }, 'seed.js': "import './seedlib.js'\n", 'seedlib.js': 'export const x = 1\n', 'entry.js': 'export const y = 2\n' })
  const options = { cwd: tmp, output: 'stasis.code.br' }
  await bundleCommand({ ...options, entries: ['seed.js'] })
  await bundleCommand({ ...options, entries: ['entry.js'] })
  const { entries, formats, imports, sources } = readBundleJson(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(entries, ['entry.js'])
  t.assert.deepStrictEqual(formats, { 'entry.js': 'module' })
  t.assert.deepStrictEqual(imports, {})
  t.assert.deepStrictEqual(Object.keys(sources['.'].files), ['entry.js'])
}))

test('buildBundle (JS) refuses a stasis.config.json that pins lock = frozen with no lockfile, one that sets another lock, and one that sets bundle', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'entry.js': 'console.log(1)\n' })
  const refused = (config, expected) => {
    writeJson(join(tmp, 'stasis.config.json'), config)
    return t.assert.rejects(() => buildBundle({ cwd: tmp, env: cleanEnv, entries: ['entry.js'] }), expected)
  }
  await refused({ lock: 'frozen' }, { message: "stasis.lock.json isn't there, and lock = frozen holds the build to it" })
  await refused({ lock: 'add' }, /stasis\.config\.json: lock can only be 'frozen'/)
  await refused({ bundle: 'add' }, /stasis\.config\.json: bundle can not be set here/)
}))

test('stasis bundle --scope refuses a stasis.config.json that sets another scope, writing nothing', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'stasis.config.json': { scope: 'node_modules' }, 'entry.js': 'console.log(1)\n' })
  await t.assert.rejects(() => bundleHere(['--scope=full', '--output=snap.br', 'entry.js'], tmp), { message: 'Flags/env can not override stasis.config.json' })
  t.assert.ok(!existsSync(join(tmp, 'snap.br')))
}))

test('buildBundle builds a JS Bundle identical to what bundleCommand writes, without touching disk', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'a.js': "import { b } from './b.js'\nexport const a = b + 1\n", 'b.js': 'export const b = 2\n' })
  const before = readdirSync(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['a.js'] })
  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual([...bundle.entries], ['a.js'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['a.js', 'b.js'])
  t.assert.equal(bundle.formats.get('a.js'), 'module')
  t.assert.equal(importTarget(bundle, 'a.js', './b.js'), 'b.js')
  t.assert.deepStrictEqual(readdirSync(tmp), before)

  await bundleCommand({ cwd: tmp, entries: ['a.js'], output: 'out.stasis.code.br' })
  t.assert.equal(brotliDecompressSync(readFileSync(join(tmp, 'out.stasis.code.br'))).toString('utf8'), bundle.serialize())
}))

test('buildBundle refuses an entry spelled inside the root that a link leads out of it, as any file outside is', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'above', version: '1.0.0', type: 'module' },
    'outside/creds.js': 'export const token = "secret"\n',
    'app/package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'app/stasis.config.json': {},
    'app/index.js': 'export {}\n',
  })
  mkdirSync(join(tmp, 'app', 'pages'))
  symlinkSync(join(tmp, 'outside'), join(tmp, 'app', 'pages', 'ext'), 'dir')
  await t.assert.rejects(() => buildBundle({ cwd: join(tmp, 'app'), entries: ['index.js', 'pages/ext/creds.js'] }), /pages\/ext\/creds\.js is outside the project root/u)
}))

// --- JS: --conditions, and an import its two contexts resolve apart ---

test('buildBundle (JS) follows the exports branch its conditions select, the default one without any, as plain Node does', async (t) => {
  for (const [conditions, file] of [[undefined, 'default.js'], [['react-native'], 'rn.js'], [['browser'], 'browser.js']]) {
    // eslint-disable-next-line no-await-in-loop -- one build per condition
    const bundle = await buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'], conditions })
    t.assert.deepStrictEqual(pathsOf(bundle).filter((path) => path.includes('rnpkg')), [`node_modules/rnpkg/${file}`], String(conditions))
  }
})

cliTest('CLI: a --conditions bundle, and its lockfile, take the selected file, and --bundle=load serves it to a run without them', withCopy(conditionsFixture, async (t, tmp) => {
  const build = await runCli(['bundle', '--conditions=react-native,browser', '--lockfile=conditions.lock.json', '--output=stasis.code.br', 'src/entry.js'], { cwd: tmp })
  t.assert.equal(build.status, 0, build.stderr)
  // The first of the two in rnpkg's exports.
  const selected = 'node_modules/rnpkg/rn.js'
  t.assert.deepStrictEqual(pathsOf(readBundle(join(tmp, 'stasis.code.br'))).filter((path) => path.includes('rnpkg')), [selected])
  t.assert.equal(readJson(join(tmp, 'conditions.lock.json')).imports['*']['src/entry.js'].rnpkg, selected)
  // Loaded by its `*` key, as this run passes no react-native condition, and from the bundle, the other files being gone.
  for (const file of ['default.js', 'browser.js']) rmSync(join(tmp, 'node_modules', 'rnpkg', file))
  const load = await runCli(['run', '--lock=none', '--bundle=load', '--bundle-file=stasis.code.br', 'src/entry.js'], { cwd: tmp })
  t.assert.equal(load.status, 0, load.stderr)
  t.assert.equal(load.stdout, 'RN\n')
}))

// `stasis bundle ...args` of `entry` in the fixture `cwd`, written to `out`.
const bundleTo = async (t, out, cwd, entry, args = []) => {
  const r = await runCli(['bundle', ...args, `--output=${out}`, entry], { cwd })
  t.assert.equal(r.status, 0, r.stderr)
  return { stderr: r.stderr, bundle: readBundle(out) }
}
// What `entry` prints in `cwd`, run from `bundleFile`.
const loadFrom = async (t, bundleFile, cwd, entry) => {
  const r = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${bundleFile}`, entry], { cwd })
  t.assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
// A copy of `fixture` in `tmp` without its node_modules, so that a run there loads nothing of it from disk.
const withoutModules = (tmp, fixture) => {
  const app = join(tmp, 'app')
  cpSync(fixture, app, { recursive: true, filter: (src) => basename(src) !== 'node_modules' })
  return app
}

cliTest('CLI: a specifier one context resolves and the other fails misses there under --bundle=load, bundled or captured', withTmp(async (t, tmp) => {
  // An `exports` map with a `require` branch alone (or an `import` branch alone): Node serves the one context and fails
  // the other. The edge is kept under the resolving context's conditions, which --bundle=load serves no lookup of the
  // other context, so the miss replays.
  const fixture = fixturePath('bundle-context-miss')
  t.assert.equal((await spawnNode(['src/reqonly.js'], { cwd: fixture })).stdout, 'cjs\nimport failed ERR_PACKAGE_PATH_NOT_EXPORTED\n')
  t.assert.equal((await spawnNode(['src/imponly.js'], { cwd: fixture })).stdout, 'require failed ERR_PACKAGE_PATH_NOT_EXPORTED\nimport ok esm\n')

  const app = withoutModules(tmp, fixture)
  const bundled = async (name, key, target) => {
    const out = join(tmp, `${name}.br`)
    const { stderr, bundle } = await bundleTo(t, out, fixture, `src/${name}.js`)
    t.assert.ok(stderr.includes(`${name} from src/${name}.js (ERR_PACKAGE_PATH_NOT_EXPORTED)`), stderr)
    t.assert.deepStrictEqual([...bundle.imports.keys()], [key])
    t.assert.equal(bundle.imports.get(key).get(`src/${name}.js`).get(name), target)
    return loadFrom(t, out, app, `src/${name}.js`)
  }
  t.assert.equal(await bundled('reqonly', 'require, node, node-addons, module-sync', 'node_modules/reqonly/cjs.js'), 'cjs\nimport failed ERR_MODULE_NOT_FOUND\n')
  // The CJS shim defers the miss to Node's resolver (MODULE_NOT_FOUND), or, where the resolve hook
  // sees the require() first (Node 24.22), getImport fails it (ERR_MODULE_NOT_FOUND).
  t.assert.match(await bundled('imponly', 'node, import, module-sync, node-addons', 'node_modules/imponly/esm.mjs'), /^require failed (ERR_)?MODULE_NOT_FOUND\nimport ok esm\n$/)

  // A `stasis run` capture records the require() alone, under its conditions, and replays the miss too.
  const full = join(tmp, 'full')
  cpSync(fixture, full, { recursive: true })
  const captured = join(tmp, 'captured.br')
  const capture = await runCli(['run', '--lock=none', '--bundle=add', `--bundle-file=${captured}`, 'src/reqonly.js'], { cwd: full })
  t.assert.equal(capture.status, 0, capture.stderr)
  t.assert.equal(await loadFrom(t, captured, app, 'src/reqonly.js'), 'cjs\nimport failed ERR_MODULE_NOT_FOUND\n')
}))

cliTest('CLI: --bundle=load serves each context its own target of a divergent edge, from the bundle alone', withTmp(async (t, tmp) => {
  // dual's `exports` has a require() and an import target (and a `custom` pair), each keyed under its context's
  // conditions. A lookup missing those keys -- the CJS shim's, which names none, or plain node's against a --conditions
  // build -- takes the one of its own context.
  const fixture = fixturePath('bundle-context-diverge')
  const app = withoutModules(tmp, fixture)
  for (const [conditions, expected] of [[[], 'require cjs\nimport esm\n'], [['--conditions=custom'], 'require custom cjs\nimport custom esm\n']]) {
    const out = join(tmp, `${conditions.length}.br`)
    /* eslint-disable no-await-in-loop -- each step's output is the next one's input */
    t.assert.equal((await spawnNode([...conditions, 'src/entry.js'], { cwd: fixture })).stdout, expected)
    await bundleTo(t, out, fixture, 'src/entry.js', conditions)
    t.assert.equal(await loadFrom(t, out, app, 'src/entry.js'), expected)
    /* eslint-enable no-await-in-loop */
  }
}))

cliTest('CLI: a specifier one context resolves outside the root misses there under --bundle=load', withTmp(async (t, tmp) => {
  // require() and import() take different `exports` branches, the import one linked out of the root (app/): that one is
  // left out, the require() one kept under its conditions alone, so load serves import('dual') nothing rather than the
  // require() branch's file.
  const app = fixturePath('bundle-context-outside', 'app')
  t.assert.equal((await spawnNode(['index.js'], { cwd: app })).stdout, 'require inside\nimport outside\n')
  const out = join(tmp, 'out.br')
  const { stderr, bundle } = await bundleTo(t, out, app, 'index.js')
  t.assert.match(stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \.; they will fall through at load time:\n {2}dynamic-import dual from index\.js \(at \.\.\/outside\/esm\.mjs\)/)
  t.assert.deepStrictEqual([...bundle.imports.keys()], ['require, node, node-addons, module-sync'])
  t.assert.equal(await loadFrom(t, out, app, 'index.js'), 'require inside\nimport failed ERR_MODULE_NOT_FOUND\n')
}))

// --- JS: --define ---

test('buildBundle (JS) define leaves out what only the branches it keeps from running import, under Node and --metro, which defines the release build\'s by default', withTmp(async (t, tmp) => {
  // An app requiring a dev tool behind __DEV__, and a package picking its build by NODE_ENV, as React's does.
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0' },
    'index.js': "if (__DEV__) require('devtool')\nmodule.exports = require('lib')\n",
    'node_modules/devtool/package.json': { name: 'devtool', version: '1.0.0' },
    'node_modules/devtool/index.js': "module.exports = require('./inspector.js')\n",
    'node_modules/devtool/inspector.js': 'module.exports = 1\n',
    'node_modules/lib/package.json': { name: 'lib', version: '2.0.0' },
    'node_modules/lib/index.js': "if (process.env.NODE_ENV === 'production') module.exports = require('./lib.production.js')\nelse module.exports = require('./lib.development.js')\n",
    'node_modules/lib/lib.production.js': 'module.exports = 1\n',
    'node_modules/lib/lib.development.js': 'module.exports = 2\n',
  })
  const devtool = ['node_modules/devtool/index.js', 'node_modules/devtool/inspector.js']
  const [production, development] = ['production', 'development'].map((name) => `node_modules/lib/lib.${name}.js`)
  const release = { __DEV__: false, 'process.env.NODE_ENV': 'production' }
  const metro = { metro: true, platforms: ['ios'] }
  for (const [options, files] of [
    [{ define: release }, [production]],
    [{ define: release, metro: true, platforms: ['ios', 'android'] }, [production]],
    // --metro defines both as Metro's release build does; a name given takes its own value, the other the default.
    [{ metro: true, platforms: ['ios', 'android'] }, [production]],
    [{ ...metro, define: { __DEV__: true } }, [...devtool, production]],
    [{ ...metro, define: { 'process.env.NODE_ENV': 'development' } }, [development]],
    [{ define: release, mainFields: ['browser', 'main'] }, [production]],
    [{ define: { __DEV__: true, 'process.env.NODE_ENV': 'development' } }, [...devtool, development]],
    // Without a define, every branch's imports are bundled.
    [{}, [...devtool, development, production]],
  ]) {
    // eslint-disable-next-line no-await-in-loop -- one build per define
    const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })
    t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', ...files, 'node_modules/lib/index.js'].toSorted(), JSON.stringify(options))
  }
}))

// --- JS: files oxc parses with --jsx or --flow alone ---

// The refusal of a build that `issue` alone breaks, whatever the parser says of it, `where` naming the resolution.
const brokenBy = (issue, where = '') => ({ message: new RegExp(`^JS bundle would be broken at load time${RegExp.escape(where)}:\\n  ${RegExp.escape(issue)}.*$`, 'u') })

const TYPELESS = { name: 'typeless', version: '0.0.0' }
const FLOW_APP = {
  'entry.js': '// @flow\nimport type { T } from "./types.js"\nimport { dep } from "./dep.js"\nfunction f(x: number): string { return String(x) }\nexport const v: string = f(dep)\n',
  'dep.js': 'export const dep = 1\n',
}

// `files` import one another, bundled from the first; `broken`, the one that parses under no flags but those.
for (const { what, flags, files, broken, where, format = 'module', pkg } of [
  {
    what: 'JSX in a .js file', flags: ['--jsx'], broken: 'entry.js',
    files: { 'entry.js': "import { greet } from './greet.js'\nexport const App = () => <Text>{greet}</Text>\n", 'greet.js': "export const greet = 'hi'\n" },
  },
  {
    // As a React Native app's package.json: its syntax tells a .js file's format.
    what: 'JSX in an ES module of a package with no "type"', flags: ['--jsx'], broken: 'index.js', pkg: TYPELESS,
    files: { 'index.js': "import { Component } from './Component.js'\nexport const App = () => <Component />\n", 'Component.js': 'export const Component = () => <View>hi</View>\n' },
  },
  {
    what: 'JSX in a CommonJS .js file', flags: ['--jsx'], broken: 'index.js', format: 'commonjs', pkg: TYPELESS,
    files: { 'index.js': "const { Row } = require('./Row.js')\nmodule.exports = () => <Row>hi</Row>\n", 'Row.js': 'exports.Row = () => null\n' },
  },
  {
    // .jsx parses by extension; that never carries over to the .js it imports, whose name can't tell.
    what: 'JSX in a .js file a .jsx file imports', flags: ['--jsx'], broken: 'Row.js',
    files: {
      'App.jsx': "import { Row } from './Row.js'\nexport const App = () => <Row />\n",
      'Row.js': "import { gap } from './gap.js'\nexport const Row = () => <View style={{ gap }} />\n",
      'gap.js': 'export const gap = 4\n',
    },
  },
  { what: 'Flow types in a .js file', flags: ['--flow'], broken: 'entry.js', files: FLOW_APP },
  { what: 'Flow types under --mainFields', flags: ['--flow', '--mainFields=browser,main'], where: ' (mainFields)', broken: 'entry.js', files: FLOW_APP },
  {
    what: 'Flow types in a .jsx file', flags: ['--flow'], broken: 'comp.jsx',
    files: {
      'index.js': "import { C } from './comp.jsx'\nexport const App = C\n",
      'comp.jsx': "import { dep } from './dep.js'\nexport const C = (x: number): mixed => <View>{dep}{x}</View>\n",
      'dep.js': 'export const dep = 1\n',
    },
  },
  {
    // React Native's own source.
    what: 'Flow types and JSX in a .js file', flags: ['--flow', '--jsx'], broken: 'entry.js',
    files: {
      'entry.js': '// @flow\nimport { Dep } from "./dep.js"\ntype Props = { n: number }\nexport function App(props: Props): React$Node { return <Dep count={props.n}><span>{props.n}</span></Dep> }\n',
      'dep.js': 'export const Dep = () => null\n',
    },
  },
]) {
  test(`stasis bundle (JS) takes ${what} with ${flags.join(' ')}, bundled as written, and fails without, writing nothing`, withTmp(async (t, tmp) => {
    // types.js is imported as a type alone, so never loaded.
    jsProject(tmp, { ...files, 'types.js': 'export const T = 1\n' }, pkg)
    const [entry] = Object.keys(files)
    const outPath = join(tmp, 'out.br')
    for (const flag of flags.filter((name) => ['--jsx', '--flow'].includes(name))) {
      const others = flags.filter((name) => name !== flag)
      // eslint-disable-next-line no-await-in-loop -- bundleHere() patches console.warn
      await t.assert.rejects(() => bundleHere([...others, '--output=out.br', entry], tmp), brokenBy(`parse error in ${broken}: `, where), `without ${flag}`)
    }
    t.assert.ok(!existsSync(outPath))
    t.assert.deepStrictEqual(await bundleHere([...flags, '--output=out.br', entry], tmp), [`[stasis] Bundled ${Object.keys(files).length} files in 1 package from . to out.br`])
    for (const { sources, formats } of [readBundle(outPath), await buildBundle({ cwd: tmp, ...planOf([...flags, entry], tmp) })]) {
      t.assert.deepStrictEqual(Object.fromEntries(sources), files)
      t.assert.deepStrictEqual(Object.fromEntries(formats), Object.fromEntries(Object.keys(files).map((file) => [file, format])))
    }
  }))
}

test('buildBundle (JS) parses .jsx and .tsx by their extension, as an entry or an import, and a .ts file\'s <T> as a generic under --jsx too', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import { t } from './widget.tsx'\nimport { j } from './legacy.jsx'\nexport const App = [t, j]\n",
    'widget.tsx': "import { a } from './a.js'\nexport const t = (): unknown => <View>{a}</View>\n",
    'legacy.jsx': "import { b } from './b.js'\nexport const j = () => <View>{b}</View>\n",
    'a.js': 'export const a = 1\n',
    'b.js': 'export const b = 2\n',
    'App.jsx': "import { Row } from './Row.tsx'\nexport const App = () => <Row />\n",
    'Row.tsx': "import { gap } from './gap.ts'\nexport const Row = (): unknown => <View style={{ gap }} />\n",
    'gap.ts': 'export const gap: number = 4\n',
    'generic.ts': 'export function id<T>(x: T): T {\n  return x\n}\nexport const two = id(2)\n',
  })
  for (const [entry, options, files] of [
    ['index.js', {}, ['a.js', 'b.js', 'index.js', 'legacy.jsx', 'widget.tsx']],
    ['App.jsx', {}, ['App.jsx', 'Row.tsx', 'gap.ts']],
    ['Row.tsx', {}, ['Row.tsx', 'gap.ts']],
    ['generic.ts', { jsx: true }, ['generic.ts']],
  ]) {
    // eslint-disable-next-line no-await-in-loop -- captureWarningsAsync() patches console.warn
    const { result: bundle, warnings } = await captureWarningsAsync(() => buildBundle({ cwd: tmp, entries: [entry], ...options }))
    t.assert.deepStrictEqual(pathsOf(bundle), files)
    t.assert.deepStrictEqual(warnings, [], entry)
  }
}))

cliTest('CLI: bundle --flow --lockfile attests the Flow import graph of the source as written', withTmp(async (t, tmp) => {
  jsProject(tmp, { ...FLOW_APP, 'types.js': 'export const T = 1\n' })
  const { bundle } = await bundleTo(t, join(tmp, 'snap.br'), tmp, 'entry.js', ['--flow', '--lockfile=stasis.lock.json'])
  t.assert.deepStrictEqual(Object.fromEntries(bundle.sources), FLOW_APP)
  // The type-only import is erased, never an edge.
  const edges = { './dep.js': 'dep.js' }
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('entry.js')), edges)
  t.assert.deepStrictEqual(readJson(join(tmp, 'stasis.lock.json')).imports['*']['entry.js'], edges)
}))

// --- JS: a graph with holes ---

// Nothing can catch at load a static import that fails to link, and an unparsed file's imports are unknown. A miss a
// require() or an import() reaches is caught where the program catches it, so warned of alone (below).
for (const [what, files, issue, options, pkg] of [
  ['an export-from that doesn\'t resolve', { 'file.mjs': 'export * from "@noble/ciphers/_arx.js"\n' }, 'unresolved export-from @noble/ciphers/_arx.js from file.mjs (MODULE_NOT_FOUND)'],
  ['a static import that doesn\'t resolve', { 'entry.mjs': "import './missing.mjs'\n" }, 'unresolved import ./missing.mjs from entry.mjs (MODULE_NOT_FOUND)'],
  ['a statically imported file that doesn\'t parse', { 'entry.mjs': "import './broken.mjs'\n", 'broken.mjs': 'export const x = {\n' }, 'parse error in broken.mjs: '],
  // oxc recovers an AST holding the require() calls -- a partial graph, never one to record.
  ['a parse error oxc recovers from (import.meta in CJS)', {
    'entry.cjs': "require('./guard.cjs')\n",
    'guard.cjs': "const dir = import.meta.dirname\nmodule.exports = require('./extra.cjs')\n",
    'extra.cjs': 'module.exports = 1\n',
  }, 'parse error in guard.cjs: '],
  // As react-native/index.js reaches each component: the file is linked at no load, but its imports are as unknown.
  ['a parse error in a file reached only lazily (a require in a getter)', {
    'index.js': "module.exports = { get View() { return require('./View.js') } }\n",
    'View.js': "import ViewNativeComponent from './ViewNativeComponent.js'\ncomponent View(ref, ...props) { return ViewNativeComponent }\nexport default View\n",
    'ViewNativeComponent.js': 'export default 1\n',
  }, 'parse error in View.js: ', { flow: true }, TYPELESS],
  // Plain Node runs an extensionless file, which no bundle carries.
  ['an edge to a file a source bundle cannot carry', { 'entry.cjs': "require('./tool')\n", tool: 'console.log("tool")\n' }, "./tool from entry.cjs resolves to tool, which a source bundle can't carry"],
  // TypeScript keeps JSX to .tsx: `<T>` is a generic's in a .ts.
  ['JSX in a .ts file, --jsx or not', { 'bad.ts': 'export const App = () => <Text>hi</Text>\n' }, 'parse error in bad.ts: ', { jsx: true }],
]) {
  test(`bundleCommand (JS) fails closed on ${what}, writing nothing`, withTmp(async (t, tmp) => {
    jsProject(tmp, files, pkg)
    await t.assert.rejects(() => bundleCommand({ cwd: tmp, entries: [Object.keys(files)[0]], output: 'out.br', ...options }), brokenBy(issue))
    t.assert.ok(!existsSync(join(tmp, 'out.br')))
  }))
}

cliTest('CLI: bundle (JS) warns of what a require() or an import() can\'t reach, and --bundle=load fails it there alone, as Node does', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'entry.mjs': "import pending from './legacy.cjs'\nawait pending\nlet impl\ntry { impl = await import('./optional.mjs') } catch { impl = { name: 'fallback' } }\nconsole.log(impl.name)\n",
    // Its own static import is missing: that fails the import() of it.
    'optional.mjs': "import 'not-installed-pkg'\nexport const name = 'optional'\n",
    // Programs catch the code Node gives an import() of nothing.
    'legacy.cjs': "try { require('not-installed-cjs') } catch {}\nmodule.exports = import('not-installed').catch((e) => console.log(e.code))\n",
  })
  const out = join(tmp, 'out.br')
  const { stderr, bundle } = await bundleTo(t, out, tmp, 'entry.mjs')
  t.assert.deepStrictEqual(stderr.split('\n').toSorted(), [
    '',
    '  dynamic-import not-installed from legacy.cjs (MODULE_NOT_FOUND)',
    '  import not-installed-pkg from optional.mjs (MODULE_NOT_FOUND)',
    '  require not-installed-cjs from legacy.cjs (MODULE_NOT_FOUND)',
    '[stasis] Bundle has 3 unresolved import(s); they will fall through at load time:',
    `[stasis] Bundled 3 files in 1 package from . to ${out}`,
  ])
  t.assert.deepStrictEqual(pathsOf(bundle), ['entry.mjs', 'legacy.cjs', 'optional.mjs'])
  t.assert.equal(await loadFrom(t, out, tmp, 'entry.mjs'), 'ERR_MODULE_NOT_FOUND\nfallback\n')
}))

cliTest('CLI: bundle (JS) gives a .js file of a package with no "type" the format Node detects by its syntax, and each entry loads', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'esm.mjs': "import { x } from './dep.js'\nconsole.log(x)\n",
    'dep.js': 'export const x = 42\n',
    // Module syntax by its top-level await alone.
    'tla.js': "const lazy = await import('./lazy.js')\nconsole.log('lazy', lazy.v)\n",
    'lazy.js': 'export const v = 42\n',
    // A top-level return and new.target, as Node's CommonJS wrapper takes them.
    'cjs.js': "require('./guard.js')\nrequire('./early.cjs')\nconsole.log('ok')\n",
    'guard.js': "if (!process.env.NEVER) return\nmodule.exports = require('./extra.js')\n",
    'early.cjs': "if (new.target === undefined) return\nrequire('./extra.js')\n",
    'extra.js': 'module.exports = 1\n',
  }, TYPELESS)
  const r = await runCli(['bundle', '--output=out.br', 'esm.mjs', 'tla.js', 'cjs.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.equal(r.stderr, '[stasis] Bundled 8 files in 1 package from . to out.br\n')
  t.assert.deepStrictEqual(Object.fromEntries(readBundle(join(tmp, 'out.br')).formats), {
    'cjs.js': 'commonjs', 'dep.js': 'module', 'early.cjs': 'commonjs', 'esm.mjs': 'module', 'extra.js': 'commonjs', 'guard.js': 'commonjs', 'lazy.js': 'module', 'tla.js': 'module',
  })
  t.assert.deepStrictEqual(await Promise.all(['esm.mjs', 'tla.js', 'cjs.js'].map((entry) => loadFrom(t, 'out.br', tmp, entry))), ['42\n', 'lazy 42\n', 'ok\n'])
}))

cliTest('CLI: bundle (JS) fails loudly when the oxc-parser dependency is missing', withTmp(async (t, tmp) => {
  // A copy of stasis whose node_modules hold what loading the bundle command takes, but no oxc-parser: its lookup, from
  // src/scan.js on the first parse, misses. That must fail the build, not leave each file scanned as one importing nothing.
  const stasis = join(tmp, 'stasis')
  const modules = join(stasis, 'node_modules')
  // pnpm links them from its store: the real directories are what get copied.
  const preventive = (name) => realpathSync(repoPath('stasis', 'node_modules', '@preventive', name))
  for (const [from, to] of [
    ...['bin', 'src', 'package.json'].flatMap((rel) => [
      [repoPath('stasis', rel), join(stasis, rel)],
      [repoPath('stasis-core', rel), join(modules, '@exodus', 'stasis-core', rel)],
    ]),
    ...['src', 'package.json'].map((rel) => [repoPath('stasis-plugins', rel), join(modules, '@exodus', 'stasis-plugins', rel)]),
    ...['lockfile', 'rn'].map((name) => [preventive(name), join(modules, '@preventive', name)]),
    [realpathSync(join(preventive('lockfile'), '..', '..', '@exodus', 'bytes')), join(modules, '@exodus', 'bytes')],
  ]) cpSync(from, to, { recursive: true })
  const cwd = join(tmp, 'proj')
  jsProject(cwd, { 'file.mjs': 'export * from "@noble/ciphers/_arx.js"\n' })
  // NODE_PATH could name an oxc-parser elsewhere.
  const r = await spawnNode([join(stasis, 'bin', 'stasis.js'), 'bundle', '--output=out.br', 'file.mjs'], { env: { NODE_PATH: '' }, cwd })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /oxc-parser/)
  t.assert.doesNotMatch(r.stderr, /Bundled \d+ files/)
  t.assert.ok(!existsSync(join(cwd, 'out.br')))
}))

// --- JS: packages and roots ---

cliTest('CLI: a package importing its own name through its exports bundles and loads, to an unbuilt output\'s source and under --mainFields', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    // Its exports name tsc's outputs, which aren't built: --typescript, implied, maps them to sources.
    'ts/package.json': { name: '@s/self', version: '1.0.0', type: 'module', exports: { '.': './dist/index.js', './util': './dist/util.js' } },
    'ts/tsconfig.json': { compilerOptions: { outDir: 'dist', rootDir: 'src' } },
    'ts/src/index.ts': "import { u } from '@s/self/util'\nconsole.log('self-loaded', u + 1)\n",
    'ts/src/util.ts': 'export const u: number = 1\n',
    // A CommonJS package, as a bundler resolving package fields takes it.
    'cjs/package.json': { name: 'selfcjs', version: '1.0.0', exports: { '.': './index.js', './feature': './feature.js' } },
    'cjs/index.js': "console.log('self-loaded', require('selfcjs/feature'))\n",
    'cjs/feature.js': "module.exports = 'feature'\n",
  })
  await Promise.all([
    ['ts', [], 'src/index.ts', '@s/self/util', 'src/util.ts', 'self-loaded 2\n'],
    ['cjs', ['--mainFields=main'], 'index.js', 'selfcjs/feature', 'feature.js', 'self-loaded feature\n'],
  ].map(async ([dir, args, entry, spec, target, stdout]) => {
    const cwd = join(tmp, dir)
    const out = join(cwd, 'stasis.code.br')
    const { bundle } = await bundleTo(t, out, cwd, entry, args)
    t.assert.equal(importTarget(bundle, entry, spec), target)
    t.assert.equal(await loadFrom(t, out, cwd, entry), stdout)
  }))
}))

// A workspace package a/b importing a sibling: the bundle's paths are the workspace root's. -> a/b
const writeWorkspaceSubdir = (tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'ws-root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - a/b\n  - shared\n',
    'shared/package.json': { name: 'shared', version: '1.0.0', type: 'module' },
    'shared/index.js': 'export const x = 1\n',
    'a/b/package.json': { name: 'b', version: '1.0.0', type: 'module' },
    'a/b/src/index.ts': 'import { x } from "../../../shared/index.js"\nconsole.log("ws-loaded", (x as number) + 1)\n',
  })
  return join(tmp, 'a', 'b')
}

cliTest('CLI: bundle from a workspace subdir writes to the workspace root, so it re-bundles and loads there', withTmp(async (t, tmp) => {
  const cwd = writeWorkspaceSubdir(tmp)
  // Twice: one written into a/b would root the second build there, out of shared/.
  for (let i = 0; i < 2; i++) {
    // eslint-disable-next-line no-await-in-loop -- the second build runs over the first's output
    const r = await runCli(['bundle', '--typescript', '--jsx', 'src/index.ts'], { cwd })
    t.assert.equal(r.status, 0, `bundle #${i + 1} stderr: ${r.stderr}`)
    t.assert.match(r.stderr, /\[stasis\] Bundled 2 files in 2 packages from \.\.\/\.\. to \.\.\/\.\.\/stasis\.code\.br/)
  }
  t.assert.ok(!existsSync(join(cwd, 'stasis.code.br')))
  const bundle = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual([...bundle.entries], ['a/b/src/index.ts'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['a/b/src/index.ts', 'shared/index.js'])
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'src/index.ts'], { cwd })
  t.assert.equal(run.status, 0, run.stderr)
  t.assert.match(run.stdout, /ws-loaded 2/)
}))

test('buildBundle names a stasis file below the root that roots the build out of the files it reaches', withTmp(async (t, tmp) => {
  const cwd = writeWorkspaceSubdir(tmp)
  // As an older stasis left it: a/b/stasis.code.br roots the State at a/b.
  await bundleCommand({ cwd, entries: ['src/index.ts'], typescript: true, output: '../../stasis.code.br' })
  cpSync(join(tmp, 'stasis.code.br'), join(cwd, 'stasis.code.br'))
  await t.assert.rejects(() => buildBundle({ cwd, entries: ['src/index.ts'], typescript: true }), { message: 'buildJsBundle: ../../shared/index.js is outside the project root at . (rooted there by its stasis.code.br, which can be removed if stale)' })
}))

cliTest('CLI: bundle leaves out, and names, a file a lazy require() reaches above a root a stasis file pins', withTmp(async (t, tmp) => {
  // A package a/b with a stasis file of its own, its dependency lazily requiring an optional peer
  // the package manager hoisted to the workspace root above: as cosmiconfig requires typescript for
  // a .ts config, under @react-native-community/cli.
  writeTree(tmp, {
    'package.json': { name: 'ws-root', private: true },
    'node_modules/peer/package.json': { name: 'peer', version: '1.0.0' },
    'node_modules/peer/index.js': 'module.exports = "peer"\n',
    'a/b/package.json': { name: 'b', version: '1.0.0' },
    'a/b/stasis.config.json': { scope: 'full' },
    'a/b/node_modules/lib/package.json': { name: 'lib', version: '1.0.0' },
    'a/b/node_modules/lib/index.js': "exports.load = () => require('peer')\n",
    'a/b/index.js': "console.log('lib', typeof require('lib').load)\n",
  })
  const cwd = join(tmp, 'a', 'b')
  const r = await runCli(['bundle', 'index.js'], { cwd })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \. \(rooted there by its stasis\.config\.json, which can be removed if stale\); they will fall through at load time:\n {2}require peer from node_modules\/lib\/index\.js \(at \.\.\/\.\.\/node_modules\/peer\/index\.js\)/)
  const out = join(cwd, 'stasis.code.br')
  const bundle = readBundle(out)
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', 'node_modules/lib/index.js'])
  t.assert.equal(bundle.imports.get('*').get('node_modules/lib/index.js'), undefined, 'no edge to the file left out')
  // It loads: nothing calls load(), so the require it would miss never runs.
  t.assert.equal(await loadFrom(t, out, cwd, 'index.js'), 'lib function\n')
}))

// --- --add: grow the bundle at --output instead of replacing it ---

test('bundleCommand --add merges a second entry\'s graph into an existing bundle, as the two bundled together, and reports the added count', withTmp(async (t, tmp) => {
  const cwd = solidity('shared')
  const output = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd, entries: ['src/A.sol'], output })
  t.assert.deepStrictEqual(pathsOf(readBundle(output)), ['src/A.sol', 'src/Shared.sol'])
  // B.sol imports Shared.sol too.
  t.assert.deepStrictEqual(await bundleHere(['--add', `--output=${output}`, 'src/B.sol'], cwd), [`[stasis] Added 1 file (3 total in 1 package) from src to ${output}`])
  const { repo: _repo, ...merged } = readBundleJson(output)
  t.assert.deepStrictEqual(merged, JSON.parse((await buildBundle({ cwd, entries: ['src/A.sol', 'src/B.sol'] })).serialize()))
  t.assert.deepStrictEqual(merged.entries, ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(Object.keys(merged.sources['.'].files), ['src/A.sol', 'src/B.sol', 'src/Shared.sol'])
  t.assert.deepStrictEqual(merged.imports.solidity, { 'src/A.sol': { './Shared.sol': 'src/Shared.sol' }, 'src/B.sol': { './Shared.sol': 'src/Shared.sol' }, 'src/Shared.sol': {} })
  t.assert.deepStrictEqual(merged.reason, { bundle: ['src/A.sol', 'src/B.sol', 'src/Shared.sol'] })
}))

test('bundleCommand --add writes a fresh bundle when the target does not exist yet', withTmp(async (t, tmp) => {
  const output = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: solidity('basic'), entries: ['src/A.sol'], output, add: true })
  t.assert.deepStrictEqual(pathsOf(readBundle(output)), ['src/A.sol', 'src/B.sol'])
}))

test('bundleCommand --add fails closed on a file whose bytes conflict, leaving the existing bundle intact', withTmp(async (t, tmp) => {
  const output = join(tmp, 'out.stasis.code.br')
  // basic/src/A.sol and shared/src/A.sol are DIFFERENT files at the same project path.
  await bundleCommand({ cwd: solidity('basic'), entries: ['src/A.sol'], output })
  const before = readFileSync(output)
  await t.assert.rejects(() => bundleCommand({ cwd: solidity('shared'), entries: ['src/A.sol'], output, add: true }), /content mismatch for 'src\/A\.sol'/)
  t.assert.deepStrictEqual(readFileSync(output), before)
}))

test('bundleCommand --add preserves other consumers when growing a captured bundle', withTmp(async (t, tmp) => {
  // The existing bundle's `reason` as a runtime capture with plugins gives it.
  const cwd = solidity('shared')
  const output = join(tmp, 'out.stasis.code.br')
  const { reason: _bundle, ...captured } = JSON.parse((await buildBundle({ cwd, entries: ['src/A.sol'] })).serialize())
  writeBundleJson(output, { ...captured, reason: { run: ['src/A.sol'], webpack: ['src/Shared.sol'] } })
  await bundleCommand({ cwd, entries: ['src/B.sol'], output, add: true })
  // Shared.sol is B.sol's import too, so `bundle` names it as well.
  t.assert.deepStrictEqual(readBundle(output).reason, { bundle: ['src/B.sol', 'src/Shared.sol'], run: ['src/A.sol'], webpack: ['src/Shared.sol'] })
}))

cliTest('CLI: bundle --add (JS) carries both entries in stasis.code.br and unions the companion lockfile', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'stasis.config.json': { scope: 'full' },
    'shared.js': 'export const S = 1\n',
    'a.js': "import { S } from './shared.js'\nexport const A = S\n",
    'b.js': "import { S } from './shared.js'\nexport const B = S\n",
  })
  // The first adds to none; the lockfile attests the whole merged graph, not just b.js's subset.
  for (const [entry, summary] of [['a.js', 'Bundled 2 files in 1 package'], ['b.js', 'Added 1 file (3 total in 1 package)']]) {
    // eslint-disable-next-line no-await-in-loop -- the second adds to the first's output
    const r = await runCli(['bundle', '--add', '--lockfile=stasis.lock.json', entry], { cwd: tmp })
    t.assert.equal(r.status, 0, r.stderr)
    t.assert.ok(r.stderr.endsWith(`[stasis] ${summary} from . to stasis.code.br\n`), r.stderr)
  }
  for (const artifact of [readBundle(join(tmp, 'stasis.code.br')), readLockfile(join(tmp, 'stasis.lock.json'))]) {
    t.assert.deepStrictEqual([...artifact.entries].toSorted(), ['a.js', 'b.js'])
    t.assert.deepStrictEqual(Object.keys(artifact.modules.get('.').files).toSorted(), ['a.js', 'b.js', 'shared.js'])
  }
}))

test('bundleCommand --add refuses to write an under-attesting lockfile when the bundle exists but its lockfile does not', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'a.js': 'export const a = 1\n', 'b.js': 'export const b = 2\n' })
  const lockPath = join(tmp, 'stasis.lock.json')
  await bundleCommand({ cwd: tmp, entries: ['a.js'], output: 'out.br' })
  t.assert.ok(!existsSync(lockPath))
  // The bundle carries a.js already, but a fresh lockfile would attest only b.js, and there's none to merge into:
  // a later --lock=frozen --bundle=load would reject it.
  await t.assert.rejects(() => bundleCommand({ cwd: tmp, entries: ['b.js'], output: 'out.br', lockfile: lockPath, add: true }), /can't write a complete lockfile/)
  t.assert.ok(!existsSync(lockPath))
}))

// A package `top/npm` nested in the project `top`, its entry requiring a dependency of its own: run
// there, `stasis bundle` roots its bundle at `top`, and a lockfile it writes in `top/npm` roots the
// next build at `top/npm` (a stasis.lock.json there is a root marker). -> top/npm
const nestedPackageTree = (tmp) => {
  writeTree(tmp, {
    // The State's walk up stops here.
    'pnpm-workspace.yaml': '',
    'top/package.json': { name: 'top', version: '1.0.0' },
    'top/npm/package.json': { name: 'top-npm', version: '1.0.0' },
    'top/npm/index.js': "require('reg')\n",
    'top/npm/other.js': "require('reg')\n",
    'top/npm/node_modules/reg/package.json': { name: 'reg', version: '1.0.0' },
    'top/npm/node_modules/reg/index.js': 'module.exports = 1\n',
  })
  return join(tmp, 'top', 'npm')
}
const bundleQuietly = (options) => captureWarningsAsync(() => bundleCommand(options))

// The refusal of --add in `top/npm` to add to `what`, rooted at `top`.
const otherRoot = (what) => ({ message: `bundleCommand: --add can't add to ${what}: its paths are relative to .. and this build's to . (rooted there by its stasis.lock.json); rebuild it without --add` })

test('bundleCommand --add refuses a bundle and lockfile rooted above the root their own lockfile gives the build', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  const options = { cwd, entries: ['index.js'], output: 'out.br', lockfile: 'stasis.lock.json' }
  const read = () => ({ bundle: readFileSync(join(cwd, 'out.br')), lock: readFileSync(join(cwd, 'stasis.lock.json'), 'utf8') })
  const assertBoth = (entries, modules) => {
    for (const artifact of [readBundle(join(cwd, 'out.br')), readLockfile(join(cwd, 'stasis.lock.json'))]) {
      t.assert.deepStrictEqual([...artifact.entries].toSorted(), entries)
      t.assert.deepStrictEqual([...artifact.modules.keys()].toSorted(), modules)
    }
  }
  await bundleQuietly(options)
  const written = read()
  // Rooted at `top`, out of the files of `top/npm`.
  assertBoth(['npm/index.js'], ['npm', 'npm/node_modules/reg'])

  // Run again with --add, the stasis.lock.json in `top/npm` roots it there: its records would be
  // keyed `node_modules/reg`, the existing ones `npm/node_modules/reg`, and none held to another.
  await t.assert.rejects(() => bundleQuietly({ ...options, add: true }), otherRoot('the bundle at out.br'))
  t.assert.deepStrictEqual(read(), written, 'nothing is written on refusal')

  // Rebuilt without --add (in replace: the lockfile there, frozen by default, is of the other root), both are rooted
  // at `top/npm`, and --add adds to them there.
  await bundleQuietly({ ...options, env: { ...process.env, EXODUS_STASIS_LOCK: 'replace' } })
  await bundleQuietly({ ...options, entries: ['other.js'], add: true })
  assertBoth(['index.js', 'other.js'], ['.', 'node_modules/reg'])
}))

test('bundleCommand --add refuses to replace a lockfile rooted above the root it gives the build, its bundle there', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  // The bundle by default at the root, `top`; the lockfile in `top/npm`.
  const options = { cwd, entries: ['index.js'], lockfile: 'stasis.lock.json' }
  await bundleQuietly(options)
  const lockPath = join(cwd, 'stasis.lock.json')
  const lock = readFileSync(lockPath, 'utf8')
  t.assert.ok(existsSync(join(tmp, 'top', 'stasis.code.br')))
  t.assert.deepStrictEqual([...readLockfile(lockPath).entries], ['npm/index.js'])

  // Rooted at `top/npm` by that lockfile, --add would write its bundle there, with none to add to,
  // and its lockfile over the one of the bundle at `top`.
  await t.assert.rejects(() => bundleQuietly({ ...options, add: true }), otherRoot('the lockfile at stasis.lock.json'))
  t.assert.equal(readFileSync(lockPath, 'utf8'), lock, 'the lockfile is kept')
  t.assert.ok(!existsSync(join(cwd, 'stasis.code.br')), 'no bundle is written apart')
}))

test('bundleCommand warns where it writes a stasis file in a package below its root, which roots stasis there', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  const files = ['stasis.code.br', 'stasis.lock.json']
  const rootings = async (options) => (await bundleQuietly({ cwd, entries: ['index.js'], ...options })).warnings.filter((warning) => warning.includes(' roots stasis run '))
  // Rooted at `top`, both written in `top/npm`, which each roots in turn.
  t.assert.deepStrictEqual(await rootings({ output: 'stasis.code.br', lockfile: 'stasis.lock.json' }), files.map((file) => `[stasis] ${file} roots stasis run and stasis bundle in the package at ., but its paths are relative to ..: write it at ../${file}`))
  // Written at the root, they root nothing else.
  for (const file of files) rmSync(join(cwd, file))
  t.assert.deepStrictEqual(await rootings({ lockfile: '../stasis.lock.json' }), [])
}))

// --- --lockfile-only: the companion lockfile alone, no bundle ---

cliTest('CLI: bundle --lockfile-only writes the lockfile alone, the one --lockfile writes beside the bundle', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'lockfile-only', version: '1.0.0', type: 'module' },
    'src/a.js': "import { S } from './shared.js'\nexport const A = S\n",
    'src/shared.js': 'export const S = 1\n',
  })
  const bundled = async (...args) => {
    const r = await runCli(['bundle', ...args, 'src/a.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, r.stderr)
    return r.stderr
  }
  const only = join(tmp, 'locks', 'only.lock.json')
  t.assert.equal(await bundled('--lockfile=locks/only.lock.json', '--lockfile-only'), '[stasis] Locked 2 files in 1 package from src to locks/only.lock.json\n')
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')), 'no bundle written')
  t.assert.deepStrictEqual(Object.keys(readLockfile(only).modules.get('.').files).toSorted(), ['src/a.js', 'src/shared.js'])
  await bundled('--lockfile=beside.lock.json')
  t.assert.ok(existsSync(join(tmp, 'stasis.code.br')))
  t.assert.equal(readFileSync(only, 'utf8'), readFileSync(join(tmp, 'beside.lock.json'), 'utf8'))
}))

// --- `reason`: whose files a bundle's are ---

test('buildBundle --metro attributes every file to `bundle:metro`, --mainFields to `bundle`', async (t) => {
  // --metro is told apart from the other static builds: its files are what Metro would ship.
  for (const [options, consumer] of [[{ metro: true, platforms: ['ios', 'android'] }, 'bundle:metro'], [{ mainFields: ['react-native', 'browser', 'main'] }, 'bundle']]) {
    // eslint-disable-next-line no-await-in-loop -- one build per mode
    const bundle = await buildBundle({ cwd: fixturePath('resolve-fields'), entries: ['src/entry.js'], ...options })
    t.assert.deepStrictEqual(Object.keys(bundle.reason), [consumer])
    t.assert.deepStrictEqual(new Set(bundle.reason[consumer]), new Set(bundle.sources.keys()))
    if (options.metro) t.assert.ok(bundle.reason[consumer].includes('src/Button.android.js'))
  }
})

// --- --package-json: each bundled module's package.json carried too, one the scan never reached ---

const MODES = [{}, { mainFields: ['main'] }, { metro: true, platforms: ['ios'] }]
const DEP_MANIFEST = { name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }
// An app importing `dep`, and `files`.
const depProject = (tmp, files) => writeTree(tmp, {
  'package.json': { name: 'app', version: '0.0.0', type: 'module' },
  'index.js': "import { hi } from 'dep'\nexport default hi\n",
  'node_modules/dep/package.json': DEP_MANIFEST,
  'node_modules/dep/main.js': "export const hi = 'hi'\n",
  ...files,
})
const DEP_SOURCES = ['index.js', 'node_modules/dep/main.js']
const DEP_SOURCES_AND_MANIFESTS = ['index.js', 'node_modules/dep/main.js', 'node_modules/dep/package.json', 'package.json']

test('stasis bundle --package-json includes each bundled module package.json, in the lockfile too', withTmp(async (t, tmp) => {
  depProject(tmp)
  t.assert.deepStrictEqual(pathsOf(await buildBundle({ cwd: tmp, entries: ['index.js'] })), DEP_SOURCES, 'off by default')

  await bundleHere(['--package-json', '--lockfile=stasis.lock.json', '--output=out.br', 'index.js'], tmp)
  const bundle = readBundle(join(tmp, 'out.br'))
  t.assert.deepStrictEqual(pathsOf(bundle), DEP_SOURCES_AND_MANIFESTS)
  for (const path of ['node_modules/dep/package.json', 'package.json']) t.assert.equal(bundle.formats.get(path), 'json')
  t.assert.deepStrictEqual(JSON.parse(bundle.sources.get('node_modules/dep/package.json')), DEP_MANIFEST)
  // Attested, so that --bundle=load --lock=frozen takes it.
  t.assert.deepStrictEqual(Object.keys(readLockfile(join(tmp, 'stasis.lock.json')).modules.get('node_modules/dep').files).toSorted(), ['main.js', 'package.json'])
}))

test('buildBundle (plain JS) packageJSON is idempotent with an already-reached package.json', withTmp(async (t, tmp) => {
  depProject(tmp, { 'index.js': "import pkg from 'dep/package.json' with { type: 'json' }\nexport default pkg\n" })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], packageJSON: true })
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', 'node_modules/dep/package.json', 'package.json'])
}))

test('buildBundle with packageJSON includes the nearest package.json of each bundled file', withTmp(async (t, tmp) => {
  // A package's `{"type":"module"}` marker (`esm/package.json`, as @noble/* ship) is the package.json Node takes its
  // files' `type` from and Metro's resolver their fields, so the Metro plugin's --fs capture carries it: --package-json
  // carries it too, for a file the build bundles (never cjs/'s), on every path.
  writeTree(tmp, {
    'package.json': { name: 'app', version: '0.0.0', type: 'module' },
    'index.js': "import { hi } from 'dep'\nimport { a } from './src/lib/a.js'\nexport default [hi, a]\n",
    'src/lib/package.json': { type: 'module' },
    'src/lib/a.js': 'export const a = 1\n',
    'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', main: 'cjs/index.js', module: 'esm/index.js', exports: { '.': { import: './esm/index.js', require: './cjs/index.js' } } },
    'node_modules/dep/esm/package.json': { type: 'module', sideEffects: false },
    'node_modules/dep/esm/index.js': "export const hi = 'hi'\n",
    'node_modules/dep/cjs/package.json': { type: 'commonjs' },
    'node_modules/dep/cjs/index.js': "exports.hi = 'hi'\n",
  })
  const sources = ['index.js', 'node_modules/dep/esm/index.js', 'src/lib/a.js']
  const manifests = ['node_modules/dep/esm/package.json', 'node_modules/dep/package.json', 'package.json', 'src/lib/package.json']
  for (const options of [{}, { mainFields: ['module', 'main'] }, { metro: true, platforms: ['ios'] }]) {
    const what = JSON.stringify(options)
    /* eslint-disable no-await-in-loop -- one build per resolution mode */
    const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON: true })
    t.assert.deepStrictEqual(pathsOf(bundle), [...sources, ...manifests].toSorted(), what)
    t.assert.equal(bundle.formats.get('node_modules/dep/esm/package.json'), 'json', what)
    t.assert.deepStrictEqual(pathsOf(await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })), sources, `${what}: off without packageJSON`)
    /* eslint-enable no-await-in-loop */
  }
}))

test('buildBundle with packageJSON includes the package.json of a directory a request resolves through, and no other', withTmp(async (t, tmp) => {
  // A package mapping no `exports` (react-remove-scroll-bar) serves `dep/constants` by `constants/package.json`, which
  // is above no file it picks: a resolution of the bundle's files reads it again. Not one a file beside it wins over,
  // Metro's `beside.ios.js` too.
  writeTree(tmp, {
    'package.json': { name: 'app', version: '0.0.0' },
    'index.js': "require('dep/constants')\nrequire('dep/beside')\nrequire('./lib')\n",
    'lib/package.json': { name: 'lib', main: '../build/lib.js' },
    'build/lib.js': '',
    'node_modules/dep/package.json': { name: 'dep', version: '1.0.0' },
    'node_modules/dep/constants/package.json': { main: '../dist/es5/constants.js', module: '../dist/es2015/constants.js' },
    'node_modules/dep/dist/es5/constants.js': '',
    'node_modules/dep/dist/es2015/constants.js': '',
    'node_modules/dep/beside.js': '',
    'node_modules/dep/beside.ios.js': '',
    'node_modules/dep/beside/package.json': { main: '../dist/es5/beside.js' },
    'node_modules/dep/dist/es5/beside.js': '',
    'node_modules/dep/component/package.json': { main: '../dist/es5/component.js' },
    'node_modules/dep/dist/es5/component.js': '',
  })
  for (const [options, constants, beside] of [[{}, 'es5', 'beside.js'], [{ mainFields: ['module', 'main'] }, 'es2015', 'beside.js'], [{ metro: true, platforms: ['ios'] }, 'es5', 'beside.ios.js']]) {
    const what = JSON.stringify(options)
    const sources = ['build/lib.js', 'index.js', `node_modules/dep/${beside}`, `node_modules/dep/dist/${constants}/constants.js`]
    const manifests = ['lib/package.json', 'node_modules/dep/constants/package.json', 'node_modules/dep/package.json', 'package.json']
    /* eslint-disable no-await-in-loop -- one build per resolution mode */
    t.assert.deepStrictEqual(pathsOf(await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON: true })), [...sources, ...manifests].toSorted(), what)
    t.assert.deepStrictEqual(pathsOf(await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })), sources, `${what}: off without packageJSON`)
    /* eslint-enable no-await-in-loop */
  }
}))

test('buildBundle (--metro) with packageJSON leaves out the malformed manifest of a package nothing reaches', withTmp(async (t, tmp) => {
  // A reached package's fails the build earlier, at resolution, as does a marker's above a reached file.
  depProject(tmp, { 'node_modules/unused/package.json': '{ "name": "unused", ' })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], packageJSON: true })
  t.assert.deepStrictEqual(pathsOf(bundle), DEP_SOURCES_AND_MANIFESTS)
  for (const path of ['node_modules/dep/package.json', 'package.json']) t.assert.equal(bundle.formats.get(path), 'json')
}))

// stasis.config.json's `packageJSON`, as `stasis run` takes it: the same as --package-json, for every JS build.
test('buildBundle takes packageJSON from stasis.config.json, through a State or the field resolver', withTmp(async (t, tmp) => {
  for (const [config, packageJSON, expected] of [[true, undefined, DEP_SOURCES_AND_MANIFESTS], [false, undefined, DEP_SOURCES], [false, true, DEP_SOURCES_AND_MANIFESTS]]) {
    depProject(tmp, { 'stasis.config.json': { packageJSON: config } })
    for (const options of MODES) {
      // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
      t.assert.deepStrictEqual(pathsOf(await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON })), expected, JSON.stringify({ config, packageJSON, ...options }))
    }
  }
}))

test('stasis bundle takes packageJSON from stasis.config.json, for its entries\' builds too', withTmp(async (t, tmp) => {
  for (const config of [{ packageJSON: true }, { packageJSON: true, entries: { 'index.js': { mainFields: 'main' } } }]) {
    depProject(tmp, { 'stasis.config.json': config })
    await bundleHere(['--output=out.br', 'index.js'], tmp) // eslint-disable-line no-await-in-loop -- each build reads the stasis.config.json just written
    t.assert.deepStrictEqual(pathsOf(readBundle(join(tmp, 'out.br'))), DEP_SOURCES_AND_MANIFESTS, JSON.stringify(config))
  }
}))

test('buildBundle refuses a packageJSON in stasis.config.json that is no boolean, and leaves one be for non-JS entries', withTmp(async (t, tmp) => {
  depProject(tmp, { 'stasis.config.json': { packageJSON: 'yes' }, 'run.sh': '#!/bin/sh\necho hi\n' })
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.js'] }), /packageJSON must be a boolean/)
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'] }), { message: 'buildBundle: stasis.config.json sets packageJSON "yes", which must be true or false' })
  writeJson(join(tmp, 'stasis.config.json'), { packageJSON: true })
  t.assert.deepStrictEqual(pathsOf(await buildBundle({ cwd: tmp, entries: ['run.sh'] })), ['run.sh'])
}))

runCliTests()
