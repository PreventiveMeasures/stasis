/* eslint-disable no-await-in-loop -- one build at a time, over the same project */
import { test } from 'node:test'
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

import { sortPaths } from '@exodus/stasis-core/util'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { planOf } from './bundle-cmd.helper.js'
import { readBundle, readLockfile, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests, runCoreCli } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// stasis.config.json's `extra`: files attested beside what `stasis run` (when it writes) and
// `stasis bundle` reach, named as `stasis add` takes its arguments from a shell, and the config
// itself unless `!stasis.config.json` leaves it out.

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
const HELPER = 'export const h = 1\n'

// An ESM project whose entry imports src/util.js; scripts/tool.js and the assets are never reached.
const seed = (dir, config = { resources: ['png', 'svg'], extra: ['scripts/tool.js', 'assets/', 'src/*.js'] }, files = {}) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0', type: 'module' },
  'stasis.config.json': config,
  'src/entry.js': "import { u } from './util.js'\nconsole.log('ok', u)\n",
  'src/util.js': 'export const u = 1\n',
  'src/notes.txt': 'not matched by src/*.js\n',
  'scripts/tool.js': 'export const tool = 1\n',
  'assets/logo.png': PNG,
  'assets/icon.svg': '<svg/>\n',
  // Left out of a directory sweep, as `stasis add assets` leaves them.
  'assets/README.md': '# assets\n',
  'assets/examples/demo.png': PNG,
  'assets/.hidden.png': PNG,
  ...files,
})
const REACHED = ['src/entry.js', 'src/util.js']
// The files of an artifact with `extra` ones: what the entry reaches, the config, and those.
const withExtra = (...extra) => [...REACHED, 'stasis.config.json', ...extra].toSorted()
const SEEDED = withExtra('assets/icon.svg', 'assets/logo.png', 'scripts/tool.js')

const filesOf = (artifact) => Object.keys(artifact.modules.get('.').files).toSorted()
const bundleAt = (dir, path = 'stasis.code.br') => readBundle(join(dir, path))
const lockAt = (dir, path = 'stasis.lock.json') => readLockfile(join(dir, path))

// `stasis run ...args src/entry.js` in `cwd`, which succeeds, or fails with `message`.
const run = async (t, cwd, ...args) => {
  const { status, stderr } = await runCli(['run', ...args, 'src/entry.js'], { cwd })
  t.assert.equal(status, 0, `run ${args.join(' ')}: ${stderr}`)
}
const runFails = async (t, cwd, args, message) => {
  const { status, stderr } = await runCli(['run', ...args, 'src/entry.js'], { cwd })
  t.assert.notEqual(status, 0)
  t.assert.match(stderr, message)
}
// `stasis bundle ...args src/entry.js` in `cwd`, in this process.
const bundle = (cwd, ...args) => bundleCommand({ cwd, ...planOf([...args, 'src/entry.js'], cwd) })

// --- stasis run ------------------------------------------------------------------------------

cliTest('run --lock=add --bundle=add attests the extra files beside what the run reached', withTmp(async (t, tmp) => {
  seed(tmp)
  await run(t, tmp, '--lock=add', '--bundle=add')
  const written = bundleAt(tmp)
  t.assert.deepStrictEqual(filesOf(written), SEEDED)
  t.assert.deepStrictEqual(filesOf(lockAt(tmp)), SEEDED)

  // Read, not loaded: a resource by its bytes, JS with no loader format (the loader's to decide).
  t.assert.equal(written.formats.get('assets/logo.png'), 'resource:base64')
  t.assert.equal(written.formats.get('assets/icon.svg'), 'resource')
  t.assert.equal(written.formats.has('scripts/tool.js'), false)
  // A file the run loaded itself (src/*.js) keeps the run's own record, and is `extra`'s too.
  t.assert.equal(written.formats.get('src/util.js'), 'module')
  // In paths' order: a directory's own files before what's under it.
  t.assert.deepStrictEqual(written.reason, { extra: SEEDED.toSorted(sortPaths), run: REACHED })
  t.assert.deepStrictEqual([...written.entries], ['src/entry.js'], 'extra files are no entries')

  // The bundle runs on its own, and a frozen replay of both passes.
  await run(t, tmp, '--lock=frozen', '--bundle=load')
  await run(t, tmp, '--lock=frozen', '--bundle=frozen')
}))

cliTest('run takes extra into a lockfile alone, and on the core CLI too', withTmp(async (t, tmp) => {
  seed(tmp)
  const { status, stderr } = await runCoreCli(['run', '--lock=add', 'src/entry.js'], { cwd: tmp })
  t.assert.equal(status, 0, stderr)
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
  t.assert.deepStrictEqual(filesOf(lockAt(tmp)), SEEDED)
}))

cliTest('run adds extra only when it writes: frozen and load runs never read it', withTmp(async (t, tmp) => {
  seed(tmp, {})
  await bundle(tmp, '--lockfile=stasis.lock.json')
  // An `extra` naming a missing file would fail any run that took it.
  seed(tmp, { extra: ['missing.js'] })
  await Promise.all(['--bundle=frozen', '--bundle=load'].map((mode) => run(t, tmp, '--lock=frozen', mode)))
  await runFails(t, tmp, ['--lock=add', '--bundle=add'], /extra: file not found: missing\.js/)
}))

cliTest('run refuses an extra file that changed since it was recorded, as any recorded file', withTmp(async (t, tmp) => {
  seed(tmp)
  await bundle(tmp, '--lockfile=stasis.lock.json')
  writeTree(tmp, { 'scripts/tool.js': 'export const tool = 2\n' })
  await runFails(t, tmp, ['--lock=add', '--bundle=add'], /Conflict for "scripts\/tool\.js"/)
}))

cliTest('run names every extra offender at once and writes nothing', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['png'], extra: ['missing.js', 'nomatch/*.png', 'assets/', 'src/notes.txt'] })
  // A pattern matching nothing stands for itself, as in a shell.
  await runFails(t, tmp, ['--lock=add', '--bundle=add'], /extra: 2 files not found: missing\.js, nomatch\/\*\.png; 2 files are neither recognized source files nor declared resources; add their extensions to "resources" in stasis\.config\.json: assets\/icon\.svg, src\/notes\.txt/)
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
  t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')))
}))

cliTest('run never sweeps the bundle it writes into extra, so it is repeatable', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['br'], bundleFile: 'dist/code.br', extra: ['dist/'] }, { 'dist/helper.js': HELPER })
  await run(t, tmp, '--bundle=add')
  await run(t, tmp, '--bundle=add')
  t.assert.deepStrictEqual(filesOf(bundleAt(tmp, 'dist/code.br')), withExtra('dist/helper.js'))
}))

cliTest('run never takes the artifacts it writes into extra, even matched by a glob', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['br'], extra: ['*.json', '*.br'] }, { 'top.br': PNG })
  await run(t, tmp, '--lock=add', '--bundle=add')
  await run(t, tmp, '--lock=add', '--bundle=add')
  t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), withExtra('package.json', 'top.br'))
  t.assert.deepStrictEqual(filesOf(lockAt(tmp)), withExtra('package.json', 'top.br'))
}))

cliTest('run takes a stasis artifact it does not write when extra names it', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['br'], extra: ['vendor.stasis.code.br'] }, { 'vendor.stasis.code.br': PNG })
  await run(t, tmp, '--bundle=add')
  t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), withExtra('vendor.stasis.code.br'))
}))

cliTest('run never takes the lockfile into a bundle, even one it only tolerates and extra names', withTmp(async (t, tmp) => {
  seed(tmp, { extra: ['stasis.lock.json'] })
  // Written by this run: never taken.
  await run(t, tmp, '--lock=add')
  // Only tolerated by this one, but no bundle carries a stasis.lock.json (see bundle-lockfile.test.js).
  await runFails(t, tmp, ['--lock=ignore', '--bundle=add'], /bundle: stasis\.lock\.json is a file no bundle may carry/)
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
}))

cliTest('run --fs never captures the extra sweep itself as the program\'s reads', withTmp(async (t, tmp) => {
  seed(tmp)
  await run(t, tmp, '--bundle=add', '--fs=sync')
  const written = bundleAt(tmp)
  t.assert.deepStrictEqual(filesOf(written), SEEDED)
  // No directory listing or stat record of the swept tree.
  t.assert.deepStrictEqual([...written.formats.values()].filter((format) => format === 'directory' || format.startsWith('stat:')), [])
}))

// --- stasis bundle, as run does --------------------------------------------------------------

for (const [name, args, toolFormat] of [
  ['bundle adds the extra files beside what the scan reached, into its lockfile too', [], undefined], // as run records them
  ['bundle --mainFields adds extra as `stasis add` adds files, into its lockfile too', ['--mainFields=main'], 'module'], // the package's `type`
]) {
  cliTest(name, withTmp(async (t, tmp) => {
    seed(tmp)
    const { status, stderr } = await runCli(['bundle', ...args, '--lockfile=stasis.lock.json', 'src/entry.js'], { cwd: tmp })
    t.assert.equal(status, 0, stderr)
    const written = bundleAt(tmp)
    t.assert.deepStrictEqual(filesOf(written), SEEDED)
    t.assert.deepStrictEqual(filesOf(lockAt(tmp)), SEEDED)
    t.assert.equal(written.formats.get('assets/logo.png'), 'resource:base64')
    t.assert.equal(written.formats.get('scripts/tool.js'), toolFormat)
    t.assert.deepStrictEqual(written.reason, { bundle: REACHED, extra: SEEDED.toSorted(sortPaths) })
    await run(t, tmp, '--lock=frozen', '--bundle=load')
  }))
}

// What writes a bundle with its config's extra: a run, and a build, by a State or, with --mainFields, without one.
for (const [name, consumer, write] of [
  ['run', 'run', (t, cwd) => run(t, cwd, '--bundle=add')],
  ['bundle', 'bundle', (t, cwd) => bundle(cwd)],
  ['bundle --mainFields', 'bundle', (t, cwd) => bundle(cwd, '--mainFields=main')],
]) {
  cliTest(`a file extra names that the ${name} reached itself is the \`extra\` consumer's too`, withTmp(async (t, tmp) => {
    // Nothing but already-reached files named (the config left out): no file is added, every one is attributed to both.
    seed(tmp, { extra: ['src/*.js', '!stasis.config.json'] })
    await write(t, tmp)
    t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), REACHED)
    t.assert.deepStrictEqual(bundleAt(tmp).reason, { [consumer]: REACHED, extra: REACHED })
  }))

  cliTest(`${name}'s extra names stasis.config.json itself, set at all, even to no entries`, withTmp(async (t, tmp) => {
    seed(tmp, { extra: [] })
    await write(t, tmp)
    const written = bundleAt(tmp)
    t.assert.deepStrictEqual(filesOf(written), withExtra())
    t.assert.deepStrictEqual(written.reason.extra, ['stasis.config.json'])
    t.assert.equal(written.sources.get('stasis.config.json'), readFileSync(join(tmp, 'stasis.config.json'), 'utf8'), 'as written')
  }))
}

for (const [name, config, write] of [
  ['run', { bundleFile: 'dist/code.br' }, (t, cwd) => run(t, cwd, '--bundle=add')],
  ['bundle', {}, (t, cwd) => bundle(cwd, '--output=dist/code.br')],
  ['bundle --mainFields', {}, (t, cwd) => bundle(cwd, '--mainFields=main', '--output=dist/code.br')],
]) {
  cliTest(`${name}'s extra never takes a file it writes under another name, a symlink or hard link to it`, withTmp(async (t, tmp) => {
    // The output is there from an earlier build, and named in `extra` through a link (and swept through one).
    seed(tmp, {})
    await bundle(tmp, '--output=dist/code.br')
    symlinkSync('dist/code.br', join(tmp, 'alias.br'))
    linkSync(join(tmp, 'dist/code.br'), join(tmp, 'hard.br'))
    mkdirSync(join(tmp, 'links'))
    symlinkSync('../dist/code.br', join(tmp, 'links/alias.br'))
    seed(tmp, { ...config, resources: ['br'], extra: ['alias.br', 'hard.br', 'links/'] }, { 'links/helper.js': HELPER })
    await write(t, tmp)
    t.assert.deepStrictEqual(filesOf(bundleAt(tmp, 'dist/code.br')), withExtra('links/helper.js'))
  }))
}

// --- stasis bundle's own ---------------------------------------------------------------------

test('bundle without extra keeps a single `bundle` consumer', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['png', 'svg'] })
  await bundle(tmp)
  t.assert.deepStrictEqual(bundleAt(tmp).reason, { bundle: REACHED })
}))

for (const [name, args] of [['bundle', []], ['bundle --mainFields', ['--mainFields=main']]]) {
  test(`${name} never takes its own --output or --lockfile into extra, swept or matched`, withTmp(async (t, tmp) => {
    for (const extra of ['dist/', 'dist/*']) {
      seed(tmp, { resources: ['br'], extra: [extra] }, { 'dist/helper.js': HELPER })
      for (let i = 0; i < 2; i++) await bundle(tmp, ...args, '--output=dist/app.br', '--lockfile=dist/lock.json')
      t.assert.deepStrictEqual(filesOf(bundleAt(tmp, 'dist/app.br')), withExtra('dist/helper.js'), extra)
      t.assert.deepStrictEqual(filesOf(lockAt(tmp, 'dist/lock.json')), withExtra('dist/helper.js'), extra)
      rmSync(join(tmp, 'dist'), { recursive: true })
    }
  }))

  test(`${name} never takes its default output into extra, matched by a glob`, withTmp(async (t, tmp) => {
    seed(tmp, { resources: ['br'], extra: ['*.br'] }, { 'top.br': PNG })
    for (let i = 0; i < 2; i++) await bundle(tmp, ...args)
    t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), withExtra('top.br'))
  }))

  test(`${name} takes a default-named bundle it does not write when extra names it`, withTmp(async (t, tmp) => {
    seed(tmp, { resources: ['br'], extra: ['stasis.code.br'] }, { 'stasis.code.br': PNG })
    await bundle(tmp, ...args, '--output=other.br')
    t.assert.deepStrictEqual(filesOf(bundleAt(tmp, 'other.br')), withExtra('stasis.code.br'))
  }))

  test(`${name} validates extra against --resources where given, else the config's resources`, withTmp(async (t, tmp) => {
    seed(tmp, { extra: ['assets/'] })
    await bundle(tmp, ...args, '--resources=png,svg')
    t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), withExtra('assets/icon.svg', 'assets/logo.png'))
    // A flag narrower than the config's list is the one that holds.
    seed(tmp, { resources: ['png', 'svg'], extra: ['assets/'] })
    await t.assert.rejects(bundle(tmp, ...args, '--resources=png'), /extra: assets\/icon\.svg is neither a recognized source file nor a declared resource/)
  }))
}

test('bundle takes .nvmrc, .ruby-version and .bundle/config from extra with no `resources` entry', withTmp(async (t, tmp) => {
  const files = { '.nvmrc': '24\n', '.ruby-version': '3.3.5\n', '.bundle/config': 'BUNDLE_PATH: "vendor/bundle"\n' }
  seed(tmp, { extra: Object.keys(files) }, files)
  await bundle(tmp)
  for (const path of Object.keys(files)) t.assert.equal(bundleAt(tmp).formats.get(path), 'resource', path)
}))

test('bundle of a Bash entry takes extra into its own workspace bucket', withTmp(async (t, tmp) => {
  // No package.json: the bundle names its workspace bucket itself, where `add` would say `workspace`.
  seed(tmp, undefined, { 'package.json': undefined, 'run.sh': '#!/bin/sh\necho ok\n' })
  await bundleCommand({ cwd: tmp, ...planOf(['run.sh'], tmp) })
  t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), [...SEEDED, 'run.sh'].toSorted())
  t.assert.equal(bundleAt(tmp).modules.get('.').name, 'bash-bundle')
}))

test('bundle refuses an invalid extra', withTmp(async (t, tmp) => {
  seed(tmp, { extra: ['../outside.js'] })
  await t.assert.rejects(bundle(tmp), /extra entry '\.\.\/outside\.js' must be a path or pattern within the project root/)
}))

// --- Exclusions ------------------------------------------------------------------------------

for (const args of [[], ['--mainFields=main']]) {
  test(`extra leaves stasis.config.json out by any exclusion matching it (${args[0] ?? 'by a State'})`, withTmp(async (t, tmp) => {
    for (const exclusion of ['!stasis.config.json', '!./stasis.config.json', '!*.json']) {
      seed(tmp, { extra: ['scripts/tool.js', exclusion] })
      await bundle(tmp, ...args)
      t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), ['scripts/tool.js', ...REACHED], exclusion)
    }
  }))
}

// An ios/ tree as a build leaves it: the sources beside CocoaPods' and Xcode's output and per-user
// state, none of which a sweep of `ios` should take (and none of which validates).
const seedIos = (dir, extra, files) => seed(dir, { resources: ['png'], extra }, {
  'ios/Podfile': "platform :ios, '15.0'\n",
  'ios/.xcode.env': 'export NODE_BINARY=$(command -v node)\n',
  'ios/App/AppDelegate.swift': 'import UIKit\n',
  'ios/App/Images.xcassets/icon.png': PNG,
  'ios/App.xcodeproj/project.pbxproj': '// !$*UTF8*$!\n{ archiveVersion = 1; }\n',
  'ios/App.xcodeproj/xcuserdata/me.xcuserdatad/UserInterfaceState.xcuserstate': 'bplist00',
  'ios/Pods/Manifest.lock': 'PODS:\n',
  'ios/Pods/Target Support Files/Pods-App/Pods-App.debug.xcconfig': 'FOO = 1\n',
  'ios/build/Build/Products/App.app/App': Buffer.from([0xff, 0xfe, 0x00]),
  ...files,
})
const IOS = withExtra('ios/.xcode.env', 'ios/App.xcodeproj/project.pbxproj', 'ios/App/AppDelegate.swift', 'ios/App/Images.xcassets/icon.png', 'ios/Podfile')
// A file named under an excluded directory is out too (ios/Pods/Manifest.lock), and `!ios/DerivedData` matching nothing
// is no error.
const IOS_EXTRA = ['ios', 'ios/.xcode.env', 'ios/Pods/Manifest.lock', '!ios/Pods', '!ios/build/', '!**/xcuserdata', '!ios/DerivedData']

cliTest('extra `!` entries take out what they match, a directory with everything under it', withTmp(async (t, tmp) => {
  // Without them, the sweep takes in what the build left, which doesn't validate.
  seedIos(tmp, ['ios', 'ios/.xcode.env'])
  await t.assert.rejects(bundle(tmp), /extra: 4 files are neither recognized source files nor declared resources/)
  seedIos(tmp, IOS_EXTRA)
  await run(t, tmp, '--lock=add', '--bundle=add')
  t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), IOS)
  t.assert.deepStrictEqual(filesOf(lockAt(tmp)), IOS)
}))

test('bundle takes extra `!` entries as run does', withTmp(async (t, tmp) => {
  seedIos(tmp, IOS_EXTRA)
  for (const args of [[], ['--mainFields=main']]) {
    await bundle(tmp, ...args, '--lockfile=stasis.lock.json')
    t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), IOS, `${args}`)
    t.assert.deepStrictEqual(filesOf(lockAt(tmp)), IOS, `${args}`)
  }
}))

test('extra `!` entries take out named and matched paths too, in any order', withTmp(async (t, tmp) => {
  // `assets/*` names assets/examples, swept as a named root (as `stasis add assets/*` would), unless taken out.
  seed(tmp, { resources: ['png', 'svg'], extra: ['!assets/logo.png', 'assets/*', 'scripts/tool.js', '!./scripts/tool.js', '!assets/README.md', '!assets/examples/'] })
  await bundle(tmp)
  t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), withExtra('assets/icon.svg'))
}))

test('a directory extra excludes is never walked, by a sweep or a pattern\'s expansion', withTmp(async (t, tmp) => {
  // A name holding `\` is refused wherever a walk keeps it: the build passes only if ios/Pods is skipped whole.
  for (const ios of ['ios', 'ios/**/*']) {
    seedIos(tmp, [ios, ...IOS_EXTRA.slice(1)], { 'ios/Pods/odd\\name.m': '' })
    await bundle(tmp)
    t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), IOS, ios)
  }
}))

test('extra `!` entries take out what a sweep finds below the directory swept, by a pattern with braces too', withTmp(async (t, tmp) => {
  // Deeper than ios/ itself, which Node's glob holds its exclude to alone.
  seedIos(tmp, [...IOS_EXTRA, '!ios/*.xcodeproj/project.xcworkspace', '!ios/fastlane/*.{md,xml}'], {
    'ios/App.xcodeproj/project.xcworkspace/contents.xcworkspacedata': '<Workspace/>\n',
    'ios/fastlane/Fastfile': 'lane :beta do\nend\n',
    'ios/fastlane/report.xml': '<testsuites/>\n',
  })
  await bundle(tmp)
  t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), [...IOS, 'ios/fastlane/Fastfile'].toSorted())
}))

test('a walk never refuses a name it passes by, only one it keeps', withTmp(async (t, tmp) => {
  // static/odd\name.txt neither matches `static/*.wav` nor is excluded: matching against the
  // exclusions must not trip on it.
  seed(tmp, { resources: ['wav'], extra: ['static/*.wav', '!static/skip.wav'] }, { 'static/a.wav': PNG, 'static/skip.wav': PNG, 'static/odd\\name.txt': '' })
  await bundle(tmp)
  t.assert.deepStrictEqual(filesOf(bundleAt(tmp)), withExtra('static/a.wav'))
}))

runCliTests()
