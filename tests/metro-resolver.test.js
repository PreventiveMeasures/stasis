import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { createMetroResolver } from '../stasis/src/metro-resolver.js'
import { resolveConditions } from '../stasis/src/resolve-fields.js'
import { fixturePath, readBundle } from './files.helper.js'
import { entry, fieldResolver, fx, fxPackage, ifMetro, shown } from './resolve-fields.helper.js'
import { runCliSync } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// The project's metro-resolver through the adapter (--metro-resolver), and the built-in resolver as --metro drives it,
// which each case must resolve alike: [label, from, specifier, expected, { platform = 'ios', mainFields, esm: from an
// ESM import }].
const browserMain = ['browser', 'main']
const nodeFirstInternal = fxPackage('nodefirst', 'internal.js')
const redir = fxPackage('redir', 'index.js')
const shim = fxPackage('builtinshim', 'index.js')
const metroOrder = join(fx, 'src', 'metro-order.mjs')

const CASES = {
  'relative imports, package entries and browser maps': [
    ['relative import + platform suffix', entry, './Button', 'src/Button.ios.js'],
    ['directory main over exports', entry, './dirpkg', 'src/dirpkg/real.js'],
    ['package main points at a directory', entry, 'dirmain', 'node_modules/dirmain/inner/index.js'],
    ['mainFields order (react-native wins)', entry, 'entryfields', 'node_modules/entryfields/rn.js'],
    ['browser map redirects the package entry', entry, 'entryredir', 'node_modules/entryredir/browser.js'],
    ['conflicting redirect: earlier mainField wins', entry, 'conflict', 'node_modules/conflict/rn.js'],
    ['browser object map redirects a subpath', redir, './node-only.js', 'node_modules/redir/browser-only.js'],
    ['browser false (relative) -> empty', redir, './gone.js', '<empty>'],
    ['browser false (bare) -> empty', redir, 'leftpad', '<empty>'],
    ['dotted bare specifier shimmed', redir, 'socket.io', 'node_modules/redir/shim.js'],
    ['exports wins over browser main, honoring conditions', entry, 'exportswins', 'node_modules/exportswins/rn.js'],
    // A `node` branch first in `exports` (and `imports`): Metro never asserts `node`.
    ['node-first exports: never the node branch', entry, 'nodefirst', 'node_modules/nodefirst/rn.js'],
    ['node-first #imports: never the node branch', nodeFirstInternal, '#target', 'node_modules/nodefirst/rn.js'],
    ['a relative import of nothing', entry, './does-not-exist', null],
    ['a package not installed', entry, 'no-such-package', null],
  ],

  // Metro's own order for a bare specifier (the redirect of the package closest to the candidate path, before that
  // package's `exports`; a nested package.json counting as that package; the file fallback from an `exports` miss; the
  // importer's own `exports` for its own name; the next node_modules up from a copy that resolves to nothing) and for a
  // path (the redirect of the package closest to the target, not the importer's), each a real package's shape.
  'Metro\'s order around exports, nested package.json files and fallbacks': [
    // @noble/hashes 1.x: browser { "./crypto": "./crypto.js" } wins over exports' `import` branch.
    ['the package\'s browser map redirects a subpath before its exports', fxPackage('exportsbrowser', 'esm/utils.js'), 'exportsbrowser/crypto', 'node_modules/exportsbrowser/crypto.js', { esm: true }],
    // rpc-websockets: exports serve only browser/node, so main through the browser map.
    ['an exports miss falls back to main and the browser map', entry, 'exportsfallback', 'node_modules/exportsfallback/dist/index.browser.cjs'],
    // `./*` maps `./dir/subdir` to the directory, no file: Metro falls back to it, and its index.
    ['an exports miss on a directory subpath falls back to its index', entry, '@org/exportsdir/dir/subdir', 'node_modules/@org/exportsdir/dir/subdir/index.js'],
    // ox: sub/package.json, not the root exports, decides `nestedsub/sub`.
    ['a subpath directory\'s own package.json hides the root exports', metroOrder, 'nestedsub/sub', 'node_modules/nestedsub/_cjs/sub.js', { esm: true }],
    ['the root still resolves through exports', metroOrder, 'nestedsub', 'node_modules/nestedsub/_esm/index.js', { esm: true }],
    ['a relative import takes the map of the package closest to its target', fxPackage('nestedmap', 'index.js'), './lib/a', 'node_modules/nestedmap/lib/b.js'],
    // outer/node_modules/dup holds no package.json and no index; outer/node_modules/broken's main is missing.
    ['a directory that resolves to nothing gives way to the next node_modules up', fxPackage('outer', 'index.js'), 'dup', 'node_modules/dup/index.js'],
    ['a package whose main is missing ends the lookup, its root index aside', fxPackage('outer', 'index.js'), 'broken', null],
    ['a package imports its own name through its own exports', join(fx, 'packages', 'selfpkg', 'index.js'), 'selfpkg/feature', 'packages/selfpkg/feature.js'],
    // Metro takes a relative key's bare target as a path in the package (redirectModulePath), so misses.
    ['a relative key mapped to a bare name resolves nowhere', fxPackage('relbare', 'index.js'), './impl', null],
  ],

  // An asset (Metro's assetExts) is it or its scale variants, the lowest path taken; one named by its scale (`@2x`)
  // Metro refuses.
  'assets, by path and by package maps': [
    ['an asset with only a scale variant resolves to it', entry, './img/scaleonly.png', 'src/img/scaleonly@3x.png'],
    ['an asset beside its scale variants resolves to itself', entry, './img/withbase.png', 'src/img/withbase.png'],
    ['an asset of several scale variants resolves to the lowest path', entry, './img/multi.png', 'src/img/multi@1.5x.png'],
    ['an asset named by its scale resolves nowhere', entry, './img/direct@2x.png', null],
    ['an exports target naming an asset resolves to its scale variant', entry, 'exportsasset/logo', 'node_modules/exportsasset/logo@3x.png'],
    ['an imports target naming an asset resolves to its scale variant', fxPackage('exportsasset', 'index.js'), '#icon', 'node_modules/exportsasset/icon@2x.png'],
  ],

  'on web, react-native and browser asserted, and neither node': [
    ['exports', entry, 'nodefirst', 'node_modules/nodefirst/browser.js', { platform: 'web' }],
    // It has no browser branch: react-native, as Metro takes it.
    ['imports', nodeFirstInternal, '#target', 'node_modules/nodefirst/rn.js', { platform: 'web' }],
  ],

  'platform suffixes: name.<platform>.ext, then .native off web': [
    ['android', entry, './Button', 'src/Button.android.js', { platform: 'android' }],
    ['a native platform with no file of its own', entry, './Button', 'src/Button.native.js', { platform: 'windows' }],
    ['web', entry, './Button', 'src/Button.js', { platform: 'web' }],
  ],

  'Node builtins, unless installed or mapped by the browser map': [
    ['node:path', entry, 'node:path', '<builtin>'],
    ['fs', entry, 'fs', '<builtin>'],
    ['mapped to false', shim, 'crypto', '<empty>'],
    ['mapped to a file of the package', shim, 'fs', 'node_modules/builtinshim/fs-shim.js'],
    ['mapped to another package', shim, 'buffer', 'node_modules/shimpkg/index.js'],
    ['not mapped', shim, 'path', '<builtin>'],
    ['a package of the name is installed', entry, 'buffer', 'node_modules/buffer/index.js'],
    ['a package of the name is installed, on web', entry, 'buffer', 'node_modules/buffer/index.js', { platform: 'web' }],
    ['node: names the builtin, a package installed or not', entry, 'node:buffer', '<builtin>'],
    ['mapped to false, a package of the name installed', fxPackage('nobuffer', 'index.js'), 'buffer', '<empty>'],
  ],

  // Metro's getPackageEntryPoint, where it parts from esbuild, which --mainFields follows (resolve-fields.test.js).
  'the browser map redirects the package entry by Metro\'s variants of it, in its order': [
    // main "./stream.js", browser { "stream": "./vendor/sb.js" }.
    ['a bare key redirects the entry', entry, 'streampkg', 'node_modules/streampkg/vendor/sb.js', { mainFields: browserMain }],
    // main "./fe.js", browser { "./fe.js": false }; main "./buf.js", browser { "buf": false }.
    ['false keeps main', entry, 'entryfalse', 'node_modules/entryfalse/fe.js', { mainFields: browserMain }],
    ['false for a bare key keeps main', entry, 'barefalse', 'node_modules/barefalse/buf.js', { mainFields: browserMain }],
    // main "./stream.js", browser { "stream.js": "./a.js", "./stream": "./b.js" }: ./-prefixed variants come first.
    ['of competing keys, the first variant wins', entry, 'dualkey', 'node_modules/dualkey/b.js', { mainFields: browserMain }],
    // main "./x.js", browser { "x.js": "./A.js", "./x": false }.
    ['false on the first variant ends the lookup', entry, 'strfalse', 'node_modules/strfalse/x.js', { mainFields: browserMain }],
    // main "./stream.js", browser { "stream.json": "./x.js" }.
    ['no variant swaps the extension for .json', entry, 'jsonkey', 'node_modules/jsonkey/stream.js', { mainFields: browserMain }],
    // main "./stream.js", browser { "./stream.js.js": "./x.js" }.
    ['a variant appends an extension', entry, 'dblext', 'node_modules/dblext/x.js', { mainFields: browserMain }],
    // main "./index" with only index.ios.js on disk, browser { "./index.ios.js": false }.
    ['a platform-suffixed candidate is redirected too', entry, 'sfxfalse', '<empty>', { mainFields: browserMain }],
    // main "./crypto.js", react-native { "crypto": "./crypto-rn.js" }.
    ['an object-valued react-native field redirects too', entry, 'rnbare', 'node_modules/rnbare/crypto-rn.js'],
  ],
}

const createBuiltin = ({ platform, mainFields, extras }) => fieldResolver({ platform, mainFields, extras, metro: true })
// metro-resolver adds browser on web itself, from its per-platform map.
const createAdapter = ({ platform, mainFields }) => createMetroResolver({ projectDir: fx, platform, mainFields, conditionNames: ['react-native'] })

for (const [name, cases] of Object.entries(CASES)) {
  for (const [how, create, options] of [['the built-in resolver', createBuiltin, {}], ['metro-resolver', createAdapter, ifMetro]]) {
    test(`--metro by ${how}: ${name}`, options, (t) => {
      for (const [label, from, specifier, expected, { platform = 'ios', mainFields = ['react-native', 'browser', 'main'], esm = false } = {}] of cases) {
        // As fieldResolverFor asserts them.
        const extras = platform === 'web' ? ['react-native', 'browser'] : ['react-native']
        const resolve = create({ platform, mainFields, extras })
        t.assert.equal(shown(fx, resolve(from, specifier, new Set(resolveConditions(esm ? 'module' : 'commonjs', extras)))), expected, label)
      }
    })
  }
}

test('a missing metro-resolver throws with actionable guidance', withTmp((t, tmp) => {
  t.assert.throws(() => createMetroResolver({ projectDir: tmp, platform: 'ios' }), /couldn't load 'metro-resolver'.*--metro-resolver/su)
}))

for (const [name, entries, platforms] of [
  ['the fixture\'s entry', ['src/entry.js'], ['ios', 'android']],
  ['a node-first exports map, every platform', ['src/entry-node-first.js'], ['ios', 'android', 'web']],
]) {
  test(`buildBundle --metro --metro-resolver matches the built-in resolver on ${name}`, ifMetro, async (t) => {
    const options = { cwd: fx, entries, metro: true, platforms }
    const builtin = await buildBundle(options)
    const viaMetro = await buildBundle({ ...options, metroResolver: true })
    t.assert.deepStrictEqual([...viaMetro.sources.keys()].toSorted(), [...builtin.sources.keys()].toSorted())
    t.assert.deepStrictEqual(viaMetro.imports, builtin.imports)
    t.assert.ok(!builtin.sources.has('node_modules/nodefirst/node.js'))
  })
}

test('CLI: bundle --metro --metro-resolver writes a bundle + lockfile that round-trip', ifMetro, withTmp((t, tmp) => {
  const out = join(tmp, 'metro.br')
  const lock = join(tmp, 'metro.lock.json')
  const r = runCliSync(['bundle', '--metro', '--metro-resolver', '--platforms=ios,android', `--lockfile=${lock}`, `--output=${out}`, 'src/entry.js'], { cwd: fx })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.ok(readBundle(out).sources.size > 0)
  // The companion lockfile mirrors the bundle: diff reports no differences (exit 0).
  t.assert.equal(runCliSync(['diff', '--stat', out, lock]).status, 0)
}))

test('CLI: --metro-resolver requires --metro', (t) => {
  t.assert.match(runCliSync(['bundle', '--metro-resolver', 'src/entry.js'], { cwd: fx }).stderr, /--metro-resolver is only valid with --metro/u)
})

test('CLI: bundle --metro --metro-resolver carries a .tsx dep without --jsx and stasis build transforms it', ifMetro, withTmp((t, tmp) => {
  // A package whose React Native entry is a .tsx source, as react-native-safe-area-context's is.
  const cwd = fixturePath('jsx-tsx-dep')
  const out = join(tmp, 'out.br')
  const r = runCliSync(['bundle', '--metro', '--metro-resolver', '--platforms=ios,android', `--output=${out}`, 'src/entry.js'], { cwd })
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = readBundle(out)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['node_modules/safe-area-like/src/index.tsx', 'src/entry.js'])
  t.assert.equal(bundle.formats.get('node_modules/safe-area-like/src/index.tsx'), 'generic-typescript')

  // esbuild picks the tsx loader from the extension: the TS annotation stripped, the JSX transformed.
  const built = join(tmp, 'out.js')
  const b = runCliSync(['build', `--output=${built}`, out, 'src/entry.js'], { cwd })
  t.assert.equal(b.status, 0, b.stderr)
  t.assert.match(readFileSync(built, 'utf8'), /createElement\(View,\s*null,\s*"safe"\)/u)
}))
