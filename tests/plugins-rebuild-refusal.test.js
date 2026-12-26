// A watch or dev-server rebuild is refused in capture mode by every bundler plugin: each captures a file once, by its path,
// so a rebuild of changed bytes would emit those while the bundle and lockfile attest the old ones. Each refuses at the
// first sign of one: esbuild's and rollup's at the second build start of an instance, metro's at the second
// serialization, and webpack's at watchRun, before the first build (webpack-defer-write.test.js). Load mode serves the
// same attested bytes to any number of builds, and refuses none.
//
// The plugins are driven with stubs of what their bundlers call.

import { test } from 'node:test'
import { join } from 'node:path'

import { State } from '@exodus/stasis-core/state'
import { StasisEsbuild } from '@exodus/stasis-plugins/esbuild'
import { StasisMetro } from '@exodus/stasis-plugins/metro'
import { StasisRollup } from '@exodus/stasis-plugins/rollup'

import { writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'

// A test body `fn(t, dir, options)` in a project, the cwd a plugin outside `stasis run` takes for its root, with the options
// it captures by there.
const inProject = (fn) => withTmp((t, dir) => {
  writeTree(dir, { 'package.json': { name: 'fx', version: '0.0.0' } })
  t.mock.method(process, 'cwd', () => dir)
  return fn(t, dir, { lock: 'none', bundle: 'add', bundleFile: join(dir, 'sources.br') })
})

// A State that loads the (empty) bundle written by one of `options`.
const loadState = (dir, options) => {
  new State(dir, options).write()
  return new State(dir, { ...options, bundle: 'load' })
}

// What esbuild does once per build or context: setup(), collecting the callbacks. A rebuild fires those again.
const setup = (plugin) => {
  const callbacks = { onStart: [], onEnd: [], onResolve: [], onLoad: [] }
  plugin.setup({
    onStart: (fn) => callbacks.onStart.push(fn),
    onEnd: (fn) => callbacks.onEnd.push(fn),
    onResolve: (_, fn) => callbacks.onResolve.push(fn),
    onLoad: (_, fn) => callbacks.onLoad.push(fn),
  })
  return callbacks
}
const ESBUILD_REFUSAL = { errors: [{ text: 'StasisEsbuild: watch/rebuild is not supported for capture -- run a one-shot build' }] }

test('esbuild: the second build start is refused in capture mode (watch/rebuild)', inProject((t, dir, options) => {
  const { onStart } = setup(new StasisEsbuild(options))
  t.assert.equal(onStart.length, 1)
  t.assert.equal(onStart[0](), undefined, 'the first build start proceeds')
  t.assert.deepStrictEqual(onStart[0](), ESBUILD_REFUSAL)
}))

test('esbuild: a fresh setup() on the same instance still refuses (instance reuse across builds)', inProject((t, dir, options) => {
  const plugin = new StasisEsbuild(options)
  t.assert.equal(setup(plugin).onStart[0](), undefined, 'the first build proceeds')
  t.assert.deepStrictEqual(setup(plugin).onStart[0](), ESBUILD_REFUSAL)
}))

test('esbuild: load mode registers no rebuild guard', inProject((t, dir, options) => {
  const { onStart, onResolve } = setup(new StasisEsbuild(loadState(dir, options)))
  t.assert.equal(onStart.length, 0)
  t.assert.ok(onResolve.length > 0, 'its load-mode hooks are registered')
}))

test('rollup: the second build start is refused in capture mode (watch/rebuild)', inProject((t, dir, options) => {
  const plugin = new StasisRollup(options)
  t.assert.doesNotThrow(() => plugin.buildStart(), 'the first build start proceeds')
  t.assert.throws(() => plugin.buildStart(), { message: 'StasisRollup: watch/rebuild is not supported for capture -- run a one-shot build' })
}))

test('rollup: load mode registers no rebuild guard', inProject((t, dir, options) => {
  const plugin = new StasisRollup(loadState(dir, options))
  t.assert.equal(plugin.buildStart, undefined)
  t.assert.equal(typeof plugin.resolveId, 'function', 'its load-mode hooks are registered')
}))

test('rollup: an inert plugin exposes no hooks at all', inProject((t) => {
  const plugin = new StasisRollup({ lock: 'none', bundle: 'none' })
  t.assert.equal(plugin.name, 'stasis')
  // Rollup calls a hook the class has as it does one the instance has.
  for (const hook of ['options', 'buildStart', 'resolveId', 'load', 'buildEnd']) t.assert.equal(plugin[hook], undefined, hook)
}))

test('metro: the second serialization is refused in capture mode (dev-server rebuild)', inProject((t, dir, options) => {
  const base = t.mock.fn(() => '// bundle output')
  // Metro transforms in worker processes, so a capture requires childProcess.
  const serialize = new StasisMetro({ ...options, childProcess: true }).customSerializer(base)
  const graph = { dependencies: new Map(), entryPoints: new Set() }

  t.assert.equal(serialize('/app/entry.js', [], graph, {}), '// bundle output')
  t.assert.throws(
    () => serialize('/app/entry.js', [], graph, {}),
    /StasisMetro: watch\/dev-server rebuilds are not supported for capture -- use a one-shot `metro build`/
  )
  t.assert.equal(base.mock.callCount(), 1, 'the refusal comes before any output')
}))
