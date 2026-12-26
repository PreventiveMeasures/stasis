import { test } from 'node:test'
import { symlinkSync } from 'node:fs'
import { join } from 'node:path'

import { diskHost } from '@exodus/stasis-core/host'

import { createFieldResolver, resolveConditions } from '../stasis/src/resolve-fields.js'
import { scan } from '../stasis/src/scan.js'
import { loadTsconfigPaths, resolveTypescriptFallback, typescriptSiblings } from '../stasis/src/resolve-typescript.js'
import { writeTree } from './files.helper.js'
import { entry, fieldResolver, fx, fxPackage, posixRelative, shown } from './resolve-fields.helper.js'
import { withTmp } from './tmp.helper.js'

// The built-in resolver as --mainFields drives it: [from, specifier, expected, fieldResolver()'s options]. How --metro
// drives it is held to the real metro-resolver in metro-resolver.test.js.
const redir = fxPackage('redir', 'index.js')
const shim = fxPackage('builtinshim', 'index.js')
const nobuffer = fxPackage('nobuffer', 'index.js')
const nodeFirstInternal = fxPackage('nodefirst', 'internal.js')
const selfpkg = join(fx, 'packages', 'selfpkg', 'index.js')
const browserMain = { mainFields: ['browser', 'main'] }
const mainOnly = { mainFields: ['main'] }

const CASES = {
  'a relative import resolves with extension probing': [[entry, './Button', 'src/Button.js']],
  'platform suffixes: name.<platform>.ext beats name.native.ext beats name.ext': [
    [entry, './Button', 'src/Button.ios.js', { platform: 'ios' }],
    [entry, './Button', 'src/Button.android.js', { platform: 'android' }],
  ],
  'web excludes the .native variant': [[entry, './Button', 'src/Button.js', { platform: 'web', extras: ['browser'] }]],
  'a native platform with no platform-specific file falls back to .native': [[entry, './Button', 'src/Button.native.js', { platform: 'windows' }]],
  // dirpkg has main "./real.js", exports "./exp.js" and a stray index.js: Node reads exports only for a package's name.
  'a relative directory import honours package.json main even when exports is present': [[entry, './dirpkg', 'src/dirpkg/real.js']],
  'a package whose main points at a directory resolves that directory index (LOAD_AS_DIRECTORY)': [[entry, 'dirmain', 'node_modules/dirmain/inner/index.js']],

  'mainFields select the package entry in order (react-native > browser > main)': [
    [entry, 'entryfields', 'node_modules/entryfields/rn.js'],
    [entry, 'entryfields', 'node_modules/entryfields/browser.js', { ...browserMain, extras: ['browser'] }],
    [entry, 'entryfields', 'node_modules/entryfields/main.js', mainOnly],
  ],
  // main "./lib/index.js", browser { "./lib/index": "./browser.js" }.
  'a browser map redirects the package entry, matching the extensionless variant': [[entry, 'entryredir', 'node_modules/entryredir/browser.js']],
  // main "server.js", browser { "server.js": "./client.js" }.
  'an entry browser-map redirect matches a key written without a leading ./': [[entry, 'noslash', 'node_modules/noslash/client.js', browserMain]],
  // As esbuild and browser-resolve have it, where Metro doesn't: a bare key remaps the module of the name as the package
  // imports it, not its entry. main "./stream.js", browser { "stream": "./vendor/sb.js" }; main "./buf.js", browser
  // { "buf": false }.
  'a bare browser-map key does not redirect or empty a same-basename package entry': [
    [entry, 'streampkg', 'node_modules/streampkg/stream.js', browserMain],
    [entry, 'barefalse', 'node_modules/barefalse/buf.js', browserMain],
  ],
  // main "./fe.js", browser { "./fe.js": false }: esbuild's reading too, and not Metro's.
  'a browser-map false on the package entry disables it (empty module)': [[entry, 'entryfalse', '<empty>', browserMain]],
  // Both its react-native and its browser object map "./main.js".
  'on a conflicting redirect key, the earlier mainField wins (react-native over browser)': [[entry, 'conflict', 'node_modules/conflict/rn.js']],

  'browser object map redirects a relative subpath to another file': [[redir, './node-only.js', 'node_modules/redir/browser-only.js']],
  'browser object map false redirect resolves to an empty module': [
    [redir, './gone.js', '<empty>'],
    [redir, 'leftpad', '<empty>'],
  ],
  'a browser map redirect target resolves against the package root, not the importer dir': [
    [fxPackage('redir', 'lib/inner.js'), '../node-only.js', 'node_modules/redir/browser-only.js'],
  ],
  // browser { "socket.io": "./shim.js", "lodash.merge": false }.
  'a dotted bare specifier in the browser map is matched as bare, not as a relative path': [
    [redir, 'socket.io', 'node_modules/redir/shim.js'],
    [redir, 'lodash.merge', '<empty>'],
  ],

  'exports wins over a legacy browser main field, honoring conditions': [
    [entry, 'exportswins', 'node_modules/exportswins/rn.js', { extras: ['react-native'] }],
    [entry, 'exportswins', 'node_modules/exportswins/def.js'],
  ],
  // Its exports, and its `#target` import, list `node` first, then browser, react-native and default (uuid's shape). Each
  // as the bundler asserting the same conditions picks it: esbuild and webpack for browser, Metro for react-native.
  'a node-first exports map resolves to the extras, then default, never node': [
    [entry, 'nodefirst', 'node_modules/nodefirst/default.js'],
    [entry, 'nodefirst', 'node_modules/nodefirst/browser.js', { extras: ['browser'] }],
    [entry, 'nodefirst', 'node_modules/nodefirst/rn.js', { extras: ['react-native'] }],
    // Both, as Metro on web asserts them: the map's key order decides.
    [entry, 'nodefirst', 'node_modules/nodefirst/browser.js', { extras: ['react-native', 'browser'] }],
    [nodeFirstInternal, '#target', 'node_modules/nodefirst/default.js'],
    [nodeFirstInternal, '#target', 'node_modules/nodefirst/rn.js', { extras: ['react-native'] }],
  ],

  // Replacing Node's modules is what the browser field is for, so its map comes before the builtins: { "crypto": false,
  // "fs": "./fs-shim.js", "buffer": "shimpkg" }.
  'the browser map can disable or shim a Node builtin (it wins over the builtin check)': [
    [shim, 'crypto', '<empty>'],
    [shim, 'fs', 'node_modules/builtinshim/fs-shim.js'],
    [shim, 'buffer', 'node_modules/shimpkg/index.js'],
    [shim, 'path', '<builtin>'],
  ],
  // As esbuild (platform browser) and webpack 5 bundle it.
  'a bare builtin name resolves to the installed package of that name (no Node builtins off Node)': [
    [entry, 'buffer', 'node_modules/buffer/index.js'],
    [entry, 'buffer', 'node_modules/buffer/index.js', { mainFields: ['browser', 'module', 'main'], extras: ['browser'] }],
  ],
  // Its exports { ".": { browser, default } } have no `./types`, a builtin's subpath, which falls back to the builtin.
  'an installed builtin-named package with exports resolves through them, under the bundler conditions': [
    [entry, 'util', 'node_modules/util/util-browser.js', { extras: ['browser'] }],
    [entry, 'util', 'node_modules/util/util.js'],
    [entry, 'util/types', '<builtin>'],
  ],
  'an uninstalled builtin and a node: specifier stay builtins, even with the package installed': [
    [entry, 'fs', '<builtin>'],
    [entry, 'node:path', '<builtin>'],
    [entry, 'node:buffer', '<builtin>'],
  ],
  'a browser-map false on a builtin name wins over the installed package, where the map is honoured': [
    [nobuffer, 'buffer', '<empty>'],
    [nobuffer, 'buffer', 'node_modules/buffer/index.js', mainOnly],
  ],

  'an unresolvable specifier returns null': [
    [entry, './does-not-exist', null],
    [entry, 'no-such-package', null],
  ],
  // As Node, esbuild and webpack 5 resolve a self-reference: before node_modules, by the nearest package.json's name, and
  // only through its exports.
  'a package imports its own name through its own exports, linked into no node_modules': [
    ...[undefined, mainOnly].flatMap((options) => [
      [selfpkg, 'selfpkg/feature', 'packages/selfpkg/feature.js', options],
      [selfpkg, 'selfpkg', 'packages/selfpkg/index.js', options],
      // Not in the exports: Node's ERR_PACKAGE_PATH_NOT_EXPORTED, never a file probe.
      [selfpkg, 'selfpkg/feature.js', null, options],
    ]),
    // Another package's file can't, nor can a package without exports (the fixture's root).
    [entry, 'selfpkg/feature', null],
    [entry, 'resolve-fields-fixture/src/Button.js', null],
  ],
  'the walk up to a package skips a directory named node_modules exactly, not one whose name only ends so': [
    [join(fx, 'odd', 'my-node_modules', 'app.js'), 'dep', 'odd/my-node_modules/node_modules/dep/index.js'],
  ],
}

for (const [name, cases] of Object.entries(CASES)) {
  test(name, (t) => {
    for (const [from, specifier, expected, options] of cases) {
      t.assert.equal(shown(fx, fieldResolver(options)(from, specifier)), expected, `${specifier} from ${posixRelative(fx, from)}, ${JSON.stringify(options)}`)
    }
  })
}

// The disk host, counting the reads made through it, each a read of what a lazy tree does not hold yet while `touching`,
// as a lazy tree's host counts them (`touches`).
function countingHost() {
  const counts = { reads: 0, touches: 0, touching: false }
  const host = new Proxy(diskHost, {
    get(target, key) {
      if (key === 'touches') return () => counts.touches
      const value = target[key]
      if (typeof value !== 'function') return value
      return (...args) => {
        counts.reads++
        if (counts.touching) counts.touches++
        return value.apply(target, args)
      }
    },
  })
  return { host, counts }
}

test('a resolver resolves a specifier once for each directory and conditions, and keeps in `kept`, for one after it, what read nothing a lazy tree does not hold yet', (t) => {
  const { host, counts } = countingHost()
  const resolver = (kept) => createFieldResolver({ conditions: resolveConditions('module'), mainFields: ['main'], host, kept })
  const kept = new Map()
  const first = resolver(kept)
  t.assert.equal(shown(fx, first(entry, './Button')), 'src/Button.js')
  const { reads } = counts
  t.assert.ok(reads > 0)
  t.assert.equal(shown(fx, first(join(fx, 'src', 'entry-polyfills.js'), './Button')), 'src/Button.js', 'from another file of the directory')
  t.assert.equal(shown(fx, resolver(kept)(entry, './Button')), 'src/Button.js', 'by a resolver after it')
  t.assert.equal(counts.reads, reads, 'neither read anything')
  // One that read what a lazy tree does not hold yet is not kept for another.
  counts.touching = true
  const touched = new Map()
  t.assert.equal(shown(fx, resolver(touched)(entry, './Button')), 'src/Button.js')
  t.assert.equal(touched.size, 0)
  const again = counts.reads
  resolver(touched)(entry, './Button')
  t.assert.ok(counts.reads > again, 'read again')
})

test('resolveConditions is a bundler base, import or require by format plus default, never node', (t) => {
  t.assert.deepStrictEqual(resolveConditions('module', ['browser']), ['import', 'default', 'browser'])
  t.assert.deepStrictEqual(resolveConditions('module-typescript'), ['import', 'default'])
  t.assert.deepStrictEqual(resolveConditions('commonjs', ['react-native']), ['require', 'default', 'react-native'])
  t.assert.deepStrictEqual(resolveConditions('commonjs', ['default', 'require']), ['require', 'default'])
})

test('the conditions of a call pick import or require', (t) => {
  const resolve = fieldResolver()
  t.assert.equal(shown(fx, resolve(entry, 'nodefirst/format', new Set(resolveConditions('module')))), 'node_modules/nodefirst/import.js')
  t.assert.equal(shown(fx, resolve(entry, 'nodefirst/format', new Set(resolveConditions('commonjs')))), 'node_modules/nodefirst/require.js')
})

test("scan hands a custom resolver resolveConditions' set for each parent's format; Node's own scan keeps node", (t) => {
  const nodeFirstFiles = (scanner) => [...scanner.files.keys()].map((url) => shown(fx, { url })).filter((file) => file.includes('nodefirst')).toSorted()
  const seen = new Map()
  const field = fieldResolver({ extras: ['browser'] })
  const resolve = (parent, specifier, conditions) => {
    seen.set(posixRelative(fx, parent), [...conditions])
    return field(parent, specifier, conditions)
  }
  const entries = [join(fx, 'src', 'entry-node-first.js')]
  const custom = scan(entries, { conditions: ['browser'], resolve })
  t.assert.deepStrictEqual(seen.get('src/entry-node-first.js'), resolveConditions('module', ['browser']))
  t.assert.deepStrictEqual(seen.get('node_modules/nodefirst/internal.js'), resolveConditions('commonjs', ['browser']))
  t.assert.deepStrictEqual(nodeFirstFiles(custom), ['node_modules/nodefirst/browser.js', 'node_modules/nodefirst/default.js', 'node_modules/nodefirst/internal.js'])
  // Without a custom resolver, Node's conditions: `node` wins whatever is added.
  t.assert.deepStrictEqual(nodeFirstFiles(scan(entries, { conditions: ['browser'] })), ['node_modules/nodefirst/internal.js', 'node_modules/nodefirst/node.js'])
})

test('scan records an edge to an installed builtin-named package, and a builtin edge where none is', (t) => {
  const resolve = fieldResolver({ extras: ['browser'] })
  const s = scan([join(fx, 'src', 'entry-polyfills.js')], { conditions: ['browser'], resolve }).toRelative(fx)
  const edges = Object.fromEntries(s.files.get('src/entry-polyfills.js').edges.map((e) => [e.spec, e.child ?? (e.builtin ? '<builtin>' : e.empty ? '<empty>' : null)]))
  t.assert.deepStrictEqual(edges, {
    buffer: 'node_modules/buffer/index.js',
    util: 'node_modules/util/util-browser.js',
    'util/types': '<builtin>',
    fs: '<builtin>',
    'node:buffer': '<builtin>',
    nobuffer: 'node_modules/nobuffer/index.js',
  })
  t.assert.deepStrictEqual(s.files.get('node_modules/nobuffer/index.js').edges.map((e) => [e.spec, Boolean(e.empty)]), [['buffer', true]])
  t.assert.deepStrictEqual(s.unresolved, [])
})

// --- TypeScript extension substitution (`typescript: true` / --typescript) ---

test('typescriptSiblings maps JS output extensions to their TS sources', (t) => {
  for (const [path, siblings] of Object.entries({
    './x.js': ['./x.ts', './x.tsx'],
    './x.jsx': ['./x.tsx', './x.ts'],
    './x.mjs': ['./x.mts'],
    './x.cjs': ['./x.cts'],
    './x': [],
    './x.ts': [],
    './x.json': [],
    './x.service': [],
    // A dotfile, with no extension.
    './.js': [],
    // Declarations are returned: whatever probes a candidate refuses one (the "never lands on a type declaration" tests).
    './x.d.js': ['./x.d.ts', './x.d.tsx'],
  })) t.assert.deepStrictEqual(typescriptSiblings(path), siblings, path)
})

const SOURCE = 'export const x: number = 1\n'
const TS_PACKAGES = {
  tspkg: { manifest: { main: './lib/main.js' }, sources: ['main.ts'] },
  exppkg: { manifest: { exports: { '.': './lib/main.js', './sub': { default: './lib/sub.js' } } }, sources: ['main.ts', 'sub.ts'] },
  rnpkg: { manifest: { 'react-native': './lib/native.js', main: './lib/main.js' }, sources: ['native.ts', 'main.ts'] },
}

// A project of TypeScript sources, and `files` over them, with packages of sources that name their unbuilt outputs: each
// linked from packages/ into node_modules, as a monorepo has it, and installed there as `<name>-installed`, which
// --typescript maps nothing in. Written by each test, as the workspace's tooling would scan .ts files in tests/fixtures.
//
// The body gets `resolve(specifier, { from, ...options })`: what a new resolver, --typescript but for `options`, has for it.
const withTsProject = (files, fn) => withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'ts-fields', version: '0.0.0' },
    'entry.ts': 'export {}\n',
    'only-ts.ts': SOURCE,
    'both.js': 'exports.x = 1\n',
    'both.ts': SOURCE,
    ...files,
  })
  for (const [name, { manifest, sources }] of Object.entries(TS_PACKAGES)) {
    const lib = Object.fromEntries(sources.map((file) => [`lib/${file}`, SOURCE]))
    writeTree(join(tmp, 'packages', name), { 'package.json': { name, version: '1.0.0', ...manifest }, ...lib })
    writeTree(join(tmp, 'node_modules', `${name}-installed`), { 'package.json': { name: `${name}-installed`, version: '1.0.0', ...manifest }, ...lib })
    symlinkSync(join('..', 'packages', name), join(tmp, 'node_modules', name))
  }
  const resolve = (specifier, { from = 'entry.ts', ...options } = {}) =>
    shown(tmp, createFieldResolver({ mainFields: ['main'], typescript: true, ...options })(join(tmp, from), specifier))
  return fn(t, tmp, resolve)
})

const asMetro = { mainFields: ['react-native', 'browser', 'main'], platform: 'ios', preferNative: true, metro: true }

// [specifier, expected, resolve()'s options].
for (const [name, cases, files] of [
  ['a missing x.js resolves to its x.ts sibling; an existing x.js wins', [
    ['./only-ts.js', 'only-ts.ts'],
    ['./both.js', 'both.js'],
    // Off by default.
    ['./only-ts.js', null, { typescript: undefined }],
  ]],
  // By its real path, in packages/, where the link leads.
  ['a package main naming a missing .js lands on its .ts source, but in node_modules', [
    ['tspkg', 'packages/tspkg/lib/main.ts'],
    ['tspkg-installed', null],
  ]],
  ['an importer in node_modules gets no mapping, even where its import leaves it', [
    ['../../../only-ts.js', null, { from: 'node_modules/tspkg-installed/lib/main.ts' }],
    // In node_modules by its path alone, being linked there.
    ['../../../only-ts.js', 'only-ts.ts', { from: 'node_modules/tspkg/lib/main.ts' }],
  ]],
  ['no mapping into a file directly in node_modules', [['./node_modules/loose.js', null]], { 'node_modules/loose.ts': SOURCE }],
  // rnpkg's react-native entry maps to native.ts, never to main's main.ts.
  ['--metro: the entry Metro picks, naming a missing .js, lands on its own .ts source', [
    ['rnpkg', 'packages/rnpkg/lib/native.ts', asMetro],
    ['./packages/rnpkg', 'packages/rnpkg/lib/native.ts', asMetro],
    ['./only-ts.js', 'only-ts.ts', asMetro],
    ['./both.js', 'both.js', asMetro],
    ['rnpkg-installed', null, asMetro],
    ['../../../only-ts.js', null, { ...asMetro, from: 'node_modules/tspkg-installed/lib/main.ts' }],
  ]],
  // As tsc orders them.
  ['substitution beats the appended-extension probe for a pathological x.js.ts', [['./weird.js', 'weird.ts']], { 'weird.ts': SOURCE, 'weird.js.ts': SOURCE }],
  // Node resolves a package with exports, and what it misses is mapped as a `main` is, as tsc's node16 rules map both.
  ['an exports target naming a missing .js lands on its .ts source (shared fallback)', [
    ['exppkg', 'packages/exppkg/lib/main.ts'],
    ['exppkg/sub', 'packages/exppkg/lib/sub.ts'],
    // Not in the exports, which the fallback never widens.
    ['exppkg/lib/main.js', null],
    ['exppkg-installed', null],
    ['exppkg-installed/sub', null],
    ['exppkg', null, { typescript: undefined }],
  ]],
  ["a '#' imports target naming a missing .js lands on its .ts source", [['#only', 'only-ts.ts']], {
    'package.json': { name: 'ts-fields', version: '0.0.0', imports: { '#only': './only-ts.js' } },
  }],
]) {
  test(`typescript: ${name}`, withTsProject(files, (t, _, resolve) => {
    for (const [specifier, expected, options] of cases) t.assert.equal(resolve(specifier, options), expected, `${specifier}, ${JSON.stringify(options)}`)
  }))
}

test("typescript: a package's entry fields naming unbuilt outputs outside it land on its sources, by its tsconfig", withTsProject({
  // Built into a directory it shares with others, so the package an output lies in maps none of them: the one naming it does.
  'packages/shared/package.json': { name: 'shared', main: '../../dist/shared/index.js', 'react-native': '../../dist/shared/index.native.js' },
  'packages/shared/tsconfig.json': { compilerOptions: { outDir: '../../dist/shared', rootDir: 'src' } },
  'packages/shared/src/index.ts': SOURCE,
  'packages/shared/src/index.native.ts': SOURCE,
}, (t, tmp, resolve) => {
  symlinkSync(join('..', 'packages', 'shared'), join(tmp, 'node_modules', 'shared'))
  t.assert.equal(resolve('shared', { mainFields: ['react-native', 'main'] }), 'packages/shared/src/index.native.ts')
  t.assert.equal(resolve('shared'), 'packages/shared/src/index.ts')
}))

test("typescript: a package importing its own name lands on the source of the unbuilt output its exports name, as tsc's self-name", withTsProject({
  // Linked into no node_modules, as pnpm leaves a workspace package: only its own name finds it.
  'packages/selfts/package.json': { name: '@s/selfts', type: 'module', exports: { '.': './dist/index.js', './util': { import: './dist/util.js' } } },
  'packages/selfts/tsconfig.json': { compilerOptions: { outDir: 'dist', rootDir: 'src' } },
  ...Object.fromEntries(['index.ts', 'util.ts', 'deep/x.ts'].map((file) => [`packages/selfts/src/${file}`, SOURCE])),
}, (t, tmp, resolve) => {
  const from = 'packages/selfts/src/deep/x.ts'
  const fallback = (specifier, conditions = ['import', 'default'], file = from) => {
    const hit = resolveTypescriptFallback(join(tmp, file), specifier, { conditions: new Set(conditions) })
    return hit === null ? null : posixRelative(tmp, hit)
  }
  for (const resolved of [fallback, (specifier) => resolve(specifier, { from, conditions: ['import', 'default'] })]) {
    t.assert.equal(resolved('@s/selfts'), 'packages/selfts/src/index.ts')
    t.assert.equal(resolved('@s/selfts/util'), 'packages/selfts/src/util.ts')
  }
  t.assert.equal(fallback('@s/selfts/util', ['require']), null, 'only through a branch its conditions take')
  t.assert.equal(fallback('@s/selfts/dist/util.js'), null, 'only through its exports')
  t.assert.equal(fallback('@s/selfts/util', undefined, 'entry.ts'), null, "only from the package's own files")
}))

test("typescript: an unbuilt output's source whose real path lies in node_modules is no target", withTsProject({
  'tsconfig.json': { compilerOptions: { outDir: 'dist', rootDir: 'src' } },
  'src/own.ts': SOURCE,
}, (t, tmp, resolve) => {
  symlinkSync(join('..', 'node_modules', 'tspkg-installed', 'lib', 'main.ts'), join(tmp, 'src', 'linked.ts'))
  t.assert.equal(resolve('./dist/own'), 'src/own.ts')
  t.assert.equal(resolve('./dist/linked'), null)
}))

test('typescript: no mapping to a sibling whose real path lies in node_modules, nor past it', withTsProject({}, (t, tmp, resolve) => {
  symlinkSync(join('node_modules', 'tspkg-installed', 'lib', 'main.ts'), join(tmp, 'linked.ts'))
  t.assert.equal(resolve('./linked.js'), null)
  // tsc picks linked.ts before linked.tsx, so with it refused nothing maps, in both resolvers alike.
  writeTree(tmp, { 'linked.tsx': SOURCE })
  t.assert.equal(resolve('./linked.js'), null)
  t.assert.equal(resolveTypescriptFallback(join(tmp, 'entry.ts'), './linked.js'), null)
}))

test("typescript: tsconfig paths map a '#' specifier before its imports, as tsc does", withTsProject({
  'package.json': { name: 'ts-fields', version: '0.0.0', imports: { '#only': './only-ts.js', '#both': './both.js' } },
  'tsconfig.json': { compilerOptions: { paths: { '#/*': ['./*'], '#only': ['./nowhere'], '#both': ['./only-ts'] } } },
}, (t, tmp) => {
  const typescriptPaths = loadTsconfigPaths(join(tmp, 'tsconfig.json'))
  const from = join(tmp, 'entry.ts')
  for (const metro of [false, true]) {
    const resolver = createFieldResolver({ mainFields: ['main'], metro, typescript: true, typescriptPaths })
    for (const [specifier, expected] of [
      ['#/only-ts.js', 'only-ts.ts'],
      ['#/only-ts', 'only-ts.ts'],
      // A `paths` target that misses falls through to `imports`.
      ['#only', 'only-ts.ts'],
      // Node's resolution through `imports` stands.
      ['#both', 'both.js'],
      ['#/missing', null],
    ]) t.assert.equal(shown(tmp, resolver(from, specifier)), expected, `${specifier}, metro: ${metro}`)
    t.assert.ok(resolver.missTargets(from, '#/missing').includes(join(tmp, 'missing')), `metro: ${metro}`)
  }
}))

test('typescript: tsconfig paths aliases resolve through typescriptPaths', withTsProject({
  'tsconfig.json': { compilerOptions: { paths: { '@app/*': ['./*'] } } },
  'only-js.js': 'exports.x = 1\n',
}, (t, tmp, resolve) => {
  const typescriptPaths = loadTsconfigPaths(join(tmp, 'tsconfig.json'))
  t.assert.equal(resolve('@app/only-ts.js', { typescriptPaths }), 'only-ts.ts')
  // An alias target completes to .js too: Node never probed it (shared dispatcher, as in scan).
  t.assert.equal(resolve('@app/only-js', { typescriptPaths }), 'only-js.js')
  // An alias never hijacks a resolution that succeeded.
  t.assert.equal(resolve('./both.js', { typescriptPaths }), 'both.js')
  t.assert.equal(resolve('@app/only-ts.js'), null)
}))
