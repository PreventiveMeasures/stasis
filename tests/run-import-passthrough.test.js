// `stasis run --import <module>`: extra preloads, given to the node it spawns AFTER stasis's own loader. A preload's module
// graph evaluates before the entry and is the runner's, not the app's: exempt from capture, as the loader is. But by its
// graph, not by when it runs:
//   - a module that the app's graph reaches too is promoted into the capture, with the bytes that executed;
//   - a file executed through a require() pipeline the preload put in place (tsx's CJS '.ts' handler, a babel-register-like
//     '.js' one) never reaches the load hook, and is reconciled when the artifacts are written;
//   - under --bundle=load, an instance a preload cached is served only where its bytes are the attested ones.
//
// tsx's hooks, registered later, sit outside stasis's, which so still sees the TypeScript on disk: that is what the
// artifacts attest, as 'module-typescript', while tsx serves it as 'module'. Its support is PARTIAL, which is why the usage
// text and the README show --import with a plain instrumentation preload. Where tsx rewrites a specifier ('.js' -> '.ts', an
// alias, an extensionless one), the rewritten one is what's recorded, and as tsx finds it by the files on disk, a replay
// without them fails closed.
import assert from 'node:assert/strict'
import { before, describe, test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { readBundleJson, readJson, repoPath, writeTree } from './files.helper.js'
import { install, tamper, withInstalled } from './installed-fixture.helper.js'
import { npmFixture } from './npm-fixtures.helper.js'
import { CONCURRENCY, runCli, runCoreCli, spawnNode } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// `flags` of a `stasis run` in `cwd`: one that exits 0, and one that doesn't, `stderr` matching why. -> its output
const succeeds = async (t, cwd, flags, cli = runCli) => {
  const r = await cli(['run', ...flags.split(' ')], { cwd })
  t.assert.equal(r.status, 0, `${flags}: ${r.stderr}`)
  return r
}
const fails = async (t, cwd, flags, stderr) => {
  const r = await runCli(['run', ...flags.split(' ')], { cwd })
  t.assert.notEqual(r.status, 0, flags)
  t.assert.match(r.stderr, stderr)
  return r
}

const lockOf = (dir) => readJson(join(dir, 'stasis.lock.json'))
const filesOf = (lock) => Object.keys(lock.sources['.'].files).toSorted()
// The recorded edges whatever their conditions, which are Node's business.
const edgesOf = (lock) => Object.assign({}, ...Object.values(lock.imports ?? {}))

const withProject = (files, fn) => withTmp((t, dir) => {
  writeTree(dir, { 'package.json': { name: 'app', version: '1.0.0', private: true, type: 'module' }, ...files })
  return fn(t, dir)
})

const fixture = npmFixture('cli-run-import-tsx')
// What its entries print: Color.Green, of an enum, which only a transformer such as tsx makes runnable.
const expectedOutput = 'color:2\n'
const tampered = (source) => source.replace('color:', 'TAMPERED:')
const CONFLICT = /Conflict for "src\/hello\.ts"/

// One capture of the fixture's src/entry.ts under tsx, that the tests of it share: its output and artifacts.
const CAPTURE = '--lock=add --bundle=add --import tsx src/entry.ts'
let captured
before(async () => {
  await install(fixture, 'tsx')
  captured = await withInstalled(fixture, async (t, dir) => {
    const { stdout, stderr } = await succeeds(t, dir, CAPTURE)
    return { stdout, stderr, lock: readFileSync(join(dir, 'stasis.lock.json')), bundle: readFileSync(join(dir, 'stasis.code.br')) }
  })({ assert })
})
const withCaptured = (fn) => withInstalled(fixture, (t, dir) => {
  writeTree(dir, { 'stasis.lock.json': captured.lock, 'stasis.code.br': captured.bundle })
  return fn(t, dir)
})

describe('stasis run --import passthrough (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  test('--import tsx runs a TS entry (enum) and captures only app files, as raw on-disk bytes', withCaptured(async (t, tmp) => {
    t.assert.equal(captured.stdout, expectedOutput)
    t.assert.match(captured.stderr, /import: \[ 'tsx' \]/)

    const lock = lockOf(tmp)
    t.assert.deepStrictEqual(lock.entries, ['src/entry.ts'])
    t.assert.deepStrictEqual(filesOf(lock), ['src/entry.ts', 'src/hello.ts'])
    t.assert.equal(Object.keys(lock.modules ?? {}).length, 0, 'the preload graph must not be captured')
    // As on disk, not the 'module' that tsx serves.
    t.assert.equal(lock.formats['src/entry.ts'], 'module-typescript')
    t.assert.equal(lock.formats['src/hello.ts'], 'module-typescript')
    t.assert.equal(edgesOf(lock)['src/entry.ts']?.['./hello.ts'], 'src/hello.ts')

    const bundle = readBundleJson(join(tmp, 'stasis.code.br'))
    t.assert.match(bundle.sources['.'].files['src/hello.ts'], /export enum Color/) // not transpiled
    t.assert.equal(Object.keys(bundle.modules ?? {}).length, 0)

    await succeeds(t, tmp, CAPTURE)
    t.assert.deepStrictEqual(readFileSync(join(tmp, 'stasis.lock.json')), captured.lock, 'the same capture again changes nothing')
    t.assert.deepStrictEqual(readFileSync(join(tmp, 'stasis.code.br')), captured.bundle)
  }))

  test('frozen replay passes under tsx; a disk tamper is rejected', withCaptured(async (t, tmp) => {
    const flags = '--lock=frozen --bundle=frozen --import tsx src/entry.ts'
    t.assert.equal((await succeeds(t, tmp, flags)).stdout, expectedOutput)
    tamper(join(tmp, 'src/hello.ts'), tampered)
    await fails(t, tmp, flags, CONFLICT)
  }))

  test('bundle=load with tsx serves the attested raw TS over a tampered disk', withCaptured(async (t, tmp) => {
    tamper(join(tmp, 'src/hello.ts'), tampered)
    const { stdout } = await succeeds(t, tmp, '--lock=frozen --bundle=load --import tsx src/entry.ts')
    t.assert.equal(stdout, expectedOutput, 'the bundle bytes must win over disk')
  }))

  test('bundle=load without tsx fails closed on the non-erasable syntax', withCaptured(async (t, tmp) => {
    // The bundle serves the TypeScript as on disk, not what tsx made of it: Node's own type stripping gets the enum.
    await fails(t, tmp, '--lock=frozen --bundle=load src/entry.ts', /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/)
  }))

  test('an extensionless specifier round-trips through tsx\'s resolver rewrite', withInstalled(fixture, async (t, tmp) => {
    // tsx asks stasis's inner hook for './hello.ts', so that's what is recorded; at the replay it tries its candidates for
    // './hello' again, and the recorded one resolves.
    const cap = await succeeds(t, tmp, '--lock=add --bundle=add --import tsx src/entry-extensionless.ts')
    t.assert.equal(cap.stdout, expectedOutput)
    t.assert.equal(edgesOf(lockOf(tmp))['src/entry-extensionless.ts']?.['./hello.ts'], 'src/hello.ts', 'the recorded specifier is the resolver-rewritten one')

    const replay = await succeeds(t, tmp, '--lock=frozen --bundle=load --import tsx src/entry-extensionless.ts')
    t.assert.equal(replay.stdout, expectedOutput)
  }))

  test('a non-transforming relative preload evaluates but stays out of the capture', withInstalled(fixture, async (t, tmp) => {
    const r = await succeeds(t, tmp, '--lock=add --import ./local-preload/index.mjs --import tsx src/entry.ts')
    t.assert.equal(r.stdout, expectedOutput)
    t.assert.match(r.stderr, /\[local-preload\] loaded/)
    t.assert.match(r.stderr, /import: \[ '\.\/local-preload\/index\.mjs', 'tsx' \]/)

    const lock = lockOf(tmp)
    t.assert.deepStrictEqual(filesOf(lock), ['src/entry.ts', 'src/hello.ts'], 'neither preload may enter the workspace bucket')
    t.assert.equal(Object.keys(lock.modules ?? {}).length, 0)
  }))

  test('--import with an empty value is a usage error', async (t) => {
    const r = await runCli(['run', '--lock=add', '--import=', 'a.js'])
    t.assert.equal(r.status, 1)
    t.assert.match(r.stderr, /--import requires a module specifier/)
  })

  // tsx compiles these by its own require.extensions handler, which reads them without the load hook.
  test('CJS-flavored TS: hook-bypassing tsx requires are still attested and frozen-verified', withInstalled(fixture, async (t, tmp) => {
    tamper(join(tmp, 'package.json'), (pkg) => JSON.stringify({ ...JSON.parse(pkg), type: 'commonjs' }))
    t.assert.equal((await succeeds(t, tmp, CAPTURE)).stdout, expectedOutput)

    const lock = lockOf(tmp)
    t.assert.deepStrictEqual(filesOf(lock), ['src/entry.ts', 'src/hello.ts'], 'a require() executed through the transplanted .ts pipeline must not escape the capture')
    t.assert.equal(lock.formats['src/entry.ts'], 'commonjs-typescript')
    t.assert.equal(lock.formats['src/hello.ts'], 'commonjs-typescript')
    t.assert.equal(edgesOf(lock)['src/entry.ts']?.['./hello.ts'], 'src/hello.ts')

    const flags = '--lock=frozen --bundle=frozen --import tsx src/entry.ts'
    await succeeds(t, tmp, flags)
    tamper(join(tmp, 'src/hello.ts'), tampered)
    await fails(t, tmp, flags, CONFLICT)

    // From the bundle, the resolve hook has the files take Node's translator, and so the load hook: the attested bytes win.
    const replay = await succeeds(t, tmp, '--lock=frozen --bundle=load --import tsx src/entry.ts')
    t.assert.equal(replay.stdout, expectedOutput)
  }))

  test('a no-`type` package attests the on-disk -typescript format, not tsx\'s post-erasure view', withInstalled(fixture, async (t, tmp) => {
    tamper(join(tmp, 'package.json'), (pkg) => JSON.stringify({ ...JSON.parse(pkg), type: undefined }))
    await succeeds(t, tmp, '--lock=add --import tsx src/entry.ts')
    // tsx takes such a .ts for CommonJS, and says 'commonjs' of it: never to be attested as plain JS.
    const { formats } = lockOf(tmp)
    t.assert.equal(formats['src/entry.ts'], 'commonjs-typescript')
    t.assert.equal(formats['src/hello.ts'], 'commonjs-typescript')

    // Node, by its syntax, takes it for ESM: without tsx, that is a loud format flip, not attested anew.
    await fails(t, tmp, '--lock=add src/entry.ts', /format flip for src\/entry\.ts: lockfile attests 'commonjs-typescript', observed 'module-typescript'/)
  }))

  // Cached, it never reaches the load hook again when the app imports it: unless promoted, with its own imports, the
  // artifacts would have an edge to a file that no frozen replay verifies.
  test('a module shared by the preload and the app is promoted into the capture, transitively', withProject({
    'preload.mjs': "import './src/shared.mjs'\n",
    'src/shared.mjs': "import { d } from './dep.mjs'\nexport const v = `CLEAN:${d}`\n",
    'src/dep.mjs': "export const d = 'D'\n",
    'src/entry.mjs': "import { v } from './shared.mjs'\nconsole.log('entry sees:', v)\n",
  }, async (t, tmp) => {
    const cap = await succeeds(t, tmp, '--lock=add --bundle=add --import ./preload.mjs src/entry.mjs')
    t.assert.equal(cap.stdout, 'entry sees: CLEAN:D\n')

    const lock = lockOf(tmp)
    t.assert.deepStrictEqual(filesOf(lock), ['src/dep.mjs', 'src/entry.mjs', 'src/shared.mjs'], 'the shared module and its own imports, but not the preload')
    t.assert.equal(edgesOf(lock)['src/shared.mjs']?.['./dep.mjs'], 'src/dep.mjs', 'promoted edges replay transitively')

    const flags = '--lock=frozen --bundle=frozen --import ./preload.mjs src/entry.mjs'
    await succeeds(t, tmp, flags)
    writeTree(tmp, { 'src/shared.mjs': "import { d } from './dep.mjs'\nexport const v = `TAMPERED:${d}`\n" })
    const rejected = await fails(t, tmp, flags, /Conflict for "src\/shared\.mjs"/)
    t.assert.doesNotMatch(rejected.stdout, /TAMPERED/, 'promotion must reject the tamper BEFORE the entry runs it')
  }))

  test('bundle=load refuses a preload-cached module whose disk bytes diverge from the bundle', withProject({
    'preload.mjs': "import './src/shared.mjs'\n",
    'src/shared.mjs': "export const v = 'CLEAN'\n",
    'src/entry.mjs': "import { v } from './shared.mjs'\nconsole.log('entry sees:', v)\n",
  }, async (t, tmp) => {
    await succeeds(t, tmp, '--lock=ignore --bundle=replace --import ./preload.mjs src/entry.mjs')

    const load = '--lock=ignore --bundle=load --import ./preload.mjs src/entry.mjs'
    t.assert.equal((await succeeds(t, tmp, load)).stdout, 'entry sees: CLEAN\n', 'the cached instance IS the attested content')

    // Executed by the preload before the entry, it would shadow the attested bytes.
    writeTree(tmp, { 'src/shared.mjs': "export const v = 'TAMPERED'\n" })
    const poisoned = await fails(t, tmp, load, /a preload already executed it from disk, with other bytes/)
    t.assert.doesNotMatch(poisoned.stdout, /TAMPERED/)

    const noPreload = await succeeds(t, tmp, '--lock=ignore --bundle=load src/entry.mjs')
    t.assert.equal(noPreload.stdout, 'entry sees: CLEAN\n', 'without the preload, what is on disk does not matter')
  }))

  test('a deferred dynamic import from the preload stays out of the capture', withProject({
    // After the entry started: were the exemption by time, what's captured would depend on it.
    'pre.mjs': "setTimeout(() => import('./toolchain-helper.mjs'), 30)\n",
    'toolchain-helper.mjs': "console.error('[helper] loaded')\n",
    'src/entry.mjs': "console.log('entry ran')\nawait new Promise((r) => setTimeout(r, 150))\n",
  }, async (t, tmp) => {
    const r = await succeeds(t, tmp, '--lock=add --import ./pre.mjs src/entry.mjs')
    t.assert.match(r.stderr, /\[helper\] loaded/, 'the deferred import must still evaluate')
    const lock = lockOf(tmp)
    t.assert.deepStrictEqual(filesOf(lock), ['src/entry.mjs'])
    t.assert.deepStrictEqual(edgesOf(lock), {}, 'no infra edges may be recorded')
  }))

  test('an eval entry under the loader still fails closed in capture mode', withProject({ 'dep.mjs': "console.log('dep ran')\n" }, async (t, tmp) => {
    // Its imports come from an [eval] parent, not to be taken for the runner's: a `node -e` child, under --child-process,
    // would execute unobserved.
    const loader = pathToFileURL(repoPath('stasis-core/src/loader.js')).href
    const env = { EXODUS_STASIS_LOCK: 'add', EXODUS_STASIS_SCOPE: 'full', EXODUS_STASIS_BUNDLE: 'none' }
    const r = await spawnNode(['--import', loader, '-e', "await import('./dep.mjs')"], { cwd: tmp, env })
    t.assert.notEqual(r.status, 0)
    t.assert.match(r.stderr, /assert\.ok\(state\)/)
    t.assert.doesNotMatch(r.stdout, /dep ran/)
    t.assert.equal(existsSync(join(tmp, 'stasis.lock.json')), false, 'no artifact may be written')
  }))

  // As babel-register does: the handler loads the files itself, and the load hook never sees them.
  test('a transplanted .js require pipeline is reconciled in capture and refused under bundle=load', withProject({
    'package.json': { name: 'transplant', version: '1.0.0', private: true, type: 'commonjs' },
    'transplant.mjs': `
      import Module from 'node:module'
      import { readFileSync } from 'node:fs'
      Module._extensions['.js'] = (mod, filename) => { mod._compile(readFileSync(filename, 'utf8'), filename) }
    `,
    'src/entry.js': "const { v } = require('./dep.js')\nconsole.log('entry sees:', v)\n",
    'src/dep.js': "module.exports = { v: 'CLEAN' }\n",
  }, async (t, tmp) => {
    const cap = await succeeds(t, tmp, '--lock=add --bundle=add --import ./transplant.mjs src/entry.js')
    t.assert.equal(cap.stdout, 'entry sees: CLEAN\n')
    t.assert.deepStrictEqual(filesOf(lockOf(tmp)), ['src/dep.js', 'src/entry.js'])

    writeTree(tmp, { 'src/dep.js': "module.exports = { v: 'TAMPERED' }\n" })
    await fails(t, tmp, '--lock=frozen --bundle=frozen --import ./transplant.mjs src/entry.js', /Conflict for "src\/dep\.js"/)

    // Which of the two sound outcomes depends on the Node minor: where the require goes through the hooks (24.14), the
    // attested bytes win; where it goes by require.extensions (24.19+), the handler reads the disk, and the run is refused.
    const replay = await runCli(['run', '--lock=frozen', '--bundle=load', '--import', './transplant.mjs', 'src/entry.js'], { cwd: tmp })
    if (replay.status === 0) {
      t.assert.equal(replay.stdout, 'entry sees: CLEAN\n', 'an exit-0 replay must have served the attested bytes')
    } else {
      t.assert.match(replay.stderr, /bypassing the attested bundle/)
      t.assert.doesNotMatch(replay.stdout, /TAMPERED/)
    }
  }))

  test('a wrapper preload importing the entry itself still yields a correct capture', withProject({
    'wrapper.mjs': "import './src/entry.mjs'\n",
    'src/entry.mjs': "import { v } from './dep.mjs'\nconsole.log('entry sees:', v)\n",
    'src/dep.mjs': "export const v = 'CLEAN'\n",
  }, async (t, tmp) => {
    await succeeds(t, tmp, '--lock=add --import ./wrapper.mjs src/entry.mjs')
    const lock = lockOf(tmp)
    t.assert.deepStrictEqual(lock.entries, ['src/entry.mjs'], 'the promoted module is attested as the ENTRY, not misfiled')
    t.assert.deepStrictEqual(filesOf(lock), ['src/dep.mjs', 'src/entry.mjs'])
    t.assert.equal(edgesOf(lock)['src/entry.mjs']?.['./dep.mjs'], 'src/dep.mjs')
  }))

  test('--mock warns about --import preloads and still runs a non-transforming one', withProject({
    'pre.mjs': "console.error('[pre] loaded')\n",
    'src/entry.mjs': "console.log('entry ran')\n",
  }, async (t, tmp) => {
    const r = await succeeds(t, tmp, '--lock=add --mock --import ./pre.mjs src/entry.mjs')
    t.assert.match(r.stderr, /--import preloads run under --mock's side-effect denials/)
    t.assert.match(r.stderr, /\[pre\] loaded/)
    t.assert.deepStrictEqual(filesOf(lockOf(tmp)), ['src/entry.mjs'])
  }))

  // The nodenext convention: './util.js' for util.ts.
  test("'.js'-suffixed TS imports work on disk; a source-less bundle replay fails closed", withProject({
    'src/entry.ts': "import { Color, greet } from './util.js'\nconst c: Color = Color.Green\nconsole.log(greet(c))\n",
    'src/util.ts': 'export enum Color { Red = 1, Green = 2 }\nexport const greet = (c: Color): string => `color:${c}`\n',
  }, async (t, tmp) => {
    mkdirSync(join(tmp, 'node_modules'))
    symlinkSync(join(fixture, 'node_modules', 'tsx'), join(tmp, 'node_modules', 'tsx'))

    t.assert.equal((await succeeds(t, tmp, CAPTURE)).stdout, expectedOutput)
    t.assert.equal(edgesOf(lockOf(tmp))['src/entry.ts']?.['./util.ts'], 'src/util.ts', "the recorded edge keys tsx's rewritten './util.ts', not the source's './util.js'")

    const load = '--lock=frozen --bundle=load --import tsx src/entry.ts'
    t.assert.equal((await succeeds(t, tmp, load)).stdout, expectedOutput)

    rmSync(join(tmp, 'src'), { recursive: true })
    await fails(t, tmp, load, /Cannot find module '\.\/util/)
  }))

  test('the stasis-core CLI forwards --import with the same promotion semantics', withProject({
    'preload.mjs': "import './src/shared.mjs'\n",
    'src/shared.mjs': "export const v = 'CLEAN'\n",
    'src/entry.mjs': "import { v } from './shared.mjs'\nconsole.log('entry sees:', v)\n",
  }, async (t, tmp) => {
    const r = await succeeds(t, tmp, '--lock=add --import ./preload.mjs src/entry.mjs', runCoreCli)
    t.assert.match(r.stderr, /import: \[ '\.\/preload\.mjs' \]/)
    t.assert.deepStrictEqual(filesOf(lockOf(tmp)), ['src/entry.mjs', 'src/shared.mjs'])
  }))
})
