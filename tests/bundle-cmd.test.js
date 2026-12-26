import { test } from 'node:test'
import { cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { buildBashBundle, buildBundle, buildRustBundle, bundleCommand, outermostDir } from '../stasis/src/cmd/bundle.js'
import { importTarget, jsProject } from './bundle-cmd.helper.js'
import { fixturePath, repoPath, writeTree } from './files.helper.js'
import { cleanEnv, cliTest, runCli, runCliTests, spawnNode } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

const fixtures = fixturePath('solidity-bundle')
const bashFixtures = fixturePath('bash-bundle')
const rustFixtures = fixturePath('rust-bundle')
const phpFixtures = fixturePath('php-bundle')
const conditionsFixture = fixturePath('bundle-conditions')
const fieldsFixture = fixturePath('resolve-fields')
const contextMissFixture = fixturePath('bundle-context-miss')
const contextDivergeFixture = fixturePath('bundle-context-diverge')
const contextOutsideFixture = fixturePath('bundle-context-outside')

test('outermostDir returns the longest common parent directory, relative to cwd', (t) => {
  const cwd = '/cwd'
  t.assert.equal(outermostDir(['src/A.sol', 'src/B.sol'], cwd), 'src')
  t.assert.equal(outermostDir(['src/a/A.sol', 'src/a/b/B.sol'], cwd), 'src/a')
  t.assert.equal(outermostDir(['src/A.sol', 'lib/B.sol'], cwd), '.')
  t.assert.equal(outermostDir(['A.sol', 'B.sol'], cwd), '.')
  t.assert.equal(outermostDir(['src/A.sol'], cwd), 'src')
  t.assert.equal(outermostDir([], cwd), '.')
})

test('outermostDir handles paths that escape cwd (e.g. via a remapping with ../)', (t) => {
  // src/A.sol stays inside cwd; ../deps/B.sol goes one level above cwd.
  // Their common ancestor is one level above cwd → ".." relative to cwd.
  t.assert.equal(outermostDir(['src/A.sol', '../deps/B.sol'], '/cwd'), '..')
  // Two files both above cwd at distinct grandparents → fall back to '/'.
  t.assert.equal(outermostDir(['../../A.sol', '../../B.sol'], '/cwd/sub'), '../..')
  // Single file above cwd: outermost is that file's directory.
  t.assert.equal(outermostDir(['../deps/B.sol'], '/cwd'), '../deps')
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
  t.assert.deepStrictEqual([...(await buildBashBundle({ cwd: tmp, entries: ['run.sh'] })).sources.keys()].toSorted(), ['run.sh', 'sub/lib.sh'])
  t.assert.deepStrictEqual([...(await buildRustBundle({ cwd: tmp, entries: ['src/main.rs'] })).sources.keys()].toSorted(), ['src/a.rs', 'src/main.rs'])
}))

test('bundleCommand writes a brotli-compressed stasis Bundle that round-trips through Bundle.parse', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  const buf = readFileSync(outPath)
  // First byte of plain JSON is '{' (0x7b); brotli output must not start with that.
  t.assert.notEqual(buf[0], 0x7b)
  const text = brotliDecompressSync(buf).toString('utf8')
  const parsed = Bundle.parse(text)
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol'],
  )
  t.assert.equal(parsed.imports.get('solidity').get('src/A.sol').get('./B.sol'), 'src/B.sol')
}))

test('bundleCommand creates intermediate directories for the output path', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'nested', 'deeper', 'out.stasis.code.br')
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  const text = brotliDecompressSync(readFileSync(outPath)).toString('utf8')
  t.assert.ok(text.includes('"src/A.sol"'))
}))

test('bundleCommand does not write the output file when bundling fails on unresolved imports', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await t.assert.rejects(
    () => bundleCommand({ cwd: join(fixtures, 'missing'), entries: ['src/A.sol'], output: outPath }),
    /Solidity bundle has unresolved imports/,
  )
  t.assert.ok(!existsSync(outPath), 'no output should be written when bundling fails')
}))

// CLI integration

cliTest('CLI: bundle with no files prints usage', async (t) => {
  const r = await runCli(['bundle'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Nothing to bundle/)
})

cliTest('CLI: bundle rejects an arg with an unsupported extension', async (t) => {
  const r = await runCli(['bundle', 'foo.txt'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /bundle entries must all be \.sol/)
})

cliTest('CLI: bundle rejects mixing .sol and .php entries', async (t) => {
  const r = await runCli(['bundle', 'a.sol', 'b.php'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /bundle entries must all be \.sol/)
})

cliTest('CLI: bundle rejects --mapping when entries are JS', async (t) => {
  const r = await runCli(['bundle', '--mapping=remappings.txt', 'a.js'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--mapping is only valid for \.sol bundles/)
})

cliTest('CLI: bundle rejects --scope when entries are .sol', async (t) => {
  const r = await runCli(['bundle', '--scope=full', 'a.sol'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--scope is only valid for JS bundles/)
})

cliTest('CLI: bundle exits non-zero and writes no output when there are unresolved imports', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.sol'], { cwd: join(fixtures, 'missing') })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Solidity bundle has unresolved imports/)
  t.assert.match(r.stderr, /@missing\/Nope\.sol/)
  t.assert.ok(!existsSync(outPath), 'output file must not be written when bundling fails')
}))

cliTest('CLI: bundle writes a brotli-compressed Bundle to stasis.code.br by default when no -o is given', withTmp(async (t, tmp) => {
  // Copy the fixture into a temp dir so the default-named artifact lands there
  // (and never pollutes the repo's fixtures).
  cpSync(join(fixtures, 'basic'), tmp, { recursive: true })
  const r = await runCli(['bundle', 'src/A.sol'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const buf = readFileSync(join(tmp, 'stasis.code.br'))
  t.assert.notEqual(buf[0], 0x7b, 'output must be brotli, not JSON')
  const parsed = Bundle.parse(brotliDecompressSync(buf).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol'],
  )
}))

cliTest('CLI: bundle writes a brotli-compressed Bundle to stdout with --output=-', async (t) => {
  // Capture stdout as binary: no `encoding`, so it is a Buffer.
  // --output=- writes nothing to disk, so running in the read-only fixture is safe.
  const r = await runCli(['bundle', '--output=-', 'src/A.sol'], { cwd: join(fixtures, 'basic'), encoding: 'buffer' })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr.toString('utf8')}`)
  t.assert.notEqual(r.stdout[0], 0x7b, 'stdout must be brotli, not JSON')
  t.assert.ok(!existsSync(join(fixtures, 'basic', 'stasis.code.br')), '--output=- must not write a file')
  const parsed = Bundle.parse(brotliDecompressSync(r.stdout).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol'],
  )
})

cliTest('CLI: bundle -o writes a brotli-compressed Bundle to the given path', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.sol'], { cwd: join(fixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const buf = readFileSync(outPath)
  t.assert.notEqual(buf[0], 0x7b)
  const parsed = Bundle.parse(brotliDecompressSync(buf).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.sol'])
}))

cliTest('CLI: bundle prints a summary line to stderr with the file count, outermost dir, and destination', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.sol'], { cwd: join(fixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, new RegExp(`\\[stasis\\] Bundled 2 files in 1 package from src to ${outPath.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'))
}))

cliTest('CLI: bundle summary names stasis.code.br as the destination when no -o is given', withTmp(async (t, tmp) => {
  cpSync(join(fixtures, 'basic'), tmp, { recursive: true })
  const r = await runCli(['bundle', 'src/A.sol'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Bundled 2 files in 1 package from src to stasis\.code\.br/)
}))

cliTest('CLI: bundle summary falls back to <stdout> with --output=-', async (t) => {
  const r = await runCli(['bundle', '--output=-', 'src/A.sol'], { cwd: join(fixtures, 'basic'), encoding: 'buffer' })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr.toString('utf8')}`)
  t.assert.match(r.stderr.toString('utf8'), /\[stasis\] Bundled 2 files in 1 package from src to <stdout>/)
})

cliTest('CLI: bundle summary shows "." as outermost dir when files share no common parent', withTmp(async (t, tmp) => {
  // with-remappings-txt has files under both src/ and lib/, so the common parent is "."
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(
    ['bundle', '--mapping=remappings.txt', '-o', outPath, 'src/A.sol'],
    { cwd: join(fixtures, 'with-remappings-txt') },
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Bundled 2 files in 1 package from \. to /)
}))

cliTest('CLI: bundle summary counts files across workspace AND node_modules buckets', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(
    ['bundle', '--mapping=remappings.txt', '-o', outPath, 'src/A.sol'],
    { cwd: join(fixtures, 'with-node-modules') },
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  // 3 files total: src/A.sol + node_modules/foo/X.sol + node_modules/@oz/contracts/utils/Math.sol
  // Outermost shared parent is the project root ".".
  t.assert.match(r.stderr, /\[stasis\] Bundled 3 files in 3 packages from \. to /)
}))

cliTest('CLI: bundle accepts multiple .sol entries', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(
    ['bundle', '-o', outPath, 'src/A.sol', 'src/B.sol'],
    { cwd: join(fixtures, 'shared') },
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries].toSorted(), ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol', 'src/Shared.sol'],
  )
}))

// --- Regression: JS bundle correctness fixes ---
const cjsFixture = fixturePath('cli-run-cjs')

// Regression: `stasis bundle` for JS used to construct State with bundle='add',
// which made the State constructor MERGE any pre-existing stasis.code.br on
// disk. The merged-in formats/imports entries leaked into the new bundle,
// silently attributing the previous build's files and edges to the new one.
// Fix: build with bundle='replace' to skip the on-disk merge entirely.
cliTest('CLI: bundle (JS) does not inherit stale formats/imports from a pre-existing stasis.code.br', withTmp(async (t, tmp) => {
  // Set up a tiny scope=full fixture so we can build two distinct bundles in the
  // same directory and observe the second's contents.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'stale-test', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  const srcDir = join(tmp, 'src')
  mkdtempSync(srcDir + '_') // ensure mkdir helper works
  rmSync(srcDir + '_', { recursive: true, force: true })
  writeFileSync(join(tmp, 'seed.js'), "import './seedlib.js'\n")
  writeFileSync(join(tmp, 'seedlib.js'), 'export const x = 1\n')
  writeFileSync(join(tmp, 'entry.js'), 'export const y = 2\n')

  // First bundle: writes stasis.code.br with seed.js + seedlib.js.
  const bundlePath = join(tmp, 'stasis.code.br')
  const r1 = await runCli(['bundle', `--output=${bundlePath}`, 'seed.js'], { cwd: tmp })
  t.assert.equal(r1.status, 0, `first bundle stderr: ${r1.stderr}`)

  // Second bundle: same dir, different entry (entry.js, no seedlib dependency).
  const r2 = await runCli(['bundle', `--output=${bundlePath}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r2.status, 0, `second bundle stderr: ${r2.stderr}`)

  const decoded = JSON.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf-8'))
  t.assert.deepStrictEqual([...decoded.entries].toSorted(), ['entry.js'],
    'second bundle must not carry the first bundle\'s entries')
  // formats and imports must NOT mention seed.js / seedlib.js
  t.assert.ok(!Object.keys(decoded.formats).includes('seed.js'),
    `stale formats leaked: ${Object.keys(decoded.formats).join(', ')}`)
  t.assert.ok(!Object.keys(decoded.formats).includes('seedlib.js'),
    `stale formats leaked: ${Object.keys(decoded.formats).join(', ')}`)
  for (const byParent of Object.values(decoded.imports)) {
    t.assert.ok(!Object.keys(byParent).includes('seed.js'),
      `stale imports leaked: ${Object.keys(byParent).join(', ')}`)
  }
}))

// Regression: passing `--scope=full` to `stasis bundle` against a project
// whose stasis.config.json said `{"scope":"node_modules"}` used to be SILENTLY
// IGNORED. Config.loadConfig overwrote the constructor option but only
// asserted env-vs-file conflicts. Fix: also assert constructor-option-vs-file
// conflict (symmetric with the env check).
cliTest('CLI: bundle --scope conflicting with stasis.config.json errors instead of silently winning', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'scope-test', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'node_modules' }))
  writeFileSync(join(tmp, 'entry.js'), 'console.log(1)\n')

  const r = await runCli(['bundle', '--scope=full', '--output=snap.br', 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'should error on --scope vs config disagreement')
  t.assert.match(r.stderr, /Flags\/env can not override stasis\.config\.json|node_modules.*full|full.*node_modules/,
    `expected conflict error in stderr, got: ${r.stderr}`)
}))

// stasis.config.json can pin the lockfile frozen, which holds the build to the stasis.lock.json
// there, so one without it is refused; a bundle mode is no config key at all.
test('buildBundle (JS) refuses a stasis.config.json that pins lock = frozen with no lockfile, one that sets another lock, and one that sets bundle', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'pinned', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'entry.js'), 'console.log(1)\n')
  const build = () => buildBundle({ cwd: tmp, env: cleanEnv, entries: ['entry.js'] })
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ lock: 'frozen' }))
  await t.assert.rejects(build, /^Error: stasis\.lock\.json isn't there, and lock = frozen holds the build to it$/u)
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ lock: 'add' }))
  await t.assert.rejects(build, /stasis\.config\.json: lock can only be 'frozen'/)
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ bundle: 'add' }))
  await t.assert.rejects(build, /stasis\.config\.json: bundle can not be set here/)
}))

// --- Conditions-aware JS bundling (`--conditions`) ---
//
// `--conditions` adds resolution conditions on top of the base set Node always
// asserts, so a package whose `exports` gate on them resolves to a different file
// -- and a different file lands in the bundle. The bundle-conditions fixture's
// `rnpkg` exports { react-native, browser, default }; with no extra conditions the
// scan falls through to `default`, matching plain Node. (Conditions alone don't
// honour legacy package mainFields or platform-specific file suffixes.)
const rnpkgFiles = (bundle) => [...bundle.sources.keys()].filter((f) => f.includes('rnpkg'))

test('buildBundle (JS) follows the default exports branch when no conditions are given', async (t) => {
  const bundle = await buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'] })
  t.assert.deepStrictEqual(rnpkgFiles(bundle), ['node_modules/rnpkg/default.js'],
    'no extra conditions -> resolves like plain Node (default branch)')
})

test('buildBundle (JS) follows the react-native exports branch under conditions=[react-native]', async (t) => {
  const bundle = await buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'], conditions: ['react-native'] })
  t.assert.deepStrictEqual(rnpkgFiles(bundle), ['node_modules/rnpkg/rn.js'],
    'the react-native condition selects the react-native export, not default')
})

test('buildBundle (JS) follows the browser exports branch under conditions=[browser]', async (t) => {
  const bundle = await buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'], conditions: ['browser'] })
  t.assert.deepStrictEqual(rnpkgFiles(bundle), ['node_modules/rnpkg/browser.js'])
})

test('buildBundle rejects conditions for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], conditions: ['react-native'] }),
    /--conditions is only valid for JS bundles/,
  )
})

// An app requiring a dev tool behind __DEV__, and a package picking its build by NODE_ENV, as React's does.
const writeDefineProject = (dir) => {
  const files = {
    'package.json': { name: 'app', version: '1.0.0' },
    'index.js': "if (__DEV__) require('devtool')\nmodule.exports = require('lib')\n",
    'node_modules/devtool/package.json': { name: 'devtool', version: '1.0.0' },
    'node_modules/devtool/index.js': "module.exports = require('./inspector.js')\n",
    'node_modules/devtool/inspector.js': 'module.exports = 1\n',
    'node_modules/lib/package.json': { name: 'lib', version: '2.0.0' },
    'node_modules/lib/index.js': "if (process.env.NODE_ENV === 'production') module.exports = require('./lib.production.js')\nelse module.exports = require('./lib.development.js')\n",
    'node_modules/lib/lib.production.js': 'module.exports = 1\n',
    'node_modules/lib/lib.development.js': 'module.exports = 2\n',
  }
  writeTree(dir, files)
}

test('buildBundle (JS) define leaves out what only the branches it keeps from running import, under Node and --metro, which defines the release build\'s by default', withTmp(async (t, tmp) => {
  writeDefineProject(tmp)
  const files = async (options) => [...(await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys()].toSorted()
  const release = { __DEV__: false, 'process.env.NODE_ENV': 'production' }
  const releaseFiles = ['index.js', 'node_modules/lib/index.js', 'node_modules/lib/lib.production.js']
  t.assert.deepStrictEqual(await files({ define: release }), releaseFiles)
  t.assert.deepStrictEqual(await files({ define: release, metro: true, platforms: ['ios', 'android'] }), releaseFiles)
  // --metro defines both as Metro's release build does; a name given takes its own value, the other the default.
  t.assert.deepStrictEqual(await files({ metro: true, platforms: ['ios', 'android'] }), releaseFiles)
  t.assert.deepStrictEqual(await files({ metro: true, platforms: ['ios'], define: { __DEV__: true } }),
    ['index.js', 'node_modules/devtool/index.js', 'node_modules/devtool/inspector.js', 'node_modules/lib/index.js', 'node_modules/lib/lib.production.js'])
  t.assert.deepStrictEqual(await files({ metro: true, platforms: ['ios'], define: { 'process.env.NODE_ENV': 'development' } }),
    ['index.js', 'node_modules/lib/index.js', 'node_modules/lib/lib.development.js'])
  t.assert.deepStrictEqual(await files({ define: release, mainFields: ['browser', 'main'] }), releaseFiles)
  t.assert.deepStrictEqual(await files({ define: { __DEV__: true, 'process.env.NODE_ENV': 'development' } }),
    ['index.js', 'node_modules/devtool/index.js', 'node_modules/devtool/inspector.js', 'node_modules/lib/index.js', 'node_modules/lib/lib.development.js'])
  // Without a define, every branch's imports are bundled.
  t.assert.equal((await files({})).length, 6)
}))

test('buildBundle rejects define for non-JS entries, and a define it can\'t fold', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], define: { __DEV__: false } }),
    /^Error: buildBundle: --define is only valid for JS bundles$/,
  )
  await t.assert.rejects(
    () => buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'], define: { __DEV__: [false] } }),
    /^Error: buildBundle: --define's value for __DEV__ must be a string, number, boolean or null, not \[false\]$/,
  )
})

cliTest('CLI: bundle --conditions selects the matching exports branch', withTmp(async (t, tmp) => {
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', '--conditions=react-native,browser', `--output=${out}`, 'src/entry.js'], { cwd: conditionsFixture })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  const files = [...parsed.sources.keys()].filter((f) => f.includes('rnpkg'))
  // react-native is listed before browser in rnpkg's exports, so it wins.
  t.assert.deepStrictEqual(files, ['node_modules/rnpkg/rn.js'])
}))

cliTest('CLI: bundle without --conditions resolves like plain Node (default branch)', withTmp(async (t, tmp) => {
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', `--output=${out}`, 'src/entry.js'], { cwd: conditionsFixture })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  const files = [...parsed.sources.keys()].filter((f) => f.includes('rnpkg'))
  t.assert.deepStrictEqual(files, ['node_modules/rnpkg/default.js'])
}))

cliTest('CLI: bundle rejects --conditions for .sol entries', async (t) => {
  const r = await runCli(['bundle', '--conditions=react-native', 'a.sol'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--conditions is only valid for JS bundles/)
})

cliTest('CLI: bundle rejects an empty --conditions value', async (t) => {
  const r = await runCli(['bundle', '--conditions=', 'src/entry.js'], { cwd: conditionsFixture })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--conditions must list at least one condition name/)
})

cliTest('CLI: a --conditions bundle round-trips through --bundle=load with the selected file', withTmp(async (t, tmp) => {
  // Build under react-native, then delete the branches it did NOT select; the bundle
  // must still load and run from its own bytes. This is exactly the wildcard-`*` keying
  // guarantee -- plain node at load never passes the react-native condition, so load
  // depends on getImport's `*` fallback resolving to the conditions-selected file.
  cpSync(conditionsFixture, tmp, { recursive: true })
  const bundlePath = join(tmp, 'stasis.code.br')
  const build = await runCli(['bundle', '--conditions=react-native', `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  rmSync(join(tmp, 'node_modules', 'rnpkg', 'default.js'))
  rmSync(join(tmp, 'node_modules', 'rnpkg', 'browser.js'))
  const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'RN\n')
}))

cliTest('CLI: bundle --conditions --lockfile attests the conditions-selected resolution', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'snap.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--conditions=react-native', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: conditionsFixture })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  // The companion lockfile records the react-native target, not the default branch.
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  t.assert.equal(lock.imports['*']['src/entry.js'].rnpkg, 'node_modules/rnpkg/rn.js')
}))

cliTest('CLI: a specifier one context resolves and the other fails misses there under --bundle=load, bundled or captured', withTmp(async (t, tmp) => {
  // An `exports` map with a `require` branch alone (or an `import` branch alone): Node serves the
  // one context and fails the other. The edge is kept under the resolving context's conditions,
  // which --bundle=load serves no lookup of the other context, so the miss replays.
  const node = async (entry) => spawnNode([entry], { cwd: contextMissFixture })
  t.assert.equal((await node('src/reqonly.js')).stdout, 'cjs\nimport failed ERR_PACKAGE_PATH_NOT_EXPORTED\n')
  t.assert.equal((await node('src/imponly.js')).stdout, 'require failed ERR_PACKAGE_PATH_NOT_EXPORTED\nimport ok esm\n')

  // Built in place (--output in tmp), loaded where the fixture's node_modules isn't, so nothing
  // comes from disk.
  const app = join(tmp, 'app')
  cpSync(contextMissFixture, app, { recursive: true, filter: (src) => basename(src) !== 'node_modules' })
  const load = async (entry, bundleFile) => runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${bundleFile}`, entry], { cwd: app })
  const bundled = async (name, key, target) => {
    const out = join(tmp, `${name}.br`)
    const build = await runCli(['bundle', `--output=${out}`, `src/${name}.js`], { cwd: contextMissFixture })
    t.assert.equal(build.status, 0, build.stderr)
    t.assert.ok(build.stderr.includes(`${name} from src/${name}.js (ERR_PACKAGE_PATH_NOT_EXPORTED)`), build.stderr)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
    t.assert.deepStrictEqual([...bundle.imports.keys()], [key])
    t.assert.equal(bundle.imports.get(key).get(`src/${name}.js`).get(name), target)
    return load(`src/${name}.js`, out)
  }
  const req = await bundled('reqonly', 'require, node, node-addons, module-sync', 'node_modules/reqonly/cjs.js')
  t.assert.equal(req.status, 0, req.stderr)
  t.assert.equal(req.stdout, 'cjs\nimport failed ERR_MODULE_NOT_FOUND\n')
  const imp = await bundled('imponly', 'node, import, module-sync, node-addons', 'node_modules/imponly/esm.mjs')
  t.assert.equal(imp.status, 0, imp.stderr)
  // The CJS shim defers the miss to Node's resolver (MODULE_NOT_FOUND), or, where the resolve hook
  // sees the require() first (Node 24.22), getImport fails it (ERR_MODULE_NOT_FOUND).
  t.assert.match(imp.stdout, /^require failed (ERR_)?MODULE_NOT_FOUND\nimport ok esm\n$/)

  // A `stasis run` capture records the require() alone, under its conditions, and replays the miss too.
  const full = join(tmp, 'full')
  cpSync(contextMissFixture, full, { recursive: true })
  const captured = join(tmp, 'captured.br')
  const capture = await runCli(['run', '--lock=none', '--bundle=add', `--bundle-file=${captured}`, 'src/reqonly.js'], { cwd: full })
  t.assert.equal(capture.status, 0, capture.stderr)
  const replay = await load('src/reqonly.js', captured)
  t.assert.equal(replay.status, 0, replay.stderr)
  t.assert.equal(replay.stdout, 'cjs\nimport failed ERR_MODULE_NOT_FOUND\n')
}))

cliTest('CLI: --bundle=load serves each context its own target of a divergent edge, from the bundle alone', withTmp(async (t, tmp) => {
  // dual's `exports` has a require() and an import target (and a `custom` pair), each keyed under
  // its context's conditions. A lookup missing those keys -- the CJS shim's, which names none, or
  // plain node's against a --conditions build -- takes the one of its own context.
  // Loaded where the fixture's node_modules isn't, so nothing comes from disk.
  const app = join(tmp, 'app')
  cpSync(contextDivergeFixture, app, { recursive: true, filter: (src) => basename(src) !== 'node_modules' })
  const roundTrip = async (name, conditions, expected) => {
    const node = await spawnNode([...conditions, 'src/entry.js'], { cwd: contextDivergeFixture })
    t.assert.equal(node.stdout, expected)
    const out = join(tmp, `${name}.br`)
    const build = await runCli(['bundle', ...conditions, `--output=${out}`, 'src/entry.js'], { cwd: contextDivergeFixture })
    t.assert.equal(build.status, 0, build.stderr)
    const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${out}`, 'src/entry.js'], { cwd: app })
    t.assert.equal(load.status, 0, load.stderr)
    t.assert.equal(load.stdout, expected)
  }
  await roundTrip('plain', [], 'require cjs\nimport esm\n')
  await roundTrip('custom', ['--conditions=custom'], 'require custom cjs\nimport custom esm\n')
}))

// --- Flow-stripping JS bundling (`--flow`) ---
//
// oxc parses JS/TS but not Flow, so a Flow-annotated source fails to parse and its import edges
// vanish from the graph. `--flow` runs stasis's own flow-remove-types over each JS-family
// source *before* oxc, blanking Flow syntax to whitespace so the real graph resolves. Only the
// parse input is rewritten -- the bundle stores the pristine on-disk source.
const writeFlowProject = (dir) => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'flow-app', version: '1.2.3', type: 'module' }))
  writeFileSync(join(dir, 'entry.js'),
    '// @flow\n' +
    'import type { T } from "./types.js"\n' +
    'import { dep } from "./dep.js"\n' +
    'function f(x: number): string { return String(x) }\n' +
    'export const v: string = f(dep)\n')
  writeFileSync(join(dir, 'dep.js'), 'export const dep = 1\n')
  writeFileSync(join(dir, 'types.js'), 'export const T = 1\n')
}

test('buildBundle (JS) --flow resolves the Flow import graph and stores the pristine source', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.js'], flow: true })
  // The value import is walked; the type-only import is erased (never loaded at runtime).
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.js', 'entry.js'])
  t.assert.ok(!bundle.sources.has('types.js'), 'the Flow type-only import must not be bundled')
  t.assert.equal(bundle.imports.get('*').get('entry.js').get('./dep.js'), 'dep.js')
  // Attestation covers the real bytes: the stored source keeps its Flow annotations verbatim.
  t.assert.equal(bundle.sources.get('entry.js'), readFileSync(join(tmp, 'entry.js'), 'utf8'))
  t.assert.match(bundle.sources.get('entry.js'), /export const v: string = f\(dep\)/)
}))

test('buildBundle (JS) without --flow fails closed on an unparseable Flow entry', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['entry.js'] }),
    /would be broken at load time|parse error/,
  )
}))

test('buildBundle rejects --flow for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], flow: true }),
    /--flow is only valid for JS bundles/,
  )
})

cliTest('CLI: bundle --flow strips Flow types so a Flow-typed entry bundles', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', '--flow', `--output=${out}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['dep.js', 'entry.js'])
  // Stored source is the original Flow bytes, not the whitespace-blanked parse input.
  t.assert.equal(parsed.sources.get('entry.js'), readFileSync(join(tmp, 'entry.js'), 'utf8'))
}))

cliTest('CLI: bundle without --flow reports the Flow entry as broken at load time', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', `--output=${out}`, 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /broken at load time/)
}))

cliTest('CLI: bundle --flow combines with --lockfile, attesting the Flow import graph', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const out = join(tmp, 'snap.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--flow', `--lockfile=${lockPath}`, `--output=${out}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  t.assert.equal(lock.imports['*']['entry.js']['./dep.js'], 'dep.js')
  // The Flow type-only import is erased, so it never becomes an attested edge.
  t.assert.ok(!('./types.js' in lock.imports['*']['entry.js']), 'the type-only import is not attested')
}))

cliTest('CLI: bundle rejects --flow for .sol entries', async (t) => {
  const r = await runCli(['bundle', '--flow', 'a.sol'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--flow is only valid for JS bundles/)
})

test('buildBundle --flow threads through the legacy-field resolver (--mainFields path)', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.js'], mainFields: ['browser', 'main'], flow: true })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.js', 'entry.js'])
  t.assert.equal(bundle.sources.get('entry.js'), readFileSync(join(tmp, 'entry.js'), 'utf8'))
}))

cliTest('CLI: bundle --flow --jsx bundles React-Native-style Flow+JSX source', withTmp(async (t, tmp) => {
  // The motivating case: RN source is both Flow-typed and uses JSX-in-.js. flow-remove-types
  // strips the Flow annotations while leaving the JSX intact, then oxc parses it under --jsx.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.js'),
    '// @flow\n' +
    'import { Dep } from "./dep.js"\n' +
    'type Props = { n: number }\n' +
    'export function App(props: Props): React$Node { return <Dep count={props.n}><span>{props.n}</span></Dep> }\n')
  writeFileSync(join(tmp, 'dep.js'), 'export const Dep = () => null\n')
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', '--flow', '--jsx', `--output=${out}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['dep.js', 'entry.js'])
  // The stored source keeps both the Flow annotation and the JSX verbatim.
  t.assert.match(parsed.sources.get('entry.js'), /React\$Node/)
  t.assert.match(parsed.sources.get('entry.js'), /<Dep count=/)
}))

cliTest('CLI: bundle --flow alone still fails on JSX (JSX needs --jsx too)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.js'),
    '// @flow\nexport function App(): React$Node { return <span>hi</span> }\n')
  const r = await runCli(['bundle', '--flow', `--output=${join(tmp, 'snap.br')}`, 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /broken at load time/)
}))

cliTest('CLI: a package importing its own name through its exports bundles and loads, to an unbuilt output\'s source and under --mainFields', withTmp(async (t, tmp) => {
  // Its exports name tsc's outputs, which aren't built: --typescript, implied, maps them to sources.
  const ts = join(tmp, 'ts')
  mkdirSync(join(ts, 'src'), { recursive: true })
  writeFileSync(join(ts, 'package.json'), JSON.stringify({ name: '@s/self', version: '1.0.0', type: 'module', exports: { '.': './dist/index.js', './util': './dist/util.js' } }))
  writeFileSync(join(ts, 'tsconfig.json'), JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }))
  writeFileSync(join(ts, 'src', 'index.ts'), "import { u } from '@s/self/util'\nconsole.log('self-loaded', u + 1)\n")
  writeFileSync(join(ts, 'src', 'util.ts'), 'export const u: number = 1\n')
  // A CommonJS package, as a bundler resolving package fields takes it.
  const cjs = join(tmp, 'cjs')
  mkdirSync(cjs)
  writeFileSync(join(cjs, 'package.json'), JSON.stringify({ name: 'selfcjs', version: '1.0.0', exports: { '.': './index.js', './feature': './feature.js' } }))
  writeFileSync(join(cjs, 'index.js'), "console.log('self-loaded', require('selfcjs/feature'))\n")
  writeFileSync(join(cjs, 'feature.js'), "module.exports = 'feature'\n")
  await Promise.all([
    [ts, [], 'src/index.ts', ['src/index.ts', '@s/self/util', 'src/util.ts'], 'self-loaded 2\n'],
    [cjs, ['--mainFields=main'], 'index.js', ['index.js', 'selfcjs/feature', 'feature.js'], 'self-loaded feature\n'],
  ].map(async ([cwd, args, entry, [parent, spec, target], stdout]) => {
    const r = await runCli(['bundle', ...args, '--output=stasis.code.br', entry], { cwd })
    t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
    t.assert.equal(importTarget(Bundle.parse(brotliDecompressSync(readFileSync(join(cwd, 'stasis.code.br'))).toString('utf8')), parent, spec), target)
    const run = await runCli(['run', '--lock=none', '--bundle=load', entry], { cwd })
    t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
    t.assert.equal(run.stdout, stdout)
  }))
}))

// A workspace package a/b importing a sibling: the bundle's paths are the workspace root's.
const writeWorkspaceSubdir = (tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ws-root', private: true }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), 'packages:\n  - a/b\n  - shared\n')
  mkdirSync(join(tmp, 'shared'))
  writeFileSync(join(tmp, 'shared', 'package.json'), JSON.stringify({ name: 'shared', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'shared', 'index.js'), 'export const x = 1\n')
  mkdirSync(join(tmp, 'a', 'b', 'src'), { recursive: true })
  writeFileSync(join(tmp, 'a', 'b', 'package.json'), JSON.stringify({ name: 'b', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'a', 'b', 'src', 'index.ts'), 'import { x } from "../../../shared/index.js"\nconsole.log("ws-loaded", (x as number) + 1)\n')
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
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['a/b/src/index.ts'])
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['a/b/src/index.ts', 'shared/index.js'])
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'src/index.ts'], { cwd })
  t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
  t.assert.match(run.stdout, /ws-loaded 2/)
}))

cliTest('CLI: bundle names a stasis file below the root that roots the build out of the files it reaches', withTmp(async (t, tmp) => {
  const cwd = writeWorkspaceSubdir(tmp)
  // As an older stasis left it: a/b/stasis.code.br roots the State at a/b.
  t.assert.equal((await runCli(['bundle', '--typescript', 'src/index.ts'], { cwd })).status, 0)
  cpSync(join(tmp, 'stasis.code.br'), join(cwd, 'stasis.code.br'))
  const r = await runCli(['bundle', '--typescript', 'src/index.ts'], { cwd })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /\.\.\/\.\.\/shared\/index\.js is outside the project root at \. \(rooted there by its stasis\.code\.br, which can be removed if stale\)/)
}))

cliTest('CLI: bundle leaves out, and names, a file a lazy require() reaches above a root a stasis file pins', withTmp(async (t, tmp) => {
  // A package a/b with a stasis file of its own, its dependency lazily requiring an optional peer
  // the package manager hoisted to the workspace root above: as cosmiconfig requires typescript for
  // a .ts config, under @react-native-community/cli.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ws-root', private: true }))
  mkdirSync(join(tmp, 'node_modules', 'peer'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'peer', 'package.json'), JSON.stringify({ name: 'peer', version: '1.0.0' }))
  writeFileSync(join(tmp, 'node_modules', 'peer', 'index.js'), 'module.exports = "peer"\n')
  const cwd = join(tmp, 'a', 'b')
  mkdirSync(join(cwd, 'node_modules', 'lib'), { recursive: true })
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'b', version: '1.0.0' }))
  writeFileSync(join(cwd, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  writeFileSync(join(cwd, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }))
  writeFileSync(join(cwd, 'node_modules', 'lib', 'index.js'), "exports.load = () => require('peer')\n")
  writeFileSync(join(cwd, 'index.js'), "console.log('lib', typeof require('lib').load)\n")
  const r = await runCli(['bundle', 'index.js'], { cwd })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \. \(rooted there by its stasis\.config\.json, which can be removed if stale\); they will fall through at load time:\n {2}require peer from node_modules\/lib\/index\.js \(at \.\.\/\.\.\/node_modules\/peer\/index\.js\)/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(cwd, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'node_modules/lib/index.js'])
  t.assert.equal(bundle.imports.get('*').get('node_modules/lib/index.js'), undefined, 'no edge to the file left out')
  // It loads: nothing calls load(), so the require it would miss never runs.
  const load = await runCli(['run', '--lock=none', '--bundle=load', 'index.js'], { cwd })
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'lib function\n')
}))

cliTest('CLI: a specifier one context resolves outside the root misses there under --bundle=load', withTmp(async (t, tmp) => {
  // require() and import() take different `exports` branches, the import one linked out of the root
  // (app/): that one is left out, the require() one kept under its conditions alone, so load serves
  // import('dual') nothing rather than the require() branch's file.
  const app = join(contextOutsideFixture, 'app')
  const node = await spawnNode(['index.js'], { cwd: app })
  t.assert.equal(node.stdout, 'require inside\nimport outside\n')
  const out = join(tmp, 'out.br')
  const build = await runCli(['bundle', `--output=${out}`, 'index.js'], { cwd: app })
  t.assert.equal(build.status, 0, build.stderr)
  t.assert.match(build.stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \.; they will fall through at load time:\n {2}dynamic-import dual from index\.js \(at \.\.\/outside\/esm\.mjs\)/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.imports.keys()], ['require, node, node-addons, module-sync'])
  const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${out}`, 'index.js'], { cwd: app })
  t.assert.equal(load.status, 0, load.stderr)
  t.assert.equal(load.stdout, 'require inside\nimport failed ERR_MODULE_NOT_FOUND\n')
}))

// Regression: state.getImport used to `assert.ok(file)` on a missing edge,
// producing `code: 'ERR_ASSERTION'`. Plain Node throws `ERR_MODULE_NOT_FOUND`
// for the same failure. ESM dynamic-import callers commonly do
//   try { await import(x) } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e }
// and that guard would re-throw on the bundle's ERR_ASSERTION.
cliTest('CLI: bundle load surfaces ERR_MODULE_NOT_FOUND for dynamic import of a missing module', withTmp(async (t, tmp) => {
  cpSync(cjsFixture, tmp, { recursive: true })
  // Replace the entry with one that catches ERR_MODULE_NOT_FOUND specifically.
  const entry = join(tmp, 'src', 'entry.cjs')
  writeFileSync(entry,
    "(async () => {\n" +
    "  try { await import('not-installed') }\n" +
    "  catch (e) { console.log(JSON.stringify({ code: e.code })) }\n" +
    "})()\n",
  )

  const bundlePath = join(tmp, 'snap.br')
  // cjsFixture ships a stasis.lock.json, which attests the entry replaced: lock=ignore, so neither
  // `stasis bundle` nor `stasis run` holds it to it.
  const build = await runCli(['bundle', `--output=${bundlePath}`, 'src/entry.cjs'], { cwd: tmp, env: { EXODUS_STASIS_LOCK: 'ignore' } })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)

  // The fixture's stasis.config.json declares scope=full, which is now the CLI default
  // since ed41d6f flipped --full into the implicit default. No scope flag needed.
  const load = await runCli(
    ['run', '--lock=ignore', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.cjs'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  const printed = JSON.parse(load.stdout.trim())
  t.assert.equal(printed.code, 'ERR_MODULE_NOT_FOUND',
    `expected ERR_MODULE_NOT_FOUND, got ${printed.code} -- the previous ERR_ASSERTION re-threw out of common guards`)
}))

// --- Regression: JS bundle must fail closed on holes in the static ESM graph ---
//
// `stasis bundle file.mjs` where file.mjs is `export * from "@noble/ciphers/_arx.js"`
// and the dep can't be resolved used to warn on stderr but still exit 0 and write
// a bundle containing just file.mjs. A static ESM `import`/`export ... from` edge
// links before any user code runs, so nothing can catch the failure at load time:
// the bundle was guaranteed broken. require()/dynamic import() edges stay
// warn-only -- those failures are catchable at runtime (see the test above).

cliTest('CLI: bundle (JS) fails closed when an export-from edge cannot be resolved', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'file.mjs': 'export * from "@noble/ciphers/_arx.js"\n' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'file.mjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'must exit non-zero on an unresolved static export-from')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /unresolved export-from @noble\/ciphers\/_arx\.js from .*file\.mjs \(MODULE_NOT_FOUND\)/)
  t.assert.ok(!existsSync(outPath), 'output file must not be written when bundling fails')
}))

cliTest('CLI: bundle (JS) fails closed when a static import edge cannot be resolved', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'entry.mjs': "import './missing.mjs'\n" })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.mjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'must exit non-zero on an unresolved static import')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /unresolved import \.\/missing\.mjs from .*entry\.mjs/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle (JS) fails closed when a statically-imported module file does not parse', withTmp(async (t, tmp) => {
  // broken.mjs resolves fine (the file exists), but oxc can't parse it -- its
  // static edges are unknown, so the graph may have holes we can't enumerate.
  // oxc recovers from syntax errors instead of throwing, so this used to be
  // COMPLETELY silent (no warning at all, unlike the unresolved-edge case).
  jsProject(tmp, {
    'entry.mjs': "import './broken.mjs'\n",
    'broken.mjs': 'export const x = {\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.mjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'must exit non-zero when a statically-linked module file fails to parse')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /parse error in .*broken\.mjs/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle (JS) fails closed on a CJS file with a parse error oxc recovers from (import.meta in CJS)', withTmp(async (t, tmp) => {
  // oxc reports `import.meta` in CJS as an error and recovers an AST holding the require() calls --
  // a partial graph, never one to record: the bundle fails, naming the file.
  jsProject(tmp, {
    'entry.cjs': "require('./guard.cjs')\n",
    'guard.cjs': "const dir = import.meta.dirname\nmodule.exports = require('./extra.cjs')\n",
    'extra.cjs': 'module.exports = 1\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.cjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /parse error in .*guard\.cjs/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle (JS) fails closed on a parse error in a file reached only lazily (a require in a getter)', withTmp(async (t, tmp) => {
  // As react-native/index.js reaches each component through a getter's require(): the file is linked
  // at no load, but its edges are as unknown as an eager one's, so the bundle fails all the same.
  jsProject(tmp, {
    'index.js': "module.exports = { get View() { return require('./View.js') } }\n",
    'View.js': "import ViewNativeComponent from './ViewNativeComponent.js'\ncomponent View(ref, ...props) { return ViewNativeComponent }\nexport default View\n",
    'ViewNativeComponent.js': 'export default 1\n',
  }, { name: 'lazy', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--flow', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /parse error in View\.js/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle (JS) takes a top-level return in CJS as clean, as Node\'s module wrapper does', withTmp(async (t, tmp) => {
  // oxc parses CJS as `commonjs`, which accepts a top-level `return` (and `new.target`) like
  // Node's wrapper: no parse-error warning, every require() edge walked, and the bundle loads.
  // guard.js sits in a typeless package (re-parsed as `commonjs` after detection); early.cjs is
  // CJS by its extension.
  jsProject(tmp, {
    'entry.js': "require('./guard.js')\nrequire('./early.cjs')\nconsole.log('ok')\n",
    'guard.js': "if (!process.env.NEVER) return\nmodule.exports = require('./extra.js')\n",
    'early.cjs': "if (new.target === undefined) return\nrequire('./extra.js')\n",
    'extra.js': 'module.exports = 1\n',
  }, { name: 'cjs-return', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['early.cjs', 'entry.js', 'extra.js', 'guard.js'])
  t.assert.equal(decoded.formats['guard.js'], 'commonjs')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${outPath}`, 'entry.js'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'ok\n')
}))

cliTest('CLI: bundle (JS) tolerates a missing static import behind a dynamic import() boundary', withTmp(async (t, tmp) => {
  // The optional-adapter pattern: a statically-broken subtree entered via
  // `await import()` surfaces as the dynamic import's rejection -- catchable,
  // and plain node takes the fallback branch. Only static-ESM-only paths from
  // an entry are uncatchable; this one must warn and keep bundling.
  jsProject(tmp, {
    'entry.mjs': "let impl\ntry { impl = await import('./optional.mjs') } catch { impl = { name: 'fallback' } }\nconsole.log(impl.name)\n",
    'optional.mjs': "import 'not-installed-pkg'\nexport const name = 'optional'\n",
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.mjs'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /unresolved import\(s\); they will fall through at load time/)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['entry.mjs', 'optional.mjs'])
}))

cliTest('CLI: bundle (JS) fails closed when an edge resolves to a file a source bundle cannot carry', withTmp(async (t, tmp) => {
  // require('./tool') of an extensionless file works in plain node, but scan
  // records the edge without ever bundling the target (not a RESOLVABLE ext).
  // This used to exit 0 with NO warning at all -- the import map pointed at a
  // file with no source behind it, dead at load via state.getFile's assert.
  jsProject(tmp, {
    'entry.cjs': "require('./tool')\n",
    'tool': 'console.log("tool")\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.cjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'must exit non-zero on an edge the bundle cannot carry')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /\.\/tool from .*entry\.cjs resolves to .*tool, which a source bundle can't carry/)
  t.assert.ok(!existsSync(outPath))
}))

// --- JSX in .js source (`--jsx`) ------------------------------------------------------
//
// oxc, like tsc, only auto-enables JSX for .jsx/.tsx by extension, so JSX in a .js file (the
// React Native convention) is an "Unexpected token" parse error -- fatal for an ESM file whose
// static edges can't be enumerated from the partial parse. `--jsx` opts the .js/.cjs/.mjs family
// into JSX parsing so the scanner can walk past the JSX to the import graph.

cliTest('CLI: bundle (JS) fails closed on JSX in a .js file without --jsx', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'entry.js': "import { greet } from './greet.js'\nexport const App = () => <Text>{greet}</Text>\n", 'greet.js': "export const greet = 'hi'\n" })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'JSX in a .js file must fail closed by default (parser rejects it)')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /parse error in .*entry\.js/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle --jsx parses JSX in a .js file and walks its import graph', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'entry.js': "import { greet } from './greet.js'\nexport const App = () => <Text>{greet}</Text>\n", 'greet.js': "export const greet = 'hi'\n" })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--jsx', `--output=${outPath}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  // The JSX file parsed cleanly and the edge behind it was followed.
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['entry.js', 'greet.js'],
    'the import edge past the JSX must be discovered and bundled')
  // JSX source is stored verbatim (untransformed) -- `stasis build --loader=.js:jsx` transforms it later.
  t.assert.match(decoded.sources['.'].files['entry.js'], /<Text>\{greet\}<\/Text>/u)
}))

cliTest('CLI: bundle --jsx handles a typeless package (RN convention: no "type"), still detecting ESM', withTmp(async (t, tmp) => {
  // A React Native app's package.json usually has NO "type" field, so its .js files hit oxc's
  // `unambiguous` sourceType (declared === null) -- the primary --jsx path. It must parse the JSX
  // *and* keep detecting the ESM syntax, or the file lands in the wrong module format. (The other
  // --jsx tests all use "type": "module", exercising only the `module` sourceType branch.)
  jsProject(tmp, {
    'index.js': "import { Component } from './Component.js'\nexport const App = () => <Component />\n",
    'Component.js': "export const Component = () => <View>hi</View>\n",
  }, { name: 'rn-typeless', version: '0.0.0' }) // deliberately no "type" -> typeless package
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--jsx', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['Component.js', 'index.js'],
    'the whole JSX chain must be walked in a typeless package')
  // ESM syntax must still be detected under lang:jsx -> module format, not commonjs (a format a
  // --metro bundle doesn't record, so checked here without it).
  t.assert.equal(decoded.formats['index.js'], 'module', 'import/export syntax must resolve to module even with JSX enabled')
}))

cliTest('CLI: bundle --jsx parses JSX in a CommonJS .js file cleanly, which fails without it', withTmp(async (t, tmp) => {
  // JSX in a CJS file is a parse error without --jsx, recovered or not: the bundle fails. With --jsx
  // the file parses cleanly and the graph is walked. (Typeless package so `require`/`module.exports`
  // keeps the file CommonJS.)
  jsProject(tmp, {
    'index.js': "const { Row } = require('./Row.js')\nmodule.exports = () => <Row>hi</Row>\n",
    'Row.js': "exports.Row = () => null\n",
  }, { name: 'rn-cjs', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')

  const noJsx = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noJsx.status, 0, 'without --jsx the CJS JSX is a parse error, which fails the bundle')
  t.assert.match(noJsx.stderr, /parse error in index\.js/)

  const r = await runCli(['bundle', '--jsx', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/, '--jsx must parse the CJS JSX cleanly (no salvaged-parse warning)')
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['Row.js', 'index.js'])
  t.assert.equal(decoded.formats['index.js'], 'commonjs', 'the require/module.exports file stays CommonJS')
}))

cliTest('CLI: bundle --jsx does not enable JSX for .ts files (its <T> generics collide with JSX)', withTmp(async (t, tmp) => {
  // TypeScript reserves JSX for .tsx; a .ts file uses `<T>` for generics, so --jsx deliberately
  // leaves the .ts family JSX-free. A plain generic .ts still parses; JSX in a .ts still fails.
  jsProject(tmp, {
    'ok.ts': 'export function id<T>(x: T): T {\n  return x\n}\nexport const two = id(2)\n',
    'bad.ts': 'export const App = () => <Text>hi</Text>\n',
  })
  const okOut = join(tmp, 'ok.br')
  const ok = await runCli(['bundle', '--jsx', `--output=${okOut}`, 'ok.ts'], { cwd: tmp })
  t.assert.equal(ok.status, 0, `a generic .ts must still parse under --jsx; stderr: ${ok.stderr}`)

  const badOut = join(tmp, 'bad.br')
  const bad = await runCli(['bundle', '--jsx', `--output=${badOut}`, 'bad.ts'], { cwd: tmp })
  t.assert.notEqual(bad.status, 0, 'JSX in a .ts file must still fail closed even with --jsx')
  t.assert.match(bad.stderr, /JS bundle would be broken at load time/)
  t.assert.ok(!existsSync(badOut))
}))

cliTest('CLI: bundle --jsx is rejected for non-JS entries', async (t) => {
  const r = await runCli(['bundle', '--jsx', 'a.sol'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--jsx is only valid for JS bundles/)
})

test('buildBundle threads jsx through to the scanner (programmatic API)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'jsx-prog', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.js'), "import { x } from './x.js'\nexport const App = () => <A>{x}</A>\n")
  writeFileSync(join(tmp, 'x.js'), 'export const x = 1\n')
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['entry.js'] }),
    /JS bundle would be broken at load time/,
    'default (no jsx) must fail closed on JSX-in-.js',
  )
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.js'], jsx: true })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['entry.js', 'x.js'])
}))

cliTest('CLI: bundle (plain, no --metro) carries explicit .tsx AND .jsx imports via the Node resolver without --jsx', withTmp(async (t, tmp) => {
  // Exercises the DEFAULT (Node-resolver) scan branch, not the --metro custom resolver: an explicit
  // `import './x.tsx'` / `import './y.jsx'` resolves to the exact file, parsed past its JSX.
  jsProject(tmp, {
    'index.js': "import { t } from './widget.tsx'\nimport { j } from './legacy.jsx'\nexport const App = [t, j]\n",
    'widget.tsx': "import { a } from './a.js'\nexport const t = (): unknown => <View>{a}</View>\n",
    'legacy.jsx': "import { b } from './b.js'\nexport const j = () => <View>{b}</View>\n",
    'a.js': 'export const a = 1\n',
    'b.js': 'export const b = 2\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['a.js', 'b.js', 'index.js', 'legacy.jsx', 'widget.tsx'],
    'both the .tsx and .jsx dependency, and the edges behind their JSX, must be carried')
}))

cliTest('CLI: bundle takes .jsx and .tsx entries without --jsx', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'App.jsx': "import { Row } from './Row.tsx'\nexport const App = () => <Row />\n",
    'Row.tsx': "import { gap } from './gap.ts'\nexport const Row = (): unknown => <View style={{ gap }} />\n",
    'gap.ts': 'export const gap: number = 4\n',
  })
  const outPath = join(tmp, 'out.br')
  for (const [entry, files] of [['App.jsx', ['App.jsx', 'Row.tsx', 'gap.ts']], ['Row.tsx', ['Row.tsx', 'gap.ts']]]) {
    // eslint-disable-next-line no-await-in-loop -- both write outPath
    const r = await runCli(['bundle', `--output=${outPath}`, entry], { cwd: tmp })
    t.assert.equal(r.status, 0, `${entry} stderr: ${r.stderr}`)
    t.assert.doesNotMatch(r.stderr, /parse error/)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), files)
  }
}))

cliTest('CLI: bundle still needs --jsx for JSX in a .js file a .jsx file imports', withTmp(async (t, tmp) => {
  // .jsx parses by extension; that never carries over to the .js it imports, whose name can't tell.
  jsProject(tmp, {
    'App.jsx': "import { Row } from './Row.js'\nexport const App = () => <Row />\n",
    'Row.js': "import { gap } from './gap.js'\nexport const Row = () => <View style={{ gap }} />\n",
    'gap.js': 'export const gap = 4\n',
  })
  const outPath = join(tmp, 'out.br')
  const noJsx = await runCli(['bundle', `--output=${outPath}`, 'App.jsx'], { cwd: tmp })
  t.assert.notEqual(noJsx.status, 0, 'JSX in a .js file must fail closed without --jsx')
  t.assert.match(noJsx.stderr, /JS bundle would be broken at load time/)
  t.assert.match(noJsx.stderr, /parse error in Row\.js/)
  t.assert.doesNotMatch(noJsx.stderr, /parse error in App\.jsx/)
  t.assert.ok(!existsSync(outPath))

  const r = await runCli(['bundle', '--jsx', `--output=${outPath}`, 'App.jsx'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['App.jsx', 'Row.js', 'gap.js'])
}))

cliTest('CLI: bundle --flow strips Flow types from a .jsx dependency and walks its graph', withTmp(async (t, tmp) => {
  // .jsx is JS + JSX and can carry Flow types (like .js); --flow must strip them so the scanner
  // parses past to the import graph, while .tsx (TypeScript) is left to oxc. Without --flow the
  // Flow-typed .jsx fails closed; the on-disk source is stored verbatim (only the parse input is
  // rewritten).
  jsProject(tmp, {
    'index.js': "import { C } from './comp.jsx'\nexport const App = C\n",
    'comp.jsx': "import { dep } from './dep.js'\nexport const C = (x: number): mixed => <View>{dep}{x}</View>\n",
    'dep.js': 'export const dep = 1\n',
  })
  const outPath = join(tmp, 'out.br')

  const noFlow = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noFlow.status, 0, 'a Flow-typed .jsx must fail closed without --flow')
  t.assert.match(noFlow.stderr, /JS bundle would be broken at load time/)

  const r = await runCli(['bundle', '--flow', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['comp.jsx', 'dep.js', 'index.js'],
    'stripping Flow from the .jsx must reveal its edge to dep.js')
  // Stored bytes are pristine: the Flow annotation survives in the bundle (only parsing saw it stripped).
  t.assert.match(bundle.sources.get('comp.jsx'), /x: number/u)
}))

cliTest('CLI: bundle (JS) fails loudly when the oxc-parser dependency is missing', withTmp(async (t, tmp) => {
  // The original bug report's root cause: stasis installed without oxc-parser.
  // getParser()'s throw was caught by the per-file parse handler, so every file
  // scanned as a silent zero-edge leaf -- the CLI bundled just the entry and
  // exited 0 with no warning at all. The setup error must propagate with its
  // install hint instead. Exercised against a copy of stasis whose node_modules
  // carries only the zero-dep @exodus/stasis-core (so the moved-module shims
  // resolve), @exodus/stasis-plugins (whose native walk `--metro` imports, on the
  // core alone), @preventive/lockfile (whose TOML, .gitmodules and Cargo readers the
  // loaders import), @exodus/bytes (its dependency, and the loaders' UTF-8 decoder) and
  // the zero-dep @preventive/rn (Metro's resolution, which the resolvers import), so
  // the bundle command loads, but no oxc-parser, so the lazy lookup (createRequire
  // from src/scan.js) genuinely misses.
  const stasisCopy = join(tmp, 'stasis')
  mkdirSync(stasisCopy)
  for (const entry of ['bin', 'src']) cpSync(repoPath('stasis', entry), join(stasisCopy, entry), { recursive: true })
  cpSync(repoPath('stasis', 'package.json'), join(stasisCopy, 'package.json'))
  // Vendor the zero-dep core so the `@exodus/stasis-core/*` shims resolve;
  // oxc-parser is deliberately left out of this tree.
  const coreDest = join(stasisCopy, 'node_modules', '@exodus', 'stasis-core')
  mkdirSync(coreDest, { recursive: true })
  for (const entry of ['bin', 'src']) cpSync(repoPath('stasis-core', entry), join(coreDest, entry), { recursive: true })
  cpSync(repoPath('stasis-core', 'package.json'), join(coreDest, 'package.json'))
  const pluginsDest = join(stasisCopy, 'node_modules', '@exodus', 'stasis-plugins')
  mkdirSync(pluginsDest, { recursive: true })
  cpSync(repoPath('stasis-plugins', 'src'), join(pluginsDest, 'src'), { recursive: true })
  cpSync(repoPath('stasis-plugins', 'package.json'), join(pluginsDest, 'package.json'))
  // pnpm links them from its store: the real directories are what get copied.
  const lockfile = realpathSync(repoPath('stasis', 'node_modules', '@preventive', 'lockfile'))
  cpSync(lockfile, join(stasisCopy, 'node_modules', '@preventive', 'lockfile'), { recursive: true })
  cpSync(realpathSync(join(lockfile, '..', '..', '@exodus', 'bytes')), join(stasisCopy, 'node_modules', '@exodus', 'bytes'), { recursive: true })
  cpSync(realpathSync(repoPath('stasis', 'node_modules', '@preventive', 'rn')), join(stasisCopy, 'node_modules', '@preventive', 'rn'), { recursive: true })
  const proj = join(tmp, 'proj')
  mkdirSync(proj)
  jsProject(proj, { 'file.mjs': 'export * from "@noble/ciphers/_arx.js"\n' })

  const outPath = join(proj, 'out.br')
  const r = await spawnNode(
    [join(stasisCopy, 'bin', 'stasis.js'), 'bundle', `--output=${outPath}`, 'file.mjs'],
    // NODE_PATH could expose an oxc-parser from elsewhere; blank it so the
    // lazy lookup genuinely misses regardless of the host environment.
    { env: { NODE_PATH: '' }, cwd: proj },
  )
  t.assert.notEqual(r.status, 0, 'must exit non-zero when the parser is missing')
  // getParser() no longer wraps the failure in a custom message (oxc-parser is a
  // regular dep now); a missing parser surfaces as Node's MODULE_NOT_FOUND, which
  // still names oxc-parser. The point of the test stands: it must fail loudly, not
  // silently bundle just the entry.
  t.assert.match(r.stderr, /oxc-parser/)
  t.assert.doesNotMatch(r.stderr, /Bundled \d+ files/, 'must not pretend a bundle was produced')
  t.assert.ok(!existsSync(outPath), 'no bundle must be written without a parser')
}))

cliTest('CLI: bundle (JS) honors Node module-syntax detection for ambiguous .js and the bundle loads', withTmp(async (t, tmp) => {
  // No "type" in package.json: plain node (detect-module) runs ESM-syntax .js
  // as ESM. The bundle used to record format=commonjs for dep.js, so loading
  // it died with "does not provide an export named ..." while plain node ran
  // the same entry fine.
  jsProject(tmp, {
    'entry.mjs': "import { x } from './dep.js'\nconsole.log(x)\n",
    'dep.js': 'export const x = 42\n',
  }, { name: 'detect-module', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.mjs'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.equal(decoded.formats['dep.js'], 'module',
    'ambiguous .js with module syntax must be recorded as ESM, matching plain node')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${outPath}`, 'entry.mjs'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, '42\n')
}))

cliTest('CLI: bundle (JS) detects module via top-level await in ambiguous .js and the bundle loads', withTmp(async (t, tmp) => {
  // Node's detector counts top-level await as module syntax; oxc's
  // hasModuleSyntax did not before 0.109. This lazy-load entry runs as ESM in plain node
  // but used to be bundled as format=commonjs -- a parse-error warning, exit
  // 0, then SyntaxError at load: the exact fail-open this branch removes.
  jsProject(tmp, {
    'entry.js': "const lazy = await import('./lazy.js')\nconsole.log('lazy', lazy.v)\n",
    'lazy.js': 'export const v = 42\n',
  }, { name: 'tla', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/, 'a clean module re-parse must not surface as a parse error')
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.equal(decoded.formats['entry.js'], 'module',
    'TLA-only ambiguous .js must be recorded as ESM, matching plain node')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${outPath}`, 'entry.js'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'lazy 42\n')
}))

cliTest('CLI: bundle (JS) still warns and writes the bundle for an unresolved require()', withTmp(async (t, tmp) => {
  // try/catch-able at runtime: the runtime loader never records this edge
  // either, and the user's catch handles the miss at load time exactly as it
  // handles MODULE_NOT_FOUND without a bundle. Must stay warn-only.
  jsProject(tmp, { 'entry.cjs': "try { require('not-installed-pkg') } catch {}\n" })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.cjs'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /unresolved import\(s\); they will fall through at load time/)
  t.assert.match(r.stderr, /require not-installed-pkg from .*entry\.cjs \(MODULE_NOT_FOUND\)/)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files), ['entry.cjs'])
}))

test('buildBundle dispatches .php, .sh, and .rs entries to their builders', async (t) => {
  const php = await buildBundle({ cwd: join(phpFixtures, 'basic'), entries: ['src/A.php'] })
  t.assert.ok(php instanceof Bundle)
  t.assert.equal(php.formats.get('src/A.php'), 'php')

  const bash = await buildBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'] })
  t.assert.ok(bash instanceof Bundle)
  t.assert.equal(bash.formats.get('main.sh'), 'shell')

  const rust = await buildBundle({ cwd: join(rustFixtures, 'basic'), entries: ['src/main.rs'] })
  t.assert.ok(rust instanceof Bundle)
  t.assert.equal(rust.formats.get('src/main.rs'), 'rust')
})

test('buildBundle builds a JS Bundle identical to what bundleCommand writes, without touching disk', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'js-api', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'a.js'), "import { b } from './b.js'\nexport const a = b + 1\n")
  writeFileSync(join(tmp, 'b.js'), 'export const b = 2\n')

  const bundle = await buildBundle({ cwd: tmp, entries: ['a.js'] })
  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual([...bundle.entries], ['a.js'])
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['a.js', 'b.js'])
  t.assert.equal(bundle.formats.get('a.js'), 'module')
  // Static JS bundles store edges under the wildcard '*' condition key
  t.assert.equal(bundle.imports.get('*').get('a.js').get('./b.js'), 'b.js')
  // In-memory only: no bundle/lockfile artifacts were written
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
  t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')))

  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: tmp, entries: ['a.js'], output: outPath })
  const written = brotliDecompressSync(readFileSync(outPath)).toString('utf8')
  t.assert.equal(bundle.serialize(), written)
}))

test('buildBundle rejects an empty entry list', async (t) => {
  await t.assert.rejects(() => buildBundle({ cwd: fixtures, entries: [] }), /at least one entry/)
})

test('buildBundle rejects mixed-language entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fixtures, entries: ['a.sol', 'b.js'] }),
    /must all be \.sol, all be \.php, all be \.js\/\.cjs\/\.mjs\/\.ts\/\.cts\/\.mts\/\.jsx\/\.tsx\/\.css, all be \.sh\/\.bash, all be \.rs, or all be \.teal/,
  )
})

test('buildBundle rejects a mapping file for non-.sol entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fixtures, entries: ['a.js'], mappingFile: 'remappings.txt' }),
    /--mapping is only valid for \.sol bundles/,
  )
})

test('buildBundle rejects scope for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], scope: 'full' }),
    /--scope is only valid for JS bundles/,
  )
})

// --- `stasis bundle --add`: grow an existing bundle instead of replacing it ---
//
// The default is `replace` (a fresh build overwrites whatever was at --output; see
// the "does not inherit stale formats/imports" regression above). `--add` opts into
// the inverse: merge the freshly built bundle INTO the one already on disk, so a
// second entry (and its import graph) accretes rather than clobbering the first.

test('bundleCommand --add merges a second entry\'s graph into an existing bundle', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const cwd = join(fixtures, 'shared')
  // First build: A.sol pulls in Shared.sol.
  await bundleCommand({ cwd, entries: ['src/A.sol'], output: outPath })
  const first = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...first.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(Object.keys(first.modules.get('.').files).toSorted(), ['src/A.sol', 'src/Shared.sol'])

  // Add B.sol (which also imports Shared.sol) to the same bundle.
  await bundleCommand({ cwd, entries: ['src/B.sol'], output: outPath, add: true })
  const merged = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  // Entries and files are unioned; the shared file is not duplicated.
  t.assert.deepStrictEqual([...merged.entries].toSorted(), ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(
    Object.keys(merged.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol', 'src/Shared.sol'],
  )
  // Both entries' resolution edges survive.
  t.assert.equal(merged.imports.get('solidity').get('src/A.sol').get('./Shared.sol'), 'src/Shared.sol')
  t.assert.equal(merged.imports.get('solidity').get('src/B.sol').get('./Shared.sol'), 'src/Shared.sol')
}))

test('bundleCommand --add writes a fresh bundle when the target does not exist yet', withTmp(async (t, tmp) => {
  // Bootstrap: `--add` against a non-existent target is just a plain write, so the
  // first-run/every-run-after invocation is uniform.
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath, add: true })
  t.assert.ok(existsSync(outPath))
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual(Object.keys(parsed.modules.get('.').files).toSorted(), ['src/A.sol', 'src/B.sol'])
}))

test('bundleCommand --add cannot stream to stdout', async (t) => {
  await t.assert.rejects(
    () => bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: '-', add: true }),
    /--add cannot be combined with --output=-/,
  )
})

test('bundleCommand --add fails closed on a file whose bytes conflict, leaving the existing bundle intact', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  // basic/src/A.sol and shared/src/A.sol are DIFFERENT files at the same project path.
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  const before = readFileSync(outPath)
  await t.assert.rejects(
    () => bundleCommand({ cwd: join(fixtures, 'shared'), entries: ['src/A.sol'], output: outPath, add: true }),
    /content mismatch for 'src\/A\.sol'/,
  )
  // The pre-existing bundle is untouched (the merge throws before any write).
  t.assert.deepStrictEqual(readFileSync(outPath), before)
}))

cliTest('CLI: bundle --add merges into stasis.code.br and reports the added count', withTmp(async (t, tmp) => {
  cpSync(join(fixtures, 'shared'), tmp, { recursive: true })
  const r1 = await runCli(['bundle', 'src/A.sol'], { cwd: tmp })
  t.assert.equal(r1.status, 0, `stderr: ${r1.stderr}`)

  const r2 = await runCli(['bundle', '--add', 'src/B.sol'], { cwd: tmp })
  t.assert.equal(r2.status, 0, `stderr: ${r2.stderr}`)
  // One new file (B.sol) on top of the two already there (A.sol + Shared.sol).
  t.assert.match(r2.stderr, /\[stasis\] Added 1 file \(3 total in 1 package\) from src to stasis\.code\.br/)

  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries].toSorted(), ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol', 'src/Shared.sol'],
  )
}))

cliTest('CLI: bundle --add (JS) carries both entries and unions the companion lockfile', withTmp(async (t, tmp) => {
  // Contrast with the "does not inherit stale formats/imports" regression above:
  // there a second plain build REPLACES; here `--add` keeps the first entry too.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'add-js', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  writeFileSync(join(tmp, 'shared.js'), 'export const S = 1\n')
  writeFileSync(join(tmp, 'a.js'), "import { S } from './shared.js'\nexport const A = S\n")
  writeFileSync(join(tmp, 'b.js'), "import { S } from './shared.js'\nexport const B = S\n")

  const bundlePath = join(tmp, 'stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  // Bootstrap with a.js.
  const r1 = await runCli(['bundle', '--add', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'a.js'], { cwd: tmp })
  t.assert.equal(r1.status, 0, `stderr: ${r1.stderr}`)
  // Add b.js.
  const r2 = await runCli(['bundle', '--add', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'b.js'], { cwd: tmp })
  t.assert.equal(r2.status, 0, `stderr: ${r2.stderr}`)
  t.assert.match(r2.stderr, /\[stasis\] Added 1 file/)

  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['a.js', 'b.js'])
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['a.js', 'b.js', 'shared.js'])

  // The companion lockfile attests the whole merged graph, not just b.js's subset.
  const lockfile = Lockfile.parse(readFileSync(lockPath, 'utf8'))
  t.assert.deepStrictEqual([...lockfile.entries].toSorted(), ['a.js', 'b.js'])
  t.assert.deepStrictEqual(Object.keys(lockfile.modules.get('.').files).toSorted(), ['a.js', 'b.js', 'shared.js'])
}))

cliTest('CLI: bundle --add with --output=- prints usage', async (t) => {
  const r = await runCli(['bundle', '--add', '--output=-', 'src/A.sol'], { cwd: join(fixtures, 'basic') })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--add cannot be combined with --output=-/)
})

// --- --lockfile-only: the companion lockfile alone, no bundle ---

cliTest('CLI: bundle --lockfile-only writes the lockfile alone, the one --lockfile writes beside the bundle', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'lockfile-only', version: '1.0.0', type: 'module' },
    'src/a.js': "import { S } from './shared.js'\nexport const A = S\n",
    'src/shared.js': 'export const S = 1\n',
  })
  const r = await runCli(['bundle', '--lockfile=locks/only.lock.json', '--lockfile-only', 'src/a.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.equal(r.stderr, '[stasis] Locked 2 files in 1 package from src to locks/only.lock.json\n')
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')), 'no bundle written')
  const only = Lockfile.parse(readFileSync(join(tmp, 'locks', 'only.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(Object.keys(only.modules.get('.').files).toSorted(), ['src/a.js', 'src/shared.js'])
  // Byte for byte the lockfile a build writing the bundle too writes.
  const beside = await runCli(['bundle', '--lockfile=beside.lock.json', 'src/a.js'], { cwd: tmp })
  t.assert.equal(beside.status, 0, `stderr: ${beside.stderr}`)
  t.assert.ok(existsSync(join(tmp, 'stasis.code.br')))
  t.assert.equal(readFileSync(join(tmp, 'locks', 'only.lock.json'), 'utf8'), readFileSync(join(tmp, 'beside.lock.json'), 'utf8'))
}))

cliTest('CLI: bundle --lockfile-only takes no empty --lockfile, --output, --add or --brotli-quality, writing nothing', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'package.json': { name: 'lockfile-only', version: '1.0.0', type: 'module' }, 'a.js': 'export default 1\n' })
  const output = "--lockfile-only can't be combined with --output (no bundle is written)"
  const cases = [
    [['--lockfile=', '--lockfile-only'], "--lockfile can't be empty: give a path, or leave it out for the default name"],
    [['--lockfile-only', '--output=a.br'], output],
    [['--lockfile=l.json', '--lockfile-only', '--output=a.br'], output],
    [['--lockfile=l.json', '--lockfile-only', '--output=-'], output],
    [['--lockfile=l.json', '--lockfile-only', '--add'], "--lockfile-only can't be combined with --add (no bundle is merged into)"],
    [['--lockfile=l.json', '--lockfile-only', '--brotli-quality=3'], "--lockfile-only can't be combined with --brotli-quality (no bundle is compressed)"],
  ]
  const results = await Promise.all(cases.map(([args]) => runCli(['bundle', ...args, 'a.js'], { cwd: tmp })))
  t.assert.deepStrictEqual(results.map((r) => [r.status, r.stdout, r.stderr]), cases.map(([, error]) => [1, '', `Error: ${error}\nRun 'stasis --help' for usage.\n`]))
  for (const file of ['l.json', 'a.br', 'stasis.code.br', 'stasis.lock.json']) t.assert.ok(!existsSync(join(tmp, file)), `${file} must not be written`)
}))

test('bundleCommand lockfileOnly takes no empty lockfile, output, add or brotliQuality, refused before anything is built', async (t) => {
  // An entry that isn't there: refused before it is looked for.
  const bundle = (options) => bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['missing.js'], lockfileOnly: true, ...options })
  await t.assert.rejects(bundle({ lockfile: '' }), { message: "bundleCommand: --lockfile can't be empty: give a path, or leave it out for the default name" })
  await t.assert.rejects(bundle({ output: 'a.br' }), { message: "bundleCommand: --lockfile-only can't be combined with --output (no bundle is written)" })
  await t.assert.rejects(bundle({ lockfile: 'l.json', output: 'a.br' }), { message: "bundleCommand: --lockfile-only can't be combined with --output (no bundle is written)" })
  await t.assert.rejects(bundle({ lockfile: 'l.json', add: true }), { message: "bundleCommand: --lockfile-only can't be combined with --add (no bundle is merged into)" })
  await t.assert.rejects(bundle({ lockfile: 'l.json', brotliQuality: 3 }), { message: "bundleCommand: --lockfile-only can't be combined with --brotli-quality (no bundle is compressed)" })
})

// --- `reason` provenance: `stasis bundle` attributes its files to `bundle` ---
//
// Unlike the runtime (`stasis run`), which drops a single-consumer reason map as
// noise, a statically built bundle ALWAYS names `bundle` as the consumer of the files
// it wrote -- so a `--add` that merges these into a bundle other consumers touched
// keeps the provenance map complete.

test('bundleCommand attributes every bundled file to the `bundle` consumer', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual(parsed.reason, { bundle: ['src/A.sol', 'src/B.sol'] })
}))

test('buildBundle attributes files to `bundle`, matching what bundleCommand writes', async (t) => {
  const bundle = await buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'] })
  t.assert.deepStrictEqual({ ...bundle.reason }, { bundle: ['src/A.sol', 'src/B.sol'] })
})

test('buildBundle --metro attributes every file to `bundle:metro`, --mainFields to `bundle`', async (t) => {
  // --metro is told apart from the other static builds: its files are what Metro would ship.
  const metro = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual(Object.keys(metro.reason), ['bundle:metro'])
  t.assert.deepStrictEqual(new Set(metro.reason['bundle:metro']), new Set(metro.sources.keys()))
  t.assert.ok(metro.reason['bundle:metro'].includes('src/Button.android.js'))
  const fields = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] })
  t.assert.deepStrictEqual(Object.keys(fields.reason), ['bundle'])
  t.assert.deepStrictEqual(new Set(fields.reason.bundle), new Set(fields.sources.keys()))
})

test('bundleCommand --add unions the `bundle` attribution across builds', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const cwd = join(fixtures, 'shared')
  await bundleCommand({ cwd, entries: ['src/A.sol'], output: outPath })
  await bundleCommand({ cwd, entries: ['src/B.sol'], output: outPath, add: true })
  const merged = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  // Both builds attributed under `bundle`; the union covers every merged file.
  t.assert.deepStrictEqual(merged.reason, { bundle: ['src/A.sol', 'src/B.sol', 'src/Shared.sol'] })
}))

test('bundleCommand --add preserves other consumers when growing a captured bundle', withTmp(async (t, tmp) => {
  // Seed an existing bundle that looks like a multi-consumer runtime/plugin capture
  // (it carries a `reason` naming `run` and `webpack`). A static `--add` must
  // keep those and attribute only the newly added file to `bundle`.
  const outPath = join(tmp, 'out.stasis.code.br')
  const seed = new Bundle({
    config: { scope: 'full' },
    entries: new Set(['src/A.sol']),
    modules: new Map([['.', { name: 'solidity-bundle', version: '0.0.0', files: {
      'src/A.sol': readFileSync(join(fixtures, 'shared', 'src/A.sol'), 'utf8'),
      'src/Shared.sol': readFileSync(join(fixtures, 'shared', 'src/Shared.sol'), 'utf8'),
    } }]]),
    formats: new Map([['src/A.sol', 'solidity'], ['src/Shared.sol', 'solidity']]),
    imports: new Map([['solidity', new Map([['src/A.sol', new Map([['./Shared.sol', 'src/Shared.sol']])]])]]),
    reason: { run: ['src/A.sol'], webpack: ['src/Shared.sol'] },
  })
  writeFileSync(outPath, brotliCompressSync(seed.serialize()))

  await bundleCommand({ cwd: join(fixtures, 'shared'), entries: ['src/B.sol'], output: outPath, add: true })
  const merged = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  // Original consumers survive; the added file (B.sol) is attributed to `bundle`.
  // (Shared.sol was re-bundled by the static build too, so `bundle` names it as well.)
  t.assert.deepStrictEqual(merged.reason.run, ['src/A.sol'])
  t.assert.deepStrictEqual(merged.reason.webpack, ['src/Shared.sol'])
  t.assert.deepStrictEqual(merged.reason.bundle, ['src/B.sol', 'src/Shared.sol'])
}))

test('bundleCommand --add refuses to write an under-attesting lockfile when the bundle exists but its lockfile does not', withTmp(async (t, tmp) => {
  // Build a bundle WITHOUT a companion lockfile.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'add-nolock', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'a.js'), 'export const a = 1\n')
  writeFileSync(join(tmp, 'b.js'), 'export const b = 2\n')
  const outPath = join(tmp, 'out.stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  await bundleCommand({ cwd: tmp, entries: ['a.js'], output: outPath })
  t.assert.ok(!existsSync(lockPath))

  // --add WITH a lockfile now: the bundle carries a.js already, but a fresh lockfile
  // would attest only b.js, and there's no prior lockfile to merge into -> refuse
  // rather than write a lockfile that a later --lock=frozen --bundle=load would reject.
  await t.assert.rejects(
    () => bundleCommand({ cwd: tmp, entries: ['b.js'], output: outPath, lockfile: lockPath, add: true }),
    /can't write a complete lockfile/,
  )
  t.assert.ok(!existsSync(lockPath), 'no lockfile is written on refusal')
}))

// A package `top/npm` nested in the project `top`, its entry requiring a dependency of its own: run
// there, `stasis bundle` roots its bundle at `top`, and a lockfile it writes in `top/npm` roots the
// next build at `top/npm` (a stasis.lock.json there is a root marker).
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

// The refusal of --add in `top/npm` to add to `what`, rooted at `top`.
const otherRootRefusal = (what) => `bundleCommand: --add can't add to ${what}: its paths are relative to .. and this build's to . (rooted there by its stasis.lock.json); rebuild it without --add`

test('bundleCommand --add refuses a bundle and lockfile rooted above the root their own lockfile gives the build', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  const options = { cwd, entries: ['index.js'], output: 'out.br', lockfile: 'stasis.lock.json' }
  const read = () => ({ bundle: readFileSync(join(cwd, 'out.br')), lock: readFileSync(join(cwd, 'stasis.lock.json'), 'utf8') })
  const parsed = () => {
    const { bundle, lock } = read()
    return [Bundle.parse(brotliDecompressSync(bundle).toString('utf8')), Lockfile.parse(lock)]
  }
  await captureWarningsAsync(() => bundleCommand(options))
  const written = read()
  // Rooted at `top`, out of the files of `top/npm`.
  for (const artifact of parsed()) {
    t.assert.deepStrictEqual([...artifact.entries], ['npm/index.js'])
    t.assert.deepStrictEqual([...artifact.modules.keys()].toSorted(), ['npm', 'npm/node_modules/reg'])
  }

  // Run again with --add, the stasis.lock.json in `top/npm` roots it there: its records would be
  // keyed `node_modules/reg`, the existing ones `npm/node_modules/reg`, and none held to another.
  await t.assert.rejects(captureWarningsAsync(() => bundleCommand({ ...options, add: true })), { message: otherRootRefusal('the bundle at out.br') })
  t.assert.deepStrictEqual(read(), written, 'nothing is written on refusal')

  // Rebuilt without --add (in replace: the lockfile there, frozen by default, is of the other root), both are rooted
  // at `top/npm`, and --add adds to them there.
  await captureWarningsAsync(() => bundleCommand({ ...options, env: { ...process.env, EXODUS_STASIS_LOCK: 'replace' } }))
  await captureWarningsAsync(() => bundleCommand({ ...options, entries: ['other.js'], add: true }))
  for (const artifact of parsed()) {
    t.assert.deepStrictEqual([...artifact.entries].toSorted(), ['index.js', 'other.js'])
    t.assert.deepStrictEqual([...artifact.modules.keys()].toSorted(), ['.', 'node_modules/reg'])
  }
}))

test('bundleCommand --add refuses to replace a lockfile rooted above the root it gives the build, its bundle there', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  // The bundle by default at the root, `top`; the lockfile in `top/npm`.
  const options = { cwd, entries: ['index.js'], lockfile: 'stasis.lock.json' }
  await captureWarningsAsync(() => bundleCommand(options))
  const lockPath = join(cwd, 'stasis.lock.json')
  const lock = readFileSync(lockPath, 'utf8')
  t.assert.ok(existsSync(join(tmp, 'top', 'stasis.code.br')))
  t.assert.deepStrictEqual([...Lockfile.parse(lock).entries], ['npm/index.js'])

  // Rooted at `top/npm` by that lockfile, --add would write its bundle there, with none to add to,
  // and its lockfile over the one of the bundle at `top`.
  await t.assert.rejects(captureWarningsAsync(() => bundleCommand({ ...options, add: true })), { message: otherRootRefusal('the lockfile at stasis.lock.json') })
  t.assert.equal(readFileSync(lockPath, 'utf8'), lock, 'the lockfile is kept')
  t.assert.ok(!existsSync(join(cwd, 'stasis.code.br')), 'no bundle is written apart')
}))

test('bundleCommand warns where it writes a stasis file in a package below its root, which roots stasis there', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  const rootsIt = (file) => `[stasis] ${file} roots stasis run and stasis bundle in the package at ., but its paths are relative to ..: write it at ../${file}`
  const warned = (warnings) => warnings.filter((warning) => warning.includes(' roots stasis run '))
  // Rooted at `top`, both written in `top/npm`, which each roots in turn.
  const nested = await captureWarningsAsync(() => bundleCommand({ cwd, entries: ['index.js'], output: 'stasis.code.br', lockfile: 'stasis.lock.json' }))
  t.assert.deepStrictEqual(warned(nested.warnings), [rootsIt('stasis.code.br'), rootsIt('stasis.lock.json')])

  // Written at the root, they root nothing else.
  for (const file of ['stasis.code.br', 'stasis.lock.json']) rmSync(join(cwd, file))
  const atRoot = await captureWarningsAsync(() => bundleCommand({ cwd, entries: ['index.js'], lockfile: '../stasis.lock.json' }))
  t.assert.deepStrictEqual(warned(atRoot.warnings), [])
}))

// --package-json / packageJSON: fold each bundled module's package.json into the bundle even when
// the scan never reached it (config option, mirrored by the `--package-json` CLI flag). JS-only.
test('buildBundle (plain JS) with packageJSON includes each bundled module package.json', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")

  const without = await buildBundle({ cwd: tmp, entries: ['index.js'] })
  t.assert.ok(!new Set(without.sources.keys()).has('node_modules/dep/package.json'), 'off by default')
  t.assert.ok(!new Set(without.sources.keys()).has('package.json'))

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], packageJSON: true })
  const files = new Set(bundle.sources.keys())
  t.assert.ok(files.has('node_modules/dep/package.json'), 'dependency package.json included')
  t.assert.ok(files.has('package.json'), 'workspace package.json included')
  t.assert.equal(bundle.formats.get('node_modules/dep/package.json'), 'json')
  t.assert.equal(bundle.formats.get('package.json'), 'json')
  // The manifest's real bytes are carried (not a synthetic stub).
  t.assert.equal(JSON.parse(bundle.sources.get('node_modules/dep/package.json')).version, '1.2.3')
}))

test('buildBundle (plain JS) packageJSON is idempotent with an already-reached package.json', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  // index imports the dep's package.json directly, so the scan already reaches it.
  writeFileSync(join(tmp, 'index.js'), "import pkg from 'dep/package.json' with { type: 'json' }\nexport default pkg\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3' }))

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], packageJSON: true })
  const keys = [...bundle.sources.keys()].filter((k) => k === 'node_modules/dep/package.json')
  t.assert.deepStrictEqual(keys, ['node_modules/dep/package.json'], 'no duplicate entry')
}))

test('bundleCommand (JS + lockfile) with packageJSON attests the added package.json in the lockfile', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")
  const outPath = join(tmp, 'out.stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  await bundleCommand({ cwd: tmp, entries: ['index.js'], output: outPath, lockfile: lockPath, packageJSON: true })

  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const lock = Lockfile.parse(readFileSync(lockPath, 'utf8'))
  // The bundle carries the added manifest, and the companion lockfile attests it (byte-for-byte),
  // so a later --bundle=load --lock=frozen verifies rather than rejecting an unattested file.
  t.assert.ok(new Set(bundle.sources.keys()).has('node_modules/dep/package.json'))
  t.assert.ok(Object.hasOwn(lock.modules.get('node_modules/dep').files, 'package.json'), 'dep package.json in lockfile')
}))

test('buildBundle (--metro) with packageJSON includes package.json for reached modules', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '2.0.0', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], packageJSON: true })
  const files = new Set(bundle.sources.keys())
  t.assert.ok(files.has('node_modules/dep/package.json'), 'dependency package.json included on the metro path')
  t.assert.equal(bundle.formats.get('node_modules/dep/package.json'), 'json')
}))

test('buildBundle with packageJSON includes the nearest package.json of each bundled file', withTmp(async (t, tmp) => {
  // A package's `{"type":"module"}` marker (`esm/package.json`, as @noble/* ship) is the package.json
  // Node takes its files' `type` from and Metro's resolver their fields, so the Metro plugin's --fs
  // capture carries it: --package-json carries it too, for a file the build bundles, on every path.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nimport { a } from './src/lib/a.js'\nexport default [hi, a]\n")
  mkdirSync(join(tmp, 'src', 'lib'), { recursive: true })
  writeFileSync(join(tmp, 'src', 'lib', 'package.json'), JSON.stringify({ type: 'module' }))
  writeFileSync(join(tmp, 'src', 'lib', 'a.js'), 'export const a = 1\n')
  const dep = join(tmp, 'node_modules', 'dep')
  mkdirSync(join(dep, 'esm'), { recursive: true })
  mkdirSync(join(dep, 'cjs'), { recursive: true })
  writeFileSync(join(dep, 'package.json'), JSON.stringify({
    name: 'dep', version: '1.0.0', main: 'cjs/index.js', module: 'esm/index.js',
    exports: { '.': { import: './esm/index.js', require: './cjs/index.js' } },
  }))
  writeFileSync(join(dep, 'esm', 'package.json'), JSON.stringify({ type: 'module', sideEffects: false }))
  writeFileSync(join(dep, 'esm', 'index.js'), "export const hi = 'hi'\n")
  writeFileSync(join(dep, 'cjs', 'package.json'), JSON.stringify({ type: 'commonjs' }))
  writeFileSync(join(dep, 'cjs', 'index.js'), "exports.hi = 'hi'\n")

  for (const options of [{}, { mainFields: ['module', 'main'] }, { metro: true, platforms: ['ios'] }]) {
    const what = JSON.stringify(options)
    // eslint-disable-next-line no-await-in-loop -- one build per resolution mode
    const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON: true })
    const files = new Set(bundle.sources.keys())
    t.assert.ok(files.has('node_modules/dep/esm/index.js'), `${what}: the ESM entry is the one bundled`)
    t.assert.ok(files.has('node_modules/dep/package.json'), `${what}: the package's own manifest`)
    t.assert.ok(files.has('node_modules/dep/esm/package.json'), `${what}: the marker above a bundled file`)
    t.assert.equal(bundle.formats.get('node_modules/dep/esm/package.json'), 'json', what)
    t.assert.ok(files.has('src/lib/package.json'), `${what}: a marker in the workspace too`)
    t.assert.ok(!files.has('node_modules/dep/cjs/package.json'), `${what}: not the marker above no bundled file`)

    // eslint-disable-next-line no-await-in-loop -- one build per resolution mode
    const without = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys())
    t.assert.ok(!without.has('node_modules/dep/esm/package.json'), `${what}: off without packageJSON`)
  }
}))

test('buildBundle with packageJSON includes the package.json of a directory a request resolves through, and no other', withTmp(async (t, tmp) => {
  // A package mapping no `exports` (react-remove-scroll-bar) serves `dep/constants` by `constants/package.json`, which
  // is above no file it picks: a resolution of the bundle's files reads it again. Not one a file beside it wins over,
  // Metro's `beside.ios.js` too.
  const manifest = (fields) => JSON.stringify(fields)
  writeTree(tmp, {
    'package.json': manifest({ name: 'app', version: '0.0.0' }),
    'index.js': "require('dep/constants')\nrequire('dep/beside')\nrequire('./lib')\n",
    'lib/package.json': manifest({ name: 'lib', main: '../build/lib.js' }),
    'build/lib.js': '',
    'node_modules/dep/package.json': manifest({ name: 'dep', version: '1.0.0' }),
    'node_modules/dep/constants/package.json': manifest({ main: '../dist/es5/constants.js', module: '../dist/es2015/constants.js' }),
    'node_modules/dep/dist/es5/constants.js': '',
    'node_modules/dep/dist/es2015/constants.js': '',
    'node_modules/dep/beside.js': '',
    'node_modules/dep/beside.ios.js': '',
    'node_modules/dep/beside/package.json': manifest({ main: '../dist/es5/beside.js' }),
    'node_modules/dep/dist/es5/beside.js': '',
    'node_modules/dep/component/package.json': manifest({ main: '../dist/es5/component.js' }),
    'node_modules/dep/dist/es5/component.js': '',
  })
  for (const [options, picked] of [[{}, 'es5'], [{ mainFields: ['module', 'main'] }, 'es2015'], [{ metro: true, platforms: ['ios'] }, 'es5']]) {
    const what = JSON.stringify(options)
    // eslint-disable-next-line no-await-in-loop -- one build per resolution mode
    const files = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON: true })).sources.keys())
    t.assert.ok(files.has(`node_modules/dep/dist/${picked}/constants.js`), what)
    for (const file of ['node_modules/dep/constants/package.json', 'lib/package.json']) t.assert.ok(files.has(file), `${what}: ${file}`)
    for (const file of ['node_modules/dep/beside/package.json', 'node_modules/dep/component/package.json']) t.assert.ok(!files.has(file), `${what}: ${file}`)
    // eslint-disable-next-line no-await-in-loop -- one build per resolution mode
    const without = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys())
    t.assert.ok(!without.has('node_modules/dep/constants/package.json'), `${what}: off without packageJSON`)
  }
}))

test('buildBundle (--metro) with packageJSON never bakes in an unparseable manifest', withTmp(async (t, tmp) => {
  // The resolved --package-json fold never bakes in unparseable 'json': its fold targets come from
  // findPackageMetadata over *reached* files, which skips malformed manifests, so a malformed manifest
  // for a package the graph never reaches is simply never folded. (A malformed manifest for a
  // *reached* package fails earlier, loudly, at resolution, and so does a malformed marker such as
  // `esm/package.json` above a reached file, whose nearest package.json the resolver reads.)
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '2.0.0', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")
  // A second dependency the graph never imports, whose manifest is valid UTF-8 but not valid JSON.
  mkdirSync(join(tmp, 'node_modules', 'unused'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'unused', 'package.json'), '{ "name": "unused", ') // truncated

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], packageJSON: true })
  const files = new Set(bundle.sources.keys())
  t.assert.ok(files.has('node_modules/dep/package.json'), 'reached dep manifest folded')
  t.assert.ok(!files.has('node_modules/unused/package.json'), 'unreached malformed manifest not folded')
  // Every folded manifest is parseable JSON.
  for (const [rel, content] of bundle.sources) if (rel.endsWith('package.json')) JSON.parse(content)
}))

test('buildBundle rejects packageJSON for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fixtures, entries: ['contracts/A.sol'], packageJSON: true }),
    /--package-json is only valid for JS bundles/,
  )
})

// stasis.config.json's `packageJSON`, as `stasis run` takes it: the same as --package-json, for every
// JS build, and nothing to the others (JS-only, so a project-wide config can't break them).
const seedPackageJson = (tmp, config) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify(config))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")
}

test('buildBundle takes packageJSON from stasis.config.json, through a State or the field resolver', withTmp(async (t, tmp) => {
  for (const options of [{}, { mainFields: ['main'] }, { metro: true, platforms: ['ios'] }]) {
    const what = JSON.stringify(options)
    seedPackageJson(tmp, { packageJSON: true })
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const files = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys())
    t.assert.ok(files.has('node_modules/dep/package.json'), `${what}: dependency package.json included`)
    t.assert.ok(files.has('package.json'), `${what}: workspace package.json included`)

    seedPackageJson(tmp, { packageJSON: false })
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const off = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys())
    t.assert.ok(!off.has('node_modules/dep/package.json'), `${what}: false is off`)
    // --package-json opts in whatever the config says.
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const flagged = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON: true })).sources.keys())
    t.assert.ok(flagged.has('node_modules/dep/package.json'), `${what}: --package-json over packageJSON: false`)
  }
}))

test('buildBundle refuses a packageJSON in stasis.config.json that is no boolean', withTmp(async (t, tmp) => {
  for (const options of [{}, { mainFields: ['main'] }]) {
    seedPackageJson(tmp, { packageJSON: 'yes' })
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.js'], ...options }), /packageJSON/, JSON.stringify(options))
  }
}))

test('buildBundle of non-JS entries leaves stasis.config.json\'s packageJSON be', withTmp(async (t, tmp) => {
  seedPackageJson(tmp, { packageJSON: true })
  writeFileSync(join(tmp, 'run.sh'), '#!/bin/sh\necho hi\n')
  const bundle = await buildBundle({ cwd: tmp, entries: ['run.sh'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()], ['run.sh'])
}))

cliTest('CLI: stasis bundle takes packageJSON from stasis.config.json, for its entries\' builds too', withTmp(async (t, tmp) => {
  for (const config of [{ packageJSON: true }, { packageJSON: true, entries: { 'index.js': { mainFields: 'main' } } }]) {
    seedPackageJson(tmp, config)
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const r = await runCli(['bundle', '--output=out.br', 'index.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, r.stderr)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
    t.assert.ok(new Set(bundle.sources.keys()).has('node_modules/dep/package.json'), JSON.stringify(config))
  }
}))

cliTest('CLI: stasis bundle --package-json includes module manifests; rejected for .sol', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")

  const r = await runCli(['bundle', '--package-json', '--output=out.br', 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
  t.assert.ok(new Set(bundle.sources.keys()).has('node_modules/dep/package.json'))

  writeFileSync(join(tmp, 'a.sol'), 'contract A {}\n')
  const bad = await runCli(['bundle', '--package-json', '--output=out2.br', 'a.sol'], { cwd: tmp })
  t.assert.notEqual(bad.status, 0)
  t.assert.match(bad.stderr, /--package-json is only valid for JS bundles/)
}))

test('bundleCommand replaces a file at the output whole, keeping its mode, and writes through a link, as to /dev/stdout', withTmp(async (t, tmp) => {
  const entries = (path) => [...Bundle.parse(brotliDecompressSync(readFileSync(path)).toString()).entries]
  const outPath = join(tmp, 'out.code.br')
  writeFileSync(outPath, 'old\n', { mode: 0o600 })
  linkSync(outPath, join(tmp, 'other-name'))
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  t.assert.deepStrictEqual(entries(outPath), ['src/A.sol'])
  t.assert.equal(lstatSync(outPath).mode & 0o777, 0o600)
  // A new file, renamed over the old: a reader never meets half of it.
  t.assert.equal(readFileSync(join(tmp, 'other-name'), 'utf8'), 'old\n')
  t.assert.deepStrictEqual(readdirSync(tmp).toSorted(), ['other-name', 'out.code.br'])
  const target = join(tmp, 'target.code.br')
  symlinkSync(target, join(tmp, 'linked.code.br'))
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: join(tmp, 'linked.code.br') })
  t.assert.ok(lstatSync(join(tmp, 'linked.code.br')).isSymbolicLink())
  t.assert.deepStrictEqual(entries(target), ['src/A.sol'])
}))

test('buildBundle refuses an entry spelled inside the root that a link leads out of it, as any file outside is', withTmp(async (t, tmp) => {
  const cwd = join(tmp, 'app')
  mkdirSync(join(cwd, 'pages'), { recursive: true })
  mkdirSync(join(tmp, 'outside'))
  writeFileSync(join(tmp, 'outside', 'creds.js'), 'export const token = "secret"\n')
  writeFileSync(join(tmp, 'package.json'), '{"name":"above","version":"1.0.0","type":"module"}\n')
  writeFileSync(join(cwd, 'package.json'), '{"name":"app","version":"1.0.0","type":"module"}\n')
  writeFileSync(join(cwd, 'stasis.config.json'), '{}\n')
  writeFileSync(join(cwd, 'index.js'), 'export {}\n')
  symlinkSync(join(tmp, 'outside'), join(cwd, 'pages', 'ext'), 'dir')
  await t.assert.rejects(() => buildBundle({ cwd, entries: ['index.js', 'pages/ext/creds.js'] }), /pages\/ext\/creds\.js is outside the project root/u)
}))

runCliTests()
