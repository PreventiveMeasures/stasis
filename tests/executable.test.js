import { test } from 'node:test'
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { State } from '@exodus/stasis-core/state'
import { addCommand } from '@exodus/stasis-core/add'
import { extractCommand, lockfileFromBundle } from '@exodus/stasis-core/extract'
import { buildBashBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { bundleFromLockfile } from '../stasis/src/cmd/build.js'
import { diffArtifacts, formatDiffStat, hasDifferences } from '../stasis/src/diff.js'
import { readBundle, readJson, readLockfile, writeBundleJson, writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'

// The `executable` array records which of an artifact's files carried a POSIX execute bit when they
// were captured, so `stasis extract` can put the bit back. It sits at the top level of both the
// lockfile and the bundle, holds files only (never a `directory` capture), and is omitted when
// empty. These tests pin the on-disk shape, the capture paths that populate it, and the chmod.

// Everything that chmods or reads a mode is POSIX-only: Windows exposes no execute bits (see
// canObserveExecuteBits), so the seeding chmods are no-ops and the assertions become vacuous there.
const posixOnly = { skip: process.platform === 'win32' && 'POSIX execute bits' }

const isExec = (path) => (statSync(path).mode & 0o111) !== 0
const perms = (path) => statSync(path).mode & 0o777
// Of a file newly written.
const WRITTEN = 0o666 & ~process.umask()

const SCRIPT = '#!/bin/sh\n'
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00])

// ── the two artifacts ────────────────────────────────────────────────────────

const digests = (files) => Object.fromEntries(Object.keys(files).map((file) => [file, 'sha512-a']))
const recorded = (Artifact, files) => ({ name: 'app', version: '1.0.0', files: Artifact === Lockfile ? digests(files) : files })

// An artifact of one workspace package holding `files`, in memory, and the JSON of one, whatever it lists.
const artifactOf = (Artifact, { files = { 'run.sh': SCRIPT }, formats = { 'run.sh': 'shell' }, executable } = {}) => new Artifact({
  config: { scope: 'full' },
  entries: new Set(),
  modules: new Map([['.', recorded(Artifact, files)]]),
  formats: new Map(Object.entries(formats)),
  imports: new Map(),
  executable: executable && new Set(executable),
})
const jsonOf = (Artifact, { files = { 'run.sh': SCRIPT }, formats = { 'run.sh': 'shell' }, executable } = {}) => ({
  version: Artifact === Lockfile ? 0 : 1,
  config: { scope: 'full' },
  entries: [],
  sources: { '.': recorded(Artifact, files) },
  modules: {},
  formats,
  imports: {},
  executable,
})
const legacyJson = (executable) => ({ version: 0, config: { scope: 'full' }, sources: { 'run.sh': SCRIPT }, formats: {}, imports: {}, executable })

for (const Artifact of [Bundle, Lockfile]) {
  const what = Artifact.name.toLowerCase()
  const make = (fields) => artifactOf(Artifact, fields)
  const parse = (fields) => Artifact.parse(JSON.stringify(jsonOf(Artifact, fields)))

  test(`${Artifact.name} omits \`executable\` when nothing is executable and emits a sorted array when something is`, (t) => {
    const files = { 'src/index.js': 'export const x = 1\n', 'run.sh': SCRIPT }
    const plain = make({ files, formats: {} })
    t.assert.deepStrictEqual([...plain.executable], [])
    t.assert.ok(!Object.hasOwn(JSON.parse(plain.serialize()), 'executable'))

    const marked = make({ files, formats: {}, executable: ['src/index.js', 'run.sh'] }).serialize()
    const json = JSON.parse(marked)
    t.assert.deepStrictEqual(json.executable, ['run.sh', 'src/index.js'])
    // Last key, after the attestation maps. In a bundle the files' contents follow.
    if (Artifact === Lockfile) t.assert.equal(Object.keys(json).at(-1), 'executable')
    t.assert.deepStrictEqual([...Artifact.parse(marked).executable], ['run.sh', 'src/index.js'])
  })

  test(`${Artifact.name}.parse refuses an \`executable\` that is no list of paths, each named once`, (t) => {
    t.assert.deepStrictEqual([...parse({ executable: ['run.sh'] }).executable], ['run.sh'])
    for (const [executable, problem] of [
      ['run.sh', 'must be an array of file paths'],
      [[42], 'entry must be a non-empty string'],
      [[''], 'entry must be a non-empty string'],
      // Rather than silently collapsing, and round-tripping to different bytes than the input.
      [['run.sh', 'run.sh'], "entry 'run.sh' is listed twice"],
    ]) t.assert.throws(() => parse({ executable }), { message: `${what}: executable ${problem}` })
  })

  // Serializing is the one choke point every producer goes through: a write site that forgets to narrow its list fails
  // there, instead of emitting an artifact that its own parser refuses on the next read.
  test(`${Artifact.name} refuses an \`executable\` entry that names no file it records, parsed or serialized`, (t) => {
    const formats = { 'run.sh': 'shell', 'probed.sh': 'stat:file' } // a payload-free stat record is of no file
    for (const [file, problem] of [
      ['ghost.sh', `names no file the ${what} records`],
      ['probed.sh', `names no file the ${what} records`],
      ['../outside.sh', 'escapes the root'],
      ['src/../../outside.sh', 'escapes the root'],
      ['/etc/passwd', 'escapes the root'],
    ]) {
      const message = `${what}: executable entry '${file}' ${problem}`
      t.assert.throws(() => parse({ formats, executable: [file] }), { message })
      t.assert.throws(() => make({ formats, executable: [file] }).serialize(), { message })
    }
  })

  test(`${Artifact.name} refuses an \`executable\` entry naming a directory capture or a stat record, parsed or serialized`, (t) => {
    for (const [format, content, message] of [
      ['directory', '["a.js"]', `${what}: executable entry 'x' is a directory capture, not a file`],
      // A bundle carrying content for the record is refused for that before its executable list is read.
      ['stat:file', SCRIPT, Artifact === Bundle ? "bundle: 'x' is a payload-free 'stat:file' record, yet carries content" : "lockfile: executable entry 'x' is a payload-free 'stat:file' record, not a file"],
    ]) {
      const fields = { files: { x: content }, formats: { x: format }, executable: ['x'] }
      t.assert.throws(() => parse(fields), { message })
      t.assert.throws(() => make(fields).serialize(), { message })
    }
  })

  // `stasis add` / `stasis bundle --add` re-read the file and put the fresh build on the RIGHT. A plain union would
  // resurrect the stale bit and `extract` would keep granting +x forever.
  test(`${Artifact.name}.merge lets the incoming artifact clear a bit for a file it records`, (t) => {
    const merged = (left, right) => [...make({ executable: left }).merge(make({ executable: right })).executable]
    t.assert.deepStrictEqual(merged(['run.sh'], []), [])
    t.assert.deepStrictEqual(merged([], ['run.sh']), ['run.sh'])
  })

  test(`${Artifact.name}.merge unions the executable lists of both artifacts`, (t) => {
    const script = (file, executable) => make({ files: { [file]: SCRIPT }, formats: { [file]: 'shell' }, executable })
    const merged = script('a.sh', ['a.sh']).merge(script('b.sh', []))
    t.assert.deepStrictEqual([...merged.executable], ['a.sh'])
    t.assert.deepStrictEqual([...Artifact.parse(merged.serialize()).executable], ['a.sh'])
    t.assert.deepStrictEqual([...script('a.sh', ['a.sh']).merge(script('b.sh', ['b.sh'])).executable].toSorted(), ['a.sh', 'b.sh'])
  })
}

test('Bundle.parse ignores an `executable` list on a legacy v0 bundle', (t) => {
  // v0 carries no per-file `formats`, so the directory/stat guards can't run; honoring the list
  // would let a legacy-shaped untrusted bundle pick a path for `extract` to chmod +x.
  t.assert.deepStrictEqual([...Bundle.parse(JSON.stringify(legacyJson(['run.sh']))).executable], [])
})

test('a non-full-scope artifact may list only node_modules executables', (t) => {
  // Both buckets are held in memory, but serialize writes only the node_modules half -- so listing
  // the workspace script would emit a path the written artifact does not record.
  const config = { scope: 'node_modules' }
  const dep = { name: 'dep', version: '1.0.0', files: { 'cli.js': 'sha512-a' } }
  const lock = (executable) => new Lockfile({
    config,
    modules: new Map([
      ['node_modules/dep', dep],
      ['.', { name: 'app', version: '1.0.0', files: { 'run.sh': 'sha512-b' } }],
    ]),
    imports: new Map(),
    formats: new Map(),
    executable: new Set(executable),
  })
  const outside = { message: "lockfile: executable entry 'run.sh' is outside node_modules, which a 'node_modules'-scope lockfile does not record" }
  t.assert.throws(() => lock(['run.sh']).serialize(), outside)
  const ok = lock(['node_modules/dep/cli.js']).serialize()
  t.assert.deepStrictEqual(JSON.parse(ok).executable, ['node_modules/dep/cli.js'])
  t.assert.deepStrictEqual([...Lockfile.parse(ok).executable], ['node_modules/dep/cli.js'])

  // The read side says so too, rather than a bare "names no file" (which is also true, but says less).
  const edited = JSON.stringify({ version: 0, config, modules: { 'node_modules/dep': dep }, imports: {}, formats: {}, executable: ['run.sh'] })
  t.assert.throws(() => Lockfile.parse(edited), outside)
})

test('stasis diff reports an execute-bit change between otherwise identical artifacts', (t) => {
  const diff = (...lists) => diffArtifacts(...lists.map((executable) => ({ artifact: artifactOf(Lockfile, { executable }), kind: 'lockfile' })))
  // Every digest matches, so without the executable facet this reads as "no differences" -- yet the
  // two artifacts extract to trees that differ in whether run.sh is runnable.
  const added = diff([], ['run.sh'])
  t.assert.deepStrictEqual(added.files, { added: [], removed: [], differing: [] })
  t.assert.deepStrictEqual(added.executable, { added: ['run.sh'], removed: [] })
  t.assert.ok(hasDifferences(added))
  t.assert.match(formatDiffStat(added), /Executable: 1 added, 0 removed/u)

  const removed = diff(['run.sh'], [])
  t.assert.deepStrictEqual(removed.executable, { added: [], removed: ['run.sh'] })
  t.assert.ok(hasDifferences(removed))

  // Identical artifacts stay clean, and the section is omitted rather than printing a zero row.
  const same = diff(['run.sh'], ['run.sh'])
  t.assert.ok(!hasDifferences(same))
  t.assert.doesNotMatch(formatDiffStat(same), /Executable:/u)
})

// ── State capture ────────────────────────────────────────────────────────────

const FULL = { scope: 'full', bundle: 'add' }
const SHELL_ENTRY = { format: 'shell', isEntry: true }
const urlOf = (dir, rel) => pathToFileURL(join(dir, rel)).toString()

// A project of `files`, those of `executable` runnable: by default one such script and one plain source.
const seedProject = (dir, files = { 'plain.cjs': 'module.exports = 1\n', 'run.sh': SCRIPT }, executable = ['run.sh']) => {
  writeTree(dir, { 'package.json': { name: 'app', version: '1.0.0' }, ...files })
  for (const file of executable) chmodSync(join(dir, file), 0o755)
}
// What a State's lockfile and bundle, as it would write them, list.
const lockList = (state) => JSON.parse(state.lockData).executable
const bundleList = (state) => JSON.parse(state.sourceBundle.serialize()).executable

test('State records the execute bit of a captured file into both the bundle and the lockfile', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp)
  const state = new State(tmp, FULL)
  state.addFile(urlOf(tmp, 'plain.cjs'), { format: 'commonjs', isEntry: true })
  state.addFile(urlOf(tmp, 'run.sh'), { format: 'shell' })

  t.assert.deepStrictEqual([...state.executable], ['run.sh'])
  t.assert.deepStrictEqual([...state.sourceBundle.executable], ['run.sh'])
  t.assert.deepStrictEqual(lockList(state), ['run.sh'])
}))

test('State drops a stale execute bit once the file loses it on disk', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp)
  const first = new State(tmp, FULL)
  first.addFile(urlOf(tmp, 'run.sh'), SHELL_ENTRY)
  first.write()
  t.assert.deepStrictEqual(readJson(join(tmp, 'stasis.lock.json')).executable, ['run.sh'])
  t.assert.deepStrictEqual(readBundle(join(tmp, 'stasis.code.br')).executable, new Set(['run.sh']))

  // The bytes are unchanged, so a re-capture with lock=add is no conflict: disk wins.
  chmodSync(join(tmp, 'run.sh'), 0o644)
  const second = new State(tmp, FULL)
  t.assert.deepStrictEqual([...second.executable], ['run.sh'], 'seeded from the artifacts on disk')
  second.addFile(urlOf(tmp, 'run.sh'), SHELL_ENTRY)
  t.assert.deepStrictEqual([...second.executable], [])
  t.assert.strictEqual(lockList(second), undefined)
  t.assert.strictEqual(bundleList(second), undefined)
}))

test('a bundle=load State serves the executable list it absorbed', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp)
  const cap = new State(tmp, FULL)
  cap.addFile(urlOf(tmp, 'run.sh'), SHELL_ENTRY)
  cap.write()

  // A lockfile would seed `executable` by itself: with none read, the list can only be the bundle's.
  rmSync(join(tmp, 'stasis.lock.json'))
  const load = new State(tmp, { scope: 'full', bundle: 'load', lock: 'ignore' })
  t.assert.deepStrictEqual([...load.executable], ['run.sh'])
}))

test('a split bundle layout lists only its own executables in each half', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp, { 'plain.cjs': 'module.exports = 1\n', 'run.sh': SCRIPT, 'tool.bin': ELF }, ['run.sh', 'tool.bin'])
  const state = new State(tmp, { ...FULL, bundleFile: join(tmp, 'code.br'), resourcesBundleFile: join(tmp, 'res.br') })
  state.addFile(urlOf(tmp, 'plain.cjs'), { format: 'commonjs', isEntry: true })
  state.addFile(urlOf(tmp, 'run.sh'), { format: 'shell' })
  state.addFile(urlOf(tmp, 'tool.bin'), { resource: true })

  // Neither lists a file it doesn't carry (which Bundle.parse would refuse), and the one lockfile attests both.
  t.assert.deepStrictEqual([...state.codeBundle.executable], ['run.sh'])
  t.assert.deepStrictEqual([...state.resourcesBundle.executable], ['tool.bin'])
  t.assert.deepStrictEqual(lockList(state), ['run.sh', 'tool.bin'])

  state.write()
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'code.br')).executable], ['run.sh'])
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'res.br')).executable], ['tool.bin'])
}))

test('a `directory` capture drops an execute bit a prior content record left on that path', posixOnly, withTmp((t, tmp) => {
  // Directories carry the execute bit as "searchable" -- it must not leak into the list.
  seedProject(tmp, { 'src/a.js': 'export const a = 1\n' }, ['src'])

  const state = new State(tmp, FULL)
  // As a prior run's artifact would have it (when `src` was still a file), for addFsDir to have something to remove.
  state.executable.add('src')
  state.addFsDir(urlOf(tmp, 'src'), ['a.js'])
  t.assert.equal(state.formats.get('src'), 'directory')
  t.assert.deepStrictEqual([...state.executable], [])
  t.assert.deepStrictEqual([...state.sourceBundle.executable], [])

  // Even if a stale entry survived on the live set, the narrowing that feeds both artifacts drops it, so neither can
  // emit one its own parser would refuse.
  state.executable.add('src')
  t.assert.deepStrictEqual([...state.sourceBundle.executable], [])
  t.assert.strictEqual(lockList(state), undefined)
}))

// A non-full-scope artifact drops its workspace buckets at serialize time, so an executable
// workspace file must not survive into the emitted list: both parsers would refuse it on the next run.
test('scope=node_modules never emits an executable the serialized artifact drops', posixOnly, withTmp((t, tmp) => {
  const cli = 'node_modules/dep/cli.js'
  seedProject(tmp, { 'run.sh': SCRIPT, 'node_modules/dep/package.json': { name: 'dep', version: '2.0.0' }, [cli]: 'module.exports = 1\n' }, ['run.sh', cli])
  const config = { scope: 'node_modules', lock: 'add', bundle: 'add' }
  const state = new State(tmp, config)
  state.addFile(urlOf(tmp, 'run.sh'), { format: 'shell' })
  state.addFile(urlOf(tmp, cli), { format: 'commonjs' })

  t.assert.deepStrictEqual(lockList(state), [cli])
  t.assert.deepStrictEqual(bundleList(state), [cli])
  t.assert.doesNotThrow(() => Lockfile.parse(state.lockData))
  t.assert.doesNotThrow(() => Bundle.parse(state.sourceBundle.serialize()))

  state.write()
  t.assert.doesNotThrow(() => new State(tmp, config), 'a second run reads what the first wrote')
}))

// A write-mode sidecar (the bundler-plugin shape) is the State that re-reads the file, but the
// PARENT owns the lockfile and seeded the bit from it. Without the parent-side clear, the union in
// #mergedExecutable resurrects a bit the sidecar just refuted -- forever, on every run.
test('a sidecar re-read clears the execute bit the parent seeded from the lockfile', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp)
  // A distinct sidecar path per pass: the write-target claim registry is process-wide and the first
  // pass's States stay live for the whole test. The bit under test rides the parent's LOCKFILE seed,
  // not the sidecar bundle, so this doesn't weaken what's being exercised.
  const capture = (name) => {
    const parent = new State(tmp, { scope: 'full', lock: 'add', bundle: 'ignore' })
    const sidecar = new State(tmp, { parent, bundle: 'add', bundleFile: join(tmp, name) })
    sidecar.addFile(urlOf(tmp, 'run.sh'), SHELL_ENTRY)
    return { parent, sidecar }
  }

  const first = capture('side-1.br')
  t.assert.deepStrictEqual(lockList(first.parent), ['run.sh'])
  first.parent.write()
  first.sidecar.write()

  // The bytes are unchanged, so nothing else about the re-capture differs.
  chmodSync(join(tmp, 'run.sh'), 0o644)
  const second = capture('side-2.br')
  t.assert.deepStrictEqual([...second.sidecar.executable], [], 'the sidecar that re-read it drops the bit')
  t.assert.strictEqual(lockList(second.parent), undefined, 'and the lockfile the parent writes drops it too')
}))

// The parent's lockfile unions every sidecar's set, so a sibling's -- or the parent's own -- seeded entry
// would resurrect a bit this run just refuted.
test('a re-read clears the execute bit across the whole sidecar family', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp)
  const parent = new State(tmp, { scope: 'full', lock: 'add', bundle: 'ignore' })
  const a = new State(tmp, { parent, bundle: 'add', bundleFile: join(tmp, 'a.br') })
  const b = new State(tmp, { parent, bundle: 'add', bundleFile: join(tmp, 'b.br') })

  // Everyone holds the bit, as a seed from their own artifact on disk would leave them.
  for (const state of [parent, a, b]) state.executable.add('run.sh')

  // The PARENT is the one that re-reads it (a loader import, or an --fs read): the test above has the other direction.
  chmodSync(join(tmp, 'run.sh'), 0o644)
  parent.addFile(urlOf(tmp, 'run.sh'), SHELL_ENTRY)
  t.assert.deepStrictEqual([...parent.executable], [])
  t.assert.deepStrictEqual([...a.executable], [], 'sidecar A drops it too')
  t.assert.deepStrictEqual([...b.executable], [], 'and so does sibling B')
  t.assert.strictEqual(lockList(parent), undefined)
}))

// A forked child refutes a bit by OMISSION -- it records the file but leaves it off `executable`.
// The root's file replay fast-paths past anything it already attests, so without walking the shard's
// recorded files the root would never look, and a bit could be granted but never revoked.
test('mergeShard revokes a bit the child observed as gone, not just grants', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp)
  const config = { scope: 'full', lock: 'add', bundle: 'ignore', childProcess: true }

  // The next root starts from this lockfile.
  const first = new State(tmp, config)
  first.addFile(urlOf(tmp, 'run.sh'), SHELL_ENTRY)
  first.write()
  t.assert.deepStrictEqual(readJson(join(tmp, 'stasis.lock.json')).executable, ['run.sh'])

  chmodSync(join(tmp, 'run.sh'), 0o644)
  const child = new State(tmp, config)
  child.addFile(urlOf(tmp, 'run.sh'), SHELL_ENTRY)
  const shard = child.shardSnapshot()
  t.assert.ok(!Object.hasOwn(JSON.parse(shard), 'executable'), 'the shard refutes by omission')

  // The root never touches run.sh itself; only the merge can carry the refutation.
  const root = new State(tmp, config)
  t.assert.deepStrictEqual([...root.executable], ['run.sh'], 'seeded from the lockfile')
  root.mergeShard(shard)
  t.assert.deepStrictEqual([...root.executable], [])
  t.assert.strictEqual(lockList(root), undefined)
}))

// ── static builders ──────────────────────────────────────────────────────────

const SCRIPTS = { 'main.sh': '#!/bin/bash\nsource ./lib.sh\n', 'lib.sh': '#!/bin/bash\necho lib\n' }

test('the bash bundler records the execute bit of every script it walks', posixOnly, withTmp(async (t, tmp) => {
  seedProject(tmp, SCRIPTS, ['main.sh']) // the entry is runnable, the sourced library is not
  const bundle = await buildBashBundle({ cwd: tmp, entries: ['main.sh'] })
  t.assert.deepStrictEqual([...bundle.executable], ['main.sh'])
  t.assert.deepStrictEqual([...Bundle.parse(bundle.serialize()).executable], ['main.sh'])
}))

test('`stasis bundle --lockfile` writes the same executable list to both artifacts', posixOnly, withTmp(async (t, tmp) => {
  const cwd = join(tmp, 'src')
  seedProject(cwd, { 'cli.mjs': "#!/usr/bin/env node\nimport './lib.mjs'\n", 'lib.mjs': 'export const x = 1\n' }, ['cli.mjs'])
  await bundleCommand({ cwd, entries: ['cli.mjs'], output: join(tmp, 'out.br'), lockfile: join(tmp, 'out.lock.json') })
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'out.br')).executable], ['cli.mjs'])
  t.assert.deepStrictEqual([...readLockfile(join(tmp, 'out.lock.json')).executable], ['cli.mjs'])
}))

test('bundleFromLockfile carries the lockfile executable list into the rebuilt bundle', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp)
  const state = new State(tmp, FULL)
  state.addFile(urlOf(tmp, 'run.sh'), SHELL_ENTRY)
  state.write()
  t.assert.deepStrictEqual([...bundleFromLockfile(readLockfile(join(tmp, 'stasis.lock.json')), { root: tmp }).executable], ['run.sh'])
}))

// ── stasis add ───────────────────────────────────────────────────────────────

test('`stasis add` records the execute bit into the bundle and the companion lockfile, and a re-run clears one the file lost', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp, {
    'run.sh': SCRIPT,
    'lib.sh': SCRIPT,
    'stasis.config.json': { bundleFile: 'code.br' },
    // An existing lockfile is updated in place by `add`.
    'stasis.lock.json': new Lockfile({ imports: new Map(), formats: new Map() }).serialize(),
  })
  const added = () => {
    addCommand({ cwd: tmp, entries: ['run.sh', 'lib.sh'] })
    return [readBundle(join(tmp, 'code.br')), readLockfile(join(tmp, 'stasis.lock.json'))].map(({ executable }) => [...executable])
  }
  t.assert.deepStrictEqual(added(), [['run.sh'], ['run.sh']])

  // Bytes unchanged, so the merge into the on-disk artifact raises no conflict -- the stale bit has
  // to lose to the fresh observation, or `add` could only ever grant +x and never revoke it.
  chmodSync(join(tmp, 'run.sh'), 0o644)
  t.assert.deepStrictEqual(added(), [[], []])
}))

test('`stasis add` with split targets records each half’s own executables', posixOnly, withTmp((t, tmp) => {
  seedProject(tmp, {
    'run.sh': SCRIPT,
    'lib.sh': SCRIPT,
    'tool.bin': ELF,
    'stasis.config.json': { bundleFile: 'code.br', resourcesBundleFile: 'res.br', resources: ['bin'] },
  }, ['run.sh', 'tool.bin'])
  addCommand({ cwd: tmp, entries: ['run.sh', 'lib.sh', 'tool.bin'] })
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'code.br')).executable], ['run.sh'])
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'res.br')).executable], ['tool.bin'])
}))

// ── extract ──────────────────────────────────────────────────────────────────

test('extract chmods the files the bundle marks executable and leaves the rest alone', posixOnly, withTmp(async (t, tmp) => {
  const [src, bundleFile, out] = ['src', 'out.br', 'out'].map((name) => join(tmp, name))
  seedProject(src, SCRIPTS, ['main.sh'])
  await bundleCommand({ cwd: src, entries: ['main.sh'], output: bundleFile })
  t.assert.equal(extractCommand({ cwd: tmp, bundleFile, output: out, lock: 'add' }).executable, 1)

  t.assert.equal(readFileSync(join(out, 'main.sh'), 'utf8'), SCRIPTS['main.sh'])
  // Read/write bits come from the write (umask-derived for a fresh file); extract adds execute
  // wherever the file is readable. Asserted as concrete octals so a hard-coded 0o755 would fail
  // under a non-default umask -- `mode & 0o111 === (mode & 0o444) >> 2` would NOT catch that.
  t.assert.equal(perms(join(out, 'lib.sh')), WRITTEN)
  t.assert.equal(perms(join(out, 'main.sh')), WRITTEN | ((WRITTEN & 0o444) >> 2) | 0o100)

  // The derived lockfile beside the tree agrees with the bundle.
  t.assert.deepStrictEqual([...readLockfile(join(out, 'stasis.lock.json')).executable], ['main.sh'])
  t.assert.deepStrictEqual([...lockfileFromBundle(readBundle(bundleFile)).executable], ['main.sh'])
}))

test('extract of a bundle with nothing executable chmods nothing', posixOnly, withTmp(async (t, tmp) => {
  const [src, bundleFile, out] = ['src', 'out.br', 'out'].map((name) => join(tmp, name))
  seedProject(src, SCRIPTS, [])
  await bundleCommand({ cwd: src, entries: ['main.sh'], output: bundleFile })
  t.assert.deepStrictEqual([...readBundle(bundleFile).executable], [])
  t.assert.equal(extractCommand({ cwd: tmp, bundleFile, output: out }).executable, 0)
  t.assert.ok(!isExec(join(out, 'main.sh')))
}))

// `stasis extract` of a bundle of this JSON into out/ under `dir`.
const extractJson = (dir, json) => {
  writeBundleJson(join(dir, 'b.br'), json)
  return extractCommand({ cwd: dir, bundleFile: 'b.br', output: 'out' })
}
// The file `rel` under `dir`, already there with that content and mode.
const seedFile = (dir, rel, content, mode) => {
  writeTree(dir, { [rel]: content })
  chmodSync(join(dir, rel), mode)
  return join(dir, rel)
}

// Extract is authoritative over the execute bits of the files it extracts, so re-extracting over an earlier
// extraction of the same bytes brings it back in line with the artifact instead of leaving whatever was there.
test('extract into a non-empty directory clears a stale execute bit', posixOnly, withTmp((t, tmp) => {
  const lib = seedFile(tmp, 'out/lib.sh', SCRIPT, 0o755)
  extractJson(tmp, jsonOf(Bundle, { files: { 'lib.sh': SCRIPT }, formats: { 'lib.sh': 'shell' } }))
  t.assert.equal(perms(lib), WRITTEN)
}))

// Extract attests only executability, so it must not touch read/write bits: that would turn a deliberately restricted
// target into a world-readable one.
test('extract leaves the read/write bits of a restricted pre-existing file alone', posixOnly, withTmp((t, tmp) => {
  const content = '{"new":1}' // the bytes the bundle carries: extract never overwrites a file with other ones
  const secret = seedFile(tmp, 'out/secret.json', content, 0o600)
  extractJson(tmp, jsonOf(Bundle, { files: { 'secret.json': content }, formats: { 'secret.json': 'json' } }))
  t.assert.equal(readFileSync(secret, 'utf8'), content)
  t.assert.equal(perms(secret), 0o600, 'the mode is not widened')
}))

// A symlink inside outDir (a pnpm node_modules) to a file holding the bundle's bytes is left in place, but
// granting +x to a link's target would let an untrusted bundle make a file OUTSIDE the tree runnable.
test('extract never chmods through a symlink', posixOnly, withTmp((t, tmp) => {
  const victim = seedFile(tmp, 'elsewhere/cron.sh', SCRIPT, 0o644)
  mkdirSync(join(tmp, 'out'))
  symlinkSync(victim, join(tmp, 'out', 'hook.sh'))
  extractJson(tmp, jsonOf(Bundle, { files: { 'hook.sh': SCRIPT }, formats: { 'hook.sh': 'shell' }, executable: ['hook.sh'] }))
  t.assert.equal(perms(victim), 0o644, 'the link target is not made executable')
}))

test('extract never chmods a file in place through its other hard links, and refuses one left setuid before writing', posixOnly, withTmp((t, tmp) => {
  const json = jsonOf(Bundle, { files: { 'a.sh': 'a\n', 'tool.sh': SCRIPT }, formats: { 'a.sh': 'shell', 'tool.sh': 'shell' } })
  const shared = seedFile(tmp, 'store/tool.sh', SCRIPT, 0o755)
  mkdirSync(join(tmp, 'out'))
  linkSync(shared, join(tmp, 'out', 'tool.sh'))
  extractJson(tmp, json)
  t.assert.equal(perms(shared), 0o755, 'the other name keeps its execute bit')
  chmodSync(shared, 0o4755)
  rmSync(join(tmp, 'out', 'a.sh'))
  t.assert.throws(() => extractJson(tmp, json), /^Error: extract: tool\.sh is a hard link with the setuid, setgid or sticky bit set$/u)
  t.assert.ok(!existsSync(join(tmp, 'out', 'a.sh')), 'nothing is written')
}))

// A v0 bundle attests nothing about modes, so there is no list to honour and clearing execute bits
// off the tree would destroy information rather than restore it.
test('extract leaves modes untouched for a legacy v0 bundle', posixOnly, withTmp((t, tmp) => {
  const run = seedFile(tmp, 'out/run.sh', SCRIPT, 0o755)
  extractJson(tmp, legacyJson())
  t.assert.equal(perms(run), 0o755)
}))

for (const [name, executable] of [
  ['extract of a legacy v0 bundle (no executable list) still writes its sources', undefined],
  // Extract is the untrusted-input path, and such a list can't be trusted (see Bundle.parse's test above).
  ['extract ignores an `executable` list on a legacy v0 bundle', ['run.sh']],
]) {
  test(name, posixOnly, withTmp((t, tmp) => {
    const result = extractJson(tmp, legacyJson(executable))
    t.assert.equal(result.files, 1)
    t.assert.equal(result.executable, 0)
    t.assert.ok(!isExec(join(tmp, 'out', 'run.sh')))
  }))
}
