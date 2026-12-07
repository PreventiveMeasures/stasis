import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { brotliCompressSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { stripVTControlCharacters, styleText } from 'node:util'

import { sha512integrity } from '@exodus/stasis-core/state-util'

import { AuditError, EMOJI, audit, collectPackages, collectPackagesFromFile, flattenAdvisories, printAuditReport, reasonIndex } from '../stasis/src/audit.js'
import { CORRECTIONS, isEvidenceFile } from '../stasis/src/audit-corrections.js'
import { parseFile } from '../stasis/src/parse.js'
import { DIM, formatTable } from '../stasis/src/table.js'
import { GITHUB, NPM, OSV, logos } from '../stasis/src/sixel.js'
import { tgzOfBundle } from './stasis-tgz.helper.js'
import { withTmp } from './tmp.helper.js'

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'stasis', 'bin', 'stasis.js')

const writeLock = (dir, name = 'stasis.lock.json', extra = {}) => {
  const path = join(dir, name)
  const lock = {
    version: 0,
    config: { scope: 'full' },
    entries: ['src/entry.js'],
    sources: {
      '.': { name: 'top-pkg', version: '1.0.0', files: { 'src/entry.js': 'sha512-x' } },
    },
    modules: {
      'node_modules/foo': { name: 'foo', version: '1.2.3', files: { 'index.js': 'sha512-y' } },
      'node_modules/bar': { name: 'bar', version: '4.5.6', files: { 'index.js': 'sha512-z' } },
    },
    imports: {},
    formats: {},
    ...extra,
  }
  writeFileSync(path, JSON.stringify(lock))
  return path
}

const writeBundle = (dir, name = 'snapshot.br', extra = {}) => {
  const path = join(dir, name)
  const bundle = {
    version: 1,
    config: { scope: 'full' },
    entries: ['src/entry.js'],
    sources: {
      '.': { name: 'top-pkg', version: '9.9.9', files: { 'src/entry.js': 'export const x = 1\n' } },
    },
    modules: {
      'node_modules/foo': { name: 'foo', version: '2.0.0', files: { 'index.js': 'export const f = 1\n' } },
      'node_modules/baz': { name: 'baz', version: '0.0.1', files: { 'index.js': 'export const b = 1\n' } },
    },
    formats: { 'node_modules/foo/index.js': 'module' },
    imports: {},
    ...extra,
  }
  writeFileSync(path, brotliCompressSync(Buffer.from(JSON.stringify(bundle))))
  return path
}

test('collectPackages reads name/version from a lockfile (node_modules only)', withTmp((t, tmp) => {
  const file = writeLock(tmp)
  const pkgs = collectPackagesFromFile(file)
  t.assert.deepStrictEqual(
    pkgs.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
    [
      { ecosystem: 'npm', name: 'bar', version: '4.5.6' },
      { ecosystem: 'npm', name: 'foo', version: '1.2.3' },
    ]
  )
}))

test('collectPackages reads name/version from a brotli bundle (node_modules only)', withTmp((t, tmp) => {
  const file = writeBundle(tmp)
  const pkgs = collectPackagesFromFile(file)
  t.assert.deepStrictEqual(
    pkgs.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
    [
      { ecosystem: 'npm', name: 'baz', version: '0.0.1' },
      { ecosystem: 'npm', name: 'foo', version: '2.0.0' },
    ]
  )
}))

test('collectPackages skips workspace (first-party) modules', withTmp((t, tmp) => {
  const lock = writeLock(tmp)
  const bundle = writeBundle(tmp)
  const pkgs = collectPackages([lock, bundle])
  t.assert.ok(!pkgs.some((p) => p.name === 'top-pkg'), 'workspace package must not be audited')
}))

test('collectPackages and collectReasons take node_modules as a path segment, not a substring', withTmp((t, tmp) => {
  // tools/foo_node_modules is a workspace package: its name must not go to the registry.
  const tool = { name: 'internal-tool', version: '1.0.0' }
  const lock = writeLock(tmp, 'stasis.lock.json', {
    sources: { '.': { name: 'top-pkg', version: '1.0.0', files: { 'src/entry.js': 'sha512-x' } }, 'tools/foo_node_modules': { ...tool, files: { 'index.js': 'sha512-w' } } },
  })
  const bundle = writeBundle(tmp, 'snapshot.br', {
    sources: { '.': { name: 'top-pkg', version: '9.9.9', files: { 'src/entry.js': 'export const x = 1\n' } }, 'tools/foo_node_modules': { ...tool, files: { 'index.js': 'export const t = 1\n' } } },
    reason: { run: ['src/entry.js', 'tools/foo_node_modules/index.js', 'node_modules/foo/index.js'] },
  })
  t.assert.deepStrictEqual(collectPackages([lock, bundle]).map((p) => `${p.name}@${p.version}`), ['bar@4.5.6', 'baz@0.0.1', 'foo@1.2.3', 'foo@2.0.0'])
  t.assert.deepStrictEqual([...reasonIndex([bundle]).byPkg.keys()], ['foo@2.0.0'])
}))

// A bundle of every ecosystem a dependency is tagged with: an npm package, a vendored crate, a
// Composer package, a Soldeer package and a GitHub repo (Foundry's lib/), beside first-party code.
const ECOSYSTEMS_BUNDLE = {
  sources: {
    '.': { name: 'top-pkg', version: '9.9.9', files: { 'src/entry.js': '' } },
    'vendor/serde': { name: 'serde', version: '1.0.100', ecosystem: 'cargo', files: { 'src/lib.rs': '', 'Cargo.toml': '' } },
    // Only what cargo vendored beside the code: no code of it ships.
    'vendor/unused': { name: 'unused', version: '1.0.0', ecosystem: 'cargo', files: { 'Cargo.toml': '', '.cargo-checksum.json': '{}' } },
    'crates/own': { name: 'own', version: '0.1.0', files: { 'src/lib.rs': '' } },
    'vendor/monolog/monolog': { name: 'monolog/monolog', version: '2.9.1', ecosystem: 'composer', files: { 'src/Logger.php': '' } },
    'vendor/acme/tools': { name: 'acme/tools', version: 'dev-main', ecosystem: 'composer', files: { 'src/Tool.php': '' } },
    'dependencies/forge-std-1.9.2': { name: 'forge-std', version: '1.9.2', ecosystem: 'soldeer', files: { 'src/Test.sol': '', 'foundry.toml': '' } },
    'lib/openzeppelin-contracts': { name: 'OpenZeppelin/openzeppelin-contracts', version: '4.9.0', ecosystem: 'github', files: { 'contracts/token/ERC20.sol': '', 'package.json': '{}' } },
  },
  modules: {
    'node_modules/foo': { name: 'foo', version: '2.0.0', ecosystem: 'npm', files: { 'index.js': '' } },
    // An untagged node_modules bucket, as artifacts from before the tag hold: npm's.
    'node_modules/serde': { name: 'serde', version: '1.0.100', files: { 'index.js': '' } },
  },
  formats: {},
}

test('collectPackages takes every ecosystem a dependency is tagged with, and no first-party package', withTmp((t, tmp) => {
  const bundle = writeBundle(tmp, 'snapshot.br', ECOSYSTEMS_BUNDLE)
  t.assert.deepStrictEqual(collectPackages([bundle]), [
    { ecosystem: 'cargo', name: 'serde', version: '1.0.100' },
    { ecosystem: 'composer', name: 'acme/tools', version: 'dev-main' },
    { ecosystem: 'composer', name: 'monolog/monolog', version: '2.9.1' },
    { ecosystem: 'github', name: 'OpenZeppelin/openzeppelin-contracts', version: '4.9.0' },
    { ecosystem: 'npm', name: 'foo', version: '2.0.0' },
    { ecosystem: 'npm', name: 'serde', version: '1.0.100' },
    { ecosystem: 'soldeer', name: 'forge-std', version: '1.9.2' },
  ])
  // One crate and one npm package of a name and version are two packages, each with its reasons.
  const reasoned = writeBundle(tmp, 'reasoned.br', { ...ECOSYSTEMS_BUNDLE, reason: { run: ['node_modules/serde/index.js'], webpack: ['vendor/serde/src/lib.rs', 'vendor/serde/Cargo.toml'] } })
  t.assert.deepStrictEqual(Object.fromEntries([...reasonIndex([reasoned]).byPkg].map(([key, set]) => [key, [...set]])), { 'serde@1.0.100': ['run'], 'cargo:serde@1.0.100': ['webpack'] })
}))

test('collectPackages skips bundle modules without name/version (v0 legacy)', withTmp((t, tmp) => {
  const path = join(tmp, 'legacy.br')
  const legacy = {
    version: 0,
    config: { scope: 'full' },
    formats: {},
    imports: {},
    sources: { 'node_modules/foo/index.js': 'x' },
  }
  writeFileSync(path, brotliCompressSync(Buffer.from(JSON.stringify(legacy))))
  t.assert.deepStrictEqual(collectPackagesFromFile(path), [])
}))

test('collectPackages deduplicates across files', withTmp((t, tmp) => {
  const lock = writeLock(tmp)
  const bundle = writeBundle(tmp)
  const pkgs = collectPackages([lock, bundle])
  // foo appears in both at different versions, both should remain
  t.assert.deepStrictEqual(pkgs, [
    { ecosystem: 'npm', name: 'bar', version: '4.5.6' },
    { ecosystem: 'npm', name: 'baz', version: '0.0.1' },
    { ecosystem: 'npm', name: 'foo', version: '1.2.3' },
    { ecosystem: 'npm', name: 'foo', version: '2.0.0' },
  ])
}))

test('collectPackages dedupes exact name+version duplicates', withTmp((t, tmp) => {
  const a = writeLock(tmp, 'a.json')
  const b = writeLock(tmp, 'b.json')
  const pkgs = collectPackages([a, b])
  t.assert.equal(pkgs.length, 2)
}))

// --- audit corrections: only recorded real-code evidence counts as presence ---

test('collectPackages skips ws recorded only as its noop browser.js (+ manifest)', withTmp((t, tmp) => {
  // The real shape: ws bundled only through `-> ws/browser.js` (a throw-only stub)
  // records browser.js + the resolver-read package.json. None of ws's real code
  // ships, so it is not audited; foo (real code recorded) is.
  const bundle = writeBundle(tmp, 'ws.br', {
    modules: {
      'node_modules/ws': { name: 'ws', version: '7.5.9', files: { 'browser.js': '// noop\n', 'package.json': '{}' } },
      'node_modules/foo': { name: 'foo', version: '2.0.0', files: { 'index.js': '// f\n' } },
    },
  })
  t.assert.deepStrictEqual(collectPackages([bundle]), [{ ecosystem: 'npm', name: 'foo', version: '2.0.0' }])
}))

test('collectPackages keeps ws when any real file of it is recorded', withTmp((t, tmp) => {
  const bundle = writeBundle(tmp, 'ws.br', {
    modules: {
      'node_modules/ws': { name: 'ws', version: '7.5.9', files: { 'browser.js': '// noop\n', 'lib.js': '// real\n', 'package.json': '{}' } },
    },
  })
  t.assert.deepStrictEqual(collectPackages([bundle]), [{ ecosystem: 'npm', name: 'ws', version: '7.5.9' }])
}))

test('collectPackages flags recorded code even when no import edge targets it', withTmp((t, tmp) => {
  // Entry and `add`-consumer files are recorded with NO in-edge in the resolution
  // graph -- presence is recorded-files-based, never edge-based, so real code
  // stays audited even when the graph doesn't reach it.
  const bundle = writeBundle(tmp, 'noedge.br', {
    modules: {
      'node_modules/added': { name: 'added', version: '1.0.0', files: { 'index.js': '// preloaded\n' } },
      'node_modules/foo': { name: 'foo', version: '2.0.0', files: { 'index.js': '// f\n' } },
    },
    imports: { '*': { 'src/entry.js': { foo: 'node_modules/foo/index.js' } } },
  })
  t.assert.deepStrictEqual(collectPackages([bundle]), [
    { ecosystem: 'npm', name: 'added', version: '1.0.0' },
    { ecosystem: 'npm', name: 'foo', version: '2.0.0' },
  ])
}))

test('collectPackages does not correct ws versions outside the verified range', withTmp((t, tmp) => {
  // The stub is only verified up to the range pinned in audit-corrections.js; a
  // newer ws stays audited even when recorded only as browser.js.
  const bundle = writeBundle(tmp, 'ws-next.br', {
    modules: {
      'node_modules/ws': { name: 'ws', version: '8.22.1', files: { 'browser.js': '// ?\n', 'package.json': '{}' } },
    },
  })
  t.assert.deepStrictEqual(collectPackages([bundle]), [{ ecosystem: 'npm', name: 'ws', version: '8.22.1' }])
}))

test('collectPackages skips node-fetch recorded only as browser.js (<= 2.7.0)', withTmp((t, tmp) => {
  // node-fetch's browser.js just re-exports the native fetch; it carries none of
  // the node-fetch implementation. Corrected through 2.7.0 (the last with it).
  const bundle = writeBundle(tmp, 'nf.br', {
    modules: {
      'node_modules/node-fetch': { name: 'node-fetch', version: '2.7.0', files: { 'browser.js': '// native fetch\n', 'package.json': '{}' } },
    },
  })
  t.assert.deepStrictEqual(collectPackages([bundle]), [])
}))

test('collectPackages keeps node-fetch 3.x (no browser.js correction)', withTmp((t, tmp) => {
  const bundle = writeBundle(tmp, 'nf3.br', {
    modules: {
      'node_modules/node-fetch': { name: 'node-fetch', version: '3.3.2', files: { 'src.js': '// impl\n' } },
    },
  })
  t.assert.deepStrictEqual(collectPackages([bundle]), [{ ecosystem: 'npm', name: 'node-fetch', version: '3.3.2' }])
}))

test('collectPackages corrections are package-specific', withTmp((t, tmp) => {
  // A browser.js recorded in any OTHER package still counts as present.
  const bundle = writeBundle(tmp, 'other.br', {
    modules: {
      'node_modules/other': { name: 'other', version: '1.0.0', files: { 'browser.js': '// b\n' } },
    },
  })
  t.assert.deepStrictEqual(collectPackages([bundle]), [{ ecosystem: 'npm', name: 'other', version: '1.0.0' }])
}))

test('collectPackages never counts a package.json manifest as presence', withTmp((t, tmp) => {
  // A package recorded only through its manifest (a resolver/metadata read, or a
  // `require('pkg/package.json')`) ships none of its code -- not audited.
  const bundle = writeBundle(tmp, 'manifest.br', {
    modules: {
      'node_modules/meta-only': { name: 'meta-only', version: '1.0.0', files: { 'package.json': '{}' } },
    },
  })
  t.assert.deepStrictEqual(collectPackages([bundle]), [])
}))

test('collectPackages applies the same evidence rule to lockfiles', withTmp((t, tmp) => {
  // A ws attested as only its browser.js (+package.json) is corrected away; foo
  // (real code attested) stays audited.
  const lock = writeLock(tmp, 'ws.lock.json', {
    modules: {
      'node_modules/ws': { name: 'ws', version: '8.22.0', files: { 'browser.js': 'sha512-w', 'package.json': 'sha512-p' } },
      'node_modules/foo': { name: 'foo', version: '1.2.3', files: { 'index.js': 'sha512-y', 'package.json': 'sha512-p' } },
    },
  })
  t.assert.deepStrictEqual(collectPackages([lock]), [{ ecosystem: 'npm', name: 'foo', version: '1.2.3' }])
}))

test('CORRECTIONS list each verified copy by the integrity a stasis lockfile records for it', (t) => {
  // ws 8.22.0's browser.js, byte for byte: a lockfile attesting it records this integrity, and a
  // tool holding the file's bytes (a tree @preventive/deptree lays out) can check them against it.
  const stub = "'use strict';\n\nmodule.exports = function () {\n  throw new Error(\n    'ws does not work in the browser. Browser clients must use the native ' +\n      'WebSocket object'\n  );\n};\n"
  const ws = CORRECTIONS.find((c) => c.ecosystem === 'npm' && c.name === 'ws')
  t.assert.ok(ws.integrity.includes(sha512integrity(stub)))
  t.assert.equal(isEvidenceFile('ws', '8.22.0', ws.file), false)
  for (const { integrity } of CORRECTIONS) {
    t.assert.ok(integrity.length > 0)
    t.assert.equal(new Set(integrity).size, integrity.length)
    for (const one of integrity) t.assert.match(one, /^sha512-[\d+/A-Za-z]{86}==$/)
  }
})

test('isEvidenceFile corrects a file only in its own ecosystem', (t) => {
  // A Soldeer package or GitHub repo named like an npm package is not that package.
  t.assert.equal(isEvidenceFile('ws', '8.22.0', 'browser.js', 'npm'), false)
  t.assert.equal(isEvidenceFile('ws', '8.22.0', 'browser.js', 'soldeer'), true)
  t.assert.equal(isEvidenceFile('ws', '8.22.0', 'browser.js', 'github'), true)
})

test('collectReasons excludes a consumer that recorded only corrected files', withTmp((t, tmp) => {
  // webpack shipped nothing of ws but the stub (+ manifest): none of ws's real
  // code is in its bundle, so webpack is not one of ws's reasons; run (which
  // bundled the real index.js) is.
  const bundle = writeBundle(tmp, 'wsreason.br', {
    modules: {
      'node_modules/ws': { name: 'ws', version: '7.5.9', files: { 'browser.js': '// noop\n', 'index.js': '// real\n', 'package.json': '{}' } },
    },
    reason: {
      webpack: ['node_modules/ws/browser.js', 'node_modules/ws/package.json'],
      run: ['node_modules/ws/index.js'],
    },
  })
  t.assert.deepStrictEqual([...reasonIndex([bundle]).byPkg.get('ws@7.5.9')], ['run'])
}))

test('collectPackagesFromFile rejects unknown JSON shape with a lockfile-specific error', withTmp((t, tmp) => {
  const file = join(tmp, 'junk.json')
  writeFileSync(file, JSON.stringify({ hello: 'world' }))
  t.assert.throws(() => collectPackagesFromFile(file), /Failed to parse stasis lockfile/)
}))

test('collectPackagesFromFile rejects non-brotli non-JSON binary with a bundle-specific error', withTmp((t, tmp) => {
  const file = join(tmp, 'junk.bin')
  writeFileSync(file, Buffer.from([0xff, 0xfe, 0xfd, 0xfc]))
  t.assert.throws(() => collectPackagesFromFile(file), /Failed to read .* as a stasis bundle/)
}))

test('collectPackagesFromFile reports a clean error when the input is missing', (t) => {
  const file = join(tmpdir(), 'definitely-does-not-exist-stasis.lock.json')
  t.assert.throws(() => collectPackagesFromFile(file), /File not found:/)
})

test('collectPackagesFromFile refuses a bundle with bytes after its brotli stream', withTmp((t, tmp) => {
  const file = join(tmp, 'trailing.br')
  const stream = brotliCompressSync(JSON.stringify({ version: 1, config: { scope: 'full' }, entries: [], sources: {}, formats: {}, imports: {} }))
  writeFileSync(file, stream)
  t.assert.doesNotThrow(() => collectPackagesFromFile(file))
  for (const tail of [Buffer.of(0), Buffer.from('junk'), stream]) {
    writeFileSync(file, Buffer.concat([stream, tail]))
    t.assert.throws(() => collectPackagesFromFile(file), /Failed to read .* as a stasis bundle \(bytes after its brotli stream\)/)
  }
}))

test('collectPackagesFromFile wraps brotli-valid but JSON-corrupt bundles', withTmp((t, tmp) => {
  const file = join(tmp, 'corrupt.br')
  writeFileSync(file, brotliCompressSync(Buffer.from('not valid json {')))
  t.assert.throws(() => collectPackagesFromFile(file), /Failed to parse stasis bundle/)
}))

test('collectPackagesFromFile accepts a bundle carrying only resources', withTmp((t, tmp) => {
  const file = join(tmp, 'resources.br')
  const json = {
    version: 1,
    config: { scope: 'full' },
    sources: {
      '.': { name: 'top', version: '1.0.0', files: { 'a.bin': 'AAA=' } },
    },
    modules: {
      'node_modules/lib': { name: 'lib', version: '3.2.1', files: { 'b.bin': 'BBB=' } },
    },
    // Resources are tagged per-file in the unified bundle; no code => no entries.
    formats: { 'a.bin': 'resource:base64', 'node_modules/lib/b.bin': 'resource:base64' },
    imports: {},
  }
  writeFileSync(file, brotliCompressSync(Buffer.from(JSON.stringify(json))))
  t.assert.deepStrictEqual(collectPackagesFromFile(file), [{ ecosystem: 'npm', name: 'lib', version: '3.2.1' }])
}))

test('collectPackages does not collapse different packages at the same version', withTmp((t, tmp) => {
  const file = join(tmp, 'lock.json')
  writeFileSync(file, JSON.stringify({
    version: 0,
    config: { scope: 'node_modules' },
    modules: {
      'node_modules/a': { name: 'a', version: '1.0.0', files: { 'i.js': 'sha512-x' } },
      'node_modules/b': { name: 'b', version: '1.0.0', files: { 'i.js': 'sha512-y' } },
    },
    imports: {},
    formats: {},
  }))
  t.assert.deepStrictEqual(collectPackages([file]), [
    { ecosystem: 'npm', name: 'a', version: '1.0.0' },
    { ecosystem: 'npm', name: 'b', version: '1.0.0' },
  ])
}))

test('collectReasons maps a bundle reason map to node_modules packages', withTmp((t, tmp) => {
  const file = writeBundle(tmp, 'r.br', {
    reason: {
      run: ['node_modules/foo/index.js'],
      // src/entry.js is a workspace source (not node_modules) and must be ignored
      webpack: ['node_modules/baz/index.js', 'node_modules/foo/index.js', 'src/entry.js'],
    },
  })
  const reasons = reasonIndex([file]).byPkg
  t.assert.deepStrictEqual([...reasons.get('foo@2.0.0')].toSorted(), ['run', 'webpack'])
  t.assert.deepStrictEqual([...reasons.get('baz@0.0.1')].toSorted(), ['webpack'])
}))

test('collectReasons returns nothing for a lockfile (no reason map)', withTmp((t, tmp) => {
  const file = writeLock(tmp)
  t.assert.equal(reasonIndex([file]).byPkg.size, 0)
}))

test('collectReasons returns nothing for a bundle without a reason map', withTmp((t, tmp) => {
  const file = writeBundle(tmp)
  t.assert.equal(reasonIndex([file]).byPkg.size, 0)
}))

test('collectReasons unions reasons across multiple files', withTmp((t, tmp) => {
  const a = writeBundle(tmp, 'a.br', { reason: { run: ['node_modules/foo/index.js'] } })
  const b = writeBundle(tmp, 'b.br', { reason: { webpack: ['node_modules/foo/index.js'] } })
  const reasons = reasonIndex([a, b]).byPkg
  t.assert.deepStrictEqual([...reasons.get('foo@2.0.0')].toSorted(), ['run', 'webpack'])
}))

// A row as @preventive/upstream's advisories() answers it.
const found = (name, versions, fields = {}) => ({ ecosystem: 'npm', name, source: 'registry', id: 'GHSA-aaaa-bbbb-cccc', aliases: [], cwe: [], range: '*', versions, ...fields })

test('flattenAdvisories sorts by severity then package', (t) => {
  const result = [
    found('bar', ['1.0.0'], { severity: 'critical', title: 'aaa', range: '<5' }),
    found('foo', ['1.0.0'], { severity: 'low', title: 't1', range: '<2' }),
    found('foo', ['1.0.0'], { severity: 'critical', title: 't2', range: '<2' }),
  ]
  const rows = flattenAdvisories(result)
  t.assert.deepStrictEqual(rows.map((r) => [r.severity, r.package, r.title]), [
    ['critical', 'bar', 'aaa'],
    ['critical', 'foo', 't2'],
    ['low', 'foo', 't1'],
  ])
})

test('flattenAdvisories rates `malware`, above critical, what advisories() flags as malware, whatever its source rates it', (t) => {
  const rows = flattenAdvisories([
    found('bad', ['1.0.0'], { severity: 'critical', title: 'a vulnerability' }),
    // OSV's record of a malicious package, which rates none.
    found('evil', ['1.0.0'], { source: 'osv', id: 'MAL-2025-20690', title: 'Malicious code in evil (npm)', severity: undefined, malware: true }),
    // GitHub's malware advisory, rated high, as npm's registry has ua-parser-js's.
    found('hijacked', ['0.7.29'], { id: 'GHSA-pjwm-rvh2-c87w', title: 'Embedded malware in hijacked', severity: 'high', cwe: ['CWE-506', 'CWE-912'], malware: true }),
    found('backdoor', ['1.0.0'], { severity: 'moderate', title: 'a debug endpoint', cwe: ['CWE-912'] }),
  ])
  t.assert.deepStrictEqual(rows.map((r) => [r.severity, r.package]), [['malware', 'evil'], ['malware', 'hijacked'], ['critical', 'bad'], ['moderate', 'backdoor']])
})

test('flattenAdvisories lists the covered versions and carries range, title, id and source', (t) => {
  const rows = flattenAdvisories([found('foo', ['1.0.0', '1.5.0'], { severity: 'high', title: 'x', range: '<2' })])
  t.assert.deepStrictEqual(rows, [{ ecosystem: 'npm', package: 'foo', installed: '1.0.0, 1.5.0', vulnerable: '<2', severity: 'high', title: 'x', id: 'GHSA-aaaa-bbbb-cccc', source: 'registry', reason: '' }])
})

test('flattenAdvisories joins the reasons of the affected versions, sorted', (t) => {
  // foo@3.0.0 is installed too, but the advisory covers only 1.0.0: only its reasons show,
  // ordered plugins then run.
  const result = [found('foo', ['1.0.0'], { severity: 'high', title: 'x', range: '<2' })]
  const reasons = new Map([
    ['foo@1.0.0', new Set(['run', 'webpack'])],
    ['foo@3.0.0', new Set(['metro'])],
  ])
  const rows = flattenAdvisories(result, reasons)
  t.assert.equal(rows.length, 1)
  t.assert.equal(rows[0].installed, '1.0.0')
  t.assert.equal(rows[0].reason, 'webpack, run')
})

test('flattenAdvisories leaves reason empty when a package has none', (t) => {
  const rows = flattenAdvisories([found('foo', ['1.0.0'], { severity: 'high', title: 'x', range: '<2' })])
  t.assert.equal(rows[0].reason, '')
})

test('flattenAdvisories uses the --why paths (newline-joined) as the reason cell', (t) => {
  const result = [found('foo', ['1.0.0'], { severity: 'high', title: 'x' })]
  const why = new Map([['foo@1.0.0', new Set(['run: a -> foo', 'webpack: b -> foo'])]])
  const rows = flattenAdvisories(result, undefined, why)
  // The why map wins over the (absent) consumer list; consumers order plugins then run.
  t.assert.equal(rows[0].reason, 'webpack: b -> foo\nrun: a -> foo')
})

test('flattenAdvisories orders --why consumers plugins -> run -> add', (t) => {
  const result = [found('foo', ['1.0.0'], { severity: 'high', title: 'x' })]
  const why = new Map([['foo@1.0.0', new Set(['add: foo', 'run: foo', 'metro: a -> foo'])]])
  const rows = flattenAdvisories(result, undefined, why)
  t.assert.equal(rows[0].reason, 'metro: a -> foo\nrun: foo\nadd: foo')
})

test('flattenAdvisories groups a consumer\'s --why lines across affected versions', (t) => {
  const result = [found('foo', ['1.0.0', '2.0.0'], { severity: 'high', title: 'x' })]
  // Each version contributes a metro and a run line; unioned naively they would
  // interleave (metro, run, metro). Grouping keeps all metro lines together, then run.
  const why = new Map([
    ['foo@1.0.0', new Set(['metro: a -> foo', 'run: foo'])],
    ['foo@2.0.0', new Set(['metro: b -> foo', 'run: foo'])],
  ])
  const rows = flattenAdvisories(result, undefined, why)
  t.assert.equal(rows[0].reason, 'metro: a -> foo\nmetro: b -> foo\nrun: foo')
})

test('flattenAdvisories --reason narrows the consumer list and drops unrelated rows', (t) => {
  const result = [
    found('bar', ['1.0.0'], { severity: 'low', title: 'y' }),
    found('foo', ['1.0.0'], { severity: 'high', title: 'x' }),
  ]
  const reasons = new Map([
    ['foo@1.0.0', new Set(['run', 'webpack'])],
    ['bar@1.0.0', new Set(['webpack'])],
  ])
  const rows = flattenAdvisories(result, reasons, null, 'run')
  // bar is only webpack -> dropped; foo's cell is narrowed to run.
  t.assert.deepStrictEqual(rows.map((r) => [r.package, r.reason]), [['foo', 'run']])
})

test('flattenAdvisories takes a namespaced consumer (`bundle:metro`) whole', (t) => {
  const result = [
    found('bar', ['1.0.0'], { severity: 'low', title: 'y' }),
    found('foo', ['1.0.0'], { severity: 'high', title: 'x' }),
  ]
  // --why: a line splits at its first `: `, so `bundle:metro` groups apart from `bundle`.
  const why = new Map([['foo@1.0.0', new Set(['bundle:metro: a -> foo', 'run: foo', 'bundle: b -> foo', 'bundle:metro: c -> foo'])]])
  t.assert.equal(flattenAdvisories([result[1]], undefined, why)[0].reason, 'bundle: b -> foo\nbundle:metro: a -> foo\nbundle:metro: c -> foo\nrun: foo')
  // --reason=bundle:metro matches that key alone, not `bundle`.
  const reasons = new Map([
    ['foo@1.0.0', new Set(['bundle:metro', 'run'])],
    ['bar@1.0.0', new Set(['bundle'])],
  ])
  t.assert.deepStrictEqual(flattenAdvisories(result, reasons, null, 'bundle:metro').map((r) => [r.package, r.reason]), [['foo', 'bundle:metro']])
})

test('formatTable renders a multiline cell across physical rows', (t) => {
  const out = formatTable([{ a: 'x', b: 'l1\nl2' }], ['a', 'b'], { multiline: ['b'] })
  const lines = out.split('\n')
  // top border + header + separator + 2 body lines + bottom border
  t.assert.equal(lines.length, 6)
  t.assert.match(lines[3], /│ x +│ l1 +│/u)
  t.assert.match(lines[4], /│ +│ l2 +│/u) // the 'a' cell is blank on the continuation row
})

test('printAuditReport renders the --why reason column across multiple lines', (t) => {
  const out = []
  printAuditReport(
    {
      why: true,
      packages: [{ name: 'foo', version: '1.0.0' }],
      rows: [{ severity: 'high', package: 'foo', installed: '1.0.0', vulnerable: '*', title: 't', id: 'GHSA-aaaa-bbbb-cccc', reason: 'run: a -> foo\nrun: b -> foo' }],
    },
    { out: { write: (s) => out.push(s) }, err: { write: () => {} } }
  )
  const text = stripVTControlCharacters(out.join(''))
  t.assert.equal(text.split('\n').filter((l) => l.includes('-> foo')).length, 2)
})

test('printAuditReport shows a reason column when a row has reasons', (t) => {
  const out = []
  printAuditReport(
    {
      packages: [{ name: 'foo', version: '1.0.0' }],
      rows: [{ severity: 'high', package: 'foo', installed: '1.0.0', vulnerable: '<2', title: 't', id: 'GHSA-aaaa-bbbb-cccc', reason: 'run, webpack' }],
    },
    { out: { write: (s) => out.push(s) }, err: { write: () => {} } }
  )
  const text = stripVTControlCharacters(out.join(''))
  t.assert.match(text, /│ reason\s+│/u)
  t.assert.match(text, /run, webpack/u)
})

test('printAuditReport omits the reason column when no row has reasons', (t) => {
  const out = []
  printAuditReport(
    {
      packages: [{ name: 'foo', version: '1.0.0' }],
      rows: [{ severity: 'high', package: 'foo', installed: '1.0.0', vulnerable: '<2', title: 't', id: 'GHSA-aaaa-bbbb-cccc', reason: '' }],
    },
    { out: { write: (s) => out.push(s) }, err: { write: () => {} } }
  )
  t.assert.doesNotMatch(stripVTControlCharacters(out.join('')), /reason/u)
})

test('printAuditReport hides the reason column under --reason without --why', (t) => {
  const out = []
  printAuditReport(
    {
      reason: 'run',
      packages: [{ name: 'foo', version: '1.0.0' }],
      // Every cell would just repeat the filter value ('run'), so the column is noise.
      rows: [{ severity: 'high', package: 'foo', installed: '1.0.0', vulnerable: '<2', title: 't', id: 'GHSA-aaaa-bbbb-cccc', reason: 'run' }],
    },
    { out: { write: (s) => out.push(s) }, err: { write: () => {} } }
  )
  t.assert.doesNotMatch(stripVTControlCharacters(out.join('')), /reason/u)
})

test('printAuditReport keeps the reason column under --reason WITH --why', (t) => {
  const out = []
  printAuditReport(
    {
      reason: 'run',
      why: true,
      packages: [{ name: 'foo', version: '1.0.0' }],
      rows: [{ severity: 'high', package: 'foo', installed: '1.0.0', vulnerable: '<2', title: 't', id: 'GHSA-aaaa-bbbb-cccc', reason: 'run: a -> foo' }],
    },
    { out: { write: (s) => out.push(s) }, err: { write: () => {} } }
  )
  const text = stripVTControlCharacters(out.join(''))
  t.assert.match(text, /│ reason/u)
  t.assert.match(text, /run: a -> foo/u)
})

test('printAuditReport summarizes the alerts by severity, most severe first', (t) => {
  const err = []
  const row = (severity) => ({ severity, package: 'foo', installed: '1.0.0', vulnerable: '*', title: 't', id: 'GHSA-aaaa-bbbb-cccc', reason: '' })
  printAuditReport(
    { packages: [{ name: 'foo', version: '1.0.0' }, { name: 'bar', version: '1.0.0' }, { name: 'baz', version: '1.0.0' }], rows: [row('critical'), row('high'), row('high'), row('low'), row('')] },
    { out: { write: () => {} }, err: { write: (s) => err.push(s) }, colors: false }
  )
  t.assert.equal(err.join(''), '\nScanned 3 packages: 5 alerts (1 critical, 2 high, 1 low, 1 unrated)\n', 'after the table, a blank line between')
})

test('printAuditReport reports 0 alerts and prints no table', (t) => {
  const out = []
  const err = []
  printAuditReport({ packages: [{ name: 'foo', version: '1.0.0' }], rows: [] }, { out: { write: (s) => out.push(s) }, err: { write: (s) => err.push(s) }, colors: false })
  t.assert.equal(err.join(''), 'Scanned 1 package: 0 alerts\n')
  t.assert.deepStrictEqual(out, [])
})

test('printAuditReport hints when nothing was scanned', (t) => {
  const lines = []
  const err = { write: (s) => lines.push(s) }
  printAuditReport({ packages: [], rows: [] }, { out: { write: () => {} }, err, colors: false })
  t.assert.equal(lines.join(''), 'Scanned 0 packages\nNo dependencies found in the input files\n')
})

test('printAuditReport shows the ecosystem column where a row is not npm, and lists what was not audited', (t) => {
  const row = (ecosystem, pkg) => ({ ecosystem, package: pkg, installed: '1.0.0', vulnerable: '<2', severity: 'high', title: 't', id: 'GHSA-aaaa-bbbb-cccc', reason: '' })
  const print = (report) => {
    const out = []
    const err = []
    printAuditReport(report, { out: { write: (s) => out.push(s) }, err: { write: (s) => err.push(s) }, colors: false })
    return { out: out.join(''), err: err.join('') }
  }
  const npmOnly = print({ packages: [{}], rows: [row('npm', 'foo')] })
  t.assert.match(npmOnly.out.split('\n')[1], /^│ severity +│ package +│/u)
  const mixed = print({
    packages: [{}, {}, {}],
    skipped: [{ ecosystem: 'composer', name: 'acme/tools', version: 'dev-main', because: 'a Composer dev version, which no advisory database lists' }],
    rows: [row('npm', 'foo'), row('cargo', 'serde')],
  })
  t.assert.match(mixed.out.split('\n')[1], /^│ severity +│ ecosystem +│ package +│/u)
  t.assert.match(mixed.out, /│ cargo +│ serde +│/u)
  t.assert.equal(mixed.err, '\nNot audited:\n  composer acme/tools@dev-main  a Composer dev version, which no advisory database lists\n\nScanned 3 packages: 2 alerts (2 high)\n')
})

test('formatTable produces a boxed table with header and separator', (t) => {
  const out = formatTable(
    [
      { a: 'x', b: 'yyy' },
      { a: 'xxx', b: 'y' },
    ],
    ['a', 'b']
  )
  const lines = out.split('\n')
  t.assert.equal(lines.length, 6)
  t.assert.match(lines[0], /^┌─+┬─+┐$/u)
  t.assert.match(lines[1], /^│ a +│ b +│$/u)
  t.assert.match(lines[2], /^├─+┼─+┤$/u)
  t.assert.match(lines[5], /^└─+┴─+┘$/u)
})

// A table's rows as printed, each its cells.
const rowsOf = (text) => text.split('\n').filter((line) => line.startsWith('│ ')).map((line) => line.slice(2, -2).split(' │ ').map((cell) => cell.trim()))

test('formatTable fits `width` by wrapping the `wrap` columns at spaces, the widest first, a word whole where it can be', (t) => {
  const rows = [{ id: 'GHSA-aaaa-bbbb-cccc', title: 'brace-expansion Regular Expression Denial of Service vulnerability', reason: 'run: minimatch -> brace-expansion\nwebpack: glob -> ... -> brace-expansion' }]
  const columns = ['id', 'title', 'reason']
  t.assert.equal(formatTable(rows, columns, { multiline: ['reason'], wrap: ['title', 'reason'] }).split('\n').length, 6, 'no width, no wrapping')
  const out = formatTable(rows, columns, { multiline: ['reason'], wrap: ['title', 'reason'], width: 72 })
  t.assert.ok(out.split('\n').every((line) => line.length <= 72), out)
  t.assert.deepStrictEqual(rowsOf(out).slice(1), [
    ['GHSA-aaaa-bbbb-cccc', 'brace-expansion', 'run: minimatch ->'],
    ['', 'Regular Expression', 'brace-expansion'],
    ['', 'Denial of Service', 'webpack: glob -> ...'],
    ['', 'vulnerability', '-> brace-expansion'],
  ])
  t.assert.ok(out.includes('│   -> brace-expansion │'), 'an entry\'s further lines indented, so they read as its own')
  // Too narrow for its words: no column narrows past its longest one, nor a fixed column at all.
  const narrow = formatTable(rows, columns, { multiline: ['reason'], wrap: ['title', 'reason'], width: 20 })
  t.assert.ok(rowsOf(narrow).flat().includes('brace-expansion'), narrow)
  t.assert.ok(rowsOf(narrow).flat().includes('GHSA-aaaa-bbbb-cccc'), narrow)
  // A word longer than any column takes is cut.
  const long = formatTable([{ a: 'x'.repeat(30) }], ['a'], { wrap: ['a'], width: 10 })
  t.assert.deepStrictEqual(rowsOf(long).slice(1).map(([a]) => a), ['x'.repeat(20), 'x'.repeat(10)])
})

test('formatTable fits a --why cell of 2000 chains of 40 packages, more words than one call takes arguments', (t) => {
  const chain = Array.from({ length: 40 }, (_, i) => `package-${i}`).join(' -> ')
  const reason = Array.from({ length: 2000 }, (_, i) => `run: head-${i} -> ${chain}`).join('\n')
  const out = formatTable([{ severity: 'high', package: 'foo', reason }], ['severity', 'package', 'reason'], { multiline: ['reason'], wrap: ['reason'], width: 100 })
  t.assert.ok(out.split('\n').every((line) => line.length <= 100))
  t.assert.ok(out.split('\n').length > 2000 * 4, 'each chain wrapped')
})

test('printAuditReport: severities in colour, the header bold and the box dimmed, the summary coloured, where asked; the widths those of the text unstyled', (t) => {
  const row = (severity, pkg) => ({ ecosystem: 'npm', package: pkg, installed: '1.0.0', vulnerable: '<2', severity, title: 't', id: 'GHSA-aaaa-bbbb-cccc', reason: '' })
  const report = { packages: [{}, {}, {}, {}, {}], rows: [row('critical', 'a'), row('high', 'b'), row('moderate', 'c'), row('low', 'd'), row('', 'e')] }
  const print = (colors) => {
    const text = { out: '', err: '' }
    printAuditReport(report, { out: { write: (s) => { text.out += s } }, err: { write: (s) => { text.err += s } }, colors })
    return text
  }
  const plain = print(false)
  t.assert.equal(plain.out, stripVTControlCharacters(plain.out), 'no colours where not asked')
  t.assert.deepStrictEqual(rowsOf(plain.out).map(([severity]) => severity), ['severity', 'critical', 'high', 'moderate', 'low', 'unrated'], 'one without a severity unrated, as the summary counts it')
  const painted = print(true)
  const styled = (format, text) => styleText(format, text, { validateStream: false })
  const bar = styled(DIM, '│')
  t.assert.ok(painted.out.includes(`${bar} ${styled(['bold', 'magenta'], 'critical')} ${bar} ${styled('bold', 'a')} `), painted.out)
  t.assert.ok(painted.out.includes(`${bar} ${styled(['bold', 'red'], 'high')}     ${bar}`), 'high in red')
  t.assert.ok(painted.out.includes(`${bar} ${styled('yellow', 'moderate')} ${bar}`), 'moderate in yellow')
  t.assert.ok(painted.out.includes(`${bar} ${styled('cyan', 'low')}      ${bar}`), 'low in cyan')
  t.assert.ok(painted.out.includes(`${bar} ${styled(DIM, 'unrated')}  ${bar}`), 'unrated dimmed')
  t.assert.ok(painted.out.includes(`${bar} ${styled('bold', 'severity')} ${bar}`), 'the header bold')
  t.assert.equal(stripVTControlCharacters(painted.out), plain.out, 'its widths those of its text unstyled')
  t.assert.equal(painted.err, `\nScanned 5 packages: ${styled('bold', '5 alerts')} (${styled(['bold', 'magenta'], '1 critical')}, ${styled(['bold', 'red'], '1 high')}, ${styled('yellow', '1 moderate')}, ${styled('cyan', '1 low')}, ${styled(DIM, '1 unrated')})\n`)
  const malware = { out: '', err: '' }
  printAuditReport({ packages: [{}, {}], rows: [row('malware', 'evil'), row('high', 'b')] }, { out: { write: (s) => { malware.out += s } }, err: { write: (s) => { malware.err += s } }, colors: true })
  // Malware a badge, its colour a space wider on either side, in the table and the summary.
  t.assert.ok(malware.out.includes(`${bar} ${styled(['bold', 'white', 'bgRed'], ' malware ')} ${bar} ${styled('bold', 'evil')} `), malware.out)
  t.assert.ok(malware.out.includes(`${bar} ${styled(['bold', 'red'], 'high')}      ${bar}`), 'the column a space wider for it')
  t.assert.equal(malware.err, `\nScanned 2 packages: ${styled('bold', '2 alerts')} (${styled(['bold', 'white', 'bgRed'], ' 1 malware ')}, ${styled(['bold', 'red'], '1 high')})\n`)
  // With no colour, no spaces: they'd only pad the word.
  const uncoloured = { out: '', err: '' }
  printAuditReport({ packages: [{}, {}], rows: [row('malware', 'evil'), row('high', 'b')] }, { out: { write: (s) => { uncoloured.out += s } }, err: { write: (s) => { uncoloured.err += s } }, colors: false })
  t.assert.deepStrictEqual(rowsOf(uncoloured.out).map(([severity]) => severity), ['severity', 'malware', 'high'])
  t.assert.ok(uncoloured.out.includes('│ malware  │ evil'), uncoloured.out)
  t.assert.equal(uncoloured.err, '\nScanned 2 packages: 2 alerts (1 malware, 1 high)\n')
  const none = { err: '' }
  printAuditReport({ packages: [{}], rows: [] }, { out: { write() {} }, err: { write: (s) => { none.err += s } }, colors: true })
  t.assert.equal(none.err, `Scanned 1 package: ${styled(['bold', 'green'], '0 alerts')}\n`)
})

test('printAuditReport: with icons, each id has its source\'s sixel icon drawn before it, over two cells kept blank, and room made below its line', (t) => {
  const row = (source, id) => ({ ecosystem: 'npm', package: 'foo', installed: '1.0.0', vulnerable: '<2', severity: 'high', title: 't', id, source, reason: '' })
  const report = { packages: [{}], rows: [row('registry', 'GHSA-1111-1111-1111'), row('repository', 'GHSA-2222-2222-2222'), row('osv', 'MAL-2025-20690'), row('elsewhere', 'X-1')] }
  const print = (options) => {
    let out = ''
    printAuditReport(report, { out: { write: (s) => { out += s } }, err: { write() {} }, colors: false, ...options })
    return out
  }
  const plain = print()
  t.assert.ok(!plain.includes('\x1bP'), 'none without icons')
  const drawn = print({ icons: true })
  for (const [icon, id] of [[NPM, 'GHSA-1111-1111-1111'], [GITHUB, 'GHSA-2222-2222-2222'], [OSV, 'MAL-2025-20690']]) {
    t.assert.ok(drawn.includes(`\n\n\x1b[2A│ high`) && drawn.includes(`│ \x1b7${icon}\x1b8\x1b[2C ${id}`), id)
  }
  // Seen as a terminal shows it: the icon's cells blank, the borders where they are without icons.
  let shown = drawn.replaceAll('\n\n\x1b[2A', '')
  for (const icon of [NPM, GITHUB, OSV]) shown = shown.replaceAll(`\x1b7${icon}\x1b8\x1b[2C`, '  ')
  t.assert.deepStrictEqual(rowsOf(shown).map((cells) => cells.at(-1)), ['id', 'GHSA-1111-1111-1111', 'GHSA-2222-2222-2222', 'MAL-2025-20690', 'X-1'], 'a source with no icon, its cells blank')
  t.assert.equal(new Set(shown.trimEnd().split('\n').map((line) => line.length)).size, 1, 'every line as wide')
})

test('printAuditReport: with EMOJI, each id has its source\'s emoji in the two cells, as text, with no room made below', (t) => {
  const row = (source, id) => ({ ecosystem: 'npm', package: 'foo', installed: '1.0.0', vulnerable: '<2', severity: 'high', title: 't', id, source, reason: '' })
  const report = { packages: [{}], rows: [row('registry', 'GHSA-1111-1111-1111'), row('repository', 'GHSA-2222-2222-2222'), row('osv', 'MAL-2025-20690'), row('elsewhere', 'X-1')] }
  let out = ''
  printAuditReport(report, { out: { write: (s) => { out += s } }, err: { write() {} }, colors: false, icons: EMOJI })
  t.assert.ok(!out.includes('\x1b'), 'no escapes')
  t.assert.deepStrictEqual(rowsOf(out).map((cells) => cells.at(-1)), ['id', '📦 GHSA-1111-1111-1111', '🐙 GHSA-2222-2222-2222', '🌐 MAL-2025-20690', 'X-1'], 'a source with no emoji, its cells blank')
  // An emoji two cells wide, as its two UTF-16 units are: the borders where they are without one.
  t.assert.equal(new Set(out.trimEnd().split('\n').map((line) => line.length)).size, 1, 'every line as wide')
})

test('printAuditReport: icons the size given, as sixel.js logos() picks them for the terminal\'s cells', (t) => {
  const larger = logos({ height: 34, width: 15.66 })
  let out = ''
  printAuditReport({ packages: [{}], rows: [{ ecosystem: 'npm', package: 'foo', installed: '1.0.0', vulnerable: '<2', severity: 'high', title: 't', id: 'GHSA-1111-1111-1111', source: 'osv', reason: '' }] },
    { out: { write: (s) => { out += s } }, err: { write() {} }, colors: false, icons: larger })
  t.assert.ok(out.includes(`\x1b7${larger.osv}\x1b8\x1b[2C GHSA-1111-1111-1111`), out)
  t.assert.ok(larger.osv.startsWith('\x1bP9;1q"1;1;28;31'), 'the 28-pixel one, lowered by 3')
})

test('printAuditReport: a chain\'s arrows dimmed under --why; the table fitted to a terminal\'s width', (t) => {
  const rows = [{ ecosystem: 'npm', package: 'foo', installed: '1.0.0', vulnerable: '<2', severity: 'high', title: 'A rather long title, of the kind advisories have, that a narrow terminal cannot show on one line', id: 'GHSA-aaaa-bbbb-cccc', reason: 'run: a -> ... -> foo' }]
  let out = ''
  printAuditReport({ why: true, packages: [{}], rows }, { out: { write: (s) => { out += s } }, err: { write() {} }, colors: true })
  t.assert.ok(out.includes(`run: a ${styleText(DIM, '->', { validateStream: false })} ${styleText(DIM, '...', { validateStream: false })} ${styleText(DIM, '->', { validateStream: false })} foo`), out)
  const fitted = (stream) => {
    let text = ''
    printAuditReport({ packages: [{}], rows }, { out: { ...stream, write: (s) => { text += s } }, err: { write() {} }, colors: false })
    return text
  }
  t.assert.ok(fitted({ isTTY: true, columns: 100 }).split('\n').every((line) => line.length <= 100))
  t.assert.equal(fitted({}).split('\n').length, 6, 'a pipe\'s, or a file\'s, unwrapped')
})

// CLI integration. Without CI, which colours what the CLI prints (a padded malware badge, say), and
// with no GitHub token, whatever the environment's: repositories' advisories are asked by default where
// there is one.
const {
  CI: _ci,
  EXODUS_STASIS_LOCK: _l,
  EXODUS_STASIS_SCOPE: _s,
  EXODUS_STASIS_BUNDLE: _b,
  EXODUS_STASIS_BUNDLE_FILE: _bf,
  EXODUS_STASIS_DEBUG: _d,
  GITHUB_TOKEN: _token,
  ...cleanEnv
} = process.env

const runCli = (args, opts = {}) => {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8', env: cleanEnv, ...opts })
  r.stdout = stripVTControlCharacters(r.stdout)
  r.stderr = stripVTControlCharacters(r.stderr)
  return r
}

test('audit with no files prints usage', (t) => {
  const r = runCli(['audit'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Nothing to audit/)
})

test('audit rejects unknown file shape', withTmp((t, tmp) => {
  const file = join(tmp, 'junk.json')
  writeFileSync(file, JSON.stringify({ hello: 'world' }))
  const r = runCli(['audit', file])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Failed to parse stasis lockfile/)
}))

test('audit rejects an unknown flag', (t) => {
  const r = runCli(['audit', '--nope'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Error:/)
})

test('audit --why with no files prints usage', (t) => {
  const r = runCli(['audit', '--why'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Nothing to audit/)
})

test('audit lists a Composer dev version as not audited, asking nothing for it', withTmp((t, tmp) => {
  const file = writeBundle(tmp, 'php.br', {
    sources: { '.': { name: 'app', version: '1.0.0', files: { 'index.php': '' } }, 'vendor/acme/tools': { name: 'acme/tools', version: '1.x-dev', ecosystem: 'composer', files: { 'src/Tool.php': '' } } },
    modules: {},
    formats: {},
  })
  const r = runCli(['audit', '--no-repo-advisories', file])
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.equal(r.stderr, 'Not audited:\n  composer acme/tools@1.x-dev  a Composer dev version, which no advisory database lists\n\nScanned 1 package: 0 alerts\n')
}))

test('audit --reason consumes its value (space form) then reports no files', (t) => {
  // `--reason run` must swallow `run` as the value, leaving no positional file.
  const r = runCli(['audit', '--reason', 'run'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Nothing to audit/)
})

// A preload answering npm's and OSV's batch requests with no advisories, and GitHub with none to
// see, saying for each request to GitHub its path and the token it was sent with.
const GITHUB_SPY = `
globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  if (url.host === 'api.github.com') process.stderr.write(\`github \${url.pathname} \${new Headers(init?.headers).get('authorization')}\\n\`)
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  if (url.href === 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk') return json({})
  if (url.href === 'https://api.osv.dev/v1/querybatch') return json({ results: JSON.parse(init.body).queries.map(() => ({})) })
  return json({ message: 'Not Found' }, 404)
}
`

test("audit --repo-advisories asks GitHub with GITHUB_TOKEN, else with ~/.audit/config.json's token", withTmp((t, tmp) => {
  const spy = join(tmp, 'spy.mjs')
  writeFileSync(spy, GITHUB_SPY)
  const file = writeBundle(tmp, 'snapshot.br', { modules: { 'node_modules/dep': { name: 'dep', version: '1.0.0', repo: { github: 'o/dep' }, files: { 'index.js': '' } } }, formats: {} })
  const audited = join(tmp, 'audited')
  mkdirSync(join(audited, '.audit'), { recursive: true })
  writeFileSync(join(audited, '.audit', 'config.json'), JSON.stringify({ token: 'from-audit' }))
  // `stasis audit --repo-advisories` with `home` as the user's, and `more` in its environment.
  const run = (home, more = {}) => {
    const r = spawnSync(process.execPath, [`--import=${pathToFileURL(spy)}`, cli, 'audit', '--repo-advisories', file], { encoding: 'utf-8', env: { ...cleanEnv, HOME: home, STASIS_CACHE_DIR: '', XDG_CACHE_HOME: join(tmp, 'cache'), ...more } })
    return { status: r.status, stderr: stripVTControlCharacters(r.stderr) }
  }
  t.assert.deepStrictEqual(run(audited), { status: 0, stderr: 'github /repos/o/dep/security-advisories Bearer from-audit\nScanned 1 package: 0 alerts\n' })
  t.assert.deepStrictEqual(run(audited, { GITHUB_TOKEN: 'from-env' }), { status: 0, stderr: 'github /repos/o/dep/security-advisories Bearer from-env\nScanned 1 package: 0 alerts\n' }, "GITHUB_TOKEN's first")
  t.assert.deepStrictEqual(run(join(tmp, 'nowhere')), { status: 1, stderr: "Error: --repo-advisories requires a GitHub token in GITHUB_TOKEN\nRun 'stasis --help' for usage.\n" }, 'refused without either, as before')
}))

test('audit asks repositories for advisories by default where there is a GitHub token, never with --no-repo-advisories', withTmp((t, tmp) => {
  const spy = join(tmp, 'spy.mjs')
  writeFileSync(spy, GITHUB_SPY)
  const file = writeBundle(tmp, 'snapshot.br', { modules: { 'node_modules/dep': { name: 'dep', version: '1.0.0', repo: { github: 'o/dep' }, files: { 'index.js': '' } } }, formats: {} })
  // `stasis audit ...args` of the bundle, with GITHUB_TOKEN `token` where given, and no ~/.audit/config.json.
  const run = (args, token) => {
    const r = spawnSync(process.execPath, [`--import=${pathToFileURL(spy)}`, cli, 'audit', ...args, file], { encoding: 'utf-8', env: { ...cleanEnv, HOME: join(tmp, 'home'), STASIS_CACHE_DIR: '', XDG_CACHE_HOME: join(tmp, 'cache'), ...(token && { GITHUB_TOKEN: token }) } })
    return { status: r.status, stderr: stripVTControlCharacters(r.stderr) }
  }
  const asked = 'github /repos/o/dep/security-advisories Bearer t\n'
  t.assert.deepStrictEqual(run([], 't'), { status: 0, stderr: `${asked}Scanned 1 package: 0 alerts\n` })
  t.assert.deepStrictEqual(run([]), { status: 0, stderr: 'Repository advisories require GITHUB_TOKEN; continuing without them\nScanned 1 package: 0 alerts\n' }, 'not asked, and said so, without one')
  t.assert.deepStrictEqual(run(['--no-repo-advisories'], 't'), { status: 0, stderr: 'Scanned 1 package: 0 alerts\n' })
  t.assert.deepStrictEqual(run(['--no-repo-advisories']), { status: 0, stderr: 'Scanned 1 package: 0 alerts\n' })
  t.assert.deepStrictEqual(run(['--repo-advisories'], 't'), { status: 0, stderr: `${asked}Scanned 1 package: 0 alerts\n` }, 'as by default')
  t.assert.deepStrictEqual(run(['--repo-advisories', '--no-repo-advisories'], 't'), { status: 1, stderr: "Error: --repo-advisories and --no-repo-advisories: give one\nRun 'stasis --help' for usage.\n" })
}))

test('audit caches in STASIS_CACHE_DIR itself over XDG_CACHE_HOME, and refuses a relative one', withTmp((t, tmp) => {
  const spy = join(tmp, 'spy.mjs')
  // GITHUB_SPY, but with a listing of no advisories for the repo, which is cached.
  writeFileSync(spy, GITHUB_SPY.replace("  return json({ message: 'Not Found' }, 404)", "  if (url.host === 'api.github.com') return json([])\n  return json({ message: 'Not Found' }, 404)"))
  const file = writeBundle(tmp, 'snapshot.br', { modules: { 'node_modules/dep': { name: 'dep', version: '1.0.0', repo: { github: 'o/dep' }, files: { 'index.js': '' } } }, formats: {} })
  const own = join(tmp, 'own')
  const xdg = join(tmp, 'xdg')
  // `stasis audit` of the bundle in `tmp`, with GITHUB_TOKEN set and `cacheDir` its STASIS_CACHE_DIR.
  const run = (cacheDir) => {
    const r = spawnSync(process.execPath, [`--import=${pathToFileURL(spy)}`, cli, 'audit', file], { cwd: tmp, encoding: 'utf-8', env: { ...cleanEnv, HOME: join(tmp, 'home'), GITHUB_TOKEN: 't', STASIS_CACHE_DIR: cacheDir, XDG_CACHE_HOME: xdg } })
    return { status: r.status, stderr: stripVTControlCharacters(r.stderr) }
  }
  t.assert.deepStrictEqual(run(own), { status: 0, stderr: 'github /repos/o/dep/security-advisories Bearer t\nScanned 1 package: 0 alerts\n' })
  t.assert.ok(existsSync(join(own, 'github', 'advisories', 'o+dep.json.gz')), 'cached directly in it')
  t.assert.ok(!existsSync(xdg), 'and nothing in XDG_CACHE_HOME')
  t.assert.deepStrictEqual(run('rel'), { status: 1, stderr: `Error: STASIS_CACHE_DIR must be an absolute path, not "rel"\nRun 'stasis --help' for usage.\n` })
  t.assert.ok(!existsSync(join(tmp, 'rel')) && !existsSync(xdg), 'nothing cached anywhere')
}))

// A preload answering npm's batch requests with an advisory for each of foo and bar it is asked
// about, saying what it was asked; OSV's with none, and anything else as not found.
const NPM_SPY = `
globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  if (url.href === 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk') {
    process.stderr.write(\`npm \${init.body}\\n\`)
    const asked = JSON.parse(init.body)
    const advisory = (id, title) => [{ id, severity: 'high', title, url: 'https://x', vulnerable_versions: '*' }]
    const malware = [{ id: 3, severity: 'critical', title: 'Malicious code in evil', url: 'https://github.com/advisories/GHSA-3333-4444-5555', vulnerable_versions: '*', cwe: ['CWE-506'] }]
    return json({ ...(asked.foo && { foo: advisory(1, 'foo bug') }), ...(asked.bar && { bar: advisory(2, 'bar bug') }), ...(asked.evil && { evil: malware }) })
  }
  if (url.href === 'https://api.osv.dev/v1/querybatch') return json({ results: JSON.parse(init.body).queries.map(() => ({})) })
  return json({ message: 'Not Found' }, 404)
}
`

// A project in `dir` whose index.js needs foo and cli.js bar, with `config` its stasis.config.json.
const writeProject = (dir, config) => {
  const files = {
    'package.json': { name: 'app', version: '1.0.0' },
    'index.js': "require('foo')\n",
    'cli.js': "require('bar')\n",
    'node_modules/foo/package.json': { name: 'foo', version: '1.0.0' },
    'node_modules/foo/index.js': 'module.exports = 1\n',
    'node_modules/bar/package.json': { name: 'bar', version: '2.0.0' },
    'node_modules/bar/index.js': 'module.exports = 2\n',
    ...(config === undefined ? {} : { 'stasis.config.json': config }),
  }
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content))
  }
}

// `stasis ...args` in `cwd`, with NPM_SPY (written to `spy`) answering what it asks.
const runSpied = (spy, cwd, args) => {
  const r = spawnSync(process.execPath, [`--import=${pathToFileURL(spy)}`, cli, ...args], { cwd, encoding: 'utf-8', env: { ...cleanEnv, STASIS_CACHE_DIR: '', XDG_CACHE_HOME: join(cwd, '..', 'cache') } })
  return { status: r.status, stdout: stripVTControlCharacters(r.stdout), stderr: stripVTControlCharacters(r.stderr) }
}

test("audit with no file audits the bundle stasis bundle builds of stasis.config.json's entries, writing nothing", withTmp((t, tmp) => {
  const spy = join(tmp, 'spy.mjs')
  writeFileSync(spy, NPM_SPY)
  const project = join(tmp, 'project')
  writeProject(project, { entries: { 'index.js': {}, 'cli.js': { jsx: true } } })
  const argless = runSpied(spy, project, ['audit'])
  t.assert.equal(argless.status, 1, argless.stderr)
  t.assert.match(argless.stderr, /^npm \{"bar":\["2\.0\.0"\],"foo":\["1\.0\.0"\]\}\n/u)
  t.assert.match(argless.stdout, /foo .* foo bug/u)
  t.assert.match(argless.stdout, /bar .* bar bug/u)
  t.assert.ok(!existsSync(join(project, 'stasis.code.br')), 'no bundle written')
  // The same as `stasis bundle`, then `stasis audit` of what it wrote.
  t.assert.equal(runSpied(spy, project, ['bundle']).status, 0)
  t.assert.deepStrictEqual(runSpied(spy, project, ['audit', 'stasis.code.br']), argless)
}))

test("audit with no file takes --reason, by the consumers of stasis.config.json's entries' bundle", withTmp((t, tmp) => {
  const spy = join(tmp, 'spy.mjs')
  writeFileSync(spy, NPM_SPY)
  const project = join(tmp, 'project')
  // index.js built as Metro builds it (bundle:metro, shown as metro), cli.js as Node does (bundle).
  writeProject(project, { entries: { 'index.js': { metro: true, platforms: ['ios'] }, 'cli.js': {} } })
  const all = runSpied(spy, project, ['audit'])
  t.assert.match(all.stdout, /│ foo +│ 1\.0\.0 +│ metro +│/u)
  t.assert.match(all.stdout, /│ bar +│ 2\.0\.0 +│ bundle +│/u)
  const metro = runSpied(spy, project, ['audit', '--reason=metro'])
  t.assert.equal(metro.status, 1, metro.stderr)
  t.assert.match(metro.stderr, /^npm \{"foo":\["1\.0\.0"\]\}\n[^]*Scanned 1 package recorded by metro: 1 alert \(1 high\)\n$/u)
  t.assert.deepStrictEqual(runSpied(spy, project, ['audit', '--reason=bundle:metro']), metro, '--reason=bundle:metro as --reason=metro')
  const node = runSpied(spy, project, ['audit', '--why', '--reason=bundle'])
  t.assert.equal(node.status, 1, node.stderr)
  t.assert.match(node.stderr, /^npm \{"bar":\["2\.0\.0"\]\}\n[^]*Scanned 1 package recorded by bundle: 1 alert \(1 high\)\n$/u)
  t.assert.doesNotMatch(node.stdout, /foo/u)
  t.assert.deepStrictEqual(runSpied(spy, project, ['audit', '--reason=run']), {
    status: 1,
    stdout: '',
    stderr: "Error: --reason=run: no file records that consumer; they record bundle, metro\nRun 'stasis --help' for usage.\n",
  })
  t.assert.ok(!existsSync(join(project, 'stasis.code.br')), 'no bundle written')
}))

test("audit with no file says the bundle's warnings only where the bundle fails, before its error", withTmp((t, tmp) => {
  const spy = join(tmp, 'spy.mjs')
  writeFileSync(spy, NPM_SPY)
  const project = join(tmp, 'project')
  writeProject(project, { entries: { 'index.js': {}, 'cli.js': { jsx: true } } })
  // A lazy require of a package that isn't there, which stasis bundle warns of.
  writeFileSync(join(project, 'index.js'), "require('foo')\nmodule.exports = () => require('nope')\n")
  const warning = '[stasis] Bundle has 1 unresolved import(s); they will fall through at load time:\n  require nope from index.js (MODULE_NOT_FOUND)\n'
  t.assert.ok(runSpied(spy, project, ['bundle', `--output=${join(tmp, 'warned.br')}`]).stderr.startsWith(warning), 'stasis bundle warns')
  const quiet = runSpied(spy, project, ['audit', '--no-repo-advisories'])
  t.assert.equal(quiet.status, 1)
  t.assert.equal(quiet.stderr, 'npm {"bar":["2.0.0"],"foo":["1.0.0"]}\n\nScanned 2 packages: 2 alerts (2 high)\n')
  // A second build, of an entry importing a file that isn't there, fails after the first warned.
  writeFileSync(join(project, 'cli.mjs'), "import 'bar'\nimport './missing.js'\n")
  writeFileSync(join(project, 'stasis.config.json'), JSON.stringify({ entries: { 'index.js': {}, 'cli.mjs': { jsx: true } } }))
  const failed = runSpied(spy, project, ['audit', '--no-repo-advisories'])
  t.assert.equal(failed.status, 1)
  t.assert.equal(failed.stdout, '')
  t.assert.ok(failed.stderr.startsWith(warning), failed.stderr)
  t.assert.match(failed.stderr, /\nError: JS bundle would be broken at load time:\n {2}unresolved import \.\/missing\.js from cli\.mjs \(MODULE_NOT_FOUND\)\n/u)
  t.assert.doesNotMatch(failed.stderr, /^npm /mu, 'nothing asked')
  t.assert.ok(!existsSync(join(project, 'stasis.code.br')), 'no bundle written')
}))

test('audit with no file checks the packages the package manager\'s lockfile installs too, for malware, each once', withTmp((t, tmp) => {
  const spy = join(tmp, 'spy.mjs')
  writeFileSync(spy, NPM_SPY)
  const project = join(tmp, 'project')
  writeProject(project, { entries: { 'index.js': {}, 'cli.js': {} } })
  // npm's lockfile, as npm writes it: foo and bar, which the bundle holds, and evil, which it doesn't.
  const SRI = `sha512-${'A'.repeat(86)}==`
  const entry = (name, version) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: SRI })
  writeFileSync(join(project, 'package-lock.json'), `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': { name: 'app', version: '1.0.0', dependencies: { bar: '2.0.0', evil: '6.6.6', foo: '1.0.0' } },
    'node_modules/bar': entry('bar', '2.0.0'),
    'node_modules/evil': entry('evil', '6.6.6'),
    'node_modules/foo': entry('foo', '1.0.0'),
  } }, null, 2)}\n`)
  const r = runSpied(spy, project, ['audit'])
  t.assert.equal(r.status, 1, r.stderr)
  const asked = r.stderr.split('\n').filter((line) => line.startsWith('npm ')).toSorted()
  t.assert.deepStrictEqual(asked, ['npm {"bar":["2.0.0"],"foo":["1.0.0"]}', 'npm {"evil":["6.6.6"]}'], 'the bundle\'s, then the lockfile\'s it doesn\'t hold, apart')
  t.assert.doesNotMatch(r.stdout, /evil/u, 'not in the table')
  t.assert.match(r.stderr, /\nmalware in 1 dependency:\n {2}evil 6\.6\.6 {2}GHSA-3333-4444-5555 {2}Malicious code in evil {2}package-lock\.json\n$/u)
}))

test("audit with no file is refused as stasis bundle is, or without stasis.config.json's entries", withTmp((t, tmp) => {
  const project = join(tmp, 'project')
  writeProject(project)
  const refused = (config, stderr) => {
    if (config !== undefined) writeFileSync(join(project, 'stasis.config.json'), typeof config === 'string' ? config : JSON.stringify(config))
    t.assert.deepStrictEqual((({ status, stderr: text }) => ({ status, stderr: text }))(runCli(['audit'], { cwd: project })), { status: 1, stderr: `${stderr}\nRun 'stasis --help' for usage.\n` })
  }
  const nothing = 'Nothing to audit: no path to file given, nor entries in stasis.config.json to bundle'
  refused(undefined, nothing)
  refused({ extra: ['cli.js'] }, nothing)
  refused({ entries: {} }, nothing)
  refused('{', 'Error: stasis.config.json is not valid JSON')
  refused({ entries: { 'index.js': { minify: true } } }, 'Error: stasis.config.json: entries "index.js": unknown option "minify"')
  refused({ entries: { 'index.js': { metro: true, platforms: ['ios'], 'metro-resolver': true } } }, `Error: stasis.config.json: entries "index.js" sets metro-resolver, which runs the project's metro-resolver: pass --metro-resolver to allow it`)
  t.assert.ok(!existsSync(join(project, 'stasis.code.br')), 'no bundle written')
}))

const withFetch = (impl, fn) => async (t) => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts })
    return impl({ url, opts })
  }
  try {
    return await fn(t, calls)
  } finally {
    globalThis.fetch = original
  }
}

test('audit() POSTs grouped versions to the npm bulk endpoint and joins rows', withFetch(
  () => new Response(JSON.stringify({
    foo: [{ id: 1, severity: 'high', title: 'bug', url: 'https://x', vulnerable_versions: '<2' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const lock = writeLock(tmp)
      const report = await audit([lock])
      t.assert.equal(calls.length, 1)
      t.assert.equal(calls[0].url, 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk')
      t.assert.equal(calls[0].opts.method, 'POST')
      const body = JSON.parse(calls[0].opts.body)
      t.assert.deepStrictEqual(body, { bar: ['4.5.6'], foo: ['1.2.3'] }, 'workspace top-pkg must not be sent')
      t.assert.equal(report.rows.length, 1)
      t.assert.equal(report.rows[0].severity, 'high')
      t.assert.equal(report.rows[0].installed, '1.2.3')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() collects from a brotli bundle and POSTs its node_modules versions', withFetch(
  () => new Response(JSON.stringify({
    foo: [{ id: 1, severity: 'critical', title: 'bug', url: 'https://x', vulnerable_versions: '<3' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const bundle = writeBundle(tmp)
      const report = await audit([bundle])
      t.assert.equal(calls.length, 1)
      t.assert.equal(calls[0].url, 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk')
      t.assert.equal(calls[0].opts.method, 'POST')
      const body = JSON.parse(calls[0].opts.body)
      t.assert.deepStrictEqual(body, { baz: ['0.0.1'], foo: ['2.0.0'] }, 'workspace top-pkg must not be sent')
      t.assert.equal(report.rows.length, 1)
      t.assert.equal(report.rows[0].severity, 'critical')
      t.assert.equal(report.rows[0].installed, '2.0.0')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() reads a .stasis.tgz as the bundle of its files', withFetch(
  () => new Response(JSON.stringify({
    foo: [{ id: 1, severity: 'critical', title: 'bug', url: 'https://x', vulnerable_versions: '<3' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }),
  withTmp(async (t, tmp) => {
    const bundle = writeBundle(tmp)
    const tgz = join(tmp, 'app.stasis.tgz')
    writeFileSync(tgz, tgzOfBundle(parseFile(bundle)))
    const report = await audit([tgz])
    t.assert.deepStrictEqual(report.rows.map(({ severity, installed }) => [severity, installed]), [['critical', '2.0.0']])
    t.assert.deepStrictEqual(report, await audit([bundle]), 'as the bundle of its files')
  })
))

test('audit() attaches bundle reasons to advisory rows', withFetch(
  () => new Response(JSON.stringify({
    foo: [{ id: 1, severity: 'critical', title: 'bug', url: 'https://x', vulnerable_versions: '<3' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }),
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const bundle = writeBundle(tmp, 'snapshot.br', {
        reason: {
          run: ['node_modules/foo/index.js'],
          webpack: ['node_modules/foo/index.js'],
        },
      })
      const report = await audit([bundle])
      const foo = report.rows.find((r) => r.package === 'foo')
      t.assert.equal(foo.reason, 'webpack, run')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit(--why) replaces the reason cell with per-consumer import paths', withFetch(
  () => new Response(JSON.stringify({
    foo: [{ id: 1, severity: 'high', title: 'bug', url: 'https://x', vulnerable_versions: '*' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }),
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const path = join(tmp, 'stasis.code.br')
      writeFileSync(path, brotliCompressSync(Buffer.from(JSON.stringify({
        version: 1,
        config: { scope: 'full' },
        entries: ['src/entry.js'],
        sources: { '.': { name: 'top', version: '1.0.0', files: { 'src/entry.js': '// e\n' } } },
        modules: {
          'node_modules/foo': { name: 'foo', version: '2.0.0', files: { 'index.js': '// foo\n' } },
          'node_modules/dep': { name: 'dep', version: '1.0.0', files: { 'index.js': '// dep\n' } },
        },
        formats: {},
        imports: {
          '*': {
            'src/entry.js': { dep: 'node_modules/dep/index.js' },
            'node_modules/dep/index.js': { foo: 'node_modules/foo/index.js' },
          },
        },
        reason: {
          run: ['src/entry.js', 'node_modules/dep/index.js', 'node_modules/foo/index.js'],
          webpack: ['src/entry.js', 'node_modules/dep/index.js', 'node_modules/foo/index.js'],
        },
      }))))
      const report = await audit([path], { why: true })
      t.assert.equal(report.why, true)
      const foo = report.rows.find((r) => r.package === 'foo')
      t.assert.equal(foo.reason, 'webpack: dep -> foo\nrun: dep -> foo')

      // --reason narrows the chains to that single consumer.
      // Under --reason the chains render bare (no `run:` prefix -- the whole
      // column is that one consumer).
      const filtered = await audit([path], { why: true, reason: 'run' })
      t.assert.equal(filtered.rows.find((r) => r.package === 'foo').reason, 'dep -> foo')

      // --reason for a consumer no file records is refused, naming those they do.
      await t.assert.rejects(audit([path], { why: true, reason: 'metro' }), { name: 'AuditError', message: '--reason=metro: no file records that consumer; they record webpack, run' })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit(--why-deep) implies --why and keeps chains the default prunes', withFetch(
  () => new Response(JSON.stringify({
    foo: [{ id: 1, severity: 'high', title: 'bug', url: 'https://x', vulnerable_versions: '*' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }),
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const path = join(tmp, 'stasis.code.br')
      // src imports foo directly AND via dep: the bare `foo` chain suppresses
      // `dep -> foo` by default; --why-deep keeps both.
      writeFileSync(path, brotliCompressSync(Buffer.from(JSON.stringify({
        version: 1,
        config: { scope: 'full' },
        entries: ['src/entry.js'],
        sources: { '.': { name: 'top', version: '1.0.0', files: { 'src/entry.js': '// e\n' } } },
        modules: {
          'node_modules/foo': { name: 'foo', version: '2.0.0', files: { 'index.js': '// foo\n' } },
          'node_modules/dep': { name: 'dep', version: '1.0.0', files: { 'index.js': '// dep\n' } },
        },
        formats: {},
        imports: {
          '*': {
            'src/entry.js': { foo: 'node_modules/foo/index.js', dep: 'node_modules/dep/index.js' },
            'node_modules/dep/index.js': { foo: 'node_modules/foo/index.js' },
          },
        },
      }))))
      const pruned = await audit([path], { why: true })
      t.assert.equal(pruned.rows.find((r) => r.package === 'foo').reason, 'foo')

      const deep = await audit([path], { whyDeep: true })
      t.assert.equal(deep.why, true) // --why-deep implies --why
      t.assert.equal(deep.rows.find((r) => r.package === 'foo').reason, 'foo\ndep -> foo')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() wraps non-2xx npm responses in a helpful error', withFetch(
  () => new Response('boom', { status: 503, statusText: 'Service Unavailable' }),
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const lock = writeLock(tmp)
      await t.assert.rejects(() => audit([lock]), /npm advisories request failed: POST https:\/\/registry\.npmjs\.org\/-\/npm\/v1\/security\/advisories\/bulk 503: boom/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() wraps network/abort errors with the cause preserved', withFetch(
  () => { throw new Error('connection refused') },
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const lock = writeLock(tmp)
      await t.assert.rejects(() => audit([lock]), /npm advisories request failed: connection refused/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() lists only the installed versions a range covers, and drops ranges covering none', withFetch(
  () => new Response(JSON.stringify({
    foo: [
      { id: 1, severity: 'high', title: 'old', url: 'https://github.com/advisories/GHSA-2222-3333-4444', vulnerable_versions: '<1' },
      { id: 2, severity: 'low', title: 'current', url: 'https://github.com/advisories/GHSA-5555-6666-7777', vulnerable_versions: '>=1.2.0 <2' },
    ],
    bar: [{ id: 3, severity: 'moderate', title: 'any', url: 'https://x', vulnerable_versions: '*' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }),
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const report = await audit([writeLock(tmp)])
      t.assert.deepStrictEqual(report.rows.map((r) => [r.package, r.installed, r.vulnerable, r.title, r.id]), [
        ['bar', '4.5.6', '*', 'any', 'npm:3'],
        ['foo', '1.2.3', '>=1.2.0 <2', 'current', 'GHSA-5555-6666-7777'],
      ])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

// github.com's answer of a repository it serves to anyone, which upstream asks before OSV is asked of it.
const REFS = /^https:\/\/github\.com\/([^/]+\/[^/]+)\.git\/info\/refs\?service=git-upload-pack$/u
const served = () => new Response('000eversion 2\n0000')

// A fake @preventive/upstream/github.js client answering `listRepoAdvisories`, over repos neither
// renamed nor transferred (getRepo).
const githubClient = (listRepoAdvisories) => ({ listRepoAdvisories, getRepo: async ({ repo }) => ({ full_name: repo }) })

// npm's, OSV's, Packagist's and Soldeer's answers for ECOSYSTEMS_BUNDLE: an advisory on the crate serde alone.
const ecosystemsFetch = ({ url, opts }) => {
  if (REFS.test(url)) return served()
  if (url === 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk') return json({})
  // None, as PHP writes an empty array.
  if (url === 'https://packagist.org/api/security-advisories/') return json({ advisories: [] })
  if (url === 'https://api.osv.dev/v1/querybatch') {
    return json({ results: JSON.parse(opts.body).queries.map(({ package: { name } }) => (name === 'serde' ? { vulns: [{ id: 'RUSTSEC-2099-0001' }] } : {})) })
  }
  if (url === 'https://api.osv.dev/v1/vulns/RUSTSEC-2099-0001') {
    return json({ id: 'RUSTSEC-2099-0001', summary: 'serde bug', affected: [{ package: { ecosystem: 'crates.io', name: 'serde' } }] })
  }
  if (url === 'https://api.soldeer.xyz/api/v1/project?project_name=forge-std') {
    return json({ data: [{ name: 'forge-std', github_url: 'https://github.com/foundry-rs/forge-std' }] })
  }
  throw new Error(`unexpected request: ${url}`)
}

test('audit() asks npm for npm packages, OSV for crates, OSV and Packagist for Composer packages, GitHub for Soldeer packages, and OSV and GitHub for GitHub repos', withFetch(
  ecosystemsFetch,
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const asked = []
      const github = githubClient(async ({ repo }) => {
        asked.push(repo)
        if (repo !== 'OpenZeppelin/openzeppelin-contracts') return []
        return [{ ghsa_id: 'GHSA-9999-8888-7777', state: 'published', summary: 'oz bug', severity: 'high', vulnerabilities: [{ vulnerable_version_range: '< 5.0.0', package: { ecosystem: 'npm', name: '@openzeppelin/contracts' } }] }]
      })
      const report = await audit([writeBundle(tmp, 'snapshot.br', ECOSYSTEMS_BUNDLE)], { github })
      const body = (url) => JSON.parse(calls.find((call) => call.url === url).opts.body)
      t.assert.deepStrictEqual(body('https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'), { foo: ['2.0.0'], serde: ['1.0.100'] })
      // A batch for each ecosystem OSV is asked about: a GitHub repo as a GitHub Action, by its name alone.
      const queries = calls.filter((call) => call.url === 'https://api.osv.dev/v1/querybatch').flatMap((call) => JSON.parse(call.opts.body).queries)
      t.assert.deepStrictEqual(queries.toSorted((a, b) => a.package.name.localeCompare(b.package.name)), [
        { package: { name: 'monolog/monolog', ecosystem: 'Packagist' }, version: '2.9.1' },
        { package: { name: 'OpenZeppelin/openzeppelin-contracts', ecosystem: 'GitHub Actions' } },
        { package: { name: 'serde', ecosystem: 'crates.io' }, version: '1.0.100' },
      ], 'the Composer dev version is not asked about')
      const packagist = calls.filter((call) => call.url === 'https://packagist.org/api/security-advisories/')
      t.assert.deepStrictEqual(packagist.map((call) => new URLSearchParams(new TextDecoder().decode(call.opts.body)).getAll('packages[]')), [['monolog/monolog']], 'nor of Packagist')
      t.assert.deepStrictEqual(asked.toSorted(), ['OpenZeppelin/openzeppelin-contracts', 'foundry-rs/forge-std'])
      t.assert.deepStrictEqual(report.skipped, [{ ecosystem: 'composer', name: 'acme/tools', version: 'dev-main', because: 'a Composer dev version, which no advisory database lists' }])
      t.assert.deepStrictEqual(report.rows.map(({ ecosystem, package: pkg, installed, id }) => ({ ecosystem, package: pkg, installed, id })), [
        { ecosystem: 'github', package: 'OpenZeppelin/openzeppelin-contracts', installed: '4.9.0', id: 'GHSA-9999-8888-7777' },
        { ecosystem: 'cargo', package: 'serde', installed: '1.0.100', id: 'RUSTSEC-2099-0001' },
      ])
      // Soldeer packages and GitHub repos have their repository's advisories alone: no client, no audit.
      await t.assert.rejects(audit([writeBundle(tmp, 'again.br', ECOSYSTEMS_BUNDLE)]), /soldeer packages need a github client|github packages need a github client/u)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() reads no GitHub record of a GHSA OSV joins with another', withFetch(
  ({ url, opts }) => {
    if (url === 'https://api.osv.dev/v1/querybatch') return json({ results: JSON.parse(opts.body).queries.map(() => ({ vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }] })) })
    if (url === 'https://api.osv.dev/v1/vulns/GHSA-aaaa-bbbb-cccc') {
      return json({ id: 'GHSA-aaaa-bbbb-cccc', summary: 'serde bug', aliases: ['GHSA-dddd-eeee-ffff', 'CVE-2026-0001'], published: '2026-01-02T00:00:00Z', modified: '2026-01-03T00:00:00Z',
        database_specific: { github_reviewed: true }, affected: [{ package: { ecosystem: 'crates.io', name: 'serde' } }] })
    }
    throw new Error(`unexpected request: ${url}`)
  },
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const sources = { '.': { name: 'top-pkg', version: '9.9.9', files: { 'src/entry.js': '' } }, 'vendor/serde': ECOSYSTEMS_BUNDLE.sources['vendor/serde'] }
      const report = await audit([writeBundle(tmp, 'snapshot.br', { ...ECOSYSTEMS_BUNDLE, sources, modules: {} })])
      t.assert.deepStrictEqual(report.rows.map(({ package: pkg, id }) => `${pkg} ${id}`), ['serde GHSA-aaaa-bbbb-cccc'])
      t.assert.ok(!calls.some(({ url }) => url.startsWith('https://raw.githubusercontent.com/')))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() asks OSV about a crate vendored from crates.io, never one vendored from git or with no .cargo-checksum.json', withFetch(
  ({ url, opts }) => {
    if (url === 'https://api.osv.dev/v1/querybatch') {
      return json({ results: JSON.parse(opts.body).queries.map(({ package: { name } }) => (name === 'itoa' ? { vulns: [{ id: 'RUSTSEC-2099-0002' }] } : {})) })
    }
    if (url === 'https://api.osv.dev/v1/vulns/RUSTSEC-2099-0002') {
      return json({ id: 'RUSTSEC-2099-0002', summary: 'itoa bug', affected: [{ package: { ecosystem: 'crates.io', name: 'itoa' } }] })
    }
    throw new Error(`unexpected request: ${url}`)
  },
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const files = {
        'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\nitoa = "1"\nprivate-lib = { git = "https://git.example.com/private-lib" }\nloose = "1"\n',
        'src/main.rs': 'use itoa::Buffer;\nuse private_lib::secret;\nuse loose::thing;\nfn main() {}\n',
        'vendor/itoa/Cargo.toml': '[package]\nname = "itoa"\nversion = "1.0.18"\n',
        'vendor/itoa/.cargo-checksum.json': JSON.stringify({ files: {}, package: 'a'.repeat(64) }),
        'vendor/itoa/src/lib.rs': 'pub struct Buffer;\n',
        // A git dependency's checkout, as `cargo vendor` copies it: no package checksum.
        'vendor/private-lib/Cargo.toml': '[package]\nname = "private-lib"\nversion = "0.1.0"\n',
        'vendor/private-lib/.cargo-checksum.json': JSON.stringify({ files: {}, package: null }),
        'vendor/private-lib/src/lib.rs': 'pub fn secret() {}\n',
        // No .cargo-checksum.json: a registry's copy or a git checkout's, nothing tells.
        'vendor/loose/Cargo.toml': '[package]\nname = "loose"\nversion = "1.0.0"\n',
        'vendor/loose/src/lib.rs': 'pub fn thing() {}\n',
      }
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(tmp, 'app', rel)), { recursive: true })
        writeFileSync(join(tmp, 'app', rel), text)
      }
      const bundle = join(tmp, 'app.stasis.code.br')
      const built = runCli(['bundle', '-o', bundle, 'src/main.rs'], { cwd: join(tmp, 'app') })
      t.assert.equal(built.status, 0, built.stderr)
      const report = await audit([bundle])
      const queries = calls.filter((call) => call.url === 'https://api.osv.dev/v1/querybatch').flatMap((call) => JSON.parse(call.opts.body).queries)
      t.assert.deepStrictEqual(queries, [{ package: { name: 'itoa', ecosystem: 'crates.io' }, version: '1.0.18' }])
      t.assert.ok(!calls.some((call) => /private-lib|loose/u.test(`${call.url} ${call.opts?.body ?? ''}`)), 'no request names the other two')
      t.assert.deepStrictEqual(report.skipped, [
        { ecosystem: 'cargo-git', name: 'private-lib', version: '0.1.0', because: 'a crate vendored from a git repository, not crates.io' },
        { ecosystem: 'cargo-unknown', name: 'loose', version: '1.0.0', because: 'a vendored crate with no .cargo-checksum.json, which may be a git checkout, not crates.io\'s' },
      ])
      t.assert.deepStrictEqual(report.rows.map(({ ecosystem, package: pkg, installed, id }) => ({ ecosystem, package: pkg, installed, id })), [
        { ecosystem: 'cargo', package: 'itoa', installed: '1.0.18', id: 'RUSTSEC-2099-0002' },
      ])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() names the sources it asked when a request fails', withFetch(
  () => new Response('down', { status: 503 }),
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const { 'dependencies/forge-std-1.9.2': _soldeer, 'lib/openzeppelin-contracts': _github, ...sources } = ECOSYSTEMS_BUNDLE.sources
      const bundle = writeBundle(tmp, 'snapshot.br', { ...ECOSYSTEMS_BUNDLE, sources })
      await t.assert.rejects(audit([bundle]), /^Error: OSV\/Packagist\/npm advisories request failed: /u)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit(--why --reason) keeps the advisories of other ecosystems by the consumers that recorded them', withFetch(
  ecosystemsFetch,
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      // webpack recorded the crate, run the npm packages: collectWhy follows npm's import graph alone.
      const bundle = writeBundle(tmp, 'snapshot.br', { ...ECOSYSTEMS_BUNDLE, reason: { webpack: ['vendor/serde/src/lib.rs'], run: ['node_modules/foo/index.js'] } })
      const github = githubClient(async () => [])
      const kept = await audit([bundle], { github, why: true, reason: 'webpack' })
      t.assert.deepStrictEqual(kept.rows.map(({ ecosystem, package: pkg, reason }) => ({ ecosystem, package: pkg, reason })), [{ ecosystem: 'cargo', package: 'serde', reason: 'webpack' }])
      t.assert.deepStrictEqual((await audit([bundle], { github, why: true, reason: 'run' })).rows, [], 'run recorded none of it')
      t.assert.deepStrictEqual((await audit([bundle], { github, why: true })).rows.map((row) => row.reason), ['webpack'])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit(--reason) scans, counts and asks about only the packages that consumer recorded, the others of npm\'s registry alone, for malware', withFetch(
  () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const bundle = writeBundle(tmp, 'snapshot.br', { reason: { run: ['src/entry.js', 'node_modules/foo/index.js'], webpack: ['src/entry.js', 'node_modules/baz/index.js'], esbuild: ['src/entry.js'] } })
      const report = await audit([bundle], { reason: 'run', osv: true })
      t.assert.deepStrictEqual(calls.filter((call) => call.url.endsWith('/advisories/bulk')).map((call) => JSON.parse(call.opts.body)), [{ foo: ['2.0.0'] }, { baz: ['0.0.1'] }], 'baz, which run did not record, of npm\'s registry apart')
      t.assert.ok(!calls.some((call) => /baz/u.test(`${call.url} ${call.opts?.body ?? ''}`) && !call.url.endsWith('/advisories/bulk')), 'nor of OSV, nor checked for it')
      t.assert.deepStrictEqual(report.packages.map((pkg) => pkg.name), ['foo'])
      let err = ''
      printAuditReport(report, { out: { write() {} }, err: { write: (s) => { err += s } }, colors: false })
      t.assert.equal(err, 'Scanned 1 package recorded by run: 0 alerts\n')
      // A consumer that recorded first-party code alone is one all the same, with no package of its own.
      calls.length = 0
      t.assert.deepStrictEqual((await audit([bundle], { reason: 'esbuild' })).packages, [])
      t.assert.deepStrictEqual(calls.map((call) => JSON.parse(call.opts.body)), [{ baz: ['0.0.1'], foo: ['2.0.0'] }], 'every npm package of npm\'s registry, for malware')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit(--reason) refuses a consumer no file records before anything is asked, naming those they do', withFetch(
  () => { throw new Error('nothing is to be asked') },
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const bundle = writeBundle(tmp, 'snapshot.br', { reason: { run: ['src/entry.js'], esbuild: ['src/entry.js'], 'bundle:metro': ['src/entry.js'] } })
      await t.assert.rejects(audit([bundle], { reason: 'not-present-in-bundle' }), (error) => error instanceof AuditError
        && error.message === '--reason=not-present-in-bundle: no file records that consumer; they record esbuild, metro, run')
      await t.assert.rejects(audit([writeLock(tmp)], { reason: 'run' }), { name: 'AuditError', message: '--reason=run: the files record no consumers (only a bundle does)' })
      t.assert.deepStrictEqual(calls, [])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() names bundle:metro metro where no file records metro, and --reason takes either name', withFetch(
  ({ opts }) => {
    const ids = { foo: 1, baz: 2 }
    const answer = Object.keys(JSON.parse(opts.body)).map((name) => [name, [{ id: ids[name], severity: 'high', title: `${name} bug`, url: 'https://x', vulnerable_versions: '*' }]])
    return new Response(JSON.stringify(Object.fromEntries(answer)), { status: 200, headers: { 'content-type': 'application/json' } })
  },
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const imports = { '*': { 'src/entry.js': { foo: 'node_modules/foo/index.js', baz: 'node_modules/baz/index.js' } } }
      const cells = (report) => report.rows.map((row) => [row.package, row.reason])
      // `stasis bundle --metro`'s consumer, with no Metro run's beside it.
      const bundled = writeBundle(tmp, 'bundled.br', { imports, reason: { 'bundle:metro': ['src/entry.js', 'node_modules/foo/index.js'], run: ['src/entry.js', 'node_modules/baz/index.js'] } })
      t.assert.deepStrictEqual(cells(await audit([bundled])), [['baz', 'run'], ['foo', 'metro']])
      t.assert.deepStrictEqual(cells(await audit([bundled], { why: true })), [['baz', 'run: baz'], ['foo', 'metro: foo']])
      // --reason=metro, then --reason=bundle:metro: the same audit.
      const byEither = (options) => Promise.all(['metro', 'bundle:metro'].map((reason) => audit([bundled], { reason, ...options })))
      for (const report of await byEither()) {
        t.assert.equal(report.reason, 'metro')
        t.assert.deepStrictEqual(report.packages.map((pkg) => pkg.name), ['foo'])
        t.assert.deepStrictEqual(cells(report), [['foo', 'metro']])
      }
      t.assert.deepStrictEqual((await byEither({ why: true })).map(cells), [[['foo', 'foo']], [['foo', 'foo']]])
      // Where a file records metro too, bundle:metro is shown, and taken, as it is.
      const both = writeBundle(tmp, 'both.br', { imports, reason: { 'bundle:metro': ['src/entry.js', 'node_modules/foo/index.js'], metro: ['src/entry.js', 'node_modules/baz/index.js'] } })
      t.assert.deepStrictEqual(cells(await audit([both])), [['baz', 'metro'], ['foo', 'bundle:metro']])
      t.assert.deepStrictEqual(cells(await audit([both], { reason: 'bundle:metro' })), [['foo', 'bundle:metro']])
      t.assert.deepStrictEqual(cells(await audit([both], { reason: 'metro' })), [['baz', 'metro']])
      const ran = writeBundle(tmp, 'ran.br', { imports, reason: { metro: ['src/entry.js', 'node_modules/baz/index.js'] } })
      t.assert.deepStrictEqual(cells(await audit([bundled, ran])), [['baz', 'metro, run'], ['foo', 'bundle:metro']], "another file's metro")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() --reason=build takes build and every *:build consumer, and shows which; --reason=tool and --reason=test alike', withFetch(
  ({ opts }) => {
    const ids = { foo: 1, baz: 2 }
    const answer = Object.keys(JSON.parse(opts.body)).map((name) => [name, [{ id: ids[name], severity: 'high', title: `${name} bug`, url: 'https://x', vulnerable_versions: '*' }]])
    return new Response(JSON.stringify(Object.fromEntries(answer)), { status: 200, headers: { 'content-type': 'application/json' } })
  },
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const imports = { '*': { 'src/entry.js': { foo: 'node_modules/foo/index.js', baz: 'node_modules/baz/index.js' } } }
      const cells = (report) => report.rows.map((row) => [row.package, row.reason])
      const foo = ['src/entry.js', 'node_modules/foo/index.js']
      const baz = ['src/entry.js', 'node_modules/baz/index.js']
      // `stasis bundle --metro`'s: the app's sources, and what its configs reach.
      const bundle = writeBundle(tmp, 'bundle.br', { imports, reason: { 'bundle:metro': baz, 'bundle:metro:build': foo } })
      const report = await audit([bundle], { reason: 'build' })
      t.assert.equal(report.reason, 'build')
      t.assert.deepStrictEqual(report.packages.map((pkg) => pkg.name), ['foo'])
      t.assert.deepStrictEqual(cells(report), [['foo', 'bundle:metro:build']])
      // The cell isn't `build`, so the reason column stays, as it goes where --reason names the one consumer.
      const out = []
      printAuditReport(report, { out: { write: (s) => out.push(s) }, err: { write: () => {} } })
      t.assert.match(stripVTControlCharacters(out.join('')), /│ reason +│[^\n]*\n[^\n]*\n│[^\n]*│ bundle:metro:build │/u)
      // A `build` and a `*:build` both; not `prebuild`, which neither is nor ends in `:build`.
      const both = writeBundle(tmp, 'both.br', { imports, reason: { 'build': baz, 'bundle:metro:build': foo, 'prebuild': [...foo, ...baz] } })
      t.assert.deepStrictEqual(cells(await audit([both], { reason: 'build' })), [['baz', 'build'], ['foo', 'bundle:metro:build']])
      // --why: a chain keeps its consumer, but the one --reason names.
      t.assert.deepStrictEqual(cells(await audit([both], { reason: 'build', why: true })), [['baz', 'baz'], ['foo', 'bundle:metro:build: foo']])
      // Only `build` matches a family: a `*:build` consumer takes itself alone.
      t.assert.deepStrictEqual(cells(await audit([both], { reason: 'bundle:metro:build' })), [['foo', 'bundle:metro:build']])
      // With no build recorded, --reason=build is refused.
      const none = writeBundle(tmp, 'none.br', { imports, reason: { 'bundle:metro': baz, 'prebuild': foo } })
      await t.assert.rejects(audit([none], { reason: 'build' }), { name: 'AuditError', message: '--reason=build: no file records that consumer; they record metro, prebuild' })
      // --reason=tool alike: `tool` and each `*:tool` (an entry's `"reason": "tool"`), no `*:build` nor `tooling`.
      const tools = writeBundle(tmp, 'tools.br', { imports, reason: { 'run:tool': baz, 'bundle:metro:tool': foo, 'bundle:metro:build': foo, 'tooling': foo } })
      t.assert.deepStrictEqual(cells(await audit([tools], { reason: 'tool' })), [['baz', 'run:tool'], ['foo', 'bundle:metro:tool']])
      t.assert.deepStrictEqual(cells(await audit([tools], { reason: 'build' })), [['foo', 'bundle:metro:build']])
      // A run of a reason is listed as a run is, after the bundlers'.
      t.assert.deepStrictEqual(cells(await audit([writeBundle(tmp, 'ranked.br', { imports, reason: { 'run:tool': foo, 'webpack': foo } })])), [['baz', ''], ['foo', 'webpack, run:tool']])
      await t.assert.rejects(audit([both], { reason: 'tool' }), { name: 'AuditError', message: '--reason=tool: no file records that consumer; they record build, bundle:metro:build, prebuild' })
      // --reason=test alike (a `.t.sol` entry's, `bundle:test`).
      const tests = writeBundle(tmp, 'tests.br', { imports, reason: { 'bundle:test': baz, 'bundle:build': foo, 'testing': foo } })
      t.assert.deepStrictEqual(cells(await audit([tests], { reason: 'test' })), [['baz', 'bundle:test']])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('stasis audit --reason=<a consumer no file records> exits as a usage error, naming those they do', withTmp((t, tmp) => {
  const r = runCli(['audit', '--reason=not-present-in-bundle', writeBundle(tmp, 'snapshot.br', { reason: { run: ['node_modules/foo/index.js'], webpack: ['node_modules/baz/index.js'] } })])
  t.assert.equal(r.status, 1)
  t.assert.equal(r.stderr, 'Error: --reason=not-present-in-bundle: no file records that consumer; they record webpack, run\nRun \'stasis --help\' for usage.\n')
  t.assert.equal(r.stdout, '')
}))

// npm's registry: `hijacked`'s malware advisory (CWE-506, rated high), and each name's latest version to
// a request with no token, but 404 for @acme/secret, a private package, and its document; OSV: its record
// of a malicious `evil`, a version npm took down.
const npmOsvFetch = ({ url, opts }) => {
  const latest = /^https:\/\/registry\.npmjs\.org\/(.+)\/latest$/u.exec(url)?.[1]
  if (latest !== undefined) return latest === '@acme/secret' ? new Response('"Not Found"', { status: 404 }) : json({ name: latest, version: '1.0.0' })
  if (opts?.method === 'HEAD') return new Response(null, { status: url.endsWith('/@acme/secret') ? 404 : 200 })
  if (url === 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk') {
    const asked = JSON.parse(opts.body)
    return json(Object.hasOwn(asked, 'hijacked') ? { hijacked: [{ id: 1, url: 'https://github.com/advisories/GHSA-pjwm-rvh2-c87w', title: 'Embedded malware in hijacked', severity: 'high', vulnerable_versions: '=0.7.29', cwe: ['CWE-506'] }] } : {})
  }
  if (url === 'https://api.osv.dev/v1/querybatch') {
    return json({ results: JSON.parse(opts.body).queries.map(({ package: { name } }) => (name === 'evil' ? { vulns: [{ id: 'MAL-2099-0001' }] } : {})) })
  }
  if (url === 'https://api.osv.dev/v1/vulns/MAL-2099-0001') {
    return json({ id: 'MAL-2099-0001', summary: 'Malicious code in evil (npm)', affected: [{ package: { ecosystem: 'npm', name: 'evil' } }] })
  }
  throw new Error(`unexpected request: ${url}`)
}
const OSV_BUNDLE = {
  modules: Object.fromEntries([['evil', '1.0.0'], ['hijacked', '0.7.29'], ['ok', '2.0.0'], ['@acme/secret', '1.0.0']]
    .map(([name, version]) => [`node_modules/${name}`, { name, version, files: { 'index.js': '' } }])),
  formats: {},
}

test('audit(osv) asks OSV about public npm packages, never a private one, and rates what advisories() flags as malware `malware`', withFetch(
  npmOsvFetch,
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const bundle = writeBundle(tmp, 'osv.br', OSV_BUNDLE)
      const report = await audit([bundle], { osv: true })
      const queries = calls.filter((call) => call.url === 'https://api.osv.dev/v1/querybatch').flatMap((call) => JSON.parse(call.opts.body).queries)
      t.assert.deepStrictEqual(queries.map(({ package: { name } }) => name).toSorted(), ['evil', 'hijacked', 'ok'])
      t.assert.ok(!calls.some((call) => call.url.startsWith('https://api.osv.dev/') && `${call.url} ${call.opts?.body ?? ''}`.includes('secret')), 'the private package never named to OSV')
      t.assert.deepStrictEqual(report.rows.map(({ severity, package: pkg, id }) => [severity, pkg, id]), [['malware', 'evil', 'MAL-2099-0001'], ['malware', 'hijacked', 'GHSA-pjwm-rvh2-c87w']])
      // Without `osv`: npm's registry alone, its malware rated so all the same.
      calls.length = 0
      const registryOnly = await audit([bundle])
      t.assert.deepStrictEqual(calls.map((call) => call.url), ['https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'])
      t.assert.deepStrictEqual(registryOnly.rows.map(({ severity, package: pkg }) => [severity, pkg]), [['malware', 'hijacked']])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit: npm\'s malware advisories of any dependency, whatever --reason, apart from the table, each with the consumers that recorded it', withFetch(
  npmOsvFetch,
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      // run recorded evil (OSV's record of it malicious) and ok; webpack hijacked (npm's malware advisory) and a private one.
      const bundle = writeBundle(tmp, 'reasons.br', { ...OSV_BUNDLE, reason: {
        run: ['node_modules/evil/index.js', 'node_modules/ok/index.js'],
        webpack: ['node_modules/hijacked/index.js', 'node_modules/@acme/secret/index.js'],
      } })
      const run = await audit([bundle], { reason: 'run', osv: true })
      t.assert.deepStrictEqual(run.rows.map(({ severity, package: pkg, id }) => [severity, pkg, id]), [['malware', 'evil', 'MAL-2099-0001']], 'the table run\'s')
      t.assert.deepStrictEqual(run.npmMalware.map(({ package: pkg, id, reason }) => [pkg, id, reason]), [['hijacked', 'GHSA-pjwm-rvh2-c87w', 'webpack']], 'npm\'s malware advisory of a package run did not record; OSV\'s record of evil not npm\'s')
      const bulk = calls.filter((call) => call.url.endsWith('/advisories/bulk')).map((call) => JSON.parse(call.opts.body))
      t.assert.deepStrictEqual(bulk, [{ evil: ['1.0.0'], ok: ['2.0.0'] }, { '@acme/secret': ['1.0.0'], hijacked: ['0.7.29'] }])
      const osvQueries = calls.filter((call) => call.url === 'https://api.osv.dev/v1/querybatch').flatMap((call) => JSON.parse(call.opts.body).queries)
      t.assert.deepStrictEqual(osvQueries.map(({ package: { name } }) => name).toSorted(), ['evil', 'ok'], 'OSV asked about run\'s alone')

      let printed = ''
      printAuditReport(run, { out: { write() {} }, err: { write: (s) => { printed += s } }, colors: false })
      t.assert.equal(printed, "\nScanned 2 packages recorded by run: 1 alert (1 malware)\n\nmalware in 1 dependency:\n  hijacked 0.7.29  GHSA-pjwm-rvh2-c87w  Embedded malware in hijacked  webpack\n")
      let painted = ''
      printAuditReport(run, { out: { write() {} }, err: { write: (s) => { painted += s } }, colors: true })
      const styled = (format, text) => styleText(format, text, { validateStream: false })
      t.assert.ok(painted.includes(`\n\n${styled(['bold', 'white', 'bgRed'], ' malware ')} in 1 dependency:\n`), painted)

      // Its own packages' npm malware advisories too, in the table and apart.
      const webpack = await audit([bundle], { reason: 'webpack', osv: true })
      t.assert.deepStrictEqual(webpack.rows.map(({ package: pkg }) => pkg), ['hijacked'])
      t.assert.deepStrictEqual(webpack.npmMalware.map(({ package: pkg, reason }) => [pkg, reason]), [['hijacked', 'webpack']])
      // With no --reason: npm's alone, OSV's record in the table only.
      const everything = await audit([bundle], { osv: true })
      t.assert.deepStrictEqual(everything.rows.map(({ package: pkg }) => pkg), ['evil', 'hijacked'])
      t.assert.deepStrictEqual(everything.npmMalware.map(({ package: pkg }) => pkg), ['hijacked'])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit: the packages a package manager\'s lockfile locks, deduped with the files\' before anything is asked, for npm\'s malware advisories alone', withFetch(
  ({ opts }) => json(Object.hasOwn(JSON.parse(opts.body), 'evil')
    ? { evil: [{ id: 3, severity: 'critical', title: 'Malicious code in evil', url: 'https://github.com/advisories/GHSA-3333-4444-5555', vulnerable_versions: '*', cwe: ['CWE-506'] }] }
    : {}),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const lockfile = { path: join(tmp, 'pnpm-lock.yaml'), packages: [{ name: 'foo', version: '2.0.0' }, { name: 'evil', version: '6.6.6' }, { name: 'evil', version: '6.6.6' }] }
      const report = await audit([writeBundle(tmp)], { lockfile })
      t.assert.deepStrictEqual(calls.map((call) => JSON.parse(call.opts.body)), [{ baz: ['0.0.1'], foo: ['2.0.0'] }, { evil: ['6.6.6'] }], 'foo, which the bundle holds, asked once; evil apart, once')
      t.assert.deepStrictEqual(report.rows, [])
      t.assert.deepStrictEqual(report.npmMalware.map(({ package: pkg, id, reason }) => [pkg, id, reason]), [['evil', 'GHSA-3333-4444-5555', 'pnpm-lock.yaml']], 'named by the lockfile it is in')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit: the packages several lockfiles lock, each such package named by every lockfile locking it', withFetch(
  ({ opts }) => json(Object.hasOwn(JSON.parse(opts.body), 'evil')
    ? { evil: [{ id: 3, severity: 'critical', title: 'Malicious code in evil', url: 'https://github.com/advisories/GHSA-3333-4444-5555', vulnerable_versions: '*', cwe: ['CWE-506'] }] }
    : {}),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const lockfile = [
        { path: join(tmp, 'pnpm-lock.yaml'), name: 'pnpm-lock.yaml', packages: [{ name: 'foo', version: '2.0.0' }, { name: 'evil', version: '6.6.6' }] },
        { path: join(tmp, 'tools', 'package-lock.json'), name: 'tools/package-lock.json', packages: [{ name: 'evil', version: '6.6.6' }] },
      ]
      const report = await audit([writeBundle(tmp)], { lockfile })
      t.assert.deepStrictEqual(calls.map((call) => JSON.parse(call.opts.body)), [{ baz: ['0.0.1'], foo: ['2.0.0'] }, { evil: ['6.6.6'] }], 'evil asked once, whichever locks it')
      t.assert.deepStrictEqual(report.npmMalware.map(({ package: pkg, reason }) => [pkg, reason]), [['evil', 'pnpm-lock.yaml, tools/package-lock.json']], 'named by both')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test("audit with no file checks the packages of each JS lockfile stasis.config.json names, for malware, by its path there", withTmp((t, tmp) => {
  const spy = join(tmp, 'spy.mjs')
  writeFileSync(spy, NPM_SPY)
  const project = join(tmp, 'project')
  writeProject(project, { entries: { 'index.js': {}, 'cli.js': {} }, lockfiles: ['package-lock.json', 'tools/package-lock.json', 'contracts/soldeer.lock'] })
  const SRI = `sha512-${'A'.repeat(86)}==`
  const entry = (name, version) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: SRI })
  const lock = (name, deps) => `${JSON.stringify({ name, version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': { name, version: '1.0.0', dependencies: Object.fromEntries(deps.map(([dep, version]) => [dep, version])) },
    ...Object.fromEntries(deps.map(([dep, version]) => [`node_modules/${dep}`, entry(dep, version)])),
  } }, null, 2)}\n`
  writeFileSync(join(project, 'package-lock.json'), lock('app', [['bar', '2.0.0'], ['foo', '1.0.0']]))
  // tools/, a project of its own, locks evil, which no build of the root holds.
  mkdirSync(join(project, 'tools'))
  writeFileSync(join(project, 'tools', 'package-lock.json'), lock('tools', [['evil', '6.6.6']]))
  const r = runSpied(spy, project, ['audit'])
  t.assert.equal(r.status, 1, r.stderr)
  const asked = r.stderr.split('\n').filter((line) => line.startsWith('npm ')).toSorted()
  t.assert.deepStrictEqual(asked, ['npm {"bar":["2.0.0"],"foo":["1.0.0"]}', 'npm {"evil":["6.6.6"]}'])
  t.assert.match(r.stderr, /\nmalware in 1 dependency:\n {2}evil 6\.6\.6 {2}GHSA-3333-4444-5555 {2}Malicious code in evil {2}tools\/package-lock\.json\n$/u)
}))

test('printAuditReport: npm\'s malware advisories told where --reason\'s consumer recorded no package', (t) => {
  let printed = ''
  const row = { ecosystem: 'npm', package: 'hijacked', installed: '0.7.29', vulnerable: '=0.7.29', severity: 'malware', title: 'Embedded malware in hijacked', id: 'GHSA-pjwm-rvh2-c87w', source: 'registry', reason: '' }
  printAuditReport({ packages: [], rows: [], npmMalware: [row, { ...row, id: 'GHSA-1111-2222-3333', title: 'Malicious Package in hijacked' }], reason: 'esbuild' }, { out: { write() {} }, err: { write: (s) => { printed += s } }, colors: false })
  t.assert.equal(printed, "Scanned 0 packages recorded by esbuild\nNo dependencies recorded by esbuild\n\nmalware in 1 dependency:\n  hijacked 0.7.29  GHSA-pjwm-rvh2-c87w  Embedded malware in hijacked\n  hijacked 0.7.29  GHSA-1111-2222-3333  Malicious Package in hijacked\n", 'one line an advisory, no consumers where none is recorded')
})

test('audit() asks about a GitHub repo versioned by its .gitmodules branch `.` as the 0.0.0 every range covers', withFetch(
  ({ url, opts }) => {
    if (REFS.test(url)) return served()
    if (url === 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk') return json({})
    // OSV has no record of either as a GitHub Action.
    if (url === 'https://api.osv.dev/v1/querybatch') return json({ results: JSON.parse(opts.body).queries.map(() => ({})) })
    throw new Error(`unexpected request: ${url}`)
  },
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      // `.` is git's for the superproject's own branch, which the bundle does not know: no version of
      // its own, as 0.0.0 is, and no name advisories() takes. A branch it does take, every range covers.
      const sources = {
        '.': { name: 'top-pkg', version: '9.9.9', files: { 'src/entry.js': '' } },
        'lib/a': { name: 'acme/a', version: '.', ecosystem: 'github', files: { 'src/A.sol': '' } },
        'lib/b': { name: 'acme/b', version: 'main', ecosystem: 'github', files: { 'src/B.sol': '' } },
      }
      const bundle = writeBundle(tmp, 'snapshot.br', { ...ECOSYSTEMS_BUNDLE, sources, modules: {} })
      t.assert.deepStrictEqual(collectPackages([bundle]).map(({ name, version }) => `${name}@${version}`), ['acme/a@0.0.0', 'acme/b@main'])
      const advisory = { ghsa_id: 'GHSA-9999-8888-7777', state: 'published', summary: 'bug', severity: 'high', vulnerabilities: [{ vulnerable_version_range: '< 2.0.0' }] }
      const report = await audit([bundle], { github: githubClient(async () => [advisory]) })
      t.assert.deepStrictEqual(report.rows.map(({ package: pkg, installed }) => `${pkg}@${installed}`), ['acme/a@0.0.0', 'acme/b@main'])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() asks a GitHub repo its record stamps private of its repository alone, its name sent to OSV never', withFetch(
  ({ url, opts }) => {
    if (REFS.test(url)) return served()
    if (url === 'https://api.osv.dev/v1/querybatch') return json({ results: JSON.parse(opts.body).queries.map(() => ({})) })
    throw new Error(`unexpected request: ${url}`)
  },
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const lib = (name, repo) => ({ name, version: '1.0.0', ecosystem: 'github', repo, files: { 'src/A.sol': '' } })
      const sources = {
        '.': { name: 'top-pkg', version: '9.9.9', files: { 'src/entry.js': '' } },
        'lib/secret': lib('acme/secret', { github: 'acme/secret', directory: '', private: true }),
        'lib/open': lib('acme/open', { github: 'acme/open', directory: '' }),
      }
      const bundle = writeBundle(tmp, 'snapshot.br', { ...ECOSYSTEMS_BUNDLE, sources, modules: {} })
      t.assert.deepStrictEqual(collectPackages([bundle]), [
        { ecosystem: 'github', name: 'acme/open', version: '1.0.0' },
        { ecosystem: 'github', name: 'acme/secret', version: '1.0.0', private: true },
      ])
      const asked = []
      const advisory = { ghsa_id: 'GHSA-9999-8888-7777', state: 'published', summary: 'bug', severity: 'high', vulnerabilities: [{ vulnerable_version_range: '< 2.0.0' }] }
      const github = githubClient(async ({ repo }) => { asked.push(repo); return repo === 'acme/secret' ? [advisory] : [] })
      const osvQueries = () => calls.filter((call) => call.url === 'https://api.osv.dev/v1/querybatch').flatMap((call) => JSON.parse(call.opts.body).queries)

      const report = await audit([bundle], { github })
      t.assert.deepStrictEqual(osvQueries(), [{ package: { name: 'acme/open', ecosystem: 'GitHub Actions' } }], 'the stamped one is asked of OSV never')
      t.assert.ok(!calls.some((call) => /secret/u.test(`${call.url} ${call.opts?.body ?? ''}`)), 'no request but the repository\'s names it')
      t.assert.deepStrictEqual(asked.toSorted(), ['acme/open', 'acme/secret'], 'both asked of their repositories')
      t.assert.deepStrictEqual(report.rows.map(({ package: pkg, id }) => `${pkg} ${id}`), ['acme/secret GHSA-9999-8888-7777'], 'audited all the same')

      // A record of it stamped in one artifact, in one spelling, holds for every other.
      calls.length = 0
      const other = writeBundle(tmp, 'other.br', { ...ECOSYSTEMS_BUNDLE, modules: {}, sources: {
        '.': sources['.'], 'lib/secret': lib('ACME/Secret', { github: 'ACME/Secret', directory: '' }), 'lib/open': sources['lib/open'],
      } })
      t.assert.deepStrictEqual(collectPackages([other]).map((pkg) => pkg.private ?? false), [false, false], 'unstamped there')
      t.assert.deepStrictEqual(collectPackages([other, bundle]).filter((pkg) => pkg.private).map(({ name }) => name), ['acme/secret', 'ACME/Secret'])
      await audit([other, bundle], { github })
      t.assert.deepStrictEqual(osvQueries(), [{ package: { name: 'acme/open', ecosystem: 'GitHub Actions' } }])

      // A failure of its repository's request names the source asked, GitHub alone.
      const stampedOnly = writeBundle(tmp, 'stamped.br', { ...ECOSYSTEMS_BUNDLE, modules: {}, sources: { '.': sources['.'], 'lib/secret': sources['lib/secret'] } })
      const down = githubClient(async () => { throw new Error('down') })
      await t.assert.rejects(audit([stampedOnly], { github: down }), /^Error: GitHub advisories request failed: /u)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() sends OSV no GitHub repo github.com doesn\'t serve to anyone, stamped or not', withFetch(
  ({ url, opts }) => {
    if (REFS.test(url)) return REFS.exec(url)[1] === 'acme/hidden' ? new Response('Repository not found.', { status: 401 }) : served()
    if (url === 'https://api.osv.dev/v1/querybatch') return json({ results: JSON.parse(opts.body).queries.map(() => ({})) })
    throw new Error(`unexpected request: ${url}`)
  },
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const lib = (name) => ({ name, version: '1.0.0', ecosystem: 'github', repo: { github: name, directory: '' }, files: { 'src/A.sol': '' } })
      const sources = { '.': { name: 'top-pkg', version: '9.9.9', files: { 'src/entry.js': '' } }, 'lib/hidden': lib('acme/hidden'), 'lib/open': lib('acme/open') }
      await audit([writeBundle(tmp, 'snapshot.br', { ...ECOSYSTEMS_BUNDLE, sources, modules: {} })], { github: githubClient(async () => []) })
      const queries = calls.filter((call) => call.url === 'https://api.osv.dev/v1/querybatch').flatMap((call) => JSON.parse(call.opts.body).queries)
      t.assert.deepStrictEqual(queries, [{ package: { name: 'acme/open', ecosystem: 'GitHub Actions' } }])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() takes a private stamp from any record of the repository, one carrying no code, of another ecosystem, or the bundle\'s own', withFetch(
  ({ url, opts }) => {
    if (REFS.test(url)) return served()
    if (url === 'https://api.osv.dev/v1/querybatch') return json({ results: JSON.parse(opts.body).queries.map(() => ({})) })
    throw new Error(`unexpected request: ${url}`)
  },
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const top = { name: 'top-pkg', version: '9.9.9', files: { 'src/entry.js': '' } }
      const lib = (name, repo, files = { 'src/A.sol': '' }) => ({ name, version: '1.0.0', ecosystem: 'github', ...(repo && { repo }), files })
      const write = (name, sources, extra = {}) => writeBundle(tmp, name, { ...ECOSYSTEMS_BUNDLE, modules: {}, sources: { '.': top, ...sources }, ...extra })
      // Its foundry.toml alone, no code: no package of it to audit there, but its stamp all the same.
      const manifestOnly = write('manifest.br', { 'lib/secret': lib('acme/secret', { github: 'acme/secret', directory: '', private: true }, { 'foundry.toml': '' }) })
      const code = write('code.br', {
        'lib/secret': lib('acme/secret'),
        // Stamped by a Soldeer git dependency's record of the same repository, in another spelling.
        'lib/forge': lib('acme/forge'),
        'dependencies/forge-1.0.0': { name: 'forge', version: '1.0.0', ecosystem: 'soldeer', repo: { github: 'ACME/Forge', directory: '', private: true }, files: { 'foundry.toml': '' } },
        'lib/open': lib('acme/open'),
      })
      // Stamped as the bundle's own repo.
      const own = write('own.br', { 'lib/app': lib('acme/app') }, { repo: { github: 'acme/app', directory: '', private: true } })

      t.assert.deepStrictEqual(collectPackages([manifestOnly]), [], 'no code of it there')
      const stampedNames = (files) => collectPackages(files).filter((pkg) => pkg.private).map(({ name }) => name)
      t.assert.deepStrictEqual(stampedNames([code]), ['acme/forge'])
      t.assert.deepStrictEqual(stampedNames([code, manifestOnly]), ['acme/forge', 'acme/secret'])
      t.assert.deepStrictEqual(stampedNames([own]), ['acme/app'])

      await audit([code, manifestOnly, own], { github: githubClient(async () => []) })
      const queries = calls.filter((call) => call.url === 'https://api.osv.dev/v1/querybatch').flatMap((call) => JSON.parse(call.opts.body).queries)
      t.assert.deepStrictEqual(queries, [{ package: { name: 'acme/open', ecosystem: 'GitHub Actions' } }], 'the unstamped one alone')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

// A dependency record, recording `github` as its repo where given.
const depRecord = (name, version, github) => ({ name, version, ecosystem: 'npm', ...(github && { repo: { github } }), files: { 'index.js': '' } })
// npm's registry answering the bulk advisories request with none, and for each package of `named`
// (name -> repository) the document of any version, which names that repository: the newest one
// audited is the one looked up.
const VERSION_DOCUMENT = /^https:\/\/registry\.npmjs\.org\/([^/]+)\/([^/]+)$/u
const registry = (named) => ({ url }) => {
  if (url === 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk') return json({})
  const [, name, version] = VERSION_DOCUMENT.exec(url) ?? []
  if (Object.hasOwn(named, name)) return json({ name, version, repository: named[name] })
  throw new Error(`unexpected request: ${url}`)
}
const listing = (asked) => githubClient(async ({ repo }) => { asked.push(repo); return [] })
const lookedUp = (calls) => calls.map((call) => call.url).filter((url) => VERSION_DOCUMENT.test(url)).toSorted()

test('audit() asks the repo an artifact records for a dependency instead of looking one up', withFetch(
  registry({ 'looked-up': 'github:o/looked-up', moved: 'github:new/moved' }),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const bundle = writeBundle(tmp, 'snapshot.br', {
        formats: {},
        modules: {
          'node_modules/dep': depRecord('dep', '1.0.0', 'o/dep'),
          'node_modules/looked-up': depRecord('looked-up', '1.0.0'),
          // A package that moved: its versions record two repos, and advisories() takes one a name.
          'node_modules/moved': depRecord('moved', '1.0.0', 'old/moved'),
          'node_modules/a/node_modules/moved': depRecord('moved', '2.0.0', 'new/moved'),
        },
      })
      t.assert.deepStrictEqual(collectPackages([bundle]).map(({ name, version, github }) => [`${name}@${version}`, github]), [
        ['dep@1.0.0', 'o/dep'], ['looked-up@1.0.0', undefined], ['moved@1.0.0', undefined], ['moved@2.0.0', undefined],
      ])
      const asked = []
      await audit([bundle], { repoAdvisories: true, github: listing(asked) })
      t.assert.deepStrictEqual(asked.toSorted(), ['new/moved', 'o/dep', 'o/looked-up'])
      t.assert.deepStrictEqual(lookedUp(calls), ['https://registry.npmjs.org/looked-up/1.0.0', 'https://registry.npmjs.org/moved/2.0.0'],
        'only what no artifact records, or records two of, is looked up')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() asks the repo a bundled package.json names where no repo is recorded, instead of looking one up', withFetch(
  registry({ 'not-github': 'github:o/not-github', 'bad-json': 'github:o/bad-json', locked: 'github:o/locked' }),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      // A record from before `repo`, carrying its package.json.
      const withManifest = (name, repository, text = JSON.stringify({ name, version: '1.0.0', repository })) =>
        ({ ...depRecord(name, '1.0.0'), files: { 'index.js': '', 'package.json': text } })
      const bundle = writeBundle(tmp, 'snapshot.br', {
        formats: {},
        modules: {
          'node_modules/from-manifest': withManifest('from-manifest', { type: 'git', url: 'git+https://github.com/o/from-manifest.git' }),
          'node_modules/recorded': { ...withManifest('recorded', 'github:other/recorded'), repo: { github: 'o/recorded' } },
          'node_modules/not-github': withManifest('not-github', 'https://gitlab.com/o/not-github'),
          'node_modules/bad-json': withManifest('bad-json', undefined, '{'),
          // A byte order mark, which Node reads a package.json past, and a bundle keeps.
          'node_modules/bom': withManifest('bom', undefined, `\uFEFF${JSON.stringify({ name: 'bom', version: '1.0.0', repository: 'github:o/bom' })}`),
        },
      })
      // A lockfile records the package.json's digest alone.
      const lock = writeLock(tmp, 'stasis.lock.json', {
        modules: { 'node_modules/locked': { name: 'locked', version: '1.0.0', files: { 'index.js': 'sha512-a', 'package.json': 'sha512-b' } } },
      })
      t.assert.deepStrictEqual(collectPackages([bundle, lock]).map(({ name, github }) => [name, github]), [
        ['bad-json', undefined], ['bom', 'o/bom'], ['from-manifest', 'o/from-manifest'], ['locked', undefined], ['not-github', undefined], ['recorded', 'o/recorded'],
      ])
      const asked = []
      await audit([bundle, lock], { repoAdvisories: true, github: listing(asked) })
      t.assert.deepStrictEqual(asked.toSorted(), ['o/bad-json', 'o/bom', 'o/from-manifest', 'o/locked', 'o/not-github', 'o/recorded'])
      t.assert.deepStrictEqual(lookedUp(calls), ['bad-json', 'locked', 'not-github'].map((name) => `https://registry.npmjs.org/${name}/1.0.0`),
        'only what neither the record nor a bundled package.json names is looked up')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

test('audit() looks up a name two artifacts record different repos for, whatever their order', withFetch(
  registry({ split: 'github:o/split' }),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const [a, b] = ['o/split-a', 'o/split-b'].map((github, i) =>
        writeBundle(tmp, `${i}.br`, { formats: {}, modules: { 'node_modules/split': depRecord('split', '1.0.0', github) } }))
      const orders = [[a, b], [b, a]]
      for (const files of orders) {
        t.assert.deepStrictEqual(collectPackages(files), [{ ecosystem: 'npm', name: 'split', version: '1.0.0' }], 'no repo where they disagree')
      }
      const asked = await Promise.all(orders.map(async (files) => {
        const repos = []
        await audit(files, { repoAdvisories: true, github: listing(repos) })
        return repos
      }))
      t.assert.deepStrictEqual(asked, [['o/split'], ['o/split']], 'the repo looked up, not either one recorded')
      t.assert.deepStrictEqual(lookedUp(calls), Array(2).fill('https://registry.npmjs.org/split/1.0.0'))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))

// ── vendored copies ──────────────────────────────────────────────────────────
// Next.js ships copies of other packages in dist/compiled, its record listing those an artifact carries a
// file of as `vendored`: one with a version of its own (react-is), one without (ua-parser-js).
const REACT_IS = '19.3.0-canary-278794d7-20261002'
const NEXT_VENDORED = {
  'dist/compiled/react-is': { name: 'react-is', version: REACT_IS },
  'dist/compiled/ua-parser-js': { name: 'ua-parser-js' },
}
const nextRecord = (files) => ({ name: 'next', version: '16.4.0', ecosystem: 'npm', vendored: NEXT_VENDORED, files })
const NEXT_FILES = {
  'dist/server/next.js': 'require("../compiled/react-is")\n',
  'dist/compiled/react-is/index.js': '// react-is\n',
  'dist/compiled/react-is/package.json': '{}',
  'dist/compiled/ua-parser-js/ua-parser.js': '// ua\n',
}
const writeNextBundle = (dir, extra = {}) => writeBundle(dir, 'next.br', {
  formats: {},
  modules: { 'node_modules/next': nextRecord(NEXT_FILES) },
  imports: {
    '*': {
      'src/entry.js': { next: 'node_modules/next/dist/server/next.js' },
      'node_modules/next/dist/server/next.js': { '../compiled/react-is': 'node_modules/next/dist/compiled/react-is/index.js' },
    },
  },
  reason: { run: ['src/entry.js', ...Object.keys(NEXT_FILES).map((rel) => `node_modules/next/${rel}`)], webpack: ['src/entry.js'] },
  ...extra,
})
const VENDORED_PACKAGES = [
  { ecosystem: 'npm', name: 'next', version: '16.4.0' },
  { ecosystem: 'npm', name: 'react-is', version: REACT_IS, vendoredIn: ['next@16.4.0'], vendoredOnly: true },
  { ecosystem: 'npm', name: 'ua-parser-js', version: undefined, vendoredIn: ['next@16.4.0'], vendoredOnly: true },
]

test('collectPackages audits the copies a dependency ships, from a bundle and from a lockfile alike', withTmp((t, tmp) => {
  t.assert.deepStrictEqual(collectPackages([writeNextBundle(tmp)]), VENDORED_PACKAGES)
  const hashed = Object.fromEntries(Object.entries(NEXT_FILES).map(([rel, text]) => [rel, sha512integrity(text)]))
  const lock = writeLock(tmp, 'stasis.lock.json', { modules: { 'node_modules/next': nextRecord(hashed) } })
  t.assert.deepStrictEqual(collectPackages([lock]), VENDORED_PACKAGES)
}))

test('collectPackages audits a copy by its real code alone, and says where else it is installed', withTmp((t, tmp) => {
  // react-is shipped only as its package.json: no copy of it is present.
  const manifestOnly = writeBundle(tmp, 'manifest.br', {
    formats: {},
    modules: { 'node_modules/next': { ...nextRecord({ 'dist/server/next.js': '', 'dist/compiled/react-is/package.json': '{}' }), vendored: { 'dist/compiled/react-is': NEXT_VENDORED['dist/compiled/react-is'] } } },
  })
  t.assert.deepStrictEqual(collectPackages([manifestOnly]).map((pkg) => pkg.name), ['next'])
  // Installed in a bucket of its own as well: no longer vendored only.
  const both = writeBundle(tmp, 'both.br', {
    formats: {},
    modules: { 'node_modules/next': nextRecord(NEXT_FILES), 'node_modules/react-is': { name: 'react-is', version: REACT_IS, files: { 'index.js': '' } } },
  })
  t.assert.deepStrictEqual(collectPackages([both]).find((pkg) => pkg.name === 'react-is'),
    { ecosystem: 'npm', name: 'react-is', version: REACT_IS, vendoredIn: ['next@16.4.0'], vendoredOnly: false })
}))

test('audit() asks about a versioned copy, says it is vendored, attributes it, and lists a versionless one as not audited', withFetch(
  () => new Response(JSON.stringify({
    'react-is': [{ id: 7, severity: 'high', title: 'bug', url: 'https://x', vulnerable_versions: '*' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }),
  async (t, calls) => {
    const tmp = mkdtempSync(join(tmpdir(), 'stasis-audit-'))
    try {
      const report = await audit([writeNextBundle(tmp)])
      t.assert.deepStrictEqual(JSON.parse(calls[0].opts.body), { next: ['16.4.0'], 'react-is': [REACT_IS] }, 'a copy with no version is never asked about')
      t.assert.deepStrictEqual(report.rows.map(({ package: name, installed, reason }) => ({ name, installed, reason })),
        [{ name: 'react-is', installed: `${REACT_IS} (vendored in next@16.4.0)`, reason: 'run' }])
      t.assert.deepStrictEqual(report.skipped.map(({ name, because }) => [name, because]),
        [['ua-parser-js', 'a copy vendored in next@16.4.0 whose package.json gives no version, so no advisory can be matched to it']])
      const err = []
      printAuditReport(report, { out: { write() {} }, err: { write: (s) => err.push(s) }, colors: false })
      t.assert.ok(err.join('').includes('Not audited:\n  npm ua-parser-js  a copy vendored in next@16.4.0 whose package.json gives no version, so no advisory can be matched to it\n'), err.join(''))
      // --why follows the import graph into the copy.
      const why = await audit([writeNextBundle(tmp)], { why: true })
      t.assert.equal(why.rows[0].reason, 'run: next -> react-is')
      // --reason: a copy with no version is the consumer's as its files are, listed as not audited.
      t.assert.deepStrictEqual((await audit([writeNextBundle(tmp)], { reason: 'run' })).skipped.map(({ name }) => name), ['ua-parser-js'])
      const webpack = await audit([writeNextBundle(tmp)], { reason: 'webpack' })
      t.assert.deepStrictEqual([webpack.packages, webpack.skipped], [[], []], 'webpack recorded first-party code alone')
      let none = ''
      printAuditReport(webpack, { out: { write() {} }, err: { write: (s) => { none += s } }, colors: false })
      t.assert.equal(none, 'Scanned 0 packages recorded by webpack\nNo dependencies recorded by webpack\n')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
))
