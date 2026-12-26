import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { readBundleJson, readJson, writeBundleJson, writeJson, writeTree } from './files.helper.js'
import { cleanEnv as env } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { lockfile } from './vfs.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// `stasis bundle` and the stasis.lock.json there: what it builds held to what the lockfile records,
// by the lock mode the project's runs take (EXODUS_STASIS_LOCK, or frozen where stasis.config.json
// pins it), else frozen where the lockfile is there (add under --add).

// A test of a project of index.js alone, and `files`: run with its directory and the path of its stasis.lock.json.
const withProject = (files, fn) => withTmp((t, dir) => {
  writeTree(dir, { 'package.json': { name: 'app', version: '1.0.0' }, 'index.js': 'module.exports = 1\n', ...files })
  return fn(t, dir, join(dir, 'stasis.lock.json'))
})
const MORE = { 'more.js': 'module.exports = 2\n' }

const build = (dir, { lock, ...options } = {}) => bundleCommand({ cwd: dir, entries: ['index.js'], output: 'out.br', env: lock === undefined ? env : { ...env, EXODUS_STASIS_LOCK: lock }, ...options })
const LOCKED = { lockfile: 'stasis.lock.json' }
const LOCKED_ONLY = { lockfileOnly: true, output: undefined }

const readText = (file) => readFileSync(file, 'utf8')
const entriesOf = (json) => json.entries.toSorted()
const filesOf = (json) => Object.keys(json.sources['.'].files).toSorted()
const edit = (file, change) => {
  const json = readJson(file)
  change(json)
  writeJson(file, json)
}
// The lockfile at `lockPath` with another hash for index.js than its own. -> its text
const misrecord = (lockPath) => {
  edit(lockPath, (lock) => { lock.sources['.'].files['index.js'] = `sha512-${'B'.repeat(85)}A==` })
  return readText(lockPath)
}
const MISMATCH = /^Error: stasis\.lock\.json: content mismatch for 'index\.js'$/u
const UNATTESTED = /^Error: stasis\.lock\.json \(lock = frozen\) doesn't attest more\.js$/u

test('stasis bundle in lock = add holds what it builds to the stasis.lock.json there, with --lockfile or not, and writes the one built, or with --add both merged', withProject(MORE, async (t, dir, lockPath) => {
  const inAdd = (options) => build(dir, { lock: 'add', ...options })
  await inAdd(LOCKED)
  const written = readText(lockPath)
  const edited = misrecord(lockPath)
  await t.assert.rejects(inAdd(), MISMATCH, 'without --lockfile: read all the same')
  await t.assert.rejects(inAdd(LOCKED), MISMATCH, 'with it: not overwritten')
  t.assert.equal(readText(lockPath), edited, 'left as it was')
  // Held to what it records, the lockfile written is the one built, which the bundle beside it pairs
  // with; with --add, both merged.
  writeFileSync(lockPath, written)
  await inAdd({ entries: ['more.js'], ...LOCKED })
  t.assert.deepStrictEqual([readJson(lockPath), readBundleJson(join(dir, 'out.br'))].map(entriesOf), [['more.js'], ['more.js']])
  writeFileSync(lockPath, written)
  await inAdd(LOCKED)
  await inAdd({ entries: ['more.js'], ...LOCKED, add: true })
  const both = ['index.js', 'more.js']
  t.assert.deepStrictEqual(filesOf(readJson(lockPath)), both)
  t.assert.deepStrictEqual([readJson(lockPath), readBundleJson(join(dir, 'out.br'))].map(entriesOf), [both, both])
  // One changed since is refused, as for a run.
  writeFileSync(join(dir, 'more.js'), 'module.exports = 3\n')
  await t.assert.rejects(inAdd({ entries: ['more.js'] }), /stasis\.lock\.json: content mismatch for 'more\.js'/u)
}))

test('stasis bundle with no lock mode given holds the build to a stasis.lock.json there, frozen, and leaves it as it is, but writes it anew in add or under --add', withProject(MORE, async (t, dir, lockPath) => {
  const both = ['index.js', 'more.js']
  await build(dir, LOCKED)
  const written = readText(lockPath)
  await build(dir)
  await build(dir, LOCKED)
  const { warnings } = await captureWarningsAsync(() => build(dir, LOCKED_ONLY))
  t.assert.equal(warnings.at(-1), '[stasis] Held 1 files in 1 package from . to stasis.lock.json')
  // A file it doesn't attest refused, and one it records otherwise.
  /* eslint-disable no-await-in-loop -- one lockfile, read by each */
  for (const options of [{}, LOCKED, LOCKED_ONLY]) await t.assert.rejects(build(dir, { entries: both, ...options }), UNATTESTED, JSON.stringify(options))
  writeFileSync(join(dir, 'index.js'), 'module.exports = 9\n')
  for (const options of [{}, LOCKED_ONLY]) await t.assert.rejects(build(dir, options), MISMATCH, JSON.stringify(options))
  /* eslint-enable no-await-in-loop */
  t.assert.equal(readText(lockPath), written, 'left as it is')
  writeFileSync(join(dir, 'index.js'), 'module.exports = 1\n')
  await build(dir, { entries: ['more.js'], ...LOCKED, add: true })
  t.assert.deepStrictEqual(filesOf(readJson(lockPath)), both)
  await build(dir, { entries: both, ...LOCKED_ONLY, lock: 'add' })
}))

test('stasis bundle --lockfile-only writes a lockfile where none is, EXODUS_STASIS_LOCK_FILE\'s or stasis.lock.json, and none in lock = ignore or none', withProject({ 'run.sh': 'echo 1\n' }, async (t, dir, lockPath) => {
  const { warnings } = await captureWarningsAsync(() => build(dir, LOCKED_ONLY))
  t.assert.equal(warnings.at(-1), '[stasis] Locked 1 files in 1 package from . to stasis.lock.json')
  t.assert.ok(!existsSync(join(dir, 'out.br')), 'no bundle written')
  rmSync(lockPath)
  // As a run finds it.
  const elsewhere = join(dir, 'locks', 'app.lock.json')
  await build(dir, { ...LOCKED_ONLY, env: { ...env, EXODUS_STASIS_LOCK_FILE: elsewhere } })
  t.assert.ok(existsSync(elsewhere))
  t.assert.ok(!existsSync(lockPath))
  // A non-JS build's: one there is refused, never read.
  await build(dir, { entries: ['run.sh'], ...LOCKED_ONLY })
  t.assert.deepStrictEqual(Object.keys(readJson(lockPath).formats), ['run.sh'])
  await t.assert.rejects(build(dir, { entries: ['run.sh'], ...LOCKED_ONLY }), { message: 'bundleCommand: stasis.lock.json is there, and no lockfile is read for a non-JS build: remove it to write it anew' })
  rmSync(lockPath)
  for (const lock of ['ignore', 'none']) await t.assert.rejects(build(dir, { lock, ...LOCKED_ONLY }), { message: `bundleCommand: --lockfile-only: lock = ${lock} writes no lockfile` }) // eslint-disable-line no-await-in-loop -- one project
}))

test('stasis bundle in lock = ignore leaves stasis.lock.json alone, in replace rewrites it, in none refuses one: as a run takes them', withProject({}, async (t, dir, lockPath) => {
  await build(dir, LOCKED)
  const recorded = readJson(lockPath).sources['.'].files['index.js']
  const edited = misrecord(lockPath)
  await build(dir, { lock: 'ignore' })
  t.assert.equal(readText(lockPath), edited)
  await t.assert.rejects(build(dir, { ...LOCKED, lock: 'ignore' }), /^Error: bundleCommand: --lockfile: lock = ignore writes no lockfile$/u)
  await t.assert.rejects(build(dir, { lock: 'replace' }), /^Error: bundleCommand: lock = replace rewrites stasis\.lock\.json: give --lockfile$/u)
  await build(dir, { ...LOCKED, lock: 'replace' })
  t.assert.equal(readJson(lockPath).sources['.'].files['index.js'], recorded)
  await t.assert.rejects(build(dir, { lock: 'none' }), /^Error: stasis\.lock\.json is there, which lock = none refuses$/u)
  rmSync(lockPath)
  await build(dir, { lock: 'none' })
  await t.assert.rejects(build(dir, { ...LOCKED, lock: 'none' }), /^Error: bundleCommand: --lockfile: lock = none writes no lockfile$/u)
}))

test('stasis bundle in lock = frozen holds everything it builds to stasis.lock.json, and leaves it as it is', withProject({ ...MORE, 'stasis.config.json': { lock: 'frozen' } }, async (t, dir, lockPath) => {
  await t.assert.rejects(build(dir), /^Error: stasis\.lock\.json isn't there, and lock = frozen holds the build to it$/u)
  await t.assert.rejects(build(dir, { lock: 'add' }), /^Error: Flags\/env can not override stasis\.config\.json$/u, 'another mode the pin refuses, as a run is')
  rmSync(join(dir, 'stasis.config.json'))
  await build(dir, LOCKED)
  const frozen = (options) => build(dir, { lock: 'frozen', ...options })
  const before = readText(lockPath)
  await frozen()
  await frozen(LOCKED)
  await frozen({ ...LOCKED, ...LOCKED_ONLY })
  await t.assert.rejects(frozen({ entries: ['index.js', 'more.js'] }), UNATTESTED)
  t.assert.equal(readText(lockPath), before, 'nothing writes it')
  // --add: what the bundle there carries too, a payload-free stat record (its format alone) among it.
  await build(dir, { entries: ['more.js'], lock: 'ignore' })
  await t.assert.rejects(frozen({ add: true }), UNATTESTED)
  await build(dir, { lock: 'ignore' })
  const existing = readBundleJson(join(dir, 'out.br'))
  existing.formats['probe.dat'] = 'stat:file'
  writeBundleJson(join(dir, 'out.br'), existing)
  await t.assert.rejects(frozen({ add: true }), /^Error: stasis\.lock\.json \(lock = frozen\): bundle format for probe\.dat is not attested by the lockfile$/u)
}))

test('stasis bundle in lock = frozen attests as a frozen run does: entries in full scope alone, an import of any condition set agreeing', withProject({
  'index.js': "require('dep')\n",
  'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', main: 'index.js' },
  'node_modules/dep/index.js': 'module.exports = 1\n',
}, async (t, dir, lockPath) => {
  const frozen = (options) => build(dir, { lock: 'frozen', ...options })
  // node_modules scope, whose lockfile records no entries.
  await build(dir, { scope: 'node_modules', ...LOCKED })
  await frozen({ scope: 'node_modules' })
  // A run's lockfile, of concrete condition sets: the build's '*' held to them where they agree.
  await build(dir, { ...LOCKED, lock: 'replace' })
  edit(lockPath, (lock) => { lock.imports = { 'node, require': lock.imports['*'], 'import, node': lock.imports['*'] } })
  await frozen()
  edit(lockPath, (lock) => { lock.imports['import, node'] = { 'index.js': { dep: 'node_modules/dep/other.js' } } })
  await t.assert.rejects(frozen(), /^Error: stasis\.lock\.json \(lock = frozen\): bundle resolution 'dep' from index\.js \(\*\) is attested inconsistently across condition sets in the lockfile$/u)
}))

test('stasis bundle in lock = frozen builds every entry the lockfile attests, as the bundle loads beside it', withProject(MORE, async (t, dir) => {
  const entries = ['index.js', 'more.js']
  await build(dir, { entries, ...LOCKED })
  await t.assert.rejects(build(dir, { lock: 'frozen' }), /^Error: stasis\.lock\.json \(lock = frozen\): bundle\/lockfile entries mismatch/u)
  await build(dir, { entries, lock: 'frozen' })
}))

test('stasis bundle in lock = frozen loads the bundle beside the lockfile whatever bundleFile and brotli quality are configured, and buildBundle does too', withProject({}, async (t, dir, lockPath) => {
  await build(dir, LOCKED)
  writeJson(join(dir, 'stasis.config.json'), { lock: 'frozen', bundleFile: 'stasis.code.br' })
  await build(dir)
  const quality = process.env.EXODUS_STASIS_BROTLI_QUALITY
  process.env.EXODUS_STASIS_BROTLI_QUALITY = '6'
  try {
    await build(dir)
  } finally {
    if (quality === undefined) delete process.env.EXODUS_STASIS_BROTLI_QUALITY
    else process.env.EXODUS_STASIS_BROTLI_QUALITY = quality
  }
  edit(lockPath, (lock) => { delete lock.formats['index.js'] })
  await t.assert.rejects(buildBundle({ cwd: dir, entries: ['index.js'], env }), /^Error: stasis\.lock\.json \(lock = frozen\): bundle format for index\.js is not attested by the lockfile$/u)
}))

test('stasis bundle in lock = frozen loads the bundle where the build is rooted, whatever a package above configures', withTmp(async (t, dir) => {
  const inner = join(dir, 'inner')
  mkdirSync(join(dir, '.git'))
  writeTree(dir, {
    'package.json': { name: 'outer', version: '1.0.0' },
    'inner/package.json': { name: 'app', version: '1.0.0' },
    'inner/index.js': 'module.exports = 1\n',
    'inner/stasis.config.json': {},
  })
  await build(inner, LOCKED)
  // Rooted there by its lockfile alone.
  rmSync(join(inner, 'stasis.config.json'))
  writeJson(join(dir, 'stasis.config.json'), { scope: 'node_modules' })
  await build(inner, { lock: 'frozen' })
}))

test('stasis bundle --add --lockfile in lock = replace reads no lockfile there, and writes one of the bundle merged', withProject(MORE, async (t, dir, lockPath) => {
  const both = ['index.js', 'more.js']
  await build(dir, { entries: ['more.js'], ...LOCKED })
  writeFileSync(lockPath, 'not a lockfile\n')
  await build(dir, { add: true, ...LOCKED, lock: 'replace' })
  t.assert.deepStrictEqual([filesOf(readJson(lockPath)), entriesOf(readJson(lockPath))], [both, both])
  rmSync(lockPath)
  await build(dir, { add: true, ...LOCKED, lock: 'replace' })
  t.assert.deepStrictEqual(entriesOf(readJson(lockPath)), both)
}))

test('stasis bundle takes a relative EXODUS_STASIS_LOCK_FILE of the working directory, as a run does', withProject({}, async (t, dir) => {
  const sub = join(dir, 'sub')
  mkdirSync(sub)
  await build(dir, { lockfile: 'sub/custom.lock.json' })
  const at = process.cwd()
  process.chdir(sub)
  try {
    await build(dir, { env: { ...env, EXODUS_STASIS_LOCK: 'frozen', EXODUS_STASIS_LOCK_FILE: 'custom.lock.json' } })
  } finally {
    process.chdir(at)
  }
}))

// A lockfile of no registry package: nothing is fetched.
test('stasis bundle --deptree holds its build to the stasis.lock.json there', withProject({ 'pnpm-lock.yaml': lockfile('.') }, async (t, dir, lockPath) => {
  await build(dir, { deptree: true, ...LOCKED })
  misrecord(lockPath)
  await t.assert.rejects(build(dir, { deptree: true }), /content mismatch for 'index\.js'/u)
}))
