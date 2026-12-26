// The native-capture classification/exclusion predicates on their own, including the win32 branches that the metro and
// bundle tests, which run them for this host, don't reach on a Linux/macOS CI.

import { test } from 'node:test'

import { classifyFormat, isAppleSliceDir, isAutoExcludedDir, isAutoExcludedFile, isBinaryPlist, isDotEnvFile, isExcludedNativeFile, isStasisArtifactName, isTypeDeclaration } from '@exodus/stasis-core/util'
import { stripTypeDeclaration } from '../stasis/src/metro-resolver.js'
import { classifyNativeCapture, isExcludedNativeDir, listing, nativeInputs, refineNativeCapture } from '@exodus/stasis-plugins/metro-native'

const NOT_WIN = { win32: false }
const WIN = { win32: true }

const SKIP = { action: 'skip' }
const RESOURCE = { action: 'resource' }
const codeAs = (format) => ({ action: 'code', format })

// Apple's binary plist: a build input that isn't UTF-8, so that the code path a `.plist` is on by its name can't carry it.
const BPLIST = Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])])

// `predicate` says `expected` of each of `names`.
const assertEach = (t, predicate, expected, names) => {
  for (const name of names) t.assert.equal(predicate(name), expected, `${predicate.name}(${name})`)
}
// The same of one that depends on the platform, on either.
const assertEachOnBoth = (t, classify, expected, names) => {
  for (const platform of [NOT_WIN, WIN]) {
    for (const name of names) t.assert.deepStrictEqual(classify(name, platform), expected, `${classify.name}(${name}, ${JSON.stringify(platform)})`)
  }
}

test('isExcludedNativeFile: docs / config / logs / maps are always excluded', (t) => {
  assertEachOnBoth(t, isExcludedNativeFile, true, [
    'README.md', 'CHANGELOG.md', 'LICENSE', 'license', 'LICENCE', 'THIRD-PARTY-LICENSES',
    '.prettierrc', '.prettierignore', '.prettierrc.js', '.gitattributes', '.flowconfig', '.eslintignore', '.releaserc', '.clang-format',
    '.buckconfig', '.watchmanconfig', '.editorconfig', 'circle.yml', '.swiftlint.yml',
    'documentation.yml', // documentation.js config
    'yarn.lock', '.project', 'gradle-wrapper.properties',
    'debug.log', 'bundle.js.map',
    'index.js.flow', 'Thing.js.flow', // Flow declaration sidecars (the `.d.ts` analog)
    'Foo.swiftdoc', 'arm64-apple-ios.swiftdoc', // compiler-emitted doc sidecar (Xcode Quick Help only)
  ])
})

test('isExcludedNativeFile: .bat is excluded off Windows, kept on Windows', (t) => {
  t.assert.equal(isExcludedNativeFile('install.bat', NOT_WIN), true)
  t.assert.equal(isExcludedNativeFile('install.bat', WIN), false)
})

test('isExcludedNativeFile: real build inputs are NOT excluded', (t) => {
  assertEachOnBoth(t, isExcludedNativeFile, false, [
    'RNThing.podspec', 'hermes-utils.rb', 'build.gradle', 'RNThing.mm', 'Yoga.cpp', 'RNThing.h',
    'package.json', 'AndroidManifest.xml', 'Info.plist', 'PrivacyInfo.xcprivacy', 'CMakeLists.txt',
    'gradle.properties', // project build config -- kept, distinct from the excluded gradle-wrapper.properties
    'other.yml', 'buildkite.yml', // only documentation.yml/circle.yml/.swiftlint.yml are excluded BY NAME, not all YAML
  ])
})

test('isExcludedNativeDir: windows/ is excluded off Windows, kept on Windows; ios/android always kept', (t) => {
  t.assert.equal(isExcludedNativeDir('windows', NOT_WIN), true)
  t.assert.equal(isExcludedNativeDir('windows', WIN), false)
  assertEachOnBoth(t, isExcludedNativeDir, false, ['ios', 'android', 'src', 'cpp'])
})

test('classifyNativeCapture: excluded files skip; a .bat is win32-conditional', (t) => {
  for (const [name, expected, platform = NOT_WIN] of [
    ['README.md', SKIP],
    ['bundle.js.map', SKIP],
    ['install.bat', SKIP],
    ['install.bat', RESOURCE, WIN], // a build script there
    ['RNThing.mm', codeAs('objcpp')],
    ['build-phase.sh', codeAs('shell')], // as gradlew is, not a resource
    ['ReactABI.cmake.in', codeAs('cmake')], // a CMake configure_file template, by its compound suffix
    ['config.h.in', RESOURCE], // but not by a bare `.in`
    ['patches/dep@1.0.0.patch', codeAs('patch')], // pnpm patchedDependencies, patch-package
    ['Info.plist', codeAs('xml')],
  ]) t.assert.deepStrictEqual(classifyNativeCapture(name, platform), expected, `${name}, ${JSON.stringify(platform)}`)
})

test('isAppleSliceDir: per-arch prebuilt slice dirs are matched; real source dirs are not', (t) => {
  // The payload dirs of a prebuilt binary framework -- compiled output, not source. Deps that ship
  // them LOOSE (outside a `*.xcframework`, which isNativeArtifact already skips) need this.
  assertEach(t, isAppleSliceDir, true, [
    'ios-arm64', 'ios-arm64_x86_64-simulator', 'ios-arm64e', 'ios-arm64_x86_64-maccatalyst',
    // EVERY Apple platform, not just ios: the `-simulator` slices in particular.
    'tvos-arm64_x86_64-simulator', 'tvos-arm64', 'watchos-arm64_x86_64-simulator',
    'watchos-arm64_32_armv7k', 'macos-arm64_x86_64', 'xros-arm64', 'xros-arm64_x86_64-simulator',
    'visionos-arm64_x86_64-simulator', 'driverkit-x86_64',
    // ...including the older SDK-style platform names a fixed allowlist would miss.
    'appletvos-arm64', 'appletvsimulator-x86_64', 'iphoneos-arm64', 'iphonesimulator-x86_64',
    'watchsimulator-i386',
  ])
  // The ARCH segment is what makes this precise -- the platform segment is unconstrained, so only a
  // trailing `-<arch>[_<arch>...][-variant]` matches and ordinary dirs can't collide.
  assertEach(t, isAppleSliceDir, false, [
    'ios', 'android', 'src', 'cpp', 'React', 'ios-helpers', 'iossupport', 'arm64', 'ios-',
    'arm64-v8a', 'armeabi-v7a', // Android ABI dirs: an arch NAME, but not the Apple slice shape
    'ios-simulator', 'my-x86_64-helpers', // `-simulator`/arch present but not the trailing shape
  ])
})

test('isTypeDeclaration / stripTypeDeclaration: types-only files, and their runtime stem', (t) => {
  assertEach(t, isTypeDeclaration, true, ['index.d.ts', 'dist/index.d.ts', 'types.d.mts', 'x.d.cts', 'Foo.D.TS'])
  // A `.ts`/`.tsx` is real source, and a stem merely ending in `d` is not a declaration.
  assertEach(t, isTypeDeclaration, false, ['index.ts', 'foo.tsx', 'notd.ts', 'index.js'])
  // The stem a resolver probes instead, so `main: "dist/index.d.ts"` lands on dist/index.js.
  t.assert.equal(stripTypeDeclaration('dist/index.d.ts'), 'dist/index')
  t.assert.equal(stripTypeDeclaration('types.d.mts'), 'types')
  t.assert.equal(stripTypeDeclaration('x.d.cts'), 'x')
  t.assert.equal(stripTypeDeclaration('dist/index.js'), 'dist/index.js') // not a declaration -> unchanged
})

test('isBinaryPlist: a bplist is detected by bytes, so callers can route it off the code path', (t) => {
  t.assert.equal(isBinaryPlist('Info.plist', BPLIST), true)
  t.assert.equal(isBinaryPlist('ios/PrivacyInfo.plist', BPLIST), true)
  t.assert.equal(isBinaryPlist('Info.plist', Buffer.from('<?xml version="1.0"?>\n<plist/>\n')), false)
  // Only a `.plist` counts: other binary bytes are handled by their own rules.
  t.assert.equal(isBinaryPlist('logo.png', BPLIST), false)
  // A name alone can't tell a binary plist from a text one.
  t.assert.equal(isBinaryPlist('Info.plist', undefined), false)
})

test('refineNativeCapture: the byte-level half both native walks share', (t) => {
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe])
  const text = Buffer.from('#import <Foundation/Foundation.h>\n')

  // A prebuilt compiled tool with no extension (Hermes' `hermesc`) is not source.
  t.assert.deepStrictEqual(refineNativeCapture(RESOURCE, 'hermesc', elf), SKIP)
  // A binary plist: an opaque resource when `.plist` is declared, else skipped. A 'resource' result
  // carries NO format -- the storage layer derives resource vs resource:base64 from the bytes.
  t.assert.deepStrictEqual(refineNativeCapture(codeAs('xml'), 'Info.plist', BPLIST, new Set(['plist'])), RESOURCE)
  t.assert.deepStrictEqual(refineNativeCapture(codeAs('xml'), 'Info.plist', BPLIST, new Set()), SKIP)
  t.assert.deepStrictEqual(refineNativeCapture(codeAs('xml'), 'Info.plist', BPLIST), SKIP, 'no allowlist -> skip')
  // Neither rule fires: the classification by name stands, a text plist's too.
  t.assert.deepStrictEqual(refineNativeCapture(codeAs('xml'), 'Info.plist', Buffer.from('<plist/>\n'), new Set(['plist'])), codeAs('xml'))
  t.assert.deepStrictEqual(refineNativeCapture(codeAs('c-header'), 'RNThing.h', text), codeAs('c-header'))
  t.assert.deepStrictEqual(refineNativeCapture(RESOURCE, 'logo.png', elf), RESOURCE)
})

test('classifyNativeCapture: TypeScript source (.ts/.tsx/.d.ts) is skipped -- Metro owns the JS graph', (t) => {
  // A native dep's TS is its JS-side implementation, which Metro's module graph carries when it is reached.
  assertEachOnBoth(t, classifyNativeCapture, SKIP, ['index.ts', 'src/index.ts', 'Widget.tsx', 'types/index.d.ts', 'global.d.ts'])
})

test('classifyNativeCapture: the whole env family (`.env`, `.env.*`, `*.env`) is skipped', (t) => {
  // Dotenv basenames, and any `.env`-extension file (Docker Compose's `web.env`, a reversed-dotenv `.abc.env`): the
  // stem carries no safety signal, so the extension family fails closed too.
  const names = [
    '.env', '.env.local', '.env.production', 'ios/.env', 'android/app/.env.staging',
    'web.env', '.abc.env', '.dev.env', 'ios/config.env', 'compose/db.env',
  ]
  assertEach(t, isDotEnvFile, true, names)
  assertEachOnBoth(t, classifyNativeCapture, SKIP, names)
  // Only the FINAL extension counts.
  assertEach(t, isDotEnvFile, false, ['ios/env.plist', 'environment.js'])
})

test('classifyNativeCapture: a file no bundle may carry is skipped, not swept in to fail the build', (t) => {
  assertEachOnBoth(t, classifyNativeCapture, SKIP, ['.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml', '.pnpmfile.cjs', '.pnp.cjs', 'stasis.lock.json', '.git'])
})

test('listing: an absent dir lists nothing, but an unreadable one is an error, not an empty dir', (t) => {
  const errno = (code) => Object.assign(new Error(code), { code })
  const failing = (code) => ({ readdir: () => { throw errno(code) } })
  for (const code of ['ENOENT', 'ENOTDIR']) t.assert.deepStrictEqual(listing('/pkg/ios', failing(code)), [], code)
  t.assert.throws(() => listing('/pkg/ios', failing('EACCES')), { code: 'EACCES' })
  const dirent = (name) => ({ name, isSymbolicLink: () => false, isDirectory: () => name === 'ios', isFile: () => name !== 'ios' })
  const fs = {
    readdir(dir) {
      if (dir === '/pkg') return [dirent('ios')]
      throw errno('EACCES')
    },
    readFile: () => Buffer.from(''),
  }
  t.assert.throws(() => [...nativeInputs('/pkg', fs)], { code: 'EACCES' })
})

test('classifyNativeCapture: an extensionless shell shebang is shell code (content-based)', (t) => {
  for (const [name, content, expected] of [
    ['run-tool', '#!/usr/bin/env bash\nexec gradle "$@"\n', codeAs('shell')],
    ['run-tool', undefined, RESOURCE], // nothing to read a shebang of
    ['run-node', '#!/usr/bin/env node\nconsole.log(1)\n', RESOURCE],
  ]) t.assert.deepStrictEqual(classifyNativeCapture(name, { win32: false, content: content && Buffer.from(content) }), expected, `${name}: ${content}`)
})

test('classifyFormat: `.py`/`.pyi`/`.pyw` are python, code to the native capture', (t) => {
  assertEach(t, classifyFormat, 'python', ['scripts/gen.py', 'typings/mod.pyi', 'tools/gui.pyw', 'BUILD.PY'])
  t.assert.deepStrictEqual(classifyNativeCapture('scripts/gen.py', NOT_WIN), codeAs('python'))
})

// --- the directory-sweep exclusions (`stasis add <dir>`) ---------------------

test('isStasisArtifactName: stasis own outputs, at any depth', (t) => {
  assertEach(t, isStasisArtifactName, true, ['stasis.lock.json', 'dist/stasis.lock.json', 'app.stasis.lock.json', 'stasis.code.br', 'app.stasis.res.br', 'dist/stasis.code.br', 'stasis.tgz', 'dist/app.stasis.tgz', 'APP.STASIS.TGZ'])
  // A `.br` without `stasis` in its NAME isn't one (a dir named `stasis-app/` doesn't make it one),
  // and neither is a same-stem source file.
  assertEach(t, isStasisArtifactName, false, ['assets/data.br', 'stasis-app/data.br', 'stasis.config.json', 'stasis.js', 'app.tgz', 'stasis.tgz.js'])
})

test('isAutoExcludedFile: a directory sweep drops declarations, secrets, stasis outputs, and native noise', (t) => {
  assertEach(t, isAutoExcludedFile, true, [
    'src/types.d.ts', 'index.d.mts', 'a/b/legacy.d.cts', // types only, erased at runtime
    '.env', 'src/.env.production', 'src/web.env', // secrets
    'stasis.lock.json', 'stasis.code.br', // this run's own outputs -- would attest themselves
    // ...and the whole native-capture exclusion set (NATIVE_EXCLUDE_EXTS / NATIVE_EXCLUDE_NAMES).
    'README.md', 'LICENSE', 'debug.log', 'dist/bundle.js.map', 'src/index.js.flow',
    'ios/Foo.swiftdoc', '.editorconfig', 'yarn.lock', 'android/gradle-wrapper.properties',
  ])
  // Real source and declared-resource candidates go on to the `resources` check, which is what decides them.
  assertEach(t, isAutoExcludedFile, false, ['src/a.js', 'src/index.ts', 'src/icon.svg', 'ios/Info.plist', 'stasis.config.json'])
})

test('isAutoExcludedDir: metadata / sample-app / test-scaffolding dirs and Apple slice dirs', (t) => {
  assertEach(t, isAutoExcludedDir, true, [
    '.git', '.github', '.settings', 'example', 'examples', '__tests__', '__mocks__', 'jest',
    'EXAMPLES', // matched case-insensitively, like every other name rule here
    'ios-arm64', 'tvos-arm64_x86_64-simulator', // prebuilt slices: compiled output, not source
  ])
  // Real source dirs, including near-misses on the above.
  assertEach(t, isAutoExcludedDir, false, ['src', 'ios', 'android', 'lib', 'test', 'tests', 'jest-helpers', 'example-app', 'arm64-v8a'])
})
