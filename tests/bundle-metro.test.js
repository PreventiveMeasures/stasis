import { test } from 'node:test'
import { chmodSync, existsSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { basename, join } from 'node:path'

import { extractCommand } from '@exodus/stasis-core/extract'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { diffCommand } from '../stasis/src/cmd/diff.js'
import { bundleHere, importTarget, jsProject, pathsOf, planOf, writeAssets } from './bundle-cmd.helper.js'
import { edgesOf, failBundle, runBundle, stasisRun } from './bundle-run.helper.js'
import { fixturePath, readBundle, readJson, readLockfile, repoPath, writeJson, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// The legacy-field resolver's builds: --mainFields, whose edges are flat, and --metro, whose edges unflatten to a
// `{ platform: target }` map where the platforms diverge. tests/resolve-fields.test.js covers the resolver in isolation.

const fieldsFixture = fixturePath('resolve-fields')

const APP = { name: 'app', version: '0.0.0' }
const EMPTY_MODULE = '.stasis/empty-module.js'

const metroBundle = (cwd, options) => buildBundle({ cwd, entries: ['index.js'], metro: true, platforms: ['ios'], ...options })

// The files of an installed package: its package.json, and its `main`, holding `source`.
const pkg = (name, main = 'index.js', source = 'module.exports = {}\n', dir = `node_modules/${name}`) => ({
  [`${dir}/package.json`]: { name, version: '1.0.0', main },
  [`${dir}/${main}`]: source,
})
const pkgs = (...names) => Object.assign({}, ...names.map((name) => pkg(name)))

// The files a --metro bundle attributes to the bundler's own run, and to the app, sorted.
const toolchainOf = (bundle) => bundle.reason['bundle:metro:build'].toSorted()
const appFilesOf = (bundle) => bundle.reason['bundle:metro'].toSorted()

// The conditions Node's edges of what the configs reach are keyed by, and Metro's where Node resolves them apart.
const NODE_REQUIRE = 'require, node, node-addons, module-sync'
const NODE_IMPORT = 'node, import, module-sync, node-addons'
const METRO_APART = 'react-native (mainFields: react-native, browser, main)'

// --- Resolution ---

test('buildBundle --mainFields resolves entry fields, browser redirects, and empty stubs (flat edges)', async (t) => {
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] })
  t.assert.ok(bundle.sources.has('node_modules/entryfields/rn.js'), 'its react-native entry')
  t.assert.ok(bundle.sources.has('node_modules/exportswins/def.js'), 'its exports\' default over its browser field, with no react-native condition')
  // The browser map's redirect; a file and a package it disables, the synthetic empty module.
  t.assert.deepStrictEqual(edgesOf(bundle, 'node_modules/redir/index.js'), {
    './node-only.js': 'node_modules/redir/browser-only.js',
    './gone.js': EMPTY_MODULE,
    leftpad: EMPTY_MODULE,
  })
  // Carried as a real, empty CJS file, whose bytes can be attested.
  t.assert.equal(bundle.sources.get(EMPTY_MODULE), '')
  t.assert.equal(bundle.formats.get(EMPTY_MODULE), 'commonjs')
})

// That each of `cases`, a build's options, gives the `expected` targets.
const resolves = (t, entries, targetsOf, cases) => Promise.all(cases.map(async ([options, expected]) => {
  const bundle = await buildBundle({ cwd: fieldsFixture, entries, ...options })
  t.assert.deepStrictEqual(targetsOf(bundle), expected, JSON.stringify(options))
}))

test('buildBundle asserts Node conditions only resolving as Node: --mainFields/--metro never take a node-first export', async (t) => {
  // nodefirst's `exports` (and its `#target` import, from internal.js) list `node` first, uuid's
  // shape: Node's resolution takes it whatever --conditions adds, as Node itself would.
  const entry = 'src/entry-node-first.js'
  const targets = (bundle) => [importTarget(bundle, entry, 'nodefirst'), importTarget(bundle, 'node_modules/nodefirst/internal.js', '#target')]
  const file = (name) => `node_modules/nodefirst/${name}.js`
  await resolves(t, [entry], targets, [
    [{}, [file('node'), file('node')]],
    [{ conditions: ['browser'] }, [file('node'), file('node')]],
    // A bundler's resolution asserts import/require, default and the extras, as esbuild, webpack and Metro do.
    [{ mainFields: ['main'] }, [file('default'), file('default')]],
    [{ mainFields: ['browser', 'module', 'main'], conditions: ['browser'] }, [file('browser'), file('default')]],
    [{ metro: true, platforms: ['ios', 'android'] }, [file('rn'), file('rn')]],
    [{ metro: true, platforms: ['ios', 'web'] }, [{ ios: file('rn'), web: file('browser') }, file('rn')]],
  ])
})

test('buildBundle asserts `module` under --mainFields alone, as esbuild and webpack do', async (t) => {
  // modulecond's `exports` lists the bundler-only `module` condition first: esbuild and webpack
  // take it from an import and a require() alike, Node and Metro never do.
  const entries = ['src/entry-module-cond.js', 'src/entry-module-cond.cjs']
  const byKind = ['node_modules/modulecond/import.js', 'node_modules/modulecond/require.js']
  const module = ['node_modules/modulecond/module.js', 'node_modules/modulecond/module.js']
  await resolves(t, entries, (bundle) => entries.map((entry) => importTarget(bundle, entry, 'modulecond')), [
    [{}, byKind],
    [{ conditions: ['browser'] }, byKind],
    [{ mainFields: ['main'] }, module],
    [{ mainFields: ['browser', 'module', 'main'], conditions: ['browser'] }, module],
    [{ mainFields: ['main'], conditions: ['module'] }, module],
    [{ metro: true, platforms: ['ios', 'web'] }, byKind],
  ])
})

test('buildBundle --metro bundles every platform at once: union files, an edge unflattened where they diverge alone', async (t) => {
  await Promise.all([
    [['ios', 'android'], { android: 'src/Button.android.js', ios: 'src/Button.ios.js' }],
    // web has no Button.web.js and takes no .native one, so it resolves the base file.
    [['ios', 'web'], { ios: 'src/Button.ios.js', web: 'src/Button.js' }],
    [['ios'], 'src/Button.ios.js'],
  ].map(async ([platforms, button]) => {
    const bundle = await metroBundle(fieldsFixture, { entries: ['src/entry.js'], platforms })
    t.assert.deepStrictEqual(importTarget(bundle, 'src/entry.js', './Button'), button)
    t.assert.deepStrictEqual(pathsOf(bundle).filter((file) => file.startsWith('src/Button')), Object.values(typeof button === 'string' ? [button] : button).toSorted())
    // One they agree on stays flat. (--metro asserts react-native, so exports wins.)
    t.assert.equal(importTarget(bundle, 'src/entry.js', 'exportswins'), 'node_modules/exportswins/rn.js')
  }))
})

test('buildBundle --metro applies Metro package-entry browser semantics END TO END', async (t) => {
  // Without `metro` threaded to the field resolver, streampkg resolves to stream.js and entryfalse is emptied.
  const entry = 'src/entry-browser-quirks.js'
  const bundle = await metroBundle(fieldsFixture, { entries: [entry], platforms: ['ios', 'android'] })
  // A bare browser-map key redirects the package's entry; a `false` on the entry keeps its main.
  t.assert.deepStrictEqual(edgesOf(bundle, entry), { streampkg: 'node_modules/streampkg/vendor/sb.js', entryfalse: 'node_modules/entryfalse/fe.js' })
  t.assert.deepStrictEqual(pathsOf(bundle), ['node_modules/entryfalse/fe.js', 'node_modules/streampkg/vendor/sb.js', entry])
})

cliTest('CLI: bundle --metro --platforms (repeated, or a comma list) writes a bundle and lockfile that agree on the platform map, whose code no run executes', withCopy(fieldsFixture, async (t, tmp) => {
  const { bundle } = await runBundle(t, tmp, ['--metro', '--platforms=ios', '--platforms=ios,android', '--lockfile=stasis.lock.json', 'src/entry.js'])
  const button = new Map([['android', 'src/Button.android.js'], ['ios', 'src/Button.ios.js']])
  for (const { imports } of [bundle, readLockfile(join(tmp, 'stasis.lock.json'))]) t.assert.deepStrictEqual(imports.get('*').get('src/entry.js').get('./Button'), button)
  // Its code is Metro's to build, so a load fails closed at the entry, and there alone: held to the lockfile
  // (--lock=frozen), the edges' Maps are compared by what they hold.
  const load = async (lock) => {
    const { status, stderr } = await runCli(['run', `--lock=${lock}`, '--bundle=load', '--bundle-file=out.br', 'src/entry.js'], { cwd: tmp })
    t.assert.notEqual(status, 0, lock)
    t.assert.match(stderr, /cannot execute '.*src\/entry\.js': the bundle carries it as 'generic-javascript', for Metro/, lock)
    t.assert.doesNotMatch(stderr, /ERR_ASSERTION|mismatches the lockfile/, lock)
  }
  await load('frozen')
  rmSync(join(tmp, 'stasis.lock.json')) // which --lock=none refuses beside the project
  await load('none')
}))

test('diff compares a --metro bundle\'s per-platform edges platform by platform, and extract unpacks each variant', withTmp(async (t, tmp) => {
  const build = async (name, platforms) => {
    await bundleHere(['--metro', `--platforms=${platforms}`, `--output=${join(tmp, name)}`, 'src/entry.js'], fieldsFixture)
    return join(tmp, name)
  }
  const iosAndroid = await build('ios-android.br', 'ios,android')
  const diffed = (right) => diffCommand({ left: iosAndroid, right, stat: true, imports: true, out: { write() {} } })
  const { diff } = diffed(await build('ios-web.br', 'ios,web'))
  const change = diff.imports.changed.find((c) => c.parent === 'src/entry.js' && c.specifier === './Button')
  t.assert.deepStrictEqual(new Set(change.from), new Set(['src/Button.android.js (android)', 'src/Button.ios.js (ios)']))
  t.assert.deepStrictEqual(new Set(change.to), new Set(['src/Button.ios.js (ios)', 'src/Button.js (web)']))
  t.assert.equal(diffed(await build('copy.br', 'ios,android')).differences, false, 'none against a copy')

  const dir = join(tmp, 'extracted')
  extractCommand({ bundleFile: iosAndroid, output: dir, lock: 'add' })
  t.assert.ok(existsSync(join(dir, 'src', 'Button.ios.js')) && existsSync(join(dir, 'src', 'Button.android.js')))
  t.assert.deepStrictEqual(readJson(join(dir, 'stasis.lock.json')).imports['*']['src/entry.js']['./Button'], { android: 'src/Button.android.js', ios: 'src/Button.ios.js' })
}))

test('the CLI refuses --metro without --platforms, a non-JS entry, and what it can\'t be combined with; a bad platform name; and no --mainFields', async (t) => {
  for (const [args, message] of [
    [['--metro', 'src/entry.js'], /--metro requires --platforms/],
    [['--platforms=ios', 'src/entry.js'], /--platforms is only valid with --metro/],
    [['--metro', '--platforms=ios', '--conditions=x', 'src/entry.js'], /--conditions can't be combined with --metro/],
    [['--metro', '--platforms=ios', '--mainFields=browser', 'src/entry.js'], /--mainFields can't be combined with --metro/],
    [['--metro', '--platforms=ios', 'a.sol'], /--metro is only valid for JS bundles/],
    [['--babel', '--mainFields=main', 'src/entry.js'], /--babel is only valid with --metro/],
    [['--mainFields=browser', 'a.sol'], /--mainFields is only valid for JS bundles/],
    [['--mainFields=', 'src/entry.js'], /--mainFields must list at least one field/],
    // A platform's name becomes an edge's key: a parse refuses one with `/`, and reserves `*`.
    [['--metro', '--platforms=ios,x/y', 'src/entry.js'], /invalid --platforms value 'x\/y'/],
    [['--metro', '--platforms=*', 'src/entry.js'], /invalid --platforms value '\*'/],
  ]) t.assert.throws(() => planOf(args, fieldsFixture), message, args.join(' '))
  await t.assert.rejects(metroBundle(fieldsFixture, { entries: ['src/entry.js'], platforms: ['ios', 'x/y'] }), /invalid platform 'x\/y'/)
})

cliTest('--mainFields/--metro take --scope, else the cwd\'s stasis.config.json scope, and refuse all but full (the field resolver builds no other)', withCopy(fieldsFixture, async (t, tmp) => {
  const options = { cwd: tmp, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] }
  await failBundle(t, tmp, ['--scope=node_modules', '--mainFields=browser', 'src/entry.js'], /--scope=node_modules is not supported with --mainFields or --metro/)
  await t.assert.rejects(buildBundle({ ...options, scope: 'node_modules' }), /^Error: buildBundle: --scope=node_modules is not supported with --mainFields or --metro/)

  writeJson(join(tmp, 'stasis.config.json'), { scope: 'node_modules' })
  const metro = ['--metro', '--platforms=ios,android', 'src/entry.js']
  await failBundle(t, tmp, metro, /stasis\.config\.json sets scope "node_modules", which --mainFields and --metro don't support; pass --scope=full$/m)
  await t.assert.rejects(buildBundle(options), /^Error: buildBundle: stasis\.config\.json sets scope "node_modules"/)

  // --scope=full overrides the config's.
  t.assert.deepStrictEqual((await runBundle(t, tmp, ['--scope=full', ...metro])).bundle.config, { scope: 'full' })
  t.assert.deepStrictEqual((await buildBundle({ ...options, scope: 'full' })).config, { scope: 'full' })
}))

cliTest('CLI: bundle --mainFields --lockfile attests the resolved edges, empty stubs among them, and a load serves them from the bundle', withCopy(fieldsFixture, async (t, tmp) => {
  await runBundle(t, tmp, ['--mainFields=react-native,browser,main', '--lockfile=out.lock.json', 'src/entry.js'])
  const lock = readJson(join(tmp, 'out.lock.json'))
  t.assert.deepStrictEqual(lock.imports['*']['node_modules/redir/index.js'], {
    './gone.js': EMPTY_MODULE,
    './node-only.js': 'node_modules/redir/browser-only.js',
    leftpad: EMPTY_MODULE,
  })
  t.assert.ok(lock.sources['.'].files[EMPTY_MODULE], 'the empty module\'s integrity')
  // Not from disk: without the file redirected away, and `leftpad` was never installed.
  rmSync(join(tmp, 'node_modules', 'redir', 'node-only.js'))
  t.assert.equal(await stasisRun(t, tmp, ['--lock=none', '--bundle=load', '--bundle-file=out.br', 'src/entry.js']), 'ok\n')
}))

test('buildBundle --metro refuses a specifier one platform resolves within the root and another outside it', withTmp(async (t, tmp) => {
  // ./dep is dep.ios.js on iOS, and on Android dep.android.js, linked out of the root: leaving that
  // out alone would have the edge collapse to dep.ios.js, served to Android too.
  const cwd = join(tmp, 'app')
  jsProject(cwd, { 'index.js': "require('./dep')\n", 'dep.ios.js': 'module.exports = "inside"\n' }, APP)
  writeTree(tmp, { 'outside/dep.js': 'module.exports = "outside"\n' })
  writeTree(cwd, { 'dep.android.js': { symlink: join(tmp, 'outside', 'dep.js') } })
  await t.assert.rejects(
    metroBundle(cwd, { platforms: ['ios', 'android'] }),
    /\.\/dep from index\.js resolves within the project root in one context and outside it, at .*dep\.js, in another/,
  )
  // Each alone has nothing to split.
  t.assert.equal(importTarget(await metroBundle(cwd), 'index.js', './dep'), 'dep.ios.js')
  t.assert.equal((await metroBundle(cwd, { platforms: ['android'] })).imports.get('*')?.get('index.js'), undefined)
}))

cliTest('--mainFields never carries a node_modules symlink whose target escapes the project root', withTmp(async (t, tmp) => {
  const cwd = join(tmp, 'app')
  const evil = join(tmp, 'outside', 'evil.js')
  writeTree(tmp, { 'outside/evil.js': 'module.exports = "external"\n' })
  jsProject(cwd, {
    'app.js': "require('extdep')\n",
    'app.mjs': "import 'extdep'\n",
    'node_modules/extdep/package.json': { name: 'extdep', version: '1.0.0', main: './index.js' },
  }, APP)
  writeTree(cwd, { 'node_modules/extdep/index.js': { symlink: evil } })
  // Past a require(), it is a miss load can catch, as an unresolved one is: left out, and named.
  const fields = '--mainFields=browser,main'
  const { bundle, stderr } = await runBundle(t, cwd, [fields, 'app.js'])
  t.assert.match(stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \. \(mainFields\); they will fall through at load time:\n {2}require extdep from app\.js \(at .*evil\.js\)/)
  t.assert.deepStrictEqual(pathsOf(bundle), ['app.js'])
  t.assert.equal(bundle.imports.get('*')?.get('app.js'), undefined, 'no edge to the file left out')
  // Linked eagerly, it is refused.
  await failBundle(t, cwd, [fields, 'app.mjs'], /Bundle would reach a file outside the project root: .*evil\.js/)
  // An entry is taken as spelled, so one linked out of the root passes the textual check and is
  // refused by its real path.
  writeTree(cwd, { 'linked.js': { symlink: evil } })
  await failBundle(t, cwd, [fields, 'linked.js'], /Refusing to follow symlink escaping bundle root: linked\.js -> .*evil\.js/)
}))

test('--mainFields bundles a dependency whose main is a directory or a broken path (no silent hole)', withTmp(async (t, tmp) => {
  // Node's LOAD_AS_DIRECTORY: main "./inner/" -> inner/index.js, and a main pointing at a
  // missing file falls back to the package index.
  jsProject(tmp, {
    'app.js': "require('./local')\nrequire('barebad')\n",
    'local/package.json': { main: './inner/' },
    'local/inner/index.js': "module.exports = 'local'\n",
    'node_modules/barebad/package.json': { name: 'barebad', version: '1.0.0', main: './build/index.js' },
    'node_modules/barebad/index.js': "module.exports = 'barebad'\n",
  }, APP)
  const bundle = await buildBundle({ cwd: tmp, entries: ['app.js'], mainFields: ['browser', 'main'] })
  t.assert.deepStrictEqual(pathsOf(bundle), ['app.js', 'local/inner/index.js', 'node_modules/barebad/index.js'])
}))

test('--mainFields fails closed when a real reached file occupies the reserved empty-module path', withTmp(async (t, tmp) => {
  // The empty module a `false` redirect resolves to would clobber the real bytes there.
  jsProject(tmp, {
    [EMPTY_MODULE]: "module.exports = 'REAL'\n",
    'app.js': "require('./.stasis/empty-module.js')\nrequire('leftpad')\n",
  }, { ...APP, browser: { leftpad: false } })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['app.js'], mainFields: ['browser', 'main'] }), /reserved empty-module path/)
}))

test('--mainFields fails closed on a malformed package.json (does not resolve past it)', withTmp(async (t, tmp) => {
  // As Node throws ERR_INVALID_PACKAGE_CONFIG, rather than falling back to index.js.
  jsProject(tmp, {
    'app.js': "require('broken')\n",
    'node_modules/broken/package.json': '{ not valid json',
    'node_modules/broken/index.js': "module.exports = 'broken'\n",
  }, APP)
  await t.assert.rejects(bundleHere(['--mainFields=browser,main', '--output=out.br', 'app.js'], tmp), /Invalid package\.json/)
  t.assert.ok(!existsSync(join(tmp, 'out.br')))
}))

test('buildBundle --metro resolves a dep whose entry points at a .d.ts to the real .js sibling', withTmp(async (t, tmp) => {
  // A declaration is erased at runtime, so no resolver lands on one: it probes the declaration-free stem.
  jsProject(tmp, {
    'index.js': "import 'react-native-typed'\nconsole.log('ok')\n",
    'node_modules/react-native-typed/package.json': { name: 'react-native-typed', version: '1.0.0', main: 'dist/index.d.ts', 'react-native': 'dist/index.d.ts' },
    'node_modules/react-native-typed/dist/index.d.ts': 'export declare const x: number\n',
    'node_modules/react-native-typed/dist/index.js': "module.exports = 'typed'\n",
  }, APP)
  t.assert.deepStrictEqual(pathsOf(await metroBundle(tmp)), ['index.js', 'node_modules/react-native-typed/dist/index.js'])
}))

// pnpm's isolated layout: a top-level dependency is a link into node_modules/.pnpm/<id>/node_modules/<name>,
// beside links to its own dependencies (dep's sib), which a file of it finds only from where it really lies.
const PNPM_DEP = 'node_modules/.pnpm/dep@1.0.0/node_modules/dep'
const PNPM_SIB = 'node_modules/.pnpm/sib@2.0.0/node_modules/sib'

const writePnpmLayout = (dir, files) => {
  writeTree(dir, {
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
    ...files,
  })
  writeTree(dir, {
    'node_modules/dep': { symlink: '.pnpm/dep@1.0.0/node_modules/dep' },
    'node_modules/.pnpm/dep@1.0.0/node_modules/sib': { symlink: '../../sib@2.0.0/node_modules/sib' },
  })
}

test('--mainFields and --metro resolve a pnpm-linked dependency by its real path, as Node does, warning of none unresolved', withTmp(async (t, tmp) => {
  const cwd = realpathSync(tmp)
  writePnpmLayout(cwd)
  const { result: [node, fields, metro], warnings } = await captureWarningsAsync(() => Promise.all([
    {},
    { mainFields: ['browser', 'module', 'main'], conditions: ['browser'] },
    { metro: true, platforms: ['ios', 'android'] },
  ].map((options) => buildBundle({ cwd, entries: ['src/index.js'], ...options }))))
  t.assert.doesNotMatch(warnings.join('\n'), /unresolved/u)
  // Every mode keys the packages where they really lie, so the bundles line up.
  for (const bundle of [node, fields, metro]) {
    t.assert.deepStrictEqual([...bundle.modules.keys()].filter((dir) => dir !== '.').toSorted(), [PNPM_DEP, PNPM_SIB])
  }
  t.assert.equal(importTarget(node, `${PNPM_DEP}/common.js`, 'sib'), `${PNPM_SIB}/index.js`)

  t.assert.deepStrictEqual(edgesOf(fields, 'src/index.js'), { dep: `${PNPM_DEP}/browser.js`, 'dep/platform': `${PNPM_DEP}/platform.js` })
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
  t.assert.ok(!pathsOf(metro).some((file) => file.startsWith('node_modules/dep/')), 'nothing by the link\'s path')
}))

test('--mainFields and --metro build from a cwd named through a link', withTmp(async (t, tmp) => {
  // The resolved files arrive by their real path, below the root the link names; the entries as
  // spelled, relative or absolute through the link.
  const real = join(realpathSync(tmp), 'real')
  writePnpmLayout(real, { 'src/index.js': "require('./local')\nrequire('dep')\n", 'src/local.js': "module.exports = 'local'\n" })
  const cwd = join(tmp, 'link')
  symlinkSync(real, cwd)
  const builds = await Promise.all([
    { entries: ['src/index.js'], mainFields: ['browser', 'main'] },
    { entries: [join(cwd, 'src', 'index.js')], mainFields: ['browser', 'main'] },
    { entries: ['src/index.js'], metro: true, platforms: ['ios', 'android'] },
  ].map((options) => buildBundle({ cwd, ...options })))
  for (const bundle of builds) {
    t.assert.deepStrictEqual([...bundle.entries], ['src/index.js'])
    t.assert.deepStrictEqual(edgesOf(bundle, 'src/index.js'), { './local': 'src/local.js', dep: `${PNPM_DEP}/browser.js` })
    t.assert.ok(bundle.sources.has(`${PNPM_SIB}/index.js`), 'dep\'s sib')
  }
}))

// --- Native modules in a --metro bundle ---
//
// A bundled React Native dependency's native build inputs, its podspec and what lies under ios/ and
// android/, are read by CocoaPods/Xcode and Gradle, never by Metro, so no JS graph reaches them:
// --metro carries them for the packages it bundles, to drive or attest the native build.

const BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe])
const BINARY_PLIST = Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])])
const LEFT_OUT = undefined

// The files of a native dependency, and of React Native's core: each one's content, and the format a
// --metro bundle carries it in, native source being code by its language.
const RN_NATIVE = {
  'package.json': [{ name: 'rn-native', version: '3.1.0', main: 'index.js' }, 'json'],
  'index.js': ["module.exports = 'rn-native'\n", 'generic-javascript'], // the graph's: Metro's code
  'RNThing.podspec': ['Pod::Spec.new { |s| s.name = "RNThing" }\n', 'podspec'],
  'Extra.podspec.json': [{ name: 'Extra', version: '1.0.0' }, 'json'],
  'ios/RNThing.h': ['#import <React/RCTBridgeModule.h>\n', 'c-header'],
  'ios/RNThing.mm': ['@implementation RNThing @end\n', 'objcpp'],
  'ios/RNThing.swift': ['import Foundation\nclass RNThing {}\n', 'swift'],
  'ios/RNThing-Info.plist': ['<?xml version="1.0"?>\n<plist><dict/></plist>\n', 'xml'],
  'ios/Main.storyboard': ['<?xml version="1.0"?>\n<document/>\n', 'xml'],
  'ios/PrivacyInfo.xcprivacy': ['<dict/>\n', 'xml'],
  'ios/util.c': ['int rn_util(void) { return 0; }\n', 'c'],
  'ios/gen_headers.py': ['print(1)\n', 'python'],
  'ios/Podfile': ["pod 'RNThing', :path => '.'\n", 'podfile'],
  'ios/Podfile.lock': ['PODS:\n  - RNThing (3.1.0)\n', 'podfile-lock'],
  'ios/logo.png': [BINARY, 'resource:base64'],
  'android/build.gradle': ['apply plugin: "com.android.library"\n', 'gradle'],
  'android/src/main/AndroidManifest.xml': ['<manifest/>\n', 'xml'],
  // JS under ios/ is no native source, and a *.env file is never carried unasked.
  'ios/helper.js': ['export default 0\n', LEFT_OUT],
  'ios/config.env': ['API_URL=https://example.com\n', LEFT_OUT],
  // A binary plist is no XML: carried only by --resources=plist.
  'ios/Binary.plist': [BINARY_PLIST, LEFT_OUT],
  // Build output and prebuilt binaries: an *.xcframework whole, its text Info.plist too, and an Apple
  // per-arch slice directory outside one, whatever the platform, by its older SDK name too.
  'android/build/generated.o': ['BUILD OUTPUT', LEFT_OUT],
  'android/src/main/jniLibs/arm64-v8a/librnthing.so': ['ELF\0\xff', LEFT_OUT],
  'ios/RNThing.xcframework/Info.plist': ['<plist/>\n', LEFT_OUT],
  'ios/RNThing.xcframework/ios-arm64/RNThing.a': ['!<arch>\0\xff', LEFT_OUT],
  'ios/ios-arm64_x86_64-simulator/Slice.h': ['// prebuilt slice header\n', LEFT_OUT],
  'ios/tvos-arm64_x86_64-simulator/Slice.h': ['// tvos prebuilt slice\n', LEFT_OUT],
  'ios/appletvsimulator-x86_64/Slice.h': ['// legacy-named slice\n', LEFT_OUT],
  // What no build reads: docs, documentation.js's config, sidecars of the JS and of the compiler, an Xcode project.
  'ios/README.md': ['# doc\n', LEFT_OUT],
  'ios/documentation.yml': ['toc:\n  - name: Thing\n', LEFT_OUT],
  'ios/install.bat': ['@echo off\n', LEFT_OUT],
  'ios/RNThing.js.map': ['{"version":3}\n', LEFT_OUT],
  'ios/RNThing.js.flow': ['declare module.exports: any\n', LEFT_OUT],
  'ios/RNThing.swiftdoc': ['SWIFTDOC\0\xff', LEFT_OUT],
  'ios/RNThing.xcodeproj/project.pbxproj': ['// pbxproj\n', LEFT_OUT],
  'ios/RNThing.xcodeproj/project.xcworkspace/contents.xcworkspacedata': ['<Workspace/>\n', LEFT_OUT],
}

// Core is walked whole, its podspecs and native source lying all over it.
const RN_CORE = {
  'package.json': [{ name: 'react-native', version: '0.76.0', main: 'index.js' }, 'json'], // its podspecs parse it
  'index.js': ["module.exports = 'react-native'\n", 'generic-javascript'],
  'third-party-podspecs/DoubleConversion.podspec': ["Pod::Spec.new { |s| s.name = 'DoubleConversion' }\n", 'podspec'],
  'Libraries/FBLazyVector/FBLazyVector.podspec': ["Pod::Spec.new { |s| s.name = 'FBLazyVector' }\n", 'podspec'],
  'sdks/hermes-engine/hermes-engine.podspec': ['require_relative "./hermes-utils.rb"\nPod::Spec.new { |s| s.name = "hermes-engine" }\n', 'podspec'],
  'sdks/hermes-engine/hermes-utils.rb': ['def hermes_tag; "x"; end\n', 'ruby'],
  'sdks/hermes-engine/utils/replace_hermes_version.js': ['module.exports = () => {}\n', 'commonjs'], // named: a .js the native build runs
  'sdks/.hermesversion': ['hermes-2024-01-01\n', 'resource'],
  'scripts/react_native_pods.rb': ['def use_react_native!; end\n', 'ruby'],
  'React/RCTBridge.m': ['@implementation RCTBridge @end\n', 'objc'],
  'React/Base/RCTBridgeModule.h': ['#import <Foundation/Foundation.h>\n@protocol RCTBridgeModule\n@end\n', 'c-header'],
  'ReactCommon/yoga/yoga/Yoga.cpp': ['// yoga\n', 'cpp'],
  'ReactCommon/yoga/CMakeLists.txt': ['cmake_minimum_required(VERSION 3.13)\n', 'cmake'],
  'sdks/hermesc/osx-bin/hermesc': [Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe]), LEFT_OUT], // prebuilt
}

const writeRnProject = (dir) => {
  jsProject(dir, { 'index.js': "import 'rn-native'\nimport 'js-only'\nimport 'react-native'\nconsole.log('ok')\n", ...pkg('js-only') }, APP)
  for (const [name, files] of [['rn-native', RN_NATIVE], ['react-native', RN_CORE]]) {
    writeTree(join(dir, 'node_modules', name), Object.fromEntries(Object.entries(files).map(([file, [content]]) => [file, content])))
  }
}

const carriedOf = (files) => Object.fromEntries(Object.entries(files).filter(([, [, format]]) => format !== LEFT_OUT).map(([file, [, format]]) => [file, format]))

// The formats of the files `bundle` carries of the package `name`, by their paths in it.
const formatsIn = (bundle, name) => Object.fromEntries(Object.keys(bundle.modules.get(`node_modules/${name}`).files).map((file) => [file, bundle.formats.get(`node_modules/${name}/${file}`)]))

cliTest('CLI: bundle --metro carries a bundled native dep\'s ios/android sources + podspec, skipping code + build output, and its lockfile attests them', withTmp(async (t, tmp) => {
  writeRnProject(tmp)
  const { bundle } = await runBundle(t, tmp, ['--metro', '--platforms=ios,android', '--lockfile=out.lock.json', 'index.js'])
  t.assert.deepStrictEqual(formatsIn(bundle, 'rn-native'), carriedOf(RN_NATIVE))
  t.assert.deepStrictEqual(formatsIn(bundle, 'react-native'), carriedOf(RN_CORE))
  t.assert.deepStrictEqual(formatsIn(bundle, 'js-only'), { 'index.js': 'generic-javascript' })
  t.assert.deepStrictEqual(Buffer.from(bundle.sources.get('node_modules/rn-native/ios/logo.png'), 'base64'), BINARY)

  const lock = readLockfile(join(tmp, 'out.lock.json'))
  t.assert.deepStrictEqual(formatsIn(lock, 'rn-native'), carriedOf(RN_NATIVE))
  for (const [file, integrity] of Object.entries(lock.modules.get('node_modules/rn-native').files)) t.assert.ok(integrity.startsWith('sha512-'), file)
}))

test('buildBundle --metro --resources plist carries a BINARY plist as base64 (opt-in)', withTmp(async (t, tmp) => {
  writeRnProject(tmp)
  const bundle = await metroBundle(tmp, { resources: ['plist'] })
  // A text plist stays code.
  t.assert.deepStrictEqual(formatsIn(bundle, 'rn-native'), { ...carriedOf(RN_NATIVE), 'ios/Binary.plist': 'resource:base64' })
  t.assert.deepStrictEqual(Buffer.from(bundle.sources.get('node_modules/rn-native/ios/Binary.plist'), 'base64'), BINARY_PLIST)
}))

test('buildBundle --mainFields (no --metro) does NOT pull native ios/android sources', withTmp(async (t, tmp) => {
  writeRnProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['react-native', 'browser', 'main'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/rn-native').files), ['index.js'])
}))

// The files of a package at `dir` shipping native code: a podspec and an ios/ source.
const nativePkg = (name, dir = `node_modules/${name}`) => ({
  ...pkg(name, 'index.js', 'module.exports = 1\n', dir),
  [`${dir}/${basename(dir)}.podspec`]: 'Pod::Spec.new {}\n',
  [`${dir}/ios/Thing.m`]: '// objc\n',
})

test('buildBundle --metro carries a native package\'s inputs outside ios/ and android/, as the Metro plugin does', withTmp(async (t, tmp) => {
  // A podspec compiling shared C++ from cpp/ (a JSI module's layout) needs it in the bundle.
  jsProject(tmp, {
    'index.js': "require('rn-jsi')\n",
    ...nativePkg('rn-jsi'),
    'node_modules/rn-jsi/cpp/Jsi.cpp': '// shared\n',
    'node_modules/rn-jsi/cpp/CMakeLists.txt': 'add_library(jsi)\n',
    'node_modules/rn-jsi/src/index.ts': 'export {}\n',
  }, APP)
  const bundle = await metroBundle(tmp, { platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/rn-jsi').files).toSorted(),
    ['cpp/CMakeLists.txt', 'cpp/Jsi.cpp', 'index.js', 'ios/Thing.m', 'package.json', 'rn-jsi.podspec'])
  t.assert.equal(bundle.formats.get('node_modules/rn-jsi/cpp/Jsi.cpp'), 'cpp')
}))

test('buildBundle --metro carries the native packages the app\'s package.json lists, imported or not, as React Native links them', withTmp(async (t, tmp) => {
  // `react-native config` links each dependency, peerDependency and devDependency that ships native
  // code, whether JS imports it or not; the static build reads the same list, running nothing.
  const app = join(tmp, 'app')
  jsProject(app, {
    'index.js': 'module.exports = 0\n',
    ...Object.assign({}, ...['native-dep', '@scope/native-scoped', 'native-peer', 'native-dev', 'native-unlisted'].map((name) => nativePkg(name))),
    'node_modules/js-only/package.json': { name: 'js-only', version: '1.0.0' },
  }, {
    ...APP,
    dependencies: { 'native-dep': '1.0.0', '@scope/native-scoped': '1.0.0', 'js-only': '1.0.0', 'native-hoisted': '1.0.0', '../escape': '1.0.0' },
    peerDependencies: { 'native-peer': '1.0.0' },
    devDependencies: { 'native-dev': '1.0.0' },
  })
  // Hoisted above the root: passed over, as the Metro plugin passes over a dep outside it.
  writeTree(tmp, { ...nativePkg('native-hoisted'), ...nativePkg('escape', 'escape') })
  const bundle = await metroBundle(app, { platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(),
    ['.', 'node_modules/@scope/native-scoped', 'node_modules/native-dep', 'node_modules/native-dev', 'node_modules/native-peer'])
  // Only its native inputs: no JS imports it.
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/native-dep').files).toSorted(), ['ios/Thing.m', 'native-dep.podspec', 'package.json'])
}))

test('buildBundle --metro does not native-capture a package reached only for an asset', withTmp(async (t, tmp) => {
  // Importing an asset links no native module.
  jsProject(tmp, {
    'index.js': "import logo from 'asset-pkg/logo.png'\nexport const app = logo\n",
    'node_modules/asset-pkg/package.json': { name: 'asset-pkg', version: '1.0.0' },
    'node_modules/asset-pkg/logo.png': BINARY,
    'node_modules/asset-pkg/ios/Native.m': '// native source\n',
  })
  t.assert.deepStrictEqual(pathsOf(await metroBundle(tmp, { platforms: ['ios', 'android'], resources: ['png'] })), ['index.js', 'node_modules/asset-pkg/logo.png'])
}))

test('--metro carries the native surface of a workspace package linked into node_modules, by its real path', withTmp(async (t, tmp) => {
  // It is a dependency like any installed one, however the import reaches it: rn-lib by its own name,
  // rn-mapped as the name the app's react-native map sends `rn-impl` to (a bare key, which Metro
  // redirects; it takes a relative key's bare target as a path), rn-aliased by the name it's installed
  // under, linked-rel by a relative path, native by a relative path though it's installed under an
  // alias. other is linked nowhere, and the app's own native project is no dependency's.
  const gradlePkg = (name, dir = `packages/${name}`) => ({ ...pkg(name, 'index.js', 'module.exports = 3\n', dir), [`${dir}/android/build.gradle`]: '// gradle\n' })
  jsProject(tmp, {
    'src/index.js': "require('rn-lib')\nrequire('rn-impl')\nrequire('rn-alias')\nrequire('../packages/linked-rel')\nrequire('../packages/native')\nrequire('../packages/other')\n",
    'ios/App.mm': '@implementation App @end\n',
    ...pkg('rn-lib', 'index.js', 'module.exports = 1\n', 'packages/rn-lib'),
    'packages/rn-lib/rn-lib.podspec': 'Pod::Spec.new\n',
    'packages/rn-lib/ios/RnLib.mm': '@implementation RnLib @end\n',
    ...pkg('other', 'index.js', 'module.exports = 2\n', 'packages/other'),
    'packages/other/ios/Other.mm': '@implementation Other @end\n',
    ...gradlePkg('rn-mapped'),
    ...gradlePkg('rn-aliased'),
    ...gradlePkg('linked-rel'),
    ...gradlePkg('real-native', 'packages/native'),
  }, { ...APP, 'react-native': { 'rn-impl': 'rn-mapped' } })
  for (const [link, dir] of [['rn-lib', 'rn-lib'], ['rn-mapped', 'rn-mapped'], ['rn-alias', 'rn-aliased'], ['linked-rel', 'linked-rel'], ['native-alias', 'native']]) {
    writeTree(tmp, { [`node_modules/${link}`]: { symlink: `../packages/${dir}` } })
  }
  const bundle = await metroBundle(tmp, { entries: ['src/index.js'], platforms: ['ios', 'android'] })
  t.assert.equal(importTarget(bundle, 'src/index.js', 'rn-lib'), 'packages/rn-lib/index.js')
  t.assert.equal(importTarget(bundle, 'src/index.js', 'rn-impl'), 'packages/rn-mapped/index.js')
  t.assert.deepStrictEqual(pathsOf(bundle), [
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
  jsProject(tmp, {
    'index.js': "require('rn')\nrequire('@acme/native')\n",
    ...pkg('react-native', 'index.js', 'module.exports = 1\n', 'packages/react-native'),
    'packages/react-native/React/RCTBridge.h': '@interface RCTBridge @end\n',
    ...pkg('@acme/native', 'index.js', 'module.exports = 2\n', 'packages/acme/native'),
    'packages/acme/native/android/build.gradle': '// gradle\n',
  }, APP)
  writeTree(tmp, { 'node_modules/rn': { symlink: '../packages/react-native' }, 'node_modules/@acme': { symlink: '../packages/acme' } })
  const bundle = await metroBundle(tmp, { platforms: ['ios', 'android'] })
  t.assert.ok(bundle.sources.has('packages/react-native/React/RCTBridge.h'), 'react-native\'s whole native tree')
  t.assert.ok(bundle.sources.has('packages/acme/native/android/build.gradle'), '@acme/native\'s native surface')
}))

test('--metro takes a linked package from its linked root, below which its entry has a manifest of its own', withTmp(async (t, tmp) => {
  // rn-dist's main is dist/index.js, beside a named dist/package.json (a package published from its
  // build): the package linked is still rn-dist, whose native surface is at its root.
  jsProject(tmp, {
    'index.js': "require('rn-dist')\n",
    'packages/rn-dist/package.json': { name: 'rn-dist', version: '1.0.0', main: './dist/index.js' },
    ...pkg('rn-dist', 'index.js', 'module.exports = 1\n', 'packages/rn-dist/dist'),
    'packages/rn-dist/android/build.gradle': '// gradle\n',
  }, APP)
  writeTree(tmp, { 'node_modules/rn-dist': { symlink: '../packages/rn-dist' } })
  const bundle = await metroBundle(tmp, { platforms: ['android'] })
  t.assert.equal(importTarget(bundle, 'index.js', 'rn-dist'), 'packages/rn-dist/dist/index.js')
  t.assert.ok(bundle.sources.has('packages/rn-dist/android/build.gradle'), 'rn-dist\'s native surface, at its root')
}))

// --- JSX, TypeScript and Flow ---
//
// .jsx and .tsx are parsed as such by their names, and --metro parses JSX and strips Flow in a .js,
// whose name can't tell, as Metro's Babel does. metro-resolver.test.js covers the same through the
// project's own metro-resolver.

test('stasis bundle --metro bundles a React Native JSX-in-.js entry, as with --jsx, a parse error without either', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import { Component } from './Component.js'\nexport const App = () => <Component />\n",
    'Component.js': "export const Component = () => <View>hi</View>\n",
  })
  await t.assert.rejects(bundleHere(['--output=out.br', 'index.js'], tmp), /JS bundle would be broken at load time/)
  for (const flags of [[], ['--jsx']]) {
    const out = `out${flags.length}.br`
    // eslint-disable-next-line no-await-in-loop -- bundleHere patches console.warn
    await bundleHere(['--metro', '--platforms=ios,android', ...flags, `--output=${out}`, 'index.js'], tmp)
    t.assert.deepStrictEqual(pathsOf(readBundle(join(tmp, out))), ['Component.js', 'index.js'], flags.join(' '))
  }
}))

test('buildBundle --metro carries a .tsx dependency, stored as written, without --jsx', withTmp(async (t, tmp) => {
  // As react-native-safe-area-context's entry is.
  const tsx = "import { inset } from './inset'\nexport const SafeArea = (): unknown => <View>{inset}</View>\n"
  jsProject(tmp, {
    'index.js': "import { SafeArea } from 'tsx-dep'\nexport const App = SafeArea\n",
    'node_modules/tsx-dep/package.json': { name: 'tsx-dep', version: '1.0.0', 'react-native': './src/index.tsx', main: './src/index.tsx' },
    'node_modules/tsx-dep/src/index.tsx': tsx,
    'node_modules/tsx-dep/src/inset.ts': 'export const inset: number = 0\n',
  })
  const { result: bundle, warnings } = await captureWarningsAsync(() => metroBundle(tmp, { platforms: ['ios', 'android'] }))
  t.assert.deepStrictEqual(warnings, [])
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', 'node_modules/tsx-dep/src/index.tsx', 'node_modules/tsx-dep/src/inset.ts'])
  t.assert.equal(bundle.sources.get('node_modules/tsx-dep/src/index.tsx'), tsx)
  t.assert.equal(bundle.formats.get('node_modules/tsx-dep/src/index.tsx'), 'generic-typescript')
}))

test('buildBundle --metro probes an extensionless import in Metro\'s order: .js before .jsx, .jsx before .json, and .tsx, without --jsx', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import a from './a'\nimport b from './b'\nimport { W } from './Widget'\nexport const App = [a, b, W]\n",
    'a.js': 'export default 1\n',
    'a.jsx': 'export default <i />\n',
    'b.jsx': 'export default <i />\n',
    'b.json': '{}\n',
    'Widget.tsx': 'export const W = (): unknown => <b>x</b>\n',
  })
  t.assert.deepStrictEqual(pathsOf(await metroBundle(tmp, { platforms: ['ios', 'android'] })), ['Widget.tsx', 'a.js', 'b.jsx', 'index.js'])
}))

test('buildBundle --metro strips Flow types and parses JSX in .js, with neither flow nor jsx given, in a file marked @flow or not', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "// @flow\nimport { View } from './view.js'\nimport prompt from './prompt.js'\nexport const App = (x: number): mixed => <View>{x}{prompt}</View>\n",
    'view.js': 'export const View = () => <div />\n',
    // react-native-prompt-android 1.0's index.ios.js: Flow types, no pragma.
    'prompt.js': "import { tag } from './tag.js'\nexport default function prompt(\n    title: ?string,\n    callbackOrButtons?: ?((text: string) => void) | Object,\n): void { tag(title) }\n",
    'tag.js': 'export const tag = (x) => x\n',
  })
  t.assert.deepStrictEqual(pathsOf(await metroBundle(tmp, { platforms: ['ios', 'android'] })), ['index.js', 'prompt.js', 'tag.js', 'view.js'])
  // Not under --metro: a parse error.
  await t.assert.rejects(buildBundle({ cwd: tmp, jsx: true, entries: ['prompt.js'] }), /JS bundle would be broken at load time/u)
}))

test('stasis bundle --metro names an un-carryable target by project-relative paths, never the absolute one, and writes nothing', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import addon from './addon.node'\nexport const App = addon\n", 'addon.node': 'binary' })
  await t.assert.rejects(bundleHere(['--metro', '--platforms=ios,android', '--output=out.br', 'index.js'], tmp),
    { message: "JS bundle would be broken at load time (ios):\n  ./addon.node from index.js resolves to addon.node, which a source bundle can't carry" })
  t.assert.ok(!existsSync(join(tmp, 'out.br')))
}))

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
  }, APP)
  const metro = await metroBundle(tmp, { flow: true })
  // A statement written with no specifiers stays an edge, a comment in it whatever.
  t.assert.deepStrictEqual(pathsOf(metro), ['index.js', 'init.js', 'mixed.js', 'side.js', 'view.ts'])
  t.assert.deepStrictEqual(edgesOf(metro, 'index.js'), { './init.js': 'init.js', './mixed.js': 'mixed.js', './side.js': 'side.js', './view.ts': 'view.ts' })
  t.assert.equal(metro.imports.get('*').get('view.ts'), undefined)

  // Node keeps each (but `import type`), as `import {} from`.
  const node = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], flow: true })
  t.assert.deepStrictEqual(pathsOf(node), ['index.js', 'init.js', 'mixed.js', 'side.js', 'ts-more.ts', 'ts-types.ts', 'types.js', 'view.ts'])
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
  }, APP)
  writeAssets(tmp)
  const bundle = await metroBundle(tmp, { platforms: ['ios', 'android'], resources: ['png'] })
  t.assert.deepStrictEqual(pathsOf(bundle), ['comp.jsx', 'data.json', 'index.js', 'lib.cjs', 'logo.png', 'mod.ts', 'util.mjs'])
  t.assert.deepStrictEqual(Object.fromEntries(bundle.formats), {
    'comp.jsx': 'generic-javascript',
    'data.json': 'json',
    'index.js': 'generic-javascript',
    'lib.cjs': 'commonjs',
    'logo.png': 'resource:base64',
    'mod.ts': 'generic-typescript',
    'util.mjs': 'module',
  })
  // --mainFields records each as Node loads it.
  const fields = await buildBundle({ cwd: tmp, entries: ['index.js'], resources: ['png'], mainFields: ['main'] })
  t.assert.equal(fields.formats.get('index.js'), 'module')
  t.assert.equal(fields.formats.get('data.json'), 'json')
}))

// --- --babel: what the project's Babel config changes ---
//
// A React Native project often aliases imports in its babel.config.js (babel-plugin-module-resolver),
// which Metro runs before it resolves: `#local/abc` reaches src/abc.js only through that rewrite.

// A project of `files` with the workspace's node_modules, whose @babel/core and
// babel-plugin-module-resolver (v3) --babel resolves from it.
const babelProject = (dir, files) => {
  jsProject(dir, files, APP)
  writeTree(dir, { 'node_modules': { symlink: repoPath('node_modules') } })
}
const LOCAL_ABC = { 'src/abc.js': 'export default 1\n', 'src/ios/abc.js': 'export default 2\n' }
// `#local` as ./src/ios on iOS and ./src elsewhere, by Metro's caller.
const PLATFORM_ALIASES = {
  ...LOCAL_ABC,
  'index.js': "import x from '#local/abc'\nexport default x\n",
  'babel.config.js': `module.exports = (api) => {
  const platform = api.caller((caller) => caller && caller.platform)
  return { plugins: [['module-resolver', { alias: { '#local': platform === 'ios' ? './src/ios' : './src' } }]] }
}
`,
}

test('buildBundle --metro --babel resolves the Babel config\'s module-resolver aliases per platform, keyed as written', withTmp(async (t, tmp) => {
  babelProject(tmp, PLATFORM_ALIASES)
  const platforms = ['ios', 'android']
  await t.assert.rejects(metroBundle(tmp, { platforms }), /unresolved import #local\/abc from index\.js/)
  const bundle = await metroBundle(tmp, { platforms, babel: true })
  t.assert.deepStrictEqual(pathsOf(bundle), ['babel.config.js', 'index.js', 'src/abc.js', 'src/ios/abc.js'])
  t.assert.deepStrictEqual(importTarget(bundle, 'index.js', '#local/abc'), { android: 'src/abc.js', ios: 'src/ios/abc.js' })
}))

cliTest('CLI: bundle --metro --babel resolves through the Babel config\'s aliases', withTmp(async (t, tmp) => {
  babelProject(tmp, PLATFORM_ALIASES)
  const { bundle } = await runBundle(t, tmp, ['--metro', '--babel', '--platforms=ios', 'index.js'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['babel.config.js', 'index.js', 'src/ios/abc.js'])
}))

test('buildBundle --metro --babel takes every module-resolver instance, in order, one passed as a value too', withTmp(async (t, tmp) => {
  // Both alias `#local`: the first that maps a path wins, as the plugin leaves a path it wrote alone.
  babelProject(tmp, {
    ...LOCAL_ABC,
    'index.js': "import a from '#local/abc'\nimport b from '#other/abc'\nexport default [a, b]\n",
    'babel.config.js': `module.exports = {
  plugins: [
    [require('babel-plugin-module-resolver'), { alias: { '#local': './src' } }],
    ['module-resolver', { alias: { '#local': './src/ios', '#other': './src/ios' } }, 'second'],
  ],
}
`,
  })
  t.assert.deepStrictEqual(edgesOf(await metroBundle(tmp, { babel: true }), 'index.js'), { '#local/abc': 'src/abc.js', '#other/abc': 'src/ios/abc.js' })
}))

test('buildBundle --babel is only valid with --metro, and needs a babel.config.*', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': 'export default 1\n' })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], babel: true }), /^Error: buildBundle: --babel is only valid with --metro$/)
  await t.assert.rejects(metroBundle(tmp, { babel: true }), /^Error: stasis bundle: --babel found no babel\.config\.\(js\|cjs\|mjs\|json\) in /)
}))

test('buildBundle --metro --babel keeps an import listing types alone where the project\'s TypeScript transform keeps it (onlyRemoveTypeImports)', withTmp(async (t, tmp) => {
  // The project's babel.config.js runs Babel's TypeScript transform with `onlyRemoveTypeImports`
  // (here a stand-in under its name), which keeps `import { type A } from './a.ts'` as
  // `import {} from './a.ts'`: a dependency Metro has. Only --babel runs the config to see it.
  babelProject(tmp, {
    'index.ts': "import {type A} from './a.ts'\nexport const n: A = 1\n",
    'a.ts': 'export type A = number\n',
    'aliases.json': '{}',
    'babel.config.js': "module.exports = { overrides: [{ test: /\\.ts$/, plugins: [[() => ({ name: 'transform-typescript', visitor: {} }), { onlyRemoveTypeImports: true }]] }] }\n",
  })
  const kept = await metroBundle(tmp, { entries: ['index.ts'], babel: true })
  t.assert.equal(importTarget(kept, 'index.ts', './a.ts'), 'a.ts')
  t.assert.ok(kept.sources.has('a.ts'))
  // --babel-aliases runs no config: React Native's preset's default, erased.
  const erased = await metroBundle(tmp, { entries: ['index.ts'], babelAliases: 'aliases.json' })
  t.assert.equal(erased.imports.get('*').get('index.ts'), undefined)
  t.assert.ok(!erased.sources.has('a.ts'))
}))

// --- The bundler's own run: the configs, and the toolchain they and Metro load ---
//
// What the Metro plugin's run of the build loads in Node, --metro carries too, as Node loads it,
// attributed to `bundle:metro:build`, apart from the source Metro bundles, `bundle:metro`.

test('buildBundle --metro carries the project\'s Metro and React Native configs, and with --babel(-aliases) its Babel config', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': 'export default 1\n',
    'metro.config.js': 'module.exports = {}\n',
    'react-native.config.js': 'export default {}\n',
    'babel.config.js': "module.exports = { presets: ['module:@react-native/babel-preset'] }\n",
    'aliases.json': '{}',
    // Only those names: not the `.config/metro.*` metro-config also searches, hidden.
    '.config/metro.js': 'module.exports = {}\n',
  }, APP)
  const configs = ['metro.config.js', 'react-native.config.js']

  const bundle = await metroBundle(tmp)
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', ...configs], 'no Babel config without --babel(-aliases)')
  t.assert.equal(bundle.formats.get('metro.config.js'), 'commonjs')
  // A typeless package's .js is what Node detects from its syntax.
  t.assert.equal(bundle.formats.get('react-native.config.js'), 'module')
  t.assert.equal(bundle.formats.get('index.js'), 'generic-javascript', 'the app code Metro builds is generic')
  t.assert.deepStrictEqual({ ...bundle.reason }, { 'bundle:metro:build': configs, 'bundle:metro': ['index.js'] })

  // The Babel config, but not the aliases file itself.
  const aliased = await metroBundle(tmp, { babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual(pathsOf(aliased), ['babel.config.js', 'index.js', ...configs])
  t.assert.equal(aliased.formats.get('babel.config.js'), 'commonjs')

  // A `"type": "module"` project's .js config is an ES module, as Node loads it.
  writeJson(join(tmp, 'package.json'), { ...APP, type: 'module' })
  t.assert.equal((await metroBundle(tmp)).formats.get('metro.config.js'), 'module')

  // Not without --metro.
  t.assert.deepStrictEqual(pathsOf(await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'] })), ['index.js'])
}))

test('buildBundle --metro traces its configs as Node runs them, with all they import, as the bundler\'s', withTmp(async (t, tmp) => {
  const METRO_CONFIG = 'node_modules/@react-native/metro-config/dist/index.js'
  jsProject(tmp, {
    'index.js': "import shared from './shared.js'\nexport default shared\n",
    'shared.js': "module.exports = require('dual')\n",
    'metro.config.js': "const { getDefaultConfig } = require('@react-native/metro-config')\nmodule.exports = { ...getDefaultConfig(__dirname), shared: require('./shared.js') }\n",
    'react-native.config.js': "import project from './rn/project.js'\nexport default { project }\n",
    'rn/project.js': 'export default {}\n',
    'babel.config.js': "module.exports = require('./babel/base.json')\n",
    'babel/base.json': { presets: [] },
    'aliases.json': '{}',
    // A package Metro resolves through `react-native`, Node through `node`.
    'node_modules/dual/package.json': { name: 'dual', version: '1.0.0', exports: { 'react-native': './rn.js', 'node': './node.js', 'default': './rn.js' } },
    'node_modules/dual/node.js': "module.exports = 'node'\n",
    'node_modules/dual/rn.js': "module.exports = 'rn'\n",
    // With an ios/ dir: Node runs it, Metro bundles none of it, so no native walk.
    ...pkg('@react-native/metro-config', 'dist/index.js', "const path = require('node:path')\nexports.getDefaultConfig = (dir) => ({ projectRoot: path.resolve(dir) })\n"),
    'node_modules/@react-native/metro-config/ios/Tool.m': '// native\n',
  }, APP)

  const bundle = await metroBundle(tmp, { babelAliases: 'aliases.json' })
  // What the configs reach, in the format Node loads it in, one the app imports too as well.
  const toolchain = {
    'babel.config.js': 'commonjs',
    'babel/base.json': 'json',
    'metro.config.js': 'commonjs',
    [METRO_CONFIG]: 'commonjs',
    'node_modules/dual/node.js': 'commonjs',
    'react-native.config.js': 'module',
    'rn/project.js': 'module',
    'shared.js': 'commonjs',
  }
  t.assert.deepStrictEqual(Object.fromEntries(bundle.formats), { ...toolchain, 'index.js': 'generic-javascript', 'node_modules/dual/rn.js': 'generic-javascript' })
  t.assert.deepStrictEqual(pathsOf(bundle), [...bundle.formats.keys()].toSorted())
  // Each is the bundler's; a file the app imports too is both.
  t.assert.deepStrictEqual(Object.keys(bundle.reason).toSorted(), ['bundle:metro', 'bundle:metro:build'])
  t.assert.deepStrictEqual(toolchainOf(bundle), Object.keys(toolchain))
  t.assert.deepStrictEqual(appFilesOf(bundle), ['index.js', 'node_modules/dual/rn.js', 'shared.js'])
  // Node's edges under the conditions Node resolves each with, as the Metro plugin's run records them:
  // a require()'s, an import's. Metro's `dual` from shared.js, which Node resolves apart, under Metro's own key.
  t.assert.deepStrictEqual(edgesOf(bundle, 'metro.config.js', NODE_REQUIRE), { '@react-native/metro-config': METRO_CONFIG, './shared.js': 'shared.js' })
  t.assert.deepStrictEqual(edgesOf(bundle, 'react-native.config.js', NODE_IMPORT), { './rn/project.js': 'rn/project.js' })
  t.assert.deepStrictEqual(edgesOf(bundle, 'babel.config.js', NODE_REQUIRE), { './babel/base.json': 'babel/base.json' })
  t.assert.deepStrictEqual(edgesOf(bundle, 'shared.js', NODE_REQUIRE), { dual: 'node_modules/dual/node.js' })
  t.assert.deepStrictEqual(edgesOf(bundle, 'shared.js', METRO_APART), { dual: 'node_modules/dual/rn.js' })
  t.assert.deepStrictEqual([...bundle.imports.get('*').keys()], ['index.js'], 'none of Node\'s under \'*\', nor what Node resolves apart')
}))

test('buildBundle --metro parses no file the toolchain names by require.resolve() as Node code: Metro bundles those, Flow and all', withTmp(async (t, tmp) => {
  // React Native's Metro config require.resolve's InitializeCore for Metro to run first, and js-polyfills its polyfills
  // for Metro to prepend: Flow, which Metro's Babel strips and Node can't parse.
  const INITIALIZE_CORE = 'node_modules/react-native/Libraries/Core/InitializeCore.js'
  const SET_UP_TIMERS = 'node_modules/react-native/Libraries/Core/setUpTimers.js'
  const METRO_CONFIG = 'node_modules/@react-native/metro-config/dist/index.js'
  jsProject(tmp, {
    'index.js': 'export default 1\n',
    'metro.config.js': "const { getDefaultConfig } = require('@react-native/metro-config')\nmodule.exports = getDefaultConfig(__dirname)\n",
    'aliases.json': '{}',
    ...pkg('@react-native/metro-config', 'dist/index.js', [
      "const polyfills = require('@react-native/js-polyfills')",
      "exports.getDefaultConfig = () => ({ serializer: { getModulesRunBeforeMainModule: () => [require.resolve('react-native/Libraries/Core/InitializeCore')], getPolyfills: polyfills } })",
      '',
    ].join('\n')),
    ...pkg('@react-native/js-polyfills', 'index.js', "module.exports = () => [require.resolve('./error-guard.js')]\n"),
    'node_modules/@react-native/js-polyfills/error-guard.js': '// @flow\nconst guard: {} = {}\nglobal.ErrorUtils = guard\n',
    'node_modules/react-native/package.json': { name: 'react-native', version: '0.82.0' },
    [INITIALIZE_CORE]: "'use strict'\nrequire('./setUpTimers')\n",
    [SET_UP_TIMERS]: '// @flow\nconst timers: Array<mixed> = []\nmodule.exports = timers\n',
  }, APP)
  const bundle = await metroBundle(tmp, { babelAliases: 'aliases.json' })
  // Node loads the config and React Native's, not what they name for Metro: none of it scanned or carried as Node's.
  t.assert.equal(bundle.formats.get(METRO_CONFIG), 'commonjs')
  for (const rel of [INITIALIZE_CORE, SET_UP_TIMERS]) t.assert.equal(bundle.sources.has(rel), false, rel)
  t.assert.deepStrictEqual(edgesOf(bundle, METRO_CONFIG, NODE_REQUIRE), { '@react-native/js-polyfills': 'node_modules/@react-native/js-polyfills/index.js' })
  // The polyfill Metro prepends, as Metro's.
  t.assert.equal(bundle.formats.get('node_modules/@react-native/js-polyfills/error-guard.js'), 'generic-javascript')
}))

test('buildBundle --metro keeps Node\'s edges of a file the configs and the app both reach apart from Metro\'s, as the plugin\'s run records them', withTmp(async (t, tmp) => {
  // The run records the package's edges twice: Metro's under '*', Node's (the config's require of
  // it) under Node's conditions. Folded into Metro's where they agree, Node's would be lost.
  const index = 'node_modules/esm-utils/lib/index.js'
  jsProject(tmp, {
    'index.js': "import { a } from 'esm-utils'\nexport default a\n",
    'metro.config.js': "const { a } = require('esm-utils')\nmodule.exports = { a }\n",
    'node_modules/esm-utils/package.json': { name: 'esm-utils', version: '1.0.0', type: 'module', main: 'lib/index.js' },
    [index]: "export * from './array.js'\nexport { b } from './b.js'\n",
    'node_modules/esm-utils/lib/array.js': 'export const a = 1\n',
    'node_modules/esm-utils/lib/b.js': 'export const b = 2\n',
  }, APP)
  const bundle = await metroBundle(tmp, { platforms: ['ios', 'android'] })
  const edges = { './array.js': 'node_modules/esm-utils/lib/array.js', './b.js': 'node_modules/esm-utils/lib/b.js' }
  t.assert.deepStrictEqual(edgesOf(bundle, index), edges, 'Metro\'s')
  t.assert.deepStrictEqual(edgesOf(bundle, index, NODE_IMPORT), edges, 'Node\'s')
  // A file the configs alone reach keys Node's so too, as the run records them.
  t.assert.deepStrictEqual(edgesOf(bundle, 'metro.config.js', NODE_REQUIRE), { 'esm-utils': index })
  t.assert.ok(!bundle.imports.get('*').has('metro.config.js'))
}))

test('buildBundle --metro keeps Metro\'s resolution apart where Node, for the configs, misses an import of a file both reach', withTmp(async (t, tmp) => {
  // Under `*`, Metro's edge would serve Node, which the config catches the miss of, the package's React Native
  // file. A miss in a file the configs alone reach is only warned of.
  const RN_ONLY = 'node_modules/rn-only/rn.js'
  jsProject(tmp, {
    'index.js': "import shared from './shared.js'\nexport default shared\n",
    'shared.js': "let rn = null\ntry { rn = require('rn-only') } catch {}\nmodule.exports = rn\n",
    'metro.config.js': "try { require('rn-only') } catch {}\nmodule.exports = {}\n",
    'node_modules/rn-only/package.json': { name: 'rn-only', version: '1.0.0', exports: { 'react-native': './rn.js' } },
    [RN_ONLY]: "module.exports = 'rn'\n",
  }, APP)
  const bundle = await metroBundle(tmp)
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', 'metro.config.js', RN_ONLY, 'shared.js'])
  t.assert.ok(!bundle.imports.get('*').has('metro.config.js'), 'the config\'s miss is none of the edges')

  writeTree(tmp, { 'metro.config.js': "require('./shared.js')\nmodule.exports = {}\n" })
  const { imports } = await metroBundle(tmp)
  const resolved = [...imports].map(([key, byParent]) => [key, byParent.get('shared.js')?.get('rn-only')]).filter(([, target]) => target !== undefined)
  t.assert.deepStrictEqual(resolved, [[METRO_APART, RN_ONLY]])
}))

test('buildBundle --metro traces the toolchain Metro loads by name, its transform worker and with --babel(-aliases) its Babel transformer and the plugins and presets the Babel config names, as the bundler\'s', withTmp(async (t, tmp) => {
  // Metro requires its worker by `transformerPath`, the worker the Babel transformer by
  // `babelTransformerPath` (React Native's Metro config require.resolve's it): names, which no import
  // of the configs reaches, but the plugin's run loads, with @babel/core, the preset and its plugins.
  const RN_TRANSFORMER = 'node_modules/@react-native/metro-config/node_modules/@react-native/metro-babel-transformer'
  jsProject(tmp, {
    'index.js': 'export default 1\n',
    'aliases.json': '{}',
    ...pkg('metro', 'src/index.js'),
    ...pkg('metro-transform-worker', 'src/index.js', "const babel = require('@babel/core')\nmodule.exports = { babel }\n"),
    ...pkg('@babel/core', 'lib/index.js', "module.exports = require('./config/resolve-targets.js')\n"),
    'node_modules/@babel/core/lib/config/resolve-targets.js': "module.exports = require('@babel/helper-compilation-targets')\n",
    ...pkg('@babel/helper-compilation-targets', 'lib/index.js', 'exports.TargetNames = {}\n'),
    ...pkg('@react-native/metro-config', 'dist/index.js'),
    // The copy React Native's Metro config require.resolve's, not the project's.
    ...pkg('@react-native/metro-babel-transformer', 'src/index.js', "require('@babel/core')\nmodule.exports = require('@react-native/babel-preset')\n", RN_TRANSFORMER),
    ...pkg('@react-native/metro-babel-transformer', 'src/index.js'),
    ...pkg('@react-native/babel-preset', 'src/index.js', "module.exports = () => [require('@babel/plugin-transform-classes')]\n"),
    ...pkg('@babel/plugin-transform-classes', 'lib/index.js', "require('@babel/helper-compilation-targets')\nmodule.exports = {}\n"),
  }, APP)

  // Metro and the worker it always runs, as the bundler's, in Node's format.
  const worker = [
    'node_modules/@babel/core/lib/config/resolve-targets.js',
    'node_modules/@babel/core/lib/index.js',
    'node_modules/@babel/helper-compilation-targets/lib/index.js',
    'node_modules/metro-transform-worker/src/index.js',
    'node_modules/metro/src/index.js',
  ]
  const bundle = await metroBundle(tmp)
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', ...worker])
  t.assert.deepStrictEqual(toolchainOf(bundle), worker)
  t.assert.deepStrictEqual(Object.fromEntries(bundle.formats), { 'index.js': 'generic-javascript', ...Object.fromEntries(worker.map((rel) => [rel, 'commonjs'])) })

  // The Babel transformer, the copy @react-native/metro-config resolves, with what it runs.
  const transformer = [
    'node_modules/@babel/plugin-transform-classes/lib/index.js',
    'node_modules/@react-native/babel-preset/src/index.js',
    `${RN_TRANSFORMER}/src/index.js`,
  ]
  const babelled = await metroBundle(tmp, { babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual(pathsOf(babelled), ['index.js', ...worker, ...transformer].toSorted())
  t.assert.deepStrictEqual(toolchainOf(babelled), [...worker, ...transformer].toSorted())

  // And the plugins and presets the Babel config names, by the names Babel requires them by, as the
  // project's own modules the config reaches name them.
  writeTree(tmp, {
    'babel.config.js': "module.exports = require('./create-babel-config.js')()\n",
    'create-babel-config.js': [
      'module.exports = () => ({',
      "  presets: ['module:@react-native/babel-preset', '@acme'],",
      "  plugins: [['module-resolver', { alias: {} }]],",
      "  env: { production: { plugins: ['@acme/strip', '@babel/x'] } },",
      '})',
      '',
    ].join('\n'),
    ...pkg('babel-plugin-module-resolver', 'lib/index.js', "module.exports = require('find-babel-config')\n"),
    ...pkg('find-babel-config', 'lib/index.js'),
    ...pkgs('@acme/babel-preset', '@acme/babel-plugin-strip'),
    ...pkg('@babel/plugin-x', 'lib/index.js'),
    // Not what the config's `module-resolver` names.
    ...pkg('module-resolver'),
  })
  const configured = await metroBundle(tmp, { babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual(toolchainOf(configured), [
    ...worker,
    ...transformer,
    'babel.config.js',
    'create-babel-config.js',
    'node_modules/@acme/babel-plugin-strip/index.js',
    'node_modules/@acme/babel-preset/index.js',
    'node_modules/@babel/plugin-x/lib/index.js',
    'node_modules/babel-plugin-module-resolver/lib/index.js',
    'node_modules/find-babel-config/lib/index.js',
  ].toSorted())
  t.assert.ok(!configured.sources.has('node_modules/module-resolver/index.js'))
}))

test('buildBundle --metro traces Metro\'s minifier as its transform worker finds it, the stub a pnpm override puts there too', withTmp(async (t, tmp) => {
  // The worker requires its minifier (metro-config's default `minifierPath`) from its own directory, by a
  // name no import holds, as it minifies: carried as the bundler's, with what it imports, whether or
  // not this build minifies.
  const MINIFIER = 'node_modules/metro-transform-worker/node_modules/metro-minify-terser'
  const TERSER = 'node_modules/terser/dist/bundle.min.js'
  // A project with `files` beside Metro, its worker and terser.
  const project = (name, files) => {
    const dir = join(tmp, name)
    jsProject(dir, {
      'index.js': 'export default 1\n',
      ...pkg('metro', 'src/index.js'),
      ...pkg('metro-transform-worker', 'src/index.js'),
      ...pkg('terser', 'dist/bundle.min.js', 'exports.minify = () => {}\n'),
      ...files,
    }, APP)
    return dir
  }
  const bundle = await metroBundle(project('terser', pkg('metro-minify-terser', 'src/index.js', "module.exports = require('terser')\n", MINIFIER)))
  for (const rel of [`${MINIFIER}/src/index.js`, TERSER]) t.assert.ok(bundle.reason['bundle:metro:build'].includes(rel), rel)
  t.assert.equal(bundle.formats.get(`${MINIFIER}/src/index.js`), 'commonjs')

  // A pnpm override linking it to a stub of the project's: that stub, and nothing of terser's.
  const stubbed = project('stubbed', { 'stubs/minifier/index.js': 'module.exports = {}\n' })
  writeTree(stubbed, { [MINIFIER]: { symlink: '../../../stubs/minifier' } })
  const stubbedBundle = await metroBundle(stubbed)
  t.assert.ok(stubbedBundle.reason['bundle:metro:build'].includes('stubs/minifier/index.js'))
  t.assert.ok(!stubbedBundle.sources.has(TERSER))
}))

test('buildBundle --metro traces what a Babel config\'s modules name as Babel plugins or presets by their form, anywhere in them', withTmp(async (t, tmp) => {
  // A module of the Babel config by its name (create-babel-config.js, @org/babel-config) names its plugins
  // as strings it builds the config of: in a variable, joined to a path, spread into `plugins`, wherever.
  jsProject(tmp, {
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
    ...pkg('@org/babel-config', 'index.js', "module.exports = ['@babel/plugin-transform-export-namespace-from']\n"),
    // A shared config found by its name alone, which names a plugin in turn.
    ...pkg('@org/babel-config-native', 'index.js', "module.exports = () => ({ plugins: ['babel-plugin-from-shared'] })\n"),
    ...pkg('@org/foo-babel-whatever'),
    'node_modules/@org/foo-babel-whatever/babel/plugin-inline.js': "module.exports = require('./helper.js')\n",
    'node_modules/@org/foo-babel-whatever/babel/helper.js': 'module.exports = {}\n',
    ...pkgs(
      '@babel/plugin-transform-arrow-functions', '@babel/plugin-transform-numeric-separator', '@babel/plugin-transform-export-namespace-from',
      'babel-plugin-transform-remove-console', 'babel-plugin-module-resolver', 'babel-plugin-from-shared', 'babel-plugin-unused', 'babel-plugin-unreached',
    ),
  }, APP)
  const bundle = await metroBundle(tmp, { babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual(toolchainOf(bundle), [
    'aliases.js',
    'babel.config.js',
    'create-babel-config.js',
    'node_modules/@babel/plugin-transform-arrow-functions/index.js',
    'node_modules/@babel/plugin-transform-export-namespace-from/index.js',
    'node_modules/@babel/plugin-transform-numeric-separator/index.js',
    'node_modules/@org/babel-config-native/index.js',
    'node_modules/@org/babel-config/index.js',
    'node_modules/@org/foo-babel-whatever/babel/helper.js',
    'node_modules/@org/foo-babel-whatever/babel/plugin-inline.js',
    'node_modules/babel-plugin-from-shared/index.js',
    'node_modules/babel-plugin-module-resolver/index.js',
    'node_modules/babel-plugin-transform-remove-console/index.js',
  ])
  for (const rel of ['node_modules/babel-plugin-unused/index.js', 'old-babel-config.js', 'node_modules/babel-plugin-unreached/index.js']) t.assert.ok(!bundle.sources.has(rel), rel)
}))

test('buildBundle --metro traces the plugins and presets a Babel config\'s modules name by a path they compute, in the lists Babel takes them from', withTmp(async (t, tmp) => {
  // A plugin named by a path into its package, joined to the module's own directory, or resolved by
  // require.resolve, from the module calling it: written in `plugins`, held in a variable, pushed onto a
  // list so named, or in an array concatenated onto one. A path the config computes for anything else
  // (a module-resolver alias or root) names no plugin.
  const SHARED = 'node_modules/@org/babel-config-shared'
  const MOTION = 'node_modules/@org/motion/plugin'
  const PLUGIN = 'module.exports = () => ({ visitor: {} })\n'
  jsProject(tmp, {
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
    ...pkgs('@org/ticker', '@org/tail', '@org/first', '@org/aliased', '@org/preset-native', '@org/babel-plugin-both', '@org/babel-preset-both', 'babel-plugin-module-resolver'),
    ...pkgs(...['two', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth'].map((name) => `babel-plugin-${name}`)),
    'node_modules/@org/ticker/plugin.js': PLUGIN,
    'node_modules/@org/tail/plugin.js': PLUGIN,
    'node_modules/@org/first/plugin.js': PLUGIN,
    ...pkg('@org/motion', 'src/index.js'),
    [`${MOTION}/index.js`]: "module.exports = require('./build/plugin.js')\n",
    // The plugin runs Babel with transforms of its own, by `require.resolve`, as react-native-reanimated's
    // does; one not installed, which it probes, resolves nowhere.
    [`${MOTION}/build/plugin.js`]: [
      "const path = require('path')",
      "const transforms = [require.resolve('@org/inner-transform'), [require.resolve('@org/inner-preset'), { loose: true }]]",
      // A copy of its own it resolves in `paths`, besides the one it require()s: traced, the require()'s edge kept.
      "const own = require('@org/inner-transform')",
      "const vendored = require.resolve('@org/inner-transform', { paths: [path.join(__dirname, 'vendor')] })",
      "const lint = require('./lint.js')",
      "const optional = (() => { try { return require.resolve('@org/not-installed') } catch { return null } })()",
      PLUGIN,
    ].join('\n'),
    ...pkg('@org/inner-transform', 'index.js', "module.exports = require('./helper.js')\n"),
    'node_modules/@org/inner-transform/helper.js': 'module.exports = {}\n',
    ...pkg('@org/inner-transform', 'index.js', 'module.exports = 2\n', `${MOTION}/build/vendor/node_modules/@org/inner-transform`),
    // A module it requires that only resolves one, in either place, the call split across lines: both
    // copies traced, the first resolution's edge kept.
    [`${MOTION}/build/lint.js`]: [
      "const path = require('path')",
      "module.exports = [require\n  .resolve('@org/lint-transform'), require\n  .resolve('@org/lint-transform', { paths: [path.join(__dirname, 'vendor')] })]",
      '',
    ].join('\n'),
    ...pkg('@org/lint-transform', 'index.js', 'module.exports = 1\n'),
    ...pkg('@org/lint-transform', 'index.js', 'module.exports = 2\n', `${MOTION}/build/vendor/node_modules/@org/lint-transform`),
    ...pkg('@org/inner-preset', 'lib/index.js'),
    // A shared config whose require.resolve finds its own copy of a preset, or the one where the paths it
    // gives look, not the project's.
    ...pkg('@org/babel-config-shared', 'index.js', [
      "const path = require('path')",
      "exports.presets = [require.resolve('@org/preset-inner'), require.resolve('@org/preset-vendored', { paths: [path.join(__dirname, 'vendor')] })]",
      '',
    ].join('\n')),
    ...pkg('@org/preset-inner', 'index.js', 'module.exports = {}\n', `${SHARED}/node_modules/@org/preset-inner`),
    ...pkg('@org/preset-vendored', 'index.js', 'module.exports = {}\n', `${SHARED}/vendor/node_modules/@org/preset-vendored`),
    ...pkgs('@org/preset-inner', '@org/preset-vendored'),
  }, APP)
  const bundle = await metroBundle(tmp, { babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual(toolchainOf(bundle), [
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
    'node_modules/babel-plugin-module-resolver/index.js',
    'node_modules/babel-plugin-ninth/index.js',
    'node_modules/babel-plugin-second/index.js',
    'node_modules/babel-plugin-seventh/index.js',
    'node_modules/babel-plugin-sixth/index.js',
    'node_modules/babel-plugin-third/index.js',
    'node_modules/babel-plugin-two/index.js',
  ])
  for (const rel of ['node_modules/@org/preset-inner/index.js', 'node_modules/@org/preset-vendored/index.js', 'node_modules/@org/aliased/index.js', 'src/index.js']) t.assert.ok(!bundle.sources.has(rel), rel)
  // With the edges Node's resolution makes, as a run records them.
  t.assert.deepStrictEqual(edgesOf(bundle, `${MOTION}/build/plugin.js`, NODE_REQUIRE), {
    '@org/inner-preset': 'node_modules/@org/inner-preset/lib/index.js',
    '@org/inner-transform': 'node_modules/@org/inner-transform/index.js',
    './lint.js': `${MOTION}/build/lint.js`,
  })
  t.assert.deepStrictEqual(edgesOf(bundle, `${MOTION}/build/lint.js`, NODE_REQUIRE), { '@org/lint-transform': 'node_modules/@org/lint-transform/index.js' })
}))

test('buildBundle --metro traces the CLI an app runs Metro through, Metro, what they load by path, and the React Native configs of the app\'s packages', withTmp(async (t, tmp) => {
  // The run of `react-native bundle` loads React Native's CLI, the React Native config of each of the
  // app's packages (react-native's own naming its CLI plugin), Metro as that plugin finds it, Metro's
  // worker, the child process jest-worker forks it in and metro-file-map's Haste worker, and the
  // transformers withStasis() points Metro at: each by a name or path, as the bundler's.
  const CLI_PLUGIN = 'node_modules/react-native/node_modules/@react-native/community-cli-plugin'
  const STORE = 'node_modules/.pnpm/some-lib@1.0.0/node_modules'
  jsProject(tmp, {
    'index.js': 'export default 1\n',
    'metro.config.js': "module.exports = require('@exodus/stasis-plugins/src/metro.js').withStasis({})\n",
    ...pkg('react-native'),
    'node_modules/react-native/cli.js': "require('@react-native-community/cli').run()\n",
    'node_modules/react-native/react-native.config.js': "module.exports = { commands: require('@react-native/community-cli-plugin').commands }\n",
    ...pkg('@react-native-community/cli', 'build/index.js', 'exports.run = () => {}\n'),
    ...pkg('@react-native/community-cli-plugin', 'dist/index.js', "exports.commands = [require('metro')]\n", CLI_PLUGIN),
    // The Metro React Native's CLI plugin finds, not the project's, and its worker, which it forks by path alone.
    ...pkg('metro', 'src/index.js', 'module.exports = {}\n', `${CLI_PLUGIN}/node_modules/metro`),
    [`${CLI_PLUGIN}/node_modules/metro/src/DeltaBundler/Worker.js`]: "module.exports = require('./Worker.flow')\n",
    [`${CLI_PLUGIN}/node_modules/metro/src/DeltaBundler/Worker.flow.js`]: 'exports.transform = () => {}\n',
    ...pkg('metro', 'src/index.js'),
    ...pkg('metro-transform-worker', 'src/index.js'),
    ...pkg('jest-worker', 'build/index.js'),
    'node_modules/jest-worker/build/workers/processChild.js': "require('jest-util')\n",
    ...pkg('jest-util', 'build/index.js'),
    ...pkg('metro-file-map', 'src/index.js'),
    'node_modules/metro-file-map/src/plugins/haste/worker.js': 'module.exports = {}\n',
    // Installed by pnpm: linked into node_modules from the store, beside what it requires.
    ...pkg('some-lib', 'index.js', 'module.exports = {}\n', `${STORE}/some-lib`),
    [`${STORE}/some-lib/react-native.config.js`]: "module.exports = { dependency: require('lib-dep') }\n",
    ...pkg('lib-dep', 'index.js', 'module.exports = {}\n', `${STORE}/lib-dep`),
    ...pkg('plain-lib'),
    ...pkg('@exodus/stasis-plugins', 'src/metro.js', 'exports.withStasis = (config) => config\n'),
    'node_modules/@exodus/stasis-plugins/src/metro-transformer.js': 'exports.transform = () => {}\n',
    'node_modules/@exodus/stasis-plugins/src/metro-babel-transformer.js': 'exports.transform = () => {}\n',
  }, { ...APP, dependencies: { 'react-native': '*', 'some-lib': '*', 'plain-lib': '*' } })
  writeTree(tmp, { 'node_modules/some-lib': { symlink: join(tmp, STORE, 'some-lib') } })
  const bundle = await metroBundle(tmp)
  t.assert.deepStrictEqual(toolchainOf(bundle), [
    `${CLI_PLUGIN}/dist/index.js`,
    `${CLI_PLUGIN}/node_modules/metro/src/index.js`,
    `${CLI_PLUGIN}/node_modules/metro/src/DeltaBundler/Worker.js`,
    `${CLI_PLUGIN}/node_modules/metro/src/DeltaBundler/Worker.flow.js`,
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
    `${STORE}/some-lib/react-native.config.js`,
    `${STORE}/lib-dep/index.js`,
  ].toSorted())
  t.assert.ok(!bundle.sources.has('node_modules/metro/src/index.js'), 'not the project\'s metro')
  t.assert.equal(bundle.formats.get('node_modules/react-native/cli.js'), 'commonjs')
}))

// --- What Babel and Metro add to the app, though the source imports none of it ---

const ASYNC_REQUIRE = 'node_modules/metro-runtime/src/modules/asyncRequire.js'

// As their packages lay it out: @babel/runtime's helpers (with esm/ ones beside them, which Metro's
// CommonJS build never takes), metro-runtime's module system and asyncRequire,
// @react-native/js-polyfills listing two of its three files for Metro to prepend, and react's JSX runtime.
const METRO_ADDED_PACKAGES = {
  'node_modules/@babel/runtime/package.json': { name: '@babel/runtime', version: '7.28.0' },
  'node_modules/@babel/runtime/helpers/interopRequireDefault.js': 'module.exports = (o) => o\n',
  'node_modules/@babel/runtime/helpers/toPropertyKey.js': "var _typeof = require('./typeof.js')\nmodule.exports = (k) => _typeof(k)\n",
  'node_modules/@babel/runtime/helpers/typeof.js': 'module.exports = (o) => typeof o\n',
  'node_modules/@babel/runtime/helpers/esm/typeof.js': 'export default (o) => typeof o\n',
  'node_modules/metro-runtime/package.json': { name: 'metro-runtime', version: '0.83.0' },
  'node_modules/metro-runtime/src/polyfills/require.js': 'global.__r = () => {}\n',
  [ASYNC_REQUIRE]: 'module.exports = () => {}\n',
  'node_modules/@react-native/js-polyfills/package.json': { name: '@react-native/js-polyfills', version: '0.81.0' },
  'node_modules/@react-native/js-polyfills/index.js': "'use strict'\nmodule.exports = () => [\n  require.resolve('./console.js'),\n  require.resolve('./error-guard.js'),\n]\n",
  'node_modules/@react-native/js-polyfills/console.js': 'global.console = global.console\n',
  'node_modules/@react-native/js-polyfills/error-guard.js': 'global.ErrorUtils = {}\n',
  'node_modules/@react-native/js-polyfills/Object.es8.js': 'Object.entries = Object.entries\n',
  'node_modules/react/package.json': { name: 'react', version: '19.1.0' },
  'node_modules/react/jsx-runtime.js': "if (process.env.NODE_ENV === 'production') module.exports = require('./cjs/react-jsx-runtime.production.js')\nelse module.exports = require('./cjs/react-jsx-runtime.development.js')\n",
  'node_modules/react/cjs/react-jsx-runtime.production.js': 'exports.jsx = 1\n',
  'node_modules/react/cjs/react-jsx-runtime.development.js': 'exports.jsx = 2\n',
}

test('buildBundle --metro carries what Babel and Metro add to the build, as Metro bundles it, though the source imports none of it', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "export default () => <div />\nexport const lazy = () => import('./plain.js')\n",
    'plain.js': 'export default 1\n',
    'view.tsx': 'export const View = () => <div />\n',
    'aliases.json': '{}',
    ...METRO_ADDED_PACKAGES,
  }, APP)
  // The JSX runtime for JSX (--jsx, which --metro turns on), its production build alone: --metro
  // defines process.env.NODE_ENV as Metro's release build does.
  const jsx = ['node_modules/react/cjs/react-jsx-runtime.production.js', 'node_modules/react/jsx-runtime.js']
  const platforms = ['ios', 'android']
  const bundle = await metroBundle(tmp, { platforms, babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual(pathsOf(bundle), [
    'index.js',
    'plain.js',
    ...jsx,
    // Babel's helpers (--babel-aliases), all of them, which ones it adds hanging on the syntax a file uses.
    'node_modules/@babel/runtime/helpers/interopRequireDefault.js',
    'node_modules/@babel/runtime/helpers/toPropertyKey.js',
    'node_modules/@babel/runtime/helpers/typeof.js',
    // Metro's module system, its asyncRequire for the `import()`, and the polyfills React Native's
    // Metro config prepends, as js-polyfills lists them (read, never run).
    'node_modules/metro-runtime/src/polyfills/require.js',
    ASYNC_REQUIRE,
    'node_modules/@react-native/js-polyfills/console.js',
    'node_modules/@react-native/js-polyfills/error-guard.js',
  ].toSorted())
  // No edge to any from the source, which imports none; theirs among themselves, written in theirs.
  t.assert.deepStrictEqual(edgesOf(bundle, 'index.js'), { './plain.js': 'plain.js' })
  t.assert.equal(importTarget(bundle, 'node_modules/@babel/runtime/helpers/toPropertyKey.js', './typeof.js'), 'node_modules/@babel/runtime/helpers/typeof.js')
  // Metro's code: generic.
  t.assert.equal(bundle.formats.get('node_modules/react/jsx-runtime.js'), 'generic-javascript')
  // Plain --metro adds the JSX runtime alone to a file with no `import()`, as --jsx adds it to any
  // file; a .tsx file, JSX itself, takes it without --jsx or --metro.
  for (const bundled of await Promise.all(['plain.js', 'view.tsx'].map((entry) => metroBundle(tmp, { entries: [entry], platforms })))) {
    t.assert.deepStrictEqual(pathsOf(bundled), [...jsx, ...bundled.entries].toSorted())
  }
}))

test('buildBundle --metro finds what Metro prepends and adds where its packages link them, as the app\'s', withTmp(async (t, tmp) => {
  // As pnpm lays them out: React Native's Metro config depends on js-polyfills and metro-config, which depends on
  // metro-runtime, and none of those is linked at the project's root.
  const CONFIG = 'node_modules/@react-native/metro-config'
  const POLYFILLS = `${CONFIG}/node_modules/@react-native/js-polyfills`
  const RUNTIME = `${CONFIG}/node_modules/metro-config/node_modules/metro-runtime`
  jsProject(tmp, {
    'index.js': "export const lazy = () => import('./plain.js')\n",
    'plain.js': 'export default 1\n',
    'aliases.json': '{}',
    [`${CONFIG}/package.json`]: { name: '@react-native/metro-config', version: '0.88.0' },
    ...pkg('@react-native/js-polyfills', 'index.js', "module.exports = () => [require.resolve('./console.js'), require.resolve('./error-guard.js')]\n", POLYFILLS),
    [`${POLYFILLS}/console.js`]: 'global.console = global.console\n',
    [`${POLYFILLS}/error-guard.js`]: 'global.ErrorUtils = {}\n',
    [`${CONFIG}/node_modules/metro-config/package.json`]: { name: 'metro-config', version: '0.87.0' },
    [`${RUNTIME}/package.json`]: { name: 'metro-runtime', version: '0.87.0' },
    [`${RUNTIME}/src/polyfills/require.js`]: 'global.__r = () => {}\n',
    [`${RUNTIME}/src/modules/asyncRequire.js`]: 'module.exports = () => {}\n',
  }, APP)
  const bundle = await metroBundle(tmp, { platforms: ['android'], babelAliases: 'aliases.json' })
  // What the app's bundle runs: `bundle:metro`'s, as the app's own code is.
  for (const rel of [`${RUNTIME}/src/polyfills/require.js`, `${RUNTIME}/src/modules/asyncRequire.js`, `${POLYFILLS}/console.js`, `${POLYFILLS}/error-guard.js`]) {
    t.assert.ok(bundle.reason['bundle:metro'].includes(rel), rel)
  }
}))

test('buildBundle --metro carries the file the Metro plugin auto-includes as the bundler\'s, and Metro\'s asyncRequire for an import() as the app\'s', withTmp(async (t, tmp) => {
  // setup_env.sh, which React Native's CLI runs as each command of it starts, and asyncRequire, which
  // Metro adds for an `import()`. Each as a require() from the project resolves it.
  const SETUP_ENV = 'node_modules/@react-native-community/cli/setup_env.sh'
  const lazy = { 'index.js': "export const lazy = () => import('./lazy.js')\n", 'lazy.js': 'export default 1\n' }
  const cli = {
    'node_modules/@react-native-community/cli/package.json': { name: '@react-native-community/cli', version: '20.0.0' },
    [SETUP_ENV]: '#!/bin/bash\nexport NODE_BINARY=node\n',
  }
  const app = join(tmp, 'app')
  jsProject(app, {
    ...lazy,
    ...cli,
    'node_modules/metro-runtime/package.json': { name: 'metro-runtime', version: '0.83.0' },
    [ASYNC_REQUIRE]: 'module.exports = () => {}\n',
  }, APP)
  chmodSync(join(app, SETUP_ENV), 0o755)

  const bundle = await metroBundle(app)
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', 'lazy.js', SETUP_ENV, ASYNC_REQUIRE])
  // asyncRequire is Metro's code (generic), the app's; setup_env.sh, tagged by the shared classifier,
  // the bundler's, as the plugin's run is, and executable, as the CLI runs it. No edge to either.
  t.assert.equal(bundle.formats.get(ASYNC_REQUIRE), 'generic-javascript')
  t.assert.equal(bundle.formats.get(SETUP_ENV), 'shell')
  t.assert.deepStrictEqual(toolchainOf(bundle), [SETUP_ENV])
  t.assert.deepStrictEqual(appFilesOf(bundle), ['index.js', 'lazy.js', ASYNC_REQUIRE])
  t.assert.deepStrictEqual([...bundle.executable], [SETUP_ENV])
  t.assert.deepStrictEqual(edgesOf(bundle, 'index.js'), { './lazy.js': 'lazy.js' })
  // With no `import()`, Metro adds no asyncRequire.
  t.assert.deepStrictEqual(pathsOf(await metroBundle(app, { entries: ['lazy.js'] })), ['lazy.js', SETUP_ENV])

  // One that isn't installed is passed over; so is one resolving outside the project root. (A project
  // of its own: Node caches what a path resolved to.)
  const other = join(tmp, 'other', 'app')
  jsProject(other, { 'index.js': 'export default 1\n' }, APP)
  writeTree(join(tmp, 'other'), cli)
  t.assert.deepStrictEqual(pathsOf(await metroBundle(other)), ['index.js'])

  // Where metro-runtime lies only beside Metro (nested under it, as a pnpm install links it), it is
  // found through Metro, which depends on it.
  const nested = join(tmp, 'nested')
  const NESTED = 'node_modules/metro/node_modules/metro-runtime/src/modules/asyncRequire.js'
  jsProject(nested, {
    ...lazy,
    'node_modules/metro/package.json': { name: 'metro', version: '0.83.0' },
    'node_modules/metro/node_modules/metro-runtime/package.json': { name: 'metro-runtime', version: '0.83.0' },
    [NESTED]: 'module.exports = () => {}\n',
  }, APP)
  const viaMetro = await metroBundle(nested)
  t.assert.deepStrictEqual(pathsOf(viaMetro), ['index.js', 'lazy.js', NESTED])
  t.assert.deepStrictEqual(appFilesOf(viaMetro), ['index.js', 'lazy.js', NESTED])
}))

// --- Assets, and the other resources --resources carries ---

cliTest('CLI: bundle --metro carries reached assets only with --resources (binary -> base64, text -> resource), its lockfile attesting their raw bytes', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nimport icon from './icon.svg'\nexport const assets = [logo, icon]\n" })
  writeAssets(tmp)
  const metro = ['--metro', '--platforms=ios,android']
  await failBundle(t, tmp, [...metro, 'index.js'], /\.\/logo\.png from index\.js resolves to logo\.png, which a source bundle can't carry/)

  const { bundle } = await runBundle(t, tmp, [...metro, '--resources=png,svg', '--lockfile=out.lock.json', 'index.js'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['icon.svg', 'index.js', 'logo.png'])
  t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
  t.assert.equal(bundle.formats.get('icon.svg'), 'resource')
  t.assert.equal(bundle.sources.get('logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'))
  t.assert.match(bundle.sources.get('icon.svg'), /<svg xmlns/u)
  t.assert.deepStrictEqual(edgesOf(bundle, 'index.js'), { './logo.png': 'logo.png', './icon.svg': 'icon.svg' })
  // Not the base64 string's: the two compare the same.
  const { differences } = diffCommand({ left: join(tmp, 'out.br'), right: join(tmp, 'out.lock.json'), stat: true, out: { write() {} } })
  t.assert.equal(differences, false)
}))

test('buildBundle --metro resolves an asset to its scale variant where only that exists, as Metro does', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "require('./img/logo.png')\n", 'img/logo@3x.png': BINARY }, APP)
  const bundle = await metroBundle(tmp, { platforms: ['ios', 'android'], resources: ['png'] })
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
  const cwd = join(tmp, 'app')
  jsProject(cwd, { 'index.js': "require('./img/logo.png')\nrequire('./img/icon.png')\n" }, APP)
  const images = ['logo.png', 'logo@2x.png', 'logo@3x.png', 'logo.svg', 'other.png', 'icon.png', 'icon.android.png', 'icon@3x.android.png']
  writeTree(join(cwd, 'img'), Object.fromEntries(images.map((name) => [name, BINARY])))
  const build = (platform) => metroBundle(cwd, { platforms: [platform], resources: ['png', 'svg'] })

  const ios = await build('ios')
  t.assert.deepStrictEqual(pathsOf(ios), ['img/icon.png', 'img/logo.png', 'img/logo@2x.png', 'img/logo@3x.png', 'index.js'])
  for (const file of ['img/logo.png', 'img/logo@2x.png', 'img/logo@3x.png']) t.assert.equal(ios.formats.get(file), 'resource:base64', file)
  t.assert.deepStrictEqual(edgesOf(ios, 'index.js'), { './img/icon.png': 'img/icon.png', './img/logo.png': 'img/logo.png' })
  t.assert.deepStrictEqual(appFilesOf(ios), pathsOf(ios))
  t.assert.deepStrictEqual(pathsOf(await build('android')), ['img/icon.android.png', 'img/icon.png', 'img/icon@3x.android.png', 'img/logo.png', 'img/logo@2x.png', 'img/logo@3x.png', 'index.js'])

  // A scale linked in is carried by the name Metro reads it by, with its target's bytes; one linked
  // from outside the project is passed over.
  const mid = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1])
  writeTree(cwd, { 'shared/mid.png': mid })
  writeTree(cwd, { 'img/logo@0.75x.png': { symlink: '../shared/mid.png' } })
  writeTree(tmp, { 'outside/big.png': BINARY })
  writeTree(cwd, { 'img/logo@5x.png': { symlink: join(tmp, 'outside', 'big.png') } })
  const linked = await build('ios')
  t.assert.deepStrictEqual(pathsOf(linked), ['img/icon.png', 'img/logo.png', 'img/logo@0.75x.png', 'img/logo@2x.png', 'img/logo@3x.png', 'index.js'])
  t.assert.deepStrictEqual(Buffer.from(linked.sources.get('img/logo@0.75x.png'), 'base64'), mid)
}))

test('buildBundle --metro carries a resource no asset of Metro\'s as a transform\'s input, with no edge', withTmp(async (t, tmp) => {
  // Metro can't resolve `require('./locales/de/messages.po')` (.po is in neither its sourceExts nor its
  // assetExts): a Babel plugin (@exodus/i18n's plugin-inline-po) reads the file and inlines it before
  // Metro collects dependencies, so the Metro plugin records it under `metro`, with no edge. An asset
  // (.png) stays a module of Metro's, with its edge.
  const PO = 'locales/de/messages.po'
  jsProject(tmp, { 'index.js': `const de = require('./${PO}')\nconst logo = require('./logo.png')\nmodule.exports = [de, logo]\n`, [PO]: 'msgid "Hello"\nmsgstr "Hallo"\n' }, APP)
  writeAssets(tmp)
  const resources = ['po', 'png']
  const bundle = await metroBundle(tmp, { resources })
  t.assert.equal(bundle.formats.get(PO), 'resource')
  t.assert.deepStrictEqual(edgesOf(bundle, 'index.js'), { './logo.png': 'logo.png' })
  t.assert.deepStrictEqual({ ...bundle.reason }, { 'bundle:metro': ['index.js', 'logo.png', PO] })
  // A Node build keeps the edge: Node requires what the source names.
  const node = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], resources })
  t.assert.equal(importTarget(node, 'index.js', `./${PO}`), PO)
}))

test('buildBundle --metro takes an extension the project\'s Metro config adds to its assetExts as an asset, read off the config', withTmp(async (t, tmp) => {
  // metro.config.js adds `riv` to Metro's assetExts by a spread of the defaults and `lottie` by a push,
  // so Metro resolves each as an asset, scale variants and all, and the Metro plugin records the edge
  // to it: read off the config, never run (its getDefaultConfig would throw). A .po it doesn't add stays
  // a transform's input, with no edge.
  jsProject(tmp, {
    'index.js': "const spin = require('./anim/spin.riv')\nconst wave = require('./anim/wave.lottie')\nconst de = require('./messages.po')\nmodule.exports = [spin, wave, de]\n",
    'metro.config.js': [
      "const { getDefaultConfig } = require('@react-native/metro-config')",
      'const defaultConfig = getDefaultConfig(__dirname)',
      "const config = { resolver: { assetExts: [...defaultConfig.resolver.assetExts, 'riv'] } }",
      "config.resolver.assetExts.push('lottie')",
      'module.exports = config',
      '',
    ].join('\n'),
    ...pkg('@react-native/metro-config', 'index.js', "exports.getDefaultConfig = () => { throw new Error('never run') }\n"),
    'anim/spin.riv': 'RIVE',
    'anim/spin@2x.riv': 'RIVE@2x',
    'anim/wave.lottie': 'PK',
    'messages.po': 'msgid "Hello"\nmsgstr "Hallo"\n',
  }, APP)
  const resources = ['riv', 'lottie', 'po']
  const bundle = await metroBundle(tmp, { resources })
  t.assert.deepStrictEqual(edgesOf(bundle, 'index.js'), { './anim/spin.riv': 'anim/spin.riv', './anim/wave.lottie': 'anim/wave.lottie' })
  t.assert.deepStrictEqual(appFilesOf(bundle), ['anim/spin.riv', 'anim/spin@2x.riv', 'anim/wave.lottie', 'index.js', 'messages.po'], 'the asset\'s other scale too')

  // Without them, Metro's defaults alone: each a transform's input, as the .po is.
  writeTree(tmp, { 'metro.config.js': 'module.exports = {}\n' })
  const defaults = await metroBundle(tmp, { resources })
  t.assert.equal(defaults.imports.get('*').get('index.js'), undefined)
  t.assert.ok(!defaults.sources.has('anim/spin@2x.riv'))
}))

// Metro builds `require('./img/logo.png')` into a module of its own,
// `module.exports = require(<registry>).registerAsset({...})`: the registry is carried, with what it
// imports, and no edge from the asset. Which one is React Native's Metro config's `assetRegistryPath`.
const REGISTRY = 'node_modules/@react-native/assets-registry/registry.js'
const LEGACY_REGISTRY = 'node_modules/react-native/Libraries/Image/AssetRegistry.js'
const RN_MANIFEST = 'node_modules/react-native/package.json' // carried as core's native surface is
const REGISTRY_FILES = {
  'index.js': "module.exports = require('./img/logo.png')\n",
  'img/logo.png': '\x89PNG\r\n',
  'node_modules/@react-native/assets-registry/package.json': { name: '@react-native/assets-registry', version: '0.81.0' },
  [REGISTRY]: 'module.exports = { registerAsset: () => 1, getAssetByID: () => null }\n',
}
const registryBundle = (cwd, options) => metroBundle(cwd, { platforms: ['ios', 'android'], resources: ['png'], ...options })

test('buildBundle --metro carries the asset registry the module Metro builds of an asset requires, though the source imports none', withTmp(async (t, tmp) => {
  // react-native/Libraries/Image/AssetRegistry, before 0.87.
  jsProject(tmp, {
    ...REGISTRY_FILES,
    'plain.js': 'export default 1\n',
    [RN_MANIFEST]: { name: 'react-native', version: '0.81.0' },
    [LEGACY_REGISTRY]: "'use strict'\nmodule.exports = require('@react-native/assets-registry/registry')\n",
  }, APP)
  const bundle = await registryBundle(tmp)
  t.assert.deepStrictEqual(appFilesOf(bundle), ['img/logo.png', 'index.js', REGISTRY, LEGACY_REGISTRY, RN_MANIFEST])
  t.assert.deepStrictEqual(edgesOf(bundle, 'index.js'), { './img/logo.png': 'img/logo.png' })
  t.assert.equal(bundle.imports.get('*').get('img/logo.png'), undefined, 'no edge from the asset, as the Metro plugin records none')
  t.assert.equal(importTarget(bundle, LEGACY_REGISTRY, '@react-native/assets-registry/registry'), REGISTRY)
  t.assert.equal(bundle.formats.get(LEGACY_REGISTRY), 'generic-javascript', 'Metro\'s code: generic')

  // Without an asset, none of it.
  t.assert.deepStrictEqual(pathsOf(await registryBundle(tmp, { entries: ['plain.js'] })), ['plain.js'])

  // Metro builds the asset's module past Babel, so no alias of Babel's redirects the registry.
  writeTree(tmp, {
    'aliases.json': { 'react-native': 'react-native-web' },
    ...pkg('react-native-web', 'Libraries/Image/AssetRegistry.js'),
  })
  const aliased = await registryBundle(tmp, { babelAliases: 'aliases.json' })
  t.assert.ok(aliased.sources.has(LEGACY_REGISTRY), 'React Native\'s registry')
  t.assert.ok(!aliased.sources.has('node_modules/react-native-web/Libraries/Image/AssetRegistry.js'), 'not the alias\'s')
}))

test('buildBundle --metro carries react-native 0.87\'s asset registry, react-native/asset-registry, where it resolves', withTmp(async (t, tmp) => {
  // From 0.87 it is `react-native/asset-registry`, which react-native's `exports` maps to
  // src/asset-registry.js; 0.88 has no Libraries/Image/AssetRegistry left.
  const registry = 'node_modules/react-native/src/asset-registry.js'
  const inner = 'node_modules/react-native/src/private/assets/AssetRegistry.js'
  jsProject(tmp, {
    ...REGISTRY_FILES,
    [RN_MANIFEST]: {
      name: 'react-native',
      version: '0.88.1',
      exports: { '.': './index.js', './asset-registry': './src/asset-registry.js', './package.json': './package.json' },
    },
    'node_modules/react-native/index.js': 'module.exports = {}\n',
    [registry]: "export * from './private/assets/AssetRegistry'\n",
    [inner]: "export { registerAsset, getAssetByID } from '@react-native/assets-registry/registry'\n",
  }, APP)
  const appFiles = ['img/logo.png', 'index.js', REGISTRY, RN_MANIFEST, registry, inner]

  const bundle = await registryBundle(tmp)
  t.assert.deepStrictEqual(appFilesOf(bundle), appFiles)
  t.assert.equal(bundle.imports.get('*').get('img/logo.png'), undefined, 'no edge from the asset')
  t.assert.equal(importTarget(bundle, registry, './private/assets/AssetRegistry'), inner)
  t.assert.equal(bundle.formats.get(registry), 'generic-javascript', 'Metro\'s code: generic')

  // 0.87 still has the old module: not carried, as Metro's config requires the new one.
  writeTree(tmp, { [LEGACY_REGISTRY]: "module.exports = require('@react-native/assets-registry/registry')\n" })
  t.assert.deepStrictEqual(appFilesOf(await registryBundle(tmp)), appFiles)

  // A react-native whose `exports` doesn't map it: the old module, as before 0.87.
  writeTree(tmp, { [RN_MANIFEST]: { name: 'react-native', version: '0.86.0' } })
  t.assert.deepStrictEqual(appFilesOf(await registryBundle(tmp)), ['img/logo.png', 'index.js', REGISTRY, LEGACY_REGISTRY, RN_MANIFEST])
}))

// --- rn.config.json, rn-bundle's options ---

test('buildBundle --metro takes Metro\'s resolver lists from rn.config.json, and assetExts off the Metro config it loads', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "const spin = require('./anim/spin.riv')\nconst wave = require('./anim/wave.lottie')\nconst util = require('./util')\nconst logo = require('./img/logo.png')\nmodule.exports = [spin, wave, util, logo]\n",
    'metro.config.js': "module.exports = { resolver: { assetExts: ['lottie'] } }\n",
    'config/metro.js': "module.exports = { resolver: { assetExts: ['riv'] } }\n",
    'anim/spin.riv': 'RIVE',
    'anim/spin@0.75x.riv': 'RIVE@0.75x',
    'anim/wave.lottie': 'PK',
    'img/logo.png': 'PNG',
    'util.mjs': 'export default 1\n',
  }, APP)
  const rnConfig = join(tmp, 'rn.config.json')
  // The edges and the toolchain with `config`, which adds `mjs` to Metro's sourceExts and 0.75 to its
  // assetResolutions, each after Metro's defaults; an option of rn-bundle's own (port) is none of Metro's lists.
  const build = async (config) => {
    writeJson(rnConfig, { sourceExts: ['mjs'], assetResolutions: [0.75], port: 8082, ...config })
    const bundle = await metroBundle(tmp, { resources: ['riv', 'lottie', 'png'] })
    return { edges: edgesOf(bundle, 'index.js'), toolchain: toolchainOf(bundle) }
  }
  const common = { './util': 'util.mjs', './img/logo.png': 'img/logo.png' }

  // With no assetExts and no metroConfig false, assetExts are those of the Metro config rn-bundle loads,
  // metro.config.js's `lottie`: a .riv is a transform's input. The configs are carried with the bundle, as the build's.
  t.assert.deepStrictEqual(await build({}), { edges: { ...common, './anim/wave.lottie': 'anim/wave.lottie' }, toolchain: ['metro.config.js', 'rn.config.json'] })
  // Its metroConfig naming another file: that one's, `riv`, an asset at rn.config.json's scales too
  // (spin.riv and spin@0.75x.riv, Metro's module of the lowest path).
  t.assert.deepStrictEqual(await build({ metroConfig: 'config/metro.js' }), {
    edges: { ...common, './anim/spin.riv': 'anim/spin.riv' },
    toolchain: ['config/metro.js', 'metro.config.js', 'rn.config.json'],
  })
  // metroConfig false: no Metro config is loaded, so Metro's defaults alone.
  t.assert.deepStrictEqual((await build({ metroConfig: false })).edges, common)
  // Its own assetExts: Metro's defaults and them, no Metro config read, whatever metroConfig.
  t.assert.deepStrictEqual((await build({ assetExts: [], metroConfig: 'config/metro.js' })).edges, common)
  // At its scales, spin.riv resolves where only its 0.75x file is.
  rmSync(join(tmp, 'anim/spin.riv'))
  t.assert.deepStrictEqual((await build({ assetExts: ['riv'] })).edges, { ...common, './anim/spin.riv': 'anim/spin@0.75x.riv' })

  // One rn-bundle refuses fails the bundle, as rn-bundle's build fails.
  for (const [config, message] of [
    [{ sourceExts: ['svg'] }, 'rn.config.json: svg is in both assetExts and sourceExts, which Metro takes a file of as an asset'],
    [{ assetExts: ['.riv'] }, 'rn.config.json: assetExts is a list of extensions, each without its dot ("riv"), not [".riv"]'],
    [{ metroConfig: 1 }, 'rn.config.json: metroConfig is true, false or the path of a Metro config, not 1'],
  ]) {
    // eslint-disable-next-line no-await-in-loop -- each build rewrites the one rn.config.json
    await t.assert.rejects(build(config), { message })
  }
  writeTree(tmp, { 'rn.config.json': '{' })
  await t.assert.rejects(metroBundle(tmp), { message: 'rn.config.json is not valid JSON' })
  writeTree(tmp, { 'rn.config.json': '[]' })
  await t.assert.rejects(metroBundle(tmp), { message: 'rn.config.json is not an object of options' })
}))

test('buildBundle --metro holds the app\'s Metro graph to rn.config.json\'s restrictions, as rn-bundle does', withTmp(async (t, tmp) => {
  // An npm alias ("nice": "npm:evil@1") is installed as nice but named evil; ./gone, mapped false, is
  // Metro's empty module; the .po is a transform's input and metro.config.js's `tooling` a config's.
  jsProject(tmp, {
    'index.js': "require('./src/a')\nrequire('dep')\nrequire('nice')\nrequire('./gone')\nrequire('./img/logo.png')\nrequire('./messages.po')\n",
    'src/a.js': 'module.exports = 1\n',
    'img/logo.png': 'PNG',
    'img/logo@2x.png': 'PNG@2x',
    'messages.po': 'msgid "Hello"\nmsgstr "Hallo"\n',
    'metro.config.js': "require('tooling')\nmodule.exports = {}\n",
    ...pkgs('dep', 'tooling'),
    ...pkg('metro-runtime', 'src/modules/empty-module.js', "'use strict'\n"),
    ...pkg('evil', 'index.js', 'module.exports = 4\n', 'node_modules/nice'),
  }, { ...APP, 'react-native': { './gone.js': false } })
  const resources = ['png', 'po']
  // Why a build under `config` is refused, null where it isn't.
  const refusal = async (config, build = () => metroBundle(tmp, { resources })) => {
    writeJson(join(tmp, 'rn.config.json'), config)
    return build().then(() => null, (error) => error.message)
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
  t.assert.equal(await refusal({ disallowedPaths: ['src'] }, () => buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], resources })), null)
  t.assert.equal(await refusal({ disallowedPaths: ['/etc'] }), 'rn.config.json: disallowedPaths is a list of globs of paths from the project root, each a directory\'s files too ("src", "src/**/*.js", "node_modules"), not ["/etc"]')
  t.assert.equal(await refusal({ development: { allowedModules: ['./x'] } }), 'rn.config.json: development.allowedModules is a list of globs of packages\' names ("react-native", "@react-native/*"), not ["./x"]')
  t.assert.equal(await refusal({ production: 5 }), 'rn.config.json: production is an object of options, not 5')
}))

// --- The empty module under --metro ---
//
// A disabled import (a `browser`/`react-native` map entry set to `false`) resolves, under --metro, to
// Metro's own empty module where the project installs metro-runtime and that file is in fact empty,
// as Metro (and so the Metro plugin) resolves it; else to the synthetic .stasis/empty-module.js.

const METRO_EMPTY = 'node_modules/metro-runtime/src/modules/empty-module.js'

// An app requiring `dis`, whose browser map disables ./gone.js and leftpad, with metro-runtime's
// empty-module.js in `runtime` holding `emptySource`, none where that is undefined.
const metroEmptyProject = (dir, emptySource, runtime = 'node_modules/metro-runtime') => jsProject(dir, {
  'index.js': "require('dis')\n",
  'node_modules/dis/package.json': { name: 'dis', version: '1.0.0', main: 'index.js', browser: { './gone.js': false, leftpad: false } },
  'node_modules/dis/index.js': "require('./gone.js')\nrequire('leftpad')\n",
  ...(emptySource !== undefined && pkg('metro-runtime', 'src/modules/empty-module.js', emptySource, runtime)),
}, APP)

// What `dis`'s two disabled imports resolve to, where both do to `target`.
const disabledTo = (target) => ({ './gone.js': target, leftpad: target })

test('buildBundle --metro resolves a disabled import to metro-runtime\'s empty module where it is empty', withTmp(async (t, tmp) => {
  // Empty after trimming: nothing, or a lone "use strict" directive (metro-runtime ships `"use strict";`).
  await Promise.all(['"use strict";\n', "  'use strict'  \n\n", ''].map(async (source, i) => {
    const dir = join(tmp, `case${i}`)
    metroEmptyProject(dir, source)
    const bundle = await metroBundle(dir, { platforms: ['ios', 'android'] })
    t.assert.deepStrictEqual(edgesOf(bundle, 'node_modules/dis/index.js'), disabledTo(METRO_EMPTY), JSON.stringify(source))
    // Carried as the file it is, in metro-runtime's own package, and the synthetic one not at all.
    t.assert.equal(bundle.sources.get(METRO_EMPTY), source)
    t.assert.equal(bundle.formats.get(METRO_EMPTY), 'generic-javascript')
    t.assert.equal(bundle.modules.get('node_modules/metro-runtime').name, 'metro-runtime')
    t.assert.ok(!bundle.sources.has(EMPTY_MODULE))
  }))
  // pnpm links metro-runtime into node_modules: the file is carried by its real path, as the scan
  // carries every file it reaches.
  const linked = join(tmp, 'pnpm')
  const runtime = 'node_modules/.pnpm/metro-runtime@0.87.0/node_modules/metro-runtime'
  metroEmptyProject(linked, '"use strict";\n', runtime)
  writeTree(linked, { 'node_modules/metro-runtime': { symlink: '.pnpm/metro-runtime@0.87.0/node_modules/metro-runtime' } })
  t.assert.deepStrictEqual(edgesOf(await metroBundle(linked, { platforms: ['ios', 'android'] }), 'node_modules/dis/index.js'), disabledTo(`${runtime}/src/modules/empty-module.js`))
}))

test('buildBundle --metro keeps .stasis/empty-module.js where metro-runtime\'s is missing or not empty, as --mainFields does', withTmp(async (t, tmp) => {
  await Promise.all([undefined, "module.exports = 'not empty'\n", '"use strict";\nexports.x = 1\n'].map(async (source, i) => {
    const dir = join(tmp, `case${i}`)
    metroEmptyProject(dir, source)
    const bundle = await metroBundle(dir, { platforms: ['ios', 'android'] })
    t.assert.deepStrictEqual(edgesOf(bundle, 'node_modules/dis/index.js'), disabledTo(EMPTY_MODULE), JSON.stringify(source))
    t.assert.equal(bundle.sources.get(EMPTY_MODULE), '')
    // Code of Metro's, as metro-runtime's is.
    t.assert.equal(bundle.formats.get(EMPTY_MODULE), 'generic-javascript')
    t.assert.ok(!bundle.sources.has(METRO_EMPTY))
  }))
  // Only Metro resolves to its own: --mainFields keeps the synthetic one beside an empty metro-runtime file.
  const fields = join(tmp, 'fields')
  metroEmptyProject(fields, '"use strict";\n')
  t.assert.deepStrictEqual(edgesOf(await buildBundle({ cwd: fields, entries: ['index.js'], mainFields: ['browser', 'main'] }), 'node_modules/dis/index.js'), disabledTo(EMPTY_MODULE))
}))

runCliTests()
