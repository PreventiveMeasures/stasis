import { test } from 'node:test'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { toPosix } from '@exodus/stasis-core/util'
import { serializeShard } from '../stasis-core/src/shard.js'
import { collectComponents } from '../stasis/src/sbom.js'

// Both bucket kinds, a base64 resource, a platform import map, an executable and a reason map.
function sampleBundle() {
  return new Bundle({
    config: { scope: 'full' },
    entries: new Set(['src/index.js']),
    modules: new Map([
      ['.', {
        name: 'app', version: '1.0.0',
        files: {
          'src/index.js': 'import dep from "dep"\nimport "./platform"\n',
          'src/ios.js': 'export const os = "ios"\n',
          'src/android.js': 'export const os = "android"\n',
          'assets/logo.png': Buffer.from([0, 1, 2, 250]).toString('base64'),
          'bin/run.sh': '#!/bin/sh\necho "hi"\n',
        },
      }],
      ['node_modules/dep', {
        name: 'dep', version: '2.0.0', ecosystem: 'npm',
        files: { 'index.js': 'module.exports = 1\n', 'package.json': '{"name":"dep","version":"2.0.0"}' },
      }],
    ]),
    formats: new Map([
      ['src/index.js', 'module'], ['src/ios.js', 'module'], ['src/android.js', 'module'],
      ['assets/logo.png', 'resource:base64'], ['bin/run.sh', 'shell'],
      ['node_modules/dep/index.js', 'commonjs'], ['node_modules/dep/package.json', 'json'],
    ]),
    imports: new Map([['*', new Map([['src/index.js', new Map([
      ['dep', 'node_modules/dep/index.js'],
      ['./platform', new Map([['ios', 'src/ios.js'], ['android', 'src/android.js']])],
    ])]])]]),
    executable: new Set(['bin/run.sh']),
    reason: { run: ['src/index.js', 'node_modules/dep/index.js'] },
  })
}

// Every string in the JSON, with its key path.
const strings = (value, path = [], out = []) => {
  if (typeof value === 'string') out.push([[...path], value])
  else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) strings(child, [...path, Array.isArray(value) ? Number(key) : key], out)
  }
  return out
}

// What a streaming reader hands fromJSON: each string at a file position replaced by a placeholder.
const takeOut = (json) => {
  for (const [path] of strings(json)) {
    if (Bundle.fileKeyAt(path) !== undefined) path.slice(0, -1).reduce((node, key) => node[key], json)[path.at(-1)] = Symbol('streamed')
  }
  return json
}

// The JSON of a bundle and of a lockfile, each with `fields`, and of a legacy v0 bundle; and an app's `sources`, which
// need no version.
const bundleJson = (fields) => ({ version: 1, config: { scope: 'full' }, entries: [], sources: {}, formats: {}, imports: {}, ...fields })
const lockfileJson = (fields) => bundleJson({ version: 0, modules: {}, ...fields })
const v0Json = (fields) => ({ version: 0, config: { scope: 'full' }, formats: {}, imports: {}, ...fields })
const app = (files) => ({ '.': { name: 'app', files } })

const parseBundle = (fields) => Bundle.parse(JSON.stringify(bundleJson(fields)))
const parseLockfile = (fields) => Lockfile.parse(JSON.stringify(lockfileJson(fields)))

test('fromJSON with contents: false keeps every field and file list, and locks contents out', (t) => {
  const text = sampleBundle().serialize()
  const full = Bundle.parse(text)
  const bundle = Bundle.fromJSON(takeOut(JSON.parse(text)), { contents: false })
  for (const field of ['version', 'config', 'entries', 'formats', 'imports', 'executable', 'reason']) {
    t.assert.deepStrictEqual(bundle[field], full[field], field)
  }
  t.assert.equal(bundle.hasCode, full.hasCode)
  const modulesOf = ({ modules }) => [...modules].map(([dir, { files, ...info }]) => [dir, info, Object.keys(files)])
  t.assert.deepStrictEqual(modulesOf(bundle), modulesOf(full))
  for (const { files } of bundle.modules.values()) {
    t.assert.equal(Object.getPrototypeOf(files), null)
    t.assert.ok(Object.isFrozen(files))
  }
  // Enough for a metadata-only consumer: the SBOM components are the full Bundle's.
  t.assert.deepStrictEqual(collectComponents([bundle]), collectComponents([full]))

  // Reading contents throws, so nothing can serve, write or merge them.
  const files = bundle.modules.get('.').files
  t.assert.ok(Object.hasOwn(files, 'src/index.js'))
  for (const read of [
    () => files['src/index.js'], () => Object.entries(files), () => bundle.sources, () => bundle.serialize(),
    () => bundle.merge(full), () => full.merge(bundle),
  ]) t.assert.throws(read, /file contents are not retained/, String(read))
  t.assert.throws(() => {
    files['src/index.js'] = 'swapped'
  }, TypeError)
})

test('fromJSON with contents: false rejects any file the reader did not take out', (t) => {
  t.assert.throws(() => Bundle.fromJSON(JSON.parse(sampleBundle().serialize()), { contents: false }), /is not a placeholder/)
  // Shapes where fileKeyAt and fromJSON disagree on which strings are files; sources or files that are no object
  // are refused as such.
  const cases = {
    'v0 modules': v0Json({ sources: { 'node_modules/x/a.js': 42 }, modules: { 'node_modules/x': { name: 'x', version: '1', files: { 'a.js': 'B' } } } }),
    'v0 sources array': v0Json({ sources: ['A'] }),
    'v0 nested contents': v0Json({ sources: { x: { files: { y: 'A' } } } }),
    'v1 sources array': bundleJson({ sources: [{ name: 'a', files: { 'x.js': 'X' } }] }),
    'v1 files array': bundleJson({ sources: app(['X']) }),
    'v1 files string': bundleJson({ sources: app('XY') }),
    'v1 nested contents': bundleJson({ sources: app({ 'x.js': { y: 'X' } }) }),
    'v1 number contents': bundleJson({ sources: app({ 'x.js': 42 }) }),
  }
  for (const [label, json] of Object.entries(cases)) {
    t.assert.throws(() => Bundle.fromJSON(takeOut(json), { contents: false }), /is not a placeholder|must be an object/, label)
  }
})

test('Bundle.fileKeyAt finds every file in the bundle JSON, keyed as sources keys it', (t) => {
  const v0 = JSON.stringify(v0Json({ formats: { 'src/a.js': 'module' }, sources: { 'src/a.js': 'A', 'node_modules/x/index.js': 'X', '': 'root' } }))
  for (const text of [sampleBundle().serialize(), v0]) {
    const located = new Map()
    for (const [path, value] of strings(JSON.parse(text))) {
      const file = Bundle.fileKeyAt(path)
      if (file !== undefined) located.set(file, value)
    }
    t.assert.deepStrictEqual(located, Bundle.parse(text).sources)
  }

  t.assert.equal(Bundle.fileKeyAt(['modules', 'node_modules/x', 'files', 'a.js']), 'node_modules/x/a.js')
  t.assert.equal(Bundle.fileKeyAt(['sources', '.', 'files', '']), '.')
  for (const path of [['entries', 0], ['formats', 'a.js'], ['sources', '.', 'name'], ['sources', 0, 'files', 'a.js'], ['reason', 'run', 0]]) {
    t.assert.equal(Bundle.fileKeyAt(path), undefined, JSON.stringify(path))
  }
  // A non-canonical key throws, as fromJSON does.
  t.assert.throws(() => Bundle.fileKeyAt(['sources', '.', 'files', '.']), /non-canonical file key "\."/)
  t.assert.throws(() => Bundle.fileKeyAt(['sources', 'src', 'files', '../x.js']), /non-canonical file key/)
  t.assert.throws(() => Bundle.fileKeyAt(['sources', 'a/node_modules/x/../../../b']), /non-canonical file key/)
})

test('no artifact path holds a \\: refused when written, read or streamed, never taken for another path', (t) => {
  const refused = /file key 'src\/a\\b\.js' holds a '\\'/u
  const inMemory = (Type, fields) => new Type({ config: { scope: 'full' }, imports: new Map(), formats: new Map(), ...fields })
  const modulesOf = (files) => new Map(Object.entries(app(files)))
  t.assert.throws(() => inMemory(Bundle, { modules: modulesOf({ 'src/a\\b.js': 'x\n' }) }).serialize(), refused)
  t.assert.throws(() => parseBundle({ sources: app({ 'src/a\\b.js': 'x\n' }) }), refused)
  t.assert.throws(() => Bundle.fileKeyAt(['sources', '.', 'files', 'src/a\\b.js']), refused)
  t.assert.throws(() => parseLockfile({ sources: app({ 'src/a\\b.js': 'sha512-x' }) }), refused)

  // Nor does any other path an artifact records: an import's parent or target (`./dep` from main.cjs to `..\\outside.cjs`
  // would climb out of the project on Windows), a formats key, an entry, an executable. The same rules hold on write: an
  // in-memory construct never serializes what its parser rejects.
  const mapOf = (value) => typeof value === 'string' ? value : new Map(Object.entries(value).map(([key, child]) => [key, mapOf(child)]))
  const files = { 'main.cjs': 'x\n' }
  const hashes = { 'main.cjs': 'sha512-x' }
  const outside = { '*': { 'main.cjs': { './dep': '..\\outside.cjs' } } }
  for (const [field, bad, value] of [
    ['imports', '..\\outside.cjs', outside],
    ['imports', 'a\\b.cjs', { '*': { 'main.cjs': { './dep': { ios: 'a\\b.cjs' } } } }],
    ['imports', 'src\\main.cjs', { '*': { 'src\\main.cjs': { './dep': 'main.cjs' } } }],
    ['formats', 'a\\b.cjs', { 'main.cjs': 'commonjs', 'a\\b.cjs': 'commonjs' }],
  ]) {
    const message = `${field}: path '${bad}' escapes the root or holds a '\\'`
    t.assert.throws(() => parseBundle({ sources: app(files), [field]: value }), { message }, `Bundle.parse ${bad}`)
    t.assert.throws(() => parseLockfile({ sources: app(hashes), [field]: value }), { message }, `Lockfile.parse ${bad}`)
    t.assert.throws(() => inMemory(Bundle, { modules: modulesOf(files), [field]: mapOf(value) }).serialize(), { message }, `Bundle.serialize ${bad}`)
    t.assert.throws(() => inMemory(Lockfile, { modules: modulesOf(hashes), [field]: mapOf(value) }).serialize(), { message }, `Lockfile.serialize ${bad}`)
  }
  t.assert.throws(() => parseBundle({ sources: app(files), entries: ['a\\b.cjs'] }), /bundle: invalid entry/u)
  t.assert.throws(() => parseBundle({ sources: app(files), executable: ['a\\b.cjs'] }), /executable entry 'a\\b\.cjs' holds a '\\'/u)
  // An empty bucket's dir too: no file key reaches it, and Lockfile.serialize writes empty buckets.
  for (const dir of ['bad\\bucket', '../outside']) {
    const modules = modulesOf(hashes).set(dir, { name: 'x', version: '1.0.0', files: {} })
    t.assert.throws(() => inMemory(Lockfile, { modules }).serialize(), { message: `lockfile: path '${dir}' escapes the root or holds a '\\'` }, dir)
  }
  const shard = { scope: 'full', files: [], formats: new Map(), imports: new Map() }
  t.assert.throws(() => serializeShard({ ...shard, files: ['a\\b.cjs'] }), /shard file: a\\b\.cjs/u)
  t.assert.throws(() => serializeShard({ ...shard, imports: mapOf(outside) }), /shard import target from main\.cjs: \.\.\\outside\.cjs/u)
  // Off Windows `\\` is part of a name, so a path holding one is refused rather than re-keyed.
  t.assert.throws(() => toPosix('src/a\\b.js'), /a path holding '\\' is not supported: src\/a\\b\.js/u)
  t.assert.equal(toPosix('src/a/b.js'), 'src/a/b.js')
})

test('an artifact keying an import under \'bundler\', which names no build\'s conditions and mainFields, is refused, never read as Node\'s', (t) => {
  const refused = { message: "imports: the 'bundler' key names no build's conditions and mainFields: bundle the entries anew" }
  const names = ['main.cjs', 'esm.js', 'cjs.cjs']
  const sources = app(Object.fromEntries(names.map((name) => [name, 'x\n'])))
  const hashes = app(Object.fromEntries(names.map((name) => [name, 'sha512-x'])))
  const imported = { 'main.cjs': { dual: 'esm.js' } }
  for (const key of ['bundler', 'bundler (with: {"type":"json"})']) {
    const imports = { [key]: imported, 'require, node, node-addons, module-sync': { 'main.cjs': { dual: 'cjs.cjs' } } }
    t.assert.throws(() => parseBundle({ sources, imports }), refused, key)
    t.assert.throws(() => parseLockfile({ sources: hashes, imports }), refused, key)
  }
  // A key holding the word among its conditions is another's.
  t.assert.ok(parseBundle({ sources, imports: { 'module, bundler (mainFields: main)': imported } }))
})

test('a bundle and its lockfile carry the conditions and mainFields recorded of each entry, none where none is, and a merge keeps an entry\'s where both agree', (t) => {
  const json = JSON.parse(sampleBundle().serialize())
  t.assert.equal(Object.hasOwn(json, 'entryOptions'), false, 'absent where none is recorded')
  const entryOptions = { 'src/index.js': { conditions: ['browser'], mainFields: [] } }
  const bundle = Bundle.parse(JSON.stringify({ ...json, entryOptions }))
  t.assert.deepStrictEqual(Object.fromEntries(bundle.entryOptions), entryOptions)
  t.assert.deepStrictEqual(JSON.parse(bundle.serialize()).entryOptions, entryOptions)
  const lock = Lockfile.parse(Lockfile.fromBundle(bundle, () => 'sha512-x').serialize())
  t.assert.deepStrictEqual(Object.fromEntries(lock.entryOptions), entryOptions)
  for (const [bad, message] of [
    [[], /entryOptions must be an object/u],
    [{ 'src/ios.js': { mainFields: ['main'] } }, /entryOptions "src\/ios\.js" names no entry/u],
    [{ 'src/index.js': {} }, /must set conditions or mainFields, and nothing else/u],
    [{ 'src/index.js': { metro: true } }, /must set conditions or mainFields, and nothing else/u],
    [{ 'src/index.js': { conditions: [] } }, /conditions must be a list of names/u],
    [{ 'src/index.js': { conditions: ['a,b'] } }, /conditions must be a list of names/u],
    [{ 'src/index.js': { mainFields: 'main' } }, /mainFields must be a list of names/u],
  ]) {
    t.assert.throws(() => Bundle.parse(JSON.stringify({ ...json, entryOptions: bad })), message, JSON.stringify(bad))
  }

  // A bundle of the entries `options` names, each with those recorded of it, or undefined.
  const built = (options) => new Bundle({ entries: new Set(Object.keys(options)), entryOptions: new Map(Object.entries(options).filter(([, recorded]) => recorded)) })
  const browser = { conditions: ['browser'], mainFields: ['main'] }
  const worker = { conditions: ['worker'], mainFields: ['main'] }
  for (const [a, b, kept, what] of [
    [{ 'a.js': browser }, { 'b.js': worker }, { 'a.js': browser, 'b.js': worker }, 'of two entries'],
    [{ 'a.js': browser }, { 'a.js': browser }, { 'a.js': browser }, 'of one, the same'],
    // An entry the two record apart, or one records and the other bundles with none: its imports could be either's.
    [{ 'a.js': browser }, { 'a.js': worker }, {}, 'of one, others'],
    [{ 'a.js': browser }, { 'a.js': undefined }, {}, 'of one, by the first alone'],
    [{ 'a.js': undefined }, { 'a.js': browser }, {}, 'of one, by the second alone'],
  ]) t.assert.deepStrictEqual(Object.fromEntries(built(a).merge(built(b)).entryOptions), kept, what)
})

test('Bundle.parse and Lockfile.parse refuse sources, modules or files that are no object', (t) => {
  for (const [name, fields] of Object.entries({
    'sources as an array': { sources: [{ name: 'app', files: { 'a.js': 'sha512-x' } }] },
    'modules as an array': { modules: [{ name: 'app', version: '1.0.0', files: { 'a.js': 'sha512-x' } }] },
    'files as an array': { sources: app(['x']) },
    'files as a string': { sources: app('x') },
  })) {
    t.assert.throws(() => parseBundle(fields), /must be an object/, name)
    t.assert.throws(() => parseLockfile(fields), /must be an object/, name)
  }
  t.assert.throws(() => Bundle.parse(JSON.stringify(v0Json({ sources: 'xy' }))), /must be an object/)
})
