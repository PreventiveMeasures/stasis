import { test, describe } from 'node:test'
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateKeyPairSync, hash, sign } from 'node:crypto'

// shard.js is internal to stasis-core (no package export), like fs.js in metro-fs.test.js.
import { serializeShard } from '../stasis-core/src/shard.js'
import { fixturePath, readBundleJson, readJson, writeBundleJson, writeJson, writeTree } from './files.helper.js'
import { probeResolveFromBundle } from './resolve-from-bundle.helper.js'
import { CONCURRENCY, runCli, spawnNode } from './spawn.helper.js'
import { fails, succeeds } from './stasis-run.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

const loader = fileURLToPath(import.meta.resolve('@exodus/stasis-core/loader'))
const runFixture = fixturePath('cli-run')
const forkShardFixture = fixturePath('cli-run-fork-shard')
const forkResolveFixture = fixturePath('cli-run-fork-resolve')

// The conditions an import resolves under.
const CONDITIONS = 'node, import, module-sync, node-addons'

const BONJOUR = 'export const greet = (n) => `bonjour, ${n}`\n'
const PWNED = 'export const greet = (n) => `pwned, ${n}`\n'

const readMaybe = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)
const editJson = (file, edit) => {
  const json = readJson(file)
  edit(json)
  writeJson(file, json)
}
const editBundle = (file, edit) => {
  const json = readBundleJson(file)
  edit(json)
  writeBundleJson(file, json)
}

// The file `specifier` resolves to from `parent` in a lockfile, under whichever conditions: those of a require() vary
// across Node versions.
const edgeOf = (lock, parent, specifier) => Object.values(lock.imports).map((byParent) => byParent[parent]?.[specifier]).find((target) => target !== undefined)

// What cli-run's bundle and its lockfile hold, of the text of its files.
const helloFiles = Object.fromEntries(['src/entry.js', 'src/hello.js'].map((path) => [path, readFileSync(join(runFixture, path), 'utf8')]))
const recorded = (version, files) => ({
  version,
  config: { scope: 'full' },
  entries: ['src/entry.js'],
  sources: { '.': { name: 'stasis-cli-run', version: '0.0.0', files } },
  modules: {},
  imports: { [CONDITIONS]: { 'src/entry.js': { './hello.js': 'src/hello.js' } } },
  formats: { 'src/entry.js': 'module', 'src/hello.js': 'module' },
})
const bundleOf = (files) => recorded(1, files)
const lockOf = (files) => recorded(0, Object.fromEntries(Object.entries(files).map(([path, text]) => [path, `sha512-${hash('sha512', text, 'base64')}`])))

// The lockfile and bundle that a clean run of each of these fixtures writes, captured once for the tests that need them
// only to be there, to load or to tamper with.
const capture = (fixture, ...flags) => withCopy(fixturePath(fixture), async (_, dir) => {
  const r = await runCli(['run', '--lock=add', '--bundle=add', '--bundle-file=snapshot.br', ...flags, 'src/entry.js'], { cwd: dir })
  if (r.status !== 0) throw new Error(`failed to capture ${fixture}: ${r.stderr}`)
  return Object.fromEntries(['stasis.lock.json', 'snapshot.br'].map((name) => [name, readFileSync(join(dir, name))]))
})()
const [clean, cleanNm, cleanFork, resolvesFromBundle] = await Promise.all([
  capture('cli-run'),
  capture('cli-run-nm', '--dependencies'),
  capture('cli-run-fork'),
  probeResolveFromBundle(),
])
const captured = { 'cli-run': clean, 'cli-run-nm': cleanNm, 'cli-run-fork': cleanFork }
const withCaptured = (fixture, fn) => withCopy(fixturePath(fixture), (t, tmp) => {
  writeTree(tmp, captured[fixture])
  return fn(t, tmp)
})

// A test that `stasis <command>` is refused with `stderr`, before any code has run, in a copy of the fixture with its
// captured lockfile and bundle once `files` are written over it, `remove` taken from it, and its lockfile and bundle
// edited by `lock` and `bundle`. --bundle=load never finds the sources on disk, and --lock=none no lockfile, which it
// would refuse itself.
const refused = (name, command, stderr, { fixture = 'cli-run', files = {}, remove = [], lock, bundle } = {}) => test(name, withCaptured(fixture, async (t, tmp) => {
  writeTree(tmp, files)
  if (lock) editJson(join(tmp, 'stasis.lock.json'), lock)
  if (bundle) editBundle(join(tmp, 'snapshot.br'), bundle)
  if (command.includes('--bundle=load')) rmSync(join(tmp, 'src'), { recursive: true })
  if (command.includes('--lock=none')) rmSync(join(tmp, 'stasis.lock.json'))
  for (const path of remove) rmSync(join(tmp, path))
  const r = await fails(t, tmp, command, stderr)
  t.assert.equal(r.stdout, '', 'no code may run')
}))
const FROZEN_LOAD = 'run --lock=frozen --bundle=load --bundle-file=snapshot.br src/entry.js'
const BUNDLE_FROZEN = 'run --lock=none --bundle=frozen --bundle-file=snapshot.br src/entry.js'
const NM_FROZEN_LOAD = 'run --lock=frozen --dependencies --bundle=load --bundle-file=snapshot.br src/entry.js'
const NM_BUNDLE_FROZEN = 'run --lock=none --dependencies --bundle=frozen --bundle-file=snapshot.br src/entry.js'

describe('stasis run CLI (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  for (const [args, status] of [[[], 1], [['--help'], 0], [['-h'], 0]]) {
    test(`${args[0] ?? 'no command'} prints usage and exits ${status}`, async (t) => {
      const r = await runCli(args)
      t.assert.equal(r.status, status)
      t.assert.match(r.stderr, /Usage:/)
      t.assert.match(r.stderr, /stasis run/)
    })
  }

  // Each prints the message and a hint, not the usage.
  for (const [name, command, message] of [
    ['unknown command fails with a hint, not the usage', 'nope', "Error: unknown command 'nope'"],
    ['run with no path prints "Nothing to run"', 'run --lock=add', 'Nothing to run: no path to file given'],
    ['run with no flags defaults --lock=none and hits the bundle-required constraint', 'run a.js', 'Error: stasis needs a lockfile or a bundle: set --lock or --bundle'],
    ['run rejects --lock=none without a bundle', 'run --lock=none a.js', 'Error: stasis needs a lockfile or a bundle: set --lock or --bundle'],
    ['run rejects an invalid --lock value', 'run --lock=bogus a.js', 'Error: invalid --lock value'],
    ['run rejects an invalid --bundle value', 'run --lock=add --bundle=bogus a.js', 'Error: invalid --bundle value'],
    ['run rejects --bundle-file without a non-none --bundle', 'run --lock=add --bundle-file=/tmp/nope.br a.js', 'Error: --bundle-file requires --bundle=(add|replace|load|frozen|ignore)'],
    ['run rejects --resources-bundle-file without a non-none --bundle', 'run --lock=add --resources-bundle-file=/tmp/r.br a.js', 'Error: --resources-bundle-file requires --bundle=(add|replace|load|frozen)'],
    ['run rejects --resources-bundle-file with --bundle=ignore (it needs an active bundle)', 'run --lock=add --bundle=ignore --resources-bundle-file=/tmp/r.br a.js', 'Error: --resources-bundle-file requires --bundle=(add|replace|load|frozen)'],
    ['run rejects --bundle=load with --lock=add', 'run --lock=add --bundle=load --bundle-file=/tmp/x.br a.js', 'Error: --bundle=load is incompatible with --lock=(add|replace)'],
    ['run rejects --bundle=load with --lock=replace', 'run --lock=replace --bundle=load --bundle-file=/tmp/x.br a.js', 'Error: --bundle=load is incompatible with --lock=(add|replace)'],
    ['run --package-json without a write bundle mode is rejected', 'run --lock=add --package-json a.js', 'Error: --package-json requires --bundle=(add|replace)'],
  ]) {
    test(name, async (t) => {
      const r = await runCli(command.split(' '))
      t.assert.equal(r.status, 1)
      t.assert.equal(r.stderr, `${message}\nRun 'stasis --help' for usage.\n`)
    })
  }

  test('run --lock=add records what ran in the lockfile, and rewrites one that has it all idempotently', withCopy(runFixture, async (t, tmp) => {
    const lockPath = join(tmp, 'stasis.lock.json')
    const committed = readFileSync(lockPath, 'utf8')
    const writesCommitted = async (over) => {
      const r = await succeeds(t, tmp, 'run --lock=add src/entry.js')
      t.assert.equal(r.stdout, 'hello, world\n')
      t.assert.match(r.stderr, /\[stasis\] Running stasis with config:/)
      t.assert.equal(readFileSync(lockPath, 'utf8'), committed, `the lockfile written over ${over}`)
    }
    rmSync(lockPath)
    await writesCommitted('none')
    await writesCommitted('its own')
    t.assert.deepStrictEqual(JSON.parse(committed), lockOf(helloFiles))
  }))

  test('run --lock=frozen executes the entry using the committed lockfile', async (t) => {
    const r = await succeeds(t, runFixture, 'run --lock=frozen src/entry.js')
    t.assert.equal(r.stdout, 'hello, world\n')
    t.assert.match(r.stderr, /lock: 'frozen'/)
  })

  test('run --debug emits the debug warning on stderr', async (t) => {
    const r = await succeeds(t, runFixture, 'run --lock=frozen --debug src/entry.js')
    t.assert.match(r.stderr, /stasis debug mode active/)
  })

  test('run --lock=replace rewrites the lockfile from scratch: a changed source\'s hash, and no stale entry', withCopy(runFixture, async (t, tmp) => {
    const lockPath = join(tmp, 'stasis.lock.json')
    editJson(lockPath, (lock) => {
      lock.sources['.'].files['src/stale.js'] = 'sha512-deadbeef'
      lock.entries.push('src/stale.js')
    })
    writeTree(tmp, { 'src/hello.js': BONJOUR })

    const r = await succeeds(t, tmp, 'run --lock=replace src/entry.js')
    t.assert.equal(r.stdout, 'bonjour, world\n')
    t.assert.match(r.stderr, /lock: 'replace'/)
    t.assert.deepStrictEqual(readJson(lockPath), lockOf({ ...helloFiles, 'src/hello.js': BONJOUR }))
  }))

  test('run --bundle=replace rewrites the bundle from scratch: a changed source, and no stale one', withCaptured('cli-run', async (t, tmp) => {
    const bundlePath = join(tmp, 'snapshot.br')
    editBundle(bundlePath, (bundle) => {
      bundle.sources['.'].files['src/orphan.js'] = 'export const x = 0\n'
      bundle.formats['src/orphan.js'] = 'module'
    })
    writeTree(tmp, { 'src/hello.js': BONJOUR })

    const r = await succeeds(t, tmp, 'run --lock=replace --bundle=replace --bundle-file=snapshot.br src/entry.js')
    t.assert.equal(r.stdout, 'bonjour, world\n')
    t.assert.match(r.stderr, /bundle: 'replace'/)
    t.assert.deepStrictEqual(readBundleJson(bundlePath), bundleOf({ ...helloFiles, 'src/hello.js': BONJOUR }))
  }))

  for (const [lock, load] of [['add', 'frozen'], ['frozen', 'frozen'], ['none', 'none'], ['ignore', 'ignore']]) {
    test(`run --lock=${lock} --bundle=add writes only the --bundle-file, which --lock=${load} --bundle=load runs with no source on disk`, withCopy(runFixture, async (t, tmp) => {
      const lockPath = join(tmp, 'stasis.lock.json')
      if (lock === 'none') rmSync(lockPath)
      const before = readMaybe(lockPath)

      const save = await succeeds(t, tmp, `run --lock=${lock} --bundle=add --bundle-file=nested/deeper/out.br src/entry.js`)
      t.assert.equal(save.stdout, 'hello, world\n')
      t.assert.ok(save.stderr.includes(`lock: '${lock}'`), save.stderr)
      t.assert.match(save.stderr, /bundle: 'add'/)
      t.assert.match(save.stderr, /bundleFile:/)
      t.assert.deepStrictEqual(readBundleJson(join(tmp, 'nested', 'deeper', 'out.br')), bundleOf(helloFiles))
      t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')), 'nothing at the default path')
      t.assert.equal(readMaybe(lockPath), before, 'the lockfile, or its absence, is left as it was')

      rmSync(join(tmp, 'src'), { recursive: true })
      const r = await succeeds(t, tmp, `run --lock=${load} --bundle=load --bundle-file=nested/deeper/out.br src/entry.js`)
      t.assert.equal(r.stdout, 'hello, world\n')
      t.assert.ok(r.stderr.includes(`lock: '${load}'`), r.stderr)
      t.assert.match(r.stderr, /bundle: 'load'/)
    }))
  }

  test('run --bundle=load serves the entry from the bundle when only the entry is missing', withCaptured('cli-run', async (t, tmp) => {
    rmSync(join(tmp, 'src', 'entry.js'))
    const r = await succeeds(t, tmp, FROZEN_LOAD)
    t.assert.equal(r.stdout, 'hello, world\n')
  }))

  test('run --bundle=ignore tolerates an existing bundle file and does not touch it, which --bundle=none rejects', withCaptured('cli-run', async (t, tmp) => {
    const bundlePath = join(tmp, 'stasis.code.br')
    writeFileSync(bundlePath, clean['snapshot.br'])
    const r = await succeeds(t, tmp, 'run --lock=frozen --bundle=ignore src/entry.js')
    t.assert.equal(r.stdout, 'hello, world\n')
    t.assert.deepStrictEqual(readFileSync(bundlePath), clean['snapshot.br'], 'bundle=ignore must not touch the bundle')

    await fails(t, tmp, 'run --lock=frozen src/entry.js', /Unexpected .*stasis\.code\.br/)
  }))

  // lock=none is the default: an existing lockfile takes an explicit choice of what to do with it.
  for (const flags of ['--lock=none --bundle=add', '--bundle=add']) {
    test(`run ${flags} rejects an existing lockfile (footgun guard)`, async (t) => {
      await fails(t, runFixture, `run ${flags} --bundle-file=/tmp/nope.br src/entry.js`, /Unexpected .*stasis\.lock\.json/)
    })
  }

  test('run --lock=add flushes the capture exactly once, on `exit`', withCopy(runFixture, async (t, tmp) => {
    // Nothing else registers either listener this early, so the counts are stasis's. A beforeExit one beside `exit` would
    // double every process's backfill and serialization.
    rmSync(join(tmp, 'stasis.lock.json'))
    writeTree(tmp, { 'src/entry.js': `${helloFiles['src/entry.js']}console.log('listeners', process.listenerCount('beforeExit'), process.listenerCount('exit'))\n` })
    const r = await succeeds(t, tmp, 'run --lock=add src/entry.js')
    t.assert.match(r.stdout, /^listeners 0 1$/mu, 'stasis must hook `exit` alone, not beforeExit+exit')
    t.assert.ok(existsSync(join(tmp, 'stasis.lock.json')), 'the single exit flush still writes the lockfile')
  }))

  // --- captures of a program that fails: stasis's own verification gates the write, not how the program exits

  test('run --lock=add --bundle=add still writes the capture when the program exits non-zero', withCopy(runFixture, async (t, tmp) => {
    rmSync(join(tmp, 'stasis.lock.json'))
    writeTree(tmp, { 'src/entry.js': `${helloFiles['src/entry.js']}process.exit(3)\n` })
    const r = await runCli(['run', '--lock=add', '--bundle=add', '--bundle-file=snapshot.br', 'src/entry.js'], { cwd: tmp })
    t.assert.equal(r.status, 3, `stderr: ${r.stderr}`)
    t.assert.equal(r.stdout, 'hello, world\n')
    t.assert.ok(existsSync(join(tmp, 'snapshot.br')), 'a non-zero exit must not block the bundle write')
    t.assert.ok(existsSync(join(tmp, 'stasis.lock.json')), 'a non-zero exit must not block the lockfile write')
  }))

  test('run --lock=add persists the clean capture when the run aborts for a non-verification reason', withCopy(runFixture, async (t, tmp) => {
    // Node's resolver throws this before stasis checks anything. The partial lockfile is harmless: its hashes are
    // accurate, and a later lock=frozen run fails closed on what it lacks.
    rmSync(join(tmp, 'stasis.lock.json'))
    writeTree(tmp, { 'src/entry.js': `${helloFiles['src/entry.js']}await import('./does-not-exist.js')\n` })
    const r = await fails(t, tmp, 'run --lock=add src/entry.js', /ERR_MODULE_NOT_FOUND/)
    t.assert.equal(r.stdout, 'hello, world\n')
    t.assert.ok(readJson(join(tmp, 'stasis.lock.json')).sources['.'].files['src/hello.js'], 'cleanly-captured files are recorded')
  }))

  // Ctrl-C on a server, which exits from its own SIGINT handler. Under the loader itself, as `stasis run` spawns node, so
  // that the process signalled is the one that writes.
  for (const [exits, exitCode] of [['0', 0], ['non-zero', 130]]) {
    test(`run: a server SIGINT-ed to exit ${exits} still persists its captured bundle`, withCopy(runFixture, async (t, tmp) => {
      rmSync(join(tmp, 'stasis.lock.json'))
      writeTree(tmp, {
        'src/entry.js': [
          "import './hello.js'",
          `process.on('SIGINT', () => process.exit(${exitCode}))`,
          'setInterval(() => {}, 1e6)',
          "setTimeout(() => process.kill(process.pid, 'SIGINT'))",
          '',
        ].join('\n'),
      })
      const r = await spawnNode(['--import', loader, 'src/entry.js'], {
        cwd: tmp,
        env: { EXODUS_STASIS_LOCK: 'add', EXODUS_STASIS_BUNDLE: 'add', EXODUS_STASIS_BUNDLE_FILE: join(tmp, 'snapshot.br'), EXODUS_STASIS_SCOPE: 'full' },
        timeout: 20_000,
      })
      t.assert.equal(r.status, exitCode, `the server's own SIGINT handler controls the exit code: ${r.stderr}`)
      t.assert.ok(readBundleJson(join(tmp, 'snapshot.br')).sources['.'].files['src/hello.js'], 'the dep imported before shutdown is captured')
      t.assert.ok(existsSync(join(tmp, 'stasis.lock.json')), 'the lockfile is persisted too')
    }))
  }

  test('run --bundle=add records a resolution edge first observed during exit handlers', withTmp(async (t, tmp) => {
    // CLIs often log first in an exit-time summary, which is when a lazy require() of theirs (Babel's lazy interop)
    // resolves: toolpkg's of dep, here. The entry has loaded dep itself, so only the edge is new by then.
    writeTree(tmp, {
      'package.json': { name: 'app', version: '1.0.0', private: true },
      'entry.mjs': [
        "import { createRequire } from 'node:module'",
        'const require = createRequire(import.meta.url)',
        "require('dep')",
        "const tool = require('toolpkg')",
        "process.on('beforeExit', () => { console.log('late log:', tool.log()) })",
        '',
      ].join('\n'),
      'node_modules/toolpkg/package.json': { name: 'toolpkg', version: '1.0.0', main: 'index.js' },
      'node_modules/toolpkg/index.js': "exports.log = () => require('dep').tag\n",
      'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', main: 'index.js' },
      'node_modules/dep/index.js': "exports.tag = 'DEP-OK'\n",
    })

    const save = await succeeds(t, tmp, 'run --lock=add --bundle=add entry.mjs')
    t.assert.match(save.stdout, /late log: DEP-OK/)
    t.assert.equal(edgeOf(readJson(join(tmp, 'stasis.lock.json')), 'node_modules/toolpkg/index.js', 'dep'), 'node_modules/dep/index.js')

    rmSync(join(tmp, 'node_modules'), { recursive: true })
    const load = await succeeds(t, tmp, 'run --lock=frozen --bundle=load entry.mjs')
    t.assert.match(load.stdout, /late log: DEP-OK/, 'the exit-time edge must be served from the bundle')
  }))

  // --- --package-json

  test('run --package-json folds each bundled module package.json into the bundle and lockfile', withCopy(fixturePath('cli-run-nm'), async (t, tmp) => {
    // The fixture's stasis.config.json has scope=node_modules, which --dependencies matches.
    const r = await succeeds(t, tmp, 'run --lock=replace --dependencies --bundle=replace --package-json src/entry.js')
    t.assert.match(r.stderr, /packageJSON: true/)

    const bundle = readBundleJson(join(tmp, 'stasis.code.br'))
    t.assert.ok(Object.hasOwn(bundle.modules['node_modules/fake-esm-pkg'].files, 'package.json'), 'the dependency package.json is bundled even though the run never imported it')
    t.assert.equal(bundle.formats['node_modules/fake-esm-pkg/package.json'], 'json')
    t.assert.ok(readJson(join(tmp, 'stasis.lock.json')).modules['node_modules/fake-esm-pkg'].files['package.json']?.startsWith('sha512-'))

    await succeeds(t, tmp, 'run --lock=frozen --dependencies --bundle=frozen src/entry.js')
  }))

  const depManifest = (version) => ({ name: 'dep', version, type: 'module', main: 'main.js' })
  const depProject = {
    'package.json': { name: 'app', version: '0.0.0', type: 'module' },
    'pnpm-workspace.yaml': '',
    'index.js': "import { hi } from 'dep'\nconsole.log(hi)\n",
    'node_modules/dep/package.json': depManifest('1.0.0'),
    'node_modules/dep/main.js': "export const hi = 'hi'\n",
  }

  test('run --package-json keeps a lockfile-attested manifest when rebuilding with --bundle=replace', withTmp(async (t, tmp) => {
    writeTree(tmp, depProject)
    await succeeds(t, tmp, 'run --lock=add --bundle=add --package-json index.js')
    // The lockfile has the manifest's hash by now, and the new bundle not yet the manifest.
    await succeeds(t, tmp, 'run --lock=add --bundle=replace --package-json index.js')
    t.assert.ok(Object.hasOwn(readBundleJson(join(tmp, 'stasis.code.br')).modules['node_modules/dep'].files, 'package.json'))
  }))

  test('run --bundle=add --package-json skips (does not crash on) an absorbed dep whose on-disk version drifted', withTmp(async (t, tmp) => {
    writeTree(tmp, depProject)
    await succeeds(t, tmp, 'run --lock=ignore --bundle=add index.js')
    // The bundle has dep at 1.0.0, which this run does not import.
    writeTree(tmp, { 'node_modules/dep/package.json': depManifest('2.0.0'), 'entry2.js': "console.log('standalone')\n" })
    await succeeds(t, tmp, 'run --lock=ignore --bundle=add --package-json entry2.js')
  }))

  test('run --lock=frozen --bundle=add --package-json errors cleanly for a manifest the frozen lockfile never attested', withTmp(async (t, tmp) => {
    writeTree(tmp, depProject)
    await succeeds(t, tmp, 'run --lock=replace --bundle=replace index.js')
    await fails(t, tmp, 'run --lock=frozen --bundle=add --package-json index.js', /not attested by the frozen lockfile: node_modules\/dep\/package\.json/)
  }))

  // --- stasis.config.json, and the root it is found at

  test('run takes a stasis.config.json lock of frozen', withCopy(runFixture, async (t, tmp) => {
    writeTree(tmp, { 'stasis.config.json': { scope: 'full', lock: 'frozen' } })
    await succeeds(t, tmp, 'run --lock=frozen src/entry.js')
  }))
  for (const [name, flags, config, stderr] of [
    ['rejects a flag that overrides a stasis.config.json lock of frozen', '--lock=add', { scope: 'full', lock: 'frozen' }, /Flags\/env can not override stasis\.config\.json/],
    ['rejects a flag that overrides the stasis.config.json scope', '--lock=frozen --dependencies', { scope: 'full' }, /Flags\/env can not override stasis\.config\.json/],
    ['rejects any other lock mode in stasis.config.json', '--lock=add', { scope: 'full', lock: 'add' }, /stasis\.config\.json: lock can only be 'frozen' \(got "add"\)/],
    ['rejects a bundle mode in stasis.config.json', '--lock=add --bundle=add', { scope: 'full', bundle: 'add' }, /stasis\.config\.json: bundle can not be set here/],
  ]) {
    refused(`run ${name}`, `run ${flags} src/entry.js`, stderr, { files: { 'stasis.config.json': config } })
  }

  // The root is looked for no further up than a .git, which has a file in it as writeTree() makes no empty directory.
  const repoRoot = { '.git/HEAD': '', 'package.json': { name: 'root', version: '1.0.0', private: true } }
  const helloPackage = (config) => ({
    'package.json': { name: 'foo', version: '1.0.0', type: 'module' },
    'stasis.config.json': config,
    'src/entry.js': "import { hello } from './hello.js'\nconsole.log(hello)\n",
    'src/hello.js': "export const hello = 'HELLO'\n",
  })

  for (const [name, dir] of [
    ['run honors a bundleFile set only in stasis.config.json (capture + load round-trip)', '.'],
    ['run honors a config-only bundleFile in a nested-package (monorepo) layout', 'packages/foo'],
  ]) {
    test(name, withTmp(async (t, tmp) => {
      const root = join(tmp, dir)
      writeTree(tmp, repoRoot)
      writeTree(root, helloPackage({ scope: 'full', bundleFile: 'custom.code.br' }))
      await succeeds(t, root, 'run --lock=none --bundle=add src/entry.js')
      t.assert.ok(existsSync(join(root, 'custom.code.br')), 'bundle written to the config-specified path')
      t.assert.ok(!existsSync(join(root, 'stasis.code.br')), 'nothing written to the default path')

      rmSync(join(root, 'src'), { recursive: true })
      const r = await succeeds(t, root, 'run --lock=none --bundle=load src/entry.js')
      t.assert.equal(r.stdout, 'HELLO\n', 'code must have been served from the config-specified bundle')
    }))
  }

  test('run --bundle=load finds the root from the entry, as the capture does, whatever the cwd', withTmp(async (t, tmp) => {
    const [repo, elsewhere] = [join(tmp, 'repo'), join(tmp, 'elsewhere')]
    const foo = join(repo, 'packages', 'foo')
    writeTree(repo, repoRoot)
    writeTree(foo, helloPackage({ scope: 'full' }))
    mkdirSync(elsewhere)
    await succeeds(t, elsewhere, 'run --lock=add --bundle=add ../repo/packages/foo/src/entry.js')
    t.assert.ok(existsSync(join(foo, 'stasis.code.br')), 'bundle written under the leaf package')

    rmSync(join(foo, 'src'), { recursive: true })
    await Promise.all([[elsewhere, '../repo/packages/foo/src/entry.js'], [repo, 'packages/foo/src/entry.js']].map(async ([cwd, entry]) => {
      const r = await succeeds(t, cwd, `run --lock=frozen --bundle=load ${entry}`)
      t.assert.equal(r.stdout, 'HELLO\n')
    }))
  }))

  test('run --bundle=load with an explicit --bundle-file resolves the root consistently in a monorepo', withTmp(async (t, tmp) => {
    // The same file from every candidate root, --bundle-file must not count as a sign of one: a load would then take the
    // leaf package for the root, where the capture, with no bundle there yet, took the repo. dep, hoisted above the leaf,
    // would be out of the load's root, so read from disk or not found at all.
    const DEP = "module.exports = 'DEP-FROM-BUNDLE'\n"
    writeTree(tmp, {
      ...repoRoot,
      'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', main: 'index.js' },
      'node_modules/dep/index.js': DEP,
      'packages/app/package.json': { name: 'app', version: '1.0.0', private: true },
      'packages/app/index.mjs': "import dep from 'dep'\nconsole.log(dep)\n",
    })
    const app = join(tmp, 'packages', 'app')
    const save = await succeeds(t, app, 'run --lock=none --dependencies --bundle=add --bundle-file=../../snapshot.br index.mjs')
    t.assert.equal(save.stdout, 'DEP-FROM-BUNDLE\n')
    t.assert.equal(readBundleJson(join(tmp, 'snapshot.br')).modules['node_modules/dep']?.files['index.js'], DEP, 'hoisted dep captured under its monorepo-root-relative key')

    // node_modules scope resolves the specifier through the layout on disk, and takes the content from the bundle.
    writeTree(tmp, { 'node_modules/dep/index.js': "module.exports = 'DEP-FROM-DISK-TAMPERED'\n" })
    const load = await succeeds(t, app, 'run --lock=none --dependencies --bundle=load --bundle-file=../../snapshot.br index.mjs')
    t.assert.equal(load.stdout, 'DEP-FROM-BUNDLE\n', 'the hoisted dep must be served from the bundle, not the on-disk copy')
  }))

  // --- what a load serves of what the capture recorded

  // entry (ESM) -createRequire-> bridge-cjs -require(esm)-> esm-pkg -import-> cjs-dep: the graph of a config loader
  // (cosmiconfig) whose config pulls in ESM with CJS deps. Node links cjs-dep by its 'commonjs-sync' translator, which
  // calls Module._load() with the file's absolute path, no parent, and the registerHooks() hooks skipped, so that only
  // Module._resolveFilename() can serve it from the bundle. On 24.14-24.17 every such evaluation does; 24.18 forwards the
  // resolved context, which masks the common case.
  for (const [name, flags, absent] of [
    ['run --bundle=load serves a require(esm)-linked CJS dep with node_modules removed', '', ['node_modules']],
    // bridge-cjs stays: in this scope the workspace entry's specifier resolves through the layout on disk.
    ['run --dependencies --bundle=load serves a require(esm)-linked CJS dep absent from disk', ' --dependencies', ['node_modules/esm-pkg', 'node_modules/cjs-dep']],
  ]) {
    test(name, withTmp(async (t, tmp) => {
      writeTree(tmp, {
        'package.json': { name: 'app', version: '1.0.0', private: true },
        'entry.mjs': "import { createRequire } from 'node:module'\nconsole.log(createRequire(import.meta.url)('bridge-cjs').bridged)\n",
        'node_modules/bridge-cjs/package.json': { name: 'bridge-cjs', version: '1.0.0', main: 'index.js' },
        'node_modules/bridge-cjs/index.js': "module.exports = { bridged: require('esm-pkg').ok }\n",
        'node_modules/esm-pkg/package.json': { name: 'esm-pkg', version: '1.0.0', type: 'module', main: 'index.js' },
        'node_modules/esm-pkg/index.js': "import tag from 'cjs-dep'\nexport const ok = tag('LOADED')\n",
        'node_modules/cjs-dep/package.json': { name: 'cjs-dep', version: '1.0.0', main: 'index.js' },
        'node_modules/cjs-dep/index.js': 'module.exports = (v) => `CJS-DEP-${v}`\n',
      })
      const save = await succeeds(t, tmp, `run --lock=add${flags} --bundle=add entry.mjs`)
      t.assert.equal(save.stdout, 'CJS-DEP-LOADED\n')

      for (const path of absent) rmSync(join(tmp, path), { recursive: true })
      const load = await succeeds(t, tmp, `run --lock=frozen${flags} --bundle=load entry.mjs`)
      t.assert.equal(load.stdout, 'CJS-DEP-LOADED\n')
    }))
  }

  for (const [name, fixture, { flags = '', files = {}, absent = [], stdout }] of [
    // The workspace parent is resolved by Node, which gives the load hook a context.format of its own: for a CJS dep, the
    // one most at risk of being another than the one recorded.
    ['a CJS node_modules dep under node_modules scope', 'cli-run-nm-cjs', { flags: ' --dependencies', stdout: 'hello, world\n' }],
    ['a JSON import with type:json attribute', 'cli-run-json-attr', { absent: ['src/data.json'], stdout: 'world\n' }],
    ['a type:json import of a #imports alias of a JSON file', 'cli-run-json-attr', {
      files: {
        'package.json': { ...readJson(fixturePath('cli-run-json-attr', 'package.json')), imports: { '#data': './src/data.json' } },
        'src/entry.js': "import data from '#data' with { type: 'json' }\nconsole.log(data.who)\n",
      },
      absent: ['src/data.json'],
      stdout: 'world\n',
    }],
  ]) {
    test(`run --lock=frozen --bundle=load roundtrips ${name}`, withCopy(fixturePath(fixture), async (t, tmp) => {
      writeTree(tmp, files)
      const save = await succeeds(t, tmp, `run --lock=add${flags} --bundle=add --bundle-file=snapshot.br src/entry.js`)
      t.assert.equal(save.stdout, stdout)
      for (const path of absent) rmSync(join(tmp, path))
      const load = await succeeds(t, tmp, `run --lock=frozen${flags} --bundle=load --bundle-file=snapshot.br src/entry.js`)
      t.assert.equal(load.stdout, stdout)
    }))
  }

  test('run refuses a type:json import of a module', withCopy(fixturePath('cli-run-json-attr'), async (t, tmp) => {
    writeTree(tmp, { 'src/other.js': "import './entry.js' with { type: 'json' }\n" })
    await fails(t, tmp, 'run --lock=ignore src/other.js', /ERR_ASSERTION/u)
  }))

  test('run --lock=frozen --bundle=load accepts a static bundle (wildcard conditions) against a runtime lockfile', withCopy(runFixture, async (t, tmp) => {
    // `stasis bundle` keys edges under '*', where the lockfile has the runtime's conditions: it is the resolved file that
    // is attested, not the key.
    await succeeds(t, tmp, 'bundle --output=snapshot.br src/entry.js')
    rmSync(join(tmp, 'src'), { recursive: true })
    const load = await succeeds(t, tmp, FROZEN_LOAD)
    t.assert.equal(load.stdout, 'hello, world\n')
  }))

  test('run refuses a v0 legacy bundle, which --bundle=replace upgrades', withCaptured('cli-run', async (t, tmp) => {
    // Its per-file formats and import map are not required, so a run could check neither. Offline tools still parse it.
    const bundlePath = join(tmp, 'snapshot.br')
    const { config, formats, imports, sources } = readBundleJson(bundlePath)
    writeBundleJson(bundlePath, { version: 0, config, formats, imports, sources: sources['.'].files })
    await fails(t, tmp, FROZEN_LOAD, /stasis run requires a v1 bundle/)
    await succeeds(t, tmp, 'run --lock=replace --bundle=replace --bundle-file=snapshot.br src/entry.js')
    t.assert.equal(readBundleJson(bundlePath).version, 1)
  }))

  // --- disk that is not what the lockfile, or the bundle a capture adds to, attests

  const manifest = readJson(join(runFixture, 'package.json'))
  // package.json's type is not attested itself: only the format that the attested bytes load under gives it away.
  const FLIPPED = { 'package.json': { ...manifest, type: 'commonjs' } }

  refused('run --lock=add rejects a changed source file', 'run --lock=add src/entry.js', /ERR_ASSERTION|sha512-/, {
    files: { 'src/hello.js': BONJOUR },
  })
  refused('run --lock=frozen rejects a changed source file', 'run --lock=frozen src/entry.js', /ERR_ASSERTION|sha512-/, {
    files: { 'src/hello.js': BONJOUR },
  })
  refused('run --lock=frozen rejects a brand new entry not listed in the lockfile', 'run --lock=frozen src/fresh.js', /ERR_ASSERTION/, {
    files: { 'src/fresh.js': "console.log('fresh')\n" },
  })
  refused('run --lock=add rejects a changed package.json version', 'run --lock=add src/entry.js', /ERR_ASSERTION/, {
    files: { 'package.json': { ...manifest, version: '99.99.99' } },
  })
  refused('run --lock=frozen rejects an on-disk format flip (tampered package.json type)', 'run --lock=frozen src/entry.js', /observed format for .* mismatches the lockfile/, {
    files: FLIPPED,
  })
  // Fatal in full scope alone, where the attested set of files is closed.
  refused('run --lock=frozen (full scope) rejects an observed edge the lockfile does not attest', 'run --lock=frozen src/entry.js', /observed resolution .* is not attested by the lockfile/, {
    lock: (lock) => { lock.imports = {} },
  })
  refused('run --lock=replace --bundle=add rejects when disk disagrees with the pre-loaded bundle', 'run --lock=replace --bundle=add --bundle-file=snapshot.br src/entry.js', /ERR_ASSERTION/, {
    files: { 'src/hello.js': BONJOUR },
  })
  refused('run --lock=add --bundle=replace still enforces the lockfile when rebuilding the bundle', 'run --lock=add --bundle=replace --bundle-file=snapshot.br src/entry.js', /ERR_ASSERTION|sha512-/, {
    files: { 'src/hello.js': BONJOUR },
  })

  // --- a lockfile without its imports or formats, which no writer leaves: refused as it is parsed, before any bundle

  for (const [name, command, facets] of [
    ['run --lock=frozen refuses a lockfile stripped of formats', 'run --lock=frozen src/entry.js', ['formats']],
    ['run --lock=add refuses a lockfile stripped of formats', 'run --lock=add src/entry.js', ['formats']],
    ['run refuses a lockfile missing both imports and formats', 'run --lock=frozen src/entry.js', ['imports', 'formats']],
    ['run --lock=frozen --bundle=load refuses a facet-less lockfile (no --bundle=load bypass)', FROZEN_LOAD, ['imports', 'formats']],
  ]) {
    refused(name, command, /must attest imports and formats/, {
      lock: (lock) => { for (const facet of facets) delete lock[facet] },
    })
  }

  // --- a bundle that is not what the lockfile attests

  refused('run --lock=frozen --bundle=load detects a tampered source in the bundle', FROZEN_LOAD, /ERR_ASSERTION|sha512-/, {
    bundle: (bundle) => { bundle.sources['.'].files['src/hello.js'] = PWNED },
  })
  refused('run --lock=frozen --bundle=load rejects a bundle with mismatching scope', FROZEN_LOAD, /ERR_ASSERTION|at assert \(file:/, {
    bundle: (bundle) => { bundle.config.scope = 'node_modules' },
  })
  refused('run --lock=add --bundle=add rejects a bundle with mismatching scope (not only frozen)', 'run --lock=add --bundle=add --bundle-file=snapshot.br src/entry.js', /ERR_ASSERTION|at assert \(file:/, {
    bundle: (bundle) => { bundle.config.scope = 'node_modules' },
  })
  refused('run --bundle=load rejects a bundle whose entries disagree with the lockfile', FROZEN_LOAD, /ERR_ASSERTION|entries mismatch/, {
    bundle: (bundle) => { bundle.entries = ['src/hello.js'] },
  })
  refused('run --bundle=load rejects a bundle whose module name disagrees with the lockfile', FROZEN_LOAD, /ERR_ASSERTION/, {
    bundle: (bundle) => { bundle.sources['.'].name = 'someone-else' },
  })
  // From here on every byte matches its hash. Even to module-typescript the flip matters: `f<string>('x')` is a call
  // then, not two comparisons.
  for (const format of ['commonjs', 'module-typescript']) {
    refused(`run --lock=frozen --bundle=load rejects a bundle that flips a hash-valid .js file to ${format}`, FROZEN_LOAD, /bundle format for src\/hello\.js mismatches the lockfile/, {
      bundle: (bundle) => { bundle.formats['src/hello.js'] = format },
    })
  }
  // With no format for the file in the bundle, only a check from the lockfile's side can tell. Taken for code, the file
  // would be the text of its base64.
  refused('run --bundle=load refuses a bundle that drops a lockfile-attested resource tag (inverse cross-check)', FROZEN_LOAD, /bundle file src\/hello\.js must declare format='resource:base64'/, {
    lock: (lock) => { lock.formats['src/hello.js'] = 'resource:base64' },
    bundle: (bundle) => { delete bundle.formats['src/hello.js'] },
  })
  const REDIRECTED = { 'src/entry.js': { './hello.js': 'src/entry.js' } }
  refused('run --lock=frozen --bundle=load rejects a bundle resolution redirected to another attested file', FROZEN_LOAD, /mismatches the lockfile/, {
    bundle: (bundle) => { bundle.imports = { [CONDITIONS]: REDIRECTED } },
  })
  // Even one that the run never follows.
  refused('run --lock=frozen --bundle=load rejects a bundle resolution not attested by the lockfile', FROZEN_LOAD, /not attested by the lockfile/, {
    bundle: (bundle) => { bundle.imports['attacker-conditions'] = { 'src/entry.js': { './shadow.js': 'src/hello.js' } } },
  })
  refused('run --lock=frozen --bundle=load rejects a redirected resolution under a foreign conditions key', FROZEN_LOAD, /mismatches the lockfile/, {
    bundle: (bundle) => { bundle.imports['attacker-conditions'] = REDIRECTED },
  })
  // Whichever target '*' has, it would be served under conditions for which the lockfile attests the other.
  refused('run --lock=frozen --bundle=load rejects a wildcard resolution over a condition-divergent attestation', FROZEN_LOAD, /attested inconsistently/, {
    lock: (lock) => { lock.imports['other, conditions'] = REDIRECTED },
    bundle: (bundle) => { bundle.imports = { '*': { 'src/entry.js': { './hello.js': 'src/hello.js' } } } },
  })
  refused('Bundle.parse rejects a bundle with an import edge escaping the project root', FROZEN_LOAD, /path '\.\.\/outside\.js' escapes the root/, {
    bundle: (bundle) => { bundle.imports[CONDITIONS]['src/entry.js']['./hello.js'] = '../outside.js' },
  })

  // --- a bundle that is not one to run, whatever attests it

  refused('run --bundle=load rejects an entry not listed in the bundle entries', 'run --lock=none --bundle=load --bundle-file=snapshot.br src/hello.js', /Unknown entry point/)
  // As `stasis add` writes one, for tooling to read.
  refused('a v1 full-scope code bundle with empty entries is refused at load (not runnable)', 'run --lock=none --bundle=load --bundle-file=snapshot.br src/entry.js', /must declare an entry to run/, {
    bundle: (bundle) => { bundle.entries = [] },
  })
  // Only a format that Node's loader executes is served. With lock=ignore, as the lockfile's formats would refuse it first.
  for (const [format, stderr] of [
    ['resource', /cannot import a resource file/],
    ['solidity', /cannot execute a 'solidity' bundle/],
    ['php', /cannot execute a 'php' bundle/],
  ]) {
    refused(`run --bundle=load refuses to serve a ${format}-tagged file as code`, 'run --lock=ignore --bundle=load --bundle-file=snapshot.br src/entry.js', stderr, {
      bundle: (bundle) => { bundle.formats['src/hello.js'] = format },
    })
  }

  // --- bundle=frozen: a read-only attestation, as a lockfile is. Each file is read from disk and held to the bundle's
  // bytes, resolutions and formats, which needs no lockfile.

  for (const [name, lock, hasLockfile] of [
    ['run --lock=none --bundle=frozen runs the entry, verifying disk against the bundle', 'none', false],
    ['run --lock=frozen --bundle=frozen verifies against both, without rewriting either', 'frozen', true],
    ['run --lock=ignore --bundle=frozen ignores the lockfile and verifies against the bundle', 'ignore', true],
    ['run --lock=replace --bundle=frozen writes the lockfile but leaves the frozen bundle untouched', 'replace', false],
    ['run --lock=add --bundle=frozen bootstraps a lockfile from the verified run, without a pre-existing one', 'add', false],
  ]) {
    test(name, withCaptured('cli-run', async (t, tmp) => {
      if (!hasLockfile) rmSync(join(tmp, 'stasis.lock.json'))
      const r = await succeeds(t, tmp, `run --lock=${lock} --bundle=frozen --bundle-file=snapshot.br src/entry.js`)
      t.assert.equal(r.stdout, 'hello, world\n')
      t.assert.ok(r.stderr.includes(`lock: '${lock}'`), r.stderr)
      t.assert.match(r.stderr, /bundle: 'frozen'/)
      t.assert.deepStrictEqual(readFileSync(join(tmp, 'snapshot.br')), clean['snapshot.br'], 'bundle=frozen must not rewrite the bundle')
      t.assert.equal(readMaybe(join(tmp, 'stasis.lock.json')), lock === 'none' ? undefined : clean['stasis.lock.json'].toString())
    }))
  }

  for (const lock of ['none', 'add', 'replace']) {
    test(`run --lock=${lock} --bundle=frozen rejects a source file changed on disk, and persists no lockfile`, withCaptured('cli-run', async (t, tmp) => {
      // One with the tampered hash would have a later lock=frozen run trust what this one refused.
      rmSync(join(tmp, 'stasis.lock.json'))
      writeTree(tmp, { 'src/hello.js': PWNED })
      const r = await fails(t, tmp, `run --lock=${lock} --bundle=frozen --bundle-file=snapshot.br src/entry.js`, /ERR_ASSERTION/)
      t.assert.equal(r.stdout, '', 'the changed code must not run')
      t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')), 'an aborted frozen run must not persist a (poisoned) lockfile')
    }))
  }

  test('run --lock=add --bundle=frozen persists nothing, and fails, when a frozen rejection is swallowed and the program exits clean', withCopy(runFixture, async (t, tmp) => {
    rmSync(join(tmp, 'stasis.lock.json'))
    writeTree(tmp, { 'src/entry.js': "try { await import('./hello.js') } catch {}\nconsole.log('survived')\n" })
    await succeeds(t, tmp, 'run --lock=none --bundle=add --bundle-file=snapshot.br src/entry.js')
    writeTree(tmp, { 'src/hello.js': PWNED })
    const r = await fails(t, tmp, 'run --lock=add --bundle=frozen --bundle-file=snapshot.br src/entry.js', /\[stasis\] capture aborted, no bundle\/lockfile will be written/)
    t.assert.equal(r.status, 1)
    t.assert.equal(r.stdout, 'survived\n')
    // One that was to write nothing has the program's exit code.
    t.assert.equal((await succeeds(t, tmp, 'run --lock=none --bundle=frozen --bundle-file=snapshot.br src/entry.js')).stdout, 'survived\n')
    t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')), 'a swallowed frozen rejection must not persist a poisoned lockfile')
  }))

  refused('run --bundle=frozen rejects a brand new file the bundle never recorded', 'run --lock=none --bundle=frozen --bundle-file=snapshot.br src/fresh.js', /not attested by the frozen bundle/, {
    files: { 'src/fresh.js': "console.log('fresh')\n" },
  })
  refused('run --bundle=frozen rejects an on-disk format flip (tampered package.json type)', BUNDLE_FROZEN, /observed format for .* mismatches the frozen bundle/, {
    files: FLIPPED,
  })
  refused('run --bundle=frozen rejects a tampered bundle whose recorded bytes diverge from disk', BUNDLE_FROZEN, /ERR_ASSERTION/, {
    bundle: (bundle) => { bundle.sources['.'].files['src/hello.js'] = PWNED },
  })
  refused('run --bundle=frozen rejects an observed resolution the bundle never recorded', BUNDLE_FROZEN, /is not attested by the frozen bundle/, {
    bundle: (bundle) => { bundle.imports = {} },
  })

  // --- a frozen or loaded artifact that is not there

  refused('run --bundle=load fails when --bundle-file does not exist', FROZEN_LOAD, /file not attested in bundle/, {
    remove: ['snapshot.br'],
  })
  refused('run --bundle=frozen fails with a clear error when the bundle file is missing', BUNDLE_FROZEN, /No bundle, but attempting to run in frozen bundle mode/, {
    remove: ['snapshot.br'],
  })
  // In node_modules scope, where the workspace entry is not attested: nothing else would keep it from running unverified.
  refused('run --bundle=frozen fails closed with no stasis files at all (no silent skip)', NM_BUNDLE_FROZEN, /No bundle, but attempting to run in frozen bundle mode/, {
    fixture: 'cli-run-nm',
    remove: ['snapshot.br', 'stasis.config.json'],
  })
  refused('run --lock=frozen fails closed with no stasis files at all (no silent skip)', 'run --lock=frozen --dependencies src/entry.js', /No lockfile, but attempting to run in frozen mode/, {
    fixture: 'cli-run-nm',
    remove: ['snapshot.br', 'stasis.lock.json', 'stasis.config.json'],
  })

  // --- node_modules scope: only node_modules is attested, and the workspace read from disk as it is

  for (const [name, command, bundleMode] of [
    ['run --lock=frozen --dependencies --bundle=load serves node_modules from the bundle, and the workspace from disk', NM_FROZEN_LOAD, 'load'],
    ['run --dependencies --bundle=frozen verifies node_modules against the bundle, and tolerates a changed workspace file (unattested zone)', NM_BUNDLE_FROZEN, 'frozen'],
  ]) {
    test(name, withCaptured('cli-run-nm', async (t, tmp) => {
      if (bundleMode === 'frozen') rmSync(join(tmp, 'stasis.lock.json'))
      writeTree(tmp, { 'src/helper.js': "export const who = 'from disk'\n" })
      const r = await succeeds(t, tmp, command)
      t.assert.equal(r.stdout, 'hello, from disk\n')
      t.assert.match(r.stderr, /scope: 'node_modules'/)
      t.assert.ok(r.stderr.includes(`bundle: '${bundleMode}'`), r.stderr)
    }))
  }

  test('run --lock=frozen --bundle=load fails in node_modules scope when a non-tracked source is missing on disk', withCaptured('cli-run-nm', async (t, tmp) => {
    rmSync(join(tmp, 'src', 'helper.js'))
    await fails(t, tmp, NM_FROZEN_LOAD, /ERR_MODULE_NOT_FOUND/)
  }))

  test('run --lock=frozen --dependencies does not enforce a workspace file format (unattested zone)', withCopy(fixturePath('cli-run-nm'), async (t, tmp) => {
    editJson(join(tmp, 'stasis.lock.json'), (lock) => {
      t.assert.equal(lock.formats['src/entry.js'], 'module')
      lock.formats['src/entry.js'] = 'commonjs'
    })
    const r = await succeeds(t, tmp, 'run --lock=frozen --dependencies src/entry.js')
    t.assert.equal(r.stdout, 'hello, world\n')
  }))

  test('run --lock=frozen --dependencies tolerates new workspace imports of pinned dependencies', withCopy(fixturePath('cli-run-nm'), async (t, tmp) => {
    writeTree(tmp, {
      'src/extra.js': "export { greet } from 'fake-esm-pkg'\n",
      'src/entry.js': "import { greet } from './extra.js'\nimport { who } from './helper.js'\n\nconsole.log(greet(who))\n",
    })
    const r = await succeeds(t, tmp, 'run --lock=frozen --dependencies src/entry.js')
    t.assert.equal(r.stdout, 'hello, world\n')
  }))

  refused('run --dependencies --bundle=frozen rejects a tampered node_modules file (attested zone)', NM_BUNDLE_FROZEN, /ERR_ASSERTION/, {
    fixture: 'cli-run-nm',
    files: { 'node_modules/fake-esm-pkg/index.js': PWNED },
  })
  // By its package.json, which decides what it resolves to and is not itself attested.
  refused('run --lock=frozen --dependencies rejects a node_modules resolution redirected to a workspace file', 'run --lock=frozen --dependencies src/entry.js', /observed resolution .* mismatches the lockfile/, {
    fixture: 'cli-run-nm',
    files: { 'node_modules/fake-esm-pkg/package.json': { ...readJson(fixturePath('cli-run-nm', 'node_modules', 'fake-esm-pkg', 'package.json')), main: '../../src/helper.js' } },
  })

  // --- child processes that run the loader too: by fork(), which inherits it, or a spawn of `node --import <loader>`
  //
  // Each finds a pid other than its own in EXODUS_STASIS_PID, so it writes neither lockfile nor bundle; a forked one,
  // known by its IPC channel, may also have an entry that the bundle does not declare. src/worker.js, which cli-run-fork's
  // entry forks under RUN_WORKER and spawns under SPAWN_WORKER, prints the modes it sees.

  for (const [kind, env] of [
    ['a forked child', { RUN_WORKER: '1' }],
    ['a non-fork child that inherits the loader', { SPAWN_WORKER: '1', STASIS_LOADER: loader }],
  ]) {
    test(`run capture: ${kind} does not write the lockfile/bundle (no race)`, withCaptured('cli-run-fork', async (t, tmp) => {
      const r = await succeeds(t, tmp, 'run --lock=replace --bundle=replace --bundle-file=snapshot.br src/entry.js', env)
      t.assert.match(r.stdout, /WORKER hello, child/, 'the child ran')
      for (const [name, bytes] of Object.entries(cleanFork)) {
        t.assert.deepStrictEqual(readFileSync(join(tmp, name)), bytes, `${name} is as captured without a child`)
      }
    }))
  }

  test('run --bundle=load: a forked child is served from the bundle (entry need not be declared)', withCaptured('cli-run-fork', async (t, tmp) => {
    rmSync(join(tmp, 'src'), { recursive: true })
    const r = await succeeds(t, tmp, FROZEN_LOAD, { RUN_WORKER: '1' })
    t.assert.match(r.stdout, /^WORKER hello, child lock=frozen bundle=load$/m)
    t.assert.match(r.stdout, /PARENT child-exit=0/)
  }))

  refused('run --bundle=load: the ROOT entry stays strict (a non-declared entry is rejected)', 'run --lock=frozen --bundle=load --bundle-file=snapshot.br src/worker.js', /Unknown entry point/, {
    fixture: 'cli-run-fork',
  })

  test('run --lock=frozen: a forked child fails closed on a tampered import', withCaptured('cli-run-fork', async (t, tmp) => {
    writeTree(tmp, { 'src/hello.js': PWNED })
    const r = await fails(t, tmp, 'run --lock=frozen src/entry.js', /ERR_ASSERTION/, { RUN_WORKER: '1' })
    t.assert.doesNotMatch(r.stdout, /pwned/, 'the tampered code must not run')
  }))

  // --- child -> root capture forwarding: with --child-process, a child hands what it loaded to the root as a shard
  //
  // As it writes nothing itself, what only it loads (a Metro transform worker's Babel config and plugins) is otherwise
  // never attested. cli-run-fork-shard's entry forks worker.js by its path, never importing it, so that worker.js and its
  // childdep.js are loaded only in the child.

  // Such a capture in `cwd`, and the lockfile it wrote.
  const captureChild = async (t, cwd, env) => {
    const r = await succeeds(t, cwd, 'run --lock=add --child-process src/entry.js', env)
    return { stdout: r.stdout, lock: readJson(join(cwd, 'stasis.lock.json')) }
  }

  test('run --child-process: a forked child contributes its child-only modules to the lockfile, which --lock=frozen then holds it to', withCopy(forkShardFixture, async (t, tmp) => {
    const { stdout, lock } = await captureChild(t, tmp)
    t.assert.match(stdout, /WORKER extra=child-only-dep/, 'the forked child ran')
    t.assert.match(stdout, /PARENT child-exit=0/)
    for (const path of ['src/worker.js', 'src/childdep.js']) {
      t.assert.ok(lock.sources['.'].files[path]?.startsWith('sha512-'), `child-only ${path} attested via the shard merge`)
      // ESM by its syntax alone, as the fixture's package.json has no type: only the child's shard can tell.
      t.assert.equal(lock.formats[path], 'module', `child-only ${path} attested as module`)
    }

    const frozen = await succeeds(t, tmp, 'run --lock=frozen src/entry.js')
    t.assert.match(frozen.stdout, /WORKER extra=child-only-dep/)
    writeTree(tmp, { 'src/childdep.js': "export const extra = 'TAMPERED'\n" })
    const tampered = await fails(t, tmp, 'run --lock=frozen src/entry.js', /Conflict for "src\/childdep\.js"/)
    t.assert.doesNotMatch(tampered.stdout, /TAMPERED/)
  }))

  test('run capture: WITHOUT --child-process a child-only module is NOT captured (opt-in gate)', withCopy(forkShardFixture, async (t, tmp) => {
    const r = await succeeds(t, tmp, 'run --lock=add src/entry.js')
    t.assert.match(r.stdout, /WORKER extra=child-only-dep/, 'the forked child still ran')
    t.assert.deepStrictEqual(Object.keys(readJson(join(tmp, 'stasis.lock.json')).sources['.'].files), ['src/entry.js'])
  }))

  test('run --child-process: the shard dir is minted in tmpdir and removed on exit (clean AND aborted)', withTmp(async (t, tmp) => {
    // Under the project, it would litter the repo and show in an --fs readdir of the root.
    const [app, home] = [join(tmp, 'app'), join(tmp, 'home')]
    cpSync(forkShardFixture, app, { recursive: true })
    mkdirSync(home)
    const shardDirs = () => readdirSync(home).filter((name) => name.startsWith('stasis-shard-'))
    const { stdout } = await captureChild(t, app, { TMPDIR: home })
    t.assert.match(stdout, /WORKER extra=child-only-dep/, 'the shard channel was exercised')
    t.assert.deepStrictEqual(shardDirs(), [], 'shard dir removed after a clean run')
    t.assert.deepStrictEqual(readdirSync(app).filter((name) => name.includes('stasis-shard')), [], 'never minted under the project')

    // A changed entry conflicts with the lockfile once the dir is there.
    const lockBefore = readFileSync(join(app, 'stasis.lock.json'), 'utf8')
    appendFileSync(join(app, 'src', 'entry.js'), '\n// drift\n')
    await fails(t, app, 'run --lock=add --child-process src/entry.js', /ERR_ASSERTION/, { TMPDIR: home })
    t.assert.equal(readFileSync(join(app, 'stasis.lock.json'), 'utf8'), lockBefore, 'aborted run must not rewrite the lockfile')
    t.assert.deepStrictEqual(shardDirs(), [], 'shard dir removed even after an aborted run')
  }))

  test('run --child-process: an import refused in a forked child, and caught there, fails the run, which writes nothing', withCopy(forkShardFixture, async (t, tmp) => {
    writeTree(tmp, {
      'stasis.config.json': { scope: 'full', disallowedPaths: ['src/childdep.js'] },
      'src/worker.js': "try { await import('./childdep.js') } catch (err) { console.log('caught', err.message) }\nprocess.exit(0)\n",
    })
    const { stdout } = await fails(t, tmp, 'run --lock=add --child-process src/entry.js', /\[stasis\] capture aborted, no bundle\/lockfile will be written -- in a child process or worker: .*disallowedPaths refuses src\/childdep\.js/)
    t.assert.match(stdout, /caught .*disallowedPaths refuses/)
    t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')))
  }))

  test('run --child-process: a worker pool (2 forks) -- both contribute without conflict on shared modules', withCopy(forkShardFixture, async (t, tmp) => {
    const { stdout, lock } = await captureChild(t, tmp, { WORKER_COUNT: '2' })
    t.assert.equal(stdout.match(/WORKER extra=child-only-dep/g)?.length, 2, 'both forked workers ran')
    const { files } = lock.sources['.']
    t.assert.ok(files['src/worker.js'] && files['src/childdep.js'], 'child-only modules from both worker shards attested, no conflict')
  }))

  test('run --child-process: a subprocess that spawns a subprocess -- grandchild observations recorded', withCopy(forkShardFixture, async (t, tmp) => {
    // The channel (dir + key) goes down the tree in process.env, which is why the bins must not scrub it.
    const { stdout, lock } = await captureChild(t, tmp, { SPAWN_GRANDCHILD: '1' })
    t.assert.match(stdout, /GRANDCHILD deep=grandchild-only-dep/, 'the grandchild ran')
    t.assert.ok(lock.sources['.'].files['src/grandchilddep.js'], 'depth-2 grandchild-only module attested in the root lockfile')
  }))

  // A shard is signed by the root's per-run key, whose public half names the shard files, for any peer to read; the
  // private half goes to descendants alone, by env. src/forge.js drops one named right that claims decoy.js.
  for (const [name, FORGE_SHARD] of [
    ['a forged shard (signed with a foreign key)', '1'],
    ['an unsigned shard', 'unsigned'],
    ['a shard tampered after a valid signature', 'tampered'],
  ]) {
    test(`run --child-process: ${name} is rejected`, withCopy(forkShardFixture, async (t, tmp) => {
      const { stdout, lock } = await captureChild(t, tmp, { FORGE_SHARD })
      t.assert.match(stdout, /FORGE wrote a forged shard/, 'the attacker actually dropped a forged shard')
      const { files } = lock.sources['.']
      t.assert.ok(!Object.hasOwn(files, 'src/decoy.js'), 'decoy.js must NOT be attested')
      t.assert.ok(Object.hasOwn(files, 'src/childdep.js'), 'the genuine child shard still merged')
    }))
  }

  test('run --child-process: an inherited shard DIR+KEY is ignored -- a shard valid under them is not merged, dir untouched', withTmp(async (t, tmp) => {
    // Honored, they would let a peer feed the root shards, and have it remove a directory of the peer's choice. The shard
    // is a real one of decoy.js, valid under that key, so that only the refusal of the channel keeps it out.
    const [app, attackerDir] = [join(tmp, 'app'), join(tmp, 'attacker')]
    cpSync(forkShardFixture, app, { recursive: true })
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const shard = serializeShard({ scope: 'full', files: ['src/decoy.js'], formats: new Map([['src/decoy.js', 'module']]), imports: new Map() })
    writeTree(attackerDir, {
      sentinel: 'do not touch',
      [`${publicKey.export({ format: 'jwk' }).x}-12345.json`]: { shard, signature: sign(null, Buffer.from(shard), privateKey).toString('base64url') },
    })

    const { lock } = await captureChild(t, app, {
      EXODUS_STASIS_SHARD_DIR: attackerDir,
      EXODUS_STASIS_SHARD_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    })
    const { files } = lock.sources['.']
    t.assert.ok(!Object.hasOwn(files, 'src/decoy.js'), 'a shard valid under the INHERITED key is not merged (inherited channel ignored)')
    t.assert.ok(Object.hasOwn(files, 'src/childdep.js'), 'the genuine child-only module is still captured via the root-minted channel')
    t.assert.ok(existsSync(join(attackerDir, 'sentinel')), 'inherited shard dir must not be removed (no confused-deputy rm)')
  }))

  test('run --child-process: a worker thread forwards its modules as a child does, and never writes the artifacts itself', withTmp(async (t, tmp) => {
    // It has the root's pid, so that alone does not tell it apart.
    writeTree(tmp, {
      'package.json': { name: 'workers', version: '1.0.0', type: 'module' },
      'src/entry.js': [
        "import { existsSync } from 'node:fs'",
        "import { Worker } from 'node:worker_threads'",
        "await new Promise((resolve) => new Worker(new URL('./worker.js', import.meta.url)).on('exit', resolve))",
        "console.log(`WORKER-EXITED lock-on-disk=${existsSync('stasis.lock.json')} bundle-on-disk=${existsSync('stasis.code.br')}`)",
        '',
      ].join('\n'),
      'src/worker.js': "import { dep } from './dep.js'\nconsole.log(`WORKER ${dep}`)\n",
      'src/dep.js': "export const dep = 'worker-only-dep'\n",
    })
    const workerWritesNothing = async (flags) => {
      const r = await succeeds(t, tmp, `run --lock=replace --bundle=replace${flags} src/entry.js`)
      t.assert.match(r.stdout, /WORKER worker-only-dep/)
      t.assert.match(r.stdout, /WORKER-EXITED lock-on-disk=false bundle-on-disk=false/, 'the worker wrote nothing')
      rmSync(join(tmp, 'stasis.lock.json'))
      rmSync(join(tmp, 'stasis.code.br'))
    }
    await workerWritesNothing('')
    await workerWritesNothing(' --child-process')

    await succeeds(t, tmp, 'run --lock=add --bundle=add --child-process src/entry.js')
    const lock = readJson(join(tmp, 'stasis.lock.json'))
    t.assert.deepEqual(Object.keys(lock.sources['.'].files).toSorted(), ['src/dep.js', 'src/entry.js', 'src/worker.js'])
    t.assert.deepEqual(lock.imports[CONDITIONS]?.['src/worker.js'], { './dep.js': 'src/dep.js' })

    await succeeds(t, tmp, 'run --lock=frozen --bundle=frozen src/entry.js')
    // The worker's main module is no declared entry: it loads from the bundle as a fork's does.
    rmSync(join(tmp, 'src'), { recursive: true })
    const load = await succeeds(t, tmp, 'run --lock=frozen --bundle=load src/entry.js')
    t.assert.match(load.stdout, /WORKER worker-only-dep/)
  }))

  // --- workers of a pool that kills them (jest-worker's shape)
  //
  // jest-worker forks require.resolve('./processChild'), which the parent never loads, so only the child's shard attests
  // it. And its end() kills by SIGTERM a worker that has not drained within 500ms, as with a handle some transformer left
  // open: no exit handler runs then, and the shard would be lost. Under EXODUS_STASIS_SHARD_SIGNAL_FLUSH the loader
  // flushes the shard on SIGTERM and delivers the signal again. cli-run-fork-resolve is that shape, with such a handle
  // under STASIS_TEST_HOLD_HANDLE, and STASIS_TEST_FORCE_EXIT_DELAY in place of the 500ms.
  const KILLED = { STASIS_TEST_HOLD_HANDLE: '1', STASIS_TEST_FORCE_EXIT_DELAY: '50' }
  // As StasisMetro sets it for the workers of its build, which metro.test.js pins.
  const SIGNAL_FLUSH = { EXODUS_STASIS_SHARD_SIGNAL_FLUSH: '1' }
  const WORKER_DIR = 'node_modules/fake-jest-worker'

  for (const [name, env, exit, onDisk] of [
    ['run --child-process: a force-killed worker still contributes its shard under the Metro-plugin signal-flush opt-in', { ...KILLED, ...SIGNAL_FLUSH }, 'code=null signal=SIGTERM', true],
    // The listener that the opt-in registers must not keep a worker that drains from exiting on its own.
    ['run --bundle=load: a jest-worker-style forked child runs from the bundle with node_modules removed', SIGNAL_FLUSH, 'code=0 signal=null', false],
  ]) {
    test(name, withCopy(forkResolveFixture, async (t, tmp) => {
      const cap = await succeeds(t, tmp, 'run --lock=add --bundle=add --bundle-file=snapshot.br --child-process src/entry.js', env)
      t.assert.match(cap.stdout, /ENTRY result=worked on input-1/, 'the forked worker ran')
      t.assert.ok(cap.stdout.includes(`PARENT worker-exit ${exit}`), cap.stdout)

      const lock = readJson(join(tmp, 'stasis.lock.json'))
      t.assert.equal(edgeOf(lock, `${WORKER_DIR}/build/workers/ChildProcessWorker.js`, './processChild'), `${WORKER_DIR}/build/workers/processChild.js`, 'the require.resolve edge is attested')
      t.assert.equal(lock.formats[`${WORKER_DIR}/build/workers/processChild.js`], 'commonjs')
      // The fork target, and what the worker alone loads.
      for (const path of ['build/workers/processChild.js', 'build/workerDep.js']) {
        t.assert.ok(lock.modules[WORKER_DIR].files[path]?.startsWith('sha512-'), `${path} is attested via the shard`)
      }

      const load = async () => {
        const r = await succeeds(t, tmp, FROZEN_LOAD)
        t.assert.match(r.stdout, /ENTRY result=worked on input-1 with types-shared-by-parent-and-child/)
        t.assert.match(r.stdout, /PARENT worker-exit code=0 signal=null/)
      }
      // Resolving on disk, as Metro does, and served from the bundle, which every Node can.
      if (onDisk) await load()
      if (!resolvesFromBundle) {
        t.diagnostic(`skipping bundle-only require.resolve load on ${process.version} (Node loader limitation)`)
        return
      }
      rmSync(join(tmp, 'node_modules'), { recursive: true })
      await load()
    }))
  }

  test('run --child-process: WITHOUT the signal-flush opt-in a force-killed worker still loses its shard (no global default)', withCopy(forkResolveFixture, async (t, tmp) => {
    // The flush changes what a signal does to a child, so it is for the tools known to need it.
    const { stdout, lock } = await captureChild(t, tmp, KILLED)
    t.assert.match(stdout, /PARENT worker-exit code=null signal=SIGTERM/, 'the worker was force-killed')
    t.assert.equal(lock.modules[WORKER_DIR].files['build/workers/processChild.js'], undefined, 'the killed worker contributed nothing')
  }))
})
