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

const v1Of = (sources) => ({ version: 1, config: { scope: 'full' }, entries: [], sources, formats: {}, imports: {} })
const v0Of = (extra) => ({ version: 0, config: { scope: 'full' }, formats: {}, imports: {}, ...extra })

test('fromJSON with contents: false keeps every field and file list, and locks contents out', (t) => {
  const text = sampleBundle().serialize()
  const full = Bundle.parse(text)
  const bundle = Bundle.fromJSON(takeOut(JSON.parse(text)), { contents: false })
  for (const field of ['version', 'config', 'entries', 'formats', 'imports', 'executable', 'reason']) {
    t.assert.deepStrictEqual(bundle[field], full[field], field)
  }
  t.assert.equal(bundle.hasCode, full.hasCode)
  t.assert.deepStrictEqual([...bundle.modules.keys()], [...full.modules.keys()])
  for (const [dir, { files, ...info }] of bundle.modules) {
    const { files: fullFiles, ...fullInfo } = full.modules.get(dir)
    t.assert.deepStrictEqual(info, fullInfo)
    t.assert.deepStrictEqual(Object.keys(files), Object.keys(fullFiles))
    t.assert.equal(Object.getPrototypeOf(files), null)
    t.assert.ok(Object.isFrozen(files))
  }
  // Enough for a metadata-only consumer: the SBOM components are the full Bundle's.
  t.assert.deepStrictEqual(collectComponents([bundle]), collectComponents([full]))

  // Reading contents throws, so nothing can serve, write or merge them.
  const files = bundle.modules.get('.').files
  t.assert.ok(Object.hasOwn(files, 'src/index.js'))
  t.assert.throws(() => files['src/index.js'], /file contents are not retained/)
  t.assert.throws(() => Object.entries(files), /file contents are not retained/)
  t.assert.throws(() => {
    files['src/index.js'] = 'swapped'
  }, TypeError)
  t.assert.throws(() => bundle.sources, /file contents are not retained/)
  t.assert.throws(() => bundle.serialize(), /file contents are not retained/)
  t.assert.throws(() => bundle.merge(full), /file contents are not retained/)
  t.assert.throws(() => full.merge(bundle), /file contents are not retained/)
})

test('fromJSON with contents: false rejects any file the reader did not take out', (t) => {
  t.assert.throws(() => Bundle.fromJSON(JSON.parse(sampleBundle().serialize()), { contents: false }), /is not a placeholder/)
  // Shapes where fileKeyAt and fromJSON disagree on which strings are files; sources or files that are no object
  // are refused as such.
  const cases = {
    'v0 modules': v0Of({ sources: { 'node_modules/x/a.js': 42 }, modules: { 'node_modules/x': { name: 'x', version: '1', files: { 'a.js': 'B' } } } }),
    'v0 sources array': v0Of({ sources: ['A'] }),
    'v0 nested contents': v0Of({ sources: { x: { files: { y: 'A' } } } }),
    'v1 sources array': v1Of([{ name: 'a', files: { 'x.js': 'X' } }]),
    'v1 files array': v1Of({ '.': { name: 'a', files: ['X'] } }),
    'v1 files string': v1Of({ '.': { name: 'a', files: 'XY' } }),
    'v1 nested contents': v1Of({ '.': { name: 'a', files: { 'x.js': { y: 'X' } } } }),
    'v1 number contents': v1Of({ '.': { name: 'a', files: { 'x.js': 42 } } }),
  }
  for (const [label, json] of Object.entries(cases)) {
    t.assert.throws(() => Bundle.fromJSON(takeOut(json), { contents: false }), /is not a placeholder|must be an object/, label)
  }
})

test('Bundle.fileKeyAt finds every file in the bundle JSON, keyed as sources keys it', (t) => {
  const v0 = JSON.stringify(v0Of({ formats: { 'src/a.js': 'module' }, sources: { 'src/a.js': 'A', 'node_modules/x/index.js': 'X', '': 'root' } }))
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
  const modules = new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/a\\b.js': 'x\n' } }]])
  t.assert.throws(() => new Bundle({ config: { scope: 'full' }, entries: new Set(), modules }).serialize(), refused)
  t.assert.throws(() => Bundle.parse(JSON.stringify({ version: 1, config: { scope: 'full' }, entries: [], sources: { '.': { name: 'app', version: '1.0.0', files: { 'src/a\\b.js': 'x\n' } } }, modules: {}, formats: {}, imports: {} })), refused)
  t.assert.throws(() => Bundle.fileKeyAt(['sources', '.', 'files', 'src/a\\b.js']), refused)
  const lock = { version: 0, config: { scope: 'full' }, entries: [], sources: { '.': { name: 'app', version: '1.0.0', files: { 'src/a\\b.js': 'sha512-x' } } }, modules: {}, imports: {}, formats: {} }
  t.assert.throws(() => Lockfile.parse(JSON.stringify(lock)), refused)
  // Nor does any other path an artifact records: an import's parent or target (`./dep` from main.cjs to
  // `..\\outside.cjs` would climb out of the project on Windows), a formats key, an entry, an executable.
  const bundleWith = (extra) => JSON.stringify({ version: 1, config: { scope: 'full' }, entries: [], sources: { '.': { name: 'app', version: '1.0.0', files: { 'main.cjs': 'x\n' } } }, modules: {}, formats: {}, imports: {}, ...extra })
  for (const [field, bad, extra] of [
    ['imports', '..\\outside.cjs', { imports: { '*': { 'main.cjs': { './dep': '..\\outside.cjs' } } } }],
    ['imports', 'a\\b.cjs', { imports: { '*': { 'main.cjs': { './dep': { ios: 'a\\b.cjs' } } } } }],
    ['imports', 'src\\main.cjs', { imports: { '*': { 'src\\main.cjs': { './dep': 'main.cjs' } } } }],
    ['formats', 'a\\b.cjs', { formats: { 'main.cjs': 'commonjs', 'a\\b.cjs': 'commonjs' } }],
  ]) {
    t.assert.throws(() => Bundle.parse(bundleWith(extra)), { message: `${field}: path '${bad}' escapes the root or holds a '\\'` }, bad)
  }
  t.assert.throws(() => Bundle.parse(bundleWith({ entries: ['a\\b.cjs'] })), /bundle: invalid entry/u)
  t.assert.throws(() => Bundle.parse(bundleWith({ executable: ['a\\b.cjs'] })), /executable entry 'a\\b\.cjs' holds a '\\'/u)
  t.assert.throws(() => Lockfile.parse(JSON.stringify({ ...lock, sources: { '.': { name: 'app', version: '1.0.0', files: { 'main.cjs': 'sha512-x' } } }, imports: { '*': { 'main.cjs': { './dep': '..\\outside.cjs' } } } })), /imports: path '\.\.\\outside\.cjs' escapes the root or holds a '\\'/u)
  // The same rules hold on write: an in-memory construct never serializes what its parser rejects.
  const files = new Map([['.', { name: 'app', version: '1.0.0', files: { 'main.cjs': 'x\n' } }]])
  const badImports = new Map([['*', new Map([['main.cjs', new Map([['./dep', '..\\outside.cjs']])]])]])
  const badFormats = new Map([['main.cjs', 'commonjs'], ['a\\b.cjs', 'commonjs']])
  const outside = { message: "imports: path '..\\outside.cjs' escapes the root or holds a '\\'" }
  t.assert.throws(() => new Bundle({ config: { scope: 'full' }, modules: files, imports: badImports }).serialize(), outside)
  t.assert.throws(() => new Bundle({ config: { scope: 'full' }, modules: files, formats: badFormats }).serialize(), /formats: path 'a\\b\.cjs'/u)
  t.assert.throws(() => new Lockfile({ config: { scope: 'full' }, modules: files, imports: badImports, formats: new Map() }).serialize(), outside)
  t.assert.throws(() => new Lockfile({ config: { scope: 'full' }, modules: files, imports: new Map(), formats: badFormats }).serialize(), /formats: path 'a\\b\.cjs'/u)
  // An empty bucket's dir too: no file key reaches it, and Lockfile.serialize writes empty buckets.
  for (const dir of ['bad\\bucket', '../outside']) {
    const empty = new Map([...files, [dir, { name: 'x', version: '1.0.0', files: {} }]])
    t.assert.throws(() => new Lockfile({ config: { scope: 'full' }, modules: empty, imports: new Map(), formats: new Map() }).serialize(), { message: `lockfile: path '${dir}' escapes the root or holds a '\\'` }, dir)
  }
  t.assert.throws(() => serializeShard({ scope: 'full', files: ['a\\b.cjs'], formats: new Map(), imports: new Map() }), /shard file: a\\b\.cjs/u)
  t.assert.throws(() => serializeShard({ scope: 'full', files: [], formats: new Map(), imports: badImports }), /shard import target from main\.cjs: \.\.\\outside\.cjs/u)
  // Off Windows `\\` is part of a name, so a path holding one is refused rather than re-keyed.
  t.assert.throws(() => toPosix('src/a\\b.js'), /a path holding '\\' is not supported: src\/a\\b\.js/u)
  t.assert.equal(toPosix('src/a/b.js'), 'src/a/b.js')
})

test('an artifact keying an import under \'bundler\', which names no build\'s conditions and mainFields, is refused, never read as Node\'s', (t) => {
  const refused = { message: "imports: the 'bundler' key names no build's conditions and mainFields: bundle the entries anew" }
  const files = { 'main.cjs': 'x\n', 'esm.js': 'x\n', 'cjs.cjs': 'x\n' }
  const node = { 'require, node, node-addons, module-sync': { 'main.cjs': { dual: 'cjs.cjs' } } }
  for (const key of ['bundler', 'bundler (with: {"type":"json"})']) {
    const imports = { [key]: { 'main.cjs': { dual: 'esm.js' } }, ...node }
    t.assert.throws(() => Bundle.parse(JSON.stringify({ version: 1, config: { scope: 'full' }, entries: [], sources: { '.': { name: 'app', version: '1.0.0', files } }, modules: {}, formats: {}, imports })), refused, key)
    const hashes = Object.fromEntries(Object.keys(files).map((file) => [file, 'sha512-x']))
    t.assert.throws(() => Lockfile.parse(JSON.stringify({ version: 0, config: { scope: 'full' }, entries: [], sources: { '.': { name: 'app', version: '1.0.0', files: hashes } }, modules: {}, formats: {}, imports })), refused, key)
  }
  // A key holding the word among its conditions is another's.
  t.assert.ok(Bundle.parse(JSON.stringify({ version: 1, config: { scope: 'full' }, entries: [], sources: { '.': { name: 'app', version: '1.0.0', files } }, modules: {}, formats: {}, imports: { 'module, bundler (mainFields: main)': { 'main.cjs': { dual: 'esm.js' } } } })))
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
  const built = (entries, recorded) => new Bundle({ entries: new Set(entries), entryOptions: new Map(Object.entries(recorded)) })
  const merged = (a, b) => Object.fromEntries(a.merge(b).entryOptions)
  const browser = { conditions: ['browser'], mainFields: ['main'] }
  const worker = { conditions: ['worker'], mainFields: ['main'] }
  t.assert.deepStrictEqual(merged(built(['a.js'], { 'a.js': browser }), built(['b.js'], { 'b.js': worker })), { 'a.js': browser, 'b.js': worker })
  t.assert.deepStrictEqual(merged(built(['a.js'], { 'a.js': browser }), built(['a.js'], { 'a.js': browser })), { 'a.js': browser })
  // An entry the two record apart, or one records and the other bundles with none: its imports could be either's.
  t.assert.deepStrictEqual(merged(built(['a.js'], { 'a.js': browser }), built(['a.js'], { 'a.js': worker })), {})
  t.assert.deepStrictEqual(merged(built(['a.js'], { 'a.js': browser }), built(['a.js'], {})), {})
  t.assert.deepStrictEqual(merged(built(['a.js'], {}), built(['a.js'], { 'a.js': browser })), {})
})

test('Bundle.parse and Lockfile.parse refuse sources, modules or files that are no object', (t) => {
  const base = { version: 1, config: { scope: 'full' }, entries: [], sources: {}, modules: {}, formats: {}, imports: {} }
  const app = { name: 'app', files: { 'a.js': 'sha512-x' } }
  for (const [name, json] of Object.entries({
    'sources as an array': { ...base, sources: [app] },
    'modules as an array': { ...base, modules: [{ ...app, version: '1.0.0' }] },
    'files as an array': { ...base, sources: { '.': { name: 'app', files: ['x'] } } },
    'files as a string': { ...base, sources: { '.': { name: 'app', files: 'x' } } },
  })) {
    t.assert.throws(() => Bundle.parse(JSON.stringify(json)), /must be an object/, name)
    t.assert.throws(() => Lockfile.parse(JSON.stringify({ ...json, version: 0 })), /must be an object/, name)
  }
  t.assert.throws(() => Bundle.parse(JSON.stringify({ version: 0, config: { scope: 'full' }, sources: 'xy', formats: {}, imports: {} })), /must be an object/)
})
