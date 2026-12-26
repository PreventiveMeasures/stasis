// Unit coverage for the `stasis run --fs` State API: addFsFile / addFsDir / addFsStat capture and getFsFile / getFsDir /
// getFsStat serve. In-process: a capturing State is written, and a loading one read from the same files, as the CLI does.
import { test } from 'node:test'
import { join } from 'node:path'

import { State } from '@exodus/stasis-core/state'
import { classifyFormat, moduleFileKey, nodeExtFormat } from '@exodus/stasis-core/util'
import { readBundleJson, readJson, writeBundleJson, writeJson, writeTree } from './files.helper.js'
import { capturing, fileURL, loading } from './fs-state.helper.js'
import { withTmp } from './tmp.helper.js'

const BINARY = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x42]) // not UTF-8

const withProject = (fn) => withTmp((t, dir) => {
  writeTree(dir, {
    'package.json': { name: 'fs-fixture', version: '1.0.0', type: 'module' },
    'assets/message.txt': 'hello\n',
    'assets/data.json': '{ "k": "v" }\n',
    'assets/blob.bin': BINARY,
  })
  return fn(t, dir)
})

// `content` written at `rel`, and its read captured. -> its URL
const captureRead = (state, dir, rel, content) => {
  writeTree(dir, { [rel]: content })
  const url = fileURL(dir, rel)
  state.addFsFile(url, Buffer.from(content))
  return url
}

test('moduleFileKey joins a file, keys a module-root listing at the dir', (t) => {
  t.assert.equal(moduleFileKey('.', 'src/foo.js'), 'src/foo.js')
  t.assert.equal(moduleFileKey('node_modules/x', 'index.js'), 'node_modules/x/index.js')
  // No file, but the bucket's own directory: never `${dir}/`, which wouldn't round-trip.
  t.assert.equal(moduleFileKey('node_modules/x', ''), 'node_modules/x')
  // As the lockfile's hashes are keyed on load, join('.', ''): under '' it would be written but never found.
  t.assert.equal(moduleFileKey('.', ''), '.')
})

test('addFsFile records an allowlisted extension, or bare filename, as a resource', withProject((t, dir) => {
  const state = capturing(dir, { resources: ['bin', 'txt', 'LICENSE'] })
  for (const [rel, content, format, stored] of [
    ['assets/message.txt', 'hello\n', 'resource', 'hello\n'],
    ['assets/blob.bin', BINARY, 'resource:base64', BINARY.toString('base64')],
    ['LICENSE', 'MIT\n', 'resource', 'MIT\n'],
  ]) {
    captureRead(state, dir, rel, content)
    t.assert.equal(state.formats.get(rel), format, rel)
    t.assert.equal(state.resources.get(rel), stored, rel)
    t.assert.match(state.hashes.get(rel), /^sha512-/, rel)
  }
}))

test('addFsFile records any file classifyFormat knows as code, under its own format, no allowlist', withProject((t, dir) => {
  // Wider than the bundlers of a JS graph: a native build input or a source-language file is code too.
  const state = capturing(dir)
  for (const [rel, content, format] of [
    ['assets/data.json', '{ "k": "v" }\n', 'json'],
    ['comp.jsx', 'export const C = () => null\n', undefined], // code Node has no loader format for
    ['Native.swift', 'import Foundation\n', 'swift'],
    ['Token.sol', '// SPDX\npragma solidity ^0.8.0;\n', 'solidity'],
    ['AndroidManifest.xml', '<manifest/>\n', 'xml'],
    ['gen.py', 'print(1)\n', 'python'],
    ['fix.patch', '--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-const x = 1\n+const x = 2\n', 'patch'],
    ['run-tool', '#!/usr/bin/env bash\nexec gradle "$@"\n', 'shell'], // no extension: by its shebang
  ]) {
    captureRead(state, dir, rel, content)
    t.assert.equal(state.formats.get(rel), format, rel)
    t.assert.equal(state.sources.get(rel), content, rel)
    t.assert.equal(state.resources.has(rel), false, rel)
    t.assert.match(state.hashes.get(rel), /^sha512-/, rel)
  }
}))

test('addFsFile throws on what is neither code nor allowlisted', withProject((t, dir) => {
  // Recorded as a resource, it would silently widen what is attested. The --fs hook makes the throw a run that writes
  // nothing. NOTES has no extension, nor a shell's shebang.
  const state = capturing(dir)
  for (const rel of ['assets/thing.dat', 'NOTES']) t.assert.throws(() => captureRead(state, dir, rel, 'just prose\n'), /neither code nor a declared resource/, rel)
}))

test('a Node extension gives its format only as Node spells it: run, --fs read and nodeExtFormat agree', withProject((t, dir) => {
  // Node's extension map is case-sensitive and goes by extname: `import` refuses `Lib.MJS`, `require`
  // loads it (and a `.mjs` dotfile) as commonjs, the load hook naming no format. So stasis names none.
  for (const [name, format] of [['a.mjs', 'module'], ['a.cjs', 'commonjs'], ['a.json', 'json'], ['a.mts', 'module-typescript'], ['a.cts', 'commonjs-typescript']]) {
    t.assert.equal(nodeExtFormat(name), format, name)
    t.assert.equal(classifyFormat(name), format, name)
  }
  for (const name of ['Lib.MJS', 'lib.Cjs', 'Data.JSON', 'x/.mjs', '.json']) {
    t.assert.equal(nodeExtFormat(name), undefined, name)
    t.assert.equal(classifyFormat(name), null, `${name}: JS-family code the loader decides, as .js is`)
  }
  t.assert.equal(classifyFormat('Foo.JS'), null)

  const state = capturing(dir)
  const cjs = 'module.exports = 1\n'
  writeTree(dir, { 'Lib.MJS': cjs, 'real.mjs': 'export default 1\n' })
  state.addFile(fileURL(dir, 'Lib.MJS'), { source: Buffer.from(cjs) }) // a run's require: no format from the hook
  state.addFile(fileURL(dir, 'real.mjs'), { source: Buffer.from('export default 1\n'), format: 'module' })
  captureRead(state, dir, 'Data.JSON', cjs)
  t.assert.equal(state.formats.get('Lib.MJS'), undefined)
  t.assert.equal(state.formats.get('real.mjs'), 'module')
  t.assert.equal(state.formats.get('Data.JSON'), undefined)
  t.assert.equal(state.sources.get('Data.JSON'), cjs, 'code, not a resource')
}))

test('addFsFile records a type-less .js without a format so the loader stays authoritative', withProject((t, dir) => {
  // Which it is, module or commonjs, is for the loader to tell: a format imposed by the read could conflict with it.
  const state = capturing(dir)
  const source = 'export const x = 1\n'
  const url = captureRead(state, dir, 'lib.js', source)
  t.assert.equal(state.formats.get('lib.js'), undefined, 'no format imposed by the fs read')
  t.assert.deepStrictEqual(state.getFsFile(url), Buffer.from(source))
  t.assert.equal(state.getFsStat(url), 'file', 'content presence answers isFile without a format')
  state.addFile(url, { source, format: 'module' })
  t.assert.equal(state.formats.get('lib.js'), 'module')
}))

test('addFsDir stores a sorted JSON listing as a directory payload, integrity over the JSON', withProject((t, dir) => {
  const state = capturing(dir)
  const url = fileURL(dir, 'assets')
  state.addFsDir(url, ['message.txt', 'blob.bin', 'data.json'])
  t.assert.equal(state.formats.get('assets'), 'directory')
  t.assert.equal(state.resources.get('assets'), '["blob.bin","data.json","message.txt"]')
  t.assert.match(state.hashes.get('assets'), /^sha512-/)
  t.assert.deepStrictEqual(state.getFsDir(url), ['blob.bin', 'data.json', 'message.txt'])
  // The same listing in another order is no conflict.
  t.assert.doesNotThrow(() => state.addFsDir(url, ['data.json', 'message.txt', 'blob.bin']))
}))

test('addFsDir resolves the owning package for directories named/under node_modules', withProject((t, dir) => {
  // findPackageJSON is unreliable for such a directory's URL: it can return a `node_modules/`, or undefined.
  writeTree(dir, { 'node_modules/dep/package.json': { name: 'dep', version: '2.0.0' }, 'src/node_modules/x.txt': '' })
  const state = capturing(dir)
  for (const [rel, names] of [['node_modules', ['dep']], ['node_modules/dep', ['package.json']], ['src/node_modules', ['x.txt']]]) {
    state.addFsDir(fileURL(dir, rel), names)
    t.assert.equal(state.formats.get(rel), 'directory', rel)
  }
}))

test('getFsFile / getFsDir / getFsStat distinguish files from directories and miss cleanly', withProject((t, dir) => {
  const state = capturing(dir, { resources: ['bin', 'txt'] })
  const file = captureRead(state, dir, 'assets/message.txt', 'hello\n')
  const assets = fileURL(dir, 'assets')
  state.addFsDir(assets, ['message.txt', 'data.json', 'blob.bin'])

  t.assert.deepStrictEqual(state.getFsFile(file), Buffer.from('hello\n'))
  t.assert.equal(state.getFsDir(file), undefined)
  t.assert.equal(state.getFsStat(file), 'file')
  t.assert.equal(state.getFsFile(assets), undefined)
  t.assert.equal(state.getFsStat(assets), 'directory')
  // Not captured: the hook then falls back to a real read.
  t.assert.equal(state.getFsFile(fileURL(dir, 'assets', 'data.json')), undefined)
  t.assert.equal(state.getFsStat(fileURL(dir, 'assets', 'nope.txt')), undefined)
  t.assert.equal(state.getFsDir(fileURL(dir, 'nope')), undefined)
}))

test('getFsStat reports ancestor directories implied by a recorded file', withProject((t, dir) => {
  const state = capturing(dir, { resources: ['bin', 'txt'] })
  t.assert.equal(state.getFsStat(captureRead(state, dir, 'assets/sub/deep.txt', 'x\n')), 'file')
  for (const rel of ['assets/sub', 'assets', '']) t.assert.equal(state.getFsStat(fileURL(dir, rel)), 'directory', rel)
  t.assert.equal(state.getFsStat(fileURL(dir, 'assets', 'other')), undefined)
}))

test('fs captures round-trip through a written bundle into a load-mode State', withProject((t, dir) => {
  const cap = capturing(dir, { resources: ['bin', 'txt'] })
  const message = captureRead(cap, dir, 'assets/message.txt', 'hello\n')
  const blob = captureRead(cap, dir, 'assets/blob.bin', BINARY)
  cap.addFsDir(fileURL(dir, 'assets'), ['message.txt', 'blob.bin', 'data.json'])
  cap.write()

  const load = loading(dir)
  t.assert.deepStrictEqual(load.getFsFile(message), Buffer.from('hello\n'))
  t.assert.deepStrictEqual(load.getFsFile(blob), BINARY)
  t.assert.deepStrictEqual(load.getFsDir(fileURL(dir, 'assets')), ['blob.bin', 'data.json', 'message.txt'])
  t.assert.equal(load.formats.get('assets'), 'directory')
}))

test('a project-root readdir capture is keyed at \'.\', and round-trips through a written lockfile + bundle', withProject((t, dir) => {
  const root = fileURL(dir)
  const cap = capturing(dir)
  cap.addFsDir(root, ['package.json', 'assets'])
  t.assert.equal(cap.formats.get('.'), 'directory')
  t.assert.equal(cap.resources.get('.'), '["assets","package.json"]')
  t.assert.match(cap.hashes.get('.'), /^sha512-/)
  t.assert.deepStrictEqual(cap.getFsDir(root), ['assets', 'package.json'])
  t.assert.equal(cap.getFsStat(root), 'directory')
  cap.write()

  // On disk the format is at '.', and the hash at '' in the '.' bucket.
  const lock = readJson(join(dir, 'stasis.lock.json'))
  t.assert.equal(lock.formats['.'], 'directory')
  t.assert.match(lock.sources['.'].files[''], /^sha512-/)

  const load = loading(dir)
  t.assert.equal(load.hashes.get('.'), lock.sources['.'].files[''])
  t.assert.equal(load.formats.get('.'), 'directory')
  t.assert.deepStrictEqual(load.getFsDir(root), ['assets', 'package.json'])
  t.assert.equal(load.getFsStat(root), 'directory')
  t.assert.equal(load.getFsFile(root), undefined, 'a readFileSync of the root must not serve the listing')
}))

test('legacy artifacts keying the root listing at \'\' are normalized to "." on load', withProject((t, dir) => {
  const root = fileURL(dir)
  const cap = capturing(dir)
  cap.addFsDir(root, ['package.json', 'assets'])
  cap.write()

  const legacy = ({ formats: { '.': format, ...formats }, ...artifact }) => ({ ...artifact, formats: { '': format, ...formats } })
  const lockFile = join(dir, 'stasis.lock.json')
  const bundleFile = join(dir, 'b.br')
  writeJson(lockFile, legacy(readJson(lockFile)))
  writeBundleJson(bundleFile, legacy(readBundleJson(bundleFile)))

  const load = loading(dir)
  t.assert.equal(load.formats.get('.'), 'directory')
  t.assert.deepStrictEqual(load.getFsDir(root), ['assets', 'package.json'])
  t.assert.equal(load.getFsStat(root), 'directory')
}))

test('lockData keeps a payload-free stat:file but drops one superseded by content', withProject((t, dir) => {
  // A stat record never sits beside a content hash, though a type-less .js has no format to replace it.
  writeTree(dir, { 'only-stat.js': 'export const a = 1\n' })
  const state = capturing(dir)
  state.addFsStat(fileURL(dir, 'only-stat.js'), 'file')
  state.addFsStat(fileURL(dir, 'upgraded.js'), 'file')
  captureRead(state, dir, 'upgraded.js', 'export const b = 2\n')
  const lock = JSON.parse(state.lockData)
  t.assert.equal(lock.formats['only-stat.js'], 'stat:file', 'stat-only path keeps its payload-free record')
  t.assert.equal(lock.sources['.'].files['only-stat.js'], undefined, 'stat-only path carries no hash')
  t.assert.equal(lock.formats['upgraded.js'], undefined, 'the superseded stat tag is dropped')
  t.assert.ok(lock.sources['.'].files['upgraded.js'], 'upgraded path carries a real hash')
}))

test('a stat the lockfile holds a real format over is no format of the bundle either, sidecars or not', withProject((t, dir) => {
  // One run resolves dep.js with its format (import.meta.resolve: no bytes, no hash) into the lockfile;
  // another only stats it. The lockfile keeps `module` over the weaker stat:file, and so must the
  // bundle, else a frozen load fails the bundle/lockfile format cross-check.
  writeTree(dir, { 'main.js': 'export const m = 1\n', 'other.js': 'export const o = 1\n', 'dep.js': 'export const d = 1\n' })
  const resolving = new State(dir, { scope: 'full', lock: 'add', bundle: 'none' })
  resolving.addFile(fileURL(dir, 'main.js'), { isEntry: true })
  resolving.addImport(fileURL(dir, 'main.js'), './dep.js', fileURL(dir, 'dep.js'), { format: 'module' })
  resolving.write()
  const stating = capturing(dir)
  stating.addFile(fileURL(dir, 'other.js'), { isEntry: true })
  stating.addFsStat(fileURL(dir, 'dep.js'), 'file')
  stating.write()
  t.assert.equal(readJson(join(dir, 'stasis.lock.json')).formats['dep.js'], 'module')
  t.assert.equal(readBundleJson(join(dir, 'b.br')).formats['dep.js'], undefined)
  t.assert.doesNotThrow(() => loading(dir))
}))

// --- A bundler plugin's sidecar ---
// A plugin with a bundleFile of its own captures the bundler's module graph into a sidecar of the preload's ("main")
// bundle, beside what --fs captures into main.

test('--fs skips capturing a write-mode sidecar\'s graph file (attestedBySidecar / #sidecars)', withProject((t, dir) => {
  const parent = capturing(dir, { bundleFile: 'main.br' })
  const sidecar = capturing(dir, { parent, bundleFile: 'sidecar.br' })
  const source = 'export const x = 1\n'
  writeTree(dir, { 'src/lib.js': source })
  const libURL = fileURL(dir, 'src', 'lib.js')
  sidecar.addFile(libURL, { source, isEntry: true })

  t.assert.equal(parent.attestedBySidecar(libURL), true)
  t.assert.equal(parent.attestedBySidecar(fileURL(dir, 'src', 'data.txt')), false)
  // Only a load-mode sidecar serves --fs: at capture, the bundler reads its graph itself.
  t.assert.equal(parent.getFsStatFamily(libURL), undefined)
  t.assert.equal(parent.getFsFileFamily(libURL), undefined)
}))

test('--fs serves a load-mode sidecar\'s graph file via the family (getFs*Family / #readSidecars)', withProject((t, dir) => {
  const source = 'export const x = 1\n'
  writeTree(dir, { 'src/lib.js': source })
  const libURL = fileURL(dir, 'src', 'lib.js')

  const parent = capturing(dir, { bundleFile: 'main.br' })
  const sidecar = capturing(dir, { parent, bundleFile: 'sidecar.br' })
  sidecar.addFile(libURL, { source, isEntry: true })
  const helperURL = captureRead(parent, dir, 'src/helper.js', 'export const y = 2\n') // of no graph: into main
  sidecar.write()
  parent.write()

  const loadParent = loading(dir, { bundleFile: 'main.br' })
  const loadSidecar = loading(dir, { parent: loadParent, bundleFile: 'sidecar.br' })
  t.assert.deepStrictEqual(loadParent.getFsFile(helperURL), Buffer.from('export const y = 2\n'))
  t.assert.equal(loadParent.getFsFile(libURL), undefined)
  t.assert.equal(loadParent.getFsStat(libURL), undefined)
  t.assert.deepStrictEqual(loadSidecar.getFsFile(libURL), Buffer.from(source))
  t.assert.equal(loadParent.getFsStatFamily(libURL), 'file')
  t.assert.deepStrictEqual(loadParent.getFsFileFamily(libURL), Buffer.from(source))
  t.assert.equal(loadParent.attestedBySidecar(libURL), false, 'of a capture alone')
}))
