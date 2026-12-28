import { describe, test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeBundleJson, writeJson, writeTree } from './files.helper.js'
import { ASSETS, bundleOf, captureEnv, dropLock, pluginOpts, pluginTests, readCaptured, readLock, stasisEnv } from './plugin-tests.helper.js'
import { CONCURRENCY, spawnNode } from './spawn.helper.js'

const esbuild = pluginTests({
  name: 'esbuild',
  output: 'entry.js',
  esm: true,
  imported: (name) => new RegExp(`from "${name}"`),
  missing: /file not attested in bundle: file:.*\/src\/hello\.js/,
})
const { build, capture, load, fails, inFixture, cleanDir, roundTrip, leavesLockfile, rejects, failsClosed, defers, builtinsNotRedirected } = esbuild

describe('StasisEsbuild (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  esbuild.coreTests()
  esbuild.sharedTests()
  esbuild.lockTests()

  defers('bundle=load defers Node built-ins to esbuild instead of looking them up in the bundle', ['node:constants', 'path'])
  defers('bundle=load defers user externals (electron) to esbuild instead of looking them up in the bundle', ['electron'], { STASIS_TEST_ESBUILD_EXTERNAL: '["electron"]' })

  builtinsNotRedirected("bundle=load for Node does not follow a tampered bundle's edge for a built-in", {
    async check(t, dir, env) {
      const emitted = await build(t, dir, env)
      for (const name of ['fs', 'node:fs']) t.assert.match(emitted, new RegExp(`from "${name}"`))
      t.assert.doesNotMatch(emitted, /greet/)
    },
  })
  test('bundle=load for Node serves the file an alias maps a built-in to', inFixture('full', async (t, dir) => {
    writeTree(dir, {
      'src/shim.js': "export const readFileSync = () => 'shimmed'\n",
      'src/entry.js': "import { readFileSync } from 'fs'\nconsole.log(readFileSync())\n",
    })
    dropLock(dir)
    t.assert.match(await roundTrip(t, dir, { STASIS_TEST_ESBUILD_ALIAS: '{"fs":"./src/shim.js"}' }), /shimmed/)
  }))

  leavesLockfile('lock=frozen succeeds with a committed .json import', { fixture: 'json', env: stasisEnv({ lock: 'frozen' }) })

  rejects('lock=add rejects a changed package.json version', {
    files: { 'package.json': { name: 'stasis-esbuild-full', version: '99.99.99', private: true, type: 'module' } },
    env: stasisEnv({ lock: 'add' }),
    reason: /module identity mismatch for '\.': artifact records 'stasis-esbuild-full@0\.0\.0', package\.json has 'stasis-esbuild-full@99\.99\.99'/,
  })
  rejects('config scope conflict with env is reported', {
    env: stasisEnv({ lock: 'frozen', scope: 'node_modules' }),
    reason: /Flags\/env can not override stasis\.config\.json/,
  })

  test('lock=replace drops stale entries from the previous lockfile', inFixture('full', async (t, dir) => {
    const committed = readLock(dir)
    const stale = structuredClone(committed)
    stale.sources['.'].files['src/stale.js'] = 'sha512-deadbeef'
    stale.entries.push('src/stale.js')
    writeJson(join(dir, 'stasis.lock.json'), stale)

    await build(t, dir, stasisEnv({ lock: 'replace' }))
    t.assert.deepStrictEqual(readLock(dir), committed)
  }))

  test('bundle=replace rewrites a bundle that had stale orphan entries', inFixture('full', async (t, dir) => {
    await capture(t, dir)
    const captured = readCaptured(dir)
    const stale = structuredClone(captured)
    stale.sources['.'].files['src/orphan.js'] = 'export const x = 0\n'
    writeBundleJson(bundleOf(dir), stale)

    await build(t, dir, stasisEnv({ lock: 'replace', bundle: 'replace', bundleFile: bundleOf(dir) }))
    t.assert.deepStrictEqual(readCaptured(dir), captured)
  }))

  test('a stylesheet is code, attested as css with its @import, no resources entry needed', inFixture('full', async (t, dir) => {
    writeTree(dir, {
      'src/styles.css': '@import "./base.css";\n.x { color: red }\n',
      'src/base.css': '.base { margin: 0 }\n',
      'src/entry.js': "import './styles.css'\nimport { greet } from './hello.js'\nconsole.log(greet('world'))\n",
    })
    dropLock(dir)
    await build(t, dir, stasisEnv({ lock: 'add' }))
    const { imports, formats } = readLock(dir)
    t.assert.equal(formats['src/styles.css'], 'css')
    t.assert.equal(formats['src/base.css'], 'css')
    t.assert.equal(imports['*']['src/styles.css']['./base.css'], 'src/base.css')
  }))

  // ----- The file loader: binary assets copied to the output -----------------------------

  const assets = pluginOpts({ resources: ASSETS })
  const frozenAssets = pluginOpts({ lock: 'frozen', resources: ASSETS })

  leavesLockfile('file-loader frozen run passes against committed asset hashes', { fixture: 'assets', env: frozenAssets })
  rejects('file-loader frozen run rejects a tampered asset', {
    fixture: 'assets',
    files: { 'src/icon.svg': '<svg>tampered</svg>\n' },
    env: frozenAssets,
    reason: /Conflict for "src\/icon\.svg"/,
  })

  // By the edges recorded to them, and with the loader the build has for them, which names the file it emits by a hash of
  // its bytes: served others, or as JS, the output would differ.
  test('bundle=load round-trips resource imports (png/svg) from a clean dir', inFixture('assets', (t, dir) => roundTrip(t, dir, assets)))

  failsClosed("bundle=load fails closed when a resource's bytes are dropped from the bundle (no silent disk fallback)", {
    fixture: 'assets',
    env: assets,
    drop: ({ sources }) => { delete sources['.'].files['src/logo.png'] },
    reason: /file not attested in bundle: file:.*\/src\/logo\.png/,
  })

  // ----- Resolution parity: imports esbuild fails or disables --------------------------
  //
  // The plugin re-resolves every import with build.resolve(). Two results of that API must go back to esbuild rather than
  // be returned: a failure (esbuild tolerates one inside try/catch) and an import a `browser` field maps to `false` (the
  // API drops esbuild's "disabled" flag). What a capture emits is held to a build without the plugin, byte for byte. The
  // entries are .mjs: a plugin-resolved .js in a "type": "module" package loses node-mode interop (`__toESM(x, 1)`), a
  // separate divergence these tests don't cover.

  const ENTRY = 'src/entry.mjs'
  const BROWSER = { STASIS_TEST_ESBUILD_PLATFORM: 'browser' }
  const plainBuild = (t, dir, env) => build(t, dir, { STASIS_TEST_PRELOAD: '0', STASIS_TEST_ESBUILD_PLAIN: '1', ...env }, ENTRY)
  // A capture that emits what the plain build does -> that.
  const plainCapture = async (t, dir, env) => {
    const plain = await plainBuild(t, dir, env)
    t.assert.equal(await capture(t, dir, env, ENTRY), plain)
    return plain
  }

  // debug@4's src/node.js does `try { require('supports-color') } catch {}`, which esbuild leaves as is where it can't
  // resolve it.
  test('a require() esbuild cannot resolve inside try/catch is tolerated as without the plugin (no edge)', inFixture('optional-require', async (t, dir) => {
    const captured = await plainCapture(t, dir)
    t.assert.match(captured, /require\("supports-color"\)/, 'the miss stays a runtime require')
    t.assert.deepStrictEqual(readLock(dir).imports['*'], { 'src/entry.mjs': { 'fake-debug': 'node_modules/fake-debug/src/node.js' } })
    t.assert.equal(await load(t, cleanDir(dir), {}, ENTRY), captured, 'load mode has no edge to serve either')
  }))

  // Of the browser-map package's imports, its package.json maps ./lib/server.js, fs and the installed node-only to `false`.
  test('platform=browser: imports a `browser` field maps to false are disabled as without the plugin, never bundled or attested', inFixture('browser-map', async (t, dir) => {
    const captured = await plainCapture(t, dir, BROWSER)
    t.assert.match(captured, /\(disabled\):node_modules\/browser-map\/lib\/server\.js/)
    t.assert.match(captured, /\(disabled\):fs/)
    t.assert.match(captured, /\(disabled\):node_modules\/node-only\/index\.js/)
    t.assert.doesNotMatch(captured, /SERVER-ONLY-CODE|NODE-ONLY-CODE/)

    // Every disabled edge points at the one attested empty module; the real files are never attested.
    const { sources, modules, imports, formats } = readLock(dir)
    t.assert.deepStrictEqual(imports['*']['node_modules/browser-map/index.js'], {
      './lib/server.js': '.stasis/empty-module.js',
      './lib/shared.js': 'node_modules/browser-map/lib/shared.js',
      fs: '.stasis/empty-module.js',
      'node-only': '.stasis/empty-module.js',
    })
    t.assert.deepStrictEqual(Object.keys(modules), ['node_modules/browser-map'])
    t.assert.deepStrictEqual(Object.keys(modules['node_modules/browser-map'].files).toSorted(), ['index.js', 'lib/shared.js'])
    t.assert.match(sources['.'].files['.stasis/empty-module.js'], /^sha512-/)
    t.assert.equal(formats['.stasis/empty-module.js'], 'commonjs')
    t.assert.equal(readCaptured(dir).sources['.'].files['.stasis/empty-module.js'], '')

    t.assert.equal(await build(t, dir, { ...stasisEnv({ lock: 'frozen' }), ...BROWSER }, ENTRY), captured, 'a frozen build attests the same graph')
  }))

  // It renders as one `.stasis/empty-module.js` module rather than esbuild's per-import `(disabled):` ones, so the bytes
  // differ from a capture's; what the output evaluates to doesn't.
  test('platform=browser: bundle=load serves the empty module for disabled imports from a clean dir', inFixture('browser-map', async (t, dir) => {
    await capture(t, dir, BROWSER, ENTRY)
    const clean = cleanDir(dir)
    const replayed = await load(t, clean, BROWSER, ENTRY)
    t.assert.match(replayed, /"\.stasis\/empty-module\.js"\(\) \{/)
    t.assert.doesNotMatch(replayed, /SERVER-ONLY-CODE|NODE-ONLY-CODE/)

    for (const { status, stdout, stderr } of await Promise.all([dir, clean].map((built) => spawnNode([join(built, 'dist', 'entry.js')])))) {
      t.assert.equal(status, 0, stderr)
      t.assert.equal(stdout, '{"server":{},"fs":{},"nodeOnly":{},"shared":"shared"}\n')
    }
  }))

  // A build without the plugin, a capture and a load emit the same stylesheet -> that, and the edges captured.
  const stylesheet = async (t, dir, env) => {
    const read = (built) => readFileSync(join(built, 'dist', 'entry.css'), 'utf8')
    await plainBuild(t, dir, env)
    const css = read(dir)
    await capture(t, dir, env, ENTRY)
    t.assert.equal(read(dir), css)
    const clean = cleanDir(dir)
    await load(t, clean, env, ENTRY)
    t.assert.equal(read(clean), css)
    return { css, edges: readLock(dir).imports['*'] }
  }

  // A CSS importer takes a module of esbuild's `empty` loader, a disabled one's, not of its `js` one.
  test('platform=browser: disabled CSS @import and url() replay at bundle=load', inFixture('browser-map', async (t, dir) => {
    writeTree(join(dir, 'node_modules/css-map'), {
      'package.json': { name: 'css-map', version: '1.0.0', main: './index.js', browser: { './server.css': false, './server.png': false } },
      'index.js': "require('./style.css')\n",
      'style.css': '@import "./server.css";\n.a { color: red; background: url(./server.png) }\n',
      'server.css': '.server-only { color: blue }\n',
      'server.png': 'PNG',
    })
    writeTree(dir, { [ENTRY]: "import 'css-map'\n" })
    const { css, edges } = await stylesheet(t, dir, { ...BROWSER, ...pluginOpts({ resources: ['png'] }) })
    t.assert.doesNotMatch(css, /server-only/)
    t.assert.deepStrictEqual(edges['node_modules/css-map/style.css'], { './server.css': '.stasis/empty-module.js', './server.png': '.stasis/empty-module.js' })
  }))

  // esbuild gives `./icons.svg#check` back as the file and the suffix `#check`, which load mode takes from the specifier.
  test("a stylesheet URL's query and fragment survive capture and bundle=load", inFixture('browser-map', async (t, dir) => {
    writeTree(dir, {
      [ENTRY]: "import './styles.css'\n",
      'src/styles.css': ".x { background: url('./icons.svg#check'), url(./f.woff2?v=2#iefix) }\n",
      'src/icons.svg': '<svg/>',
      'src/f.woff2': 'WOFF2',
    })
    const { css, edges } = await stylesheet(t, dir, pluginOpts({ resources: ['svg', 'woff2'] }))
    t.assert.match(css, /icons-[A-Z0-9]+\.svg#check"/u)
    t.assert.match(css, /f-[A-Z0-9]+\.woff2\?v=2#iefix"/u)
    t.assert.deepStrictEqual(edges['src/styles.css'], { './icons.svg#check': 'src/icons.svg', './f.woff2?v=2#iefix': 'src/f.woff2' })
  }))

  test('platform=node: `browser` field maps stay inert, as without the plugin', inFixture('browser-map', async (t, dir) => {
    t.assert.match(await plainCapture(t, dir), /SERVER-ONLY-CODE/)
    const { sources, modules, imports } = readLock(dir)
    t.assert.equal(imports['*']['node_modules/browser-map/index.js']['./lib/server.js'], 'node_modules/browser-map/lib/server.js')
    t.assert.match(modules['node_modules/node-only'].files['index.js'], /^sha512-/)
    t.assert.equal(sources['.'].files['.stasis/empty-module.js'], undefined)
  }))

  test('a disabled import refuses a real file at the reserved empty-module path', inFixture('browser-map', async (t, dir) => {
    writeTree(dir, { '.stasis/empty-module.js': "module.exports = 'REAL'\n" })
    await fails(t, dir, { ...captureEnv(dir), ...BROWSER }, /reserved path \.stasis\/empty-module\.js/, ENTRY)
  }))
})
