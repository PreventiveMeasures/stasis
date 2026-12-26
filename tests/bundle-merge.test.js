import { test } from 'node:test'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'

// A nested object as the nested Maps a Bundle and a Lockfile hold their formats and imports in.
const mapped = (value) => (typeof value === 'object' ? new Map(Object.entries(value).map(([key, inner]) => [key, mapped(inner)])) : value)

const APP = { name: 'app', version: '1.0.0' }

// The app's `files` (path -> text), each an entry and an ES module unless given otherwise, beside the packages `modules`.
const bundleOf = (files, { scope = 'full', entries = Object.keys(files), modules = {}, formats, imports = {}, reason } = {}) => new Bundle({
  config: { scope },
  entries: new Set(entries),
  modules: new Map(Object.entries({ ...(Object.keys(files).length > 0 && { '.': { ...APP, files } }), ...modules })),
  formats: mapped({ ...Object.fromEntries(Object.keys(files).map((file) => [file, 'module'])), ...formats }),
  imports: mapped(imports),
  reason,
})
const jsonOf = (artifact) => JSON.parse(artifact.serialize())

// --- Bundle.merge ---

test('Bundle.merge unions entries, files, formats, and imports', (t) => {
  const edge = { './shared.js': 'src/shared.js' }
  const a = bundleOf({ 'src/a.js': 'A', 'src/shared.js': 'S' }, { entries: ['src/a.js'], imports: { '*': { 'src/a.js': edge } } })
  const b = bundleOf({ 'src/b.js': 'B', 'src/shared.js': 'S' }, { entries: ['src/b.js'], imports: { '*': { 'src/b.js': edge } } })
  const before = [a, b].map((bundle) => bundle.serialize())
  const merged = a.merge(b)
  t.assert.deepStrictEqual([a, b].map((bundle) => bundle.serialize()), before, 'neither input is mutated')
  t.assert.deepStrictEqual(jsonOf(merged), {
    version: Bundle.VERSION,
    config: { scope: 'full' },
    entries: ['src/a.js', 'src/b.js'],
    formats: { 'src/a.js': 'module', 'src/b.js': 'module', 'src/shared.js': 'module' },
    imports: { '*': { 'src/a.js': edge, 'src/b.js': edge } },
    sources: { '.': { ...APP, files: { 'src/a.js': 'A', 'src/b.js': 'B', 'src/shared.js': 'S' } } },
    modules: {},
  })
  t.assert.deepStrictEqual(jsonOf(Bundle.parse(merged.serialize())), jsonOf(merged))
})

test('Bundle.merge unions node_modules buckets alongside the workspace bucket', (t) => {
  const dep = { name: 'dep', version: '2.0.0', ecosystem: 'npm', files: { 'index.js': 'D' } }
  const other = { name: 'other', version: '3.1.0', ecosystem: 'npm', files: { 'i.js': 'O' } }
  const merged = bundleOf({ 'src/a.js': 'A' }, { modules: { 'node_modules/dep': dep }, formats: { 'node_modules/dep/index.js': 'commonjs' } })
    .merge(bundleOf({ 'src/b.js': 'B' }, { modules: { 'node_modules/other': other }, formats: { 'node_modules/other/i.js': 'commonjs' } }))
  t.assert.deepStrictEqual([...merged.modules.keys()].toSorted(), ['.', 'node_modules/dep', 'node_modules/other'])
  t.assert.deepStrictEqual(jsonOf(merged).modules, { 'node_modules/dep': dep, 'node_modules/other': other })
})

test('Bundle.merge is a no-op for a re-added identical file', (t) => {
  const a = bundleOf({ 'src/a.js': 'A' })
  t.assert.deepStrictEqual(jsonOf(a.merge(a)), jsonOf(a))
})

test('Bundle.merge preserves and unions per-platform (metro) edge targets', (t) => {
  const importing = (edges) => bundleOf({ 'src/a.js': 'A' }, { imports: { '*': { 'src/a.js': edges } } })
  const p = { ios: 'src/p.ios.js', android: 'src/p.android.js' }
  const merged = importing({ './p': p }).merge(importing({ './q': 'src/q.js' }))
  const edges = merged.imports.get('*').get('src/a.js')
  t.assert.deepStrictEqual(edges, mapped({ './p': p, './q': 'src/q.js' }))
  t.assert.deepStrictEqual([...edges.get('./p').keys()], ['ios', 'android'], 'in the order recorded')
})

test('Bundle.merge unions the informational reason provenance per consumer', (t) => {
  const merged = bundleOf({ 'src/a.js': 'A' }, { reason: { run: ['src/a.js'] } })
    .merge(bundleOf({ 'src/b.js': 'B' }, { reason: { run: ['src/b.js'], webpack: ['src/b.js'] } }))
  t.assert.deepStrictEqual({ ...merged.reason }, { run: ['src/a.js', 'src/b.js'], webpack: ['src/b.js'] })
})

test('Bundle.merge emits reason consumers in sorted order, not merge order', (t) => {
  // As state's #bundleReason sorts them: a later rewrite through it would otherwise reshuffle the map.
  const reasoned = (consumer) => bundleOf({ 'src/a.js': 'A' }, { reason: { [consumer]: ['src/a.js'] } })
  t.assert.deepStrictEqual(Object.keys(reasoned('webpack').merge(reasoned('add')).reason), ['add', 'webpack'])
})

test('Bundle.merge throws on a scope, module identity (name / version / ecosystem), content, or edge mismatch', (t) => {
  const a = bundleOf({ 'src/a.js': 'A' })
  const withDep = (fields) => bundleOf({ 'src/a.js': 'A' }, { modules: { 'node_modules/dep': { name: 'dep', version: '1.0.0', ecosystem: 'npm', files: { 'i.js': 'D' }, ...fields } } })
  const importing = (target) => bundleOf({ 'src/a.js': 'A' }, { imports: { '*': { 'src/a.js': { './x': target } } } })
  for (const [one, other, message] of [
    [a, bundleOf({}, { scope: 'node_modules', modules: { 'node_modules/x': { name: 'x', version: '1.0.0', files: { 'i.js': 'X' } } }, formats: { 'node_modules/x/i.js': 'commonjs' } }), /scope mismatch/],
    [withDep(), withDep({ name: 'other' }), /name mismatch/],
    [withDep(), withDep({ version: '9.9.9' }), /version mismatch/],
    [withDep(), withDep({ ecosystem: 'soldeer' }), /ecosystem mismatch/],
    [bundleOf({ 'src/shared.js': 'ONE' }), bundleOf({ 'src/shared.js': 'TWO' }), /content mismatch for 'src\/shared\.js'/],
    [importing('src/x1.js'), importing('src/x2.js'), /import '\.\/x' from 'src\/a\.js' resolves differently/],
  ]) t.assert.throws(() => one.merge(other), message)
})

// A bundle of no bytes, recording `path` alone, as a --fs capture's stat() or readdir() does.
const recordOf = (path, format) => bundleOf({}, { formats: { [path]: format } })

test('Bundle.merge lets a real format supersede a payload-free stat record of its kind (either order)', (t) => {
  for (const [stat, real, format] of [
    [recordOf('src/x', 'stat:file'), bundleOf({ 'src/x': 'X' }), 'module'],
    [recordOf('src/x', 'stat:directory'), recordOf('src/x', 'directory'), 'directory'],
  ]) {
    t.assert.equal(real.merge(stat).formats.get('src/x'), format, 'the incoming record yields')
    t.assert.equal(stat.merge(real).formats.get('src/x'), format, 'the real format overrides the record')
  }
})

test('Bundle.merge throws on two formats of a file, a stat record and a real format of the other kind, and stat records of both', (t) => {
  for (const [one, other] of [
    [bundleOf({ 'src/x': 'X' }), bundleOf({ 'src/x': 'X' }, { formats: { 'src/x': 'commonjs' } })],
    [recordOf('src/x', 'stat:file'), recordOf('src/x', 'directory')],
    [recordOf('src/x', 'directory'), recordOf('src/x', 'stat:file')],
    [recordOf('src/x', 'stat:directory'), bundleOf({ 'src/x': 'X' })],
    [recordOf('src/x', 'stat:file'), recordOf('src/x', 'stat:directory')],
  ]) t.assert.throws(() => one.merge(other), /format conflict for 'src\/x'/)
})

// --- Bundle.withReason ---

test('Bundle.withReason attributes every file to the consumer in the reason map', (t) => {
  const bundle = bundleOf({ 'src/a.js': 'A', 'src/b.js': 'B' })
  const stamped = bundle.withReason('bundle')
  t.assert.deepStrictEqual({ ...stamped.reason }, { bundle: ['src/a.js', 'src/b.js'] })
  t.assert.equal(bundle.reason, undefined, 'the original is untouched')
  t.assert.deepStrictEqual(stamped.sources, bundle.sources)
  t.assert.deepStrictEqual(Bundle.parse(stamped.serialize()).reason, { bundle: ['src/a.js', 'src/b.js'] })
})

test('Bundle.withReason unions with an existing attribution instead of replacing it', (t) => {
  const stamped = bundleOf({ 'src/a.js': 'A' }, { reason: { run: ['src/a.js'] } }).withReason('bundle')
  t.assert.deepStrictEqual({ ...stamped.reason }, { run: ['src/a.js'], bundle: ['src/a.js'] })
})

test('Bundle.withReason emits a path-sorted file list, not discovery order', (t) => {
  // The files are in scan order: a committed bundle's list would reshuffle whenever an unrelated import changes it.
  t.assert.deepStrictEqual({ ...bundleOf({ 'src/z.js': 'Z', 'src/a.js': 'A' }).withReason('bundle').reason }, { bundle: ['src/a.js', 'src/z.js'] })
})

// --- Bundle.parse and serialize ---

test('Bundle.serialize canonicalizes reason: consumers sorted, files deduped and path-sorted', (t) => {
  // As an older stasis may have written it.
  const json = { ...jsonOf(bundleOf({ 'src/a.js': 'A', 'src/b.js': 'B' })), reason: { run: ['src/b.js', 'src/a.js', 'src/b.js'], add: ['src/b.js'] } }
  const { reason } = jsonOf(Bundle.parse(JSON.stringify(json)))
  t.assert.deepStrictEqual(Object.keys(reason), ['add', 'run'])
  t.assert.deepStrictEqual(reason, { add: ['src/b.js'], run: ['src/a.js', 'src/b.js'] })
})

test('Bundle.parse refuses a payload-free stat record of a path it carries content for, and serialize never writes one', (t) => {
  const files = { 'src/a.js': 'A' }
  const dependency = { modules: { 'node_modules/dep': { name: 'dep', version: '1.0.0', files: { 'index.js': 'D' } } } }
  for (const stat of ['stat:file', 'stat:directory']) {
    for (const [path, options] of [['src/a.js', {}], ['node_modules/dep/index.js', dependency]]) {
      const message = `bundle: '${path}' is a payload-free '${stat}' record, yet carries content`
      const { formats, ...json } = jsonOf(bundleOf(files, { ...options, formats: { [path]: 'module' } }))
      t.assert.throws(() => Bundle.parse(JSON.stringify({ ...json, formats: { ...formats, [path]: stat } })), { message }, 'its bytes held to no format, refused')
      t.assert.throws(() => bundleOf(files, { ...options, formats: { [path]: stat } }).serialize(), { message })
    }
  }
  // One of a path it carries nothing for, as a capture writes, is as it was.
  const recorded = bundleOf(files, { formats: { 'src/probe.dat': 'stat:file', 'src/zone': 'stat:directory' } })
  t.assert.deepStrictEqual(Bundle.parse(recorded.serialize()).formats, recorded.formats)
})

test('Bundle.parse rejects flat-key collisions across buckets, and accepts distinct ones of nested buckets', (t) => {
  // node_modules/a's b/c and node_modules/a/b's c are both node_modules/a/b/c: `sources` would serve one of two payloads.
  const nested = (files) => JSON.stringify({
    ...jsonOf(bundleOf({ 'src/entry.js': 'x' })),
    modules: {
      'node_modules/a': { name: 'a', version: '1.0.0', files: { 'b/c': 'PAYLOAD-1', 'index.js': 'y' } },
      'node_modules/a/b': { name: 'b', version: '1.0.0', files },
    },
    formats: { 'src/entry.js': 'module', 'node_modules/a/index.js': 'commonjs', 'node_modules/a/b/c': 'commonjs', 'node_modules/a/b/d': 'commonjs' },
  })
  t.assert.throws(() => Bundle.parse(nested({ c: 'PAYLOAD-2', d: 'z' })), /duplicate file key 'node_modules\/a\/b\/c' across bundle buckets/)
  t.assert.deepStrictEqual([...Bundle.parse(nested({ d: 'z' })).sources.keys()].toSorted(), ['node_modules/a/b/c', 'node_modules/a/b/d', 'node_modules/a/index.js', 'src/entry.js'])
})

// --- Lockfile.merge ---

// Of the app's `files` (path -> hash), each an entry unless given otherwise; without imports and formats, as an old one.
const lockOf = (files, { scope = 'full', entries = Object.keys(files), modules, imports, formats } = {}) => new Lockfile({
  config: { scope },
  entries: new Set(entries),
  modules: new Map(Object.entries(modules ?? { '.': { ...APP, files } })),
  imports: imports ? mapped(imports) : null,
  formats: formats ? mapped(formats) : null,
})

test('Lockfile.merge unions entries, modules, imports, and formats', (t) => {
  const edge = { './shared.js': 'src/shared.js' }
  const [a, b] = ['a', 'b'].map((name) => lockOf({ [`src/${name}.js`]: `sha512-${name}`, 'src/shared.js': 'sha512-s' }, {
    entries: [`src/${name}.js`],
    imports: { '*': { [`src/${name}.js`]: edge } },
    formats: { [`src/${name}.js`]: 'module', 'src/shared.js': 'module' },
  }))
  const merged = jsonOf(a.merge(b))
  t.assert.deepStrictEqual(merged.entries, ['src/a.js', 'src/b.js'])
  t.assert.deepStrictEqual(merged.sources, { '.': { ...APP, files: { 'src/a.js': 'sha512-a', 'src/b.js': 'sha512-b', 'src/shared.js': 'sha512-s' } } })
  t.assert.deepStrictEqual(merged.imports, { '*': { 'src/a.js': edge, 'src/b.js': edge } })
  t.assert.deepStrictEqual(merged.formats, { 'src/a.js': 'module', 'src/b.js': 'module', 'src/shared.js': 'module' })
  t.assert.deepStrictEqual(jsonOf(Lockfile.parse(JSON.stringify(merged))), merged)
})

test('Lockfile.merge throws on another integrity hash of a file, a scope mismatch, and imports and formats that one side alone attests', (t) => {
  const a = lockOf({ 'src/a.js': 'sha512-a' })
  for (const [other, message] of [
    [lockOf({ 'src/a.js': 'sha512-other' }), /content mismatch for 'src\/a\.js'/],
    [lockOf({}, { scope: 'node_modules', modules: { 'node_modules/x': { name: 'x', version: '1.0.0', files: { 'i.js': 'sha512-x' } } } }), /scope mismatch/],
    // Merged, what the other side attests would silently go.
    [lockOf({ 'src/c.js': 'sha512-c' }, { imports: { '*': {} }, formats: { 'src/c.js': 'module' } }), /cannot merge imports/],
  ]) t.assert.throws(() => a.merge(other), message)
})

test('Lockfile.merge keeps imports and formats null where both sides have none', (t) => {
  const merged = lockOf({ 'src/a.js': 'sha512-a' }).merge(lockOf({ 'src/b.js': 'sha512-b' }))
  t.assert.equal(merged.imports, null)
  t.assert.equal(merged.formats, null)
})
