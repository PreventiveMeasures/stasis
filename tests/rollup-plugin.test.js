// StasisRollup beside other plugins in the same build, in-process: rollup.test.js's builds take none of a test's own.
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { rollup } from 'rollup'

import { State } from '@exodus/stasis-core/state'
import { StasisRollup } from '@exodus/stasis-plugins/rollup'

import { readBundleJson, writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'

// A test body `fn(t, …)` in a project of `files`, with the State `options`: capture() and load() build it with
// StasisRollup, writing the bundle `file` or loading it, and `siblings`, the plugins after it -> { code, cache }, the code
// of each chunk. bundled() is what a capture wrote.
const inProject = (files, fn, options) => withTmp((t, tmp) => {
  const dir = join(tmp, 'app')
  writeTree(dir, { 'package.json': { name: 'fx', version: '0.0.0', type: 'module' }, 'pnpm-workspace.yaml': '', ...files })
  const build = (bundle) => async ({ input = 'entry.js', file = 's.br', siblings = [], cache } = {}) => {
    const plugin = new StasisRollup(new State(dir, { lock: 'none', bundle, bundleFile: join(dir, file), ...options }))
    const built = await rollup({ input: join(dir, input), plugins: [plugin, ...siblings], cache, logLevel: 'silent' })
    try {
      const { output } = await built.generate({ format: 'es' })
      return { code: output.map((chunk) => chunk.code), cache: built.cache }
    } finally {
      await built.close()
    }
  }
  return fn(t, { dir, capture: build('add'), load: build('load'), bundled: (file = 's.br') => readBundleJson(join(dir, file)) })
})

const HELLO = { 'entry.js': "import { h } from './hello.js'\nexport const v = h\n", 'hello.js': 'export const h = 1\n' }
const ICON = { 'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n' }
const svgLoader = { name: 'svg', load: (id) => (id.endsWith('.svg') ? `export default ${JSON.stringify(readFileSync(id, 'utf8'))}` : null) }

// The id isn't a file's, but the file's bytes go into the build: skipping it would hide an input from verification.
test('capture refuses a query-suffixed module id instead of silently under-attesting', inProject({
  'entry.js': "import icon from './icon.svg'\nexport default icon\n",
  ...ICON,
}, async (t, { dir, capture }) => {
  const queryLoader = {
    name: 'query',
    resolveId: (source, importer) => (source.endsWith('.svg') && importer ? `${join(dir, 'icon.svg')}?url` : null),
    load: (id) => (id.endsWith('.svg?url') ? `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}` : null),
  }
  await t.assert.rejects(capture({ siblings: [queryLoader] }), /StasisRollup: can't attest suffixed module id/)
}, { resources: ['svg'] }))

// Of a module in a previous build's cache, rollup calls neither resolveId nor load.
test('a warm rollup cache is stripped: capture still records edges (and warns)', inProject(HELLO, async (t, { capture, bundled }) => {
  const { cache } = await capture()
  const warn = t.mock.method(console, 'warn', () => {})
  await capture({ cache, file: 'warm.br' })
  t.assert.equal(warn.mock.callCount(), 1)
  t.assert.match(warn.mock.calls[0].arguments[0], /StasisRollup: ignoring the `cache` option/)
  t.assert.deepStrictEqual(bundled('warm.br').imports, { '*': { 'entry.js': { './hello.js': 'hello.js' } } })
  t.assert.deepStrictEqual(bundled('warm.br'), bundled())
}))

// rollup takes a resolve() without an importer for an entry's.
test("a sibling's bare this.resolve() probe neither widens capture entries nor aborts load", inProject(HELLO, async (t, { dir, capture, load, bundled }) => {
  const siblings = [{ name: 'prober', async buildStart() { await this.resolve(join(dir, 'hello.js')) } }]
  const { code } = await capture({ siblings })
  t.assert.deepStrictEqual(bundled().entries, ['entry.js'])
  t.assert.deepStrictEqual((await load({ siblings })).code, code)
}))

test('load mode defers a sibling resolve(spec, undefined, { isEntry: false }) instead of crashing', inProject(HELLO, async (t, { capture, load }) => {
  await capture()
  let probed = 'unset'
  await load({ siblings: [{ name: 'prober', async buildStart() { probed = await this.resolve('some-bare-specifier', undefined, { isEntry: false }) } }] })
  t.assert.equal(probed, null)
}))

test('a resource entry is refused loudly (StasisEsbuild parity), not silently left out of entries', inProject(ICON, async (t, { capture }) => {
  await t.assert.rejects(capture({ input: 'icon.svg', siblings: [svgLoader] }), /a resource can't be an entry/)
}, { resources: ['svg'] }))

test("an emitFile'd chunk (relative id + importer) round-trips capture -> load", inProject({
  'entry.js': 'export const v = 1\n',
  'worker.js': 'export const w = 2\n',
}, async (t, { dir, capture, load, bundled }) => {
  const siblings = [{ name: 'emitter', buildStart() { this.emitFile({ type: 'chunk', id: './worker.js', importer: join(dir, 'entry.js') }) } }]
  const { code } = await capture({ siblings })
  t.assert.deepStrictEqual(bundled().entries.toSorted(), ['entry.js', 'worker.js'])
  t.assert.deepStrictEqual((await load({ siblings })).code, code)
}))

// The bundle attests the edge to the icon too, but has only the package's bytes to serve.
test('node_modules scope: nm files serve from the bundle while a workspace resource stays on disk', inProject({
  'entry.js': "import icon from './icon.svg'\nimport { d } from 'dep'\nexport const v = icon + d\n",
  ...ICON,
  'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', main: 'index.js' },
  'node_modules/dep/index.js': 'export const d = 2\n',
}, async (t, { dir, capture, load }) => {
  const resolver = { name: 'resolver', resolveId: (source, importer) => (source === 'dep' && importer ? join(dir, 'node_modules/dep/index.js') : null) }
  const siblings = [resolver, svgLoader]
  const { code } = await capture({ siblings })
  t.assert.deepStrictEqual((await load({ siblings })).code, code)
}, { scope: 'node_modules', resources: ['svg'] }))

test('an import that resolves outside the project root is refused with a contextual error', inProject({
  'entry.js': "import { o } from '../outside.js'\nexport const v = o\n",
  '../outside.js': 'export const o = 1\n',
}, async (t, { capture }) => {
  await t.assert.rejects(capture(), /resolves outside the project root and can't be attested: .*outside\.js/)
}))

test('the esbuild-style second constructor argument is refused, not silently ignored', (t) => {
  t.assert.throws(() => new StasisRollup({ lock: 'none', bundle: 'none' }, { transform: () => {} }), /StasisRollup takes a single options argument/)
})
