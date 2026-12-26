import { before, describe, test } from 'node:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

import { readBundleJson, readJson, writeTree } from './files.helper.js'
import { install, tamper, withInstalled } from './installed-fixture.helper.js'
import { npmFixture } from './npm-fixtures.helper.js'
import { expectedOutput } from './popular-packages.helper.js'
import { CONCURRENCY, runCli } from './spawn.helper.js'

const fixture = npmFixture('popular-npm-modules')

// Those src/entry.js imports: their dependencies are bundled too, some 30 of them express's alone.
const popularPackages = ['axios', 'chalk', 'debug', 'dotenv', 'express', 'lodash', 'nanoid', 'picocolors', 'semver', 'uuid']

// Brotli's default quality, 11, takes ~3.4s on these packages, and 5 ~50ms.
const QUALITY = 5
const stasis = (cwd, ...args) => runCli(args, { cwd, env: { EXODUS_STASIS_BROTLI_QUALITY: String(QUALITY) } })
// `stasis run` of the fixture's entry, at the fixture's scope of node_modules, with snap.br for a bundle.
const run = (cwd, lock, bundle, ...flags) => stasis(cwd, 'run', `--lock=${lock}`, '--dependencies', `--bundle=${bundle}`, ...(bundle === 'none' ? [] : ['--bundle-file=snap.br']), ...flags, 'src/entry.js')

const bundleJson = (bytes) => JSON.parse(brotliDecompressSync(bytes).toString('utf8'))
const assertLock = (t, lock) => {
  t.assert.equal(lock.config?.scope, 'node_modules')
  t.assert.notEqual(Object.keys(lock.modules ?? {}).length, 0, 'the lockfile has modules')
}
const assertAllPackages = (t, { modules }) => {
  const names = new Set(Object.values(modules).map((m) => m.name))
  for (const name of popularPackages) t.assert.ok(names.has(name), `${name} of ${[...names].toSorted().join(', ')}`)
}
const assertBundle = (t, bundle) => {
  t.assert.equal(bundle.version, 1)
  t.assert.equal(bundle.config?.scope, 'node_modules')
  assertAllPackages(t, bundle)
  for (const [dir, info] of Object.entries(bundle.modules)) {
    t.assert.ok(dir.includes('node_modules'), `module dir must live under node_modules: ${dir}`)
    t.assert.ok(info.name, `module ${dir} must have a name`)
    t.assert.ok(info.version, `module ${dir} must have a version`)
    t.assert.ok(Object.keys(info.files).length > 0, `module ${dir} must have files`)
  }
  // chalk, nanoid and uuid are ESM; express, lodash and debug are CommonJS.
  const formats = new Set(Object.values(bundle.formats))
  for (const format of ['module', 'commonjs']) t.assert.ok(formats.has(format), `${format} of ${[...formats].join(', ')}`)
}

// The artifacts of src/entry.js, each pair made once and only read since: of a run that captures it, and of `stasis
// bundle`, which executes nothing. Each lockfile attests its own bundle: the static one has also what a run doesn't take
// of conditional requires (debug's ./browser beside its ./node).
const artifacts = {}
before(async () => {
  await install(fixture, 'lodash')
  const generate = (make) => withInstalled(fixture, async (_, dir) => {
    const { status, stdout, stderr } = await make(dir)
    if (status !== 0) throw new Error(`Failed to generate shared artifacts: ${stderr}`)
    return { stdout, stderr, lock: readFileSync(join(dir, 'stasis.lock.json'), 'utf8'), bundle: readFileSync(join(dir, 'snap.br')) }
  })()
  const [runtime, scanned] = await Promise.all([
    generate((dir) => run(dir, 'add', 'add')),
    generate((dir) => stasis(dir, 'bundle', '--output=snap.br', '--lockfile=stasis.lock.json', 'src/entry.js')),
  ])
  Object.assign(artifacts, { runtime, scanned })
})

describe('bundle + lockfile on the 10-package set', { concurrency: CONCURRENCY }, () => {
  test('bundle=add captures all 10 popular packages', (t) => {
    t.assert.equal(artifacts.runtime.stdout, expectedOutput)
    assertBundle(t, bundleJson(artifacts.runtime.bundle))
  })

  test('lock=add records sha512 + name/version for every popular package', (t) => {
    const lock = JSON.parse(artifacts.runtime.lock)
    assertLock(t, lock)
    assertAllPackages(t, lock)
    for (const [dir, info] of Object.entries(lock.modules)) {
      t.assert.ok(info.name && info.version, `module ${dir} must carry name+version`)
      for (const [rel, hash] of Object.entries(info.files)) t.assert.ok(hash.startsWith('sha512-'), `${dir}/${rel} must be a sha512 integrity hash`)
    }
  })

  test('stasis bundle captures all 10 popular packages, under the wildcard conditions', (t) => {
    // Warnings of optional edges it could not resolve are no failure.
    t.assert.match(artifacts.scanned.stderr, /Bundled \d+ files/)
    const bundle = bundleJson(artifacts.scanned.bundle)
    assertBundle(t, bundle)
    // The loader falls back to '*' whatever the conditions Node resolves with.
    t.assert.ok(bundle.imports['*'], `imports under '*', of ${Object.keys(bundle.imports).join(', ')}`)
  })

  test('bundle=load serves ESM node_modules content from the bundle even if disk is tampered', withInstalled(fixture, async (t, tmp) => {
    writeTree(tmp, { 'snap.br': artifacts.runtime.bundle })
    tamper(join(tmp, 'node_modules/nanoid/index.js'), () => 'export const nanoid = () => "TAMPERED-VALUE"\n')
    const r = await run(tmp, 'none', 'load')
    t.assert.equal(r.status, 0, r.stderr)
    t.assert.equal(r.stdout, expectedOutput)
  }))

  test('lock=frozen rejects a tampered node_modules file', withInstalled(fixture, async (t, tmp) => {
    writeTree(tmp, { 'stasis.lock.json': artifacts.runtime.lock })
    tamper(join(tmp, 'node_modules/lodash/lodash.js'), (source) => `${source}\n// tampered\n`)
    const r = await run(tmp, 'frozen', 'none')
    t.assert.notEqual(r.status, 0)
    t.assert.match(r.stderr, /Conflict for "node_modules\/\.pnpm\/lodash@[^/]+\/node_modules\/lodash\/lodash\.js"/)
    t.assert.match(r.stderr, /ERR_ASSERTION|sha512-/)
  }))

  test('lock=frozen + bundle=load rejects a bundle whose source bytes disagree with the lockfile', withInstalled(fixture, async (t, tmp) => {
    const forged = bundleJson(artifacts.runtime.bundle)
    const lodash = Object.values(forged.modules).find((m) => m.name === 'lodash')
    lodash.files['lodash.js'] += '\nconsole.log("tampered")\n'
    writeTree(tmp, {
      'stasis.lock.json': artifacts.runtime.lock,
      'snap.br': brotliCompressSync(JSON.stringify(forged), { params: { [constants.BROTLI_PARAM_QUALITY]: QUALITY } }),
    })
    const r = await run(tmp, 'frozen', 'load')
    t.assert.notEqual(r.status, 0)
    t.assert.match(r.stderr, /ERR_ASSERTION|sha512-/)
    t.assert.doesNotMatch(r.stdout, /tampered/, 'tampered source must not execute')
  }))

  test('lock=replace drops a stale module from the committed lockfile', withInstalled(fixture, async (t, tmp) => {
    const seeded = JSON.parse(artifacts.runtime.lock)
    seeded.modules['node_modules/totally-stale-pkg'] = { name: 'totally-stale-pkg', version: '9.9.9', files: { 'index.js': 'sha512-deadbeef' } }
    writeTree(tmp, { 'stasis.lock.json': `${JSON.stringify(seeded, undefined, 2)}\n` })
    const r = await run(tmp, 'replace', 'none')
    t.assert.equal(r.status, 0, r.stderr)
    t.assert.equal(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'), artifacts.runtime.lock, 'the stale module, and nothing else, is dropped')
  }))

  test('stasis bundle accepts multiple JS entries and bundles the union of their deps', withInstalled(fixture, async (t, tmp) => {
    writeTree(tmp, { 'src/entry2.js': `
      import semver from 'semver'
      import { v4 as uuidv4 } from 'uuid'
      console.log(JSON.stringify([['semver.eq', semver.eq('1.0.0', '1.0.0')], ['uuid.len', uuidv4().length]]))
    ` })
    // For --scope=full, under which the project's own files and its entries are recorded: the config has another.
    rmSync(join(tmp, 'stasis.config.json'))

    const r = await stasis(tmp, 'bundle', '--output=multi.br', '--scope=full', 'src/entry.js', 'src/entry2.js')
    t.assert.equal(r.status, 0, r.stderr)
    const bundle = readBundleJson(join(tmp, 'multi.br'))
    t.assert.equal(bundle.config.scope, 'full')
    t.assert.deepStrictEqual(bundle.entries.toSorted(), ['src/entry.js', 'src/entry2.js'])
    for (const entry of bundle.entries) t.assert.ok(bundle.sources['.']?.files?.[entry], `${entry} must be in the workspace bucket`)

    const assertLoads = async (entry, stdout) => {
      const load = await stasis(tmp, 'run', '--lock=none', '--bundle=load', '--bundle-file=multi.br', entry)
      t.assert.equal(load.status, 0, `${entry}: ${load.stderr}`)
      t.assert.equal(load.stdout, stdout)
    }
    await assertLoads('src/entry.js', expectedOutput)
    await assertLoads('src/entry2.js', '[["semver.eq",true],["uuid.len",36]]\n')
  }))
})

// A run of src/entry.js in each mode of the lockfile and of the bundle that the CLI takes together (cli.test.js has it
// refuse the others), from `artifacts[from]`: the output is right, and each artifact is left as its mode promises.
const cell = (from, lock, bundle, ...flags) => withInstalled(fixture, async (t, tmp) => {
  const made = artifacts[from]
  const lockPath = join(tmp, 'stasis.lock.json')
  const bundlePath = join(tmp, 'snap.br')
  // A bundle on disk needs a lockfile to attest it, unless there's to be none.
  if (lock !== 'none') writeFileSync(lockPath, made.lock)
  if (bundle === 'load' || bundle === 'ignore') writeFileSync(bundlePath, made.bundle)

  const r = await run(tmp, lock, bundle, ...flags)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.equal(r.stdout, expectedOutput)

  if (lock === 'none') t.assert.ok(!existsSync(lockPath), 'lock=none must not create a lockfile')
  // What a run writes is what it wrote before, but isn't what `stasis bundle` did.
  else if (from === 'runtime' || lock === 'frozen' || lock === 'ignore') t.assert.equal(readFileSync(lockPath, 'utf8'), made.lock, `the lockfile after lock=${lock}`)
  else assertLock(t, readJson(lockPath))

  if (bundle === 'none') t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')), 'bundle=none must not write a bundle')
  else t.assert.deepStrictEqual(readFileSync(bundlePath), made.bundle, `the bundle after bundle=${bundle}`)
})

describe('lock x bundle matrix with statically-built bundle', { concurrency: CONCURRENCY }, () => {
  // The cells that read what `stasis bundle` made, one of the two at least: the rest would be those of the matrix below.
  for (const [lock, bundle] of [['none', 'load'], ['ignore', 'load'], ['frozen', 'load'], ['frozen', 'ignore'], ['add', 'ignore'], ['replace', 'ignore']]) {
    test(`lock=${lock} bundle=${bundle} (static): runs and leaves the promised lock/bundle state`, cell('scanned', lock, bundle))
  }
})

describe('lock x bundle x mock matrix', { concurrency: CONCURRENCY }, () => {
  // --mock, which is of a capture and not of a load, on cells that cover each of the modes, with add and replace writing
  // both of the artifacts and either alone. As the entry has no side effects, it changes nothing of what is written.
  const MOCK_CELLS = new Set(['add/add', 'replace/replace', 'add/none', 'none/replace', 'ignore/add', 'frozen/ignore'])
  for (const lock of ['none', 'ignore', 'add', 'replace', 'frozen']) {
    for (const bundle of ['none', 'ignore', 'add', 'replace', 'load']) {
      if (lock === 'none' && bundle === 'none') continue
      if (bundle === 'load' && (lock === 'add' || lock === 'replace')) continue
      for (const flags of MOCK_CELLS.has(`${lock}/${bundle}`) ? [[], ['--mock']] : [[]]) {
        test(`lock=${lock} bundle=${bundle}${flags.length > 0 ? ' mock' : ''}: runs and leaves the promised lock/bundle state`, cell('runtime', lock, bundle, ...flags))
      }
    }
  }
})
