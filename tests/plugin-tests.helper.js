// The tests tests/webpack.test.js, rollup.test.js and esbuild.test.js share, and what the rest of theirs is made of: the
// builds of a bundler's harness (tests/<bundler>-run.helper.js), each a process of its own.
//
// Unless its env is standalone()'s, a build has a preload State with the plugin's options, as under `stasis run`, which
// the plugin then uses (resolvePluginState's rules 3 and 5): what it writes is the unified state's.

import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { fixturePath, readBundleJson, readJson, repoPath, writeBundleJson, writeTree } from './files.helper.js'
import { spawnNode } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

const lockfileOf = (dir) => join(dir, 'stasis.lock.json')
export const bundleOf = (dir) => join(dir, 'snapshot.br')

export const readLock = (dir) => readJson(lockfileOf(dir))
export const readCaptured = (dir) => readBundleJson(bundleOf(dir))
export const dropLock = (dir) => rmSync(lockfileOf(dir), { force: true })

// A build's env: what `stasis run` sets, or the plugin's own options, with a preload State of the same ones or with none.
export const stasisEnv = ({ scope = 'full', lock, bundle, bundleFile }) => ({
  EXODUS_STASIS_LOCK: lock,
  EXODUS_STASIS_SCOPE: scope,
  EXODUS_STASIS_BUNDLE: bundle,
  EXODUS_STASIS_BUNDLE_FILE: bundleFile,
})
export const pluginOpts = (options) => ({ STASIS_TEST_PLUGIN_OPTIONS: JSON.stringify(options) })
export const standalone = (options) => ({ STASIS_TEST_PRELOAD: '0', ...pluginOpts(options) })
// The plugin a sidecar to a preload State with other options (rule 6).
export const sidecar = (preload, plugin) => ({ STASIS_TEST_PRELOAD_OPTIONS: JSON.stringify(preload), ...pluginOpts(plugin) })

// Those of a build that writes a bundle, and of one that loads it. With lock=none, only the bundle attests what it holds.
export const captureEnv = (dir) => stasisEnv({ lock: 'add', bundle: 'add', bundleFile: bundleOf(dir) })
export const loadEnv = (dir) => stasisEnv({ lock: 'none', bundle: 'load', bundleFile: bundleOf(dir) })

export const ASSETS = ['png', 'svg']

const CHANGED_HELLO = { 'src/hello.js': 'export const greet = (n) => `bonjour, ${n}`\n' }

// Of a bundler:
// - name: its harness's, and its fixtures' (tests/fixtures/<fixtures>-full, -nm, -json, -assets) unless `fixtures` is;
// - env: on every build;
// - output: the file it emits;
// - esm: whether the fixtures are ES modules;
// - imported: a module it left external, as the output imports it;
// - missing: a file no bundle has, as its error reports it.
export const pluginTests = ({ name, fixtures = name, env: always, output, esm, imported, missing }) => {
  // Without what an earlier build in `dir` emitted, which a test could take for this one's.
  const run = (dir, env, entry = 'src/entry.js') => {
    rmSync(join(dir, 'dist'), { recursive: true, force: true })
    return spawnNode([repoPath('tests', `${name}-run.helper.js`), entry], { cwd: dir, env: { ...always, ...env } })
  }

  // A build that passes -> what it emits.
  const build = async (t, dir, env, entry) => {
    const { status, stderr } = await run(dir, env, entry)
    t.assert.equal(status, 0, stderr)
    return readFileSync(join(dir, 'dist', output), 'utf8')
  }
  // A build that fails, and why.
  const fails = async (t, dir, env, reason, entry) => {
    const { status, stderr } = await run(dir, env, entry)
    t.assert.notEqual(status, 0, stderr)
    t.assert.match(stderr, reason)
  }

  const capture = (t, dir, env, entry) => build(t, dir, { ...captureEnv(dir), ...env }, entry)
  const load = (t, dir, env, entry) => build(t, dir, { ...loadEnv(dir), ...env }, entry)

  // A test body `fn(t, dir)` in a copy of a fixture.
  const inFixture = (fixture, fn) => withTmp((t, tmp) => {
    const dir = join(tmp, 'app')
    cpSync(fixturePath(`${fixtures}-${fixture}`), dir, { recursive: true })
    return fn(t, dir)
  })
  // Beside `dir`, a directory with nothing but its bundle, and a package.json for State to find its root by.
  const cleanDir = (dir) => {
    const clean = join(dir, '..', 'load')
    writeTree(clean, {
      'package.json': { name: 'stasis-load', version: '0.0.0', private: true, type: esm ? 'module' : undefined },
      'snapshot.br': readFileSync(bundleOf(dir)),
    })
    return clean
  }
  // A capture in `dir`, and a load of its bundle in a clean directory, emit the same -> that.
  const roundTrip = async (t, dir, env, entry) => {
    const captured = await capture(t, dir, env, entry)
    t.assert.equal(await load(t, cleanDir(dir), env, entry), captured)
    return captured
  }

  const leavesLockfile = (title, { fixture = 'full', files = {}, env }) => test(title, inFixture(fixture, async (t, dir) => {
    const before = readFileSync(lockfileOf(dir), 'utf8')
    writeTree(dir, files)
    await build(t, dir, env)
    t.assert.equal(readFileSync(lockfileOf(dir), 'utf8'), before)
  }))

  const rejects = (title, { fixture = 'full', files = {}, env, entry, reason }) => test(title, inFixture(fixture, async (t, dir) => {
    writeTree(dir, files)
    await fails(t, dir, env, reason, entry)
  }))

  // A load of a bundle something is gone from fails, with all of the sources on disk: only a silent read of them could
  // make it pass. The lockfile goes, for the bundle not to be rejected by its hashes first.
  const failsClosed = (title, { fixture = 'full', env, drop, reason = missing }) => test(title, inFixture(fixture, async (t, dir) => {
    await capture(t, dir, env)
    const bundle = readCaptured(dir)
    drop(bundle)
    writeBundleJson(bundleOf(dir), bundle)
    dropLock(dir)
    await fails(t, dir, { ...loadEnv(dir), ...env }, reason)
  }))

  // A built-in or an external is in no bundle, with no edge recorded to it: load mode leaves it to the bundler, which
  // externalizes it as it does without the plugin.
  const defers = (title, externals, env) => test(title, inFixture('full', async (t, dir) => {
    const imports = externals.map((external, i) => (esm ? `import * as m${i} from '${external}'` : `const m${i} = require('${external}')`))
    const hello = esm ? "import { greet } from './hello.js'" : "const { greet } = require('./hello')"
    writeTree(dir, { 'src/entry.js': `${[...imports, hello].join('\n')}\nconsole.log(greet('world'), ${externals.map((_, i) => `m${i}`).join(', ')})\n` })
    dropLock(dir)
    const emitted = await roundTrip(t, dir, env)
    for (const external of externals) t.assert.match(emitted, imported(external))
  }))

  // A bundle tampered with to redirect a built-in of src/entry.js to `target`, a file it has: the load, by `check(t, dir,
  // env)`, is to leave the built-in to the bundler. It has to be no external there, which no plugin is asked for.
  const builtinsNotRedirected = (title, { fixture = 'full', target = 'src/hello.js', env, check }) => test(title, inFixture(fixture, async (t, dir) => {
    await capture(t, dir, env)
    dropLock(dir)
    const builtins = ['fs', 'node:fs']
    const entry = `${builtins.map((builtin, i) => (esm ? `import * as m${i} from '${builtin}'` : `const m${i} = require('${builtin}')`)).join('\n')}\nconsole.log(m0, m1)\n`
    writeTree(dir, { 'src/entry.js': entry })
    const bundle = readCaptured(dir)
    if (fixture === 'full') bundle.sources['.'].files['src/entry.js'] = entry
    Object.assign(bundle.imports['*']['src/entry.js'], Object.fromEntries(builtins.map((builtin) => [builtin, target])))
    writeBundleJson(bundleOf(dir), bundle)
    await check(t, dir, { ...loadEnv(dir), ...env })
  }))

  // What every bundler's plugin is tested for, webpack 5's for little more.
  const coreTests = () => {
    test('lock=add records the entry and its imports', inFixture('full', async (t, dir) => {
      const committed = readLock(dir)
      dropLock(dir)
      await build(t, dir, stasisEnv({ lock: 'add' }))
      t.assert.deepStrictEqual(readLock(dir), committed)
    }))

    leavesLockfile('lock=frozen succeeds with the committed lockfile', { env: stasisEnv({ lock: 'frozen' }) })

    test('bundle=add writes a bundle whose sources match disk, and bundle=load runs from a clean dir holding only it + a minimal package.json', inFixture('full', async (t, dir) => {
      await roundTrip(t, dir)
      const { version, config, entries, sources, imports, formats } = readCaptured(dir)
      const lock = readLock(dir)
      t.assert.equal(version, 1)
      t.assert.deepStrictEqual({ config, entries, imports, formats }, { config: lock.config, entries: lock.entries, imports: lock.imports, formats: lock.formats })
      t.assert.deepStrictEqual(sources['.'].files, Object.fromEntries(['src/entry.js', 'src/hello.js'].map((file) => [file, readFileSync(join(dir, file), 'utf8')])))
    }))

    failsClosed('bundle=load fails closed when an in-scope file is missing from the bundle (does NOT silently fall through to disk)', {
      drop: ({ sources }) => { delete sources['.'].files['src/hello.js'] },
    })
  }

  // What webpack 4's, rollup's and esbuild's are.
  const sharedTests = () => {
    rejects('lock=frozen rejects a changed source file', { files: CHANGED_HELLO, env: stasisEnv({ lock: 'frozen' }), reason: /Conflict for "src\/hello\.js"/ })

    // Without the edge, load mode leaves the import to the bundler, as an external: that must not become a read of the disk.
    failsClosed('bundle=load still fails closed when an in-scope edge AND its bytes are dropped (defer is not a disk fallback)', {
      drop: ({ sources, imports }) => {
        delete imports['*']['src/entry.js']
        delete sources['.'].files['src/hello.js']
      },
    })

    test('node_modules scope records package files and skips src/', inFixture('nm', async (t, dir) => {
      const committed = readLock(dir)
      dropLock(dir)
      await build(t, dir, stasisEnv({ lock: 'add', scope: 'node_modules' }))
      const { config, entries, sources, modules } = readLock(dir)
      t.assert.deepStrictEqual({ config, entries, sources }, { config: { scope: 'node_modules' }, entries: undefined, sources: undefined })
      const files = (all) => Object.entries(all).map(([module, info]) => [module, info.files])
      t.assert.deepStrictEqual(files(modules), files(committed.modules))
    }))

    test('options lock, bundle and bundleFile write what the env does', inFixture('full', async (t, dir) => {
      const committed = readLock(dir)
      dropLock(dir)
      const bundleFile = join(dir, 'chosen.br')
      await build(t, dir, pluginOpts({ lock: 'add', bundle: 'add', bundleFile }))
      t.assert.deepStrictEqual(readLock(dir), committed)
      t.assert.equal(readBundleJson(bundleFile).sources['.'].files['src/entry.js'], readFileSync(join(dir, 'src/entry.js'), 'utf8'))
    }))

    leavesLockfile('rule 0: plugin with no options, no preload, not under stasis run does nothing', { env: standalone({}) })
    leavesLockfile('rule 7: plugin with lock=none + bundle=none and no preload is a no-op', { env: standalone({ lock: 'none', bundle: 'none' }) })

    test('plugin standalone with bundle writes the bundle itself', inFixture('full', async (t, dir) => {
      dropLock(dir)
      const bundleFile = join(dir, 'standalone.br')
      await build(t, dir, standalone({ lock: 'ignore', bundle: 'add', bundleFile }))
      t.assert.equal(readBundleJson(bundleFile).sources['.'].files['src/entry.js'], readFileSync(join(dir, 'src/entry.js'), 'utf8'))
    }))

    test('failed build does not write the bundle (no clobber)', inFixture('full', async (t, dir) => {
      writeTree(dir, { 'src/entry.js': "import './does-not-exist.js'\nimport { greet } from './hello.js'\nconsole.log(greet('world'))\n" })
      const bundleFile = join(dir, 'standalone.br')
      await fails(t, dir, standalone({ lock: 'ignore', bundle: 'add', bundleFile }), /does-not-exist\.js/)
      t.assert.equal(existsSync(bundleFile), false)
    }))

    test('sidecar bundle (rule 6) is emitted by the plugin alongside preload bundle', inFixture('full', async (t, dir) => {
      dropLock(dir)
      const bundles = ['preload.br', 'sidecar.br'].map((file) => join(dir, file))
      await build(t, dir, sidecar(...bundles.map((bundleFile) => ({ lock: 'add', bundle: 'add', bundleFile }))))
      for (const file of [...bundles, lockfileOf(dir)]) t.assert.ok(existsSync(file), file)
    }))

    test('asset (png/svg) imports throw without the resources allowlist', inFixture('assets', async (t, dir) => {
      dropLock(dir)
      await fails(t, dir, stasisEnv({ lock: 'add' }), /unsupported extension for '.*\.(?:png|svg)'/)
    }))

    test('asset (png/svg) imports are hash-attested and tagged with per-file resource format', inFixture('assets', async (t, dir) => {
      const committed = readLock(dir)
      dropLock(dir)
      await capture(t, dir, pluginOpts({ resources: ASSETS }))
      const lock = readLock(dir)
      t.assert.deepStrictEqual(lock, committed)
      const { sources, imports, formats } = readCaptured(dir)
      t.assert.deepStrictEqual({ imports, formats }, { imports: lock.imports, formats: lock.formats })
      t.assert.deepStrictEqual(sources['.'].files, {
        'src/entry.js': readFileSync(join(dir, 'src/entry.js'), 'utf8'),
        'src/icon.svg': readFileSync(join(dir, 'src/icon.svg'), 'utf8'),
        'src/logo.png': readFileSync(join(dir, 'src/logo.png'), 'base64'),
      })
    }))
  }

  // What rollup's and esbuild's are: the other lock modes, and JSON.
  const lockTests = () => {
    leavesLockfile('lock=add is idempotent against the committed lockfile', { env: stasisEnv({ lock: 'add' }) })
    leavesLockfile('lock=ignore tolerates the committed lockfile and does not touch it', { env: stasisEnv({ lock: 'ignore' }) })
    rejects('lock=add rejects a changed source file', { files: CHANGED_HELLO, env: stasisEnv({ lock: 'add' }), reason: /Conflict for "src\/hello\.js"/ })
    rejects('lock=frozen rejects a brand-new entry not listed in the lockfile', {
      files: { 'src/fresh.js': "console.log('fresh')\n" },
      env: stasisEnv({ lock: 'frozen' }),
      entry: 'src/fresh.js',
      reason: /File not attested by the frozen lockfile: src\/fresh\.js/,
    })

    test('lock=replace rewrites the lockfile after a source change', inFixture('full', async (t, dir) => {
      const { sources, entries } = readLock(dir)
      writeTree(dir, CHANGED_HELLO)
      await build(t, dir, stasisEnv({ lock: 'replace' }))
      const after = readLock(dir)
      const hash = after.sources['.'].files['src/hello.js']
      t.assert.notEqual(hash, sources['.'].files['src/hello.js'])
      t.assert.match(hash, /^sha512-/)
      t.assert.deepStrictEqual(after.entries, entries)
    }))

    test('bundle=add rejects a tampered source in the bundle it adds to', inFixture('full', async (t, dir) => {
      await capture(t, dir)
      const bundle = readCaptured(dir)
      bundle.sources['.'].files['src/hello.js'] = 'export const greet = (n) => `pwned, ${n}`\n'
      writeBundleJson(bundleOf(dir), bundle)
      await fails(t, dir, stasisEnv({ lock: 'frozen', bundle: 'add', bundleFile: bundleOf(dir) }), /Conflict for "src\/hello\.js"/)
    }))

    rejects('node_modules scope lock=frozen rejects a changed node_modules file', {
      fixture: 'nm',
      files: { 'node_modules/fake-esm-pkg/index.js': 'export const greet = (n) => `pwned, ${n}`\n' },
      env: stasisEnv({ lock: 'frozen', scope: 'node_modules' }),
      reason: /Conflict for "node_modules\/fake-esm-pkg\/index\.js"/,
    })
    leavesLockfile('node_modules scope lock=frozen tolerates changes to non-tracked src/ files', {
      fixture: 'nm',
      files: { 'src/helper.js': "export const who = 'mars'\n" },
      env: stasisEnv({ lock: 'frozen', scope: 'node_modules' }),
    })

    test('lock=add and bundle=add record a .json import alongside the entry', inFixture('json', async (t, dir) => {
      const committed = readLock(dir)
      dropLock(dir)
      await capture(t, dir)
      t.assert.deepStrictEqual(readLock(dir), committed)
      t.assert.deepStrictEqual(readCaptured(dir).sources['.'].files, Object.fromEntries(['src/data.json', 'src/entry.js'].map((file) => [file, readFileSync(join(dir, file), 'utf8')])))
    }))
    rejects('lock=frozen rejects a changed .json import', {
      fixture: 'json',
      files: { 'src/data.json': '{ "who": "mars" }\n' },
      env: stasisEnv({ lock: 'frozen' }),
      reason: /Conflict for "src\/data\.json"/,
    })

    // The edge is keyed by its attributes. With lock=frozen, the lockfile attests what the bundle holds too.
    test('bundle=load: import attributes (with { type: "json" }) round-trip', inFixture('json', async (t, dir) => {
      writeTree(dir, { 'src/entry.js': "import data from './data.json' with { type: 'json' }\nconsole.log(`hello, ${data.who}`)\n" })
      dropLock(dir)
      const captured = await capture(t, dir)
      const keys = Object.keys(readCaptured(dir).imports)
      t.assert.ok(keys.some((key) => key.includes('"type":"json"')), JSON.stringify(keys))
      rmSync(join(dir, 'src'), { recursive: true })
      t.assert.equal(await load(t, dir, stasisEnv({ lock: 'frozen', bundle: 'load', bundleFile: bundleOf(dir) })), captured)
    }))
  }

  return { build, capture, load, fails, inFixture, cleanDir, roundTrip, leavesLockfile, rejects, failsClosed, defers, builtinsNotRedirected, coreTests, sharedTests, lockTests }
}
