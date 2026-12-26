// StasisMetro end to end: each build is a child of its own (tests/metro-run.helper.js), which hands the plugin a mock of
// the module graph Metro hands its serializer, as Metro is no dependency of this repo.
//
// Unless STASIS_TEST_PRELOAD=0, that child has a preload State with the plugin's options, as `stasis run` gives one, and
// the plugin reuses it.

import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'

import { sha512integrity } from '@exodus/stasis-core/state-util'

import { withStasis } from '../stasis-plugins/src/metro.js'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { fixturePath, readBundleJson, readJson, repoPath, writeBundleJson, writeJson, writeTree } from './files.helper.js'
import { FULL_GRAPH, NM_GRAPH, fullFixture, nmFixture, runMetro } from './metro.helper.js'
import { CONCURRENCY } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

const assetsFixture = fixturePath('metro-assets')
const ASSETS_GRAPH = { deps: { 'src/entry.js': { './logo.png': 'src/logo.png', './icon.svg': 'src/icon.svg' } } }

// What a capture records Metro's resolutions under: never `*`, which a Node lookup missing its own key falls back to.
const METRO_KEY = 'react-native (mainFields: react-native, browser, main)'

// The projects' lockfile and bundle, where runMetro() has them.
const lockOf = (dir) => readJson(join(dir, 'stasis.lock.json'))
const lockText = (dir) => readFileSync(join(dir, 'stasis.lock.json'), 'utf8')
const snapshot = (dir) => join(dir, 'snapshot.br')
const bundleOf = (dir) => readBundleJson(snapshot(dir))

// The lockfile `fixture` commits, an older capture's, as one records the same graph now: Metro's edges under its key,
// and the code generic, as Metro builds it from source whatever its package's `type`.
const asCaptured = (fixture) => {
  const { imports, formats, ...lock } = lockOf(fixture)
  return { ...lock, imports: { [METRO_KEY]: imports['*'] }, formats: Object.fromEntries(Object.keys(formats).map((file) => [file, 'generic-javascript'])) }
}

const passes = async (t, dir, options) => {
  const { status, stdout, stderr } = await runMetro(dir, options)
  t.assert.equal(status, 0, `stderr: ${stderr}`)
  return { stderr, ...JSON.parse(stdout) }
}
const fails = async (t, dir, options, error, message = undefined) => {
  const { status, stderr } = await runMetro(dir, options)
  t.assert.notEqual(status, 0, message)
  t.assert.match(stderr, error, message)
}
// What a load fails with on Metro resolving `specifier` from `parent` as the bundle doesn't have it.
const edgeError = (specifier, parent, failure) => new RegExp(`observed resolution '${specifier}' from ${parent} (${METRO_KEY}) ${failure}`.replaceAll(/[.()]/g, '\\$&'))

// A test body `fn(t, dir)` in a copy of metro-full without its lockfile, alone in its parent directory, for a test to
// write what lies outside the project there.
const withFresh = (fn) => withTmp((t, tmp) => {
  const dir = join(tmp, 'app')
  cpSync(fullFixture, dir, { recursive: true })
  rmSync(join(dir, 'stasis.lock.json'))
  return fn(t, dir)
})
const withFull = (fn) => withCopy(fullFixture, fn)

const png = (n) => Buffer.from([0x89, 0x50, 0x4e, 0x47, n])
const po = (text) => `msgid "Hello"\nmsgstr "${text}"\n`

// --- a React Native project -------------------------------------------------------------------

// The `react-native config` of an app of `dependencies` (a name -> its platforms), as the plugin asks the CLI for it:
// react-native itself is its reactNativePath alone, no dependency.
const rnCli = (dependencies = {}) => `const { join } = require('node:path')
const nm = (name) => join(process.cwd(), 'node_modules', name)
if (process.argv[2] !== 'config') process.exit(1)
const dependencies = Object.entries(${JSON.stringify(dependencies)}).map(([name, platforms]) => [name, { name, root: nm(name), platforms }])
console.log(JSON.stringify({ root: process.cwd(), reactNativePath: nm('react-native'), dependencies: Object.fromEntries(dependencies) }))
`

// What is carried of a dependency with native code, by format.
const NATIVE_LIB_CARRIED = {
  podspec: ['react-native-native-lib.podspec'],
  json: ['package.json', 'Extra.podspec.json', 'apple-app-site-association'],
  'c-header': ['ios/RNThing.h'],
  objc: ['ios/RNThing.m'],
  objcpp: ['ios/RNThing.mm'],
  swift: ['ios/RNThing.swift'],
  c: ['ios/util.c'],
  cpp: ['ios/util.cpp', 'ios/util.cc', 'ios/util.cxx', 'ios/legacy.c++'],
  'cpp-header': ['ios/util.hpp', 'ios/util.hh', 'ios/util.hxx', 'ios/legacy.h++'],
  python: ['ios/gen_headers.py'],
  podfile: ['ios/Podfile'],
  'podfile-lock': ['ios/Podfile.lock'],
  gemfile: ['Gemfile'],
  'gemfile-lock': ['Gemfile.lock'],
  xml: [
    'ios/RNThing-Info.plist', 'ios/PrivacyInfo.xcprivacy', 'ios/RNThing.xcscheme', 'ios/Main.storyboard', 'ios/RNThing.entitlements',
    'android/src/main/AndroidManifest.xml',
  ],
  shell: ['gradlew'],
  fastlane: ['fastlane/Appfile', 'fastlane/Fastfile'],
  gradle: ['android/build.gradle'],
  kotlin: ['android/settings.gradle.kts', 'android/src/main/kotlin/com/Thing.kt'],
  cmake: ['android/CMakeLists.txt'],
  java: ['android/src/main/java/com/Thing.java'],
  template: ['android/BuildConfig.java.template'],
  // Its codegen sources (package.json's `jsSrcsDir`), which React Native's codegen parses, in the format Metro's code has.
  'generic-typescript': ['src/spec/NativeThing.ts'],
  'generic-javascript': ['src/spec/nested/ThingNativeComponent.js'],
}
const NATIVE_LIB_SKIPPED = [
  // JS and TS are Metro's, carried where its graph reaches them.
  'src/index.js', 'src/index.ts', 'src/widget.tsx', 'src/types.d.ts',
  // Beside the codegen sources, what codegen doesn't read: a dot directory, no spec by its name, a declaration, a test's.
  'src/spec/.cache/NativeStale.ts', 'src/spec/types.ts', 'src/spec/NativeThing.d.ts', 'src/spec/__tests__/NativeTested.js',
  // Its example app, and test scaffolding, whole directories, though a file in them is one that is carried elsewhere.
  'example/ios/Example.m', '__tests__/Fixture.podspec', '__tests__/RNThingTest.m', '__mocks__/NativeThing.mm', 'jest/setup.podspec',
  // Build output and prebuilt binaries, all that is in an *.xcframework or a per-arch slice directory of any Apple platform.
  'android/build/generated.o', 'android/src/main/jniLibs/arm64-v8a/librnthing.so', 'libs/android/arm64-v8a/libskia.a',
  'libs/apple/Skia.xcframework/Info.plist', 'libs/apple/Skia.xcframework/ios-arm64/Skia.a', 'ios/ios-arm64_x86_64-simulator/Slice.h',
  'ios/tvos-arm64_x86_64-simulator/Slice.h', 'ios/appletvsimulator-x86_64/Slice.h', 'ios/RNThing.swiftdoc',
  // No input of a native build: docs, the config of editors, linters and CI, logs, source maps, Flow declarations.
  'README.md', 'LICENSE', 'documentation.yml', '.prettierrc', '.gitattributes', '.flowconfig', '.eslintignore', '.releaserc', '.clang-format',
  '.buckconfig', '.watchmanconfig', 'debug.log', 'ios/RNThing.js.map', 'index.js.flow',
  // Xcode's project bundle, and what only a Windows build reads.
  'ios/RNThing.xcodeproj/project.pbxproj', 'ios/RNThing.xcodeproj/project.xcworkspace/contents.xcworkspacedata', 'install.bat', 'windows/RNThing.cpp',
  // Secrets.
  '.env',
]

// react-native itself is walked as any such dependency is, wherever in it a file lies.
const RN_CORE_CARRIED = {
  json: ['package.json'],
  podspec: ['third-party-podspecs/DoubleConversion.podspec', 'Libraries/FBLazyVector/FBLazyVector.podspec', 'sdks/hermes-engine/hermes-engine.podspec'],
  ruby: ['sdks/hermes-engine/hermes-utils.rb', 'scripts/react_native_pods.rb'],
  cpp: ['ReactCommon/yoga/yoga/Yoga.cpp'],
  cmake: ['ReactCommon/yoga/CMakeLists.txt', 'ReactCommon/yoga/cmake/yoga.cmake'],
  shell: ['scripts/react-native-xcode.sh'],
  objc: ['React/RCTBridge.m'],
  'c-header': ['React/Base/RCTBridgeModule.h'],
  resource: ['sdks/.hermesversion'],
  // A script its podspecs run at pod-install, which the walk would leave to Metro.
  commonjs: ['sdks/hermes-engine/utils/replace_hermes_version.js'],
  'generic-javascript': ['src/private/specs/NativeCoreThing.js'],
}
const RN_CORE_SKIPPED = ['index.js', 'scripts/build.js', 'react-native.config.js']

const formatsOf = (carried) => Object.fromEntries(Object.entries(carried).flatMap(([format, files]) => files.map((file) => [file, format])))
const packageTree = (dir, files, extra) => Object.fromEntries([
  ...files.map((file) => [`${dir}/${file}`, /\.[jt]sx?$/u.test(file) ? 'export default null\n' : `${file}\n`]),
  ...Object.entries(extra).map(([file, content]) => [`${dir}/${file}`, content]),
])

const NATIVE_LIB = 'node_modules/react-native-native-lib'
const RN_CORE = 'node_modules/react-native'
const nativeLibTree = packageTree(NATIVE_LIB, [...Object.keys(formatsOf(NATIVE_LIB_CARRIED)), ...NATIVE_LIB_SKIPPED], {
  'package.json': { name: 'react-native-native-lib', version: '1.2.3', codegenConfig: { name: 'RNThingSpec', type: 'modules', jsSrcsDir: 'src/spec' } },
  // Not UTF-8, so carried only as a resource, which `resources` must name.
  'ios/Binary.plist': Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])]),
})
const rnTree = (dependencies) => ({ [`${RN_CORE}/package.json`]: { name: 'react-native', version: '0.76.0' }, [`${RN_CORE}/cli.js`]: rnCli(dependencies) })

// An app whose package.json has react-native and a native dependency, neither of which its code imports, with another
// installed that is autolinked but JS alone.
const writeNativeProject = (dir) => {
  // react-native names its codegen sources in `libraries`. One under a symlink isn't carried, as the walk follows none,
  // and one naming the package's root carries its specs alone, not its react-native.config.js.
  const libraries = [
    { name: 'FBReactNativeSpec', type: 'all', jsSrcsDir: 'src' },
    { name: 'LinkedSpec', type: 'all', jsSrcsDir: 'linked/spec' },
    { name: 'RootSpec', type: 'all', jsSrcsDir: '.' },
  ]
  writeTree(dir, {
    'package.json': { ...readJson(join(dir, 'package.json')), dependencies: { 'react-native': '*', 'react-native-native-lib': '*' } },
    ...nativeLibTree,
    ...rnTree({ 'react-native-native-lib': { ios: {}, android: {} }, 'js-only-lib': { ios: null, android: null } }),
    ...packageTree(RN_CORE, [...Object.keys(formatsOf(RN_CORE_CARRIED)), ...RN_CORE_SKIPPED], {
      'package.json': { name: 'react-native', version: '0.76.0', codegenConfig: { libraries } },
      // A prebuilt binary, told by its bytes, having no extension: skipped.
      'sdks/hermesc/linux64-bin/hermesc': Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe]),
    }),
    'elsewhere/spec/NativeLinked.js': 'export default null\n',
    'node_modules/js-only-lib/package.json': { name: 'js-only-lib', version: '1.0.0' },
    'node_modules/js-only-lib/ios-not-really.m': 'never walked\n',
  })
  symlinkSync(join('..', '..', 'elsewhere'), join(dir, RN_CORE, 'linked'))
}
// The files `lock` holds of the package at `dir`, each with its format.
const carriedOf = (t, lock, dir) => {
  const { files } = lock.modules[dir]
  for (const [file, hash] of Object.entries(files)) t.assert.ok(hash.startsWith('sha512-'), file)
  return Object.fromEntries(Object.keys(files).map((file) => [file, lock.formats[`${dir}/${file}`]]))
}

describe('StasisMetro (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  // Two projects captured once, with their lockfile and bundle, for the tests that go on from there: `full`, metro-full,
  // and `native`, a React Native one.
  let captured
  before(async () => {
    captured = mkdtempSync(join(tmpdir(), 'stasis-test-'))
    await Promise.all(['full', 'native'].map((name) => {
      const dir = join(captured, name)
      cpSync(fullFixture, dir, { recursive: true })
      rmSync(join(dir, 'stasis.lock.json'))
      if (name === 'native') writeNativeProject(dir)
      return passes({ assert }, dir, { lock: 'add', bundle: 'add' })
    }))
  })
  after(() => rmSync(captured, { recursive: true, force: true }))
  const withCaptured = (name, fn) => (t) => withCopy(join(captured, name), fn)(t)

  // ----- Lockfile modes (full scope) ----------------------------------------------------

  for (const [how, set] of [['the env', (options) => options], ['the plugin\'s options', (options) => ({ options })]]) {
    test(`lock=add and bundle=add, by ${how}, record the entry and its imports, and their bytes`, withFresh(async (t, tmp) => {
      const { signalFlush } = await passes(t, tmp, set({ lock: 'add', bundle: 'add' }))
      const lock = asCaptured(fullFixture)
      t.assert.deepStrictEqual(lockOf(tmp), lock)
      const files = Object.fromEntries(['src/entry.js', 'src/hello.js'].map((file) => [file, readFileSync(join(tmp, file), 'utf8')]))
      t.assert.deepStrictEqual(bundleOf(tmp), { ...lock, version: 1, sources: { '.': { ...lock.sources['.'], files } } })
      // Metro ends a worker that doesn't drain in time by a signal, which would lose what it recorded.
      t.assert.equal(signalFlush, '1', 'the build\'s children flush their shard on SIGTERM')
    }))
  }

  test('a JSON, .mjs or .cjs module is recorded in the format its name gives it, the rest of Metro\'s code generic', withFresh(async (t, tmp) => {
    writeTree(tmp, { 'src/data.json': '{"a":1}\n', 'src/util.mjs': 'export default 3\n', 'src/lib.cjs': 'module.exports = 4\n' })
    await passes(t, tmp, { lock: 'add', graph: { deps: { 'src/entry.js': { './hello.js': 'src/hello.js', './data.json': 'src/data.json', './util.mjs': 'src/util.mjs', './lib.cjs': 'src/lib.cjs' } } } })
    t.assert.deepStrictEqual(lockOf(tmp).formats, {
      'src/data.json': 'json',
      'src/entry.js': 'generic-javascript',
      'src/hello.js': 'generic-javascript',
      'src/lib.cjs': 'commonjs',
      'src/util.mjs': 'module',
    })
  }))

  test('a dependency Babel or Metro added is no edge, its file still carried, and load runs without one', withFresh(async (t, tmp) => {
    // A Babel helper (@babel/runtime/helpers/*), the JSX runtime, Metro's asyncRequire: the source writes none, so
    // `stasis bundle --metro` records none either.
    writeTree(tmp, { 'src/helper.js': 'export default (x) => x\n' })
    const graph = { deps: { 'src/entry.js': { './hello.js': 'src/hello.js', '@babel/runtime/helpers/interopRequireDefault': { to: 'src/helper.js', stasisInserted: true } } } }
    await passes(t, tmp, { lock: 'add', bundle: 'add', graph })
    const lock = lockOf(tmp)
    t.assert.deepStrictEqual(lock.imports[METRO_KEY]['src/entry.js'], { './hello.js': 'src/hello.js' })
    t.assert.ok(lock.sources['.'].files['src/helper.js'].startsWith('sha512-'), 'the helper is carried')
    await passes(t, tmp, { lock: 'frozen', bundle: 'load', graph })
  }))

  test('a resource a Babel plugin consumed is carried as Metro\'s, with no edge', withFresh(async (t, tmp) => {
    // `require('./locales/de/messages.po')`, which @exodus/i18n's plugin-inline-po reads and inlines: no dependency of
    // Metro's, but the stasis worker transformer carries it as consumed, and `stasis bundle --metro` records it too. One
    // linked to another in the project is carried by its real path; one naming code (an import a plugin split), no file,
    // no path, or a file linked in from outside the project is passed over.
    writeTree(tmp, { 'src/locales/de/messages.po': po('Hallo'), 'src/all.js': 'export const a = 1\n', 'shared/en.po': po('Hello'), '../fr.po': po('Bonjour') })
    symlinkSync(join('..', 'shared', 'en.po'), join(tmp, 'src', 'en.po'))
    symlinkSync(join(tmp, '..', 'fr.po'), join(tmp, 'src', 'fr.po'))
    const graph = { ...FULL_GRAPH, consumed: { 'src/entry.js': ['./locales/de/messages.po', './en.po', './fr.po', './all.js', './missing.po', '@env'] } }
    await passes(t, tmp, { options: { lock: 'add', bundle: 'add', resources: ['po'] }, graph })
    const bundle = bundleOf(tmp)
    t.assert.deepStrictEqual(Object.keys(bundle.sources['.'].files).toSorted(), ['shared/en.po', 'src/entry.js', 'src/hello.js', 'src/locales/de/messages.po'])
    t.assert.equal(bundle.formats['src/locales/de/messages.po'], 'resource')
    t.assert.deepStrictEqual(bundle.imports[METRO_KEY]['src/entry.js'], { './hello.js': 'src/hello.js' })

    // One the resources don't carry is refused, as a module of the graph is.
    await fails(t, tmp, { options: { lock: 'add', bundle: 'add' }, graph }, /unsupported extension for '.*messages\.po', which a Babel plugin inlines into '.*entry\.js'/)
  }))

  test('bundle=load refuses a resource a Babel plugin consumed that drifted on disk', withFresh(async (t, tmp) => {
    // The Babel plugin reads it from disk past the stasis transformer, which serves only the module it transforms: under
    // load the serializer holds it to the bundle's bytes, unless --fs serves it.
    const messages = './locales/de/messages.po'
    const write = (text) => writeTree(tmp, { 'src/locales/de/messages.po': po(text) })
    write('Hallo')
    symlinkSync(join('locales', 'de', 'messages.po'), join(tmp, 'src', 'alias.po'))
    const consuming = (consumed, { lock = 'frozen', bundle = 'load', fs } = {}) => ({
      options: { lock, bundle, resources: ['po'] },
      graph: { ...FULL_GRAPH, consumed: { 'src/entry.js': consumed } },
      env: { EXODUS_STASIS_FS: fs },
    })
    await passes(t, tmp, consuming([messages, './alias.po'], { lock: 'add', bundle: 'add' }))
    await passes(t, tmp, consuming([messages]))

    write('Servus')
    await fails(t, tmp, consuming([messages]), /'.*messages\.po', which a Babel plugin inlines into '.*entry\.js', differs on disk from the bundle/)
    await passes(t, tmp, consuming([messages], { fs: 'sync' }))
    // --fs serves a read by its path, so not one through a symlink to the file the bundle carries.
    await fails(t, tmp, consuming(['./alias.po'], { fs: 'sync' }), /differs on disk from the bundle/)

    // One the bundle doesn't carry fails closed.
    write('Hallo')
    writeTree(tmp, { 'src/locales/de/extra.po': po('Tschüss') })
    await fails(t, tmp, consuming([messages, './locales/de/extra.po']), /not attested in bundle: .*extra\.po/)
  }))

  const LOGO_GRAPH = { deps: { 'src/entry.js': { './hello.js': 'src/hello.js', './img/logo.png': 'src/img/logo.png' } }, assets: ['src/img/logo.png'] }

  test('an asset module\'s other scales are carried as Metro\'s, with no edge, and held to the bundle under load', withFresh(async (t, tmp) => {
    // Metro builds `./img/logo.png` from every scale of it in its directory, for the platform (ios, the mock graph's)
    // where it has any, else the generic ones, reading them from disk (fs.promises) under load too: each, the module
    // itself too, must then be the bundle's on disk, unless --fs=async serves it. Another type, name or platform's is no
    // file of it.
    const names = ['logo.png', 'logo@2x.png', 'logo@3x.png', 'logo.svg', 'other.png', 'logo@2x.android.png']
    const img = (name) => join(tmp, 'src', 'img', name)
    writeTree(tmp, Object.fromEntries(names.map((name, i) => [`src/img/${name}`, png(i)])))
    const building = (lock, bundle, fs) => ({ options: { lock, bundle, resources: ['png', 'svg'] }, graph: LOGO_GRAPH, env: { EXODUS_STASIS_FS: fs } })
    await passes(t, tmp, building('add', 'add'))
    const bundle = bundleOf(tmp)
    t.assert.deepStrictEqual(Object.keys(bundle.sources['.'].files).filter((file) => file.startsWith('src/img/')).toSorted(), ['src/img/logo.png', 'src/img/logo@2x.png', 'src/img/logo@3x.png'])
    t.assert.equal(bundle.formats['src/img/logo@3x.png'], 'resource:base64')
    t.assert.deepStrictEqual(bundle.imports[METRO_KEY]['src/entry.js'], LOGO_GRAPH.deps['src/entry.js'])

    await passes(t, tmp, building('frozen', 'load'))
    const differs = (name) => new RegExp(`'.*${name.replace('.', '\\.')}', a file of the asset '.*logo\\.png' Metro builds, differs on disk from the bundle`)
    for (const name of ['logo@3x.png', 'logo.png']) {
      const bytes = readFileSync(img(name))
      writeFileSync(img(name), png(9))
      /* eslint-disable no-await-in-loop -- one project, a file of it drifting at a time */
      await fails(t, tmp, building('frozen', 'load'), differs(name), name)
      await passes(t, tmp, building('frozen', 'load', 'async'))
      await fails(t, tmp, building('frozen', 'load', 'sync'), differs(name), name)
      /* eslint-enable no-await-in-loop */
      writeFileSync(img(name), bytes)
    }

    // A scale the bundle carries gone from disk builds another asset (its `scales`, its `hash`).
    rmSync(img('logo@2x.png'))
    await fails(t, tmp, building('frozen', 'load'), /'.*logo@2x\.png', a file of the asset '.*logo\.png' Metro builds as the bundle carries it, is gone/)

    // One redirected through a symlink, out of the project or to another of its files, reads other bytes.
    writeTree(tmp, { '../logo@2x.png': png(7) })
    for (const target of [join(tmp, '..', 'logo@2x.png'), 'logo@3x.png']) {
      symlinkSync(target, img('logo@2x.png'))
      // eslint-disable-next-line no-await-in-loop -- one project, relinked for each target
      await fails(t, tmp, building('frozen', 'load'), differs('logo@2x.png'), target)
      rmSync(img('logo@2x.png'))
    }

    // Under --fs=async Metro lists the directory as the bundle captured it, so a scale added on disk since is no file of
    // the asset, and one gone from disk still is; without --fs it reads the disk's, the new scale unattested.
    bundle.sources['.'].files['src/img'] = JSON.stringify(names.toSorted())
    bundle.formats['src/img'] = 'directory'
    writeBundleJson(snapshot(tmp), bundle)
    rmSync(join(tmp, 'stasis.lock.json')) // which has no such listing
    writeFileSync(img('logo@4x.png'), png(8))
    await passes(t, tmp, building('none', 'load', 'async'))
    writeFileSync(img('logo@2x.png'), png(1))
    await fails(t, tmp, building('none', 'load'), /not attested in bundle: .*logo@4x\.png/)
  }))

  test('an asset scale linked in is carried by the name Metro reads it by, and held to its bytes under load', withFresh(async (t, tmp) => {
    writeTree(tmp, { 'src/img/logo.png': png(0), 'shared/hires.png': png(2) })
    const scale2x = join(tmp, 'src', 'img', 'logo@2x.png')
    symlinkSync(join('..', '..', 'shared', 'hires.png'), scale2x)
    const building = (lock, bundle) => ({ options: { lock, bundle, resources: ['png'] }, graph: LOGO_GRAPH })
    await passes(t, tmp, building('add', 'add'))
    t.assert.deepStrictEqual(Object.keys(bundleOf(tmp).sources['.'].files).toSorted(), ['src/entry.js', 'src/hello.js', 'src/img/logo.png', 'src/img/logo@2x.png'])

    await passes(t, tmp, building('frozen', 'load'))
    rmSync(scale2x)
    symlinkSync('logo.png', scale2x)
    await fails(t, tmp, building('frozen', 'load'), /'.*logo@2x\.png', a file of the asset '.*logo\.png' Metro builds, differs on disk from the bundle/)
  }))

  test('a dependency Babel rewrote is recorded under the specifiers written in the source', withFresh(async (t, tmp) => {
    // Metro names it by the rewrite ('./hello.js'), written in the source both through an alias and as that path; the
    // stasis worker transformer carries both.
    const graph = { deps: { 'src/entry.js': { './hello.js': { to: 'src/hello.js', stasisAsWritten: ['#local/hello', './hello.js'] } } } }
    await passes(t, tmp, { lock: 'add', graph })
    t.assert.deepStrictEqual(lockOf(tmp).imports[METRO_KEY]['src/entry.js'], { '#local/hello': 'src/hello.js', './hello.js': 'src/hello.js' })
    await passes(t, tmp, { lock: 'frozen', graph })
  }))

  test('lock=add is idempotent against the committed lockfile, once it records Metro\'s key', withFull(async (t, tmp) => {
    // The committed one, an older capture's, records Metro's edges under `*`: lock=add keeps them, as nothing says
    // which build's they are, and adds Metro's key.
    const committed = lockOf(tmp)
    await passes(t, tmp, { lock: 'add' })
    const added = lockText(tmp)
    t.assert.deepStrictEqual(JSON.parse(added), { ...committed, imports: { '*': committed.imports['*'], [METRO_KEY]: committed.imports['*'] } })
    await passes(t, tmp, { lock: 'add' })
    t.assert.equal(lockText(tmp), added)
  }))

  for (const [name, options] of [
    ['lock=frozen succeeds with the committed lockfile', { lock: 'frozen' }],
    // Only a capture asserts child-process capture, which a verify doesn't depend on.
    ['lock=frozen needs no child-process capture', { lock: 'frozen', env: { EXODUS_STASIS_CHILD_PROCESS: undefined } }],
    ['lock=ignore tolerates the committed lockfile', { lock: 'ignore' }],
    ['rule 0: a plugin with no options, no preload, not under stasis run does nothing', { options: {}, env: { STASIS_TEST_PRELOAD: '0' } }],
    ['rule 7: a plugin with lock=none + bundle=none and no preload is a no-op', { options: { lock: 'none', bundle: 'none' }, env: { STASIS_TEST_PRELOAD: '0' } }],
  ]) {
    test(`${name}, and writes nothing`, withFull(async (t, tmp) => {
      const committed = lockText(tmp)
      const { signalFlush } = await passes(t, tmp, options)
      t.assert.equal(lockText(tmp), committed)
      t.assert.equal(signalFlush, undefined, 'the build\'s children have no shard to flush on SIGTERM')
    }))
  }

  test('lock=frozen rejects a changed source file', withFull(async (t, tmp) => {
    writeTree(tmp, { 'src/hello.js': 'export const greet = (n) => `bonjour, ${n}`\n' })
    await fails(t, tmp, { lock: 'frozen' }, /Conflict for "src\/hello\.js"/)
  }))

  test('lock=frozen rejects a brand-new entry not listed in the lockfile', withFull(async (t, tmp) => {
    writeTree(tmp, { 'src/fresh.js': "console.log('fresh')\n" })
    await fails(t, tmp, { lock: 'frozen', entry: 'src/fresh.js', graph: { deps: { 'src/fresh.js': {} } } }, /File not attested by the frozen lockfile: src\/fresh\.js/)
  }))

  test('lock=replace rewrites the lockfile after a source change', withFull(async (t, tmp) => {
    const hello = 'export const greet = (n) => `bonjour, ${n}`\n'
    writeTree(tmp, { 'src/hello.js': hello })
    await passes(t, tmp, { lock: 'replace' })
    const lock = asCaptured(fullFixture)
    lock.sources['.'].files['src/hello.js'] = sha512integrity(Buffer.from(hello))
    t.assert.deepStrictEqual(lockOf(tmp), lock)
  }))

  // ----- bundle=load --------------------------------------------------------------------

  test('bundle=load: the serializer records nothing, and the edges it asserts hold (load lives in the worker transformer)', withCaptured('full', async (t, tmp) => {
    // A load run executes the attested metro.config.js, plugin included: the serializer must not capture, nor refuse the
    // second build of a dev server.
    const lock = lockText(tmp)
    const bundle = readFileSync(snapshot(tmp))
    // Changed after the capture: a serializer that still captured would trip frozen's hash assert.
    writeTree(tmp, { 'src/hello.js': 'export const greet = () => `tampered`\n' })
    const { served } = await passes(t, tmp, { lock: 'frozen', bundle: 'load', env: { STASIS_TEST_METRO_MODE: 'customSerializer', STASIS_TEST_METRO_BUILDS: '2' } })
    t.assert.deepStrictEqual(served, ['2 modules, 0 preModules', '2 modules, 0 preModules'], 'the base serializer builds each')
    t.assert.equal(lockText(tmp), lock, 'load must not touch the lockfile')
    t.assert.deepStrictEqual(readFileSync(snapshot(tmp)), bundle, 'load must not touch the bundle')
  }))

  test('bundle=load fails when Metro resolves an import to another attested file than the bundle\'s, or one the bundle doesn\'t carry', withCaptured('full', async (t, tmp) => {
    // Both files are in the bundle, so serving bytes alone can't tell: only the edge can.
    const elsewhere = { deps: { 'src/entry.js': { './hello.js': 'src/entry.js' }, 'src/hello.js': {} } }
    await fails(t, tmp, { lock: 'frozen', bundle: 'load', graph: elsewhere }, edgeError('./hello.js', 'src/entry.js', 'mismatches the bundle'))
    const added = { deps: { 'src/entry.js': { './hello.js': 'src/hello.js', './greet': 'src/hello.js' } } }
    await fails(t, tmp, { lock: 'frozen', bundle: 'load', graph: added }, edgeError('./greet', 'src/entry.js', 'is not attested by the bundle'))
  }))

  test('bundle=load asserts an edge Babel rewrote under the specifier written in the source', withFresh(async (t, tmp) => {
    // The stasis worker transformer carries it at load as at capture; Metro's name alone misses.
    const graph = { deps: { 'src/entry.js': { './hello.js': { to: 'src/hello.js', stasisAsWritten: ['#local/hello'] } } } }
    await passes(t, tmp, { lock: 'add', bundle: 'add', graph })
    await passes(t, tmp, { lock: 'frozen', bundle: 'load', graph })
    await fails(t, tmp, { lock: 'frozen', bundle: 'load' }, edgeError('./hello.js', 'src/entry.js', 'is not attested by the bundle'))
  }))

  test('bundle=load checks a per-platform edge for the platform Metro builds', withCaptured('full', async (t, tmp) => {
    // A bundle `stasis bundle --metro --platforms=...` added to carries { platform: file } edges; the mock graph builds
    // for ios.
    rmSync(join(tmp, 'stasis.lock.json')) // which has the edge as captured
    const bundle = bundleOf(tmp)
    const edgeOf = (target) => {
      bundle.imports[METRO_KEY]['src/entry.js']['./hello.js'] = target
      writeBundleJson(snapshot(tmp), bundle)
      return { lock: 'none', bundle: 'load' }
    }
    await passes(t, tmp, edgeOf({ android: 'src/entry.js', ios: 'src/hello.js' }))
    await fails(t, tmp, edgeOf({ android: 'src/hello.js', ios: 'src/entry.js' }), edgeError('./hello.js', 'src/entry.js', 'mismatches the bundle'))
    await fails(t, tmp, edgeOf({ web: 'src/hello.js' }), edgeError('./hello.js', 'src/entry.js', "is not attested for platform 'ios' by the bundle"))
  }))

  test('bundle=load takes a `stasis bundle --metro` build as its own capture', withFresh(async (t, tmp) => {
    // Its edges are keyed '*' (per platform where they diverge), which Metro's checks fall back to where their own key
    // records none.
    const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'android'] })
    writeFileSync(snapshot(tmp), brotliCompressSync(bundle.serialize()))
    await passes(t, tmp, { lock: 'none', bundle: 'load' })
    const elsewhere = { deps: { 'src/entry.js': { './hello.js': 'src/entry.js' }, 'src/hello.js': {} } }
    await fails(t, tmp, { lock: 'none', bundle: 'load', graph: elsewhere }, edgeError('./hello.js', 'src/entry.js', 'mismatches the bundle'))
  }))

  test('bundle=load in node_modules scope tolerates an unknown edge from a workspace file, not from a package', withCopy(nmFixture, async (t, tmp) => {
    // As frozen does: workspace parents are outside what an nm-scope capture attests.
    const pkgFile = 'node_modules/fake-esm-pkg/index.js'
    const loading = (deps) => ({ lock: 'frozen', bundle: 'load', scope: 'node_modules', graph: { deps } })
    await passes(t, tmp, { lock: 'add', bundle: 'add', scope: 'node_modules', graph: NM_GRAPH })
    await passes(t, tmp, loading({ 'src/entry.js': { ...NM_GRAPH.deps['src/entry.js'], './helper': 'src/helper.js' } }))
    await fails(t, tmp, loading({ ...NM_GRAPH.deps, [pkgFile]: { './index': pkgFile } }), edgeError('./index', pkgFile, 'is not attested by the bundle'))
  }))

  // ----- node_modules scope -------------------------------------------------------------

  test("node_modules scope records the packages' files and skips src/, and a dependency's repo at its package.json's gitHead, as stasis run and stasis bundle do", withCopy(nmFixture, async (t, tmp) => {
    rmSync(join(tmp, 'stasis.lock.json'))
    const commit = 'c'.repeat(40)
    const manifest = join(tmp, 'node_modules', 'fake-esm-pkg', 'package.json')
    writeJson(manifest, { ...readJson(manifest), repository: 'github:o/fake-esm-pkg', gitHead: commit })
    await passes(t, tmp, { lock: 'add', bundle: 'add', scope: 'node_modules', graph: NM_GRAPH })
    t.assert.deepStrictEqual(lockOf(tmp), asCaptured(nmFixture), 'the repo, as metadata, is never in the lockfile')
    t.assert.deepStrictEqual(bundleOf(tmp).modules['node_modules/fake-esm-pkg'].repo, { github: 'o/fake-esm-pkg', commit })
  }))

  test('node_modules scope lock=frozen rejects a changed node_modules file, not one of src/', withCopy(nmFixture, async (t, tmp) => {
    writeTree(tmp, { 'src/helper.js': "export const who = 'mars'\n" })
    await passes(t, tmp, { lock: 'frozen', scope: 'node_modules', graph: NM_GRAPH })
    writeTree(tmp, { 'node_modules/fake-esm-pkg/index.js': 'export const greet = (n) => `pwned, ${n}`\n' })
    await fails(t, tmp, { lock: 'frozen', scope: 'node_modules', graph: NM_GRAPH }, /Conflict for "node_modules\/fake-esm-pkg\/index\.js"/)
  }))

  // ----- What a build is refused for ----------------------------------------------------

  for (const [name, options, error] of [
    ['options conflict with env is reported', { lock: 'add', options: { lock: 'frozen' } }, /Config options can not override stasis env/],
    ['unknown plugin option is rejected', { options: { lock: 'add', bogus: 'x' } }, /Unknown StasisMetro options/],
    ['invalid plugin option value is rejected', { options: { lock: 'bogus' } }, /Invalid lock/],
    ['resources rejects code extensions', { options: { lock: 'add', resources: ['js'] } }, /resources entry 'js' is a code extension/],
    // Else the lockfile would silently miss the toolchain those load.
    ['capture without child-process is refused (Metro transforms in workers)', { options: { lock: 'add' }, env: { EXODUS_STASIS_CHILD_PROCESS: undefined } }, /child-process capture must be enabled/],
    ['rule 1: plugin lockfile without preload is a hard throw', { options: { lock: 'add' }, env: { STASIS_TEST_PRELOAD: '0' } }, /lockfile mode 'add' requires a stasis preload/],
    // Files are deduped by path, so it would silently attest the first build's bytes.
    ['capture refuses a second serialization (watch/dev-server rebuild)', { lock: 'add', env: { STASIS_TEST_METRO_MODE: 'customSerializer', STASIS_TEST_METRO_BUILDS: '2' } }, /watch\/dev-server rebuilds are not supported for capture/],
  ]) {
    test(name, withFull((t, tmp) => fails(t, tmp, options, error)))
  }

  // ----- withStasis ---------------------------------------------------------------------
  //
  // It drops Metro's transform cache, as every file must be transformed: a hit skips the worker, so a capture on a warm
  // cache misses what the workers load (against Metro 0.87, 612 files attested of 638), which a frozen run on a cold one
  // then rejects, and a verify on a warm one passes having checked nothing. Under load too, as an enabled cache has Metro
  // resolve its transformer's cache-key files, which a capture without one never recorded.

  const wired = repoPath('stasis-plugins', 'src', 'metro-transformer.js')
  const POLYFILL_GRAPH = { ...FULL_GRAPH, preModules: ['runtime/polyfill.js'] }
  const polyfill = { 'runtime/polyfill.js': 'globalThis.__polyfilled = true\n' }
  const capturedFiles = (tmp) => Object.keys(lockOf(tmp).sources['.'].files).toSorted()

  test('withStasis captures the graph + preModules, wrapping the config\'s serializer, with stasis\'s transformer and no transform cache', withFresh(async (t, tmp) => {
    writeTree(tmp, polyfill)
    const { served, config, stderr } = await passes(t, tmp, { lock: 'add', graph: POLYFILL_GRAPH, env: { STASIS_TEST_METRO_MODE: 'withStasis' } })
    t.assert.deepStrictEqual(served, ['2 modules, 1 preModules'])
    t.assert.deepStrictEqual(capturedFiles(tmp), ['runtime/polyfill.js', 'src/entry.js', 'src/hello.js'])
    // A config naming no transformer leaves Metro's default to stasis's.
    t.assert.deepStrictEqual(config, { cacheStores: [], transformerPath: wired, transformer: {}, serializer: {} })
    // The config named no stores, so none of the caller's was replaced.
    t.assert.doesNotMatch(stderr, /ignoring the `cacheStores`/u)
    t.assert.doesNotMatch(stderr, /wired without withStasis/u)
  }))

  test('withStasis drops the transform cache for a frozen VERIFY', withFull(async (t, tmp) => {
    const { config, stderr } = await passes(t, tmp, { lock: 'frozen', env: { STASIS_TEST_METRO_MODE: 'withStasis' } })
    t.assert.deepStrictEqual(config.cacheStores, [])
    t.assert.doesNotMatch(stderr, /ignoring the `cacheStores`/u)
    t.assert.doesNotMatch(stderr, /wired without withStasis/u)
  }))

  for (const [mode, stasis] of [['a capture', { options: { lock: 'add' } }], ['a load', { lock: 'frozen', bundle: 'load' }]]) {
    test(`withStasis replaces the cacheStores and the transformer a config names for ${mode}, saying so of the stores, and hands the transformer over to stasis's`, withCaptured('full', async (t, tmp) => {
      const given = { cacheStores: ['user-store'], transformerPath: '/project/transform-worker.js' }
      const { config, input, stderr } = await passes(t, tmp, { ...stasis, env: { STASIS_TEST_METRO_MODE: 'withStasis', STASIS_TEST_METRO_CONFIG: JSON.stringify(given) } })
      t.assert.deepStrictEqual(config, { cacheStores: [], transformerPath: wired, transformer: { stasisBaseTransformerPath: given.transformerPath }, serializer: {} })
      t.assert.match(stderr, /ignoring the `cacheStores` in your Metro config/)
      t.assert.deepStrictEqual(input, { ...given, serializer: {} }, 'withStasis must not mutate the config it was given')
    }))
  }

  test('rule 0: inert withStasis is transparent -- it returns the config as it was', (t) => {
    // Wrapping the serializer would load Metro's own, and dropping the cache would slow a build stasis has no part in.
    const { EXODUS_STASIS_LOCK: outer } = process.env
    delete process.env.EXODUS_STASIS_LOCK
    try {
      const customSerializer = () => '// base'
      t.assert.deepStrictEqual(withStasis({ serializer: { customSerializer } }), { serializer: { customSerializer } })
      t.assert.deepStrictEqual(withStasis({}), { serializer: { customSerializer: undefined } })
    } finally {
      if (outer !== undefined) process.env.EXODUS_STASIS_LOCK = outer
    }
  })

  test('customSerializer captures the graph and preModules (polyfills/runtime), and leaves the output to the base serializer', withFresh(async (t, tmp) => {
    writeTree(tmp, polyfill)
    const { served, stderr } = await passes(t, tmp, { lock: 'add', graph: POLYFILL_GRAPH, env: { STASIS_TEST_METRO_MODE: 'customSerializer' } })
    t.assert.deepStrictEqual(served, ['2 modules, 1 preModules'])
    t.assert.deepStrictEqual(capturedFiles(tmp), ['runtime/polyfill.js', 'src/entry.js', 'src/hello.js'])
    // Wired by hand, stasis never sees the Metro config, whose cache it can't drop then, nor tell a hit of.
    t.assert.match(stderr, /wired without withStasis\(\)/)
  }))

  test('serializerHook does not see preModules (documented lower coverage)', withFresh(async (t, tmp) => {
    writeTree(tmp, polyfill)
    await passes(t, tmp, { lock: 'add', graph: POLYFILL_GRAPH })
    t.assert.deepStrictEqual(capturedFiles(tmp), ['src/entry.js', 'src/hello.js'])
  }))

  test('virtual / unresolved graph entries are skipped (no disk-backed file, no edge)', withFresh(async (t, tmp) => {
    await passes(t, tmp, { lock: 'add', graph: { deps: { 'src/entry.js': { './hello.js': 'src/hello.js', 'virtual:polyfill': null }, 'virtual:does-not-exist.js': {} } } })
    t.assert.deepStrictEqual(capturedFiles(tmp), ['src/entry.js', 'src/hello.js'])
    t.assert.deepStrictEqual(lockOf(tmp).imports[METRO_KEY]['src/entry.js'], { './hello.js': 'src/hello.js' })
  }))

  // ----- Plugin↔preload coordination paths ----------------------------------------------

  for (const [preload, bundle] of [['with a bundle of its own', 'add'], ['WITHOUT a bundle', 'none']]) {
    test(`a Rule-6 sidecar bundle is written beside a preload ${preload}, whose childProcess it inherits`, withFull(async (t, tmp) => {
      // The env leaves childProcess to the preload's option.
      const options = { lock: 'add', scope: 'full', bundle, bundleFile: bundle === 'none' ? undefined : join(tmp, 'preload.br'), childProcess: true }
      await passes(t, tmp, {
        options: { lock: 'add', scope: 'full', bundle: 'add', bundleFile: join(tmp, 'sidecar.br') },
        env: { EXODUS_STASIS_CHILD_PROCESS: undefined, STASIS_TEST_PRELOAD_OPTIONS: JSON.stringify(options) },
      })
      t.assert.ok(existsSync(join(tmp, 'sidecar.br')))
      t.assert.ok(existsSync(join(tmp, 'stasis.lock.json')))
    }))
  }

  test('plugin standalone with bundle writes the bundle via the serializer hook, none where the capture fails', withFresh(async (t, tmp) => {
    writeTree(tmp, { 'src/notes.txt': 'notes\n' })
    const standalone = { options: { lock: 'ignore', bundle: 'add' }, env: { STASIS_TEST_PRELOAD: '0' } }
    // An extension that is neither code's nor in the resources allowlist.
    const graph = { deps: { 'src/entry.js': { './hello.js': 'src/hello.js', './notes.txt': 'src/notes.txt' } } }
    await fails(t, tmp, { ...standalone, graph }, /unsupported extension/)
    t.assert.equal(existsSync(snapshot(tmp)), false)

    await passes(t, tmp, standalone)
    t.assert.equal(bundleOf(tmp).sources['.'].files['src/entry.js'], readFileSync(join(tmp, 'src/entry.js'), 'utf8'))
  }))

  // ----- resources allowlist (assets) ---------------------------------------------------

  test('resources allowlist attests png/svg assets and tags per-file resource format, and bundle=load holds their edges to the bundle', withCopy(assetsFixture, async (t, tmp) => {
    rmSync(join(tmp, 'stasis.lock.json'))
    const resources = ['png', 'svg']
    await passes(t, tmp, { options: { lock: 'add', bundle: 'add', resources }, graph: ASSETS_GRAPH })
    const lock = lockOf(tmp)
    const files = ['src/entry.js', 'src/icon.svg', 'src/logo.png']
    const formats = { 'src/entry.js': 'generic-javascript', 'src/icon.svg': 'resource', 'src/logo.png': 'resource:base64' }
    t.assert.deepStrictEqual(Object.keys(lock.sources['.'].files).toSorted(), files)
    for (const file of files) t.assert.ok(lock.sources['.'].files[file].startsWith('sha512-'), file)
    t.assert.deepStrictEqual(lock.formats, formats)
    // An import of one is an edge like another, as `stasis bundle --metro` and the esbuild plugin record it.
    t.assert.deepStrictEqual(lock.imports, { [METRO_KEY]: ASSETS_GRAPH.deps })
    const bundle = bundleOf(tmp)
    t.assert.deepStrictEqual(Object.keys(bundle.sources['.'].files).toSorted(), files)
    t.assert.deepStrictEqual(bundle.formats, formats)

    await passes(t, tmp, { options: { lock: 'frozen', bundle: 'load', resources }, graph: ASSETS_GRAPH })
    const redirected = { deps: { 'src/entry.js': { './logo.png': 'src/icon.svg', './icon.svg': 'src/icon.svg' } } }
    await fails(t, tmp, { options: { lock: 'frozen', bundle: 'load', resources }, graph: redirected }, edgeError('./logo.png', 'src/entry.js', 'mismatches the bundle'))
  }))

  test('resources frozen run passes against committed asset hashes and rejects a tampered asset', withCopy(assetsFixture, async (t, tmp) => {
    const committed = lockText(tmp)
    const verifying = { options: { lock: 'frozen', resources: ['png', 'svg'] }, graph: ASSETS_GRAPH }
    await passes(t, tmp, verifying)
    t.assert.equal(lockText(tmp), committed, 'frozen must not rewrite')
    writeTree(tmp, { 'src/icon.svg': '<svg>tampered</svg>\n' })
    await fails(t, tmp, verifying, /Conflict for "src\/icon\.svg"/)
  }))

  // ----- Auto-included files (setup_env.sh), and Metro's asyncRequire.js ----------------

  // The package whose file StasisMetro auto-includes, and metro-runtime, whose asyncRequire.js Metro's graph holds for an
  // `import()`. No other test here has them, and none fails for it.
  const ASYNC_REQUIRE = 'node_modules/metro-runtime/src/modules/asyncRequire.js'
  const SETUP_ENV = 'node_modules/@react-native-community/cli/setup_env.sh'
  const AUTO_INCLUDES = {
    'node_modules/metro-runtime/package.json': { name: 'metro-runtime', version: '0.80.0' },
    [ASYNC_REQUIRE]: 'module.exports = function asyncRequire() {}\n',
    'node_modules/@react-native-community/cli/package.json': { name: '@react-native-community/cli', version: '13.6.0' },
    [SETUP_ENV]: '#!/bin/bash\nexport NODE_BINARY=node\n',
  }

  test('auto-includes: setup_env.sh is attested under run when present, and verified under frozen; asyncRequire.js only as the graph holds it', withFresh(async (t, tmp) => {
    writeTree(tmp, AUTO_INCLUDES)
    await passes(t, tmp, { lock: 'add', bundle: 'add' })
    const lock = lockOf(tmp)
    t.assert.ok(lock.modules['node_modules/@react-native-community/cli'].files['setup_env.sh'].startsWith('sha512-'))
    t.assert.equal(lock.formats[SETUP_ENV], 'shell')
    // An app with no `import()`: Metro bundles no asyncRequire, so none is carried, installed or not.
    t.assert.equal(lock.modules['node_modules/metro-runtime'], undefined)
    t.assert.ok(lock.sources['.'].files['src/entry.js'].startsWith('sha512-'))

    // It is the run's, not Metro's: the React Native CLI runs it as each command of it starts.
    const bundle = bundleOf(tmp)
    t.assert.equal(bundle.modules['node_modules/@react-native-community/cli'].files['setup_env.sh'], AUTO_INCLUDES[SETUP_ENV])
    t.assert.equal(bundle.formats[SETUP_ENV], 'shell')
    t.assert.ok(bundle.reason.run.includes(SETUP_ENV) && !bundle.reason.metro.includes(SETUP_ENV))

    await passes(t, tmp, { lock: 'frozen' })
    writeTree(tmp, { [SETUP_ENV]: '#!/bin/bash\nexport NODE_BINARY=tampered\n' })
    await fails(t, tmp, { lock: 'frozen' }, /Conflict for "node_modules\/@react-native-community\/cli\/setup_env\.sh"/)
  }))

  test('asyncRequire.js: Metro\'s graph holds it for an import(), and it is captured as the graph\'s', withFresh(async (t, tmp) => {
    writeTree(tmp, AUTO_INCLUDES)
    await passes(t, tmp, { lock: 'add', graph: { deps: { ...FULL_GRAPH.deps, [ASYNC_REQUIRE]: {} } } })
    t.assert.ok(lockOf(tmp).modules['node_modules/metro-runtime'].files['src/modules/asyncRequire.js'].startsWith('sha512-'))
  }))

  // Metro's transform plugins, as metro-transform-plugins lays them out: its index names each for the transform cache
  // key, and a build loads one only as its options call for it. import-export-plugin.js marks, beside the package, that it
  // was loaded.
  for (const [where, nodeModules] of [
    ['in the project', 'node_modules'],
    ['only beside metro\'s transform worker, as a pnpm install links them', 'node_modules/metro/node_modules/metro-transform-worker/node_modules'],
  ]) {
    test(`transform plugins ${where}: every one Metro names for its cache key is loaded and carried, under run, whether a build uses it or not`, withFresh(async (t, tmp) => {
      const pkg = `${nodeModules}/metro-transform-plugins`
      writeTree(tmp, {
        [`${pkg}/package.json`]: { name: 'metro-transform-plugins', version: '0.83.8', main: 'src/index.js' },
        [`${pkg}/src/index.js`]: "module.exports = {\n  getTransformPluginCacheKeyFiles: () => [require.resolve(__filename), require.resolve('./import-export-plugin'), require.resolve('./inline-plugin')],\n}\n",
        [`${pkg}/src/import-export-plugin.js`]: "require('node:fs').writeFileSync(require('node:path').join(__dirname, '..', '..', 'loaded'), '')\nmodule.exports = () => ({})\n",
        [`${pkg}/src/inline-plugin.js`]: 'module.exports = () => ({})\n',
        ...Object.fromEntries(['node_modules/metro', 'node_modules/metro/node_modules/metro-transform-worker'].flatMap((dir) => [
          [`${dir}/package.json`, { name: basename(dir), version: '0.83.8', main: 'index.js' }],
          [`${dir}/index.js`, 'module.exports = {}\n'],
        ])),
      })
      await passes(t, tmp, { lock: 'add', bundle: 'add' })
      // Loaded, as Metro loads one, so that under `stasis run` the loader records what it imports.
      t.assert.ok(existsSync(join(tmp, nodeModules, 'loaded')), 'the capture loads each plugin')
      // Node modules, in the format Node loads them in, and the build's toolchain: run's, not metro's.
      const lock = lockOf(tmp)
      const plugins = ['src/import-export-plugin.js', 'src/index.js', 'src/inline-plugin.js']
      t.assert.deepStrictEqual(Object.keys(lock.modules[pkg].files).filter((file) => file !== 'package.json').toSorted(), plugins)
      const { reason } = bundleOf(tmp)
      for (const file of plugins.map((rel) => `${pkg}/${rel}`)) {
        t.assert.equal(lock.formats[file], 'commonjs', file)
        t.assert.ok(reason.run.includes(file), `${file} is run's`)
        t.assert.ok(!reason.metro.includes(file), `${file} is not metro's`)
      }
    }))
  }

  // ----- Native modules (react-native config autolinking) -------------------------------

  test('native modules: config discovers native deps; native sources attested, unused JS + example/build excluded', (t) => {
    const native = join(captured, 'native')
    const lock = lockOf(native)
    t.assert.deepStrictEqual(Object.keys(lock.modules).toSorted(), [RN_CORE, NATIVE_LIB], 'none of a dependency that is JS alone')
    t.assert.deepStrictEqual(carriedOf(t, lock, NATIVE_LIB), formatsOf(NATIVE_LIB_CARRIED))
    t.assert.deepStrictEqual(carriedOf(t, lock, RN_CORE), formatsOf(RN_CORE_CARRIED))
    // The native build reads codegenConfig.
    const { files } = bundleOf(native).modules[NATIVE_LIB]
    t.assert.deepStrictEqual(JSON.parse(files['package.json']), nativeLibTree[`${NATIVE_LIB}/package.json`])
  })

  test('native modules: frozen verifies the native surface and rejects a tampered native source', withCaptured('native', async (t, tmp) => {
    await passes(t, tmp, { lock: 'frozen' })
    writeTree(tmp, { [`${NATIVE_LIB}/ios/RNThing.m`]: '// tampered\n' })
    await fails(t, tmp, { lock: 'frozen' }, /Conflict for "node_modules\/react-native-native-lib\/ios\/RNThing\.m"/)
  }))

  for (const [name, cli, error] of [
    ['a failing', "process.stderr.write('boom\\n')\nprocess.exit(3)\n", /'react-native config' exited 3: boom/],
    ['an unparseable', "console.log('not json at all')\n", /parse 'react-native config'/],
  ]) {
    test(`native modules: ${name} react-native config aborts capture (fail-closed, no silent under-attest)`, withFresh(async (t, tmp) => {
      writeTree(tmp, { ...rnTree(), [`${RN_CORE}/cli.js`]: cli })
      await fails(t, tmp, { lock: 'add' }, error)
    }))
  }

  test('native modules: a reached but NON-autolinked native module (podspec under lib/ios) is captured', withFresh(async (t, tmp) => {
    // Integrated by hand, as @exodus/react-native-payments is: `react-native config` doesn't list it, but the app imports it.
    const pkg = 'node_modules/@exodus/react-native-payments'
    writeTree(tmp, {
      ...rnTree(),
      [`${pkg}/package.json`]: { name: '@exodus/react-native-payments', version: '1.0.0' },
      [`${pkg}/lib/index.js`]: 'module.exports = 1\n',
      [`${pkg}/lib/ios/ReactNativePayments.podspec`]: "Pod::Spec.new { |s| s.name = 'ReactNativePayments' }\n",
      [`${pkg}/lib/ios/ReactNativePayments.m`]: '@implementation ReactNativePayments @end\n',
    })
    await passes(t, tmp, { lock: 'add', graph: { deps: { 'src/entry.js': { '@exodus/react-native-payments': `${pkg}/lib/index.js` } } } })
    t.assert.deepStrictEqual(carriedOf(t, lockOf(tmp), pkg), {
      'package.json': 'json',
      'lib/index.js': 'generic-javascript',
      'lib/ios/ReactNativePayments.podspec': 'podspec',
      'lib/ios/ReactNativePayments.m': 'objc',
    })
  }))

  test('native modules: `stasis bundle --metro` carries the same native inputs the capture attests', async (t) => {
    // The two share the walk (metro-native.js), but find the dependency nothing imports each its own way: the capture
    // through `react-native config`, the static build through the app's package.json.
    const native = join(captured, 'native')
    const lock = lockOf(native)
    // In add: the stasis.lock.json the run wrote attests no file of the bundler's, which the static build carries.
    const bundle = await buildBundle({ cwd: native, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'android'], env: { ...process.env, EXODUS_STASIS_LOCK: 'add' } })
    // What the static build carries as the bundler's (React Native's CLI, cli.js) aside: this run isn't one of it.
    const bundler = new Set(bundle.reason['bundle:metro:build'])
    for (const dir of [NATIVE_LIB, RN_CORE]) {
      const files = Object.keys(bundle.modules.get(dir).files).filter((file) => !bundler.has(`${dir}/${file}`))
      t.assert.deepStrictEqual(Object.fromEntries(files.map((file) => [file, bundle.formats.get(`${dir}/${file}`)])), carriedOf(t, lock, dir), dir)
    }
    t.assert.ok(!bundle.reason['bundle:metro'].includes(`${RN_CORE}/react-native.config.js`), 'carried as a config, the bundler\'s')
  })

  test('native modules: a native dep whose JS is imported is captured once; its native surface is still added', withFresh(async (t, tmp) => {
    writeTree(tmp, { ...nativeLibTree, ...rnTree({ 'react-native-native-lib': { ios: {}, android: {} } }) })
    await passes(t, tmp, { lock: 'add', graph: { deps: { 'src/entry.js': { 'react-native-native-lib': `${NATIVE_LIB}/src/index.js` } } } })
    t.assert.deepStrictEqual(carriedOf(t, lockOf(tmp), NATIVE_LIB), { ...formatsOf(NATIVE_LIB_CARRIED), 'src/index.js': 'generic-javascript' })
  }))

  test('real-Metro contract smoke test (ReadOnlyGraph / customSerializer / transformer)', { skip: 'metro is not a dependency; see comment' }, () => {
    // Nothing here runs a real Metro, so CI would miss one that changes its ReadOnlyGraph, or how it calls a
    // customSerializer or a transformer. With `metro` a devDependency, this would build a fixture with
    // withStasis(config), once to capture and once with EXODUS_STASIS_BUNDLE=load.
  })
})
