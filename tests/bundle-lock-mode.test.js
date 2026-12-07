import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'

import { buildBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { withTmp } from './tmp.helper.js'
import { lockfile } from './vfs-bundle-github.helper.js'

// `stasis bundle` and the stasis.lock.json there: what it builds held to what the lockfile records,
// by the lock mode the project's runs take (EXODUS_STASIS_LOCK, or frozen where stasis.config.json
// pins it), else frozen where the lockfile is there (add under --add).

const OTHER = `sha512-${'B'.repeat(85)}A==`
const { EXODUS_STASIS_LOCK: _lock, EXODUS_STASIS_LOCK_FILE: _file, ...env } = process.env
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
const readBundle = (dir) => JSON.parse(brotliDecompressSync(readFileSync(join(dir, 'out.br'))).toString('utf8'))

// A project in `dir` of index.js alone.
function project(dir) {
  writeJson(join(dir, 'package.json'), { name: 'app', version: '1.0.0' })
  writeFileSync(join(dir, 'index.js'), 'module.exports = 1\n')
}
const build = (dir, { lock, ...options } = {}) => bundleCommand({ cwd: dir, entries: ['index.js'], output: 'out.br', env: lock === undefined ? env : { ...env, EXODUS_STASIS_LOCK: lock }, ...options })

test('stasis bundle in lock = add holds what it builds to the stasis.lock.json there, with --lockfile or not, and writes the one built, or with --add both merged', withTmp(async (t, dir) => {
  project(dir)
  const inAdd = (at, options) => build(at, { lock: 'add', ...options })
  await inAdd(dir, { lockfile: 'stasis.lock.json' })
  const lockPath = join(dir, 'stasis.lock.json')
  const written = readFileSync(lockPath, 'utf8')
  const lock = JSON.parse(written)
  lock.sources['.'].files['index.js'] = OTHER
  writeJson(lockPath, lock)
  const edited = readFileSync(lockPath, 'utf8')
  await t.assert.rejects(inAdd(dir), /^Error: stasis\.lock\.json: content mismatch for 'index\.js'$/u, 'without --lockfile: read all the same')
  await t.assert.rejects(inAdd(dir, { lockfile: 'stasis.lock.json' }), /content mismatch for 'index\.js'/u, 'with it: not overwritten')
  t.assert.equal(readFileSync(lockPath, 'utf8'), edited, 'left as it was')
  // Held to what it records, the lockfile written is the one built, which the bundle beside it pairs
  // with; with --add, both merged.
  writeFileSync(lockPath, written)
  writeFileSync(join(dir, 'more.js'), 'module.exports = 2\n')
  await inAdd(dir, { entries: ['more.js'], lockfile: 'stasis.lock.json' })
  t.assert.deepStrictEqual([readJson(lockPath).entries, readBundle(dir).entries], [['more.js'], ['more.js']])
  writeFileSync(lockPath, written)
  await inAdd(dir, { lockfile: 'stasis.lock.json' })
  await inAdd(dir, { entries: ['more.js'], lockfile: 'stasis.lock.json', add: true })
  const merged = readJson(lockPath)
  t.assert.deepStrictEqual([Object.keys(merged.sources['.'].files).toSorted(), merged.entries.toSorted(), readBundle(dir).entries.toSorted()], [['index.js', 'more.js'], ['index.js', 'more.js'], ['index.js', 'more.js']])
  // One changed since is refused, as for a run.
  writeFileSync(join(dir, 'more.js'), 'module.exports = 3\n')
  await t.assert.rejects(inAdd(dir, { entries: ['more.js'] }), /stasis\.lock\.json: content mismatch for 'more\.js'/u)
}))

test('stasis bundle with no lock mode given holds the build to a stasis.lock.json there, frozen, and leaves it as it is; --lockfile-only writes one where none is, stasis.lock.json by default', withTmp(async (t, dir) => {
  project(dir)
  const warn = t.mock.method(console, 'warn', () => {})
  const said = () => warn.mock.calls.slice(-1)[0].arguments[0]
  const lockPath = join(dir, 'stasis.lock.json')
  const only = (options) => build(dir, { lockfileOnly: true, output: undefined, ...options })
  await only()
  t.assert.equal(said(), '[stasis] Locked 1 files in 1 package from . to stasis.lock.json')
  t.assert.ok(!existsSync(join(dir, 'out.br')), 'no bundle written')
  const written = readFileSync(lockPath, 'utf8')
  await only()
  t.assert.equal(said(), '[stasis] Held 1 files in 1 package from . to stasis.lock.json')
  await build(dir)
  await build(dir, { lockfile: 'stasis.lock.json' })
  t.assert.equal(readFileSync(lockPath, 'utf8'), written, 'left as it is')
  // A file it records otherwise refused, with --lockfile-only too.
  writeFileSync(join(dir, 'index.js'), 'module.exports = 9\n')
  for (const options of [{}, { lockfileOnly: true, output: undefined }]) {
    await t.assert.rejects(build(dir, options), /^Error: stasis\.lock\.json: content mismatch for 'index\.js'$/u, JSON.stringify(options)) // eslint-disable-line no-await-in-loop -- one lockfile, read by each
  }
  t.assert.equal(readFileSync(lockPath, 'utf8'), written)
  writeFileSync(join(dir, 'index.js'), 'module.exports = 1\n')
  // A file it doesn't attest refused; in add, or under --add, held to what it records and written anew.
  writeFileSync(join(dir, 'more.js'), 'module.exports = 2\n')
  for (const options of [{}, { lockfile: 'stasis.lock.json' }, { lockfileOnly: true, output: undefined }]) {
    await t.assert.rejects(build(dir, { entries: ['index.js', 'more.js'], ...options }), /^Error: stasis\.lock\.json \(lock = frozen\) doesn't attest more\.js$/u, JSON.stringify(options)) // eslint-disable-line no-await-in-loop -- one lockfile, read by each
  }
  t.assert.equal(readFileSync(lockPath, 'utf8'), written)
  await build(dir, { entries: ['more.js'], lockfile: 'stasis.lock.json', add: true })
  t.assert.deepStrictEqual(Object.keys(readJson(lockPath).sources['.'].files).toSorted(), ['index.js', 'more.js'])
  await only({ entries: ['index.js', 'more.js'], lock: 'add' })
  // EXODUS_STASIS_LOCK_FILE's, as a run finds it; none in ignore or none.
  rmSync(lockPath)
  await bundleCommand({ cwd: dir, entries: ['index.js'], lockfileOnly: true, env: { ...env, EXODUS_STASIS_LOCK_FILE: join(dir, 'locks', 'app.lock.json') } })
  t.assert.ok(existsSync(join(dir, 'locks', 'app.lock.json')))
  t.assert.ok(!existsSync(lockPath))
  for (const lock of ['ignore', 'none']) await t.assert.rejects(only({ lock }), { message: `bundleCommand: --lockfile-only: lock = ${lock} writes no lockfile` }) // eslint-disable-line no-await-in-loop -- one project
}))

test('stasis bundle --lockfile and --lockfile-only lock a bundle of any language, held to it as a JS one is; without either, only a JS build is held to the stasis.lock.json there', withTmp(async (t, dir) => {
  const warn = t.mock.method(console, 'warn', () => {})
  // What each build says.
  let seen = 0
  const said = () => warn.mock.calls.slice(seen, (seen = warn.mock.callCount())).map((call) => call.arguments[0])
  writeFileSync(join(dir, 'A.sol'), 'pragma solidity ^0.8.0;\nimport "./B.sol";\ncontract A {}\n')
  writeFileSync(join(dir, 'B.sol'), 'pragma solidity ^0.8.0;\ncontract B {}\n')
  const sol = (options) => bundleCommand({ cwd: dir, entries: ['A.sol'], env, ...options })
  const lockPath = join(dir, 'stasis.lock.json')
  await sol({ lockfileOnly: true })
  t.assert.deepStrictEqual(said(), ['[stasis] Locked 2 files in 1 package from . to stasis.lock.json'])
  const written = readFileSync(lockPath, 'utf8')
  const lock = JSON.parse(written)
  t.assert.deepStrictEqual([lock.entries, Object.keys(lock.sources['.'].files), lock.formats], [['A.sol'], ['A.sol', 'B.sol'], { 'A.sol': 'solidity', 'B.sol': 'solidity' }])
  // Frozen, as it is there: held to it and left as it is, a file changed since refused.
  await sol({ output: 'out.br', lockfile: 'stasis.lock.json' })
  t.assert.deepStrictEqual(said(), ['[stasis] Held 2 files in 1 package from . to stasis.lock.json', '[stasis] Bundled 2 files in 1 package from . to out.br'])
  t.assert.equal(readFileSync(lockPath, 'utf8'), written)
  writeFileSync(join(dir, 'B.sol'), 'pragma solidity ^0.8.0;\ncontract B { uint x; }\n')
  await t.assert.rejects(sol({ lockfileOnly: true }), /^Error: stasis\.lock\.json: content mismatch for 'B\.sol'$/u)
  // Asked for neither, held to none: the stasis.lock.json a run reads is a JS build's.
  await sol({ output: 'out.br' })
  t.assert.deepStrictEqual(said(), ['[stasis] Bundled 2 files in 1 package from . to out.br'])
  t.assert.deepStrictEqual([...(await buildBundle({ cwd: dir, entries: ['A.sol'], env })).entries], ['A.sol'])
  // A Bash bundle's at --lockfile's path, beside the bundle.
  writeFileSync(join(dir, 'run.sh'), 'source ./lib.sh\n')
  writeFileSync(join(dir, 'lib.sh'), 'echo 1\n')
  await bundleCommand({ cwd: dir, entries: ['run.sh'], output: 'sh.br', lockfile: 'sh.lock.json', env })
  const sh = readJson(join(dir, 'sh.lock.json'))
  t.assert.deepStrictEqual([sh.entries, Object.keys(sh.sources['.'].files).toSorted()], [['run.sh'], ['lib.sh', 'run.sh']])
}))

test('stasis bundle in lock = ignore leaves stasis.lock.json alone, in replace rewrites it, in none refuses one: as a run takes them', withTmp(async (t, dir) => {
  project(dir)
  await build(dir, { lockfile: 'stasis.lock.json' })
  const lockPath = join(dir, 'stasis.lock.json')
  const lock = readJson(lockPath)
  const recorded = lock.sources['.'].files['index.js']
  lock.sources['.'].files['index.js'] = OTHER
  writeJson(lockPath, lock)
  const edited = readFileSync(lockPath, 'utf8')
  await build(dir, { lock: 'ignore' })
  t.assert.equal(readFileSync(lockPath, 'utf8'), edited)
  await t.assert.rejects(build(dir, { lockfile: 'stasis.lock.json', lock: 'ignore' }), /^Error: bundleCommand: --lockfile: lock = ignore writes no lockfile$/u)
  await t.assert.rejects(build(dir, { lock: 'replace' }), /^Error: bundleCommand: lock = replace rewrites stasis\.lock\.json: give --lockfile$/u)
  await build(dir, { lockfile: 'stasis.lock.json', lock: 'replace' })
  t.assert.equal(readJson(lockPath).sources['.'].files['index.js'], recorded)
  await t.assert.rejects(build(dir, { lock: 'none' }), /^Error: stasis\.lock\.json is there, which lock = none refuses$/u)
  rmSync(lockPath)
  await build(dir, { lock: 'none' })
  await t.assert.rejects(build(dir, { lockfile: 'stasis.lock.json', lock: 'none' }), /^Error: bundleCommand: --lockfile: lock = none writes no lockfile$/u)
}))

test('stasis bundle in lock = frozen holds everything it builds to stasis.lock.json, and leaves it as it is', withTmp(async (t, dir) => {
  project(dir)
  writeJson(join(dir, 'stasis.config.json'), { lock: 'frozen' })
  await t.assert.rejects(build(dir), /^Error: stasis\.lock\.json isn't there, and lock = frozen holds the build to it$/u)
  await t.assert.rejects(build(dir, { lock: 'add' }), /^Error: Flags\/env can not override stasis\.config\.json$/u, 'another mode the pin refuses, as a run is')
  rmSync(join(dir, 'stasis.config.json'))
  await build(dir, { lockfile: 'stasis.lock.json' })
  const frozen = (options) => build(dir, { lock: 'frozen', ...options })
  const lockPath = join(dir, 'stasis.lock.json')
  const before = readFileSync(lockPath, 'utf8')
  await frozen()
  await frozen({ lockfile: 'stasis.lock.json' })
  await frozen({ lockfile: 'stasis.lock.json', lockfileOnly: true, output: undefined })
  t.assert.equal(readFileSync(lockPath, 'utf8'), before, '--lockfile and --lockfile-only write nothing')
  writeFileSync(join(dir, 'more.js'), 'module.exports = 2\n')
  await t.assert.rejects(frozen({ entries: ['index.js', 'more.js'] }), /^Error: stasis\.lock\.json \(lock = frozen\) doesn't attest more\.js$/u)
  t.assert.equal(readFileSync(lockPath, 'utf8'), before, 'not written')
  // --add: what the bundle there carries too, a payload-free stat record (its format alone) among it.
  await build(dir, { entries: ['more.js'], lock: 'ignore' })
  await t.assert.rejects(frozen({ add: true }), /^Error: stasis\.lock\.json \(lock = frozen\) doesn't attest more\.js$/u)
  await build(dir, { lock: 'ignore' })
  const existing = readBundle(dir)
  existing.formats['probe.dat'] = 'stat:file'
  writeFileSync(join(dir, 'out.br'), brotliCompressSync(JSON.stringify(existing)))
  await t.assert.rejects(frozen({ add: true }), /^Error: stasis\.lock\.json \(lock = frozen\): bundle format for probe\.dat is not attested by the lockfile$/u)
}))

test('stasis bundle in lock = frozen attests as a frozen run does: entries in full scope alone, an import of any condition set agreeing', withTmp(async (t, dir) => {
  project(dir)
  writeFileSync(join(dir, 'index.js'), "require('dep')\n")
  mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true })
  writeJson(join(dir, 'node_modules', 'dep', 'package.json'), { name: 'dep', version: '1.0.0', main: 'index.js' })
  writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
  const lockPath = join(dir, 'stasis.lock.json')
  const frozen = (options) => build(dir, { lock: 'frozen', ...options })
  // node_modules scope, whose lockfile records no entries.
  await build(dir, { scope: 'node_modules', lockfile: 'stasis.lock.json' })
  await frozen({ scope: 'node_modules' })
  // A run's lockfile, of concrete condition sets: the build's '*' held to them where they agree.
  await build(dir, { lockfile: 'stasis.lock.json', lock: 'replace' })
  const lock = readJson(lockPath)
  const edges = lock.imports['*']
  lock.imports = { 'node, require': edges, 'import, node': edges }
  writeJson(lockPath, lock)
  await frozen()
  lock.imports = { 'node, require': edges, 'import, node': { 'index.js': { dep: 'node_modules/dep/other.js' } } }
  writeJson(lockPath, lock)
  await t.assert.rejects(frozen(), /^Error: stasis\.lock\.json \(lock = frozen\): bundle resolution 'dep' from index\.js \(\*\) is attested inconsistently across condition sets in the lockfile$/u)
}))

test('stasis bundle in lock = frozen builds every entry the lockfile attests, as the bundle loads beside it', withTmp(async (t, dir) => {
  project(dir)
  writeFileSync(join(dir, 'more.js'), 'module.exports = 2\n')
  await build(dir, { entries: ['index.js', 'more.js'], lockfile: 'stasis.lock.json' })
  await t.assert.rejects(build(dir, { lock: 'frozen' }), /^Error: stasis\.lock\.json \(lock = frozen\): bundle\/lockfile entries mismatch/u)
  await build(dir, { entries: ['index.js', 'more.js'], lock: 'frozen' })
}))

test('stasis bundle in lock = frozen loads the bundle beside the lockfile whatever bundleFile and brotli quality are configured, and buildBundle does too', withTmp(async (t, dir) => {
  project(dir)
  await build(dir, { lockfile: 'stasis.lock.json' })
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
  const lockPath = join(dir, 'stasis.lock.json')
  const lock = readJson(lockPath)
  delete lock.formats['index.js']
  writeJson(lockPath, lock)
  await t.assert.rejects(buildBundle({ cwd: dir, entries: ['index.js'], env }), /^Error: stasis\.lock\.json \(lock = frozen\): bundle format for index\.js is not attested by the lockfile$/u)
}))

test('stasis bundle in lock = frozen loads the bundle where the build is rooted, whatever a package above configures', withTmp(async (t, dir) => {
  mkdirSync(join(dir, '.git'))
  writeJson(join(dir, 'package.json'), { name: 'outer', version: '1.0.0' })
  const inner = join(dir, 'inner')
  mkdirSync(inner)
  project(inner)
  // Rooted there by its lockfile alone.
  writeFileSync(join(inner, 'stasis.config.json'), '{}\n')
  await build(inner, { lockfile: 'stasis.lock.json' })
  rmSync(join(inner, 'stasis.config.json'))
  writeJson(join(dir, 'stasis.config.json'), { scope: 'node_modules' })
  await build(inner, { lock: 'frozen' })
}))

test('stasis bundle --add --lockfile in lock = replace reads no lockfile there, and writes one of the bundle merged', withTmp(async (t, dir) => {
  project(dir)
  writeFileSync(join(dir, 'more.js'), 'module.exports = 2\n')
  await build(dir, { entries: ['more.js'], lockfile: 'stasis.lock.json' })
  const lockPath = join(dir, 'stasis.lock.json')
  writeFileSync(lockPath, 'not a lockfile\n')
  await build(dir, { add: true, lockfile: 'stasis.lock.json', lock: 'replace' })
  const written = readJson(lockPath)
  t.assert.deepStrictEqual([Object.keys(written.sources['.'].files).toSorted(), written.entries.toSorted()], [['index.js', 'more.js'], ['index.js', 'more.js']])
  rmSync(lockPath)
  await build(dir, { add: true, lockfile: 'stasis.lock.json', lock: 'replace' })
  t.assert.deepStrictEqual(readJson(lockPath).entries.toSorted(), ['index.js', 'more.js'])
}))

test('stasis bundle takes a relative EXODUS_STASIS_LOCK_FILE of the working directory, as a run does', withTmp(async (t, dir) => {
  project(dir)
  const sub = join(dir, 'sub')
  mkdirSync(sub)
  await build(dir, { lockfile: 'sub/custom.lock.json' })
  const at = process.cwd()
  process.chdir(sub)
  try {
    await bundleCommand({ cwd: dir, entries: ['index.js'], output: 'out.br', env: { ...env, EXODUS_STASIS_LOCK: 'frozen', EXODUS_STASIS_LOCK_FILE: 'custom.lock.json' } })
  } finally {
    process.chdir(at)
  }
}))

test('stasis bundle --deptree holds its build to the stasis.lock.json there', withTmp(async (t, dir) => {
  // A lockfile of no registry package: nothing is fetched.
  project(dir)
  writeFileSync(join(dir, 'pnpm-lock.yaml'), lockfile('.'))
  await build(dir, { deptree: true, lockfile: 'stasis.lock.json' })
  const lockPath = join(dir, 'stasis.lock.json')
  const lock = readJson(lockPath)
  lock.sources['.'].files['index.js'] = OTHER
  writeJson(lockPath, lock)
  await t.assert.rejects(build(dir, { deptree: true }), /content mismatch for 'index\.js'/u)
}))

test('stasis bundle --deptree --lockfile locks a Solidity build too, held to it as a JS one is, and to none without', withTmp(async (t, dir) => {
  // A soldeer.lock of no dependency: nothing is fetched.
  writeFileSync(join(dir, 'foundry.toml'), '[profile.default]\nlibs = ["dependencies"]\n\n[dependencies]\n')
  writeFileSync(join(dir, 'soldeer.lock'), 'dependencies = []\n')
  writeFileSync(join(dir, 'A.sol'), 'pragma solidity ^0.8.0;\ncontract A {}\n')
  t.mock.method(console, 'warn', () => {})
  const sol = (options) => bundleCommand({ cwd: dir, entries: ['A.sol'], deptree: true, output: 'out.br', env, ...options })
  await sol({ lockfile: 'sol.lock.json' })
  t.assert.deepStrictEqual(Object.keys(readJson(join(dir, 'sol.lock.json')).sources['.'].files), ['A.sol'])
  writeFileSync(join(dir, 'A.sol'), 'pragma solidity ^0.8.0;\ncontract A { uint x; }\n')
  await t.assert.rejects(sol({ lockfile: 'sol.lock.json' }), /^Error: sol\.lock\.json: content mismatch for 'A\.sol'$/u)
  // Not the stasis.lock.json a run reads, which is a JS build's.
  writeFileSync(join(dir, 'stasis.lock.json'), readFileSync(join(dir, 'sol.lock.json')))
  await sol()
}))
