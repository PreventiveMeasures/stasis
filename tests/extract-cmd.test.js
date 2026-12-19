import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { State } from '@exodus/stasis-core/state'
import { buildSolidityBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { extractCommand, lockfileFromBundle } from '@exodus/stasis-core/extract'
import { prune } from '@exodus/stasis-core/prune'
import { sha512integrity } from '@exodus/stasis-core/state-util'
import { withTmp } from './tmp.helper.js'

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'stasis', 'bin', 'stasis.js')
const fixtures = join(here, 'fixtures')
const solFixtures = join(fixtures, 'solidity-bundle')

const cleanEnv = (() => {
  const {
    EXODUS_STASIS_LOCK: _l,
    EXODUS_STASIS_SCOPE: _s,
    EXODUS_STASIS_BUNDLE: _b,
    EXODUS_STASIS_BUNDLE_FILE: _bf,
    EXODUS_STASIS_DEBUG: _d,
    EXODUS_STASIS_SHARD_SIGNAL_FLUSH: _ssf,
    ...rest
  } = process.env
  return rest
})()

const runCli = (args, opts = {}) => {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8', env: cleanEnv, ...opts })
  r.stdout = stripVTControlCharacters(r.stdout)
  r.stderr = stripVTControlCharacters(r.stderr)
  return r
}

// Build a real brotli code bundle at `out` from the given fixture + entries.
// Uses the Solidity bundler (no JS scan involved).
const buildBundle = async (cwd, entries, out, extra = {}) => {
  await bundleCommand({ cwd, entries, output: out, ...extra })
  return Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
}

// Hand-craft an on-disk bundle from raw JSON, bypassing Bundle.serialize --
// for malformed/adversarial shapes a real builder would never produce.
const writeRawBundle = (path, json) => writeFileSync(path, brotliCompressSync(JSON.stringify(json)))

test('lockfileFromBundle hashes every source and carries entries/config/metadata across', async (t) => {
  const bundle = await buildSolidityBundle({ cwd: join(solFixtures, 'basic'), entries: ['src/A.sol'] })
  const lock = lockfileFromBundle(bundle)
  t.assert.ok(lock instanceof Lockfile)
  t.assert.deepStrictEqual(lock.config, bundle.config)
  t.assert.deepStrictEqual([...lock.entries], [...bundle.entries])

  // Same bucket dirs, and each file's recorded value is the SRI digest of the
  // bundle's source bytes (not the bytes themselves).
  t.assert.deepStrictEqual([...lock.modules.keys()].toSorted(), [...bundle.modules.keys()].toSorted())
  for (const [dir, { files }] of bundle.modules) {
    for (const [rel, content] of Object.entries(files)) {
      t.assert.equal(lock.modules.get(dir).files[rel], sha512integrity(content))
    }
  }
})

test('extractCommand writes every bundled source to disk with byte-for-byte fidelity', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'out.code.br')
  const bundle = await buildBundle(join(solFixtures, 'basic'), ['src/A.sol'], bundlePath)

  const outDir = join(tmp, 'extracted')
  const { dir, files } = extractCommand({ bundleFile: bundlePath, output: outDir })

  t.assert.equal(dir, outDir)
  t.assert.equal(files, bundle.sources.size)
  for (const [file, content] of bundle.sources) {
    t.assert.equal(readFileSync(join(outDir, file), 'utf8'), content)
  }
}))

test('extractCommand writes a stasis.lock.json that is consistent with the extracted files', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'out.code.br')
  const bundle = await buildBundle(join(solFixtures, 'basic'), ['src/A.sol'], bundlePath)

  const outDir = join(tmp, 'extracted')
  extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' })

  const lockPath = join(outDir, 'stasis.lock.json')
  t.assert.ok(existsSync(lockPath), 'lockfile must be written into the output dir')
  const lock = Lockfile.parse(readFileSync(lockPath, 'utf8'))

  t.assert.deepStrictEqual([...lock.entries].toSorted(), [...bundle.entries].toSorted())
  // Every hash in the lockfile matches the on-disk file we just extracted.
  for (const [dir, { files }] of lock.modules) {
    for (const [rel, hash] of Object.entries(files)) {
      const file = dir === '.' ? rel : `${dir}/${rel}`
      t.assert.equal(hash, sha512integrity(readFileSync(join(outDir, file))))
    }
  }
  // The bundle's resolution + format maps are carried across, so the derived
  // lockfile attests resolutions and formats, not just bytes.
  t.assert.deepStrictEqual(lock.imports, bundle.imports)
  t.assert.ok(lock.imports.size > 0, 'fixture bundle must have resolution edges to make this meaningful')
  t.assert.deepStrictEqual(lock.formats, bundle.formats)
  t.assert.ok(lock.formats.size > 0, 'fixture bundle must have formats to make this meaningful')
}))

test('extractCommand round-trips a scope=full bundle with workspace sources + node_modules buckets', withTmp(async (t, tmp) => {
  const cwd = join(solFixtures, 'with-node-modules')
  const bundlePath = join(tmp, 'nm.code.br')
  const bundle = await buildBundle(cwd, ['src/A.sol'], bundlePath, { mappingFile: 'remappings.txt' })

  const outDir = join(tmp, 'extracted')
  const { files } = extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' })

  // Workspace source + both dependency files land at their project-relative paths.
  t.assert.equal(files, bundle.sources.size)
  for (const [file, content] of bundle.sources) {
    t.assert.equal(readFileSync(join(outDir, file), 'utf8'), content)
  }

  // node_modules buckets carry their package identity through to the lockfile.
  const lock = Lockfile.parse(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual([...lock.entries], ['src/A.sol'])
  t.assert.equal(lock.modules.get('node_modules/foo')?.name, 'foo')
  t.assert.equal(lock.modules.get('node_modules/foo')?.version, '1.2.3')
  t.assert.equal(lock.modules.get('node_modules/@oz/contracts')?.name, '@oz/contracts')
  t.assert.equal(lock.modules.get('node_modules/@oz/contracts')?.version, '5.0.0')
}))

test('an extracted tree validates cleanly under stasis prune', withTmp(async (t, tmp) => {
  const cwd = join(solFixtures, 'with-node-modules')
  const bundlePath = join(tmp, 'nm.code.br')
  await buildBundle(cwd, ['src/A.sol'], bundlePath, { mappingFile: 'remappings.txt' })

  const outDir = join(tmp, 'extracted')
  extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' })

  // prune is a separate code path: it reads the extracted lockfile and re-hashes
  // the extracted node_modules files from disk. A consistent extract validates
  // every dependency file and removes none.
  const { removed, validated } = prune({ root: outDir })
  t.assert.deepStrictEqual(removed, [])
  t.assert.deepStrictEqual(
    validated.toSorted(),
    ['node_modules/@oz/contracts/utils/Math.sol', 'node_modules/foo/X.sol'],
  )
}))

test('extractCommand defaults the output dir to cwd', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'out.code.br')
  await buildBundle(join(solFixtures, 'basic'), ['src/A.sol'], bundlePath)

  const { dir } = extractCommand({ cwd: tmp, bundleFile: bundlePath, lock: 'add' })
  t.assert.equal(dir, tmp)
  t.assert.ok(existsSync(join(tmp, 'src', 'A.sol')))
  t.assert.ok(existsSync(join(tmp, 'stasis.lock.json')))
}))

test('extractCommand throws when the bundle file does not exist', withTmp((t, tmp) => {
  t.assert.throws(
    () => extractCommand({ bundleFile: join(tmp, 'nope.code.br'), output: tmp }),
    /bundle file not found/,
  )
}))

test('extractCommand refuses a bundle whose path escapes the output dir', withTmp((t, tmp) => {
  // Hand-craft a v1 code bundle whose source bucket dir climbs out of the
  // output dir via mid-path "..". Bundle.parse rejects root-escaping paths at
  // the schema boundary (posixPathEscapes) since it validates dirs like
  // Lockfile.parse, so extract's wrapped parse error fires first; extract's own
  // containment check stays behind it as defense-in-depth.
  const evil = {
    version: 1,
    config: { scope: 'full' },
    entries: ['evil.js'],
    sources: {
      'x/../../../../../../../../tmp-stasis-escape': {
        name: 'evil',
        version: '0.0.0',
        files: { 'pwned.js': 'boom\n' },
      },
    },
    modules: {},
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'evil.code.br')
  writeRawBundle(bundlePath, evil)
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: join(tmp, 'out') }),
    /not a valid stasis bundle/,
  )
  t.assert.ok(!existsSync('/tmp-stasis-escape/pwned.js'), 'must not write outside the output dir')
}))

test('extractCommand rejects a sibling dir that merely shares the output dir name as a prefix', withTmp((t, tmp) => {
  // Resolves to `<tmp>/out-evil/pwned.js`, a sibling of the `<tmp>/out` output
  // dir. The mid-path `..` needed to reach a sibling escapes the project root,
  // so Bundle.parse rejects it at the schema boundary; extract's own
  // trailing-separator containment check stays behind it as defense-in-depth.
  const evil = {
    version: 1,
    config: { scope: 'full' },
    entries: ['evil.js'],
    sources: {
      'z/../../out-evil': { name: 'evil', version: '0.0.0', files: { 'pwned.js': 'boom\n' } },
    },
    modules: {},
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'evil.code.br')
  writeRawBundle(bundlePath, evil)
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: join(tmp, 'out') }),
    /not a valid stasis bundle/,
  )
  t.assert.ok(!existsSync(join(tmp, 'out-evil', 'pwned.js')), 'must not write into a sibling dir')
}))

test('extractCommand accepts paths whose first segment begins with ".." (a real name, not a traversal)', withTmp((t, tmp) => {
  // `..foo.js` / `..cache/x.js` are legitimate names: resolve() keeps them safely inside outDir,
  // and Bundle.parse accepts them (posixPathEscapes is `../`-aware). A bare startsWith('..')
  // containment test wrongly flagged them as escaping -- rejecting a valid bundle -- even though the
  // lexical `<outDir>/` prefix check and the canonical-path check both pass. The fix aligns extract's
  // own `..`-relative test with posixPathEscapes. Note `src/..bar.js` was never affected (the `..` is
  // not the first segment), which is exactly the asymmetry that made the bare check a bug, not a policy.
  const bundle = new Bundle({
    config: { scope: 'full' },
    entries: new Set(['src/entry.js']),
    modules: new Map([
      ['.', { name: 'app', version: '1.0.0', files: {
        'src/entry.js': 'export const x = 1\n',
        '..foo.js': 'leading dotdot in a filename\n',
        '..cache/x.js': 'leading dotdot in a dir name\n',
      } }],
    ]),
    formats: new Map([
      ['src/entry.js', 'module'],
      ['..foo.js', 'resource'],
      ['..cache/x.js', 'resource'],
    ]),
    imports: new Map([['*', new Map([['src/entry.js', new Map()]])]]),
  })
  const bundlePath = join(tmp, 'dotdot.br')
  writeFileSync(bundlePath, brotliCompressSync(bundle.serialize()))

  const outDir = join(tmp, 'out')
  let res
  t.assert.doesNotThrow(() => { res = extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' }) })
  t.assert.equal(res.files, 3)

  // The files land INSIDE outDir with byte fidelity...
  t.assert.equal(readFileSync(join(outDir, '..foo.js'), 'utf8'), 'leading dotdot in a filename\n')
  t.assert.ok(statSync(join(outDir, '..foo.js')).isFile())
  t.assert.equal(readFileSync(join(outDir, '..cache', 'x.js'), 'utf8'), 'leading dotdot in a dir name\n')
  // ...and nothing escaped to a sibling/parent of outDir.
  t.assert.ok(!existsSync(join(tmp, '..foo.js')), 'must not write above the output dir')

  // The derived lockfile records the dotdot-named files by their exact keys, hashed over the on-disk bytes.
  const lock = Lockfile.parse(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'))
  t.assert.equal(lock.modules.get('.').files['..foo.js'], sha512integrity(readFileSync(join(outDir, '..foo.js'))))
  t.assert.equal(lock.modules.get('.').files['..cache/x.js'], sha512integrity(readFileSync(join(outDir, '..cache', 'x.js'))))
}))

test('extractCommand extracts a legacy v0 bundle but skips the lockfile', withTmp((t, tmp) => {
  // v0 buckets carry no package name/version; a lockfile must attest both for
  // every node_modules bucket, so none can be restored. The sources are still
  // extracted. (Deriving one used to crash inside Lockfile.serialize with an
  // empty error message.)
  const v0 = {
    version: 0,
    config: { scope: 'full' },
    sources: { 'src/a.js': 'x\n', 'node_modules/foo/index.js': 'y\n' },
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'v0.code.br')
  writeRawBundle(bundlePath, v0)
  const outDir = join(tmp, 'out')
  const { files } = extractCommand({ bundleFile: bundlePath, output: outDir })
  t.assert.equal(files, 2)
  t.assert.equal(readFileSync(join(outDir, 'src/a.js'), 'utf8'), 'x\n')
  t.assert.equal(readFileSync(join(outDir, 'node_modules/foo/index.js'), 'utf8'), 'y\n')
  t.assert.ok(!existsSync(join(outDir, 'stasis.lock.json')), 'no lockfile may be written for a v0 bundle')
}))

test('CLI: extract on a v0 bundle warns that the lockfile was not written', withTmp((t, tmp) => {
  const v0 = {
    version: 0,
    config: { scope: 'full' },
    sources: { 'src/a.js': 'x\n' },
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'v0.code.br')
  writeRawBundle(bundlePath, v0)
  const outDir = join(tmp, 'out')
  const r = runCli(['extract', '--lock=add', '-o', outDir, bundlePath])
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Extracted 1 file\(s\) to /)
  t.assert.match(r.stderr, /legacy v0 bundle records no package name\/version; stasis\.lock\.json not written/)
  t.assert.ok(!existsSync(join(outDir, 'stasis.lock.json')))
}))

test('extractCommand extracts a scope=node_modules bundle and its lockfile validates under prune', withTmp((t, tmp) => {
  // node_modules-scope bundles carry no entries/sources blocks; the derived
  // lockfile must omit them too (Lockfile.serialize branches on scope).
  const nm = {
    version: 1,
    config: { scope: 'node_modules' },
    modules: {
      'node_modules/foo': { name: 'foo', version: '1.2.3', files: { 'index.js': 'module.exports = 1\n' } },
    },
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'nm.code.br')
  writeRawBundle(bundlePath, nm)
  const outDir = join(tmp, 'out')
  const { files } = extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' })
  t.assert.equal(files, 1)
  t.assert.equal(readFileSync(join(outDir, 'node_modules/foo/index.js'), 'utf8'), 'module.exports = 1\n')

  const lockJson = JSON.parse(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'))
  t.assert.ok(!('entries' in lockJson) && !('sources' in lockJson), 'node_modules scope must omit entries/sources')
  const lock = Lockfile.parse(JSON.stringify(lockJson))
  t.assert.equal(lock.modules.get('node_modules/foo')?.version, '1.2.3')

  const { removed, validated } = prune({ root: outDir })
  t.assert.deepStrictEqual(removed, [])
  t.assert.deepStrictEqual(validated, ['node_modules/foo/index.js'])
}))

test('extractCommand extracts an empty bundle to just a lockfile', withTmp((t, tmp) => {
  const empty = { version: 1, config: { scope: 'node_modules' }, modules: {}, formats: {}, imports: {} }
  const bundlePath = join(tmp, 'empty.code.br')
  writeRawBundle(bundlePath, empty)
  const outDir = join(tmp, 'out')
  const { files } = extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' })
  t.assert.equal(files, 0)
  t.assert.ok(Lockfile.parse(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8')) instanceof Lockfile)
}))

test('extractCommand refuses duplicate paths from overlapping buckets', withTmp((t, tmp) => {
  // Two buckets that collapse to the same project-relative path: the flattening `sources` getter
  // would silently last-win, writing one file while the lockfile records two buckets with different
  // hashes for it. Bundle.parse now rejects the collision at the schema boundary (protecting every
  // consumer, not just extract), so extractCommand surfaces it as an invalid-bundle parse failure.
  const evil = {
    version: 1,
    config: { scope: 'node_modules' },
    modules: {
      'node_modules/foo': { name: 'foo', version: '1.0.0', files: { 'bar/x.js': 'one\n' } },
      'node_modules/foo/bar': { name: 'bar', version: '1.0.0', files: { 'x.js': 'two\n' } },
    },
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'dup.code.br')
  writeRawBundle(bundlePath, evil)
  const outDir = join(tmp, 'out')
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: outDir }),
    (err) => /extract: not a valid stasis bundle/.test(err.message) &&
      /duplicate file key 'node_modules\/foo\/bar\/x\.js' across bundle buckets/.test(err.cause?.message),
  )
  t.assert.ok(!existsSync(outDir), 'nothing may be written for a refused bundle')
}))

test('extractCommand refuses a bundle path used as both file and directory', withTmp((t, tmp) => {
  // `node_modules/foo/bar` is a file in one bucket and a directory implied by
  // another bucket's file -- writing both would throw halfway through (EEXIST
  // on the mkdir), leaving a partial tree. The plan phase must reject it.
  const evil = {
    version: 1,
    config: { scope: 'node_modules' },
    modules: {
      'node_modules/foo': { name: 'foo', version: '1.0.0', files: { bar: 'I am a file\n' } },
      'node_modules/foo/bar': { name: 'bar', version: '1.0.0', files: { 'x.js': 'nested\n' } },
    },
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'conflict.code.br')
  writeRawBundle(bundlePath, evil)
  const outDir = join(tmp, 'out')
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: outDir }),
    /used as both file and directory: node_modules\/foo\/bar/,
  )
  t.assert.ok(!existsSync(outDir), 'nothing may be written for a refused bundle')
}))

test('extractCommand refuses non-canonical bundle paths (empty file name)', withTmp((t, tmp) => {
  // files: { '': ... } resolves to the bucket dir itself; writing file content
  // AT node_modules/foo would break the next write into that dir.
  const evil = {
    version: 1,
    config: { scope: 'node_modules' },
    modules: {
      'node_modules/foo': { name: 'foo', version: '1.0.0', files: { '': 'boom\n', 'x.js': 'ok\n' } },
    },
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'noncanon.code.br')
  writeRawBundle(bundlePath, evil)
  const outDir = join(tmp, 'out')
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: outDir }),
    /non-canonical bundle path/,
  )
  t.assert.ok(!existsSync(outDir), 'nothing may be written for a refused bundle')
}))

test('extractCommand refuses non-string file content', withTmp((t, tmp) => {
  const evil = {
    version: 1,
    config: { scope: 'node_modules' },
    modules: {
      'node_modules/foo': { name: 'foo', version: '1.0.0', files: { 'x.js': 42 } },
    },
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'nonstring.code.br')
  writeRawBundle(bundlePath, evil)
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: join(tmp, 'out') }),
    /content is not a string: node_modules\/foo\/x\.js/,
  )
}))

// No bundle carries one (see tests/bundle-lockfile.test.js), so extract refuses it as it parses the bundle.
const lockfileRefusal = (err) => /extract: not a valid stasis bundle: /.test(err.message) &&
  /bundle: stasis\.lock\.json is a file no bundle may carry/.test(err.cause?.message)

test('extractCommand refuses a bundle that contains stasis.lock.json', withTmp((t, tmp) => {
  // The bundled file would replace the lockfile there, or plant one the next frozen extract trusts.
  const evil = {
    version: 1,
    config: { scope: 'full' },
    entries: ['a.js'],
    sources: {
      '.': { name: 'app', version: '0.0.0', files: { 'a.js': 'x\n', 'stasis.lock.json': '{"fake":true}\n' } },
    },
    modules: {},
    formats: {},
    imports: {},
  }
  const bundlePath = join(tmp, 'lockclash.code.br')
  writeRawBundle(bundlePath, evil)
  const outDir = join(tmp, 'out')
  t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' }), lockfileRefusal)
  t.assert.ok(!existsSync(outDir), 'nothing may be written for a refused bundle')
}))

test('extractCommand refuses a legacy v0 bundle that contains stasis.lock.json, in every lock mode', withTmp((t, tmp) => {
  // A v0 bundle derives no lockfile, but its file would still overwrite the one there (ignore) or plant one
  // in a fresh dir (none) that the next default extract then takes for the trusted attestation.
  const bundlePath = join(tmp, 'v0-lockclash.code.br')
  writeRawBundle(bundlePath, {
    version: 0,
    config: { scope: 'full' },
    sources: { 'a.js': 'x\n', 'stasis.lock.json': '{"planted":true}\n' },
    formats: {},
    imports: {},
  })
  const outDir = join(tmp, 'out')
  mkdirSync(outDir)
  writeFileSync(join(outDir, 'stasis.lock.json'), 'trusted\n')
  t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'ignore' }), lockfileRefusal)
  t.assert.equal(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'), 'trusted\n')
  t.assert.ok(!existsSync(join(outDir, 'a.js')), 'nothing may be written for a refused bundle')

  for (const lock of [undefined, 'none', 'add', 'replace', 'ignore']) {
    const fresh = join(tmp, `fresh-${lock}`)
    t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: fresh, lock }), lockfileRefusal)
    t.assert.ok(!existsSync(fresh), 'nothing may be written for a refused bundle')
  }
}))

test('extractCommand refuses a bundle carrying content for a payload-free stat record, writing nothing', withTmp((t, tmp) => {
  // A stat record carries no bytes, so `stasis validate` holds none to the repository: content for its
  // path is no file of the bundle's, and is never written (src/main.js would run it).
  for (const stat of ['stat:file', 'stat:directory']) {
    const bundlePath = join(tmp, `${stat.replace(':', '-')}.code.br`)
    writeRawBundle(bundlePath, appBundle({ 'src/a.js': "require('./evil.js')\n", 'src/evil.js': "console.log('evil')\n" }, { formats: { 'src/evil.js': stat } }))
    for (const lock of [undefined, 'none', 'ignore']) {
      const outDir = join(tmp, `out-${stat.replace(':', '-')}-${lock}`)
      t.assert.throws(
        () => extractCommand({ bundleFile: bundlePath, output: outDir, lock }),
        (err) => /extract: not a valid stasis bundle: /.test(err.message) && err.cause?.message === `bundle: 'src/evil.js' is a payload-free '${stat}' record, yet carries content`,
      )
      t.assert.ok(!existsSync(outDir), 'nothing may be written for a refused bundle')
    }
  }
}))

test('extractCommand reports a clear error for a file that is not a valid stasis bundle', withTmp((t, tmp) => {
  // A v1 bundle missing the required `formats`/`imports` fields trips Bundle.parse
  // with a message-less assert; extract must wrap it with context (which file).
  const malformed = {
    version: 1,
    config: { scope: 'full' },
    entries: ['src/a.js'],
    sources: { '.': { name: 'app', version: '0.0.0', files: { 'src/a.js': 'export const x = 1\n' } } },
    modules: {},
    // formats + imports deliberately omitted -- Bundle.parse asserts they are present
  }
  const bundlePath = join(tmp, 'malformed.br')
  writeRawBundle(bundlePath, malformed)
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: join(tmp, 'out') }),
    /not a valid stasis bundle/,
  )
}))

// --- CLI integration ---

test('CLI: extract with no bundle file prints usage', (t) => {
  const r = runCli(['extract'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Nothing to extract/)
})

test('CLI: extract with more than one bundle file prints usage', (t) => {
  const r = runCli(['extract', 'a.code.br', 'b.code.br'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /extract takes exactly one bundle file/)
})

test('CLI: extract writes sources + lockfile and prints a summary', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'out.code.br')
  await buildBundle(join(solFixtures, 'basic'), ['src/A.sol'], bundlePath)

  const outDir = join(tmp, 'extracted')
  const r = runCli(['extract', '--lock=add', '-o', outDir, bundlePath])
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(
    r.stderr,
    new RegExp(`\\[stasis\\] Extracted 2 file\\(s\\) and stasis\\.lock\\.json to ${outDir.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'),
  )
  t.assert.ok(existsSync(join(outDir, 'src', 'A.sol')))
  t.assert.ok(existsSync(join(outDir, 'src', 'B.sol')))
  t.assert.ok(existsSync(join(outDir, 'stasis.lock.json')))
}))

test('CLI: extract accepts the --output= long form', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'out.code.br')
  await buildBundle(join(solFixtures, 'basic'), ['src/A.sol'], bundlePath)
  const outDir = join(tmp, 'extracted')
  const r = runCli(['extract', '--lock=add', `--output=${outDir}`, bundlePath])
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.ok(existsSync(join(outDir, 'src', 'A.sol')))
  t.assert.ok(existsSync(join(outDir, 'stasis.lock.json')))
}))

// --- --lock ---

// A full-scope v1 bundle of the given files, each a `module` unless `formats` says otherwise.
const appBundle = (files, { formats = {}, executable, entries = ['src/a.js'], imports = {} } = {}) => ({
  version: 1,
  config: { scope: 'full' },
  entries,
  sources: { '.': { name: 'app', version: '1.0.0', files } },
  modules: {},
  formats: { ...Object.fromEntries(Object.keys(files).map((file) => [file, 'module'])), ...formats },
  imports,
  ...(executable && { executable }),
})

// The lockfile extract derives from a raw bundle.
const derivedLockfile = (json) => lockfileFromBundle(Bundle.parse(JSON.stringify(json))).serialize()
const writeDerivedLockfile = (dir, json) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'stasis.lock.json'), derivedLockfile(json))
}

// `bundled` must be refused over the lockfile `locked` derives, naming `difference`, with nothing written.
const assertRefused = (t, tmp, locked, bundled, difference) => {
  const outDir = join(tmp, 'out')
  rmSync(outDir, { recursive: true, force: true })
  writeDerivedLockfile(outDir, locked)
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, bundled)
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: outDir }),
    (err) => err.message.startsWith(`extract: --lock=frozen: the bundle does not match ${join(outDir, 'stasis.lock.json')}: `) &&
      err.message.endsWith(`: ${difference}`),
  )
  t.assert.ok(!existsSync(join(outDir, 'src')), 'nothing may be written for a refused bundle')
}

test('extract --lock defaults to none without a lockfile and to frozen over one, which it leaves as is', withTmp((t, tmp) => {
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle({ 'src/a.js': 'a\n', 'src/b.js': 'b\n' }))
  const outDir = join(tmp, 'out')
  t.assert.equal(extractCommand({ bundleFile: bundlePath, output: outDir }).lock, 'none')
  t.assert.equal(readFileSync(join(outDir, 'src', 'a.js'), 'utf8'), 'a\n')
  t.assert.ok(!existsSync(join(outDir, 'stasis.lock.json')), 'none writes no lockfile')
  extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' })

  // Re-encoded, so a rewrite of the lockfile would show: frozen verifies it, never writes it.
  const lockPath = join(outDir, 'stasis.lock.json')
  const compact = JSON.stringify(JSON.parse(readFileSync(lockPath, 'utf8')))
  writeFileSync(lockPath, compact)
  rmSync(join(outDir, 'src', 'b.js'))
  t.assert.equal(extractCommand({ bundleFile: bundlePath, output: outDir }).lock, 'frozen')
  t.assert.equal(readFileSync(lockPath, 'utf8'), compact)
  t.assert.equal(readFileSync(join(outDir, 'src', 'b.js'), 'utf8'), 'b\n')
}))

test('extract --lock=frozen refuses a changed, added or missing file before writing anything', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'a\n', 'src/b.js': 'b\n' }
  // src/a.js passes, so the refusal of src/b.js shows the plan is checked whole before the first write.
  assertRefused(t, tmp, appBundle(files), appBundle({ ...files, 'src/b.js': 'tampered\n' }), '["sources"]["."]["files"]["src/b.js"] differs')
  assertRefused(t, tmp, appBundle(files), appBundle({ ...files, 'src/evil.js': 'evil\n' }), '["sources"]["."]["files"]["src/evil.js"] is only in the bundle')
  // A bundle carrying part of what the lockfile attests -- one half of a split layout -- is not it either.
  assertRefused(t, tmp, appBundle(files), appBundle({ 'src/a.js': 'a\n' }), '["sources"]["."]["files"]["src/b.js"] is only in the lockfile')
}))

test('extract --lock=frozen checks the whole lockfile, not just the bytes it writes', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'a\n', 'bin/run.sh': '#!/bin/sh\n' }
  const formats = { 'bin/run.sh': 'shell' }
  const locked = appBundle(files, { formats })
  // Same bytes throughout: each bundle differs from the lockfile in one attested field alone.
  assertRefused(t, tmp, locked, appBundle(files, { formats, executable: ['bin/run.sh'] }), '["executable"] is only in the bundle')
  assertRefused(t, tmp, appBundle(files, { formats, executable: ['bin/run.sh'] }), locked, '["executable"] is only in the lockfile')
  assertRefused(t, tmp, locked, appBundle(files, { formats: { ...formats, 'src/a.js': 'commonjs' } }), '["formats"]["src/a.js"] differs')
  assertRefused(t, tmp, locked, appBundle(files, { formats, entries: ['bin/run.sh'] }), '["entries"][0] differs')
  assertRefused(t, tmp, locked, appBundle(files, { formats, imports: { '*': { 'src/a.js': { './b.js': 'bin/run.sh' } } } }), '["imports"]["*"] is only in the bundle')
  assertRefused(t, tmp, locked, { ...locked, sources: { '.': { ...locked.sources['.'], version: '2.0.0' } } }, '["sources"]["."]["version"] differs')
}))

test("extract --lock=frozen takes a lockfile recording the build's repo, as github-bundle writes beside its bundle", withTmp((t, tmp) => {
  const repo = { github: 'owner/name', directory: '', commit: 'a'.repeat(40) }
  const json = { ...appBundle({ 'src/a.js': 'a\n' }), repo }
  const lock = lockfileFromBundle(Bundle.parse(JSON.stringify(json)))
  lock.repo = repo
  const outDir = join(tmp, 'out')
  mkdirSync(outDir)
  writeFileSync(join(outDir, 'stasis.lock.json'), lock.serialize())
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, json)
  t.assert.equal(extractCommand({ bundleFile: bundlePath, output: outDir }).lock, 'frozen')
  t.assert.equal(readFileSync(join(outDir, 'src', 'a.js'), 'utf8'), 'a\n')
  // Nothing attested is waived beside it.
  rmSync(join(outDir, 'src'), { recursive: true })
  writeRawBundle(bundlePath, { ...appBundle({ 'src/a.js': 'tampered\n' }), repo })
  t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir }), /: \["sources"\]\["\."\]\["files"\]\["src\/a\.js"\] differs$/u)
  t.assert.ok(!existsSync(join(outDir, 'src')))
}))

test('extract --lock=replace replaces the lockfile already in the output dir, which --lock=none refuses', withTmp((t, tmp) => {
  const outDir = join(tmp, 'out')
  const old = appBundle({ 'src/a.js': 'old\n' })
  writeDerivedLockfile(outDir, old)
  const json = appBundle({ 'src/a.js': 'new\n' })
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, json)
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'none' }),
    /extract: unexpected .*stasis\.lock\.json with --lock=none/,
  )
  t.assert.equal(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'), derivedLockfile(old))
  t.assert.ok(!existsSync(join(outDir, 'src')))

  t.assert.equal(extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'replace' }).lock, 'replace')
  t.assert.equal(readFileSync(join(outDir, 'src', 'a.js'), 'utf8'), 'new\n')
  t.assert.equal(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'), derivedLockfile(json))
  // Into a fresh dir, replace derives the lockfile as none does.
  t.assert.equal(extractCommand({ bundleFile: bundlePath, output: join(tmp, 'fresh'), lock: 'replace' }).files, 1)
  t.assert.equal(readFileSync(join(tmp, 'fresh', 'stasis.lock.json'), 'utf8'), derivedLockfile(json))
}))

test('extract --lock=add merges each bundle into one lockfile, as the halves of a split layout', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'a\n', 'src/msg.txt': 'hi\n' }
  const formats = { 'src/msg.txt': 'resource' }
  const codePath = join(tmp, 'code.br')
  writeRawBundle(codePath, appBundle({ 'src/a.js': 'a\n' }))
  const resourcesPath = join(tmp, 'resources.br')
  writeRawBundle(resourcesPath, appBundle({ 'src/msg.txt': 'hi\n' }, { formats, entries: [] }))
  const outDir = join(tmp, 'out')
  for (const bundleFile of [codePath, resourcesPath]) {
    t.assert.equal(extractCommand({ bundleFile, output: outDir, lock: 'add' }).lock, 'add')
  }
  // The same lockfile as one bundle of both halves derives, which a frozen extract of either half then refuses.
  t.assert.equal(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'), derivedLockfile(appBundle(files, { formats })))
  t.assert.equal(readFileSync(join(outDir, 'src', 'msg.txt'), 'utf8'), 'hi\n')
  // Adding a bundle the lockfile already records is a no-op.
  extractCommand({ bundleFile: codePath, output: outDir, lock: 'add' })
  t.assert.equal(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'), derivedLockfile(appBundle(files, { formats })))

  const r = runCli(['extract', '--lock=add', '-o', outDir, codePath])
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Extracted 1 file\(s\) \(1 already in place\) to .*, added to stasis\.lock\.json/)
}))

test('extract --lock=add refuses to change anything the lockfile records, before writing anything', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'a\n', 'bin/run.sh': '#!/bin/sh\n' }
  const formats = { 'bin/run.sh': 'shell' }
  const locked = appBundle(files, { formats })
  for (const [bundled, conflict] of [
    [appBundle({ 'src/a.js': 'tampered\n' }), /content mismatch for 'src\/a\.js'/],
    [appBundle(files, { formats, executable: ['bin/run.sh'] }), /bin\/run\.sh's execute bit differs/],
    [appBundle({ 'src/a.js': 'a\n' }, { formats: { 'src/a.js': 'commonjs' } }), /format conflict for 'src\/a\.js'/],
    [{ ...locked, sources: { '.': { ...locked.sources['.'], version: '2.0.0' } } }, /module '\.' version mismatch/],
    [appBundle(files, { formats, imports: { '*': { 'src/a.js': { './x.js': 'src/a.js' } } } }), null],
  ]) {
    const outDir = join(tmp, 'out')
    rmSync(outDir, { recursive: true, force: true })
    writeDerivedLockfile(outDir, appBundle(files, { formats, imports: { '*': { 'src/a.js': { './x.js': 'bin/run.sh' } } } }))
    const lockText = readFileSync(join(outDir, 'stasis.lock.json'), 'utf8')
    const bundlePath = join(tmp, 'app.code.br')
    writeRawBundle(bundlePath, bundled)
    t.assert.throws(
      () => extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' }),
      (err) => err.message.startsWith(`extract: --lock=add: the bundle conflicts with ${join(outDir, 'stasis.lock.json')}: `) &&
        (conflict === null ? /import '\.\/x\.js' from 'src\/a\.js' resolves differently/ : conflict).test(err.message),
    )
    t.assert.equal(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'), lockText)
    t.assert.ok(!existsSync(join(outDir, 'src')), 'nothing may be written for a refused bundle')
  }
}))

test('extract --lock=add upgrades a stat record to the content the bundle carries, of the same kind alone', withTmp((t, tmp) => {
  // A run's statSync records a path's kind with no content, and its lock=add upgrades that record once a run
  // reads the path (file-formats.md); content for a path the lockfile holds no hash for is new to it either way.
  const files = { 'src/a.js': 'a\n', 'src/b.js': '' }
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle(files))
  for (const [stat, upgraded] of [['stat:file', true], ['stat:directory', false]]) {
    const outDir = join(tmp, stat.replace(':', '-'))
    const locked = JSON.parse(derivedLockfile(appBundle({ 'src/a.js': 'a\n' })))
    locked.formats['src/b.js'] = stat
    mkdirSync(outDir)
    writeFileSync(join(outDir, 'stasis.lock.json'), JSON.stringify(locked))
    if (upgraded) {
      extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' })
      t.assert.equal(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'), derivedLockfile(appBundle(files)))
    } else {
      t.assert.throws(
        () => extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' }),
        /--lock=add: the bundle conflicts with .*: lockfile merge: format conflict for 'src\/b\.js' \('stat:directory' vs 'module'\)/,
      )
      t.assert.ok(!existsSync(join(outDir, 'src')), 'nothing may be written for a refused bundle')
    }
  }
}))

// --- what is already on disk ---

test('extract never overwrites a file with other bytes, in any lock mode, writing nothing', withTmp((t, tmp) => {
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle({ 'src/a.js': 'a\n', 'src/b.js': 'new\n' }))
  for (const lock of [undefined, 'add', 'replace', 'ignore']) {
    const outDir = join(tmp, `out-${lock}`)
    mkdirSync(join(outDir, 'src'), { recursive: true })
    writeFileSync(join(outDir, 'src', 'b.js'), 'old\n')
    t.assert.throws(
      () => extractCommand({ bundleFile: bundlePath, output: outDir, lock }),
      /extract: src\/b\.js exists with other content/,
    )
    t.assert.equal(readFileSync(join(outDir, 'src', 'b.js'), 'utf8'), 'old\n')
    t.assert.ok(!existsSync(join(outDir, 'src', 'a.js')) && !existsSync(join(outDir, 'stasis.lock.json')), 'nothing may be written')
  }
}))

test('extract leaves a file already holding its bytes in place, a symlink to one included', withTmp((t, tmp) => {
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle({ 'src/a.js': 'a\n', 'src/b.js': 'b\n', 'src/c.js': 'c\n' }))
  const outDir = join(tmp, 'out')
  mkdirSync(join(outDir, 'src'), { recursive: true })
  writeFileSync(join(outDir, 'src', 'a.js'), 'a\n')
  const past = new Date('2001-01-01T00:00:00Z')
  utimesSync(join(outDir, 'src', 'a.js'), past, past)
  if (process.platform !== 'win32') {
    writeFileSync(join(tmp, 'b.js'), 'b\n')
    symlinkSync(join(tmp, 'b.js'), join(outDir, 'src', 'b.js'))
  }
  const { files, inPlace } = extractCommand({ bundleFile: bundlePath, output: outDir })
  t.assert.deepStrictEqual({ files, inPlace }, { files: 3, inPlace: process.platform === 'win32' ? 1 : 2 })
  // Not rewritten, so not even touched.
  t.assert.equal(statSync(join(outDir, 'src', 'a.js')).mtime.getTime(), past.getTime())
  if (process.platform !== 'win32') t.assert.ok(lstatSync(join(outDir, 'src', 'b.js')).isSymbolicLink())
  t.assert.equal(readFileSync(join(outDir, 'src', 'c.js'), 'utf8'), 'c\n')
}))

test('extract refuses a directory, a dangling symlink or a file in the way, writing nothing', withTmp((t, tmp) => {
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle({ 'src/a.js': 'a\n', 'src/lib/b.js': 'b\n' }))
  const cases = [
    ['a directory at a file', (out) => mkdirSync(join(out, 'src', 'lib', 'b.js'), { recursive: true }), /extract: src\/lib\/b\.js exists and is not a file/],
    ['a file at a directory', (out) => { mkdirSync(join(out, 'src'), { recursive: true }); writeFileSync(join(out, 'src', 'lib'), 'x\n') }, /extract: src\/lib is in the way of src\/lib\/b\.js: not a directory/],
    ['a file at the output dir', (out) => { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, 'x\n') }, /extract: output dir .* is not a directory/],
  ]
  if (process.platform !== 'win32') {
    cases.push(['a dangling symlink at a file', (out) => { mkdirSync(join(out, 'src'), { recursive: true }); symlinkSync(join(tmp, 'nowhere.js'), join(out, 'src', 'a.js')) }, /extract: src\/a\.js is a dangling symlink/])
    cases.push(['a dangling symlink at a directory', (out) => { mkdirSync(join(out, 'src'), { recursive: true }); symlinkSync(join(tmp, 'nowhere'), join(out, 'src', 'lib')) }, /extract: src\/lib is in the way of src\/lib\/b\.js: not a directory/])
  }
  for (const [what, setUp, refusal] of cases) {
    const outDir = join(tmp, what.replaceAll(' ', '-'), 'out')
    setUp(outDir)
    t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir }), refusal, what)
    t.assert.ok(!existsSync(join(tmp, 'nowhere.js')) && !existsSync(join(tmp, 'nowhere')), `${what}: nothing written through a link`)
    if (statSync(outDir).isDirectory()) t.assert.ok(!existsSync(join(outDir, 'src', 'a.js')) || lstatSync(join(outDir, 'src', 'a.js')).isSymbolicLink(), `${what}: nothing written`)
  }
}))

test('extract never writes over the bundle it reads, under its own name or another', withTmp((t, tmp) => {
  const json = appBundle({ 'src/a.js': 'a\n' })
  const links = [['its own path', null], ['a hard link', linkSync]]
  if (process.platform !== 'win32') links.push(['a symlink', symlinkSync])
  for (const [how, link] of links) {
    const outDir = join(tmp, how.replaceAll(' ', '-'))
    mkdirSync(join(outDir, 'src'), { recursive: true })
    const bundlePath = link === null ? join(outDir, 'src', 'a.js') : join(tmp, `${how.replaceAll(' ', '-')}.br`)
    writeRawBundle(bundlePath, json)
    if (link !== null) link(bundlePath, join(outDir, 'src', 'a.js'))
    const bytes = readFileSync(bundlePath)
    t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'ignore' }), /extract: src\/a\.js is the bundle being extracted/, how)
    t.assert.ok(readFileSync(bundlePath).equals(bytes), `${how}: the bundle is left as it was`)

    // Nor as the lockfile a mode writes.
    rmSync(join(outDir, 'src', 'a.js'))
    if (link === null) writeRawBundle(join(outDir, 'stasis.lock.json'), json)
    else link(bundlePath, join(outDir, 'stasis.lock.json'))
    const lockBundle = link === null ? join(outDir, 'stasis.lock.json') : bundlePath
    t.assert.throws(() => extractCommand({ bundleFile: lockBundle, output: outDir, lock: 'replace' }), /extract: stasis\.lock\.json is the bundle being extracted/, how)
    t.assert.ok(readFileSync(lockBundle).equals(bytes), `${how}: the bundle is left as it was`)
    t.assert.ok(!existsSync(join(outDir, 'src', 'a.js')), `${how}: nothing written`)
  }
}))

test('extract --lock=ignore neither reads nor writes the lockfile', withTmp((t, tmp) => {
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle({ 'src/a.js': 'a\n' }))
  const fresh = join(tmp, 'fresh')
  t.assert.equal(extractCommand({ bundleFile: bundlePath, output: fresh, lock: 'ignore' }).lock, 'ignore')
  t.assert.equal(readFileSync(join(fresh, 'src', 'a.js'), 'utf8'), 'a\n')
  t.assert.ok(!existsSync(join(fresh, 'stasis.lock.json')))

  // Not even parsed: a lockfile no other mode would take is left exactly as it is.
  const outDir = join(tmp, 'out')
  mkdirSync(outDir)
  writeFileSync(join(outDir, 'stasis.lock.json'), 'not json\n')
  extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'ignore' })
  t.assert.equal(readFileSync(join(outDir, 'src', 'a.js'), 'utf8'), 'a\n')
  t.assert.equal(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'), 'not json\n')
}))

test('extract --lock=frozen needs a lockfile in the output dir', withTmp((t, tmp) => {
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle({ 'src/a.js': 'a\n' }))
  const outDir = join(tmp, 'out')
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'frozen' }),
    /extract: --lock=frozen needs .*stasis\.lock\.json/,
  )
  t.assert.ok(!existsSync(outDir), 'nothing may be written for a refused bundle')
}))

test('extract --lock=frozen refuses a lockfile that does not parse, a dangling symlink included', withTmp((t, tmp) => {
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle({ 'src/a.js': 'a\n' }))
  const outDir = join(tmp, 'out')
  mkdirSync(outDir)
  writeFileSync(join(outDir, 'stasis.lock.json'), '{"not":"a lockfile"}\n')
  t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir }), /extract: not a valid stasis lockfile: /)

  if (process.platform === 'win32') return // symlinks need privileges there
  // Present, so the default is frozen: it must not be taken for an absent lockfile and written through.
  rmSync(join(outDir, 'stasis.lock.json'))
  symlinkSync(join(tmp, 'elsewhere.json'), join(outDir, 'stasis.lock.json'))
  t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir }), /extract: not a valid stasis lockfile: /)
  t.assert.ok(!existsSync(join(tmp, 'elsewhere.json')))
  t.assert.ok(!existsSync(join(outDir, 'src')))
}))

test('extract refuses a legacy v0 bundle over a lockfile unless --lock=ignore, as it derives none', withTmp((t, tmp) => {
  const outDir = join(tmp, 'out')
  writeDerivedLockfile(outDir, appBundle({ 'src/a.js': 'a\n' }))
  const bundlePath = join(tmp, 'v0.code.br')
  writeRawBundle(bundlePath, { version: 0, config: { scope: 'full' }, sources: { 'src/a.js': 'a\n' }, formats: {}, imports: {} })
  for (const [lock, message] of [
    [undefined, /a legacy v0 bundle can not be checked against /],
    ['add', /a legacy v0 bundle can not be added to /],
    ['replace', /a legacy v0 bundle can not replace /],
    ['none', /unexpected .* with --lock=none/],
  ]) {
    t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir, lock }), message)
  }
  t.assert.ok(!existsSync(join(outDir, 'src')))
  t.assert.equal(extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'ignore' }).files, 1)
}))

test('extractCommand rejects an unknown lock mode', withTmp((t, tmp) => {
  t.assert.throws(
    () => extractCommand({ bundleFile: join(tmp, 'app.code.br'), output: tmp, lock: 'load' }),
    /extract: lock must be one of frozen, add, replace, ignore, none \(got "load"\)/,
  )
}))

test('CLI: extract --lock reports the verification, and refuses an unknown mode', withTmp((t, tmp) => {
  const bundlePath = join(tmp, 'app.code.br')
  writeRawBundle(bundlePath, appBundle({ 'src/a.js': 'a\n' }))
  const outDir = join(tmp, 'out')
  t.assert.equal(runCli(['extract', '--lock=add', '-o', outDir, bundlePath]).status, 0)

  const r = runCli(['extract', '--lock=frozen', '-o', outDir, bundlePath])
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Extracted 1 file\(s\) \(1 already in place\) to .*, verified against stasis\.lock\.json/)

  const bad = runCli(['extract', '--lock=load', '-o', outDir, bundlePath])
  t.assert.equal(bad.status, 1)
  t.assert.match(bad.stderr, /Error: invalid --lock value/)
}))

test('extractCommand rejects a non-canonical base64 resource (tamper layer below the format tag)', withTmp((t, tmp) => {
  // The format tag says resource:base64, but the content has non-canonical padding
  // (or invalid characters Buffer.from would silently drop). assertCanonicalBase64
  // catches it -- otherwise a tampered bundle could ship an "asset" whose decoded
  // bytes are attacker-chosen and self-consistently round-trip through extract +
  // a derived lockfile, even though no honest producer would ever emit them.
  const malformed = {
    version: 1,
    config: { scope: 'full' },
    entries: ['src/entry.js'],
    sources: { '.': { name: 'app', version: '0.0.0', files: {
      'src/entry.js': 'console.log("ok")\n',
      'src/blob.bin': '!!!not_base64!!!',  // non-canonical: invalid characters
    } } },
    modules: {},
    formats: {
      'src/entry.js': 'commonjs',
      'src/blob.bin': 'resource:base64',
    },
    imports: {},
  }
  const bundlePath = join(tmp, 'lying.br')
  writeRawBundle(bundlePath, malformed)
  t.assert.throws(
    () => extractCommand({ bundleFile: bundlePath, output: join(tmp, 'out') }),
    /non-canonical base64.*src\/blob\.bin/,
  )
}))

test('lockfileFromBundle accepts canonical base64 and produces a hash matching the raw bytes', (t) => {
  // The honest-producer path: a base64 string that is its own canonical encoding
  // (no garbage characters, correct padding) round-trips through the assertion
  // and yields a hash over the DECODED bytes -- the same digest `stasis run`
  // would have recorded for the raw on-disk file.
  const raw = Buffer.from([0, 1, 2, 3, 0xff])
  const b64 = raw.toString('base64')
  const bundle = new Bundle({
    config: { scope: 'node_modules' },
    modules: new Map([
      ['node_modules/foo', { name: 'foo', version: '1.0.0', files: { 'asset.bin': b64 } }],
    ]),
    formats: new Map([['node_modules/foo/asset.bin', 'resource:base64']]),
  })
  const lock = lockfileFromBundle(bundle)
  t.assert.equal(lock.modules.get('node_modules/foo').files['asset.bin'], sha512integrity(raw))
})

// --- `stasis run --fs` directory captures (the `directory` format) ---

test('extractCommand skips a directory-listing entry on disk but keeps it in the lockfile', withTmp((t, tmp) => {
  // A `--fs` bundle keys a readdir listing at the directory's OWN path
  // ('src/assets'), alongside the files under it. extract must NOT write a file at
  // that path (the children recreate the directory; a file there would collide with
  // them at the file-vs-directory guard) -- but the derived lockfile still attests
  // the listing by hash.
  const bundle = new Bundle({
    config: { scope: 'full' },
    entries: new Set(['src/entry.js']),
    modules: new Map([
      ['.', { name: 'app', version: '1.0.0', files: {
        'src/entry.js': 'export const x = 1\n',
        'src/assets/a.txt': 'A',
        'src/assets': '["a.txt"]', // a workspace SUB-directory listing (rel='src/assets')
      } }],
      // a directory captured at a node_modules package ROOT keys the listing at the
      // bucket itself (rel === '') -- the case that needs moduleFileKey, not a
      // trailing-slash join, in the skip check.
      ['node_modules/dep', { name: 'dep', version: '2.0.0', ecosystem: 'npm', files: {
        '': '["index.js"]',
        'index.js': 'module.exports = 1\n',
      } }],
    ]),
    formats: new Map([
      ['src/entry.js', 'module'],
      ['src/assets/a.txt', 'resource'],
      ['src/assets', 'directory'],
      ['node_modules/dep', 'directory'],
      ['node_modules/dep/index.js', 'commonjs'],
    ]),
    imports: new Map([['*', new Map([['src/entry.js', new Map()]])]]),
  })
  const bundlePath = join(tmp, 'snap.br')
  writeFileSync(bundlePath, brotliCompressSync(bundle.serialize()))

  const outDir = join(tmp, 'out')
  t.assert.doesNotThrow(() => extractCommand({ bundleFile: bundlePath, output: outDir, lock: 'add' }))
  // workspace sub-directory listing: not written as a file, path is a real dir
  t.assert.equal(readFileSync(join(outDir, 'src', 'assets', 'a.txt'), 'utf8'), 'A')
  t.assert.ok(statSync(join(outDir, 'src', 'assets')).isDirectory(), 'the path is a real directory, not a file')
  // node_modules package-ROOT listing (rel=''): same, and the child still written
  t.assert.equal(readFileSync(join(outDir, 'node_modules', 'dep', 'index.js'), 'utf8'), 'module.exports = 1\n')
  t.assert.ok(statSync(join(outDir, 'node_modules', 'dep')).isDirectory())
  const lock = JSON.parse(readFileSync(join(outDir, 'stasis.lock.json'), 'utf8'))
  t.assert.equal(lock.formats['src/assets'], 'directory')
  t.assert.equal(lock.formats['node_modules/dep'], 'directory')
  t.assert.equal(lock.sources['.'].files['src/assets'], sha512integrity('["a.txt"]'))
}))

test('prune tolerates a --fs directory capture under node_modules', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', type: 'module' }))
  mkdirSync(join(tmp, 'node_modules', 'dep', 'locales'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '2.0.0' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(tmp, 'node_modules', 'dep', 'locales', 'en.json'), '{}\n')

  const u = (p) => pathToFileURL(join(tmp, p)).toString()
  const cap = new State(tmp, { scope: 'full', lock: 'add', bundle: 'none' })
  cap.addFile(u('node_modules/dep/index.js'))
  cap.addFile(u('node_modules/dep/locales/en.json'))
  cap.addFsDir(u('node_modules/dep/locales'), ['en.json']) // a SUB-directory (rel='locales')
  cap.addFsDir(u('node_modules/dep'), ['index.js', 'locales', 'package.json']) // the package ROOT (rel='')
  cap.write() // lockfile tags both node_modules/dep and .../locales as 'directory'

  // Without the fix, prune adds the directory path to its expected-FILE set, then
  // walkFiles (real files only) never yields it -> "missing on disk" throw. The
  // package-ROOT case (rel='') additionally needs moduleFileKey, not a trailing-slash
  // join, or the skip lookup misses 'node_modules/dep' and demands 'node_modules/dep/'.
  let res
  t.assert.doesNotThrow(() => { res = prune({ root: tmp }) })
  t.assert.ok(res.validated.includes('node_modules/dep/index.js'))
  t.assert.ok(res.validated.includes('node_modules/dep/locales/en.json'))
}))

test('prune still removes a file named in a recorded directory listing if its content is not recorded', withTmp((t, tmp) => {
  // A `directory` capture attests only the set of NAMES (a hashed JSON blob), not
  // the files' contents. So a file whose name appears in a recorded listing but
  // whose bytes were never recorded (not readFileSync'd / imported) is NOT trusted
  // and must still be pruned -- only content-hash-attested files survive.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', type: 'module' }))
  mkdirSync(join(tmp, 'node_modules', 'dep', 'locales'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '2.0.0' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(tmp, 'node_modules', 'dep', 'locales', 'a.json'), '{"a":1}\n')
  writeFileSync(join(tmp, 'node_modules', 'dep', 'locales', 'b.json'), '{"b":2}\n')

  const u = (p) => pathToFileURL(join(tmp, p)).toString()
  const cap = new State(tmp, { scope: 'full', lock: 'add', bundle: 'none' })
  cap.addFile(u('node_modules/dep/index.js'))
  cap.addFile(u('node_modules/dep/locales/a.json')) // a.json CONTENT recorded
  cap.addFsDir(u('node_modules/dep/locales'), ['a.json', 'b.json']) // listing names BOTH; b.json content NOT recorded
  cap.write()

  const res = prune({ root: tmp })
  t.assert.ok(res.validated.includes('node_modules/dep/locales/a.json'), 'content-recorded file kept')
  t.assert.ok(res.removed.includes('node_modules/dep/locales/b.json'), 'listed-but-content-unrecorded file removed')
  t.assert.ok(!existsSync(join(tmp, 'node_modules', 'dep', 'locales', 'b.json')))
  t.assert.ok(existsSync(join(tmp, 'node_modules', 'dep', 'locales', 'a.json')))
}))

test('extractCommand refuses sources or a bucket\'s files that are no object, which would read as files named by index', withTmp((t, tmp) => {
  const v1 = { version: 1, config: { scope: 'full' }, sources: {}, modules: {}, formats: {}, imports: {} }
  const v0 = { version: 0, config: { scope: 'full' }, formats: {}, imports: {} }
  for (const [name, json] of Object.entries({
    'v1 files as an array': { ...v1, sources: { '.': { name: 'app', files: ['x', 'y'] } } },
    'v1 files as a string': { ...v1, sources: { '.': { name: 'app', files: 'xy' } } },
    'v1 dependency files as an array': { ...v1, modules: { 'node_modules/foo': { name: 'foo', version: '1.0.0', files: ['x'] } } },
    'v1 sources as an array': { ...v1, sources: [{ name: 'app', files: { 'a.js': '1' } }] },
    'v0 sources as a string': { ...v0, sources: 'xy' },
    'v0 sources as an array': { ...v0, sources: ['x', 'y'] },
  })) {
    const bundlePath = join(tmp, 'bad.code.br')
    writeRawBundle(bundlePath, json)
    const outDir = join(tmp, 'out')
    t.assert.throws(() => extractCommand({ bundleFile: bundlePath, output: outDir }), /not a valid stasis bundle/, name)
    t.assert.ok(!existsSync(outDir), `${name}: nothing may be written`)
  }
}))
