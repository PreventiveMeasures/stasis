// `generic-javascript` and `generic-typescript`: the code Metro builds from source, whose module type is Metro's to
// decide. A file Node loads too is recorded in the format Node loads it in, whichever is recorded first.

import { test } from 'node:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { State } from '@exodus/stasis-core/state'
import { metroFormat, mergeFormatMaps, reconcileFormat } from '@exodus/stasis-core/util'
import { serializeShard } from '../stasis-core/src/shard.js'
import { readJson, writeJson, writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'

test('metroFormat: the format a name gives, else generic JavaScript or TypeScript', (t) => {
  for (const [path, format] of [
    ['a.js', 'generic-javascript'], ['a.jsx', 'generic-javascript'], ['a.ts', 'generic-typescript'], ['a.tsx', 'generic-typescript'],
    ['a.mjs', 'module'], ['a.cjs', 'commonjs'], ['a.mts', 'module-typescript'], ['a.cts', 'commonjs-typescript'], ['a.json', 'json'],
  ]) t.assert.equal(metroFormat(`src/${path}`), format, path)
  // As Node spells an extension: neither an upper-case one nor a dotfile is one.
  for (const path of ['A.JS', '.js', 'a.d', 'a.png']) t.assert.equal(metroFormat(path), undefined, path)
})

test('reconcileFormat: a generic format yields to the format Node loads the file in, either way', (t) => {
  for (const [generic, node] of [
    ['generic-javascript', 'commonjs'], ['generic-javascript', 'module'],
    ['generic-typescript', 'module-typescript'], ['generic-typescript', 'commonjs-typescript'],
    // A .tsx Node builds records the JS family.
    ['generic-typescript', 'module'],
  ]) {
    t.assert.equal(reconcileFormat(generic, node, 'f'), node)
    t.assert.equal(reconcileFormat(node, generic, 'f'), node)
  }
  const formats = (format) => new Map([['a.js', format]])
  t.assert.deepStrictEqual(mergeFormatMaps(formats('generic-javascript'), formats('commonjs'), 'm'), formats('commonjs'))
  t.assert.deepStrictEqual(mergeFormatMaps(formats('module'), formats('generic-javascript'), 'm'), formats('module'))
  // A payload-free stat record yields to it, as to any file's format; but it yields to no other.
  t.assert.equal(reconcileFormat('generic-javascript', 'stat:file', 'f'), 'generic-javascript')
  for (const other of ['json', 'shell', 'resource', 'generic-typescript']) {
    t.assert.throws(() => reconcileFormat('generic-javascript', other, 'f'), /format conflict for 'f'/u, other)
  }
})

const seed = (dir, type) => {
  writeTree(dir, { 'package.json': { name: 'app', version: '1.0.0', type }, 'shared.js': 'export const x = 1\n' })
  return pathToFileURL(join(dir, 'shared.js')).toString()
}
const lockfilePath = (dir) => join(dir, 'stasis.lock.json')
const lockedFormat = (dir) => readJson(lockfilePath(dir)).formats['shared.js']

const stateOf = (dir, lock) => new State(dir, { scope: 'full', lock, bundle: 'none' })
// How Metro's build and Node's loader each capture a file.
const METRO = { format: 'generic-javascript', inferFormat: false }
const NODE = { format: 'module' }
// A run that writes its lockfile, having captured `url` in each of the ways given.
const record = (dir, lock, url, ...captures) => {
  const state = stateOf(dir, lock)
  for (const capture of captures) state.addFile(url, capture)
  state.write()
}
// A child's shard, which loaded shared.js as `format`.
const shardOf = (format) => serializeShard({ scope: 'full', files: ['shared.js'], formats: new Map([['shared.js', format]]), imports: new Map() })

test('a file Metro builds and Node loads both is recorded in the format Node loads it in, in either order', withTmp((t, dir) => {
  const url = seed(dir, 'module')
  for (const order of [[METRO, NODE], [NODE, METRO]]) {
    record(dir, 'replace', url, ...order)
    t.assert.equal(lockedFormat(dir), 'module', order.map(({ format }) => format).join(' then '))
  }
}))

test('a frozen run takes Metro\'s capture of a file the lockfile records in the format Node loads it in, not the reverse', withTmp((t, dir) => {
  const url = seed(dir, 'module')
  record(dir, 'replace', url, NODE)
  stateOf(dir, 'frozen').addFile(url, METRO)

  // Recorded for Metro alone, a Node load of it is no file the lockfile attests in that format.
  record(dir, 'replace', url, METRO)
  t.assert.equal(lockedFormat(dir), 'generic-javascript')
  t.assert.throws(() => stateOf(dir, 'frozen').addFile(url, NODE), /mismatches the lockfile/u)
  // A run that adds to the lockfile takes it, keeping Node's.
  record(dir, 'add', url, NODE)
  t.assert.equal(lockedFormat(dir), 'module')
}))

test('a frozen run takes Metro\'s capture of a file a lockfile written before the generic formats records with none', withTmp((t, dir) => {
  const url = seed(dir)
  record(dir, 'replace', url, METRO)
  const lock = readJson(lockfilePath(dir))
  delete lock.formats['shared.js']
  writeJson(lockfilePath(dir), lock)
  stateOf(dir, 'frozen').addFile(url, METRO)
  // But a Node load of it is attested by no format there.
  t.assert.throws(() => stateOf(dir, 'frozen').addFile(url, { format: 'commonjs' }), /is not attested by the lockfile/u)
}))

test('mergeShard takes the format a child loads a file in over the root\'s capture of it for Metro', withTmp((t, dir) => {
  const url = seed(dir, 'module')
  const root = new State(dir, { scope: 'full', lock: 'replace', bundle: 'add' })
  root.addFile(url, METRO)
  root.mergeShard(shardOf('module'))
  root.write()
  t.assert.equal(lockedFormat(dir), 'module')
  t.assert.equal(root.formats.get('shared.js'), 'module', 'and so the bundle')
}))

test('mergeShard keeps a child\'s generic format of a .js in a typed package, inferring none', withTmp((t, dir) => {
  seed(dir, 'module')
  const root = stateOf(dir, 'replace')
  root.mergeShard(shardOf('generic-javascript'))
  root.write()
  t.assert.equal(lockedFormat(dir), 'generic-javascript')
}))
