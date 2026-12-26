import { test } from 'node:test'
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'

import { Bundle } from '@exodus/stasis-core/bundle'
import { extractCommand, lockfileFromBundle } from '@exodus/stasis-core/extract'
import { prune } from '@exodus/stasis-core/prune'
import { sha512integrity } from '@exodus/stasis-core/state-util'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { snapshot } from './extract.helper.js'
import { fixturePath, readBundle, readJson, readLockfile, writeBundleJson, writeTree } from './files.helper.js'
import { runCliSync } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

const windows = process.platform === 'win32' // where a symlink needs privileges

const LOCK = 'stasis.lock.json'
const read = (...path) => readFileSync(join(...path), 'utf8')

// The JSON of a full-scope bundle of `files`, each a `module` unless `formats` says otherwise; of a node_modules-scope
// one of `modules`, by directory; and of a legacy v0 one, which records no package.
const appBundle = (files, { formats = {}, entries = ['src/a.js'], version = '1.0.0', imports = {}, executable } = {}) => ({
  version: 1,
  config: { scope: 'full' },
  entries,
  sources: { '.': { name: 'app', version, files } },
  modules: {},
  formats: { ...Object.fromEntries(Object.keys(files).map((file) => [file, 'module'])), ...formats },
  imports,
  executable,
})
const depsBundle = (modules) => ({ version: 1, config: { scope: 'node_modules' }, modules, formats: {}, imports: {} })
const legacyBundle = (sources) => ({ version: 0, config: { scope: 'full' }, sources, formats: {}, imports: {} })
const pkg = (name, files) => ({ name, version: '1.0.0', files })

// The lockfile extract derives from a bundle of that JSON.
const derivedLockfile = (json) => lockfileFromBundle(Bundle.parse(JSON.stringify(json))).serialize()

// A bundle of `json`, which Bundle might refuse to write, as `tmp`'s app.code.br; and its extract into `tmp`'s out/.
const writeAppBundle = (tmp, json) => {
  const bundleFile = join(tmp, 'app.code.br')
  writeBundleJson(bundleFile, json)
  return bundleFile
}
const extractJson = (tmp, json, lock) => extractCommand({ bundleFile: writeAppBundle(tmp, json), output: join(tmp, 'out'), lock })

test('extractCommand writes every bundled source byte for byte, and with --lock=add the lockfile of them, which prune takes', withTmp(async (t, tmp) => {
  const bundleFile = join(tmp, 'nm.code.br')
  await bundleCommand({ cwd: fixturePath('solidity-bundle', 'with-node-modules'), entries: ['src/A.sol'], output: bundleFile, mappingFile: 'remappings.txt' })
  const bundle = readBundle(bundleFile)
  const out = join(tmp, 'extracted')
  const result = extractCommand({ bundleFile, output: out, lock: 'add' })
  t.assert.equal(result.dir, out)
  t.assert.equal(result.files, bundle.sources.size)
  for (const [file, content] of bundle.sources) t.assert.equal(read(out, file), content)

  const lock = readLockfile(join(out, LOCK))
  t.assert.deepStrictEqual(lock.config, bundle.config)
  t.assert.deepStrictEqual([...lock.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(Object.fromEntries([...lock.modules].map(([dir, { name, version }]) => [dir, `${name}@${version}`])), {
    '.': 'my-app@0.1.0', 'node_modules/foo': 'foo@1.2.3', 'node_modules/@oz/contracts': '@oz/contracts@5.0.0',
  })
  for (const [dir, { files }] of bundle.modules) {
    const digests = Object.keys(files).map((rel) => [rel, sha512integrity(readFileSync(join(out, dir, rel)))])
    t.assert.deepStrictEqual({ ...lock.modules.get(dir).files }, Object.fromEntries(digests))
  }
  // It attests resolutions and formats too, of which the fixture has some.
  t.assert.deepStrictEqual(lock.imports, bundle.imports)
  t.assert.ok(lock.imports.size > 0)
  t.assert.deepStrictEqual(lock.formats, bundle.formats)
  t.assert.ok(lock.formats.size > 0)

  // prune hashes the extracted dependencies against that lockfile on its own.
  const { removed, validated } = prune({ root: out })
  t.assert.deepStrictEqual(removed, [])
  t.assert.deepStrictEqual(validated.toSorted(), ['node_modules/@oz/contracts/utils/Math.sol', 'node_modules/foo/X.sol'])
}))

test('extractCommand defaults the output dir to cwd', withTmp((t, tmp) => {
  const bundleFile = writeAppBundle(tmp, appBundle({ 'src/a.js': 'a\n' }))
  t.assert.equal(extractCommand({ cwd: tmp, bundleFile, lock: 'add' }).dir, tmp)
  t.assert.ok(existsSync(join(tmp, 'src', 'a.js')))
  t.assert.ok(existsSync(join(tmp, LOCK)))
}))

test('extractCommand throws when the bundle file does not exist', withTmp((t, tmp) => {
  t.assert.throws(() => extractCommand({ bundleFile: join(tmp, 'nope.code.br'), output: tmp }), /bundle file not found/)
}))

test('extractCommand rejects an unknown lock mode', withTmp((t, tmp) => {
  t.assert.throws(
    () => extractJson(tmp, appBundle({ 'src/a.js': 'a\n' }), 'load'),
    /extract: lock must be one of frozen, add, replace, ignore, none \(got "load"\)/,
  )
}))

test('extractCommand accepts paths whose first segment begins with ".." (a real name, not a traversal)', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'a\n', '..foo.js': 'leading dotdot in a filename\n', '..cache/x.js': 'leading dotdot in a dir name\n' }
  t.assert.equal(extractJson(tmp, appBundle(files, { formats: { '..foo.js': 'resource', '..cache/x.js': 'resource' } }), 'add').files, 3)
  const out = join(tmp, 'out')
  for (const [file, content] of Object.entries(files)) t.assert.equal(read(out, file), content)
  t.assert.deepStrictEqual(readdirSync(tmp).toSorted(), ['app.code.br', 'out'], 'nothing written above the output dir')
  t.assert.deepStrictEqual({ ...readLockfile(join(out, LOCK)).modules.get('.').files }, Object.fromEntries(Object.entries(files).map(([file, content]) => [file, sha512integrity(content)])))
}))

test('extractCommand extracts a scope=node_modules bundle and its lockfile, of no entries or sources, validates under prune', withTmp((t, tmp) => {
  const content = 'module.exports = 1\n'
  t.assert.equal(extractJson(tmp, depsBundle({ 'node_modules/foo': pkg('foo', { 'index.js': content }) }), 'add').files, 1)
  const out = join(tmp, 'out')
  t.assert.equal(read(out, 'node_modules/foo/index.js'), content)
  t.assert.deepStrictEqual(readJson(join(out, LOCK)), {
    version: 0,
    config: { scope: 'node_modules' },
    modules: { 'node_modules/foo': pkg('foo', { 'index.js': sha512integrity(content) }) },
    imports: {},
    formats: {},
  })
  const { removed, validated } = prune({ root: out })
  t.assert.deepStrictEqual(removed, [])
  t.assert.deepStrictEqual(validated, ['node_modules/foo/index.js'])
}))

test('extractCommand extracts an empty bundle to just a lockfile', withTmp((t, tmp) => {
  t.assert.equal(extractJson(tmp, depsBundle({}), 'add').files, 0)
  t.assert.deepStrictEqual(readdirSync(join(tmp, 'out')), [LOCK])
  t.assert.equal(readLockfile(join(tmp, 'out', LOCK)).modules.size, 0)
}))

test('lockfileFromBundle hashes the bytes a base64 resource decodes to', (t) => {
  const raw = Buffer.from([0, 1, 2, 3, 0xff])
  const bundle = new Bundle({
    config: { scope: 'node_modules' },
    modules: new Map([['node_modules/foo', pkg('foo', { 'asset.bin': raw.toString('base64') })]]),
    formats: new Map([['node_modules/foo/asset.bin', 'resource:base64']]),
  })
  t.assert.equal(lockfileFromBundle(bundle).modules.get('node_modules/foo').files['asset.bin'], sha512integrity(raw))
})

test('extractCommand skips a directory-listing entry on disk but keeps it in the lockfile', withTmp((t, tmp) => {
  // A `--fs` bundle keys a readdir listing at the directory's own path: a subdirectory's among its bucket's files, a
  // package root's as the bucket's ''.
  extractJson(tmp, {
    ...appBundle({ 'src/a.js': 'a\n', 'src/assets/a.txt': 'A', 'src/assets': '["a.txt"]' }),
    modules: { 'node_modules/dep': { name: 'dep', version: '2.0.0', ecosystem: 'npm', files: { '': '["index.js"]', 'index.js': 'module.exports = 1\n' } } },
    formats: { 'src/a.js': 'module', 'src/assets/a.txt': 'resource', 'src/assets': 'directory', 'node_modules/dep': 'directory', 'node_modules/dep/index.js': 'commonjs' },
  }, 'add')
  const out = join(tmp, 'out')
  t.assert.equal(read(out, 'src/assets/a.txt'), 'A')
  t.assert.equal(read(out, 'node_modules/dep/index.js'), 'module.exports = 1\n')
  const { formats, sources } = readJson(join(out, LOCK))
  t.assert.equal(formats['src/assets'], 'directory')
  t.assert.equal(formats['node_modules/dep'], 'directory')
  t.assert.equal(sources['.'].files['src/assets'], sha512integrity('["a.txt"]'))
}))

// --- bundles refused as they are ---

const INVALID = /^extract: not a valid stasis bundle: /
const FORBIDDEN_LOCKFILE = /^bundle: stasis\.lock\.json is a file no bundle may carry/
const OUTSIDE = '/tmp-stasis-escape'

// A bundle, the refusal's message, and the message of its cause where stasis gives one.
const REFUSED = {
  'whose path escapes the output dir': [
    { ...appBundle({}), sources: { [`x${'/..'.repeat(8)}${OUTSIDE}`]: pkg('evil', { 'pwned.js': 'boom\n' }) } },
    INVALID, /^bundle: path 'x\/.*\/tmp-stasis-escape' escapes the root/,
  ],
  'whose path is in a sibling dir that shares the output dir name as a prefix': [
    { ...appBundle({}), sources: { 'z/../../out-evil': pkg('evil', { 'pwned.js': 'boom\n' }) } },
    INVALID, /^bundle: path 'z\/\.\.\/\.\.\/out-evil' escapes the root/,
  ],
  'with duplicate paths from overlapping buckets': [
    depsBundle({ 'node_modules/foo': pkg('foo', { 'bar/x.js': 'one\n' }), 'node_modules/foo/bar': pkg('bar', { 'x.js': 'two\n' }) }),
    INVALID, /duplicate file key 'node_modules\/foo\/bar\/x\.js' across bundle buckets/,
  ],
  'with a path used as both file and directory': [
    depsBundle({ 'node_modules/foo': pkg('foo', { bar: 'I am a file\n' }), 'node_modules/foo/bar': pkg('bar', { 'x.js': 'nested\n' }) }),
    /used as both file and directory: node_modules\/foo\/bar/,
  ],
  // It resolves to the bucket dir itself.
  'with a non-canonical path (an empty file name)': [depsBundle({ 'node_modules/foo': pkg('foo', { '': 'boom\n', 'x.js': 'ok\n' }) }), /non-canonical bundle path/],
  'with non-string file content': [depsBundle({ 'node_modules/foo': pkg('foo', { 'x.js': 42 }) }), /content is not a string: node_modules\/foo\/x\.js/],
  // Bytes Buffer.from would drop characters to decode, so that what is written isn't what was recorded.
  'with a non-canonical base64 resource': [
    appBundle({ 'src/a.js': 'a\n', 'src/blob.bin': '!!!not_base64!!!' }, { formats: { 'src/blob.bin': 'resource:base64' } }),
    /non-canonical base64.*src\/blob\.bin/,
  ],
  // It would replace the lockfile there, or plant one the next frozen extract trusts, though a v0 bundle derives none.
  'that contains stasis.lock.json': [appBundle({ 'src/a.js': 'a\n', [LOCK]: '{"fake":true}\n' }), INVALID, FORBIDDEN_LOCKFILE],
  'of legacy v0 that contains stasis.lock.json': [legacyBundle({ 'a.js': 'x\n', [LOCK]: '{"planted":true}\n' }), INVALID, FORBIDDEN_LOCKFILE],
  // A stat record carries no bytes, so `stasis validate` holds none to the repository; here src/a.js would run them.
  ...Object.fromEntries(['stat:file', 'stat:directory'].map((stat) => [`carrying content for a payload-free ${stat} record`, [
    appBundle({ 'src/a.js': "require('./evil.js')\n", 'src/evil.js': "console.log('evil')\n" }, { formats: { 'src/evil.js': stat } }),
    INVALID, new RegExp(`^bundle: 'src/evil\\.js' is a payload-free '${stat}' record, yet carries content$`),
  ]])),
  'without its formats and imports': [{ ...appBundle({ 'src/a.js': 'a\n' }), formats: undefined, imports: undefined }, INVALID],
  // An array or a string would read as files named by index.
  'of v1 files as an array': [appBundle(['x', 'y']), INVALID, /^bundle: module '\.' files must be an object/],
  'of v1 files as a string': [appBundle('xy'), INVALID, /^bundle: module '\.' files must be an object/],
  'of v1 dependency files as an array': [depsBundle({ 'node_modules/foo': pkg('foo', ['x']) }), INVALID, /^bundle: module 'node_modules\/foo' files must be an object/],
  'of v1 sources as an array': [{ ...appBundle({}), sources: [pkg('app', { 'a.js': '1' })] }, INVALID, /^bundle: sources must be an object/],
  'of v0 sources as a string': [legacyBundle('xy'), INVALID, /^bundle: sources must be an object/],
  'of v0 sources as an array': [legacyBundle(['x', 'y']), INVALID, /^bundle: sources must be an object/],
}

for (const [what, [json, message, cause]] of Object.entries(REFUSED)) {
  test(`extractCommand refuses a bundle ${what}, writing nothing`, withTmp((t, tmp) => {
    for (const lock of [undefined, 'none', 'add', 'replace', 'ignore']) {
      t.assert.throws(() => extractJson(tmp, json, lock), (error) => {
        t.assert.match(error.message, message, `--lock=${lock}`)
        if (cause) t.assert.match(error.cause.message, cause, `--lock=${lock}`)
        return true
      })
      t.assert.deepStrictEqual(readdirSync(tmp), ['app.code.br'], `--lock=${lock}`)
      t.assert.ok(!existsSync(OUTSIDE), `--lock=${lock}`)
    }
  }))
}

test('extractCommand refuses a legacy v0 bundle that contains stasis.lock.json over the one there', withTmp((t, tmp) => {
  writeTree(tmp, { [`out/${LOCK}`]: 'trusted\n' })
  t.assert.throws(() => extractJson(tmp, legacyBundle({ 'a.js': 'x\n', [LOCK]: '{"planted":true}\n' }), 'ignore'), (error) => FORBIDDEN_LOCKFILE.test(error.cause.message))
  t.assert.deepStrictEqual(readdirSync(join(tmp, 'out')), [LOCK])
  t.assert.equal(read(tmp, 'out', LOCK), 'trusted\n')
}))

// --- --lock ---

test('extract --lock defaults to none without a lockfile and to frozen over one, which it leaves as is', withTmp((t, tmp) => {
  const json = appBundle({ 'src/a.js': 'a\n', 'src/b.js': 'b\n' })
  const out = join(tmp, 'out')
  t.assert.equal(extractJson(tmp, json).lock, 'none')
  t.assert.equal(read(out, 'src/a.js'), 'a\n')
  t.assert.ok(!existsSync(join(out, LOCK)), 'none writes no lockfile')

  // Not as it is serialized, so a rewrite of the lockfile would show: frozen verifies it, never writes it.
  const compact = JSON.stringify(JSON.parse(derivedLockfile(json)))
  writeTree(out, { [LOCK]: compact })
  rmSync(join(out, 'src/b.js'))
  t.assert.equal(extractJson(tmp, json).lock, 'frozen')
  t.assert.equal(read(out, LOCK), compact)
  t.assert.equal(read(out, 'src/b.js'), 'b\n')
}))

// Over the lockfile that `locked` derives, an extract of `bundled` must be refused by `message`, writing nothing.
const refusesOver = (t, tmp, locked, bundled, lock, message) => {
  const out = join(tmp, 'out')
  rmSync(out, { recursive: true, force: true })
  writeTree(out, { [LOCK]: derivedLockfile(locked) })
  t.assert.throws(() => extractJson(tmp, bundled, lock), { message })
  t.assert.deepStrictEqual(readdirSync(out), [LOCK], message)
  t.assert.equal(read(out, LOCK), derivedLockfile(locked), message)
}

test('extract --lock=frozen refuses a bundle other than what the lockfile attests, in a file or any other field, before writing anything', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'a\n', 'src/b.js': 'b\n' }
  const app = appBundle(files)
  const executable = appBundle(files, { executable: ['src/b.js'] })
  for (const [locked, bundled, difference] of [
    // src/a.js passes, so the refusal of src/b.js shows the plan is checked whole before the first write.
    [app, appBundle({ ...files, 'src/b.js': 'tampered\n' }), '["sources"]["."]["files"]["src/b.js"] differs'],
    [app, appBundle({ ...files, 'src/evil.js': 'evil\n' }), '["sources"]["."]["files"]["src/evil.js"] is only in the bundle'],
    // Nor is part of what it attests it: one half of a split layout.
    [app, appBundle({ 'src/a.js': 'a\n' }), '["sources"]["."]["files"]["src/b.js"] is only in the lockfile'],
    // The same bytes, one other field alone differing.
    [app, executable, '["executable"] is only in the bundle'],
    [executable, app, '["executable"] is only in the lockfile'],
    [app, appBundle(files, { formats: { 'src/a.js': 'commonjs' } }), '["formats"]["src/a.js"] differs'],
    [app, appBundle(files, { entries: ['src/b.js'] }), '["entries"][0] differs'],
    [app, appBundle(files, { imports: { '*': { 'src/a.js': { './b.js': 'src/b.js' } } } }), '["imports"]["*"] is only in the bundle'],
    [app, appBundle(files, { version: '2.0.0' }), '["sources"]["."]["version"] differs'],
  ]) refusesOver(t, tmp, locked, bundled, undefined, `extract: --lock=frozen: the bundle does not match ${join(tmp, 'out', LOCK)}: ${difference}`)
}))

test("extract --lock=frozen takes a lockfile recording the build's repo, as github-bundle writes beside its bundle", withTmp((t, tmp) => {
  const repo = { github: 'owner/name', directory: '', commit: 'a'.repeat(40) }
  const json = { ...appBundle({ 'src/a.js': 'a\n' }), repo }
  const out = join(tmp, 'out')
  writeTree(out, { [LOCK]: { ...JSON.parse(derivedLockfile(json)), repo } })
  t.assert.deepStrictEqual({ ...readLockfile(join(out, LOCK)).repo }, repo)
  t.assert.equal(extractJson(tmp, json).lock, 'frozen')
  t.assert.equal(read(out, 'src/a.js'), 'a\n')
  // Nothing attested is waived beside it.
  rmSync(join(out, 'src'), { recursive: true })
  t.assert.throws(() => extractJson(tmp, { ...appBundle({ 'src/a.js': 'tampered\n' }), repo }), /: \["sources"\]\["\."\]\["files"\]\["src\/a\.js"\] differs$/u)
  t.assert.ok(!existsSync(join(out, 'src')))
}))

test('extract --lock=frozen needs a lockfile in the output dir', withTmp((t, tmp) => {
  t.assert.throws(() => extractJson(tmp, appBundle({ 'src/a.js': 'a\n' }), 'frozen'), /extract: --lock=frozen needs .*stasis\.lock\.json/)
  t.assert.ok(!existsSync(join(tmp, 'out')), 'nothing may be written for a refused bundle')
}))

test('extract --lock=frozen refuses a lockfile that does not parse, a dangling symlink included', withTmp((t, tmp) => {
  const json = appBundle({ 'src/a.js': 'a\n' })
  const out = join(tmp, 'out')
  writeTree(out, { [LOCK]: { not: 'a lockfile' } })
  t.assert.throws(() => extractJson(tmp, json), /extract: not a valid stasis lockfile: /)

  if (windows) return
  // Present, so the default is frozen: it must not be taken for an absent lockfile and written through.
  rmSync(join(out, LOCK))
  symlinkSync(join(tmp, 'elsewhere.json'), join(out, LOCK))
  t.assert.throws(() => extractJson(tmp, json), /extract: not a valid stasis lockfile: /)
  t.assert.ok(!existsSync(join(tmp, 'elsewhere.json')))
  t.assert.ok(!existsSync(join(out, 'src')))
}))

test('extract --lock=replace replaces the lockfile already in the output dir, which --lock=none refuses', withTmp((t, tmp) => {
  const old = appBundle({ 'src/a.js': 'old\n' })
  const json = appBundle({ 'src/a.js': 'new\n' })
  const out = join(tmp, 'out')
  refusesOver(t, tmp, old, json, 'none', `extract: unexpected ${join(out, LOCK)} with --lock=none`)
  t.assert.equal(extractJson(tmp, json, 'replace').lock, 'replace')
  t.assert.equal(read(out, 'src/a.js'), 'new\n')
  t.assert.equal(read(out, LOCK), derivedLockfile(json))
  // Without one there, it derives the lockfile as add does.
  rmSync(out, { recursive: true })
  t.assert.equal(extractJson(tmp, json, 'replace').files, 1)
  t.assert.equal(read(out, LOCK), derivedLockfile(json))
}))

test('extract --lock=add merges each bundle into one lockfile, as the halves of a split layout', withTmp((t, tmp) => {
  const formats = { 'src/msg.txt': 'resource' }
  const code = appBundle({ 'src/a.js': 'a\n' })
  const resources = appBundle({ 'src/msg.txt': 'hi\n' }, { formats, entries: [] })
  const whole = derivedLockfile(appBundle({ 'src/a.js': 'a\n', 'src/msg.txt': 'hi\n' }, { formats }))
  const out = join(tmp, 'out')
  for (const half of [code, resources]) t.assert.equal(extractJson(tmp, half, 'add').lock, 'add')
  t.assert.equal(read(out, LOCK), whole, 'as one bundle of both halves derives')
  t.assert.equal(read(out, 'src/msg.txt'), 'hi\n')

  const r = runCliSync(['extract', '--lock=add', '-o', out, writeAppBundle(tmp, code)])
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Extracted 1 file\(s\) \(1 already in place\) to .*, added to stasis\.lock\.json/)
  t.assert.equal(read(out, LOCK), whole, 'a bundle it already records changes nothing')
}))

test('extract --lock=add refuses to change anything the lockfile records, before writing anything', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'a\n', 'src/b.js': 'b\n' }
  const importing = (target) => ({ imports: { '*': { 'src/a.js': { './x.js': target } } } })
  const locked = appBundle(files, importing('src/b.js'))
  for (const [bundled, conflict] of [
    [appBundle({ 'src/a.js': 'tampered\n' }), "lockfile merge: content mismatch for 'src/a.js'"],
    [appBundle(files, { executable: ['src/b.js'] }), "lockfile merge: src/b.js's execute bit differs"],
    [appBundle({ 'src/a.js': 'a\n' }, { formats: { 'src/a.js': 'commonjs' } }), "lockfile merge: format conflict for 'src/a.js' ('module' vs 'commonjs')"],
    [appBundle(files, { version: '2.0.0' }), "lockfile merge: module '.' version mismatch ('1.0.0' vs '2.0.0')"],
    [appBundle(files, importing('src/a.js')), "lockfile merge: import './x.js' from 'src/a.js' resolves differently ('src/b.js' vs 'src/a.js')"],
  ]) refusesOver(t, tmp, locked, bundled, 'add', `extract: --lock=add: the bundle conflicts with ${join(tmp, 'out', LOCK)}: ${conflict}`)
}))

test('extract --lock=add upgrades a stat record to the content the bundle carries, of the same kind alone', withTmp((t, tmp) => {
  // A run's statSync records a path's kind with no content, and its lock=add upgrades that record once a run
  // reads the path (file-formats.md); content for a path the lockfile holds no hash for is new to it either way.
  const json = appBundle({ 'src/a.js': 'a\n', 'src/b.js': '' })
  const out = join(tmp, 'out')
  const recordStat = (stat) => {
    const locked = JSON.parse(derivedLockfile(appBundle({ 'src/a.js': 'a\n' })))
    locked.formats['src/b.js'] = stat
    writeTree(out, { [LOCK]: locked })
  }
  recordStat('stat:directory')
  t.assert.throws(() => extractJson(tmp, json, 'add'), /--lock=add: the bundle conflicts with .*: lockfile merge: format conflict for 'src\/b\.js' \('stat:directory' vs 'module'\)/)
  t.assert.ok(!existsSync(join(out, 'src')), 'nothing may be written for a refused bundle')
  recordStat('stat:file')
  extractJson(tmp, json, 'add')
  t.assert.equal(read(out, LOCK), derivedLockfile(json))
}))

test('extract --lock=ignore neither reads nor writes the lockfile', withTmp((t, tmp) => {
  const json = appBundle({ 'src/a.js': 'a\n' })
  const out = join(tmp, 'out')
  t.assert.equal(extractJson(tmp, json, 'ignore').lock, 'ignore')
  t.assert.equal(read(out, 'src/a.js'), 'a\n')
  t.assert.ok(!existsSync(join(out, LOCK)))

  // Not even parsed: a lockfile no other mode would take is left exactly as it is.
  rmSync(join(out, 'src'), { recursive: true })
  writeTree(out, { [LOCK]: 'not json\n' })
  extractJson(tmp, json, 'ignore')
  t.assert.equal(read(out, 'src/a.js'), 'a\n')
  t.assert.equal(read(out, LOCK), 'not json\n')
}))

test('extract refuses a legacy v0 bundle over a lockfile unless --lock=ignore, as it derives none', withTmp((t, tmp) => {
  const legacy = legacyBundle({ 'src/a.js': 'a\n' })
  const lockPath = join(tmp, 'out', LOCK)
  for (const [lock, message] of [
    [undefined, `extract: a legacy v0 bundle can not be checked against ${lockPath}`],
    ['add', `extract: a legacy v0 bundle can not be added to ${lockPath}`],
    ['replace', `extract: a legacy v0 bundle can not replace ${lockPath}`],
    ['none', `extract: unexpected ${lockPath} with --lock=none`],
  ]) refusesOver(t, tmp, appBundle({ 'src/a.js': 'a\n' }), legacy, lock, message)
  t.assert.equal(extractJson(tmp, legacy, 'ignore').files, 1)
}))

// --- what is already on disk ---

test('extract never overwrites a file with other bytes, in any lock mode, writing nothing', withTmp((t, tmp) => {
  const out = join(tmp, 'out')
  writeTree(out, { 'src/b.js': 'old\n' })
  const before = snapshot(out)
  for (const lock of [undefined, 'add', 'replace', 'ignore']) {
    t.assert.throws(() => extractJson(tmp, appBundle({ 'src/a.js': 'a\n', 'src/b.js': 'new\n' }), lock), /extract: src\/b\.js exists with other content/)
    t.assert.deepStrictEqual(snapshot(out), before, `--lock=${lock}`)
  }
}))

test('extract leaves a file already holding its bytes in place, a symlink to one included', withTmp((t, tmp) => {
  const out = join(tmp, 'out')
  writeTree(tmp, { 'out/src/a.js': 'a\n', 'b.js': 'b\n', 'out/src/b.js': windows ? undefined : { symlink: join(tmp, 'b.js') } })
  const past = new Date('2001-01-01T00:00:00Z')
  utimesSync(join(out, 'src/a.js'), past, past)
  const { files, inPlace } = extractJson(tmp, appBundle({ 'src/a.js': 'a\n', 'src/b.js': 'b\n', 'src/c.js': 'c\n' }))
  t.assert.deepStrictEqual({ files, inPlace }, { files: 3, inPlace: windows ? 1 : 2 })
  t.assert.equal(statSync(join(out, 'src/a.js')).mtime.getTime(), past.getTime(), 'not even touched')
  if (!windows) t.assert.ok(lstatSync(join(out, 'src/b.js')).isSymbolicLink())
  t.assert.equal(read(out, 'src/c.js'), 'c\n')
}))

// What is there, by its path from the test's directory, and the refusal of it.
const IN_THE_WAY = {
  'a directory at a file': [{ 'out/src/lib/b.js/index.js': '' }, /extract: src\/lib\/b\.js exists and is not a file/],
  'a file at a directory': [{ 'out/src/lib': 'x\n' }, /extract: src\/lib is in the way of src\/lib\/b\.js: not a directory/],
  'a file at the output dir': [{ out: 'x\n' }, /extract: output dir .* is not a directory/],
  ...(!windows && {
    'a dangling symlink at a file': [{ 'out/src/a.js': { symlink: '../../nowhere.js' } }, /extract: src\/a\.js is a dangling symlink/],
    'a dangling symlink at a directory': [{ 'out/src/lib': { symlink: '../../nowhere' } }, /extract: src\/lib is in the way of src\/lib\/b\.js: not a directory/],
  }),
}
for (const [what, [files, refusal]] of Object.entries(IN_THE_WAY)) {
  test(`extract refuses ${what}, writing nothing`, withTmp((t, tmp) => {
    writeTree(tmp, files)
    const bundleFile = writeAppBundle(tmp, appBundle({ 'src/a.js': 'a\n', 'src/lib/b.js': 'b\n' }))
    const before = snapshot(tmp)
    t.assert.throws(() => extractCommand({ bundleFile, output: join(tmp, 'out') }), refusal)
    t.assert.deepStrictEqual(snapshot(tmp), before, 'nor through a link')
  }))
}

// The bundle's own path, and other names of it, being where extract would write.
for (const [how, link] of [['its own path'], ['a hard link', linkSync], ...(windows ? [] : [['a symlink', symlinkSync]])]) {
  test(`extract never writes over the bundle it reads, at ${how}`, withTmp((t, tmp) => {
    const out = join(tmp, 'out')
    mkdirSync(join(out, 'src'), { recursive: true })
    for (const [target, lock] of [['src/a.js', 'ignore'], [LOCK, 'replace']]) {
      const bundleFile = link ? join(tmp, 'app.br') : join(out, target)
      writeBundleJson(bundleFile, appBundle({ 'src/a.js': 'a\n' }))
      if (link) link(bundleFile, join(out, target))
      const before = snapshot(tmp)
      t.assert.throws(() => extractCommand({ bundleFile, output: out, lock }), { message: `extract: ${target} is the bundle being extracted` })
      t.assert.deepStrictEqual(snapshot(tmp), before, 'nothing written')
      rmSync(join(out, target))
    }
  }))
}

// --- CLI ---

for (const [what, args, message] of [
  ['no bundle file', [], /Nothing to extract/],
  ['more than one bundle file', ['a.code.br', 'b.code.br'], /extract takes exactly one bundle file/],
]) {
  test(`CLI: extract with ${what} prints usage`, (t) => {
    const r = runCliSync(['extract', ...args])
    t.assert.equal(r.status, 1)
    t.assert.match(r.stderr, message)
  })
}

test('CLI: extract writes sources + lockfile into its -o or --output=, reports what it did, and refuses an unknown --lock', withTmp((t, tmp) => {
  const bundleFile = writeAppBundle(tmp, appBundle({ 'src/a.js': 'a\n', 'src/b.js': 'b\n' }))
  const out = join(tmp, 'out')
  const added = runCliSync(['extract', '--lock=add', '-o', out, bundleFile])
  t.assert.equal(added.status, 0, `stderr: ${added.stderr}`)
  t.assert.match(added.stderr, new RegExp(`\\[stasis\\] Extracted 2 file\\(s\\) and stasis\\.lock\\.json to ${RegExp.escape(out)}`, 'u'))
  t.assert.deepStrictEqual(Object.keys(snapshot(out)), ['src', 'src/a.js', 'src/b.js', LOCK])

  const frozen = runCliSync(['extract', '--lock=frozen', `--output=${out}`, bundleFile])
  t.assert.equal(frozen.status, 0, `stderr: ${frozen.stderr}`)
  t.assert.match(frozen.stderr, /\[stasis\] Extracted 2 file\(s\) \(2 already in place\) to .*, verified against stasis\.lock\.json/)

  const bad = runCliSync(['extract', '--lock=load', '-o', out, bundleFile])
  t.assert.equal(bad.status, 1)
  t.assert.match(bad.stderr, /Error: invalid --lock value/)
}))

test('CLI: extract of a legacy v0 bundle writes its sources, and warns that the lockfile was not written', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'x\n', 'node_modules/foo/index.js': 'y\n' }
  const out = join(tmp, 'out')
  const r = runCliSync(['extract', '--lock=add', '-o', out, writeAppBundle(tmp, legacyBundle(files))])
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Extracted 2 file\(s\) to /)
  t.assert.match(r.stderr, /legacy v0 bundle records no package name\/version; stasis\.lock\.json not written/)
  for (const [file, content] of Object.entries(files)) t.assert.equal(read(out, file), content)
  t.assert.ok(!existsSync(join(out, LOCK)))
}))

test('extractCommand extracts a legacy v0 bundle in the default lock mode, writing no lockfile', withTmp((t, tmp) => {
  const files = { 'src/a.js': 'x\n', 'node_modules/foo/index.js': 'y\n' }
  const out = join(tmp, 'out')
  t.assert.equal(extractCommand({ bundleFile: writeAppBundle(tmp, legacyBundle(files)), output: out }).files, 2)
  for (const [file, content] of Object.entries(files)) t.assert.equal(read(out, file), content)
  t.assert.ok(!existsSync(join(out, LOCK)))
}))
