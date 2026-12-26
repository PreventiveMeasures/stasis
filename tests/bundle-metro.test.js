import { test } from 'node:test'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { diffCommand } from '../stasis/src/cmd/diff.js'
import { importTarget, jsProject, writeAssets } from './bundle-cmd.helper.js'
import { fixturePath, repoPath, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

const fieldsFixture = fixturePath('resolve-fields')

// The files of a package `name` at `dir`: its package.json, its `main` and `source` that.
const pkgFiles = (dir, name, main, source) => ({ [`${dir}/package.json`]: JSON.stringify({ name, version: '1.0.0', main }), [`${dir}/${main}`]: source })

test('buildBundle --metro refuses a specifier one platform resolves within the root and another outside it', withTmp(async (t, tmp) => {
  // ./dep is dep.ios.js on iOS, and on Android dep.android.js, linked out of the root: leaving that
  // out alone would have the edge collapse to dep.ios.js, served to Android too.
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'dep.js'), 'module.exports = "outside"\n')
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
    writeFileSync(join(tmp, 'index.js'), "require('./dep')\n")
    writeFileSync(join(tmp, 'dep.ios.js'), 'module.exports = "inside"\n')
    symlinkSync(join(outside, 'dep.js'), join(tmp, 'dep.android.js'))
    const options = { cwd: tmp, entries: ['index.js'], metro: true }
    await t.assert.rejects(
      () => buildBundle({ ...options, platforms: ['ios', 'android'] }),
      /\.\/dep from index\.js resolves within the project root in one context and outside it, at .*dep\.js, in another/,
    )
    // Each alone has nothing to split.
    t.assert.equal(importTarget(await buildBundle({ ...options, platforms: ['ios'] }), 'index.js', './dep'), 'dep.ios.js')
    t.assert.equal((await buildBundle({ ...options, platforms: ['android'] })).imports.get('*')?.get('index.js'), undefined)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

// --- Legacy-field / Metro resolution (`--mainFields`, `--metro --platforms`) ---
//
// These drive the legacy-field resolver (tests/resolve-fields.test.js covers it in
// isolation). The relevant fixtures live under tests/fixtures/resolve-fields:
// `entryfields` (mainFields entry), `redir` (browser object map incl. false->empty),
// `exportswins` (exports beats a browser main field), and platform-suffixed Button.*.
// A `--mainFields` edge is always flat; a `--metro` edge unflattens to a
// `{ platform: target }` map where the requested platforms diverge.

test('buildBundle --mainFields resolves entry fields, browser redirects, and empty stubs (flat edges)', async (t) => {
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] })
  const files = new Set(bundle.sources.keys())
  // entryfields picks its react-native entry; exportswins' exports beats its browser field.
  t.assert.ok(files.has('node_modules/entryfields/rn.js'))
  t.assert.ok(files.has('node_modules/exportswins/def.js'), 'no react-native condition here -> exports default')
  // browser object map: ./node-only.js -> browser-only.js; ./gone.js (relative) and the
  // bare `leftpad` (false) -> the synthetic empty module.
  t.assert.equal(importTarget(bundle, 'node_modules/redir/index.js', './node-only.js'), 'node_modules/redir/browser-only.js')
  t.assert.equal(importTarget(bundle, 'node_modules/redir/index.js', './gone.js'), '.stasis/empty-module.js')
  t.assert.equal(importTarget(bundle, 'node_modules/redir/index.js', 'leftpad'), '.stasis/empty-module.js')
  // The empty module is carried as a real, empty CJS file (attestable bytes).
  t.assert.equal(bundle.sources.get('.stasis/empty-module.js'), '')
  t.assert.equal(bundle.formats.get('.stasis/empty-module.js'), 'commonjs')
})

test('buildBundle asserts Node conditions only resolving as Node: --mainFields/--metro never take a node-first export', async (t) => {
  // nodefirst's `exports` (and its `#target` import, from internal.js) list `node` first, uuid's
  // shape: Node's resolution takes it whatever --conditions adds, as Node itself would.
  const entries = ['src/entry-node-first.js']
  const targets = (bundle) => [importTarget(bundle, 'src/entry-node-first.js', 'nodefirst'), importTarget(bundle, 'node_modules/nodefirst/internal.js', '#target')]
  const node = 'node_modules/nodefirst/node.js'
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries })), [node, node])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, conditions: ['browser'] })), [node, node])
  // A bundler's resolution asserts import/require, default and the extras, as esbuild, webpack and Metro do.
  const nf = (file) => `node_modules/nodefirst/${file}`
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['main'] })), [nf('default.js'), nf('default.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['browser', 'module', 'main'], conditions: ['browser'] })), [nf('browser.js'), nf('default.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, metro: true, platforms: ['ios', 'android'] })), [nf('rn.js'), nf('rn.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, metro: true, platforms: ['ios', 'web'] })), [{ ios: nf('rn.js'), web: nf('browser.js') }, nf('rn.js')])
})

test('buildBundle asserts `module` under --mainFields alone, as esbuild and webpack do', async (t) => {
  // modulecond's `exports` lists the bundler-only `module` condition first: esbuild and webpack
  // take it from an import and a require() alike, Node and Metro never do.
  const entries = ['src/entry-module-cond.js', 'src/entry-module-cond.cjs']
  const targets = (bundle) => entries.map((entry) => importTarget(bundle, entry, 'modulecond'))
  const mc = (file) => `node_modules/modulecond/${file}`
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries })), [mc('import.js'), mc('require.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, conditions: ['browser'] })), [mc('import.js'), mc('require.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['main'] })), [mc('module.js'), mc('module.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['browser', 'module', 'main'], conditions: ['browser'] })), [mc('module.js'), mc('module.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['main'], conditions: ['module'] })), [mc('module.js'), mc('module.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, metro: true, platforms: ['ios', 'web'] })), [mc('import.js'), mc('require.js')])
})

test('buildBundle --metro bundles every platform at once: union files, divergent edges unflatten', async (t) => {
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'android'] })
  const files = new Set(bundle.sources.keys())
  // Both platform variants are carried (the file set is the union across platforms).
  t.assert.ok(files.has('src/Button.ios.js') && files.has('src/Button.android.js'))
  // The divergent edge unflattens to a { platform: file } map keyed by the supplied platforms.
  t.assert.deepStrictEqual(importTarget(bundle, 'src/entry.js', './Button'), {
    android: 'src/Button.android.js',
    ios: 'src/Button.ios.js',
  })
  // An edge every platform agrees on stays flat. (--metro asserts react-native, so exports wins -> rn.js.)
  t.assert.equal(importTarget(bundle, 'src/entry.js', 'exportswins'), 'node_modules/exportswins/rn.js')
})

test('buildBundle --metro with a single platform never unflattens (stays flat)', async (t) => {
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios'] })
  t.assert.equal(importTarget(bundle, 'src/entry.js', './Button'), 'src/Button.ios.js')
})

test('buildBundle --metro applies Metro package-entry browser semantics END TO END', async (t) => {
  // Guards the `metro` wiring through bundleCommand -> buildResolvedJsBundle ->
  // createFieldResolver: without it this build resolves streampkg to stream.js and empties
  // entryfalse, so the assertions below discriminate the wiring, not just the unit behavior.
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry-browser-quirks.js'], metro: true, platforms: ['ios', 'android'] })
  const files = new Set(bundle.sources.keys())
  // Bare browser-map key redirects the package entry under --metro (Metro semantics).
  t.assert.equal(importTarget(bundle, 'src/entry-browser-quirks.js', 'streampkg'), 'node_modules/streampkg/vendor/sb.js')
  t.assert.ok(files.has('node_modules/streampkg/vendor/sb.js') && !files.has('node_modules/streampkg/stream.js'))
  // A browser-map false on the entry keeps main under --metro (no empty module involved).
  t.assert.equal(importTarget(bundle, 'src/entry-browser-quirks.js', 'entryfalse'), 'node_modules/entryfalse/fe.js')
  t.assert.ok(files.has('node_modules/entryfalse/fe.js') && !files.has('.stasis/empty-module.js'))
})

test('buildBundle --metro: a base .js can appear when one platform resolves to it', async (t) => {
  // ios resolves Button.ios.js; web has no Button.web.js and excludes .native, so it
  // resolves the base Button.js -- the edge unflattens and the base file is carried.
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'web'] })
  t.assert.deepStrictEqual(importTarget(bundle, 'src/entry.js', './Button'), {
    ios: 'src/Button.ios.js',
    web: 'src/Button.js',
  })
  t.assert.ok([...bundle.sources.keys()].includes('src/Button.js'))
})

cliTest('CLI: bundle --metro --platforms writes a bundle + lockfile that round-trip with the platform map', withTmp(async (t, tmp) => {
  const out = join(tmp, 'metro.br')
  const lock = join(tmp, 'metro.lock.json')
  const r = await runCli(
    ['bundle', '--metro', '--platforms=ios,android', `--lockfile=${lock}`, `--output=${out}`, 'src/entry.js'],
    { cwd: fieldsFixture },
  )
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('src/entry.js').get('./Button')), {
    android: 'src/Button.android.js',
    ios: 'src/Button.ios.js',
  })
  // The companion lockfile attests the same per-platform edge (by integrity).
  const lockfile = Lockfile.parse(readFileSync(lock, 'utf8'))
  const lt = lockfile.imports.get('*').get('src/entry.js').get('./Button')
  t.assert.ok(lt instanceof Map)
  t.assert.deepStrictEqual(Object.fromEntries(lt), { android: 'src/Button.android.js', ios: 'src/Button.ios.js' })
}))

cliTest('CLI: --platforms accepts repeats and comma lists, unioned', withTmp(async (t, tmp) => {
  const out = join(tmp, 'metro.br')
  const r = await runCli(
    ['bundle', '--metro', '--platforms=ios', '--platforms=ios,android', `--output=${out}`, 'src/entry.js'],
    { cwd: fieldsFixture },
  )
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  // Both platforms took effect (the edge unflattened across ios+android).
  t.assert.deepStrictEqual(Object.keys(Object.fromEntries(bundle.imports.get('*').get('src/entry.js').get('./Button'))), ['android', 'ios'])
}))

cliTest('CLI: a --metro bundle fails closed under plain --bundle=load', withTmp(async (t, tmp) => {
  const out = join(tmp, 'metro.br')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${out}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  // Its code carries a generic format, being Metro's to build -> a clear error from Node, not a crash.
  const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${out}`, 'src/entry.js'], { cwd: fieldsFixture })
  t.assert.notEqual(load.status, 0)
  t.assert.match(load.stderr, /cannot execute '.*src\/entry\.js': the bundle carries it as 'generic-javascript', for Metro/)
}))

cliTest('CLI: a --metro bundle verifies clean against its own companion lockfile at load (no ERR_ASSERTION)', withTmp(async (t, tmp) => {
  cpSync(fieldsFixture, tmp, { recursive: true })
  const bundlePath = join(tmp, 'stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })).status, 0)
  // `--lock=frozen` loads the bundle AND verifies it against the companion lockfile, so
  // the constructor cross-checks every edge; a per-platform edge is a Map on BOTH sides
  // and must compare STRUCTURALLY -- not throw ERR_ASSERTION on identical-but-distinct
  // Maps. The verification passes clean, then it fails closed at the entry (Metro's code,
  // which Node doesn't run) with the clean generic-format error -- never an assertion mismatch.
  const load = await runCli(['run', '--bundle=load', '--lock=frozen', `--bundle-file=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.notEqual(load.status, 0)
  t.assert.match(load.stderr, /the bundle carries it as 'generic-javascript'/)
  t.assert.doesNotMatch(load.stderr, /ERR_ASSERTION|mismatches the lockfile/)
}))

// --- Type-declaration entries are never resolution targets ---
//
// Some packages point an entry field at a `.d.ts` (e.g. `"main": "dist/index.d.ts"`). A declaration
// is types-only, erased at runtime, so resolving to it would bundle a file that isn't code. The
// resolvers refuse to land on one and probe the declaration-free stem instead, landing on the real
// sibling. Covers the field resolver (--metro); the Metro-resolver adapter gates the same way.
test('bundle --metro: a dep whose entry points at a .d.ts resolves to the real .js sibling', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0' }))
  mkdirSync(join(tmp, 'src'), { recursive: true })
  writeFileSync(join(tmp, 'src', 'entry.js'), "import 'react-native-typed'\nconsole.log('ok')\n")
  const dep = join(tmp, 'node_modules', 'react-native-typed')
  mkdirSync(join(dep, 'dist'), { recursive: true })
  // BOTH entry fields name the declaration -- the real module is the `.js` beside it.
  writeFileSync(join(dep, 'package.json'), JSON.stringify({
    name: 'react-native-typed', version: '1.0.0', main: 'dist/index.d.ts', 'react-native': 'dist/index.d.ts',
  }))
  writeFileSync(join(dep, 'dist', 'index.d.ts'), 'export declare const x: number\n')
  writeFileSync(join(dep, 'dist', 'index.js'), "module.exports = 'typed'\n")

  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], metro: true, platforms: ['ios'] })
  const files = new Set(Object.keys(bundle.modules.get('node_modules/react-native-typed').files))
  t.assert.ok(files.has('dist/index.js'), 'the real .js sibling is resolved and carried')
  t.assert.ok(!files.has('dist/index.d.ts'), 'the type-only declaration is NOT carried')
  t.assert.ok(bundle.sources.has('node_modules/react-native-typed/dist/index.js'))
  t.assert.ok(!bundle.sources.has('node_modules/react-native-typed/dist/index.d.ts'))
}))

// --- Native modules in a --metro bundle (ios/android sources + podspecs) ---
//
// A bundled React Native dependency's native build-input surface -- its podspec and
// everything under ios/ and android/ -- is consumed by CocoaPods/Xcode and Gradle, never
// by Metro, so no JS graph reaches it. `stasis bundle --metro` carries it for the bundled
// node_modules packages so the artifact can drive (or attest) the native build.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe])

 // non-UTF-8

// A React Native project: an app entry importing a native dependency (ios/android sources +
// podspec, plus a code file under ios/ and a build-output dir that must NOT be captured) and a
// JS-only dependency (no native surface). `main` fields keep Node/default resolution happy.
const writeRnFixture = (root) => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0' }))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'entry.js'), "import 'rn-native'\nimport 'js-only'\nimport 'react-native'\nconsole.log('ok')\n")

  // React Native core: reached via the JS graph, but its own podspecs live in scattered subdirs
  // (third-party-podspecs/, Libraries/*/) that must be discovered recursively.
  const core = join(root, 'node_modules', 'react-native')
  mkdirSync(join(core, 'third-party-podspecs'), { recursive: true })
  mkdirSync(join(core, 'Libraries', 'FBLazyVector'), { recursive: true })
  mkdirSync(join(core, 'sdks', 'hermes-engine'), { recursive: true })
  mkdirSync(join(core, 'sdks', 'hermesc', 'osx-bin'), { recursive: true })
  mkdirSync(join(core, 'ReactCommon', 'yoga', 'yoga'), { recursive: true })
  mkdirSync(join(core, 'sdks', 'hermes-engine', 'utils'), { recursive: true })
  mkdirSync(join(core, 'scripts'), { recursive: true })
  mkdirSync(join(core, 'React', 'Base'), { recursive: true })
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'react-native', version: '0.76.0', main: 'index.js' }))
  writeFileSync(join(core, 'index.js'), "module.exports = 'react-native'\n")
  writeFileSync(join(core, 'third-party-podspecs', 'DoubleConversion.podspec'), "Pod::Spec.new { |s| s.name = 'DoubleConversion' }\n")
  writeFileSync(join(core, 'Libraries', 'FBLazyVector', 'FBLazyVector.podspec'), "Pod::Spec.new { |s| s.name = 'FBLazyVector' }\n")
  // A podspec that require_relatives a sibling Ruby helper -- both must be captured.
  writeFileSync(join(core, 'sdks', 'hermes-engine', 'hermes-engine.podspec'), 'require_relative "./hermes-utils.rb"\nPod::Spec.new { |s| s.name = "hermes-engine" }\n')
  writeFileSync(join(core, 'sdks', 'hermes-engine', 'hermes-utils.rb'), 'def hermes_tag; "x"; end\n')
  // Core is walked in full like any other native dep: native source anywhere in the tree is captured
  // (Yoga C++/cmake, the ObjC headers/impl under React/); a `.js` build script is force-included;
  // core's app JS and the prebuilt extensionless hermesc binary must stay out.
  writeFileSync(join(core, 'ReactCommon', 'yoga', 'yoga', 'Yoga.cpp'), '// yoga\n')
  writeFileSync(join(core, 'ReactCommon', 'yoga', 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.13)\n')
  writeFileSync(join(core, 'scripts', 'react_native_pods.rb'), 'def use_react_native!; end\n')
  writeFileSync(join(core, 'sdks', '.hermesversion'), 'hermes-2024-01-01\n')
  writeFileSync(join(core, 'React', 'RCTBridge.m'), '@implementation RCTBridge @end\n')
  writeFileSync(join(core, 'React', 'Base', 'RCTBridgeModule.h'), '#import <Foundation/Foundation.h>\n@protocol RCTBridgeModule\n@end\n')
  writeFileSync(join(core, 'sdks', 'hermes-engine', 'utils', 'replace_hermes_version.js'), 'module.exports = () => {}\n')
  writeFileSync(join(core, 'sdks', 'hermesc', 'osx-bin', 'hermesc'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe]))

  const dep = join(root, 'node_modules', 'rn-native')
  mkdirSync(join(dep, 'ios', 'RNThing.xcframework', 'ios-arm64'), { recursive: true }) // prebuilt bundle -> excluded whole
  mkdirSync(join(dep, 'android', 'src', 'main', 'jniLibs', 'arm64-v8a'), { recursive: true })
  mkdirSync(join(dep, 'android', 'build'), { recursive: true }) // build output -> excluded
  writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'rn-native', version: '3.1.0', main: 'index.js' }))
  writeFileSync(join(dep, 'index.js'), "module.exports = 'rn-native'\n") // reached by the graph
  writeFileSync(join(dep, 'RNThing.podspec'), 'Pod::Spec.new { |s| s.name = "RNThing" }\n')
  writeFileSync(join(dep, 'Extra.podspec.json'), JSON.stringify({ name: 'Extra', version: '1.0.0' })) // JSON podspec -> json
  writeFileSync(join(dep, 'ios', 'RNThing.h'), '#import <React/RCTBridgeModule.h>\n')
  writeFileSync(join(dep, 'ios', 'RNThing.mm'), '@implementation RNThing @end\n')
  writeFileSync(join(dep, 'ios', 'RNThing.swift'), 'import Foundation\nclass RNThing {}\n')
  writeFileSync(join(dep, 'ios', 'RNThing-Info.plist'), '<?xml version="1.0"?>\n<plist><dict/></plist>\n')
  writeFileSync(join(dep, 'ios', 'Main.storyboard'), '<?xml version="1.0"?>\n<document/>\n')
  writeFileSync(join(dep, 'ios', 'config.env'), 'API_URL=https://example.com\n')
  writeFileSync(join(dep, 'ios', 'util.c'), 'int rn_util(void) { return 0; }\n')
  writeFileSync(join(dep, 'ios', 'gen_headers.py'), 'print(1)\n')
  writeFileSync(join(dep, 'ios', 'Podfile'), "pod 'RNThing', :path => '.'\n")
  writeFileSync(join(dep, 'ios', 'Podfile.lock'), 'PODS:\n  - RNThing (3.1.0)\n')
  writeFileSync(join(dep, 'ios', 'logo.png'), PNG_BYTES) // a binary asset under ios/
  writeFileSync(join(dep, 'ios', 'helper.js'), 'export default 0\n') // CODE under ios/ -> skipped
  writeFileSync(join(dep, 'android', 'build.gradle'), 'apply plugin: "com.android.library"\n')
  writeFileSync(join(dep, 'android', 'src', 'main', 'AndroidManifest.xml'), '<manifest/>\n')
  writeFileSync(join(dep, 'android', 'build', 'generated.o'), 'BUILD OUTPUT') // excluded
  // Prebuilt/installed binary artifacts -- generated output, never captured:
  writeFileSync(join(dep, 'android', 'src', 'main', 'jniLibs', 'arm64-v8a', 'librnthing.so'), 'ELF\0\xff')
  writeFileSync(join(dep, 'ios', 'RNThing.xcframework', 'Info.plist'), '<plist/>\n') // text, but inside a skipped bundle dir
  writeFileSync(join(dep, 'ios', 'RNThing.xcframework', 'ios-arm64', 'RNThing.a'), '!<arch>\0\xff')
  // Non-build-input noise + an Xcode project bundle under ios/ -> excluded (RNThing-Info.plist is
  // written above as a kept build input; the Apple privacy manifest is kept here too).
  writeFileSync(join(dep, 'ios', 'README.md'), '# doc\n')
  writeFileSync(join(dep, 'ios', 'install.bat'), '@echo off\n')
  writeFileSync(join(dep, 'ios', 'RNThing.js.map'), '{"version":3}\n')
  writeFileSync(join(dep, 'ios', 'documentation.yml'), 'toc:\n  - name: Thing\n') // documentation.js config
  writeFileSync(join(dep, 'ios', 'RNThing.js.flow'), 'declare module.exports: any\n') // Flow declaration sidecar
  // A LOOSE Apple per-arch slice dir (not inside a `*.xcframework`): prebuilt output, pruned whole.
  mkdirSync(join(dep, 'ios', 'ios-arm64_x86_64-simulator'), { recursive: true })
  writeFileSync(join(dep, 'ios', 'ios-arm64_x86_64-simulator', 'Slice.h'), '// prebuilt slice header\n')
  // ...for EVERY Apple platform, not just ios (the older SDK-style names included).
  mkdirSync(join(dep, 'ios', 'tvos-arm64_x86_64-simulator'), { recursive: true })
  writeFileSync(join(dep, 'ios', 'tvos-arm64_x86_64-simulator', 'Slice.h'), '// tvos prebuilt slice\n')
  mkdirSync(join(dep, 'ios', 'appletvsimulator-x86_64'), { recursive: true })
  writeFileSync(join(dep, 'ios', 'appletvsimulator-x86_64', 'Slice.h'), '// legacy-named slice\n')
  // A compiler-emitted `.swiftdoc` sidecar (Xcode Quick Help only, never a build input).
  writeFileSync(join(dep, 'ios', 'RNThing.swiftdoc'), 'SWIFTDOC\0\xff')
  // A BINARY plist (bplist00): non-UTF-8, so it can't ride the `.plist`->xml code path. Opt-in via
  // --resources plist; the assertions below cover both the default (excluded) and opted-in cases.
  writeFileSync(join(dep, 'ios', 'Binary.plist'), Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])]))
  mkdirSync(join(dep, 'ios', 'RNThing.xcodeproj', 'project.xcworkspace'), { recursive: true })
  writeFileSync(join(dep, 'ios', 'RNThing.xcodeproj', 'project.pbxproj'), '// pbxproj\n')
  writeFileSync(join(dep, 'ios', 'RNThing.xcodeproj', 'project.xcworkspace', 'contents.xcworkspacedata'), '<Workspace/>\n')
  writeFileSync(join(dep, 'ios', 'PrivacyInfo.xcprivacy'), '<dict/>\n')

  const js = join(root, 'node_modules', 'js-only')
  mkdirSync(js, { recursive: true })
  writeFileSync(join(js, 'package.json'), JSON.stringify({ name: 'js-only', version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(js, 'index.js'), "module.exports = 'js-only'\n")
}

test('buildBundle --metro carries a bundled native dep\'s ios/android sources + podspec, skipping code + build output', withTmp(async (t, tmp) => {
  writeRnFixture(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'android'] })

  const mod = bundle.modules.get('node_modules/rn-native')
  t.assert.ok(mod, 'the native dep is a bundled module')
  const files = new Set(Object.keys(mod.files))
  // Native build inputs are carried alongside the graph-reached index.js.
  for (const f of ['index.js', 'RNThing.podspec', 'Extra.podspec.json', 'ios/RNThing.h', 'ios/RNThing.mm', 'ios/RNThing.swift', 'ios/RNThing-Info.plist', 'ios/Main.storyboard', 'ios/util.c', 'ios/Podfile', 'ios/Podfile.lock', 'ios/logo.png', 'android/build.gradle', 'android/src/main/AndroidManifest.xml']) {
    t.assert.ok(files.has(f), `expected ${f} in the bundle`)
  }
  t.assert.ok(!files.has('ios/helper.js'), 'a code file under ios/ is not captured as native')
  t.assert.ok(!files.has('ios/config.env'), 'a *.env-extension file is env-family: skipped by automated capture')
  t.assert.ok(!files.has('android/build/generated.o'), 'build output is excluded')
  // Non-build-input noise + Xcode project bundle excluded; podspec-referenced plist/xcprivacy kept.
  for (const f of ['ios/README.md', 'ios/install.bat', 'ios/RNThing.js.map', 'ios/RNThing.xcodeproj/project.pbxproj', 'ios/RNThing.xcodeproj/project.xcworkspace/contents.xcworkspacedata',
    'ios/documentation.yml', // documentation.js config (NOT all YAML -- only this name)
    'ios/RNThing.js.flow', // Flow declaration sidecar
    'ios/ios-arm64_x86_64-simulator/Slice.h', // a LOOSE Apple per-arch slice dir is pruned whole
    'ios/tvos-arm64_x86_64-simulator/Slice.h', // ...on non-ios platforms too
    'ios/appletvsimulator-x86_64/Slice.h', // ...including older SDK-style platform names
    'ios/RNThing.swiftdoc', // compiler-emitted doc sidecar
    'ios/Binary.plist', // a BINARY plist is opt-in via --resources plist; not set here
  ]) {
    t.assert.ok(!files.has(f), `${f} is excluded`)
  }
  t.assert.ok(files.has('ios/PrivacyInfo.xcprivacy'), 'Apple privacy manifest is kept')
  // Prebuilt/installed binary artifacts are excluded: a jniLibs .so, and everything inside an
  // Apple *.xcframework bundle (including its text Info.plist -- the dir is skipped whole).
  t.assert.ok(!files.has('android/src/main/jniLibs/arm64-v8a/librnthing.so'), 'a jniLibs .so is excluded')
  t.assert.ok(!files.has('ios/RNThing.xcframework/ios-arm64/RNThing.a'), 'a lib inside an xcframework is excluded')
  t.assert.ok(!files.has('ios/RNThing.xcframework/Info.plist'), 'the whole *.xcframework bundle dir is skipped')
  // React Native core's scattered podspecs are discovered recursively (config lists none), along
  // with the Ruby helper a podspec requires and the package.json podspecs parse.
  const core = new Set(Object.keys(bundle.modules.get('node_modules/react-native').files))
  t.assert.ok(core.has('third-party-podspecs/DoubleConversion.podspec'), 'core third-party podspec discovered')
  t.assert.ok(core.has('Libraries/FBLazyVector/FBLazyVector.podspec'), 'core Libraries podspec discovered')
  t.assert.ok(core.has('sdks/hermes-engine/hermes-utils.rb'), 'the Ruby helper a podspec requires is discovered')
  t.assert.ok(core.has('package.json'), 'core package.json (parsed by podspecs) is captured')
  t.assert.equal(bundle.formats.get('node_modules/react-native/third-party-podspecs/DoubleConversion.podspec'), 'podspec')
  t.assert.equal(bundle.formats.get('node_modules/react-native/sdks/hermes-engine/hermes-utils.rb'), 'ruby') // a .rb helper is code
  t.assert.equal(bundle.formats.get('node_modules/react-native/package.json'), 'json')
  // Native build inputs across the tree captured; core native source ANYWHERE is now included.
  t.assert.ok(core.has('ReactCommon/yoga/yoga/Yoga.cpp'), 'yoga source captured')
  t.assert.ok(core.has('ReactCommon/yoga/CMakeLists.txt'), 'yoga CMakeLists captured')
  t.assert.ok(core.has('scripts/react_native_pods.rb'), 'CocoaPods script captured')
  t.assert.ok(core.has('sdks/.hermesversion'), '.hermesversion captured')
  t.assert.ok(core.has('React/RCTBridge.m'), 'core ObjC source is captured')
  t.assert.equal(bundle.formats.get('node_modules/react-native/React/RCTBridge.m'), 'objc')
  t.assert.ok(core.has('React/Base/RCTBridgeModule.h'), 'the core header every native module imports is captured')
  t.assert.equal(bundle.formats.get('node_modules/react-native/React/Base/RCTBridgeModule.h'), 'c-header')
  // A `.js` build script the walk skips is force-included as code via RN_CORE_INCLUDE_FILES.
  t.assert.ok(core.has('sdks/hermes-engine/utils/replace_hermes_version.js'), 'the hermes .js build script is force-included')
  t.assert.equal(bundle.formats.get('node_modules/react-native/sdks/hermes-engine/utils/replace_hermes_version.js'), 'commonjs')
  t.assert.ok(!core.has('sdks/hermesc/osx-bin/hermesc'), 'prebuilt extensionless hermesc binary stays out')
  // C++ source, the CocoaPods Ruby script, and CMake files are code.
  t.assert.equal(bundle.formats.get('node_modules/react-native/ReactCommon/yoga/yoga/Yoga.cpp'), 'cpp')
  t.assert.equal(bundle.formats.get('node_modules/react-native/scripts/react_native_pods.rb'), 'ruby')
  t.assert.equal(bundle.formats.get('node_modules/react-native/ReactCommon/yoga/CMakeLists.txt'), 'cmake') // matched by basename
  // Formats: native build-input source is CODE under a per-language source tag; a binary asset is
  // 'resource:base64'; the graph-reached JS keeps its code format.
  t.assert.equal(bundle.formats.get('node_modules/rn-native/RNThing.podspec'), 'podspec')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/Extra.podspec.json'), 'json') // JSON podspec is json code
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing.mm'), 'objcpp')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing.swift'), 'swift')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing.h'), 'c-header')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing-Info.plist'), 'xml') // Apple plist is XML
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/Main.storyboard'), 'xml')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/config.env'), undefined, 'env-family: never auto-captured')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/util.c'), 'c')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/gen_headers.py'), 'python')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/Podfile'), 'podfile') // matched by basename
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/Podfile.lock'), 'podfile-lock')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/android/build.gradle'), 'gradle')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/android/src/main/AndroidManifest.xml'), 'xml')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/logo.png'), 'resource:base64')
  // The JS is Metro's code: generic, as the Metro plugin records it.
  t.assert.equal(bundle.formats.get('node_modules/rn-native/index.js'), 'generic-javascript')
  // The base64 payload decodes back to the exact bytes.
  t.assert.deepStrictEqual(Buffer.from(mod.files['ios/logo.png'], 'base64'), PNG_BYTES)
  // A JS-only bundled dep contributes no native surface (only its reached JS).
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/js-only').files), ['index.js'])
}))

test('buildBundle --metro --resources plist carries a BINARY plist as base64 (opt-in)', withTmp(async (t, tmp) => {
  // A bplist can't ride the `.plist` -> 'xml' code path (its bytes aren't UTF-8) -- that combination
  // used to fail the capture outright. Opting `.plist` into resources carries it as opaque base64.
  writeRnFixture(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], metro: true, platforms: ['ios'], resources: ['plist'] })
  const mod = bundle.modules.get('node_modules/rn-native')
  t.assert.ok(Object.keys(mod.files).includes('ios/Binary.plist'), 'the binary plist is carried when opted in')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/Binary.plist'), 'resource:base64')
  // The payload decodes back to the exact bplist bytes.
  t.assert.deepStrictEqual(Buffer.from(mod.files['ios/Binary.plist'], 'base64'),
    Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])]))
  // A TEXT plist stays on the code path as 'xml' regardless of the resources opt-in.
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing-Info.plist'), 'xml')
}))

test('buildBundle --mainFields (no --metro) does NOT pull native ios/android sources', withTmp(async (t, tmp) => {
  writeRnFixture(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] })
  const files = new Set(Object.keys(bundle.modules.get('node_modules/rn-native').files))
  t.assert.ok(files.has('index.js'), 'the reached JS is still bundled')
  t.assert.ok(!files.has('RNThing.podspec') && !files.has('ios/RNThing.mm'), 'native capture is --metro-only')
}))

// A package at `dir` shipping native code: a podspec and an ios/ source, plus whatever `files` add.
const writeNativePackage = (dir, files = {}) => {
  mkdirSync(join(dir, 'ios'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: basename(dir), version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(dir, `${basename(dir)}.podspec`), 'Pod::Spec.new {}\n')
  writeFileSync(join(dir, 'ios', 'Thing.m'), '// objc\n')
  writeTree(dir, files)
}

test('buildBundle --metro carries a native package\'s inputs outside ios/ and android/, as the Metro plugin does', withTmp(async (t, tmp) => {
  // A podspec compiling shared C++ from cpp/ (a JSI module's layout) needs it in the bundle.
  jsProject(tmp, { 'index.js': "require('rn-jsi')\n" }, { name: 'app', version: '0.0.0' })
  writeNativePackage(join(tmp, 'node_modules', 'rn-jsi'), { 'cpp/Jsi.cpp': '// shared\n', 'cpp/CMakeLists.txt': 'add_library(jsi)\n', 'src/index.ts': 'export {}\n' })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/rn-jsi').files).toSorted(),
    ['cpp/CMakeLists.txt', 'cpp/Jsi.cpp', 'index.js', 'ios/Thing.m', 'package.json', 'rn-jsi.podspec'])
  t.assert.equal(bundle.formats.get('node_modules/rn-jsi/cpp/Jsi.cpp'), 'cpp')
}))

test('buildBundle --metro carries the native packages the app\'s package.json lists, imported or not, as React Native links them', withTmp(async (t, tmp) => {
  // `react-native config` links each dependency, peerDependency and devDependency that ships native
  // code, whether JS imports it or not; the static build reads the same list, running nothing.
  const app = join(tmp, 'app')
  mkdirSync(app)
  jsProject(app, { 'index.js': 'module.exports = 0\n' }, {
    name: 'app', version: '0.0.0',
    dependencies: { 'native-dep': '1.0.0', '@scope/native-scoped': '1.0.0', 'js-only': '1.0.0', 'native-hoisted': '1.0.0', '../escape': '1.0.0' },
    peerDependencies: { 'native-peer': '1.0.0' },
    devDependencies: { 'native-dev': '1.0.0' },
  })
  for (const name of ['native-dep', '@scope/native-scoped', 'native-peer', 'native-dev', 'native-unlisted']) writeNativePackage(join(app, 'node_modules', name))
  mkdirSync(join(app, 'node_modules', 'js-only'), { recursive: true })
  writeFileSync(join(app, 'node_modules', 'js-only', 'package.json'), JSON.stringify({ name: 'js-only', version: '1.0.0' }))
  // Hoisted above the root: passed over, as the Metro plugin passes over a dep outside it.
  writeNativePackage(join(tmp, 'node_modules', 'native-hoisted'))
  writeNativePackage(join(tmp, 'escape'))
  const bundle = await buildBundle({ cwd: app, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(),
    ['.', 'node_modules/@scope/native-scoped', 'node_modules/native-dep', 'node_modules/native-dev', 'node_modules/native-peer'])
  // Only its native inputs: no JS imports it.
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/native-dep').files).toSorted(), ['ios/Thing.m', 'native-dep.podspec', 'package.json'])
}))

cliTest('CLI: a --metro bundle + companion lockfile attest the native surface (by integrity), round-tripping', withTmp(async (t, tmp) => {
  writeRnFixture(tmp)
  const bundlePath = join(tmp, 'stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)

  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf8'))
  const bfiles = new Set(Object.keys(bundle.modules.get('node_modules/rn-native').files))
  t.assert.ok(bfiles.has('RNThing.podspec') && bfiles.has('ios/RNThing.mm') && bfiles.has('android/build.gradle'))

  // The companion lockfile attests the same native files by sha512 integrity.
  const lockfile = Lockfile.parse(readFileSync(lockPath, 'utf8'))
  const lfiles = lockfile.modules.get('node_modules/rn-native').files
  t.assert.ok(lfiles['ios/RNThing.mm'].startsWith('sha512-'))
  t.assert.ok(lfiles['RNThing.podspec'].startsWith('sha512-'))
  t.assert.equal(lockfile.formats.get('node_modules/rn-native/ios/logo.png'), 'resource:base64')
  t.assert.ok(!('ios/helper.js' in lfiles), 'code under ios/ is not attested as native')
}))

cliTest('CLI: --metro requires --platforms; --platforms requires --metro; --metro forbids --conditions/--mainFields', async (t) => {
  t.assert.match((await runCli(['bundle', '--metro', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /--metro requires --platforms/)
  t.assert.match((await runCli(['bundle', '--platforms=ios', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /--platforms is only valid with --metro/)
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=ios', '--conditions=x', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /--conditions can't be combined with --metro/)
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=ios', '--mainFields=browser', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /--mainFields can't be combined with --metro/)
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=ios', 'a.sol'])).stderr, /--metro is only valid for JS bundles/)
})

cliTest('--platforms rejects a name containing / or * (the parsers would refuse the edge key)', async (t) => {
  // A platform name becomes an edge key; Bundle/Lockfile parse reject '/', and '*' is the
  // reserved placeholder. The writer must reject both rather than emit an unreadable bundle.
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=ios,x/y', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /invalid --platforms value 'x\/y'/)
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=*', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /invalid --platforms value '\*'/)
  await t.assert.rejects(
    () => buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'x/y'] }),
    /invalid platform 'x\/y'/,
  )
})

cliTest('CLI: diff compares per-platform edges platform by platform (detects a divergent target)', withTmp(async (t, tmp) => {
  const iosAndroid = join(tmp, 'ios-android.br')
  const iosWeb = join(tmp, 'ios-web.br')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${iosAndroid}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,web', `--output=${iosWeb}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  // ./Button is a per-platform Map on both sides (ios+android vs ios+web), its targets differing.
  const stub = { write() {} }
  const { diff } = diffCommand({ left: iosAndroid, right: iosWeb, stat: true, imports: true, out: stub })
  const buttonChange = diff.imports.changed.find((c) => c.parent === 'src/entry.js' && c.specifier === './Button')
  t.assert.ok(buttonChange, './Button must be reported as a changed import')
  t.assert.deepStrictEqual(new Set(buttonChange.from), new Set(['src/Button.android.js (android)', 'src/Button.ios.js (ios)']))
  t.assert.deepStrictEqual(new Set(buttonChange.to), new Set(['src/Button.ios.js (ios)', 'src/Button.js (web)']))
  // A --metro bundle still diffs clean against an identical copy (no false positives).
  const copy = join(tmp, 'copy.br')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${copy}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  t.assert.equal(diffCommand({ left: iosAndroid, right: copy, stat: true, imports: true, out: stub }).differences, false)
}))

cliTest('CLI: extract unpacks a --metro multi-platform bundle (both variants + a platform-keyed lockfile)', withTmp(async (t, tmp) => {
  const out = join(tmp, 'metro.br')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${out}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  const dir = join(tmp, 'ex')
  t.assert.equal((await runCli(['extract', '--lock=add', `--output=${dir}`, out])).status, 0)
  t.assert.ok(existsSync(join(dir, 'src', 'Button.ios.js')) && existsSync(join(dir, 'src', 'Button.android.js')))
  const lock = JSON.parse(readFileSync(join(dir, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(lock.imports['*']['src/entry.js']['./Button'], { android: 'src/Button.android.js', ios: 'src/Button.ios.js' })
}))

cliTest('CLI: bundle --mainFields rejects a non-JS bundle and an empty value', async (t) => {
  t.assert.match((await runCli(['bundle', '--mainFields=browser', 'a.sol'])).stderr, /--mainFields is only valid for JS bundles/)
  const empty = await runCli(['bundle', '--mainFields=', 'src/entry.js'], { cwd: fieldsFixture })
  t.assert.notEqual(empty.status, 0)
  t.assert.match(empty.stderr, /--mainFields must list at least one field/)
})

cliTest('--mainFields/--metro take --scope, else the cwd\'s stasis.config.json scope, and refuse all but full (the field resolver builds no other)', withTmp(async (t, tmp) => {
  cpSync(fieldsFixture, tmp, { recursive: true })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--scope=node_modules', '--mainFields=browser', `--output=${outPath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--scope=node_modules is not supported with --mainFields or --metro/)
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['src/entry.js'], mainFields: ['browser'], scope: 'node_modules' }),
    /^Error: buildBundle: --scope=node_modules is not supported with --mainFields or --metro/,
  )

  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'node_modules' }))
  const fromConfig = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.notEqual(fromConfig.status, 0)
  t.assert.match(fromConfig.stderr, /stasis\.config\.json sets scope "node_modules", which --mainFields and --metro don't support; pass --scope=full$/m)
  t.assert.ok(!existsSync(outPath))
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] }),
    /^Error: buildBundle: stasis\.config\.json sets scope "node_modules"/,
  )

  // --scope=full overrides the config's.
  const overridden = await runCli(['bundle', '--scope=full', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(overridden.status, 0, `stderr: ${overridden.stderr}`)
  t.assert.deepStrictEqual(Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8')).config, { scope: 'full' })
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'], scope: 'full' })
  t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
}))

cliTest('CLI: bundle --mainFields --lockfile attests the resolved (incl. empty-stub) edges', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'snap.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--mainFields=react-native,browser,main', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: fieldsFixture })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  const redir = lock.imports['*']['node_modules/redir/index.js']
  t.assert.equal(redir['./node-only.js'], 'node_modules/redir/browser-only.js')
  t.assert.equal(redir['./gone.js'], '.stasis/empty-module.js')
  t.assert.equal(redir['leftpad'], '.stasis/empty-module.js')
  // The empty module is attested as a real (empty) file in the workspace bucket.
  t.assert.ok(lock.sources['.'].files['.stasis/empty-module.js'], 'empty module carries an integrity')
}))

cliTest('CLI: a --mainFields bundle round-trips through --bundle=load (empty module + redirects from bundle)', withTmp(async (t, tmp) => {
  cpSync(fieldsFixture, tmp, { recursive: true })
  const bundlePath = join(tmp, 'stasis.code.br')
  const build = await runCli(['bundle', '--mainFields=react-native,browser,main', `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  // Prove the browser redirect and the synthetic empty module come from the bundle, not
  // disk: drop the redirected-away file (its target browser-only.js stays), and note
  // `leftpad` was never installed -- its `false` redirect can only resolve to the
  // bundle's empty module.
  rmSync(join(tmp, 'node_modules', 'redir', 'node-only.js'))
  const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'ok\n')
}))

cliTest('--mainFields never carries a node_modules symlink whose target escapes the project root', withTmp(async (t, tmp) => {
  // A dependency symlinked to a real file OUTSIDE the project root must not pull
  // out-of-tree bytes into the bundle: the resolver records its real path, which the build
  // leaves out, as the State-based JS path does, or refuses where the entries link it eagerly.
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'evil.js'), 'module.exports = "external"\n')
    mkdirSync(join(tmp, 'node_modules', 'extdep'), { recursive: true })
    writeFileSync(join(tmp, 'node_modules', 'extdep', 'package.json'), JSON.stringify({ name: 'extdep', version: '1.0.0', main: './index.js' }))
    symlinkSync(join(outside, 'evil.js'), join(tmp, 'node_modules', 'extdep', 'index.js'))
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
    // Past a require(), it is a miss load can catch, as an unresolved one is: left out, and named.
    writeFileSync(join(tmp, 'app.js'), "require('extdep')\n")
    const r = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'app.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    t.assert.match(r.stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \. \(mainFields\); they will fall through at load time:\n {2}require extdep from app\.js \(at .*evil\.js\)/)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
    t.assert.deepStrictEqual([...bundle.sources.keys()], ['app.js'])
    t.assert.equal(bundle.imports.get('*')?.get('app.js'), undefined, 'no edge to the file left out')
    rmSync(join(tmp, 'out.br'))
    // Linked eagerly, it is refused.
    writeFileSync(join(tmp, 'app.mjs'), "import 'extdep'\n")
    const eager = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'app.mjs'], { cwd: tmp })
    t.assert.notEqual(eager.status, 0)
    t.assert.match(eager.stderr, /Bundle would reach a file outside the project root: .*evil\.js/)
    t.assert.ok(!existsSync(join(tmp, 'out.br')), 'no bundle is written when a source linked eagerly escapes the root')
    // An entry is taken as spelled, so one linked out of the root passes the textual check and is
    // refused by its real path.
    symlinkSync(join(outside, 'evil.js'), join(tmp, 'linked.js'))
    const entry = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'linked.js'], { cwd: tmp })
    t.assert.notEqual(entry.status, 0)
    t.assert.match(entry.stderr, /Refusing to follow symlink escaping bundle root: linked\.js -> .*evil\.js/)
    t.assert.ok(!existsSync(join(tmp, 'out.br')), 'no bundle is written when an entry escapes the root')
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

test('--mainFields bundles a dependency whose main is a directory or a broken path (no silent hole)', withTmp(async (t, tmp) => {
  // Node's LOAD_AS_DIRECTORY: main "./inner/" -> inner/index.js, and a main pointing at a
  // missing file falls back to the package index. A require() of such a package must be
  // BUNDLED -- not dropped with only a warning, which would ship a silently-incomplete bundle.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
  writeFileSync(join(tmp, 'app.js'), "require('./local')\nrequire('barebad')\n")
  mkdirSync(join(tmp, 'local', 'inner'), { recursive: true })
  writeFileSync(join(tmp, 'local', 'package.json'), JSON.stringify({ main: './inner/' }))
  writeFileSync(join(tmp, 'local', 'inner', 'index.js'), "module.exports = 'local'\n")
  mkdirSync(join(tmp, 'node_modules', 'barebad'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'barebad', 'package.json'), JSON.stringify({ name: 'barebad', version: '1.0.0', main: './build/index.js' }))
  writeFileSync(join(tmp, 'node_modules', 'barebad', 'index.js'), "module.exports = 'barebad'\n")
  const bundle = await buildBundle({ cwd: tmp, entries: ['app.js'], mainFields: ['browser', 'main'] })
  const files = new Set(bundle.sources.keys())
  t.assert.ok(files.has('local/inner/index.js'), 'directory-main dependency is bundled')
  t.assert.ok(files.has('node_modules/barebad/index.js'), 'broken-main dependency falls back to index and is bundled')
}))

// pnpm's isolated layout: a top-level dependency is a link into node_modules/.pnpm/<id>/node_modules/<name>,
// beside links to its own dependencies (dep's sib), which a file of it finds only from where it really lies.
const PNPM_DEP = 'node_modules/.pnpm/dep@1.0.0/node_modules/dep'

const PNPM_SIB = 'node_modules/.pnpm/sib@2.0.0/node_modules/sib'

const writePnpmLayout = (tmp) => {
  const files = {
    'package.json': { name: 'app', version: '1.0.0', dependencies: { dep: '1.0.0' } },
    'src/index.js': "require('dep')\nrequire('dep/platform')\n",
    [`${PNPM_DEP}/package.json`]: {
      name: 'dep',
      version: '1.0.0',
      main: './index.js',
      browser: { './index.js': './browser.js', './platform.ios.js': './platform-ios.js', './common.ios.js': './common-ios.js' },
    },
    [`${PNPM_DEP}/index.js`]: "module.exports = require('./common')\n",
    [`${PNPM_DEP}/browser.js`]: "module.exports = require('./common')\n",
    [`${PNPM_DEP}/common.js`]: "module.exports = require('sib')\n",
    [`${PNPM_DEP}/common-ios.js`]: "module.exports = require('sib')\n",
    [`${PNPM_DEP}/platform.js`]: "module.exports = 'any'\n",
    [`${PNPM_DEP}/platform-ios.js`]: "module.exports = 'ios'\n",
    [`${PNPM_DEP}/ios/Dep.mm`]: '@implementation Dep @end\n',
    [`${PNPM_SIB}/package.json`]: { name: 'sib', version: '2.0.0', main: './index.js' },
    [`${PNPM_SIB}/index.js`]: "module.exports = 'sib'\n",
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  symlinkSync('.pnpm/dep@1.0.0/node_modules/dep', join(tmp, 'node_modules', 'dep'))
  symlinkSync('../../sib@2.0.0/node_modules/sib', join(tmp, 'node_modules', '.pnpm', 'dep@1.0.0', 'node_modules', 'sib'))
}

test('--mainFields and --metro resolve a pnpm-linked dependency by its real path, as Node does', withTmp(async (t, tmp) => {
  const cwd = realpathSync(tmp)
  writePnpmLayout(cwd)
  const entries = ['src/index.js']
  const node = await buildBundle({ cwd, entries })
  const fields = await buildBundle({ cwd, entries, mainFields: ['browser', 'module', 'main'], conditions: ['browser'] })
  const metro = await buildBundle({ cwd, entries, metro: true, platforms: ['ios', 'android'] })
  // Every mode keys the packages where they really lie, so the bundles line up.
  for (const bundle of [node, fields, metro]) {
    t.assert.deepStrictEqual([...bundle.modules.keys()].filter((dir) => dir !== '.').toSorted(), [PNPM_DEP, PNPM_SIB])
  }
  t.assert.equal(importTarget(node, `${PNPM_DEP}/common.js`, 'sib'), `${PNPM_SIB}/index.js`)

  t.assert.equal(importTarget(fields, 'src/index.js', 'dep'), `${PNPM_DEP}/browser.js`)
  t.assert.equal(importTarget(fields, 'src/index.js', 'dep/platform'), `${PNPM_DEP}/platform.js`)
  t.assert.equal(importTarget(fields, `${PNPM_DEP}/browser.js`, './common'), `${PNPM_DEP}/common.js`)
  // dep's own dependency, found beside where dep really lies.
  t.assert.equal(importTarget(fields, `${PNPM_DEP}/common.js`, 'sib'), `${PNPM_SIB}/index.js`)

  // Metro's per-candidate browser redirect reads the package from the path probed: through the
  // top-level link for dep's subpath, from dep's real path for dep's own import.
  t.assert.equal(importTarget(metro, 'src/index.js', 'dep'), `${PNPM_DEP}/browser.js`)
  t.assert.deepStrictEqual(importTarget(metro, 'src/index.js', 'dep/platform'), { android: `${PNPM_DEP}/platform.js`, ios: `${PNPM_DEP}/platform-ios.js` })
  t.assert.deepStrictEqual(importTarget(metro, `${PNPM_DEP}/browser.js`, './common'), { android: `${PNPM_DEP}/common.js`, ios: `${PNPM_DEP}/common-ios.js` })
  for (const file of ['common.js', 'common-ios.js']) t.assert.equal(importTarget(metro, `${PNPM_DEP}/${file}`, 'sib'), `${PNPM_SIB}/index.js`)
  // dep's native surface rides along under the same real path.
  t.assert.equal(metro.formats.get(`${PNPM_DEP}/ios/Dep.mm`), 'objcpp')
  t.assert.ok(![...metro.sources.keys()].some((file) => file.startsWith('node_modules/dep/')), 'nothing by the link\'s path')
}))

test('--mainFields and --metro build from a cwd named through a link', withTmp(async (t, tmp) => {
  // The resolved files arrive by their real path, below the root the link names; the entries as
  // spelled, relative or absolute through the link.
  const real = join(realpathSync(tmp), 'real')
  writePnpmLayout(real)
  writeFileSync(join(real, 'src', 'index.js'), "require('./local')\nrequire('dep')\n")
  writeFileSync(join(real, 'src', 'local.js'), "module.exports = 'local'\n")
  const cwd = join(tmp, 'link')
  symlinkSync(real, cwd)
  const builds = await Promise.all([
    { entries: ['src/index.js'], mainFields: ['browser', 'main'] },
    { entries: [join(cwd, 'src', 'index.js')], mainFields: ['browser', 'main'] },
    { entries: ['src/index.js'], metro: true, platforms: ['ios', 'android'] },
  ].map((options) => buildBundle({ cwd, ...options })))
  for (const bundle of builds) {
    t.assert.deepStrictEqual([...bundle.entries], ['src/index.js'])
    t.assert.equal(importTarget(bundle, 'src/index.js', './local'), 'src/local.js')
    t.assert.equal(importTarget(bundle, 'src/index.js', 'dep'), `${PNPM_DEP}/browser.js`)
    t.assert.ok(bundle.sources.has(`${PNPM_SIB}/index.js`), 'dep\'s sib')
  }
}))

test('--metro carries the native surface of a workspace package linked into node_modules, by its real path', withTmp(async (t, tmp) => {
  // A workspace package linked into node_modules is reached by its real path, out of node_modules,
  // but is a dependency like any installed one, however the import reaches it: rn-lib by its own
  // name, rn-mapped as the name the app's react-native map sends `rn-impl` to (a bare key, which
  // Metro redirects; it takes a relative key's bare target as a path), rn-aliased by the name it's installed under,
  // linked-rel by a relative path, native by a relative path though it's installed under an alias.
  // other is linked nowhere, and the app's own native project is no dependency's.
  const files = {
    'package.json': { name: 'app', version: '1.0.0', 'react-native': { 'rn-impl': 'rn-mapped' } },
    'src/index.js': "require('rn-lib')\nrequire('rn-impl')\nrequire('rn-alias')\nrequire('../packages/linked-rel')\nrequire('../packages/native')\nrequire('../packages/other')\n",
    'ios/App.mm': '@implementation App @end\n',
    'packages/rn-lib/package.json': { name: 'rn-lib', version: '1.0.0', main: './index.js' },
    'packages/rn-lib/index.js': 'module.exports = 1\n',
    'packages/rn-lib/rn-lib.podspec': 'Pod::Spec.new\n',
    'packages/rn-lib/ios/RnLib.mm': '@implementation RnLib @end\n',
    'packages/other/package.json': { name: 'other', version: '1.0.0', main: './index.js' },
    'packages/other/index.js': 'module.exports = 2\n',
    'packages/other/ios/Other.mm': '@implementation Other @end\n',
  }
  for (const [dir, name] of [['rn-mapped', 'rn-mapped'], ['rn-aliased', 'rn-aliased'], ['linked-rel', 'linked-rel'], ['native', 'real-native']]) {
    files[`packages/${dir}/package.json`] = { name, version: '1.0.0', main: './index.js' }
    files[`packages/${dir}/index.js`] = 'module.exports = 3\n'
    files[`packages/${dir}/android/build.gradle`] = '// gradle\n'
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'node_modules'))
  for (const [link, dir] of [['rn-lib', 'rn-lib'], ['rn-mapped', 'rn-mapped'], ['rn-alias', 'rn-aliased'], ['linked-rel', 'linked-rel'], ['native-alias', 'native']]) {
    symlinkSync(join('..', 'packages', dir), join(tmp, 'node_modules', link))
  }
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/index.js'], metro: true, platforms: ['ios', 'android'] })
  t.assert.equal(importTarget(bundle, 'src/index.js', 'rn-lib'), 'packages/rn-lib/index.js')
  t.assert.equal(importTarget(bundle, 'src/index.js', 'rn-impl'), 'packages/rn-mapped/index.js')
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'packages/linked-rel/android/build.gradle',
    'packages/linked-rel/index.js',
    'packages/linked-rel/package.json',
    'packages/native/android/build.gradle',
    'packages/native/index.js',
    'packages/native/package.json',
    'packages/other/index.js',
    'packages/rn-aliased/android/build.gradle',
    'packages/rn-aliased/index.js',
    'packages/rn-aliased/package.json',
    'packages/rn-lib/index.js',
    'packages/rn-lib/ios/RnLib.mm',
    'packages/rn-lib/package.json',
    'packages/rn-lib/rn-lib.podspec',
    'packages/rn-mapped/android/build.gradle',
    'packages/rn-mapped/index.js',
    'packages/rn-mapped/package.json',
    'src/index.js',
  ])
  t.assert.equal(bundle.formats.get('packages/rn-lib/ios/RnLib.mm'), 'objcpp')
}))

test('--metro takes a linked react-native for core by its manifest, and the packages of a linked scope', withTmp(async (t, tmp) => {
  // react-native linked under an alias is core all the same: its whole native tree (React/), not just
  // ios/android. A scope linked whole (node_modules/@acme -> ../packages/acme) holds @acme/native.
  const files = {
    'package.json': { name: 'app', version: '1.0.0' },
    'src/index.js': "require('rn')\nrequire('@acme/native')\n",
    'packages/react-native/package.json': { name: 'react-native', version: '0.80.0', main: './index.js' },
    'packages/react-native/index.js': 'module.exports = 1\n',
    'packages/react-native/React/RCTBridge.h': '@interface RCTBridge @end\n',
    'packages/acme/native/package.json': { name: '@acme/native', version: '1.0.0', main: './index.js' },
    'packages/acme/native/index.js': 'module.exports = 2\n',
    'packages/acme/native/android/build.gradle': '// gradle\n',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'node_modules'))
  symlinkSync(join('..', 'packages', 'react-native'), join(tmp, 'node_modules', 'rn'))
  symlinkSync(join('..', 'packages', 'acme'), join(tmp, 'node_modules', '@acme'))
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/index.js'], metro: true, platforms: ['ios', 'android'] })
  const carried = new Set(bundle.sources.keys())
  t.assert.ok(carried.has('packages/react-native/React/RCTBridge.h'), 'react-native\'s whole native tree')
  t.assert.ok(carried.has('packages/acme/native/android/build.gradle'), '@acme/native\'s native surface')
}))

test('--metro takes a linked package from its linked root, below which its entry has a manifest of its own', withTmp(async (t, tmp) => {
  // rn-dist's main is dist/index.js, beside a named dist/package.json (a package published from its
  // build): the package linked is still rn-dist, whose native surface is at its root.
  const files = {
    'package.json': { name: 'app', version: '1.0.0' },
    'src/index.js': "require('rn-dist')\n",
    'packages/rn-dist/package.json': { name: 'rn-dist', version: '1.0.0', main: './dist/index.js' },
    'packages/rn-dist/dist/package.json': { name: 'rn-dist', version: '1.0.0', main: './index.js' },
    'packages/rn-dist/dist/index.js': 'module.exports = 1\n',
    'packages/rn-dist/android/build.gradle': '// gradle\n',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'node_modules'))
  symlinkSync(join('..', 'packages', 'rn-dist'), join(tmp, 'node_modules', 'rn-dist'))
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/index.js'], metro: true, platforms: ['android'] })
  t.assert.equal(importTarget(bundle, 'src/index.js', 'rn-dist'), 'packages/rn-dist/dist/index.js')
  t.assert.ok(bundle.sources.has('packages/rn-dist/android/build.gradle'), 'rn-dist\'s native surface, at its root')
}))

cliTest('CLI: bundle --mainFields / --metro warns of no unresolved import in a pnpm layout', withTmp(async (t, tmp) => {
  writePnpmLayout(tmp)
  const runs = [['--mainFields=browser,module,main', '--conditions=browser'], ['--metro', '--platforms=ios']]
  await Promise.all(runs.map(async (flags, i) => {
    const r = await runCli(['bundle', ...flags, `--output=out${i}.br`, 'src/index.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, `${flags}: ${r.stderr}`)
    t.assert.doesNotMatch(r.stderr, /unresolved/u, flags.join(' '))
  }))
}))

cliTest('--mainFields fails closed when a real reached file occupies the reserved empty-module path', withTmp(async (t, tmp) => {
  // A `false` browser redirect materialises a synthetic .stasis/empty-module.js; if the
  // project already has a real file there AND it is reached, the bundle must refuse rather
  // than clobber the real bytes with an empty module.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', browser: { leftpad: false } }))
  mkdirSync(join(tmp, '.stasis'), { recursive: true })
  writeFileSync(join(tmp, '.stasis', 'empty-module.js'), "module.exports = 'REAL'\n")
  writeFileSync(join(tmp, 'app.js'), "require('./.stasis/empty-module.js')\nrequire('leftpad')\n")
  const r = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'app.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /reserved empty-module path/)
}))

cliTest('--mainFields fails closed on a malformed package.json (does not resolve past it)', withTmp(async (t, tmp) => {
  // Node throws ERR_INVALID_PACKAGE_CONFIG on a malformed manifest; the field resolver
  // must fail closed too, not silently fall back to index.js (which would resolve where
  // real Node rejects).
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
  writeFileSync(join(tmp, 'app.js'), "require('broken')\n")
  mkdirSync(join(tmp, 'node_modules', 'broken'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'broken', 'package.json'), '{ not valid json')
  writeFileSync(join(tmp, 'node_modules', 'broken', 'index.js'), "module.exports = 'broken'\n")
  const r = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'app.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Invalid package\.json/)
  t.assert.ok(!existsSync(join(tmp, 'out.br')), 'no bundle written on a malformed manifest')
}))

cliTest('CLI: bundle --metro bundles a React Native JSX-in-.js entry, as --jsx does (the reported scenario)', withTmp(async (t, tmp) => {
  // Modern RN source is ESM with JSX in .js files, a parse error without --jsx ("JS bundle would be
  // broken at load time"). --metro turns --jsx on, as Metro's Babel parses JSX in every file.
  jsProject(tmp, {
    'index.js': "import { Component } from './Component.js'\nexport const App = () => <Component />\n",
    'Component.js': "export const Component = () => <View>hi</View>\n",
  })
  const outPath = join(tmp, 'out.br')
  const noJsx = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noJsx.status, 0, 'without --jsx or --metro, JSX-in-.js must fail closed')
  t.assert.match(noJsx.stderr, /JS bundle would be broken at load time/)

  for (const flags of [[], ['--jsx']]) {
    // eslint-disable-next-line no-await-in-loop -- both write outPath
    const r = await runCli(['bundle', '--metro', '--platforms=ios,android', ...flags, `--output=${outPath}`, 'index.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
    t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['Component.js', 'index.js'],
      'the whole JSX chain must be walked on every platform')
  }
}))

// --- .jsx/.tsx parsed by extension, no --jsx -----------------------------------------------
//
// oxc parses .jsx/.tsx as JSX/TSX from the filename alone, so they need no flag: a .jsx/.tsx entry,
// or a React Native dependency whose entry is a .tsx/.jsx source file (react-native-safe-area-context
// ships src/index.tsx), is scanned, bundled, and (extensionless) probed by the --metro resolver.
// --jsx stays only for the .js family, whose extension can't tell. These use the BUILT-IN field
// resolver (no metro-resolver install needed); metro-resolver.test.js covers the same behaviour
// through the project's real metro-resolver.

const writeTsxDep = (tmp, tsx) => {
  const dep = join(tmp, 'node_modules', 'tsx-dep', 'src')
  mkdirSync(dep, { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'tsx-dep', 'package.json'),
    JSON.stringify({ name: 'tsx-dep', version: '1.0.0', 'react-native': './src/index.tsx', main: './src/index.tsx' }))
  writeFileSync(join(dep, 'index.tsx'), tsx)
}

cliTest('CLI: bundle --metro carries a .tsx dependency without --jsx', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { SafeArea } from 'tsx-dep'\nexport const App = SafeArea\n" })
  writeTsxDep(tmp, "import { inset } from './inset'\nexport const SafeArea = (): unknown => <View>{inset}</View>\n")
  writeFileSync(join(tmp, 'node_modules', 'tsx-dep', 'src', 'inset.ts'), 'export const inset: number = 0\n')
  const outPath = join(tmp, 'out.br')

  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'node_modules/tsx-dep/src/index.tsx', 'node_modules/tsx-dep/src/inset.ts'],
    'the .tsx dependency must be parsed past its JSX and carried')
  // Stored verbatim (untransformed), as code Metro builds: generic.
  t.assert.match(bundle.sources.get('node_modules/tsx-dep/src/index.tsx'), /<View>\{inset\}<\/View>/u)
  t.assert.equal(bundle.formats.get('node_modules/tsx-dep/src/index.tsx'), 'generic-typescript')
}))

cliTest('CLI: bundle --metro names an un-carryable target by project-relative paths', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import addon from './addon.node'\nexport const App = addon\n", 'addon.node': 'binary' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /\.\/addon\.node from index\.js resolves to addon\.node, which a source bundle can't carry/)
  // The absolute project path must not leak into the message (the stack trace names stasis' own
  // source, but the scan-issue paths themselves must be project-relative).
  t.assert.doesNotMatch(r.stderr, new RegExp(tmp.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'), 'scan-issue paths must be project-relative, not absolute')
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle --metro probes .tsx for an extensionless import without --jsx (sourceExts)', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import { W } from './Widget'\nexport const App = W\n",
    'Widget.tsx': 'export const W = (): unknown => <b>x</b>\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['Widget.tsx', 'index.js'],
    'the extensionless import must resolve to Widget.tsx and carry it')
}))

cliTest('CLI: bundle --metro probes in Metro\'s order: .js before .jsx, .jsx before .json', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import a from './a'\nimport b from './b'\nexport const App = [a, b]\n",
    'a.js': 'export default 1\n',
    'a.jsx': 'export default <i />\n',
    'b.jsx': 'export default <i />\n',
    'b.json': '{}\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['a.js', 'b.jsx', 'index.js'])
}))

test('buildBundle --metro strips Flow types and parses JSX in .js, with neither flow nor jsx given, in a file marked @flow or not', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "// @flow\nimport { View } from './view.js'\nimport prompt from './prompt.js'\nexport const App = (x: number): mixed => <View>{x}{prompt}</View>\n",
    'view.js': 'export const View = () => <div />\n',
    // react-native-prompt-android 1.0's index.ios.js: Flow types, no pragma.
    'prompt.js': "import { tag } from './tag.js'\nexport default function prompt(\n    title: ?string,\n    callbackOrButtons?: ?((text: string) => void) | Object,\n): void { tag(title) }\n",
    'tag.js': 'export const tag = (x) => x\n',
  })
  const bundle = await buildBundle({ cwd: tmp, metro: true, platforms: ['ios', 'android'], entries: ['index.js'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'prompt.js', 'tag.js', 'view.js'])
  // Not under --metro: a parse error.
  await t.assert.rejects(() => buildBundle({ cwd: tmp, jsx: true, entries: ['prompt.js'] }), /JS bundle would be broken at load time/u)
}))

// --- --babel: the aliases of the project's babel-plugin-module-resolver ---------------------
//
// A React Native project often aliases imports in its babel.config.js (module-resolver), which
// Metro runs before it resolves: `#local/abc` reaches src/abc.js only through that rewrite.

// The project, with the workspace's @babel/core and babel-plugin-module-resolver (v3) installed
// where --babel resolves them from, src/abc.js and src/ios/abc.js, and `config` as its
// babel.config.js: by default, aliasing `#local` to ./src/ios on iOS and ./src elsewhere (by
// Metro's caller).
const babelAliasProject = (tmp, {
  config = `module.exports = (api) => {
  const platform = api.caller((caller) => caller && caller.platform)
  return { plugins: [['module-resolver', { alias: { '#local': platform === 'ios' ? './src/ios' : './src' } }]] }
}
`,
  index = "import x from '#local/abc'\nexport default x\n",
} = {}) => {
  jsProject(tmp, { 'index.js': index, 'babel.config.js': config }, { name: 'babel-alias', version: '0.0.0' })
  mkdirSync(join(tmp, 'src', 'ios'), { recursive: true })
  writeFileSync(join(tmp, 'src', 'abc.js'), 'export default 1\n')
  writeFileSync(join(tmp, 'src', 'ios', 'abc.js'), 'export default 2\n')
  symlinkSync(repoPath('node_modules'), join(tmp, 'node_modules'), 'dir')
}

test('buildBundle --metro --babel resolves the Babel config\'s module-resolver aliases per platform, keyed as written', withTmp(async (t, tmp) => {
  babelAliasProject(tmp)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] }
  await t.assert.rejects(() => buildBundle(options), /unresolved import #local\/abc from index\.js/)
  const bundle = await buildBundle({ ...options, babel: true })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['babel.config.js', 'index.js', 'src/abc.js', 'src/ios/abc.js'])
  const edges = [...bundle.imports.values()].map((m) => m.get('index.js')).find(Boolean)
  t.assert.deepStrictEqual(Object.fromEntries(edges.get('#local/abc')), { android: 'src/abc.js', ios: 'src/ios/abc.js' })
}))

test('buildBundle --metro --babel takes every module-resolver instance, in order, one passed as a value too', withTmp(async (t, tmp) => {
  // Both alias `#local`: the first that maps a path wins, as the plugin leaves a path it wrote alone.
  babelAliasProject(tmp, {
    config: `module.exports = {
  plugins: [
    [require('babel-plugin-module-resolver'), { alias: { '#local': './src' } }],
    ['module-resolver', { alias: { '#local': './src/ios', '#other': './src/ios' } }, 'second'],
  ],
}
`,
    index: "import a from '#local/abc'\nimport b from '#other/abc'\nexport default [a, b]\n",
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babel: true })
  const edges = [...bundle.imports.values()].map((m) => m.get('index.js')).find(Boolean)
  t.assert.equal(edges.get('#local/abc'), 'src/abc.js')
  t.assert.equal(edges.get('#other/abc'), 'src/ios/abc.js')
}))

test('buildBundle --babel is only valid with --metro, and needs a babel.config.*', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': 'export default 1\n' })
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], babel: true }), /^Error: buildBundle: --babel is only valid with --metro$/)
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babel: true }),
    /^Error: stasis bundle: --babel found no babel\.config\.\(js\|cjs\|mjs\|json\) in /,
  )
}))

cliTest('CLI: bundle --metro --babel resolves through the Babel config\'s aliases; --babel needs --metro', withTmp(async (t, tmp) => {
  babelAliasProject(tmp)
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--babel', '--platforms=ios', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['babel.config.js', 'index.js', 'src/ios/abc.js'])
  const refused = await runCli(['bundle', '--babel', '--mainFields=main', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(refused.status, 0)
  t.assert.match(refused.stderr, /--babel is only valid with --metro/)
}))

test('buildBundle --metro carries the project\'s Metro and React Native configs, and with --babel(-aliases) its Babel config', withTmp(async (t, tmp) => {
  // The Metro plugin's run loads them (Metro its config, the RN CLI its own, Metro's transformer the
  // Babel one), though nothing the app imports reaches them: --metro carries them too, as Node loads
  // them, attributed to `bundle:metro:build`, as the bundler's, not to `bundle:metro` with the source it bundles.
  jsProject(tmp, {
    'index.js': 'export default 1\n',
    'metro.config.js': 'module.exports = {}\n',
    'react-native.config.js': 'export default {}\n',
    'babel.config.js': "module.exports = { presets: ['module:@react-native/babel-preset'] }\n",
    'aliases.json': '{}',
  }, { name: 'app', version: '0.0.0' })
  // Only those names: not the `.config/metro.*` metro-config also searches, hidden.
  mkdirSync(join(tmp, '.config'))
  writeFileSync(join(tmp, '.config', 'metro.js'), 'module.exports = {}\n')
  const metro = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'] }
  const configs = ['metro.config.js', 'react-native.config.js']

  const bundle = await buildBundle(metro)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...configs, 'index.js'].toSorted(), 'no Babel config without --babel(-aliases)')
  t.assert.equal(bundle.formats.get('metro.config.js'), 'commonjs')
  // A typeless package's .js is what Node detects from its syntax.
  t.assert.equal(bundle.formats.get('react-native.config.js'), 'module')
  t.assert.equal(bundle.formats.get('index.js'), 'generic-javascript', 'the app code Metro builds is generic')
  t.assert.deepStrictEqual({ ...bundle.reason }, { 'bundle:metro:build': configs, 'bundle:metro': ['index.js'] })

  const aliased = await buildBundle({ ...metro, babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...aliased.sources.keys()].toSorted(), [...configs, 'babel.config.js', 'index.js'].toSorted())
  t.assert.equal(aliased.formats.get('babel.config.js'), 'commonjs')
  t.assert.ok(!aliased.sources.has('aliases.json'), 'the aliases file itself is still not carried')

  // A `"type": "module"` project's .js config is an ES module, as Node loads it.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  t.assert.equal((await buildBundle(metro)).formats.get('metro.config.js'), 'module')

  // Not without --metro.
  const plain = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'] })
  t.assert.deepStrictEqual([...plain.sources.keys()], ['index.js'])
}))

test('buildBundle --metro traces its configs as Node runs them, with all they import, as the bundler\'s', withTmp(async (t, tmp) => {
  // Node runs each config (Metro's loader, the RN CLI's, Babel's) and what it imports, as the Metro
  // plugin's run captures it: --metro bundles each as a Node entry, Node's resolution, formats and edges.
  const write = (rel, content) => {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    writeFileSync(join(tmp, rel), typeof content === 'string' ? content : JSON.stringify(content))
  }
  jsProject(tmp, {
    'index.js': "import shared from './shared.js'\nexport default shared\n",
    'shared.js': "module.exports = require('dual')\n",
    'metro.config.js': "const { getDefaultConfig } = require('@react-native/metro-config')\nmodule.exports = { ...getDefaultConfig(__dirname), shared: require('./shared.js') }\n",
    'react-native.config.js': "import project from './rn/project.js'\nexport default { project }\n",
    'babel.config.js': "module.exports = require('./babel/base.json')\n",
    'aliases.json': '{}',
  }, { name: 'app', version: '0.0.0' })
  write('rn/project.js', 'export default {}\n')
  write('babel/base.json', { presets: [] })
  // A package Metro resolves through `react-native`, Node through `node`.
  write('node_modules/dual/package.json', { name: 'dual', version: '1.0.0', exports: { 'react-native': './rn.js', 'node': './node.js', 'default': './rn.js' } })
  write('node_modules/dual/node.js', "module.exports = 'node'\n")
  write('node_modules/dual/rn.js', "module.exports = 'rn'\n")
  // The Metro config's package, with an ios/ dir: Node runs it, Metro bundles none of it, so no native walk.
  write('node_modules/@react-native/metro-config/package.json', { name: '@react-native/metro-config', version: '0.80.0', main: 'dist/index.js' })
  write('node_modules/@react-native/metro-config/dist/index.js', "const path = require('node:path')\nexports.getDefaultConfig = (dir) => ({ projectRoot: path.resolve(dir) })\n")
  write('node_modules/@react-native/metro-config/ios/Tool.m', '// native\n')

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' })
  const bundler = [
    'babel.config.js', 'babel/base.json', 'metro.config.js', 'node_modules/@react-native/metro-config/dist/index.js',
    'node_modules/dual/node.js', 'react-native.config.js', 'rn/project.js', 'shared.js',
  ]
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...bundler, 'index.js', 'node_modules/dual/rn.js'].toSorted())
  // What the configs reach is the bundler's; a file the app imports too is both.
  const reason = Object.fromEntries(Object.entries(bundle.reason).map(([consumer, files]) => [consumer, files.toSorted()]))
  t.assert.deepStrictEqual(reason, { 'bundle:metro:build': bundler, 'bundle:metro': ['index.js', 'node_modules/dual/rn.js', 'shared.js'] })
  // Each file the configs reach in the format Node loads it in, one the app imports too as well.
  t.assert.deepStrictEqual(Object.fromEntries(bundler.map((rel) => [rel, bundle.formats.get(rel)])), {
    'babel.config.js': 'commonjs',
    'babel/base.json': 'json',
    'metro.config.js': 'commonjs',
    'node_modules/@react-native/metro-config/dist/index.js': 'commonjs',
    'node_modules/dual/node.js': 'commonjs',
    'react-native.config.js': 'module',
    'rn/project.js': 'module',
    'shared.js': 'commonjs',
  })
  t.assert.equal(bundle.formats.get('node_modules/dual/rn.js'), 'generic-javascript', 'what only Metro bundles is generic')
  // Node's edges under the conditions Node resolves each with, as the Metro plugin's run records them:
  // a require()'s, an import's. Metro's `dual` from shared.js, which Node resolves apart, under Metro's own key.
  const required = bundle.imports.get('require, node, node-addons, module-sync')
  const imported = bundle.imports.get('node, import, module-sync, node-addons')
  t.assert.deepStrictEqual(Object.fromEntries(required.get('metro.config.js')), { '@react-native/metro-config': 'node_modules/@react-native/metro-config/dist/index.js', './shared.js': 'shared.js' })
  t.assert.deepStrictEqual(Object.fromEntries(imported.get('react-native.config.js')), { './rn/project.js': 'rn/project.js' })
  t.assert.deepStrictEqual(Object.fromEntries(required.get('babel.config.js')), { './babel/base.json': 'babel/base.json' })
  t.assert.deepStrictEqual(Object.fromEntries(required.get('shared.js')), { dual: 'node_modules/dual/node.js' })
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('react-native (mainFields: react-native, browser, main)').get('shared.js')), { dual: 'node_modules/dual/rn.js' })
  t.assert.deepStrictEqual([...bundle.imports.get('*').keys()], ['index.js'], 'none of Node\'s under \'*\', nor what Node resolves apart')
  t.assert.ok(![...bundle.sources.keys()].some((rel) => rel.endsWith('.m')), 'no native walk of a package only a config runs')
}))

test('buildBundle --metro parses no file the toolchain names by require.resolve() as Node code: Metro bundles those, Flow and all', withTmp(async (t, tmp) => {
  // React Native's Metro config require.resolve's InitializeCore for Metro to run first, and js-polyfills its polyfills
  // for Metro to prepend: Flow, which Metro's Babel strips and Node can't parse.
  jsProject(tmp, {
    'index.js': 'export default 1\n',
    'metro.config.js': "const { getDefaultConfig } = require('@react-native/metro-config')\nmodule.exports = getDefaultConfig(__dirname)\n",
    'aliases.json': '{}',
  }, { name: 'app', version: '0.0.0' })
  const INITIALIZE_CORE = 'node_modules/react-native/Libraries/Core/InitializeCore.js'
  const SET_UP_TIMERS = 'node_modules/react-native/Libraries/Core/setUpTimers.js'
  const METRO_CONFIG = 'node_modules/@react-native/metro-config/dist/index.js'
  writeTree(tmp, {
    'node_modules/@react-native/metro-config/package.json': { name: '@react-native/metro-config', version: '0.82.0', main: 'dist/index.js' },
    [METRO_CONFIG]: [
      "const polyfills = require('@react-native/js-polyfills')",
      "exports.getDefaultConfig = () => ({ serializer: { getModulesRunBeforeMainModule: () => [require.resolve('react-native/Libraries/Core/InitializeCore')], getPolyfills: polyfills } })",
      '',
    ].join('\n'),
    'node_modules/@react-native/js-polyfills/package.json': { name: '@react-native/js-polyfills', version: '0.82.0' },
    'node_modules/@react-native/js-polyfills/index.js': "module.exports = () => [require.resolve('./error-guard.js')]\n",
    'node_modules/@react-native/js-polyfills/error-guard.js': '// @flow\nconst guard: {} = {}\nglobal.ErrorUtils = guard\n',
    'node_modules/react-native/package.json': { name: 'react-native', version: '0.82.0' },
    [INITIALIZE_CORE]: "'use strict'\nrequire('./setUpTimers')\n",
    [SET_UP_TIMERS]: '// @flow\nconst timers: Array<mixed> = []\nmodule.exports = timers\n',
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' })
  // Node loads the config and React Native's, not what they name for Metro: none of it scanned or carried as Node's.
  t.assert.equal(bundle.formats.get(METRO_CONFIG), 'commonjs')
  for (const rel of [INITIALIZE_CORE, SET_UP_TIMERS]) t.assert.equal(bundle.sources.has(rel), false, rel)
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('require, node, node-addons, module-sync').get(METRO_CONFIG)), { '@react-native/js-polyfills': 'node_modules/@react-native/js-polyfills/index.js' })
  // The polyfill Metro prepends, as Metro's.
  t.assert.equal(bundle.formats.get('node_modules/@react-native/js-polyfills/error-guard.js'), 'generic-javascript')
}))

test('buildBundle --metro keeps Node\'s edges of a file the configs and the app both reach apart from Metro\'s, as the plugin\'s run records them', withTmp(async (t, tmp) => {
  // The run records the package's edges twice: Metro's under '*', Node's (the config's require of
  // it) under Node's conditions. Folded into Metro's where they agree, Node's would be lost.
  jsProject(tmp, {
    'index.js': "import { a } from 'esm-utils'\nexport default a\n",
    'metro.config.js': "const { a } = require('esm-utils')\nmodule.exports = { a }\n",
  }, { name: 'app', version: '0.0.0' })
  const files = {
    'node_modules/esm-utils/package.json': JSON.stringify({ name: 'esm-utils', version: '1.0.0', type: 'module', main: 'lib/index.js' }),
    'node_modules/esm-utils/lib/index.js': "export * from './array.js'\nexport { b } from './b.js'\n",
    'node_modules/esm-utils/lib/array.js': 'export const a = 1\n',
    'node_modules/esm-utils/lib/b.js': 'export const b = 2\n',
  }
  writeTree(tmp, files)
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] })
  const index = 'node_modules/esm-utils/lib/index.js'
  const edges = { './array.js': 'node_modules/esm-utils/lib/array.js', './b.js': 'node_modules/esm-utils/lib/b.js' }
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get(index)), edges, 'Metro\'s')
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('node, import, module-sync, node-addons').get(index)), edges, 'Node\'s')
  // A file the configs alone reach keys Node's so too, as the run records them.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('require, node, node-addons, module-sync').get('metro.config.js')), { 'esm-utils': index })
  t.assert.ok(!bundle.imports.get('*').has('metro.config.js'))
}))

test('buildBundle --metro traces the toolchain Metro loads by name, its transform worker and with --babel(-aliases) its Babel transformer and the plugins and presets the Babel config names, as the bundler\'s', withTmp(async (t, tmp) => {
  // Metro requires its worker by `transformerPath`, the worker the Babel transformer by
  // `babelTransformerPath` (React Native's Metro config require.resolve's it): names, which no import
  // of the configs reaches, but the plugin's run loads, with @babel/core, the preset and its plugins.
  jsProject(tmp, { 'index.js': 'export default 1\n', 'aliases.json': '{}' }, { name: 'app', version: '0.0.0' })
  const pkg = (name, main, source) => pkgFiles(`node_modules/${name}`, name, main, source)
  const files = {
    ...pkg('metro', 'src/index.js', 'module.exports = {}\n'),
    ...pkg('metro-transform-worker', 'src/index.js', "const babel = require('@babel/core')\nmodule.exports = { babel }\n"),
    ...pkg('@babel/core', 'lib/index.js', "module.exports = require('./config/resolve-targets.js')\n"),
    'node_modules/@babel/core/lib/config/resolve-targets.js': "module.exports = require('@babel/helper-compilation-targets')\n",
    ...pkg('@babel/helper-compilation-targets', 'lib/index.js', 'exports.TargetNames = {}\n'),
    ...pkg('@react-native/metro-config', 'dist/index.js', 'module.exports = {}\n'),
    // The copy React Native's Metro config require.resolve's, not the project's.
    ...pkg('@react-native/metro-config/node_modules/@react-native/metro-babel-transformer', 'src/index.js', "require('@babel/core')\nmodule.exports = require('@react-native/babel-preset')\n"),
    ...pkg('@react-native/metro-babel-transformer', 'src/index.js', 'module.exports = {}\n'),
    ...pkg('@react-native/babel-preset', 'src/index.js', "module.exports = () => [require('@babel/plugin-transform-classes')]\n"),
    ...pkg('@babel/plugin-transform-classes', 'lib/index.js', "require('@babel/helper-compilation-targets')\nmodule.exports = {}\n"),
  }
  writeTree(tmp, files)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'] }
  const worker = [
    'node_modules/@babel/core/lib/config/resolve-targets.js', 'node_modules/@babel/core/lib/index.js', 'node_modules/@babel/helper-compilation-targets/lib/index.js',
    'node_modules/metro-transform-worker/src/index.js', 'node_modules/metro/src/index.js',
  ]
  const transformer = [
    'node_modules/@babel/plugin-transform-classes/lib/index.js',
    'node_modules/@react-native/babel-preset/src/index.js',
    'node_modules/@react-native/metro-config/node_modules/@react-native/metro-babel-transformer/src/index.js',
  ]

  // Metro and the worker it always runs, as the bundler's, in Node's format.
  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...worker, 'index.js'].toSorted())
  t.assert.deepStrictEqual([...bundle.reason['bundle:metro:build']].toSorted(), worker)
  t.assert.ok(worker.every((rel) => bundle.formats.get(rel) === 'commonjs'))

  // The Babel transformer, the copy @react-native/metro-config resolves, with what it runs.
  const babelled = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...babelled.sources.keys()].toSorted(), [...worker, ...transformer, 'index.js'].toSorted())
  t.assert.deepStrictEqual([...babelled.reason['bundle:metro:build']].toSorted(), [...worker, ...transformer].toSorted())

  // And the plugins and presets the Babel config names, by the names Babel requires them by, as the
  // project's own modules the config reaches name them.
  const named = {
    'babel.config.js': "module.exports = require('./create-babel-config.js')()\n",
    'create-babel-config.js': "module.exports = () => ({\n  presets: ['module:@react-native/babel-preset', '@acme'],\n" +
      "  plugins: [['module-resolver', { alias: {} }]],\n  env: { production: { plugins: ['@acme/strip', '@babel/x'] } },\n})\n",
    ...pkg('babel-plugin-module-resolver', 'lib/index.js', "module.exports = require('find-babel-config')\n"),
    ...pkg('find-babel-config', 'lib/index.js', 'module.exports = {}\n'),
    ...pkg('@acme/babel-preset', 'index.js', 'module.exports = {}\n'),
    ...pkg('@acme/babel-plugin-strip', 'index.js', 'module.exports = {}\n'),
    ...pkg('@babel/plugin-x', 'lib/index.js', 'module.exports = {}\n'),
    // Named by none: carried only as named.
    ...pkg('module-resolver', 'index.js', 'module.exports = {}\n'),
  }
  writeTree(tmp, named)
  const configured = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  const babel = [
    'babel.config.js', 'create-babel-config.js', 'node_modules/@acme/babel-plugin-strip/index.js', 'node_modules/@acme/babel-preset/index.js',
    'node_modules/@babel/plugin-x/lib/index.js', 'node_modules/babel-plugin-module-resolver/lib/index.js', 'node_modules/find-babel-config/lib/index.js',
  ]
  t.assert.deepStrictEqual([...configured.reason['bundle:metro:build']].toSorted(), [...worker, ...transformer, ...babel].toSorted())
  t.assert.ok(!configured.sources.has('node_modules/module-resolver/index.js'))
}))

test('buildBundle --metro traces Metro\'s minifier as its transform worker finds it, the stub a pnpm override puts there too', withTmp(async (t, tmp) => {
  // The worker requires its minifier (metro-config's default `minifierPath`) from its own directory, by a
  // name no import holds, as it minifies: carried as the bundler's, with what it imports, whether or
  // not this build minifies.
  const minifierDir = 'node_modules/metro-transform-worker/node_modules/metro-minify-terser'
  // A project with `files`, its minifier only beside the worker, as a pnpm install links it (to `link`).
  const project = async (dir, files, link) => {
    mkdirSync(dir)
    jsProject(dir, { 'index.js': 'export default 1\n' }, { name: 'app', version: '0.0.0' })
    writeTree(dir, {
      ...pkgFiles('node_modules/metro', 'metro', 'src/index.js', 'module.exports = {}\n'),
      ...pkgFiles('node_modules/metro-transform-worker', 'metro-transform-worker', 'src/index.js', 'module.exports = {}\n'),
      ...pkgFiles('node_modules/terser', 'terser', 'dist/bundle.min.js', 'exports.minify = () => {}\n'),
      ...files,
    })
    if (link !== undefined) {
      mkdirSync(dirname(join(dir, minifierDir)), { recursive: true })
      symlinkSync(link, join(dir, minifierDir))
    }
    return buildBundle({ cwd: dir, entries: ['index.js'], metro: true, platforms: ['ios'] })
  }
  const bundle = await project(join(tmp, 'terser'), pkgFiles(minifierDir, 'metro-minify-terser', 'src/index.js', "module.exports = require('terser')\n"))
  const minifier = [`${minifierDir}/src/index.js`, 'node_modules/terser/dist/bundle.min.js']
  t.assert.deepStrictEqual(minifier.filter((rel) => !bundle.reason['bundle:metro:build'].includes(rel)), [])
  t.assert.equal(bundle.formats.get(minifier[0]), 'commonjs')

  // A pnpm override linking it to a stub of the project's: that stub, and nothing of terser's.
  const stubbed = await project(join(tmp, 'stubbed'), { 'stubs/minifier/index.js': 'module.exports = {}\n' }, join('..', '..', '..', 'stubs', 'minifier'))
  t.assert.ok(stubbed.reason['bundle:metro:build'].includes('stubs/minifier/index.js'))
  t.assert.ok(!stubbed.sources.has(minifier[1]))
}))

test('buildBundle --metro traces what a Babel config\'s modules name as Babel plugins or presets by their form, anywhere in them', withTmp(async (t, tmp) => {
  // A module of the Babel config by its name (create-babel-config.js, @org/babel-config) names its plugins
  // as strings it builds the config of: in a variable, joined to a path, spread into `plugins`, wherever.
  const files = {
    'package.json': JSON.stringify({ name: 'app', version: '0.0.0' }),
    'pnpm-workspace.yaml': '',
    'index.js': 'export default 1\n',
    'aliases.json': '{}',
    'babel.config.js': "module.exports = require('./create-babel-config.js')()\n",
    'create-babel-config.js': [
      "const path = require('path')",
      "const shared = require('@org/babel-config')",
      "const { alias } = require('./aliases.js')",
      "const inline = path.resolve(__dirname, 'node_modules/@org/foo-babel-whatever/babel/plugin-inline.js')",
      "const extra = ['@babel/plugin-transform-arrow-functions', '@babel/plugin-transform-numeric-separator']",
      "const production = ['babel-plugin-transform-remove-console', 'babel-plugin-missing']",
      'module.exports = () => ({',
      "  presets: ['module:@org/babel-config-native'],",
      "  plugins: [inline, ...extra, ...shared, ['module-resolver', { alias }]],",
      '  env: { production: { plugins: production } },',
      '})',
      '',
    ].join('\n'),
    // Not a Babel config's by its name: what it names isn't read.
    'aliases.js': "exports.alias = {}\nexports.unused = 'babel-plugin-unused'\n",
    // A Babel config's by its name, but one the config doesn't reach: neither carried nor read.
    'old-babel-config.js': "module.exports = { plugins: ['babel-plugin-unreached'] }\n",
    ...pkgFiles('node_modules/@org/babel-config', '@org/babel-config', 'index.js', "module.exports = ['@babel/plugin-transform-export-namespace-from']\n"),
    // A shared config found by its name alone, which names a plugin in turn.
    ...pkgFiles('node_modules/@org/babel-config-native', '@org/babel-config-native', 'index.js', "module.exports = () => ({ plugins: ['babel-plugin-from-shared'] })\n"),
    ...pkgFiles('node_modules/@org/foo-babel-whatever', '@org/foo-babel-whatever', 'index.js', 'module.exports = {}\n'),
    'node_modules/@org/foo-babel-whatever/babel/plugin-inline.js': "module.exports = require('./helper.js')\n",
    'node_modules/@org/foo-babel-whatever/babel/helper.js': 'module.exports = {}\n',
    ...pkgFiles('node_modules/@babel/plugin-transform-arrow-functions', '@babel/plugin-transform-arrow-functions', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@babel/plugin-transform-numeric-separator', '@babel/plugin-transform-numeric-separator', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@babel/plugin-transform-export-namespace-from', '@babel/plugin-transform-export-namespace-from', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-transform-remove-console', 'babel-plugin-transform-remove-console', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-module-resolver', 'babel-plugin-module-resolver', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-from-shared', 'babel-plugin-from-shared', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-unused', 'babel-plugin-unused', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-unreached', 'babel-plugin-unreached', 'index.js', 'module.exports = {}\n'),
  }
  writeTree(tmp, files)
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...bundle.reason['bundle:metro:build']].toSorted(), [
    'aliases.js',
    'babel.config.js',
    'create-babel-config.js',
    'node_modules/@babel/plugin-transform-arrow-functions/lib/index.js',
    'node_modules/@babel/plugin-transform-export-namespace-from/lib/index.js',
    'node_modules/@babel/plugin-transform-numeric-separator/lib/index.js',
    'node_modules/@org/babel-config-native/index.js',
    'node_modules/@org/babel-config/index.js',
    'node_modules/@org/foo-babel-whatever/babel/helper.js',
    'node_modules/@org/foo-babel-whatever/babel/plugin-inline.js',
    'node_modules/babel-plugin-from-shared/index.js',
    'node_modules/babel-plugin-module-resolver/lib/index.js',
    'node_modules/babel-plugin-transform-remove-console/lib/index.js',
  ])
  t.assert.ok(!bundle.sources.has('node_modules/babel-plugin-unused/index.js'))
  t.assert.ok(!bundle.sources.has('old-babel-config.js'))
  t.assert.ok(!bundle.sources.has('node_modules/babel-plugin-unreached/index.js'))
}))

test('buildBundle --metro traces the plugins and presets a Babel config\'s modules name by a path they compute, in the lists Babel takes them from', withTmp(async (t, tmp) => {
  // A plugin named by a path into its package, joined to the module's own directory, or resolved by
  // require.resolve, from the module calling it: written in `plugins`, held in a variable, pushed onto a
  // list so named, or in an array concatenated onto one. A path the config computes for anything else
  // (a module-resolver alias or root) names no plugin.
  const files = {
    'package.json': JSON.stringify({ name: 'app', version: '0.0.0' }),
    'pnpm-workspace.yaml': '',
    'index.js': 'export default 1\n',
    'aliases.json': '{}',
    'babel.config.js': "module.exports = require('./create-babel-config.js')()\n",
    'create-babel-config.js': [
      "const path = require('path')",
      "const shared = require('@org/babel-config-shared')",
      "const ticker = path.join(__dirname, 'node_modules', '@org/ticker', 'plugin.js')",
      "const more = [path.resolve(__dirname, 'node_modules/@org/tail/plugin.js'), 'two']",
      // One array named as plugins and as presets: each name is read as both.
      "const both = ['@org/both']",
      // A list made of another: concatenated onto, filtered.
      "const base = [path.resolve(__dirname, 'node_modules/@org/first/plugin.js')]",
      'const production = true',
      "const groups = [['sixth', 'seventh']]",
      'module.exports = () => {',
      "  const plugins = [path.resolve(__dirname, 'node_modules/@org/motion/plugin')]",
      '  plugins.push(ticker)',
      '  return {',
      "    presets: [require.resolve('@org/preset-native'), ...shared.presets, ...both],",
      '    plugins: [',
      '      ...plugins.concat(more),',
      '      ...both,',
      "      ...base.concat(['second']),",
      "      ...[production && 'third', null].filter(Boolean),",
      "      ...[['fourth', 'fifth']].flat(),",
      "      ...[...groups].flat(),",
      "      ...[[['eighth', 'ninth']]].flat(2),",
      "      ['module-resolver', { root: [path.resolve(__dirname, 'src')], alias: { lib: path.resolve(__dirname, 'node_modules/@org/aliased') } }],",
      '    ],',
      '  }',
      '}',
      '',
    ].join('\n'),
    'src/index.js': 'module.exports = 1\n',
    ...pkgFiles('node_modules/@org/motion', '@org/motion', 'src/index.js', 'module.exports = 1\n'),
    'node_modules/@org/motion/plugin/index.js': "module.exports = require('./build/plugin.js')\n",
    // The plugin runs Babel with transforms of its own, by `require.resolve`, as react-native-reanimated's
    // does; one not installed, which it probes, resolves nowhere.
    'node_modules/@org/motion/plugin/build/plugin.js': [
      "const path = require('path')",
      "const transforms = [require.resolve('@org/inner-transform'), [require.resolve('@org/inner-preset'), { loose: true }]]",
      // A copy of its own it resolves in `paths`, besides the one it require()s: traced, the require()'s edge kept.
      "const own = require('@org/inner-transform')",
      "const vendored = require.resolve('@org/inner-transform', { paths: [path.join(__dirname, 'vendor')] })",
      "const lint = require('./lint.js')",
      "const optional = (() => { try { return require.resolve('@org/not-installed') } catch { return null } })()",
      'module.exports = () => ({ visitor: {} })',
      '',
    ].join('\n'),
    ...pkgFiles('node_modules/@org/inner-transform', '@org/inner-transform', 'index.js', "module.exports = require('./helper.js')\n"),
    'node_modules/@org/inner-transform/helper.js': 'module.exports = {}\n',
    ...pkgFiles('node_modules/@org/motion/plugin/build/vendor/node_modules/@org/inner-transform', '@org/inner-transform', 'index.js', 'module.exports = 2\n'),
    // A module it requires that only resolves one, in either place, the call split across lines: both
    // copies traced, the first resolution's edge kept.
    'node_modules/@org/motion/plugin/build/lint.js': [
      "const path = require('path')",
      "module.exports = [require\n  .resolve('@org/lint-transform'), require\n  .resolve('@org/lint-transform', { paths: [path.join(__dirname, 'vendor')] })]",
      '',
    ].join('\n'),
    ...pkgFiles('node_modules/@org/lint-transform', '@org/lint-transform', 'index.js', 'module.exports = 1\n'),
    ...pkgFiles('node_modules/@org/motion/plugin/build/vendor/node_modules/@org/lint-transform', '@org/lint-transform', 'index.js', 'module.exports = 2\n'),
    ...pkgFiles('node_modules/@org/inner-preset', '@org/inner-preset', 'lib/index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/ticker', '@org/ticker', 'index.js', 'module.exports = 1\n'),
    'node_modules/@org/ticker/plugin.js': 'module.exports = () => ({ visitor: {} })\n',
    ...pkgFiles('node_modules/@org/preset-native', '@org/preset-native', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/tail', '@org/tail', 'index.js', 'module.exports = 1\n'),
    'node_modules/@org/tail/plugin.js': 'module.exports = () => ({ visitor: {} })\n',
    ...pkgFiles('node_modules/babel-plugin-two', 'babel-plugin-two', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@org/babel-plugin-both', '@org/babel-plugin-both', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@org/first', '@org/first', 'index.js', 'module.exports = 1\n'),
    'node_modules/@org/first/plugin.js': 'module.exports = () => ({ visitor: {} })\n',
    ...pkgFiles('node_modules/babel-plugin-second', 'babel-plugin-second', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-third', 'babel-plugin-third', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-fourth', 'babel-plugin-fourth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-fifth', 'babel-plugin-fifth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-sixth', 'babel-plugin-sixth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-seventh', 'babel-plugin-seventh', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-eighth', 'babel-plugin-eighth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-ninth', 'babel-plugin-ninth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@org/babel-preset-both', '@org/babel-preset-both', 'index.js', 'module.exports = {}\n'),
    // A shared config whose require.resolve finds its own copy of a preset, not the project's.
    ...pkgFiles('node_modules/@org/babel-config-shared', '@org/babel-config-shared', 'index.js', [
      "const path = require('path')",
      "exports.presets = [require.resolve('@org/preset-inner'), require.resolve('@org/preset-vendored', { paths: [path.join(__dirname, 'vendor')] })]",
      '',
    ].join('\n')),
    // Where its require.resolve looks, in the paths it gives, not the project's copy.
    ...pkgFiles('node_modules/@org/babel-config-shared/vendor/node_modules/@org/preset-vendored', '@org/preset-vendored', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/preset-vendored', '@org/preset-vendored', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/babel-config-shared/node_modules/@org/preset-inner', '@org/preset-inner', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/preset-inner', '@org/preset-inner', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/aliased', '@org/aliased', 'index.js', 'module.exports = 1\n'),
    ...pkgFiles('node_modules/babel-plugin-module-resolver', 'babel-plugin-module-resolver', 'lib/index.js', 'module.exports = {}\n'),
  }
  writeTree(tmp, files)
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...bundle.reason['bundle:metro:build']].toSorted(), [
    'babel.config.js',
    'create-babel-config.js',
    'node_modules/@org/babel-config-shared/index.js',
    'node_modules/@org/babel-config-shared/node_modules/@org/preset-inner/index.js',
    'node_modules/@org/babel-config-shared/vendor/node_modules/@org/preset-vendored/index.js',
    'node_modules/@org/babel-plugin-both/index.js',
    'node_modules/@org/babel-preset-both/index.js',
    'node_modules/@org/first/plugin.js',
    'node_modules/@org/inner-preset/lib/index.js',
    'node_modules/@org/inner-transform/helper.js',
    'node_modules/@org/inner-transform/index.js',
    'node_modules/@org/lint-transform/index.js',
    'node_modules/@org/motion/plugin/build/lint.js',
    'node_modules/@org/motion/plugin/build/plugin.js',
    'node_modules/@org/motion/plugin/build/vendor/node_modules/@org/inner-transform/index.js',
    'node_modules/@org/motion/plugin/build/vendor/node_modules/@org/lint-transform/index.js',
    'node_modules/@org/motion/plugin/index.js',
    'node_modules/@org/preset-native/index.js',
    'node_modules/@org/tail/plugin.js',
    'node_modules/@org/ticker/plugin.js',
    'node_modules/babel-plugin-eighth/index.js',
    'node_modules/babel-plugin-fifth/index.js',
    'node_modules/babel-plugin-fourth/index.js',
    'node_modules/babel-plugin-module-resolver/lib/index.js',
    'node_modules/babel-plugin-ninth/index.js',
    'node_modules/babel-plugin-second/index.js',
    'node_modules/babel-plugin-seventh/index.js',
    'node_modules/babel-plugin-sixth/index.js',
    'node_modules/babel-plugin-third/index.js',
    'node_modules/babel-plugin-two/index.js',
  ])
  t.assert.ok(!bundle.sources.has('node_modules/@org/preset-inner/index.js'))
  t.assert.ok(!bundle.sources.has('node_modules/@org/preset-vendored/index.js'))
  t.assert.ok(!bundle.sources.has('node_modules/@org/aliased/index.js'))
  // With the edges Node's resolution makes, as a run records them.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('require, node, node-addons, module-sync').get('node_modules/@org/motion/plugin/build/plugin.js')), {
    '@org/inner-preset': 'node_modules/@org/inner-preset/lib/index.js',
    '@org/inner-transform': 'node_modules/@org/inner-transform/index.js',
    './lint.js': 'node_modules/@org/motion/plugin/build/lint.js',
  })
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('require, node, node-addons, module-sync').get('node_modules/@org/motion/plugin/build/lint.js')), {
    '@org/lint-transform': 'node_modules/@org/lint-transform/index.js',
  })
  t.assert.ok(!bundle.sources.has('src/index.js'))
}))

test('buildBundle --metro traces the CLI an app runs Metro through, Metro, what they load by path, and the React Native configs of the app\'s packages', withTmp(async (t, tmp) => {
  // The run of `react-native bundle` loads React Native's CLI, the React Native config of each of the
  // app's packages (react-native's own naming its CLI plugin), Metro as that plugin finds it, Metro's
  // worker, the child process jest-worker forks it in and metro-file-map's Haste worker, and the
  // transformers withStasis() points Metro at: each by a name or path, as the bundler's.
  const cliPlugin = 'node_modules/react-native/node_modules/@react-native/community-cli-plugin'
  const someLib = 'node_modules/.pnpm/some-lib@1.0.0/node_modules'
  const files = {
    'package.json': JSON.stringify({ name: 'app', version: '0.0.0', dependencies: { 'react-native': '*', 'some-lib': '*', 'plain-lib': '*' } }),
    'pnpm-workspace.yaml': '',
    'index.js': 'export default 1\n',
    'metro.config.js': "module.exports = require('@exodus/stasis-plugins/src/metro.js').withStasis({})\n",
    ...pkgFiles('node_modules/react-native', 'react-native', 'index.js', 'module.exports = {}\n'),
    'node_modules/react-native/cli.js': "require('@react-native-community/cli').run()\n",
    'node_modules/react-native/react-native.config.js': "module.exports = { commands: require('@react-native/community-cli-plugin').commands }\n",
    ...pkgFiles('node_modules/@react-native-community/cli', '@react-native-community/cli', 'build/index.js', 'exports.run = () => {}\n'),
    ...pkgFiles(cliPlugin, '@react-native/community-cli-plugin', 'dist/index.js', "exports.commands = [require('metro')]\n"),
    // The Metro React Native's CLI plugin finds, not the project's.
    ...pkgFiles(`${cliPlugin}/node_modules/metro`, 'metro', 'src/index.js', 'module.exports = {}\n'),
    // Metro's worker, which Metro forks by path alone.
    [`${cliPlugin}/node_modules/metro/src/DeltaBundler/Worker.js`]: "module.exports = require('./Worker.flow')\n",
    [`${cliPlugin}/node_modules/metro/src/DeltaBundler/Worker.flow.js`]: 'exports.transform = () => {}\n',
    ...pkgFiles('node_modules/metro', 'metro', 'src/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/metro-transform-worker', 'metro-transform-worker', 'src/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/jest-worker', 'jest-worker', 'build/index.js', 'module.exports = {}\n'),
    'node_modules/jest-worker/build/workers/processChild.js': "require('jest-util')\n",
    ...pkgFiles('node_modules/jest-util', 'jest-util', 'build/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/metro-file-map', 'metro-file-map', 'src/index.js', 'module.exports = {}\n'),
    'node_modules/metro-file-map/src/plugins/haste/worker.js': 'module.exports = {}\n',
    // Installed by pnpm: linked into node_modules from the store, beside what it requires.
    ...pkgFiles(`${someLib}/some-lib`, 'some-lib', 'index.js', 'module.exports = {}\n'),
    [`${someLib}/some-lib/react-native.config.js`]: "module.exports = { dependency: require('lib-dep') }\n",
    ...pkgFiles(`${someLib}/lib-dep`, 'lib-dep', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/plain-lib', 'plain-lib', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@exodus/stasis-plugins', '@exodus/stasis-plugins', 'src/metro.js', 'exports.withStasis = (config) => config\n'),
    'node_modules/@exodus/stasis-plugins/src/metro-transformer.js': 'exports.transform = () => {}\n',
    'node_modules/@exodus/stasis-plugins/src/metro-babel-transformer.js': 'exports.transform = () => {}\n',
  }
  writeTree(tmp, files)
  symlinkSync(join(tmp, someLib, 'some-lib'), join(tmp, 'node_modules', 'some-lib'), 'dir')
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'] })
  t.assert.deepStrictEqual([...bundle.reason['bundle:metro:build']].toSorted(), [
    `${cliPlugin}/dist/index.js`,
    `${cliPlugin}/node_modules/metro/src/index.js`,
    `${cliPlugin}/node_modules/metro/src/DeltaBundler/Worker.js`,
    `${cliPlugin}/node_modules/metro/src/DeltaBundler/Worker.flow.js`,
    'metro.config.js',
    'node_modules/@exodus/stasis-plugins/src/metro-babel-transformer.js',
    'node_modules/@exodus/stasis-plugins/src/metro-transformer.js',
    'node_modules/@exodus/stasis-plugins/src/metro.js',
    'node_modules/@react-native-community/cli/build/index.js',
    'node_modules/jest-util/build/index.js',
    'node_modules/jest-worker/build/workers/processChild.js',
    'node_modules/metro-file-map/src/plugins/haste/worker.js',
    'node_modules/metro-transform-worker/src/index.js',
    'node_modules/react-native/cli.js',
    'node_modules/react-native/react-native.config.js',
    // By its real path, and what it requires beside it in the store.
    `${someLib}/some-lib/react-native.config.js`,
    `${someLib}/lib-dep/index.js`,
  ].toSorted())
  t.assert.ok(!bundle.sources.has('node_modules/metro/src/index.js'), 'not the project\'s metro')
  t.assert.equal(bundle.formats.get('node_modules/react-native/cli.js'), 'commonjs')
}))

test('buildBundle --metro keeps Metro\'s resolution apart where Node, for the configs, misses an import of a file both reach', withTmp(async (t, tmp) => {
  // Under `*`, Metro's edge would serve Node, which the config catches the miss of, the package's React Native
  // file. A miss in a file the configs alone reach is only warned of.
  jsProject(tmp, {
    'index.js': "import shared from './shared.js'\nexport default shared\n",
    'shared.js': "let rn = null\ntry { rn = require('rn-only') } catch {}\nmodule.exports = rn\n",
    'metro.config.js': "try { require('rn-only') } catch {}\nmodule.exports = {}\n",
  }, { name: 'app', version: '0.0.0' })
  mkdirSync(join(tmp, 'node_modules', 'rn-only'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'rn-only', 'package.json'), JSON.stringify({ name: 'rn-only', version: '1.0.0', exports: { 'react-native': './rn.js' } }))
  writeFileSync(join(tmp, 'node_modules', 'rn-only', 'rn.js'), "module.exports = 'rn'\n")
  const metro = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'] }

  const bundle = await buildBundle(metro)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'metro.config.js', 'node_modules/rn-only/rn.js', 'shared.js'])
  t.assert.ok(!bundle.imports.get('*').has('metro.config.js'), 'the config\'s miss is none of the edges')

  writeFileSync(join(tmp, 'metro.config.js'), "require('./shared.js')\nmodule.exports = {}\n")
  const { imports } = await buildBundle(metro)
  t.assert.equal(imports.get('*').get('shared.js')?.has('rn-only') ?? false, false)
  t.assert.equal(imports.get('react-native (mainFields: react-native, browser, main)').get('shared.js').get('rn-only'), 'node_modules/rn-only/rn.js')
  t.assert.deepStrictEqual([...imports].filter(([, byParent]) => byParent.get('shared.js')?.has('rn-only')).map(([key]) => key), ['react-native (mainFields: react-native, browser, main)'])
}))

test('buildBundle --metro records the code Metro builds as generic, as the Metro plugin does, but in the format its name gives it', withTmp(async (t, tmp) => {
  // Metro transforms each file from source, whatever Node would load it as: a typeless .js with
  // import/export, a .ts or a .jsx alike, each generic JavaScript or TypeScript. A .json, .mjs or .cjs
  // keeps the format its name alone gives it, as Node loads it too, and an asset keeps the format its
  // bytes are stored in.
  jsProject(tmp, {
    'index.js': "import './comp.jsx'\nimport './mod.ts'\nimport './util.mjs'\nimport './lib.cjs'\nimport './data.json'\nimport logo from './logo.png'\nexport default logo\n",
    'comp.jsx': 'export default () => <div />\n',
    'mod.ts': 'export const n: number = 1\n',
    'util.mjs': 'export default 3\n',
    'lib.cjs': 'module.exports = 4\n',
    'data.json': '{}',
  }, { name: 'app', version: '0.0.0' })
  writeAssets(tmp)
  const options = { cwd: tmp, entries: ['index.js'], resources: ['png'] }
  const bundle = await buildBundle({ ...options, metro: true, platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['comp.jsx', 'data.json', 'index.js', 'lib.cjs', 'logo.png', 'mod.ts', 'util.mjs'])
  t.assert.deepStrictEqual(Object.fromEntries([...bundle.formats].toSorted(([a], [b]) => (a < b ? -1 : 1))), {
    'comp.jsx': 'generic-javascript', 'data.json': 'json', 'index.js': 'generic-javascript', 'lib.cjs': 'commonjs', 'logo.png': 'resource:base64', 'mod.ts': 'generic-typescript', 'util.mjs': 'module',
  })
  // --mainFields records each as Node loads it.
  const fields = await buildBundle({ ...options, mainFields: ['main'] })
  t.assert.equal(fields.formats.get('index.js'), 'module')
  t.assert.equal(fields.formats.get('data.json'), 'json')
}))

// What Babel and Metro add to a React Native build, installed as their packages lay them out:
// @babel/runtime's helpers (with esm/ ones beside them, which Metro's CommonJS build never takes),
// metro-runtime's module system and asyncRequire, @react-native/js-polyfills listing two of its
// three files for Metro to prepend, and react's JSX runtime.
const writeMetroAddedPackages = (tmp) => {
  const files = {
    '@babel/runtime/package.json': JSON.stringify({ name: '@babel/runtime', version: '7.28.0' }),
    '@babel/runtime/helpers/interopRequireDefault.js': 'module.exports = (o) => o\n',
    '@babel/runtime/helpers/toPropertyKey.js': "var _typeof = require('./typeof.js')\nmodule.exports = (k) => _typeof(k)\n",
    '@babel/runtime/helpers/typeof.js': 'module.exports = (o) => typeof o\n',
    '@babel/runtime/helpers/esm/typeof.js': 'export default (o) => typeof o\n',
    'metro-runtime/package.json': JSON.stringify({ name: 'metro-runtime', version: '0.83.0' }),
    'metro-runtime/src/polyfills/require.js': 'global.__r = () => {}\n',
    'metro-runtime/src/modules/asyncRequire.js': 'module.exports = () => {}\n',
    '@react-native/js-polyfills/package.json': JSON.stringify({ name: '@react-native/js-polyfills', version: '0.81.0' }),
    '@react-native/js-polyfills/index.js': "'use strict'\nmodule.exports = () => [\n  require.resolve('./console.js'),\n  require.resolve('./error-guard.js'),\n]\n",
    '@react-native/js-polyfills/console.js': 'global.console = global.console\n',
    '@react-native/js-polyfills/error-guard.js': 'global.ErrorUtils = {}\n',
    '@react-native/js-polyfills/Object.es8.js': 'Object.entries = Object.entries\n',
    'react/package.json': JSON.stringify({ name: 'react', version: '19.1.0' }),
    'react/jsx-runtime.js': "if (process.env.NODE_ENV === 'production') module.exports = require('./cjs/react-jsx-runtime.production.js')\nelse module.exports = require('./cjs/react-jsx-runtime.development.js')\n",
    'react/cjs/react-jsx-runtime.production.js': 'exports.jsx = 1\n',
    'react/cjs/react-jsx-runtime.development.js': 'exports.jsx = 2\n',
  }
  writeTree(join(tmp, 'node_modules'), files)
}

const METRO_ADDED = {
  helpers: ['node_modules/@babel/runtime/helpers/interopRequireDefault.js', 'node_modules/@babel/runtime/helpers/toPropertyKey.js', 'node_modules/@babel/runtime/helpers/typeof.js'],
  runtime: ['node_modules/metro-runtime/src/polyfills/require.js'],
  // For an `import()`, as Metro adds it then (its graph, the Metro plugin's).
  asyncRequire: ['node_modules/metro-runtime/src/modules/asyncRequire.js'],
  polyfills: ['node_modules/@react-native/js-polyfills/console.js', 'node_modules/@react-native/js-polyfills/error-guard.js'],
  // Its production build alone: --metro defines process.env.NODE_ENV as Metro's release build does.
  jsx: ['node_modules/react/cjs/react-jsx-runtime.production.js', 'node_modules/react/jsx-runtime.js'],
}

test('buildBundle --metro records no edge for an import listing types alone, which Babel erases, as the Metro plugin records none', withTmp(async (t, tmp) => {
  // `import { type A } from` loads its module under Node (`import {} from`), but Babel's Flow and
  // TypeScript transforms erase it whole, so Metro depends on nothing there.
  jsProject(tmp, {
    'index.js': [
      '// @flow',
      "import {type A, typeof B} from './types.js'",
      "import {type C, D} from './mixed.js'",
      "import {} from './side.js'",
      "import { /* run it */ } from './init.js'",
      "import type {E} from './erased.js'",
      "import view from './view.ts'",
      'export default [D, view]',
      '',
    ].join('\n'),
    'types.js': '// @flow\nexport type A = number\nexport const B = 1\n',
    'mixed.js': '// @flow\nexport type C = number\nexport const D = 1\n',
    'side.js': 'globalThis.side = 1\n',
    'init.js': 'globalThis.init = 1\n',
    'erased.js': '// @flow\nexport type E = number\n',
    'view.ts': "import {type F} from './ts-types.ts'\nexport {type G} from './ts-more.ts'\nconst f: F = 1\nexport default f\n",
    'ts-types.ts': 'export type F = number\n',
    'ts-more.ts': 'export type G = number\n',
  }, { name: 'app', version: '0.0.0' })
  const metro = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], flow: true })
  // A statement written with no specifiers stays an edge, a comment in it whatever.
  t.assert.deepStrictEqual([...metro.sources.keys()].toSorted(), ['index.js', 'init.js', 'mixed.js', 'side.js', 'view.ts'])
  t.assert.deepStrictEqual(Object.fromEntries(metro.imports.get('*').get('index.js')), { './init.js': 'init.js', './mixed.js': 'mixed.js', './side.js': 'side.js', './view.ts': 'view.ts' })
  t.assert.equal(metro.imports.get('*').get('view.ts'), undefined)

  // Node keeps each (but `import type`), as `import {} from`.
  const node = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], flow: true })
  t.assert.deepStrictEqual([...node.sources.keys()].toSorted(), ['index.js', 'init.js', 'mixed.js', 'side.js', 'ts-more.ts', 'ts-types.ts', 'types.js', 'view.ts'])
}))

test('buildBundle --metro --babel keeps an import listing types alone where the project\'s TypeScript transform keeps it (onlyRemoveTypeImports)', withTmp(async (t, tmp) => {
  // The project's babel.config.js runs Babel's TypeScript transform with `onlyRemoveTypeImports`
  // (here a stand-in under its name), which keeps `import { type A } from './a.ts'` as
  // `import {} from './a.ts'`: a dependency Metro has. Only --babel runs the config to see it.
  jsProject(tmp, {
    'index.ts': "import {type A} from './a.ts'\nexport const n: A = 1\n",
    'a.ts': 'export type A = number\n',
    'aliases.json': '{}',
    'babel.config.js': "module.exports = { overrides: [{ test: /\\.ts$/, plugins: [[() => ({ name: 'transform-typescript', visitor: {} }), { onlyRemoveTypeImports: true }]] }] }\n",
  }, { name: 'app', version: '0.0.0' })
  symlinkSync(repoPath('node_modules'), join(tmp, 'node_modules'), 'dir')
  const options = { cwd: tmp, entries: ['index.ts'], metro: true, platforms: ['ios'] }
  const kept = await buildBundle({ ...options, babel: true })
  t.assert.equal(kept.imports.get('*').get('index.ts')?.get('./a.ts'), 'a.ts')
  t.assert.ok(kept.sources.has('a.ts'))
  // --babel-aliases runs no config: React Native's preset's default, erased.
  const erased = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.equal(erased.imports.get('*').get('index.ts'), undefined)
  t.assert.ok(!erased.sources.has('a.ts'))
}))

test('buildBundle --metro carries what Babel and Metro add to the build, as Metro bundles it, though the source imports none of it', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "export default () => <div />\nexport const lazy = () => import('./plain.js')\n", 'plain.js': 'export default 1\n', 'aliases.json': '{}' }, { name: 'app', version: '0.0.0' })
  writeMetroAddedPackages(tmp)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] }
  // Babel's (--babel-aliases): its helpers, all of them, which ones it adds hanging on the syntax a
  // file uses; Metro's module system; the polyfills React Native's Metro config prepends, as
  // js-polyfills lists them (read, never run). And the JSX runtime for JSX (--jsx, which --metro
  // turns on), and Metro's asyncRequire for the `import()`.
  const bundle = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...Object.values(METRO_ADDED).flat(), 'index.js', 'plain.js'].toSorted())
  // No edge to any from the source, which imports none; theirs among themselves, written in theirs.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './plain.js': 'plain.js' })
  t.assert.equal(importTarget(bundle, 'node_modules/@babel/runtime/helpers/toPropertyKey.js', './typeof.js'), 'node_modules/@babel/runtime/helpers/typeof.js')
  // Metro's code: generic.
  t.assert.equal(bundle.formats.get('node_modules/react/jsx-runtime.js'), 'generic-javascript')
  // Plain --metro adds none of the rest for a file with no `import()`: the JSX runtime alone, as
  // --jsx adds it to any file; a .tsx file, JSX itself, takes it without --jsx or --metro.
  t.assert.deepStrictEqual([...(await buildBundle({ ...options, entries: ['plain.js'] })).sources.keys()].toSorted(), [...METRO_ADDED.jsx, 'plain.js'].toSorted())
  writeFileSync(join(tmp, 'view.tsx'), 'export const View = () => <div />\n')
  const tsx = await buildBundle({ ...options, entries: ['view.tsx'] })
  t.assert.deepStrictEqual([...tsx.sources.keys()].toSorted(), [...METRO_ADDED.jsx, 'view.tsx'].toSorted())
}))

// As pnpm lays them out: React Native's Metro config depends on js-polyfills and metro-config, which depends on
// metro-runtime, and none of those is linked at the project's root.
test('buildBundle --metro finds what Metro prepends and adds where its packages link them, as the app\'s', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "export const lazy = () => import('./plain.js')\n", 'plain.js': 'export default 1\n', 'aliases.json': '{}' }, { name: 'app', version: '0.0.0' })
  const config = '@react-native/metro-config'
  const polyfills = `${config}/node_modules/@react-native/js-polyfills`
  const runtime = `${config}/node_modules/metro-config/node_modules/metro-runtime`
  writeTree(join(tmp, 'node_modules'), {
    [`${config}/package.json`]: JSON.stringify({ name: config, version: '0.88.0' }),
    [`${polyfills}/package.json`]: JSON.stringify({ name: '@react-native/js-polyfills', version: '0.88.0' }),
    [`${polyfills}/index.js`]: "module.exports = () => [require.resolve('./console.js'), require.resolve('./error-guard.js')]\n",
    [`${polyfills}/console.js`]: 'global.console = global.console\n',
    [`${polyfills}/error-guard.js`]: 'global.ErrorUtils = {}\n',
    [`${config}/node_modules/metro-config/package.json`]: JSON.stringify({ name: 'metro-config', version: '0.87.0' }),
    [`${runtime}/package.json`]: JSON.stringify({ name: 'metro-runtime', version: '0.87.0' }),
    [`${runtime}/src/polyfills/require.js`]: 'global.__r = () => {}\n',
    [`${runtime}/src/modules/asyncRequire.js`]: 'module.exports = () => {}\n',
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['android'], babelAliases: 'aliases.json' })
  const added = [`${runtime}/src/polyfills/require.js`, `${runtime}/src/modules/asyncRequire.js`, `${polyfills}/console.js`, `${polyfills}/error-guard.js`].map((rel) => `node_modules/${rel}`)
  // What the app's bundle runs: `bundle:metro`'s, as the app's own code is.
  t.assert.deepStrictEqual(added.filter((rel) => !bundle.reason['bundle:metro'].includes(rel)), [])
}))

test('buildBundle --metro carries the file the Metro plugin auto-includes as the bundler\'s, and Metro\'s asyncRequire for an import() as the app\'s', withTmp(async (t, tmp) => {
  // Under the project at app/: setup_env.sh, which React Native's CLI runs as each command of it
  // starts, and asyncRequire, which Metro adds for an `import()`. Each as a require() from the project
  // resolves it.
  const app = join(tmp, 'app')
  mkdirSync(app)
  const lazy = { 'index.js': "export const lazy = () => import('./lazy.js')\n", 'lazy.js': 'export default 1\n' }
  jsProject(app, lazy, { name: 'app', version: '0.0.0' })
  const ASYNC_REQUIRE = 'node_modules/metro-runtime/src/modules/asyncRequire.js'
  const SETUP_ENV = 'node_modules/@react-native-community/cli/setup_env.sh'
  writeTree(app, {
    'node_modules/metro-runtime/package.json': { name: 'metro-runtime', version: '0.83.0' },
    [ASYNC_REQUIRE]: 'module.exports = () => {}\n',
    'node_modules/@react-native-community/cli/package.json': { name: '@react-native-community/cli', version: '20.0.0' },
    [SETUP_ENV]: '#!/bin/bash\nexport NODE_BINARY=node\n',
  })
  chmodSync(join(app, SETUP_ENV), 0o755)
  const options = { cwd: app, entries: ['index.js'], metro: true, platforms: ['ios'] }

  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'lazy.js', ASYNC_REQUIRE, SETUP_ENV].toSorted())
  // asyncRequire is Metro's code (generic), the app's; setup_env.sh, tagged by the shared classifier,
  // the bundler's, as the plugin's run is, and executable, as the CLI runs it. No edge to either.
  t.assert.equal(bundle.formats.get(ASYNC_REQUIRE), 'generic-javascript')
  t.assert.equal(bundle.formats.get(SETUP_ENV), 'shell')
  t.assert.deepStrictEqual(bundle.reason['bundle:metro:build'], [SETUP_ENV])
  t.assert.deepStrictEqual(bundle.reason['bundle:metro'].toSorted(), ['index.js', 'lazy.js', ASYNC_REQUIRE].toSorted())
  t.assert.deepStrictEqual([...bundle.executable], [SETUP_ENV])
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './lazy.js': 'lazy.js' })
  // With no `import()`, Metro adds no asyncRequire.
  t.assert.deepStrictEqual([...(await buildBundle({ ...options, entries: ['lazy.js'] })).sources.keys()].toSorted(), ['lazy.js', SETUP_ENV])

  // One that isn't installed is passed over; so is one resolving outside the project root. (A project
  // of its own: Node caches what a path resolved to.)
  const other = join(tmp, 'other', 'app')
  mkdirSync(other, { recursive: true })
  jsProject(other, { 'index.js': 'export default 1\n' }, { name: 'app', version: '0.0.0' })
  cpSync(join(app, 'node_modules', '@react-native-community'), join(tmp, 'other', 'node_modules', '@react-native-community'), { recursive: true })
  t.assert.deepStrictEqual([...(await buildBundle({ ...options, cwd: other })).sources.keys()], ['index.js'])

  // Where metro-runtime lies only beside Metro (nested under it, as a pnpm install links it), it is
  // found through Metro, which depends on it.
  const nested = join(tmp, 'nested')
  mkdirSync(nested)
  jsProject(nested, lazy, { name: 'app', version: '0.0.0' })
  const NESTED = 'node_modules/metro/node_modules/metro-runtime/src/modules/asyncRequire.js'
  writeTree(nested, {
    'node_modules/metro/package.json': { name: 'metro', version: '0.83.0' },
    'node_modules/metro/node_modules/metro-runtime/package.json': { name: 'metro-runtime', version: '0.83.0' },
    [NESTED]: 'module.exports = () => {}\n',
  })
  const viaMetro = await buildBundle({ ...options, cwd: nested })
  t.assert.deepStrictEqual([...viaMetro.sources.keys()].toSorted(), ['index.js', 'lazy.js', NESTED].toSorted())
  t.assert.deepStrictEqual(viaMetro.reason['bundle:metro'].toSorted(), ['index.js', 'lazy.js', NESTED].toSorted())
}))

test('buildBundle --metro carries a resource no asset of Metro\'s as a transform\'s input, with no edge', withTmp(async (t, tmp) => {
  // Metro can't resolve `require('./locales/de/messages.po')` (.po is in neither its sourceExts nor its
  // assetExts): a Babel plugin (@exodus/i18n's plugin-inline-po) reads the file and inlines it before
  // Metro collects dependencies, so the Metro plugin records it under `metro`, with no edge. An asset
  // (.png) stays a module of Metro's, with its edge.
  jsProject(tmp, { 'index.js': "const de = require('./locales/de/messages.po')\nconst logo = require('./logo.png')\nmodule.exports = [de, logo]\n" }, { name: 'app', version: '0.0.0' })
  mkdirSync(join(tmp, 'locales', 'de'), { recursive: true })
  writeFileSync(join(tmp, 'locales', 'de', 'messages.po'), 'msgid "Hello"\nmsgstr "Hallo"\n')
  writeAssets(tmp)
  const options = { cwd: tmp, entries: ['index.js'], resources: ['po', 'png'] }
  const bundle = await buildBundle({ ...options, metro: true, platforms: ['ios'] })
  t.assert.ok(bundle.sources.has('locales/de/messages.po'))
  t.assert.equal(bundle.formats.get('locales/de/messages.po'), 'resource')
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './logo.png': 'logo.png' })
  t.assert.deepStrictEqual({ ...bundle.reason }, { 'bundle:metro': ['index.js', 'logo.png', 'locales/de/messages.po'] })
  // A Node build keeps the edge: Node requires what the source names.
  const node = await buildBundle({ ...options, mainFields: ['main'] })
  t.assert.equal(node.imports.get('*').get('index.js').get('./locales/de/messages.po'), 'locales/de/messages.po')
}))

test('buildBundle --metro takes an extension the project\'s Metro config adds to its assetExts as an asset, read off the config', withTmp(async (t, tmp) => {
  // metro.config.js adds `riv` to Metro's assetExts by a spread of the defaults and `lottie` by a push,
  // so Metro resolves each as an asset, scale variants and all, and the Metro plugin records the edge
  // to it: read off the config, never run (its getDefaultConfig would throw). A .po it doesn't add stays
  // a transform's input, with no edge.
  jsProject(tmp, { 'index.js': "const spin = require('./anim/spin.riv')\nconst wave = require('./anim/wave.lottie')\nconst de = require('./messages.po')\nmodule.exports = [spin, wave, de]\n" }, { name: 'app', version: '0.0.0' })
  const config = [
    "const { getDefaultConfig } = require('@react-native/metro-config')",
    'const defaultConfig = getDefaultConfig(__dirname)',
    "const config = { resolver: { assetExts: [...defaultConfig.resolver.assetExts, 'riv'] } }",
    "config.resolver.assetExts.push('lottie')",
    'module.exports = config',
  ].join('\n')
  writeTree(tmp, {
    'metro.config.js': `${config}\n`,
    ...pkgFiles('node_modules/@react-native/metro-config', '@react-native/metro-config', 'index.js', "exports.getDefaultConfig = () => { throw new Error('never run') }\n"),
    'anim/spin.riv': 'RIVE',
    'anim/spin@2x.riv': 'RIVE@2x',
    'anim/wave.lottie': 'PK',
    'messages.po': 'msgid "Hello"\nmsgstr "Hallo"\n',
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], resources: ['riv', 'lottie', 'po'] }
  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './anim/spin.riv': 'anim/spin.riv', './anim/wave.lottie': 'anim/wave.lottie' })
  t.assert.deepStrictEqual(bundle.reason['bundle:metro'].toSorted(), ['anim/spin.riv', 'anim/spin@2x.riv', 'anim/wave.lottie', 'index.js', 'messages.po'], 'the asset\'s other scale too')

  // Without them, Metro's defaults alone: each a transform's input, as the .po is.
  writeFileSync(join(tmp, 'metro.config.js'), 'module.exports = {}\n')
  const defaults = await buildBundle(options)
  t.assert.equal(defaults.imports.get('*').get('index.js'), undefined)
  t.assert.ok(!defaults.sources.has('anim/spin@2x.riv'))
}))

test('buildBundle --metro takes Metro\'s resolver lists from rn.config.json, and assetExts off the Metro config it loads', withTmp(async (t, tmp) => {
  // rn.config.json (rn-bundle's) adds `mjs` to Metro's sourceExts and 0.75 to its assetResolutions, each
  // after Metro's defaults; an option of rn-bundle's own (port) is none of Metro's lists. With no
  // assetExts and no metroConfig false, assetExts are those of the Metro config rn-bundle loads,
  // metro.config.js's `lottie`: a .riv is a transform's input.
  jsProject(tmp, { 'index.js': "const spin = require('./anim/spin.riv')\nconst wave = require('./anim/wave.lottie')\nconst util = require('./util')\nconst logo = require('./img/logo.png')\nmodule.exports = [spin, wave, util, logo]\n" }, { name: 'app', version: '0.0.0' })
  writeTree(tmp, {
    'rn.config.json': JSON.stringify({ sourceExts: ['mjs'], assetResolutions: [0.75], port: 8082 }),
    'metro.config.js': "module.exports = { resolver: { assetExts: ['lottie'] } }\n",
    'config/metro.js': "module.exports = { resolver: { assetExts: ['riv'] } }\n",
    'anim/spin.riv': 'RIVE',
    'anim/spin@0.75x.riv': 'RIVE@0.75x',
    'anim/wave.lottie': 'PK',
    'img/logo.png': 'PNG',
    'util.mjs': 'export default 1\n',
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], resources: ['riv', 'lottie', 'png'] }
  const build = async (config) => {
    writeFileSync(join(tmp, 'rn.config.json'), typeof config === 'string' ? config : JSON.stringify({ sourceExts: ['mjs'], assetResolutions: [0.75], port: 8082, ...config }))
    last = await buildBundle(options)
    return Object.fromEntries(last.imports.get('*').get('index.js'))
  }
  let last
  // The configs carried with the bundle, as the build's: rn.config.json, and the Metro config it names.
  const configs = () => ['rn.config.json', 'metro.config.js', 'config/metro.js'].filter((rel) => last.reason['bundle:metro:build']?.includes(rel))
  const common = { './util': 'util.mjs', './img/logo.png': 'img/logo.png' }

  t.assert.deepStrictEqual(await build({}), { ...common, './anim/wave.lottie': 'anim/wave.lottie' })
  t.assert.deepStrictEqual(configs(), ['rn.config.json', 'metro.config.js'])
  // Its metroConfig naming another file: that one's, `riv`, an asset at rn.config.json's scales too
  // (spin.riv and spin@0.75x.riv, Metro's module of the lowest path).
  t.assert.deepStrictEqual(await build({ metroConfig: 'config/metro.js' }), { ...common, './anim/spin.riv': 'anim/spin.riv' })
  t.assert.deepStrictEqual(configs(), ['rn.config.json', 'metro.config.js', 'config/metro.js'])
  // metroConfig false: no Metro config is loaded, so Metro's defaults alone.
  t.assert.deepStrictEqual(await build({ metroConfig: false }), common)
  // Its own assetExts: Metro's defaults and them, no Metro config read, whatever metroConfig. At its
  // scales, spin.riv resolves where only its 0.75x file is.
  rmSync(join(tmp, 'anim/spin.riv'))
  t.assert.deepStrictEqual(await build({ assetExts: ['riv'] }), { ...common, './anim/spin.riv': 'anim/spin@0.75x.riv' })
  writeFileSync(join(tmp, 'anim/spin.riv'), 'RIVE')
  t.assert.deepStrictEqual(await build({ assetExts: [], metroConfig: 'config/metro.js' }), common)

  // One rn-bundle refuses fails the bundle, as rn-bundle's build fails.
  for (const [config, why] of [
    [{ sourceExts: ['svg'] }, 'rn.config.json: svg is in both assetExts and sourceExts, which Metro takes a file of as an asset'],
    ['{', 'rn.config.json is not valid JSON'],
    ['[]', 'rn.config.json is not an object of options'],
    [{ assetExts: ['.riv'] }, 'rn.config.json: assetExts is a list of extensions, each without its dot ("riv"), not [".riv"]'],
    [{ metroConfig: 1 }, 'rn.config.json: metroConfig is true, false or the path of a Metro config, not 1'],
  ]) {
    // eslint-disable-next-line no-await-in-loop -- each build rewrites the one rn.config.json
    await t.assert.rejects(build(config), { message: why })
  }
}))

test('buildBundle --metro holds the app\'s Metro graph to rn.config.json\'s restrictions, as rn-bundle does', withTmp(async (t, tmp) => {
  // An npm alias ("nice": "npm:evil@1") is installed as nice but named evil; ./gone, mapped false, is
  // Metro's empty module; the .po is a transform's input and metro.config.js's `tooling` a config's.
  jsProject(tmp, { 'index.js': "require('./src/a')\nrequire('dep')\nrequire('nice')\nrequire('./gone')\nrequire('./img/logo.png')\nrequire('./messages.po')\n" }, { name: 'app', version: '0.0.0', 'react-native': { './gone.js': false } })
  writeTree(tmp, {
    'src/a.js': 'module.exports = 1\n',
    'img/logo.png': 'PNG',
    'img/logo@2x.png': 'PNG@2x',
    'messages.po': 'msgid "Hello"\nmsgstr "Hallo"\n',
    'metro.config.js': "require('tooling')\nmodule.exports = {}\n",
    ...pkgFiles('node_modules/dep', 'dep', 'index.js', 'module.exports = 2\n'),
    ...pkgFiles('node_modules/tooling', 'tooling', 'index.js', 'module.exports = 3\n'),
    ...pkgFiles('node_modules/metro-runtime', 'metro-runtime', 'src/modules/empty-module.js', "'use strict'\n"),
    'node_modules/nice/package.json': JSON.stringify({ name: 'evil', version: '1.0.0', main: 'index.js' }),
    'node_modules/nice/index.js': 'module.exports = 4\n',
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], resources: ['png', 'po'] }
  const refusal = async (config, given = options) => {
    writeFileSync(join(tmp, 'rn.config.json'), JSON.stringify(config))
    return buildBundle(given).then(() => null, (error) => error.message)
  }
  const forbids = (...errors) => `stasis bundle: the --metro build takes what rn.config.json forbids:\n${errors.map((error) => `  ${error}`).join('\n')}`

  t.assert.equal(await refusal({ disallowedModules: ['tooling'], disallowedPaths: ['messages.po'] }), null)
  // Each file of an asset, its other scales too, and Metro's empty module.
  t.assert.equal(await refusal({ allowedPaths: ['index.js', 'node_modules/dep', 'node_modules/nice'] }), forbids(
    'img/logo.png matches none of rn.config.json\'s allowedPaths',
    'img/logo@2x.png matches none of rn.config.json\'s allowedPaths',
    'node_modules/metro-runtime/src/modules/empty-module.js matches none of rn.config.json\'s allowedPaths',
    'src/a.js matches none of rn.config.json\'s allowedPaths',
  ))
  // A package by its package.json's name and the one it is installed under; the app's files are the app's.
  t.assert.equal(await refusal({ disallowedModules: ['evil'] }), forbids('node_modules/nice/index.js is of evil, which matches "evil" of rn.config.json\'s disallowedModules'))
  t.assert.equal(await refusal({ allowedModules: ['app', 'dep', 'e*', 'metro-runtime'] }), forbids('node_modules/nice/index.js is installed as nice (of evil), which matches none of rn.config.json\'s allowedModules'))
  t.assert.equal(await refusal({ allowedModules: ['app', 'dep', 'evil', 'nice', 'metro-runtime'] }), null)
  // A release build's: the top level's and production's, added together, never development's.
  t.assert.equal(await refusal({ disallowedPaths: ['src'], production: { disallowedPaths: ['img/logo@2x.png'] }, development: { disallowedModules: ['dep'] } }), forbids(
    'img/logo@2x.png matches "img/logo@2x.png" of rn.config.json\'s production.disallowedPaths',
    'src/a.js matches "src" of rn.config.json\'s disallowedPaths',
  ))

  // Without --metro, none applies; one of another kind fails the bundle, as rn-bundle's build fails.
  t.assert.equal(await refusal({ disallowedPaths: ['src'] }, { cwd: tmp, entries: ['index.js'], mainFields: ['main'], resources: ['png', 'po'] }), null)
  t.assert.equal(await refusal({ disallowedPaths: ['/etc'] }), 'rn.config.json: disallowedPaths is a list of globs of paths from the project root, each a directory\'s files too ("src", "src/**/*.js", "node_modules"), not ["/etc"]')
  t.assert.equal(await refusal({ development: { allowedModules: ['./x'] } }), 'rn.config.json: development.allowedModules is a list of globs of packages\' names ("react-native", "@react-native/*"), not ["./x"]')
  t.assert.equal(await refusal({ production: 5 }), 'rn.config.json: production is an object of options, not 5')
}))

test('buildBundle --metro carries the asset registry the module Metro builds of an asset requires, though the source imports none', withTmp(async (t, tmp) => {
  // Metro builds `require('./img/logo.png')` into a module of its own,
  // `module.exports = require('react-native/Libraries/Image/AssetRegistry').registerAsset({...})`, React
  // Native's Metro config's registry before 0.87: carried, with what it imports, and no edge from the asset.
  jsProject(tmp, { 'index.js': "module.exports = require('./img/logo.png')\n", 'plain.js': 'export default 1\n' }, { name: 'app', version: '0.0.0' })
  const files = {
    'img/logo.png': '\x89PNG\r\n',
    'node_modules/react-native/package.json': JSON.stringify({ name: 'react-native', version: '0.81.0' }),
    'node_modules/react-native/Libraries/Image/AssetRegistry.js': "'use strict'\nmodule.exports = require('@react-native/assets-registry/registry')\n",
    'node_modules/@react-native/assets-registry/package.json': JSON.stringify({ name: '@react-native/assets-registry', version: '0.81.0' }),
    'node_modules/@react-native/assets-registry/registry.js': 'module.exports = { registerAsset: () => 1 }\n',
  }
  writeTree(tmp, files)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'], resources: ['png'] }
  const registry = ['node_modules/@react-native/assets-registry/registry.js', 'node_modules/react-native/Libraries/Image/AssetRegistry.js']

  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual(registry.filter((rel) => !bundle.sources.has(rel)), [], 'the registry and what it imports')
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './img/logo.png': 'img/logo.png' })
  t.assert.equal(bundle.imports.get('*').get('img/logo.png'), undefined, 'no edge from the asset, as the Metro plugin records none')
  t.assert.equal(importTarget(bundle, registry[1], '@react-native/assets-registry/registry'), registry[0])
  t.assert.equal(bundle.formats.get(registry[1]), 'generic-javascript', 'Metro\'s code: generic')
  t.assert.ok(registry.every((rel) => bundle.reason['bundle:metro'].includes(rel)))

  // Without an asset, none of it.
  const plain = await buildBundle({ ...options, entries: ['plain.js'] })
  t.assert.deepStrictEqual([...plain.sources.keys()], ['plain.js'])

  // Metro builds the asset's module past Babel, so no alias of Babel's redirects the registry.
  writeFileSync(join(tmp, 'aliases.json'), JSON.stringify({ 'react-native': 'react-native-web' }))
  mkdirSync(join(tmp, 'node_modules', 'react-native-web', 'Libraries', 'Image'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'react-native-web', 'package.json'), JSON.stringify({ name: 'react-native-web', version: '0.21.0' }))
  writeFileSync(join(tmp, 'node_modules', 'react-native-web', 'Libraries', 'Image', 'AssetRegistry.js'), 'module.exports = {}\n')
  const aliased = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.ok(aliased.sources.has(registry[1]), 'React Native\'s registry')
  t.assert.ok(!aliased.sources.has('node_modules/react-native-web/Libraries/Image/AssetRegistry.js'), 'not the alias\'s')
}))

test('buildBundle --metro carries react-native 0.87\'s asset registry, react-native/asset-registry, where it resolves', withTmp(async (t, tmp) => {
  // From 0.87, React Native's Metro config's registry is `react-native/asset-registry`, which react-native's
  // `exports` maps to src/asset-registry.js; 0.88 has no Libraries/Image/AssetRegistry left.
  jsProject(tmp, { 'index.js': "module.exports = require('./img/logo.png')\n" }, { name: 'app', version: '0.0.0' })
  const exports = { '.': './index.js', './asset-registry': './src/asset-registry.js', './package.json': './package.json' }
  writeTree(tmp, {
    'img/logo.png': '\x89PNG\r\n',
    'node_modules/react-native/package.json': JSON.stringify({ name: 'react-native', version: '0.88.1', exports }),
    'node_modules/react-native/index.js': 'module.exports = {}\n',
    'node_modules/react-native/src/asset-registry.js': "export * from './private/assets/AssetRegistry'\n",
    'node_modules/react-native/src/private/assets/AssetRegistry.js': "export { registerAsset, getAssetByID } from '@react-native/assets-registry/registry'\n",
    'node_modules/@react-native/assets-registry/package.json': JSON.stringify({ name: '@react-native/assets-registry', version: '0.88.1' }),
    'node_modules/@react-native/assets-registry/registry.js': 'module.exports = { registerAsset: () => 1, getAssetByID: () => null }\n',
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'], resources: ['png'] }
  const registry = [
    'node_modules/react-native/src/asset-registry.js',
    'node_modules/react-native/src/private/assets/AssetRegistry.js',
    'node_modules/@react-native/assets-registry/registry.js',
  ]

  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual(registry.filter((rel) => !bundle.sources.has(rel)), [], 'the registry and what it re-exports')
  t.assert.ok(registry.every((rel) => bundle.reason['bundle:metro'].includes(rel)), 'each a file the app ships')
  t.assert.equal(bundle.imports.get('*').get('img/logo.png'), undefined, 'no edge from the asset')
  t.assert.equal(importTarget(bundle, registry[0], './private/assets/AssetRegistry'), registry[1])
  t.assert.equal(bundle.formats.get(registry[0]), 'generic-javascript', 'Metro\'s code: generic')

  // 0.87 still has the old module: not carried, as Metro's config requires the new one.
  const legacy = 'node_modules/react-native/Libraries/Image/AssetRegistry.js'
  writeTree(tmp, { [legacy]: "module.exports = require('@react-native/assets-registry/registry')\n" })
  const both = await buildBundle(options)
  t.assert.deepStrictEqual(registry.filter((rel) => !both.sources.has(rel)), [], 'the registry and what it re-exports')
  t.assert.ok(!both.sources.has(legacy), 'not the old registry')

  // A react-native whose `exports` doesn't map it: the old module, as before 0.87.
  writeFileSync(join(tmp, 'node_modules', 'react-native', 'package.json'), JSON.stringify({ name: 'react-native', version: '0.86.0' }))
  const old = await buildBundle(options)
  t.assert.ok(old.sources.has(legacy) && old.reason['bundle:metro'].includes(legacy), 'the old registry')
  t.assert.ok(!old.sources.has(registry[0]), 'not the new one')
}))

// --- the empty module under --metro --------------------------------------------------------
//
// A disabled import (a `browser`/`react-native` map entry set to `false`) resolves, under --metro, to
// Metro's own empty module where the project installs metro-runtime and that file is in fact empty,
// as Metro (and so the Metro plugin) resolves it; else to the synthetic .stasis/empty-module.js.

const METRO_EMPTY = 'node_modules/metro-runtime/src/modules/empty-module.js'

// An app requiring `dis`, whose browser map disables ./gone.js and leftpad, with metro-runtime's
// empty-module.js holding `emptySource` (none where undefined); under .pnpm, linked into
// node_modules, with `pnpm`.
const metroEmptyProject = (dir, emptySource, { pnpm = false } = {}) => {
  mkdirSync(join(dir, 'node_modules', 'dis'), { recursive: true })
  jsProject(dir, { 'index.js': "require('dis')\n" }, { name: 'app', version: '0.0.0' })
  writeFileSync(join(dir, 'node_modules', 'dis', 'package.json'), JSON.stringify({ name: 'dis', version: '1.0.0', main: 'index.js', browser: { './gone.js': false, leftpad: false } }))
  writeFileSync(join(dir, 'node_modules', 'dis', 'index.js'), "require('./gone.js')\nrequire('leftpad')\n")
  if (emptySource === undefined) return
  const runtime = join(dir, 'node_modules', ...(pnpm ? ['.pnpm', 'metro-runtime@0.87.0', 'node_modules'] : []), 'metro-runtime')
  mkdirSync(join(runtime, 'src', 'modules'), { recursive: true })
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: 'metro-runtime', version: '0.87.0' }))
  writeFileSync(join(runtime, 'src', 'modules', 'empty-module.js'), emptySource)
  if (pnpm) symlinkSync(join('.pnpm', 'metro-runtime@0.87.0', 'node_modules', 'metro-runtime'), join(dir, 'node_modules', 'metro-runtime'), 'dir')
}

// What `dis`'s two disabled imports resolve to.
const disabledTargets = (bundle) => {
  const edges = [...bundle.imports.values()].map((m) => m.get('node_modules/dis/index.js')).find(Boolean)
  return [edges.get('./gone.js'), edges.get('leftpad')]
}

const metroOptions = (cwd) => ({ cwd, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] })

test('buildBundle --metro resolves a disabled import to metro-runtime\'s empty module where it is empty', withTmp(async (t, tmp) => {
  // Empty after trimming: nothing, or a lone "use strict" directive (metro-runtime ships `"use strict";`).
  await Promise.all(['"use strict";\n', "  'use strict'  \n\n", ''].map(async (source, i) => {
    const dir = join(tmp, `case${i}`)
    metroEmptyProject(dir, source)
    const bundle = await buildBundle(metroOptions(dir))
    t.assert.deepStrictEqual(disabledTargets(bundle), [METRO_EMPTY, METRO_EMPTY], JSON.stringify(source))
    // Carried as the file it is, in metro-runtime's own package, and the synthetic one not at all.
    t.assert.equal(bundle.sources.get(METRO_EMPTY), source)
    t.assert.equal(bundle.formats.get(METRO_EMPTY), 'generic-javascript')
    t.assert.equal(bundle.modules.get('node_modules/metro-runtime').name, 'metro-runtime')
    t.assert.ok(!bundle.sources.has('.stasis/empty-module.js'))
  }))
  // pnpm links metro-runtime into node_modules: the file is carried by its real path, as the scan
  // carries every file it reaches.
  const linked = join(tmp, 'pnpm')
  metroEmptyProject(linked, '"use strict";\n', { pnpm: true })
  const real = 'node_modules/.pnpm/metro-runtime@0.87.0/node_modules/metro-runtime/src/modules/empty-module.js'
  t.assert.deepStrictEqual(disabledTargets(await buildBundle(metroOptions(linked))), [real, real])
}))

test('buildBundle --metro resolves an asset to its scale variant where only that exists, as Metro does', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "require('./img/logo.png')\n" }, { name: 'app', version: '0.0.0' })
  mkdirSync(join(tmp, 'img'))
  writeFileSync(join(tmp, 'img', 'logo@3x.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'], resources: ['png'] })
  t.assert.equal(importTarget(bundle, 'index.js', './img/logo.png'), 'img/logo@3x.png')
  t.assert.equal(bundle.formats.get('img/logo@3x.png'), 'resource:base64')
  // --mainFields resolves as esbuild does: no file of that name, so no edge.
  const fields = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], resources: ['png'] })
  t.assert.equal(fields.imports.get('*')?.get('index.js')?.get('./img/logo.png'), undefined)
  t.assert.ok(!fields.sources.has('img/logo@3x.png'))
}))

test('buildBundle --metro carries each asset\'s other scales and platform files, as Metro reads them, with no edge', withTmp(async (t, tmp) => {
  // Metro builds `require('./img/logo.png')` from every scale of it in its directory (its `scales` and
  // `hash`) and copies them all out: those for the platform where there are any, else the generic
  // ones (getAbsoluteAssetRecord). Another type, another name or another platform's is no file of it.
  jsProject(tmp, { 'index.js': "require('./img/logo.png')\nrequire('./img/icon.png')\n" }, { name: 'app', version: '0.0.0' })
  mkdirSync(join(tmp, 'img'))
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  for (const name of ['logo.png', 'logo@2x.png', 'logo@3x.png', 'logo.svg', 'other.png', 'icon.png', 'icon.android.png', 'icon@3x.android.png']) {
    writeFileSync(join(tmp, 'img', name), png)
  }
  const options = { cwd: tmp, entries: ['index.js'], metro: true, resources: ['png', 'svg'] }
  const scales = ['img/logo.png', 'img/logo@2x.png', 'img/logo@3x.png']
  const ios = await buildBundle({ ...options, platforms: ['ios'] })
  t.assert.deepStrictEqual([...ios.sources.keys()].filter((f) => f.startsWith('img/')).toSorted(), [...scales, 'img/icon.png'].toSorted())
  for (const f of scales) t.assert.equal(ios.formats.get(f), 'resource:base64', f)
  t.assert.deepStrictEqual(Object.fromEntries(ios.imports.get('*').get('index.js')), { './img/icon.png': 'img/icon.png', './img/logo.png': 'img/logo.png' })
  t.assert.ok(['img/logo@2x.png', 'img/logo@3x.png'].every((f) => ios.reason['bundle:metro'].includes(f)))
  const android = await buildBundle({ ...options, platforms: ['android'] })
  t.assert.deepStrictEqual([...android.sources.keys()].filter((f) => f.startsWith('img/')).toSorted(), [...scales, 'img/icon.android.png', 'img/icon.png', 'img/icon@3x.android.png'].toSorted())

  // A scale linked in is carried by the name Metro reads it by, with its target's bytes; one linked
  // from outside the project is passed over.
  mkdirSync(join(tmp, 'shared'))
  writeFileSync(join(tmp, 'shared', 'mid.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]))
  symlinkSync(join('..', 'shared', 'mid.png'), join(tmp, 'img', 'logo@0.75x.png'))
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  writeFileSync(join(outside, 'big.png'), png)
  symlinkSync(join(outside, 'big.png'), join(tmp, 'img', 'logo@5x.png'))
  const linked = await buildBundle({ ...options, platforms: ['ios'] })
  t.assert.deepStrictEqual([...linked.sources.keys()].filter((f) => f.endsWith('.png')).toSorted(), [...scales, 'img/icon.png', 'img/logo@0.75x.png'].toSorted())
  t.assert.deepStrictEqual(Buffer.from(linked.sources.get('img/logo@0.75x.png'), 'base64'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]))
}))

test('buildBundle --metro keeps .stasis/empty-module.js where metro-runtime\'s is missing or not empty, as --mainFields does', withTmp(async (t, tmp) => {
  const synthetic = ['.stasis/empty-module.js', '.stasis/empty-module.js']
  await Promise.all([undefined, "module.exports = 'not empty'\n", '"use strict";\nexports.x = 1\n'].map(async (source, i) => {
    const dir = join(tmp, `case${i}`)
    metroEmptyProject(dir, source)
    const bundle = await buildBundle(metroOptions(dir))
    t.assert.deepStrictEqual(disabledTargets(bundle), synthetic, JSON.stringify(source))
    t.assert.equal(bundle.sources.get('.stasis/empty-module.js'), '')
    // Code of Metro's, as metro-runtime's is.
    t.assert.equal(bundle.formats.get('.stasis/empty-module.js'), 'generic-javascript')
    t.assert.ok(!bundle.sources.has(METRO_EMPTY))
  }))
  // Only Metro resolves to its own: --mainFields keeps the synthetic one beside an empty metro-runtime file.
  const fields = join(tmp, 'fields')
  metroEmptyProject(fields, '"use strict";\n')
  t.assert.deepStrictEqual(disabledTargets(await buildBundle({ cwd: fields, entries: ['index.js'], mainFields: ['browser', 'main'] })), synthetic)
}))

cliTest('CLI: bundle --metro carries reached assets only with --resources (binary -> base64, text -> resource)', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nimport icon from './icon.svg'\nexport const assets = [logo, icon]\n" })
  writeAssets(tmp)
  const outPath = join(tmp, 'out.br')

  const noRes = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noRes.status, 0, 'a reached asset must fail closed without --resources')
  t.assert.match(noRes.stderr, /\.\/logo\.png from index\.js resolves to logo\.png, which a source bundle can't carry/)
  t.assert.ok(!existsSync(outPath))

  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', '--resources=png,svg', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'index.js', 'logo.png'],
    'both assets must be carried alongside the entry')
  // Byte-derived formats: binary -> base64, UTF-8 -> verbatim resource.
  t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
  t.assert.equal(bundle.formats.get('icon.svg'), 'resource')
  t.assert.equal(bundle.sources.get('logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'))
  t.assert.match(bundle.sources.get('icon.svg'), /<svg xmlns/u)
  // The import edges to the assets are recorded.
  const edges = [...bundle.imports.values()].map((m) => m.get('index.js')).find(Boolean)
  t.assert.equal(edges.get('./logo.png'), 'logo.png')
  t.assert.equal(edges.get('./icon.svg'), 'icon.svg')
}))

cliTest('CLI: bundle --metro --resources round-trips through its companion --lockfile (diff clean)', withTmp(async (t, tmp) => {
  // The lockfile attests the resource's RAW bytes (not the base64 string); diff of bundle vs
  // lockfile must report no differences, proving the resource:base64 round-trip is consistent.
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nexport const app = logo\n" })
  writeFileSync(join(tmp, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const out = join(tmp, 'out.br')
  const lock = join(tmp, 'out.lock.json')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', '--resources=png', `--lockfile=${lock}`, `--output=${out}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.ok(existsSync(out) && existsSync(lock))
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
  t.assert.equal((await runCli(['diff', '--stat', out, lock])).status, 0, 'resource bytes must round-trip through the lockfile')
}))

cliTest('CLI: bundle --metro does not native-capture a package reached only for an asset', withTmp(async (t, tmp) => {
  // A node_modules package with a native ios/ file plus an asset; the entry imports ONLY the asset.
  // Importing an asset does not link a native module, so the package's ios/ surface must NOT be
  // captured (native capture follows the code/module graph, not --resources reaches).
  jsProject(tmp, { 'index.js': "import logo from 'asset-pkg/logo.png'\nexport const app = logo\n" })
  const pkg = join(tmp, 'node_modules', 'asset-pkg')
  mkdirSync(join(pkg, 'ios'), { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'asset-pkg', version: '1.0.0' }))
  writeFileSync(join(pkg, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(join(pkg, 'ios', 'Native.m'), '// native source\n')
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', '--resources=png', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const files = [...bundle.sources.keys()]
  t.assert.ok(files.includes('node_modules/asset-pkg/logo.png'), 'the imported asset itself is carried')
  t.assert.ok(!files.some((f) => f.endsWith('ios/Native.m')), 'the package native surface must not be captured for an asset-only reach')
}))

runCliTests()
