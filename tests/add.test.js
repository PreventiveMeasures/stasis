import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { sha512integrity } from '@exodus/stasis-core/state-util'
import { addCommand } from '@exodus/stasis-core/add'
import { parseFile } from '../stasis/src/parse.js'
import { withTmp } from './tmp.helper.js'

const here = dirname(fileURLToPath(import.meta.url))
const stasisCli = join(here, '..', 'stasis', 'bin', 'stasis.js')
const coreCli = join(here, '..', 'stasis-core', 'bin', 'stasis-core.js')

const cleanEnv = (() => {
  const { EXODUS_STASIS_LOCK: _l, EXODUS_STASIS_SCOPE: _s, EXODUS_STASIS_BUNDLE: _b, EXODUS_STASIS_BUNDLE_FILE: _bf, EXODUS_STASIS_DEBUG: _d, ...rest } = process.env
  return rest
})()

const runCli = (cli, args, opts = {}) => {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8', env: cleanEnv, ...opts })
  r.stdout = stripVTControlCharacters(r.stdout)
  r.stderr = stripVTControlCharacters(r.stderr)
  return r
}

const CONFIG = { bundleFile: 'dist/code.br', resourcesBundleFile: 'dist/res.br', resources: ['svg', 'png'] }

// A small ESM project + a stasis.config.json declaring the two split targets and the allowlist.
const seed = (tmp, config = CONFIG) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', type: 'module' }))
  if (config) writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify(config))
  mkdirSync(join(tmp, 'src'), { recursive: true })
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(tmp, 'src', 'b.cjs'), 'module.exports = 2\n')
  writeFileSync(join(tmp, 'src', 'icon.svg'), '<svg/>\n')
  writeFileSync(join(tmp, 'src', 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0xff]))
  writeFileSync(join(tmp, 'src', 'data.txt'), 'hi\n')
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '2.0.0' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'index.js'), 'module.exports = 3\n')
}

const decode = (path) => Bundle.parse(brotliDecompressSync(readFileSync(path)).toString('utf8'))

// The workspace bucket's file list in `tmp`'s bundle at `rel` -- what almost every assertion here checks.
const packedFiles = (tmp, rel) => Object.keys(decode(join(tmp, rel)).modules.get('.').files).toSorted()

// Write a modern (imports+formats attesting) stasis.lock.json attesting the given workspace files
// -- `files` is a list of [rel, format]. Integrities are hashed from disk so `add` can merge in.
const writeLock = (tmp, files) => {
  const bucket = { name: 'app', version: '1.0.0', files: Object.create(null) }
  const formats = new Map()
  const entries = new Set()
  for (const [rel, fmt] of files) {
    bucket.files[rel] = sha512integrity(readFileSync(join(tmp, rel)))
    formats.set(rel, fmt)
    if (fmt !== 'resource' && fmt !== 'resource:base64') entries.add(rel)
  }
  const lock = new Lockfile({ config: { scope: 'full' }, entries, modules: new Map([['.', bucket]]), imports: new Map(), formats })
  writeFileSync(join(tmp, 'stasis.lock.json'), lock.serialize())
}

// --- addCommand: classification + split -------------------------------------

test('addCommand splits source files to bundleFile and declared resources to resourcesBundleFile', withTmp(async (t, tmp) => {
  seed(tmp)
  addCommand({ cwd: tmp, entries: ['src/a.js', 'src/b.cjs', 'src/icon.svg', 'src/logo.png'] })

  const code = decode(join(tmp, 'dist/code.br'))
  const res = decode(join(tmp, 'dist/res.br'))

  // Source files -> the code bundle, path-inferred format, no imports. `add` records NO entries
  // (attested files aren't entry points), unlike the deep `bundle`.
  t.assert.deepStrictEqual(Object.keys(code.modules.get('.').files).toSorted(), ['src/a.js', 'src/b.cjs'])
  t.assert.equal(code.entries.size, 0, 'add files are attested, never entries')
  t.assert.equal(code.formats.get('src/a.js'), 'module') // package "type": "module"
  t.assert.equal(code.formats.get('src/b.cjs'), 'commonjs')
  t.assert.equal(code.imports.size, 0)

  // Declared resources -> the resources bundle: no entries, resource formats, binary base64.
  t.assert.deepStrictEqual(Object.keys(res.modules.get('.').files).toSorted(), ['src/icon.svg', 'src/logo.png'])
  t.assert.equal(res.entries.size, 0, 'a resources bundle has no entries')
  t.assert.equal(res.imports.size, 0)
  t.assert.equal(res.formats.get('src/icon.svg'), 'resource')
  t.assert.equal(res.formats.get('src/logo.png'), 'resource:base64')
  t.assert.equal(res.modules.get('.').files['src/logo.png'], Buffer.from([0x89, 0x50, 0x00, 0x01, 0xff]).toString('base64'))
}))

test('addCommand classifies Xcode project-bundle inputs the Metro packager excludes (pbxproj/xcworkspacedata)', withTmp(async (t, tmp) => {
  // The packager skips `.xcodeproj`/`.xcworkspace` as IDE metadata, but a user can attest their
  // text inputs explicitly with `stasis add` -- project.pbxproj (an old-style plist) as 'pbxproj'
  // and the workspace descriptor as 'xml'. Both are CODE, so they land in the code bundle.
  seed(tmp)
  mkdirSync(join(tmp, 'ios', 'App.xcodeproj', 'project.xcworkspace'), { recursive: true })
  writeFileSync(join(tmp, 'ios', 'App.xcodeproj', 'project.pbxproj'), '// !$*UTF8*$!\n{ archiveVersion = 1; }\n')
  writeFileSync(join(tmp, 'ios', 'App.xcodeproj', 'project.xcworkspace', 'contents.xcworkspacedata'), '<Workspace/>\n')
  addCommand({ cwd: tmp, entries: ['ios/App.xcodeproj/project.pbxproj', 'ios/App.xcodeproj/project.xcworkspace/contents.xcworkspacedata'] })

  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.equal(code.formats.get('ios/App.xcodeproj/project.pbxproj'), 'pbxproj')
  t.assert.equal(code.formats.get('ios/App.xcodeproj/project.xcworkspace/contents.xcworkspacedata'), 'xml')
  t.assert.ok(!existsSync(join(tmp, 'dist/res.br')), 'both are code -> no resources bundle written')
}))

test('addCommand classifies the native build-input vocabulary as code (shared with the Metro capture)', withTmp(async (t, tmp) => {
  // `stasis add` recognizes the same native formats the packager does (via nativeSourceFormat),
  // so a user can attest a native file by hand and get the right tag -- no `resources` allowlist
  // needed. Unlike the packager, `add` has no deep-walk/exclusion; it attests what it's handed.
  seed(tmp)
  mkdirSync(join(tmp, 'ios'), { recursive: true })
  mkdirSync(join(tmp, 'android'), { recursive: true })
  writeFileSync(join(tmp, 'ios', 'RNThing.podspec'), 'Pod::Spec.new {}\n')
  writeFileSync(join(tmp, 'ios', 'RNThing.swift'), 'import Foundation\n')
  writeFileSync(join(tmp, 'ios', 'RNThing.mm'), '@implementation X @end\n')
  writeFileSync(join(tmp, 'ios', 'Podfile'), "pod 'X'\n")
  writeFileSync(join(tmp, 'Gemfile'), "gem 'cocoapods'\n")
  writeFileSync(join(tmp, 'Gemfile.lock'), 'GEM\n  specs:\n    cocoapods (1.15.2)\n')
  writeFileSync(join(tmp, 'android', 'build.gradle'), 'apply plugin: "x"\n')
  writeFileSync(join(tmp, 'android', 'AndroidManifest.xml'), '<manifest/>\n')
  writeFileSync(join(tmp, 'gradlew'), '#!/usr/bin/env sh\nexec gradle "$@"\n')
  writeFileSync(join(tmp, 'ios', 'gen_headers.py'), 'print(1)\n')
  writeFileSync(join(tmp, '.env'), 'API_URL=x\n')
  writeFileSync(join(tmp, 'apple-app-site-association'), '{ "applinks": {} }\n')

  const entries = ['ios/RNThing.podspec', 'ios/RNThing.swift', 'ios/RNThing.mm', 'ios/Podfile', 'Gemfile', 'Gemfile.lock',
    'android/build.gradle', 'android/AndroidManifest.xml', 'gradlew', 'ios/gen_headers.py', '.env', 'apple-app-site-association']
  addCommand({ cwd: tmp, entries })

  const code = decode(join(tmp, 'dist/code.br'))
  const fmt = (rel) => code.formats.get(rel)
  t.assert.equal(fmt('ios/RNThing.podspec'), 'podspec')
  t.assert.equal(fmt('ios/RNThing.swift'), 'swift')
  t.assert.equal(fmt('ios/RNThing.mm'), 'objcpp')
  t.assert.equal(fmt('ios/Podfile'), 'podfile')
  t.assert.equal(fmt('Gemfile'), 'gemfile')
  t.assert.equal(fmt('Gemfile.lock'), 'gemfile-lock')
  t.assert.equal(fmt('android/build.gradle'), 'gradle')
  t.assert.equal(fmt('android/AndroidManifest.xml'), 'xml')
  t.assert.equal(fmt('gradlew'), 'shell')
  t.assert.equal(fmt('ios/gen_headers.py'), 'python')
  t.assert.equal(fmt('.env'), 'env')
  t.assert.equal(fmt('apple-app-site-association'), 'json')
  // All are code -> all entries, none in a resources bundle.
  t.assert.ok(!existsSync(join(tmp, 'dist/res.br')), 'native build inputs are code, not resources')
}))

const BPLIST = Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])])

test('addCommand carries a BINARY plist as a declared resource; a text plist stays xml code', withTmp(async (t, tmp) => {
  // A `.plist` classifies as 'xml' CODE, which is stored as a UTF-8 string -- so a binary plist
  // (bplist00) used to abort `add` on the UTF-8 check even with `plist` declared, because the code
  // branch was taken before the resource branch. It is now routed to the resource path as base64.
  seed(tmp, { bundleFile: 'dist/code.br', resourcesBundleFile: 'dist/res.br', resources: ['plist'] })
  writeFileSync(join(tmp, 'Binary.plist'), BPLIST)
  writeFileSync(join(tmp, 'Text.plist'), '<?xml version="1.0"?>\n<plist><dict/></plist>\n')
  addCommand({ cwd: tmp, entries: ['Binary.plist', 'Text.plist'] })

  const res = decode(join(tmp, 'dist/res.br'))
  t.assert.equal(res.formats.get('Binary.plist'), 'resource:base64')
  t.assert.deepStrictEqual(Buffer.from(res.modules.get('.').files['Binary.plist'], 'base64'), BPLIST)
  // The TEXT plist is unaffected: still code, tagged xml.
  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.equal(code.formats.get('Text.plist'), 'xml')
  t.assert.equal(res.formats.get('Text.plist'), undefined, 'a text plist is not a resource')
}))

test('addCommand rejects a BINARY plist that is not declared in resources, with actionable guidance', withTmp(async (t, tmp) => {
  // Undeclared, an opaque binary must not be packed silently -- and the error should say what to do
  // rather than the old, confusing "not valid UTF-8 (format 'xml')".
  seed(tmp, { bundleFile: 'dist/code.br' }) // no `plist` in resources
  writeFileSync(join(tmp, 'Binary.plist'), BPLIST)
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['Binary.plist'] }), /neither a recognized source file nor a declared resource/u)
}))

test('addCommand records a .patch unified diff as `patch` code, stored raw as UTF-8', withTmp(async (t, tmp) => {
  // A unified diff (pnpm patchedDependencies, patch-package) is a text build input in its own right,
  // so it is CODE tagged 'patch' -- stored raw, no `resources` entry needed.
  const diff = '--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-const x = 1\n+const x = 2\n'
  seed(tmp, { bundleFile: 'dist/code.br' })
  mkdirSync(join(tmp, 'patches'), { recursive: true })
  writeFileSync(join(tmp, 'patches', 'dep@1.0.0.patch'), diff)
  addCommand({ cwd: tmp, entries: ['patches/dep@1.0.0.patch'] })

  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.equal(code.formats.get('patches/dep@1.0.0.patch'), 'patch')
  t.assert.equal(code.modules.get('.').files['patches/dep@1.0.0.patch'], diff, 'stored raw as UTF-8, not base64')

  // A patch is UTF-8 text by definition here: non-UTF-8 bytes fail closed like any other source file.
  writeFileSync(join(tmp, 'patches', 'latin1.patch'), Buffer.concat([Buffer.from('+// caf'), Buffer.from([0xe9]), Buffer.from('\n')]))
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['patches/latin1.patch'] }), /not valid UTF-8 \(format 'patch'\)/u)
}))

test('addCommand carries .nvmrc, .ruby-version and .bundle/config as resources with no `resources` entry', withTmp(async (t, tmp) => {
  seed(tmp, { bundleFile: 'dist/code.br', resourcesBundleFile: 'dist/res.br' })
  mkdirSync(join(tmp, '.bundle'), { recursive: true })
  writeFileSync(join(tmp, '.nvmrc'), '24\n')
  writeFileSync(join(tmp, '.ruby-version'), '3.3.5\n')
  writeFileSync(join(tmp, '.bundle', 'config'), 'BUNDLE_PATH: "vendor/bundle"\n')
  addCommand({ cwd: tmp, entries: ['.nvmrc', '.ruby-version', '.bundle/config'] })

  const res = decode(join(tmp, 'dist/res.br'))
  for (const rel of ['.nvmrc', '.ruby-version', '.bundle/config']) t.assert.equal(res.formats.get(rel), 'resource', rel)
  // Only in Bundler's dir: a `config` elsewhere is still undeclared.
  writeFileSync(join(tmp, 'src', 'config'), 'x\n')
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/config'] }), /src\/config is neither a recognized source file nor a declared resource/u)
}))

test('addCommand still captures an explicitly-listed .env (manual add is a deliberate choice)', withTmp(async (t, tmp) => {
  // Automated capture skips the whole env family, but an explicit `stasis add` is the user opting
  // in -- basename AND extension family must still be recorded as 'env' code (classifyFormat keeps
  // tagging them).
  seed(tmp, { bundleFile: 'dist/code.br' })
  writeFileSync(join(tmp, '.env'), 'API_KEY=secret\n')
  writeFileSync(join(tmp, 'web.env'), 'PORT=80\n')
  addCommand({ cwd: tmp, entries: ['.env', 'web.env'] })
  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.equal(code.formats.get('.env'), 'env', 'an explicitly added .env is captured as env code')
  t.assert.equal(code.formats.get('web.env'), 'env', 'an explicitly added *.env is captured as env code')
  t.assert.equal(code.modules.get('.').files['.env'], 'API_KEY=secret\n')
  t.assert.equal(code.modules.get('.').files['web.env'], 'PORT=80\n')
  t.assert.ok(!existsSync(join(tmp, 'dist/res.br')), 'env files are code, not resources')
}))

test('addCommand attributes packed files to the `add` consumer in `reason`', withTmp(async (t, tmp) => {
  seed(tmp)
  addCommand({ cwd: tmp, entries: ['src/a.js', 'src/icon.svg'] })
  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.deepStrictEqual(Object.keys(code.reason), ['add'], 'add attributes under `add`, not `bundle`')
  t.assert.deepStrictEqual(code.reason.add.toSorted(), ['src/a.js'])
  const res = decode(join(tmp, 'dist/res.br'))
  t.assert.deepStrictEqual(Object.keys(res.reason), ['add'])
  t.assert.deepStrictEqual(res.reason.add.toSorted(), ['src/icon.svg'])
}))

test('addCommand is additive across runs (merges into each split bundle)', withTmp(async (t, tmp) => {
  seed(tmp)
  addCommand({ cwd: tmp, entries: ['src/a.js', 'src/icon.svg'] })
  addCommand({ cwd: tmp, entries: ['src/b.cjs', 'src/logo.png'] })
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/code.br'), ['src/a.js', 'src/b.cjs'])
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/res.br'), ['src/icon.svg', 'src/logo.png'])
}))

test('addCommand preserves an existing bundle’s entries and adds none of its own', withTmp(async (t, tmp) => {
  seed(tmp, { bundleFile: 'dist/code.br' })
  // A pre-existing bundle that declares src/a.js as an entry, as a deep `stasis bundle` would.
  const prior = new Bundle({
    config: { scope: 'full' },
    entries: new Set(['src/a.js']),
    modules: new Map([['.', { name: 'app', version: '1.0.0', files: { 'src/a.js': readFileSync(join(tmp, 'src/a.js'), 'utf8') } }]]),
    formats: new Map([['src/a.js', 'module']]),
    imports: new Map(),
  })
  mkdirSync(join(tmp, 'dist'), { recursive: true })
  writeFileSync(join(tmp, 'dist/code.br'), brotliCompressSync(prior.serialize()))

  addCommand({ cwd: tmp, entries: ['src/b.cjs'] })
  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.deepStrictEqual(Object.keys(code.modules.get('.').files).toSorted(), ['src/a.js', 'src/b.cjs'])
  t.assert.deepStrictEqual([...code.entries], ['src/a.js'], 'the deep entry is preserved; add adds none')
}))

test('addCommand expands a directory entry to the files under it (recursive glob)', withTmp(async (t, tmp) => {
  seed(tmp)
  rmSync(join(tmp, 'src', 'data.txt')) // undeclared -- would be refused if swept in
  mkdirSync(join(tmp, 'src', 'nested'), { recursive: true }) // prove the glob recurses
  writeFileSync(join(tmp, 'src', 'nested', 'c.mjs'), 'export const c = 3\n')
  addCommand({ cwd: tmp, entries: ['src'] })

  // Every file under src/ is classified and split, at any depth.
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/code.br'), ['src/a.js', 'src/b.cjs', 'src/nested/c.mjs'])
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/res.br'), ['src/icon.svg', 'src/logo.png'])
}))

test('addCommand refuses an undeclared file swept in by a directory entry', withTmp(async (t, tmp) => {
  seed(tmp) // src/data.txt is present and .txt is not declared
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src'] }), /src\/data\.txt is neither a recognized source file nor a declared resource/)
}))

// A sweep is an automated capture, so it drops the auto-excluded set BEFORE the resources check --
// including files that classify as code, which nothing else would stop.
// Every file seedExcluded plants that a sweep of src/ must drop -- by its own name, or because the
// sweep would have to descend through an excluded dir to reach it. `src/.env` and `src/.bundle/config`
// (Bundler's settings, which can hold a gem source's credentials) are NOT here: glob's dotfile rule
// hides them, so they never reach the filter to be counted.
const EXCLUDED = [
  'src/types.d.ts', 'src/nested/legacy.d.mts', // types only, erased at runtime
  'src/web.env', // secrets
  'src/a.js.map', 'src/index.js.flow', 'src/README.md', 'src/LICENSE', 'src/build.log', // native-capture noise
  'src/examples/demo.js', 'src/examples/__tests__/demo.test.js', 'src/__mocks__/fs.js', // excluded subtrees
]
const seedExcluded = (tmp) => {
  rmSync(join(tmp, 'src', 'data.txt')) // undeclared -- would fail the resources check if swept in
  mkdirSync(join(tmp, 'src', 'nested'), { recursive: true })
  mkdirSync(join(tmp, 'src', 'examples', '__tests__'), { recursive: true })
  mkdirSync(join(tmp, 'src', '__mocks__'), { recursive: true })
  mkdirSync(join(tmp, 'src', '.bundle'), { recursive: true })
  for (const rel of [...EXCLUDED, 'src/.env', 'src/.bundle/config']) writeFileSync(join(tmp, rel), `// ${rel}\n`)
}

test('addCommand auto-excludes declarations, secrets, native noise, and whole dirs from a sweep', withTmp(async (t, tmp) => {
  seed(tmp)
  seedExcluded(tmp)
  addCommand({ cwd: tmp, entries: ['src'] })

  // Only the real source survives the filter: a `.d.ts` would otherwise be packed as
  // `module-typescript` code, a `web.env` as `env` code carrying secrets, and the `examples/`,
  // `examples/__tests__/` and `__mocks__/` trees would come along as ordinary modules.
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/code.br'), ['src/a.js', 'src/b.cjs'])
  // The declared resources are untouched by the filter -- they still go through the resources check.
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/res.br'), ['src/icon.svg', 'src/logo.png'])
}))

test('addCommand sweeps an excluded directory the caller named itself', withTmp(async (t, tmp) => {
  // The dir rules describe what a sweep may DESCEND into, so they apply below the named root only:
  // pointing `add` at `src/examples` is asking for it.
  seed(tmp)
  seedExcluded(tmp)
  addCommand({ cwd: tmp, entries: ['src/examples'] })
  // Its own files are swept in; a nested excluded dir (`__tests__`) is still not descended into.
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/code.br'), ['src/examples/demo.js'])
}))

test('addCommand honours a named subtree the same run also swept past', withTmp(async (t, tmp) => {
  // `src` reaches src/examples/demo.js through an excluded segment, `src/examples` reaches it
  // directly -- the nearer root wins whichever order they're listed in.
  seed(tmp)
  seedExcluded(tmp)
  for (const entries of [['src', 'src/examples'], ['src/examples', 'src']]) {
    rmSync(join(tmp, 'dist'), { recursive: true, force: true })
    addCommand({ cwd: tmp, entries })
    t.assert.deepStrictEqual(
      packedFiles(tmp, 'dist/code.br'),
      ['src/a.js', 'src/b.cjs', 'src/examples/demo.js'],
      `entries: ${entries.join(' ')}`,
    )
  }
}))

test('addCommand still adds an auto-excluded file that is named explicitly', withTmp(async (t, tmp) => {
  // The filter applies to what a sweep FINDS, never to what the caller asks for by name.
  seed(tmp)
  seedExcluded(tmp)
  addCommand({ cwd: tmp, entries: ['src/types.d.ts', 'src/web.env', 'src/.env'] })
  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.deepStrictEqual(Object.keys(code.modules.get('.').files).toSorted(), ['src/.env', 'src/types.d.ts', 'src/web.env'])
  t.assert.equal(code.formats.get('src/types.d.ts'), 'module-typescript')
  t.assert.equal(code.formats.get('src/web.env'), 'env')
}))

test('addCommand keeps an explicitly named file the same run also sweeps', withTmp(async (t, tmp) => {
  // Named AND found: explicit wins, so the file is added (once) rather than filtered out.
  seed(tmp)
  seedExcluded(tmp)
  addCommand({ cwd: tmp, entries: ['src', 'src/types.d.ts'] })
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/code.br'), ['src/a.js', 'src/b.cjs', 'src/types.d.ts'])
}))

test('addCommand keeps auto-excluding a swept file whose extension is declared in resources', withTmp(async (t, tmp) => {
  // `resources` decides what a file IS once the sweep offers it -- it is not an opt-in to the sweep.
  // Naming the file is the only way in, and then the declaration is what makes it a resource.
  seed(tmp, { bundleFile: 'dist/code.br', resources: ['svg', 'png', 'map', 'md'] })
  seedExcluded(tmp)
  addCommand({ cwd: tmp, entries: ['src'] })
  const swept = decode(join(tmp, 'dist/code.br'))
  t.assert.equal(swept.formats.get('src/a.js.map'), undefined, 'a declared .map is still not swept in')
  t.assert.equal(swept.formats.get('src/README.md'), undefined)

  addCommand({ cwd: tmp, entries: ['src/a.js.map', 'src/README.md'] })
  const named = decode(join(tmp, 'dist/code.br'))
  t.assert.equal(named.formats.get('src/a.js.map'), 'resource', 'naming it adds it, as the declared resource')
  t.assert.equal(named.formats.get('src/README.md'), 'resource')
}))

test('addCommand never sweeps in its own outputs, so `add .` is repeatable', withTmp(async (t, tmp) => {
  // `add .` would otherwise attest the bundle/lockfile this very run writes -- a self-reference whose
  // bytes change as it is written, so the next run conflicts with the recorded copy.
  seed(tmp, { bundleFile: 'dist/code.br', resources: ['svg', 'png'] })
  seedExcluded(tmp)
  writeLock(tmp, [['src/a.js', 'module']])
  addCommand({ cwd: tmp, entries: ['.'] })
  const files = packedFiles(tmp, 'dist/code.br')
  t.assert.ok(files.includes('package.json') && files.includes('stasis.config.json'), 'ordinary root files are swept in')
  t.assert.ok(!files.includes('dist/code.br'), 'the configured bundle target is never attested')
  t.assert.ok(!files.includes('stasis.lock.json'), 'the lockfile is never attested')
  // Repeatable: the second run finds the artifacts on disk and still adds nothing new.
  addCommand({ cwd: tmp, entries: ['.'] })
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/code.br'), files)
}))

test('addCommand errors when a directory matched only auto-excluded files', withTmp(async (t, tmp) => {
  seed(tmp)
  mkdirSync(join(tmp, 'types'), { recursive: true })
  writeFileSync(join(tmp, 'types', 'index.d.ts'), 'export type T = string\n')
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['types'] }),
    /no files to add \(directory entries matched only auto-excluded files: types\/index\.d\.ts\)/)
}))

test('addCommand reports every offender in the swept set at once, and writes nothing', withTmp(async (t, tmp) => {
  // Validation covers the WHOLE set before any target is touched, so one run names all the
  // undeclared files instead of one per re-run -- and leaves no half-written bundle behind.
  seed(tmp)
  writeFileSync(join(tmp, 'src', 'more.txt'), 'hi\n')
  writeFileSync(join(tmp, 'src', 'notes.rst'), 'hi\n')
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src'] }), (err) => {
    t.assert.match(err.message, /3 files are neither recognized source files nor declared resources/)
    t.assert.match(err.message, /src\/data\.txt, src\/more\.txt, src\/notes\.rst/)
    return true
  })
  t.assert.ok(!existsSync(join(tmp, 'dist/code.br')), 'a failed validation writes no bundle')
  t.assert.ok(!existsSync(join(tmp, 'dist/res.br')))
}))

test('addCommand reports several missing files together', withTmp(async (t, tmp) => {
  seed(tmp)
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/nope.js', 'src/gone.js'] }),
    /2 files not found: src\/gone\.js, src\/nope\.js/)
}))

test('addCommand buckets a node_modules file into its own npm package bucket', withTmp(async (t, tmp) => {
  seed(tmp)
  addCommand({ cwd: tmp, entries: ['src/a.js', 'node_modules/dep/index.js'] })
  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.deepStrictEqual([...code.modules.keys()].toSorted(), ['.', 'node_modules/dep'])
  const dep = code.modules.get('node_modules/dep')
  t.assert.equal(dep.name, 'dep')
  t.assert.equal(dep.version, '2.0.0')
  t.assert.equal(dep.ecosystem, 'npm')
}))

test('addCommand only writes the bundle for the kind of files given', withTmp(async (t, tmp) => {
  seed(tmp)
  addCommand({ cwd: tmp, entries: ['src/a.js'] }) // code only
  t.assert.ok(existsSync(join(tmp, 'dist/code.br')))
  t.assert.ok(!existsSync(join(tmp, 'dist/res.br')), 'no resources bundle when no resources were added')
}))

// --- addCommand: lockfile update --------------------------------------------

test('addCommand updates an existing stasis.lock.json (one lockfile covers both split targets)', withTmp(async (t, tmp) => {
  seed(tmp)
  // Present lockfile already attesting src/a.js; add merges the new files' integrities in.
  writeLock(tmp, [['src/a.js', 'module']])
  addCommand({ cwd: tmp, entries: ['src/b.cjs', 'src/icon.svg'] })

  const lock = Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(Object.keys(lock.modules.get('.').files).toSorted(), ['src/a.js', 'src/b.cjs', 'src/icon.svg'])
  // Integrity is hashed from the raw bytes (so a frozen run reading disk matches).
  t.assert.equal(lock.modules.get('.').files['src/b.cjs'], sha512integrity(readFileSync(join(tmp, 'src/b.cjs'))))
  t.assert.equal(lock.formats.get('src/b.cjs'), 'commonjs')
  t.assert.equal(lock.formats.get('src/icon.svg'), 'resource')
  // add adds no entries: only the pre-existing src/a.js stays an entry (src/b.cjs is attested, not an entry).
  t.assert.deepStrictEqual([...lock.entries].toSorted(), ['src/a.js'])
}))

test('addCommand never creates a lockfile when none is present', withTmp(async (t, tmp) => {
  seed(tmp)
  addCommand({ cwd: tmp, entries: ['src/a.js'] })
  t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')), 'no lockfile is created')
}))

test('addCommand refuses to update a lockfile when the same path attests different bytes', withTmp(async (t, tmp) => {
  seed(tmp)
  writeLock(tmp, [['src/a.js', 'module']])
  writeFileSync(join(tmp, 'src', 'a.js'), 'export const a = 999\n') // bytes now differ from the lockfile
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/a.js'] }), /content mismatch|integrity/i)
  // Every target's merge is computed before the first write, so the refused run left NO bundle
  // behind: the project stays consistent instead of carrying a bundle its lockfile never got.
  t.assert.ok(!existsSync(join(tmp, 'dist/code.br')), 'a conflicting lockfile aborts before any write')
}))

// --- addCommand: config + classification errors -----------------------------

test('addCommand requires a stasis.config.json', withTmp(async (t, tmp) => {
  seed(tmp, null) // no config
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/a.js'] }), /requires a stasis\.config\.json/)
}))

test('addCommand overrides a payload-free stat:file record already in the target bundle', withTmp(async (t, tmp) => {
  seed(tmp, { bundleFile: 'dist/code.br' })
  // Simulate a prior `stasis run --fs` capture: the target bundle attests src/a.js as a
  // bytes-free stat:file record. Adding the real file must upgrade it, not conflict.
  const prior = new Bundle({ config: { scope: 'full' }, formats: new Map([['src/a.js', 'stat:file']]) })
  mkdirSync(join(tmp, 'dist'), { recursive: true })
  writeFileSync(join(tmp, 'dist/code.br'), brotliCompressSync(prior.serialize()))
  addCommand({ cwd: tmp, entries: ['src/a.js'] })
  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.equal(code.formats.get('src/a.js'), 'module', 'the real format supersedes the stat record')
  t.assert.equal(code.modules.get('.').files['src/a.js'], 'export const a = 1\n')
}))

test('addCommand refuses a file that is neither source nor a declared resource', withTmp(async (t, tmp) => {
  seed(tmp)
  t.assert.throws(
    () => addCommand({ cwd: tmp, entries: ['src/data.txt'] }),
    /src\/data\.txt is neither a recognized source file nor a declared resource/,
  )
}))

test('addCommand rejects a config whose two split targets resolve to the same file', withTmp(async (t, tmp) => {
  // Distinct as strings ('./dist/x.br' vs 'dist/x.br') but the same canonical path -- the
  // code and resources bundles have incompatible shapes, so one file can't be both.
  seed(tmp, { bundleFile: 'dist/x.br', resourcesBundleFile: './dist/x.br', resources: ['svg'] })
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/a.js'] }), /must name distinct paths/)
}))

test('addCommand defaults a missing bundleFile to stasis.code.br', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['svg'] }) // config present, but no bundleFile / resourcesBundleFile
  addCommand({ cwd: tmp, entries: ['src/a.js'] })
  const code = decode(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(Object.keys(code.modules.get('.').files), ['src/a.js'])
  t.assert.equal(code.formats.get('src/a.js'), 'module')
}))

test('addCommand takes an empty bundleFile as unset, as stasis run does', withTmp(async (t, tmp) => {
  seed(tmp, { bundleFile: '' })
  addCommand({ cwd: tmp, entries: ['src/a.js'] })
  t.assert.deepStrictEqual(packedFiles(tmp, 'stasis.code.br'), ['src/a.js'])
}))

test('addCommand without a resourcesBundleFile writes resources into bundleFile (non-split)', withTmp(async (t, tmp) => {
  seed(tmp, { bundleFile: 'dist/code.br', resources: ['svg', 'png'] }) // no resourcesBundleFile
  addCommand({ cwd: tmp, entries: ['src/a.js', 'src/icon.svg', 'src/logo.png'] })
  t.assert.ok(!existsSync(join(tmp, 'dist/res.br')), 'no separate resources bundle in non-split mode')
  // Code and declared resources coexist in the one bundle; add records no entries.
  const bundle = decode(join(tmp, 'dist/code.br'))
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/a.js', 'src/icon.svg', 'src/logo.png'])
  t.assert.equal(bundle.entries.size, 0, 'add files are attested, never entries')
  t.assert.equal(bundle.formats.get('src/icon.svg'), 'resource')
  t.assert.equal(bundle.formats.get('src/logo.png'), 'resource:base64')
}))

test('addCommand rejects a missing file, an escaping path, and a symlink escaping the root', withTmp(async (t, tmp) => {
  seed(tmp)
  t.assert.throws(() => addCommand({ cwd: tmp, entries: [] }), /at least one file/)
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/nope.js'] }), /file not found: src\/nope\.js/)
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['../outside.js'] }), /Entry escapes baseDir/)

  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'secret.js'), 'export const s = 1\n')
    symlinkSync(join(outside, 'secret.js'), join(tmp, 'link.js'))
    t.assert.throws(() => addCommand({ cwd: tmp, entries: ['link.js'] }), /symlink escaping bundle root/)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

// --- CLI: stasis-core add ---------------------------------------------------

test('CLI (stasis-core): add splits into the configured bundles', withTmp(async (t, tmp) => {
  seed(tmp)
  const r = runCli(coreCli, ['add', 'src/a.js', 'src/icon.svg'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis-core\] add: \+1 source \(1 total\) -> dist\/code\.br; \+1 resource \(1 total\) -> dist\/res\.br/)
  t.assert.ok(existsSync(join(tmp, 'dist/code.br')) && existsSync(join(tmp, 'dist/res.br')))
}))

test('CLI (stasis-core): add expands a directory argument', withTmp(async (t, tmp) => {
  seed(tmp)
  rmSync(join(tmp, 'src', 'data.txt'))
  const r = runCli(coreCli, ['add', 'src'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.deepStrictEqual(packedFiles(tmp, 'dist/code.br'), ['src/a.js', 'src/b.cjs'])
}))

test('CLI (stasis-core): add reports what a directory sweep auto-excluded', withTmp(async (t, tmp) => {
  // Dropped files are counted in the summary, never skipped silently -- so a missing file is
  // explainable (and can be forced in by naming it).
  seed(tmp)
  seedExcluded(tmp)
  const r = runCli(coreCli, ['add', 'src'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  // src/.env is not in the count: glob's dotfile rule never offers it to the filter.
  t.assert.match(r.stderr, new RegExp(String.raw`\+2 source \(2 total\) -> dist/code\.br; \+2 resource \(2 total\) -> dist/res\.br; skipped ${EXCLUDED.length} auto-excluded`, 'u'))
}))

test('CLI (stasis-core): add with no file, an option, or no config errors', withTmp(async (t, tmp) => {
  seed(tmp)
  t.assert.equal(runCli(coreCli, ['add'], { cwd: tmp }).status, 1)
  const opt = runCli(coreCli, ['add', '--output=x', 'src/a.js'], { cwd: tmp })
  t.assert.equal(opt.status, 1)
  t.assert.match(opt.stderr, /add takes no option but --lockfile-only/)

  rmSync(join(tmp, 'stasis.config.json'))
  const noCfg = runCli(coreCli, ['add', 'src/a.js'], { cwd: tmp })
  t.assert.equal(noCfg.status, 1)
  t.assert.match(noCfg.stderr, /requires a stasis\.config\.json/)
}))

test('addCommand lockfileOnly writes the lockfile alone: the one there, merged, else one of the bundles as the add leaves them', withTmp(async (t, tmp) => {
  seed(tmp)
  t.mock.method(console, 'warn', () => {})
  const lockPath = join(tmp, 'stasis.lock.json')
  const recorded = () => Object.keys(Lockfile.parse(readFileSync(lockPath, 'utf8')).modules.get('.').files).toSorted()
  addCommand({ cwd: tmp, entries: ['src/a.js'] })
  t.assert.ok(!existsSync(lockPath), 'none written without it, where none is')
  const code = readFileSync(join(tmp, 'dist/code.br'))
  addCommand({ cwd: tmp, entries: ['src/icon.svg'], lockfileOnly: true })
  t.assert.deepStrictEqual(recorded(), ['src/a.js', 'src/icon.svg'], 'of the bundle there too')
  t.assert.equal(Lockfile.parse(readFileSync(lockPath, 'utf8')).modules.get('.').files['src/icon.svg'], sha512integrity(readFileSync(join(tmp, 'src/icon.svg'))))
  t.assert.deepStrictEqual(readFileSync(join(tmp, 'dist/code.br')), code)
  t.assert.ok(!existsSync(join(tmp, 'dist/res.br')), 'no bundle written')
  addCommand({ cwd: tmp, entries: ['src/b.cjs'], lockfileOnly: true })
  t.assert.deepStrictEqual(recorded(), ['src/a.js', 'src/b.cjs', 'src/icon.svg'])
  t.assert.deepStrictEqual(readFileSync(join(tmp, 'dist/code.br')), code)
  // One it records otherwise refused, nothing written.
  const before = readFileSync(lockPath, 'utf8')
  writeFileSync(join(tmp, 'src', 'a.js'), 'export const a = 2\n')
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/a.js'], lockfileOnly: true }), /src\/a\.js/u)
  t.assert.equal(readFileSync(lockPath, 'utf8'), before)
  // The CLI takes it, and no other option.
  const r = runCli(stasisCli, ['add', '--lockfile-only', 'src/logo.png'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /^\[stasis\] add: \+1 \(4 total\) -> stasis\.lock\.json\n$/u)
  t.assert.ok(!existsSync(join(tmp, 'dist/res.br')))
  t.assert.match(runCli(stasisCli, ['add', '--lockfile-only', '--output=x', 'src/logo.png'], { cwd: tmp }).stderr, /add takes no option but --lockfile-only/u)
}))

test('addCommand lockfileOnly holds the lockfile it writes, of a bundle the add leaves alone too, to the policy', withTmp(async (t, tmp) => {
  seed(tmp)
  t.mock.method(console, 'warn', () => {})
  addCommand({ cwd: tmp, entries: ['src/icon.svg'] })
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ ...CONFIG, disallowedPaths: ['src/icon.svg'] }))
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/a.js'], lockfileOnly: true }), /src\/icon\.svg/u)
  t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')), 'nothing written')
  t.assert.ok(!existsSync(join(tmp, 'dist/code.br')))
}))

// --- CLI: stasis add --------------------------------------------------------

test('CLI (stasis): add delegates to the same core implementation', withTmp(async (t, tmp) => {
  seed(tmp)
  const r = runCli(stasisCli, ['add', 'src/b.cjs', 'src/logo.png'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] add:/)
  t.assert.equal(decode(join(tmp, 'dist/code.br')).formats.get('src/b.cjs'), 'commonjs')
  t.assert.equal(decode(join(tmp, 'dist/res.br')).formats.get('src/logo.png'), 'resource:base64')
}))

test('CLI (stasis): the deep bundle command no longer accepts --shallow', withTmp(async (t, tmp) => {
  seed(tmp)
  const r = runCli(stasisCli, ['bundle', '--shallow', 'src/a.js'], { cwd: tmp })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Unknown option|Error/)
}))

test('addCommand records .jsx/.tsx as source with no loader format, as the runtime and `stasis bundle` do', withTmp(async (t, tmp) => {
  seed(tmp)
  writeFileSync(join(tmp, 'src', 'App.jsx'), 'export const App = () => <div />\n')
  writeFileSync(join(tmp, 'src', 'Comp.tsx'), 'export const Comp = (): null => null\n')
  addCommand({ cwd: tmp, entries: ['src/App.jsx', 'src/Comp.tsx'] })
  const code = decode(join(tmp, 'dist/code.br'))
  t.assert.deepStrictEqual(Object.keys(code.modules.get('.').files).toSorted(), ['src/App.jsx', 'src/Comp.tsx'])
  t.assert.equal(code.modules.get('.').files['src/App.jsx'], 'export const App = () => <div />\n')
  // A JS-family file whose loader format nothing here decides: attested without one, never as a resource.
  t.assert.equal(code.formats.has('src/App.jsx'), false)
  t.assert.equal(code.formats.has('src/Comp.tsx'), false)
  t.assert.equal(existsSync(join(tmp, 'dist/res.br')), false)
}))

test('stasis add reads and writes a .stasis.tgz: named by bundleFile, by stasis.config.json\'s format, or the stasis.tgz there; stasis-core add refuses one', withTmp((t, tmp) => {
  const files = (rel) => [...parseFile(join(tmp, rel)).sources.keys()].toSorted()
  const gzip = (rel) => readFileSync(join(tmp, rel)).subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))
  seed(tmp, { bundleFile: 'dist/app.stasis.tgz' })
  const first = runCli(stasisCli, ['add', 'src/a.js'], { cwd: tmp })
  t.assert.equal(first.status, 0, first.stderr)
  const added = runCli(stasisCli, ['add', 'src/b.cjs'], { cwd: tmp })
  t.assert.equal(added.status, 0, added.stderr)
  t.assert.deepStrictEqual([gzip('dist/app.stasis.tgz'), files('dist/app.stasis.tgz')], [true, ['src/a.js', 'src/b.cjs']], 'read back, added to, written again')

  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ format: 'tgz' }))
  t.assert.equal(runCli(stasisCli, ['add', 'src/a.js'], { cwd: tmp }).status, 0)
  t.assert.deepStrictEqual([gzip('stasis.tgz'), files('stasis.tgz')], [true, ['src/a.js']])
  // No format: the stasis.tgz there is the bundle, as a run finds it.
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({}))
  t.assert.equal(runCli(stasisCli, ['add', 'src/b.cjs'], { cwd: tmp }).status, 0)
  t.assert.deepStrictEqual([files('stasis.tgz'), existsSync(join(tmp, 'stasis.code.br'))], [['src/a.js', 'src/b.cjs'], false])

  const core = runCli(coreCli, ['add', 'src/a.js'], { cwd: tmp })
  t.assert.notEqual(core.status, 0)
  t.assert.match(core.stderr, /stasis\.tgz: a \.stasis\.tgz needs stasis, not stasis-core/u)
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ format: 'tgz', bundleFile: 'app.br' }))
  const disagreeing = runCli(stasisCli, ['add', 'src/a.js'], { cwd: tmp })
  t.assert.notEqual(disagreeing.status, 0)
  t.assert.match(disagreeing.stderr, /stasis\.config\.json: format=tgz, but 'app\.br' isn't a \.stasis\.tgz/u)
}))

test('stasis add passes over a .stasis.tgz in a directory it sweeps, as over a stasis.code.br', withTmp((t, tmp) => {
  seed(tmp, { resources: ['svg', 'png', 'txt', 'tgz'] })
  writeFileSync(join(tmp, 'src', 'old.stasis.tgz'), Buffer.from([0x1f, 0x8b, 0]))
  const r = runCli(stasisCli, ['add', 'src'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /skipped 1 auto-excluded/u)
  t.assert.ok(!packedFiles(tmp, 'stasis.code.br').includes('src/old.stasis.tgz'))
}))

test('addCommand refuses a package.json that does not parse rather than reading it as commonjs or workspace@0.0.0', withTmp(async (t, tmp) => {
  seed(tmp)
  writeFileSync(join(tmp, 'package.json'), '{"name":"app","type":"module",}')
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src/a.js'] }), /package\.json is not valid JSON/u)
}))
