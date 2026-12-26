import { test } from 'node:test'
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { fixturePath, readBundleJson, writeBundleJson, writeTree } from './files.helper.js'
import { runCoreCli } from './spawn.helper.js'
import { assertingRuns } from './stasis-run.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

// The zero-dependency `stasis-core` CLI has `run`, `add` (which packs the files listed, with no scanner or loader),
// `extract` and `prune`; resolving bundles, `audit` and --mock are the @exodus/stasis package's. These tests pin that
// surface: what a run does is the loader's, which cli.test.js covers.
const { succeeds, fails } = assertingRuns(runCoreCli)
const runFixture = fixturePath('cli-run')

for (const [args, status] of [[[], 1], [['--help'], 0], [['-h'], 0]]) {
  test(`${args[0] ?? 'no command'} prints usage covering run + add + extract + prune, and exits ${status}`, async (t) => {
    const r = await runCoreCli(args)
    t.assert.equal(r.status, status)
    t.assert.match(r.stderr, /Usage:/)
    t.assert.match(r.stderr, /stasis-core run/)
    t.assert.match(r.stderr, /stasis-core add/)
    t.assert.match(r.stderr, /stasis-core extract/)
    t.assert.match(r.stderr, /stasis-core prune/)
    t.assert.doesNotMatch(r.stderr, /stasis-core audit/)
  })
}

test('--version prints the package version', async (t) => {
  const r = await succeeds(t, undefined, '--version')
  t.assert.match(r.stdout, /^v\d+\.\d+\.\d+/u)
})

// Each prints the message and a hint, not the usage.
for (const [name, command, message] of [
  ['an unknown command', 'nope', "Error: unknown command 'nope'"],
  ['run with no path', 'run --lock=add', 'Nothing to run: no path to file given'],
  ['run with an invalid --lock value', 'run --lock=bogus a.js', 'Error: invalid --lock value'],
  ['extract with no bundle file', 'extract', 'Nothing to extract: no bundle file given'],
  ['extract with more than one bundle file', 'extract a.code.br b.code.br', 'Error: extract takes exactly one bundle file'],
  ['extract with an invalid --lock value', 'extract --lock=bogus a.code.br', 'Error: invalid --lock value'],
]) {
  test(`${name} is a usage error`, async (t) => {
    const r = await runCoreCli(command.split(' '))
    t.assert.equal(r.status, 1)
    t.assert.equal(r.stderr, `${message}\nRun 'stasis-core --help' for usage.\n`)
  })
}

test('run does not support --mock (tooling-only flag)', async (t) => {
  const r = await fails(t, undefined, 'run --lock=none --bundle=add --bundle-file=/tmp/x.br --mock a.js', /Unknown option '--mock'/)
  t.assert.doesNotMatch(r.stderr, /Running stasis with config/)
})

test('run executes an entry under a frozen lockfile via the core loader', async (t) => {
  const r = await succeeds(t, runFixture, 'run --lock=frozen src/entry.js')
  t.assert.equal(r.stdout, 'hello, world\n')
  t.assert.match(r.stderr, /\[stasis-core\] Running stasis with config:/)
})

test('run --lock=none --bundle=frozen verifies a built bundle via the core loader', withCopy(runFixture, async (t, tmp) => {
  rmSync(join(tmp, 'stasis.lock.json'))
  await succeeds(t, tmp, 'run --lock=none --bundle=add --bundle-file=snapshot.br src/entry.js')
  const r = await succeeds(t, tmp, 'run --lock=none --bundle=frozen --bundle-file=snapshot.br src/entry.js')
  t.assert.equal(r.stdout, 'hello, world\n')
  t.assert.match(r.stderr, /bundle: 'frozen'/)
}))

for (const [lock, load] of [['none', 'none'], ['ignore', 'none'], ['replace', 'frozen'], ['add', 'frozen']]) {
  test(`run --lock=${lock} --bundle=add keeps the files that the bundle records of another entry's run`, withCopy(runFixture, async (t, tmp) => {
    rmSync(join(tmp, 'stasis.lock.json'))
    writeTree(tmp, { 'src/other.js': "console.log('other')\n" })
    await succeeds(t, tmp, `run --lock=${lock} --bundle=add src/entry.js`)
    await succeeds(t, tmp, `run --lock=${lock} --bundle=add src/other.js`)
    const bundle = readBundleJson(join(tmp, 'stasis.code.br'))
    t.assert.deepStrictEqual(bundle.entries, ['src/entry.js', 'src/other.js'])
    t.assert.deepStrictEqual(Object.keys(bundle.sources['.'].files), ['src/entry.js', 'src/hello.js', 'src/other.js'])

    // The first entry still runs from the bundle alone, held to the lockfile where one was written.
    rmSync(join(tmp, 'src'), { recursive: true })
    const r = await succeeds(t, tmp, `run --lock=${load} --bundle=load src/entry.js`)
    t.assert.equal(r.stdout, 'hello, world\n')
  }))
}

test('run: a forked child is enforced from the bundle but does not write (via the core loader)', withCopy(fixturePath('cli-run-fork'), async (t, tmp) => {
  // It forks only with RUN_WORKER.
  await succeeds(t, tmp, 'run --lock=add --bundle=add --bundle-file=snapshot.br src/entry.js')
  const lockBaseline = readFileSync(join(tmp, 'stasis.lock.json'))
  rmSync(join(tmp, 'src'), { recursive: true })
  const r = await succeeds(t, tmp, 'run --lock=frozen --bundle=load --bundle-file=snapshot.br src/entry.js', { RUN_WORKER: '1' })
  t.assert.match(r.stdout, /^WORKER hello, child lock=frozen bundle=load$/m)
  t.assert.deepStrictEqual(readFileSync(join(tmp, 'stasis.lock.json')), lockBaseline, 'child must not rewrite the lockfile')
}))

test('run reports 128+signo when the child dies from a signal', withTmp(async (t, tmp) => {
  // Killed by a signal (a crash, the OOM killer), it closes with no exit code, which must not be taken for 0.
  writeTree(tmp, {
    'package.json': { name: 'sigkill-fixture', version: '0.0.0', private: true, type: 'module' },
    'entry.js': "process.kill(process.pid, 'SIGKILL')\n",
  })
  const r = await runCoreCli(['run', '--lock=ignore', 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 137, `stderr: ${r.stderr}`)
}))

test('prune validates and removes against the lockfile', withTmp(async (t, tmp) => {
  cpSync(fixturePath('prune'), join(tmp, 'project'), { recursive: true })
  const r = await succeeds(t, tmp, 'prune project')
  t.assert.match(r.stderr, /validated 3 file\(s\), removed 4 file\(s\)/)
}))

const writeEntryBundle = (dir, text) => writeBundleJson(join(dir, 'out.code.br'), {
  version: 1,
  config: { scope: 'full' },
  entries: ['src/entry.js'],
  sources: { '.': { name: 'app', version: '1.0.0', files: { 'src/entry.js': text } } },
  modules: {},
  formats: { 'src/entry.js': 'module' },
  imports: {},
})

test('extract unpacks a bundle to disk with a derived lockfile, labelled [stasis-core]', withTmp(async (t, tmp) => {
  writeEntryBundle(tmp, 'export const x = 1\n')
  const r = await succeeds(t, tmp, 'extract --lock=add --output=extracted out.code.br')
  t.assert.match(r.stderr, /\[stasis-core\] Extracted 1 file\(s\) and stasis\.lock\.json to /)
  t.assert.equal(readFileSync(join(tmp, 'extracted', 'src', 'entry.js'), 'utf8'), 'export const x = 1\n')
  t.assert.ok(existsSync(join(tmp, 'extracted', 'stasis.lock.json')))
}))

test('extract asserts the lockfile already in the output dir unless --lock=replace', withTmp(async (t, tmp) => {
  const extracted = () => readFileSync(join(tmp, 'extracted', 'src', 'entry.js'), 'utf8')
  const lockText = () => readFileSync(join(tmp, 'extracted', 'stasis.lock.json'), 'utf8')
  writeEntryBundle(tmp, 'export const x = 1\n')
  await succeeds(t, tmp, 'extract --lock=add -o extracted out.code.br')
  const verified = await succeeds(t, tmp, 'extract -o extracted out.code.br')
  t.assert.match(verified.stderr, /\[stasis-core\] Extracted 1 file\(s\) \(1 already in place\) to .*, verified against stasis\.lock\.json/)

  writeEntryBundle(tmp, 'export const x = 2\n')
  await fails(t, tmp, 'extract -o extracted out.code.br', /--lock=frozen: the bundle does not match .*stasis\.lock\.json: \["sources"\]\["\."\]\["files"\]\["src\/entry\.js"\] differs/)
  await fails(t, tmp, 'extract --lock=none -o extracted out.code.br', /unexpected .*stasis\.lock\.json with --lock=none/)
  t.assert.equal(extracted(), 'export const x = 1\n')

  // replace takes the lockfile, but no mode overwrites a file with other bytes: the old tree must go first.
  const lockBefore = lockText()
  await fails(t, tmp, 'extract --lock=replace -o extracted out.code.br', /extract: src\/entry\.js exists with other content/)
  t.assert.equal(lockText(), lockBefore)
  rmSync(join(tmp, 'extracted', 'src'), { recursive: true })
  await succeeds(t, tmp, 'extract --lock=replace -o extracted out.code.br')
  t.assert.equal(extracted(), 'export const x = 2\n')
  await succeeds(t, tmp, 'extract -o extracted out.code.br') // the replaced lockfile attests the new bundle
}))
