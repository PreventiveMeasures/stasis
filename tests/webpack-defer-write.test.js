// When StasisWebpack writes a bundle of its own. webpack fires `done` once per child compiler, so a plugin instance shared
// by a MultiCompiler's N targets would compress the whole, growing bundle N times: that write alone is deferred, to one
// at the process's exit. A lone compiler's is made on `done`, before run() resolves.
//
// The compilers are fakes with the hooks the plugin taps.

import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { State } from '@exodus/stasis-core/state'
import { StasisWebpack } from '@exodus/stasis-plugins/webpack'

import { readBundleJson, writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'

const hook = () => {
  const taps = []
  return { tap: (_name, fn) => taps.push(fn), call: (...args) => { for (const fn of taps) fn(...args) } }
}

const fakeCompiler = (plugin) => {
  const factory = { hooks: { beforeResolve: hook(), afterResolve: hook() } }
  const hooks = { normalModuleFactory: hook(), watchRun: hook(), done: hook() }
  plugin.apply({ hooks, inputFileSystem: {} })
  hooks.normalModuleFactory.call(factory)
  // An entry module has no issuer.
  const resolveEntry = (path) => factory.hooks.afterResolve.call({ createData: { resourceResolveData: { path }, rawRequest: path }, dependencies: [], contextInfo: {} })
  return { hooks, resolveEntry }
}

// A test body `fn(t, …)` of a plugin with no preload, writing `bundleFile`, applied to as many compilers as `targets`:
// - done(): ends the build of each;
// - exiting(event): runs what the plugin listens to the process's `beforeExit` or `exit` by, which are kept from the
//   process, as emitting the real ones disturbs node:test;
// - write: the mock over State's write().
const withPlugin = (targets, fn) => withTmp((t, dir) => {
  writeTree(dir, { 'package.json': { name: 'fx', version: '0.0.0' } })
  const bundleFile = join(dir, 'sources.br')
  const write = t.mock.method(State.prototype, 'write')
  const listeners = { beforeExit: [], exit: [] }
  const { on } = process
  t.mock.method(process, 'on', function (event, listener) {
    if (!Object.hasOwn(listeners, event)) return on.call(this, event, listener)
    listeners[event].push(listener)
    return this
  })
  t.mock.method(process, 'cwd', () => dir)

  const plugin = new StasisWebpack({ lock: 'none', bundle: 'add', bundleFile })
  const compilers = Array.from({ length: targets }, () => fakeCompiler(plugin))
  return fn(t, {
    dir,
    bundleFile,
    write,
    compilers,
    done: ({ failed = false } = {}) => { for (const { hooks } of compilers) hooks.done.call({ hasErrors: () => failed }) },
    exiting: (event) => { for (const listener of listeners[event]) listener() },
  })
})

test('single compiler one-shot: writes immediately on `done` (not deferred)', withPlugin(1, (t, { bundleFile, write, done, exiting }) => {
  done()
  t.assert.equal(write.mock.callCount(), 1)
  t.assert.ok(existsSync(bundleFile))

  exiting('beforeExit')
  t.assert.equal(write.mock.callCount(), 1, 'nothing is left to write at exit')
}))

test('multi-compiler one-shot: N child `done`s coalesce into ONE deferred write at exit', withPlugin(4, (t, { bundleFile, write, done, exiting }) => {
  done()
  t.assert.equal(write.mock.callCount(), 0)
  t.assert.ok(!existsSync(bundleFile))

  exiting('beforeExit')
  t.assert.equal(write.mock.callCount(), 1)
  t.assert.ok(existsSync(bundleFile))

  exiting('beforeExit')
  t.assert.equal(write.mock.callCount(), 1, 'nothing changed since')
}))

// As where process.exit() is called.
test('multi-compiler one-shot: the `exit` backstop flushes when beforeExit never fires', withPlugin(2, (t, { bundleFile, write, done, exiting }) => {
  done()
  t.assert.equal(write.mock.callCount(), 0)
  exiting('exit')
  t.assert.equal(write.mock.callCount(), 1)
  t.assert.ok(existsSync(bundleFile))
}))

test('deferred write that throws on beforeExit is retried by the exit backstop (not lost)', withPlugin(2, (t, { bundleFile, write, done, exiting }) => {
  write.mock.mockImplementationOnce(() => { throw new Error('simulated write failure') })
  done()
  t.assert.throws(() => exiting('beforeExit'), /simulated write failure/)
  t.assert.ok(!existsSync(bundleFile))

  exiting('exit')
  t.assert.equal(write.mock.callCount(), 2)
  t.assert.ok(existsSync(bundleFile))
}))

// Why capture refuses one: see plugins-rebuild-refusal.test.js.
test('watch mode: capture refuses at watchRun, before anything is written', withPlugin(1, (t, { bundleFile, write, compilers, exiting }) => {
  t.assert.throws(() => compilers[0].hooks.watchRun.call({}), /StasisWebpack: watch mode is not supported for capture/)
  exiting('beforeExit')
  exiting('exit')
  t.assert.equal(write.mock.callCount(), 0)
  t.assert.ok(!existsSync(bundleFile))
}))

test('failed build schedules no deferred write', withPlugin(2, (t, { bundleFile, write, done, exiting }) => {
  done({ failed: true })
  exiting('beforeExit')
  exiting('exit')
  t.assert.equal(write.mock.callCount(), 0)
  t.assert.ok(!existsSync(bundleFile))
}))

test('the deferred multi-compiler write produces the correct final bundle bytes', withPlugin(2, (t, { dir, bundleFile, compilers, done, exiting }) => {
  const files = { 'entry.js': 'export const answer = 42\n' }
  writeTree(dir, files)
  compilers[0].resolveEntry(join(dir, 'entry.js'))
  done()
  exiting('beforeExit')
  const { version, config, entries, sources } = readBundleJson(bundleFile)
  t.assert.deepStrictEqual({ version, scope: config.scope, entries, files: sources['.'].files }, { version: 1, scope: 'full', entries: ['entry.js'], files })
}))
