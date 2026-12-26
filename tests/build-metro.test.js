// `stasis build --metro=PLATFORM`: a --metro bundle built for one platform as Metro builds it, each per-platform edge's
// target for PLATFORM, and each asset as the module Metro builds of it (`module.exports =
// require('react-native/asset-registry').registerAsset({...})`, before react-native 0.87
// `react-native/Libraries/Image/AssetRegistry`), its files copied out with --assets-dest as `react-native bundle
// --assets-dest` copies them.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { assetRegistryResolver } from '../stasis/src/metro-resolver.js'
import { buildFails, builds, linkBabel, succeeds } from './build.helper.js'
import { writeTree } from './files.helper.js'
import { CONCURRENCY } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// A PNG's signature and IHDR, all Metro reads of one.
const png = (width, height) => {
  const ihdr = Buffer.alloc(25)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4)
  ihdr.writeUInt32BE(width, 8)
  ihdr.writeUInt32BE(height, 12)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr])
}

// --- the asset registry ----------------------------------------------------------------------
//
// How Metro reads an asset (its files, sizes and hash), the module it builds of one and where --assets-dest copies its
// files are @preventive/rn's, tested there; the CLI tests below build them.

const NO_REGISTRY = /requiring React Native's asset registry \(react-native\/asset-registry, or react-native\/Libraries\/Image\/AssetRegistry before 0\.87\), which the artifact doesn't carry/u

test('assetRegistryResolver resolves the registry from the asset, among the files the artifact carries', (t) => {
  const resolveFrom = (rel, platform, ...carried) => assetRegistryResolver(platform, new Set(carried))(rel)
  // Up to react-native 0.86, Libraries/Image/AssetRegistry.
  const legacy = (file) => ({ specifier: 'react-native/Libraries/Image/AssetRegistry', file })
  const hoisted = 'node_modules/react-native/Libraries/Image/AssetRegistry.js'
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'ios', hoisted), legacy(hoisted))
  // The nearest node_modules up from the asset wins.
  const nested = 'packages/app/node_modules/react-native/Libraries/Image/AssetRegistry.js'
  t.assert.deepStrictEqual(resolveFrom('packages/app/img/logo.png', 'ios', hoisted, nested), legacy(nested))
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'ios', hoisted, nested), legacy(hoisted))
  // The platform's file, then .native, then the plain one.
  const ios = 'node_modules/react-native/Libraries/Image/AssetRegistry.ios.js'
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'ios', hoisted, ios), legacy(ios))
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'android', hoisted, ios), legacy(hoisted))
  // pnpm: the only copy, linked in from node_modules/.pnpm.
  const pnpm = 'node_modules/.pnpm/react-native@0.81.0/node_modules/react-native/Libraries/Image/AssetRegistry.js'
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'ios', pnpm), legacy(pnpm))
  t.assert.throws(() => resolveFrom('img/logo.png', 'ios', 'index.js'), NO_REGISTRY)
  const other = 'node_modules/.pnpm/react-native@0.80.0/node_modules/react-native/Libraries/Image/AssetRegistry.js'
  t.assert.throws(() => resolveFrom('img/logo.png', 'ios', pnpm, other), /several copies of React Native's asset registry .* none of them nearest/u)

  // From 0.87, react-native/asset-registry, which react-native's `exports` maps to src/asset-registry.js, no platform's
  // file; 0.87 carries the old one too, which Metro's config no longer requires.
  const current = (file) => ({ specifier: 'react-native/asset-registry', file })
  const registry = 'node_modules/react-native/src/asset-registry.js'
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'ios', registry), current(registry))
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'ios', hoisted, ios, registry), current(registry))
  t.assert.throws(() => resolveFrom('img/logo.png', 'ios', 'node_modules/react-native/src/asset-registry.ios.js'), NO_REGISTRY)
  const nestedRegistry = 'packages/app/node_modules/react-native/src/asset-registry.js'
  t.assert.deepStrictEqual(resolveFrom('packages/app/img/logo.png', 'ios', hoisted, nestedRegistry), current(nestedRegistry))
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'ios', hoisted, nestedRegistry), legacy(hoisted))
  const pnpmRegistry = 'node_modules/.pnpm/react-native@0.88.1/node_modules/react-native/src/asset-registry.js'
  t.assert.deepStrictEqual(resolveFrom('img/logo.png', 'android', pnpmRegistry), current(pnpmRegistry))
})

// --- stasis build --metro on a `stasis bundle --metro` bundle ---------------------------------

// A React Native app: JSX in .js, a logo at three scales, an icon with an Android variant, a font, and a module with
// .ios/.android files.
const APP = {
  'package.json': { name: 'rn-app', version: '0.0.0', private: true },
  'index.js': `import { getAssetByID } from 'react-native/Libraries/Image/AssetRegistry'
import { where } from './lib/where'
import font from './fonts/Inter.ttf'
/** @jsx h */
const h = (type, props) => props.source
const Image = 'Image'
const logo = <Image source={require('./img/logo.png')} />
const icon = require('./img/icon.png')
console.log(JSON.stringify({ where, logo, icon, font, assets: [logo, icon, font].map(getAssetByID) }))
`,
  'lib/where.ios.js': "export const where = 'ios'\n",
  'lib/where.android.js': "export const where = 'android'\n",
  'img/logo.png': png(20, 10),
  'img/logo@2x.png': png(40, 20),
  'img/logo@3x.png': png(60, 30),
  'img/icon.png': png(8, 8),
  'img/icon.android.png': png(9, 9),
  'fonts/Inter.ttf': 'font bytes',
}
// The MD5 of those files of it, Metro's hash of an asset.
const hashOf = (...files) => files.reduce((hash, file) => hash.update(APP[file]), createHash('md5')).digest('hex')
const LOGO_HASH = hashOf('img/logo.png', 'img/logo@2x.png', 'img/logo@3x.png')

// React Native with its asset registry as 0.81 has it, and as 0.88 does, whose `exports` maps react-native/asset-registry
// to src/asset-registry.js and which has no Libraries/Image/AssetRegistry.
const ASSETS_REGISTRY = {
  'node_modules/@react-native/assets-registry/package.json': { name: '@react-native/assets-registry', version: '0.81.0' },
  'node_modules/@react-native/assets-registry/registry.js': `'use strict'
const assets = []
function registerAsset(asset) { return assets.push(asset) }
function getAssetByID(assetId) { return assets[assetId - 1] }
module.exports = { registerAsset, getAssetByID }
`,
}
const RN_81 = {
  ...ASSETS_REGISTRY,
  'node_modules/react-native/package.json': { name: 'react-native', version: '0.81.0' },
  'node_modules/react-native/Libraries/Image/AssetRegistry.js': "export { registerAsset, getAssetByID } from '@react-native/assets-registry/registry'\n",
}
const RN_88 = {
  ...ASSETS_REGISTRY,
  'node_modules/react-native/package.json': {
    name: 'react-native',
    version: '0.88.1',
    exports: { '.': './index.js', './asset-registry': './src/asset-registry.js', './package.json': './package.json' },
  },
  'node_modules/react-native/index.js': 'export {}\n',
  'node_modules/react-native/src/asset-registry.js': "export * from './private/assets/AssetRegistry'\n",
  'node_modules/react-native/src/private/assets/AssetRegistry.js': "export { registerAsset, getAssetByID } from '@react-native/assets-registry/registry'\n",
}

// The app in `dir`, its index.js `index` and `files` over it, bundled as app.code.br by `stasis bundle` with `args`.
const RESOURCES = ['--metro', '--platforms=ios,android', '--jsx', '--resources=png,ttf']
const bundleApp = async (t, dir, { index = APP['index.js'], files = RN_81, args = RESOURCES } = {}) => {
  writeTree(dir, { ...APP, 'index.js': index, ...files })
  await succeeds(t, dir, ['bundle', ...args, '--output=app.code.br', 'index.js'])
}
const listFiles = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((ent) => ent.isFile())
  .map((ent) => relative(dir, join(ent.parentPath, ent.name)).split('\\').join('/'))
  .toSorted()

describe('stasis build --metro (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  // The app, bundled once, for the tests that build it unchanged: each writes outputs of its own.
  let app
  before(async () => {
    app = mkdtempSync(join(tmpdir(), 'stasis-test-'))
    await bundleApp({ assert }, app)
    linkBabel(app)
  })
  after(() => rmSync(app, { recursive: true, force: true }))

  test('--metro=ios builds each asset as Metro\'s module and copies its files as iOS lays them out', async (t) => {
    const { stderr, printed } = await builds(t, app, ['--format=cjs', '--loader=.js:jsx', '--metro=ios', '--assets-dest=dist', 'app.code.br'], 'ios.cjs')
    t.assert.match(stderr, /Copied 3 assets \(5 files\) for ios to dist/u)
    const out = JSON.parse(printed)
    // Each require() is the asset's registry id; the registry holds Metro's descriptor of it.
    t.assert.equal(out.where, 'ios')
    t.assert.deepStrictEqual([out.logo, out.icon, out.font].toSorted(), [1, 2, 3])
    t.assert.deepStrictEqual(out.assets, [
      { __packager_asset: true, httpServerLocation: '/assets/img', width: 20, height: 10, scales: [1, 2, 3], hash: LOGO_HASH, name: 'logo', type: 'png' },
      // iOS has no icon of its own: the generic one.
      { __packager_asset: true, httpServerLocation: '/assets/img', width: 8, height: 8, scales: [1], hash: hashOf('img/icon.png'), name: 'icon', type: 'png' },
      { __packager_asset: true, httpServerLocation: '/assets/fonts', scales: [1], hash: hashOf('fonts/Inter.ttf'), name: 'Inter', type: 'ttf' },
    ])

    t.assert.deepStrictEqual(listFiles(join(app, 'dist')), [
      'assets/fonts/Inter.ttf', 'assets/img/icon.png', 'assets/img/logo.png', 'assets/img/logo@2x.png', 'assets/img/logo@3x.png',
    ])
    t.assert.deepStrictEqual(readFileSync(join(app, 'dist', 'assets', 'img', 'logo@3x.png')), APP['img/logo@3x.png'])
  })

  test('--metro=android takes Android\'s edges and asset files and copies them into res/ folders', async (t) => {
    const { printed } = await builds(t, app, ['--format=cjs', '--loader=.js:jsx', '--metro=android', '--assets-dest=res', 'app.code.br'], 'android.cjs')
    const out = JSON.parse(printed)
    t.assert.equal(out.where, 'android')
    const icon = out.assets.find((asset) => asset.name === 'icon')
    t.assert.deepStrictEqual([icon.width, icon.hash], [9, hashOf('img/icon.android.png')], 'the icon\'s Android file')
    t.assert.deepStrictEqual(listFiles(join(app, 'res')), [
      'drawable-mdpi/img_icon.png', 'drawable-mdpi/img_logo.png', 'drawable-xhdpi/img_logo.png', 'drawable-xxhdpi/img_logo.png', 'raw/fonts_inter.ttf', 'raw/keep.xml',
    ])
    t.assert.deepStrictEqual(readFileSync(join(app, 'res', 'drawable-mdpi', 'img_icon.png')), APP['img/icon.android.png'])
    t.assert.equal(
      readFileSync(join(app, 'res', 'raw', 'keep.xml'), 'utf8'),
      '<resources xmlns:tools="http://schemas.android.com/tools" tools:keep="@raw/fonts_inter,@drawable/img_icon,@drawable/img_logo" />\n'
    )
  })

  test('--platform=hermes --metro builds a Hermes bundle whose asset modules need no downleveling', async (t) => {
    const { stderr, printed } = await builds(t, app, ['--platform=hermes', '--loader=.js:jsx', '--metro=ios', 'app.code.br'], 'hermes.js')
    t.assert.match(stderr, /Built 3 assets for ios; pass --assets-dest to copy their files out/u)
    const code = readFileSync(join(app, 'hermes.js'), 'utf8')
    t.assert.match(code, /registerAsset\(\{ "__packager_asset": true, "httpServerLocation": "\/assets\/img"/u)
    t.assert.doesNotMatch(code, /\b(?:let|const|class)\s/u)
    t.assert.equal(JSON.parse(printed).where, 'ios')
  })

  for (const [name, args, error] of [
    ['a platform-specific edge fails without --metro, with what builds it', ['--loader=.js:jsx'], /Resolution of '\.\/lib\/where' from index\.js is platform-specific.*pass --metro=PLATFORM$/msu],
    ['--metro fails for a platform the bundle wasn\'t made for', ['--loader=.js:jsx', '--metro=web'], /records no 'web' target \(only android, ios\)/u],
    // Given, or the artifact's stasis.config.json's, which this one carries none of.
    ['--assets-dest needs --metro', ['--loader=.js:jsx', '--assets-dest=dist'], /--assets-dest requires --metro=PLATFORM/u],
    ['--metro takes one platform', ['--metro=ios,android'], /--metro takes one platform to build for/u],
  ]) {
    test(name, (t) => buildFails(t, app, [...args, 'app.code.br'], error, 'refused.js'))
  }

  test('an asset builds with --loader, as esbuild loads it, and without one fails in esbuild\'s words', withTmp(async (t, tmp) => {
    await bundleApp(t, tmp, { index: "import logo from './img/logo.png'\nconsole.log(logo)\n" })
    await buildFails(t, tmp, ['--format=cjs', 'app.code.br'], /No loader is configured for "\.png" files: img\/logo\.png.*--loader=\.png:NAME, or with --metro=PLATFORM/su, 'out.cjs')

    const dataurl = `data:image/png;base64,${APP['img/logo.png'].toString('base64')}`
    t.assert.equal((await builds(t, tmp, ['--format=cjs', '--loader=.png:dataurl', 'app.code.br'], 'out.cjs')).printed, dataurl)
    // --loader names the extension: it wins over --metro's asset module.
    t.assert.equal((await builds(t, tmp, ['--format=cjs', '--loader=.png:dataurl', '--metro=ios', 'app.code.br'], 'both.cjs')).printed, dataurl)
  }))

  test('--metro builds as Metro\'s release build: JSX in .js, Flow stripped from a file marked @flow, __DEV__ and NODE_ENV defined', withTmp(async (t, tmp) => {
    const index = `// @flow
import { where } from './lib/where'
/** @jsx h */
const h = (type: string): string => type
const View = 'View'
console.log(JSON.stringify({ where, dev: __DEV__, env: process.env.NODE_ENV, el: <View /> }))
`
    // Neither --jsx nor --flow, nor --loader=.js:jsx, --flow or a --define to build it: --metro turns them on.
    await bundleApp(t, tmp, { index, args: ['--metro', '--platforms=ios,android'] })
    const ios = await builds(t, tmp, ['--format=cjs', '--metro=ios', 'app.code.br'], 'out.cjs')
    t.assert.deepStrictEqual(JSON.parse(ios.printed), { where: 'ios', dev: false, env: 'production', el: 'View' })

    // A --define takes the place of the default for its name alone.
    const dev = await builds(t, tmp, ['--format=cjs', '--metro=android', '--define=__DEV__=true', 'app.code.br'], 'dev.cjs')
    t.assert.deepStrictEqual(JSON.parse(dev.printed), { where: 'android', dev: true, env: 'production', el: 'View' })

    // Without --metro, none of it: esbuild can't parse the Flow, before it gets to the per-platform edge.
    await buildFails(t, tmp, ['--format=cjs', 'app.code.br'], /Expected "\)" but found ":"\n\n {4}index\.js:4:/u, 'plain.cjs')
  }))

  test('--metro builds react-native\'s Flow code as Metro\'s Babel lowers it', withTmp(async (t, tmp) => {
    await bundleApp(t, tmp, {
      index: `import Greeting from 'react-native/Libraries/Greeting'
import Mode from 'react-native/Libraries/Mode'
console.log(JSON.stringify({ forwardRef: Greeting.forwardRef, quiet: Greeting.render({ name: 'hi' }, 'a'), loud: Greeting.render({ name: 'hi', mode: Mode.Loud }, 'b'), cast: Mode.cast('Loud') }))
`,
      files: {
        ...RN_81,
        'node_modules/react-native/Libraries/Greeting.js': `/**
 * @flow strict-local
 */
import type { Label } from './Label'
import * as React from 'react'
import Mode from './Mode'
hook useShout(text: string): Label {
  return text.toUpperCase()
}
component Greeting(ref: React.RefSetter<mixed>, name: string, mode: Mode = Mode.Quiet) {
  const label: Label = match (mode) {
    Mode.Quiet => name,
    Mode.Loud => useShout(name),
  }
  return { label, ref }
}
export default Greeting
`,
        'node_modules/react-native/Libraries/Mode.js': '// @flow strict\nexport default enum Mode {\n  Quiet,\n  Loud,\n}\n',
        'node_modules/react/package.json': { name: 'react', version: '19.2.3' },
        'node_modules/react/index.js': 'exports.forwardRef = (render) => ({ forwardRef: true, render })\n',
        'node_modules/flow-enums-runtime/package.json': { name: 'flow-enums-runtime', version: '0.0.6' },
        'node_modules/flow-enums-runtime/index.js': `const createEnum = (members) => Object.freeze({ ...members, cast: (value) => (Object.values(members).includes(value) ? value : undefined) })
createEnum.Mirrored = (names) => createEnum(Object.fromEntries(names.map((name) => [name, name])))
module.exports = createEnum
`,
      },
      args: ['--metro', '--platforms=ios,android'],
    })
    const { printed } = await builds(t, tmp, ['--format=cjs', '--metro=ios', 'app.code.br'], 'out.cjs')
    t.assert.deepStrictEqual(JSON.parse(printed), {
      forwardRef: true,
      quiet: { label: 'hi', ref: 'a' },
      loud: { label: 'HI', ref: 'b' },
      cast: 'Loud',
    })
  }))

  test('--metro takes Metro\'s edge of a file the Metro config reaches too, not Node\'s, under esbuild\'s default --platform=node', withTmp(async (t, tmp) => {
    // The config's require() of `dual` is Node's, under Node's conditions; the app's is Metro's, under `*`.
    await bundleApp(t, tmp, {
      index: "import dual from './shared.js'\nconsole.log(JSON.stringify({ dual }))\n",
      files: {
        ...RN_81,
        'shared.js': "module.exports = require('dual')\n",
        'metro.config.js': "module.exports = { shared: require('./shared.js') }\n",
        'node_modules/dual/package.json': { name: 'dual', version: '1.0.0', exports: { 'react-native': './rn.js', node: './node.js', default: './rn.js' } },
        'node_modules/dual/node.js': "module.exports = 'node'\n",
        'node_modules/dual/rn.js': "module.exports = 'rn'\n",
      },
    })
    const { printed } = await builds(t, tmp, ['--format=cjs', '--metro=ios', 'app.code.br'], 'out.cjs')
    t.assert.deepStrictEqual(JSON.parse(printed), { dual: 'rn' })
  }))

  test('--metro fails closed where the bundle carries no asset registry', withTmp(async (t, tmp) => {
    await bundleApp(t, tmp, { index: "console.log(require('./img/logo.png'))\n", files: {} })
    await buildFails(t, tmp, ['--format=cjs', '--metro=ios', 'app.code.br'], NO_REGISTRY, 'out.cjs')
  }))

  const LAYOUTS = [
    { version: '0.88\'s', files: RN_88, registry: 'node_modules/react-native/src/asset-registry.js' },
    { version: 'before 0.87 the old one', files: RN_81, registry: 'node_modules/react-native/Libraries/Image/AssetRegistry.js' },
  ]
  for (const { version, files, registry } of LAYOUTS) {
    test(`--metro builds each asset's module on the registry the installed react-native has: ${version}`, withTmp(async (t, tmp) => {
      // The app imports no registry itself: the bundle carries it for the asset alone.
      const index = `import { getAssetByID } from '@react-native/assets-registry/registry'
const logo = require('./img/logo.png')
console.log(JSON.stringify({ logo, asset: getAssetByID(logo) }))
`
      await bundleApp(t, tmp, { index, files })
      const { printed } = await builds(t, tmp, ['--format=cjs', '--metro=android', 'app.code.br'], 'out.cjs')
      const { logo, asset } = JSON.parse(printed)
      t.assert.equal(logo, 1)
      t.assert.deepStrictEqual([asset.name, asset.scales, asset.hash], ['logo', [1, 2, 3], LOGO_HASH])
      // The one registry the build holds.
      const code = readFileSync(join(tmp, 'out.cjs'), 'utf8')
      t.assert.ok(code.includes(`// ${registry}\n`))
      t.assert.deepStrictEqual(LAYOUTS.filter((other) => other.registry !== registry && code.includes(other.registry)), [])
    }))
  }

  test('--assets-dest refuses to overwrite a file the artifact carries, before writing anything', withTmp(async (t, tmp) => {
    // The app imports a file at the very place --assets-dest=res would copy the logo to.
    const taken = 'res/drawable-mdpi/img_logo.png'
    await bundleApp(t, tmp, { index: `require('./img/logo.png')\nrequire('./${taken}')\n`, files: { ...RN_81, [taken]: png(1, 1) } })
    await buildFails(t, tmp, ['--format=cjs', '--metro=android', '--assets-dest=res', 'app.code.br'], /refusing to write 'res\/drawable-mdpi\/img_logo\.png' -- it is a source the artifact records/u, 'out.cjs')
    t.assert.deepStrictEqual(listFiles(join(tmp, 'res')), ['drawable-mdpi/img_logo.png'])
    t.assert.deepStrictEqual(readFileSync(join(tmp, taken)), png(1, 1))
  }))
})

// --- the entry's options in the stasis.config.json the artifact carries ------------------------

// The app, bundled with no flags by a stasis.config.json that has its entry index.js take `options`, and that the bundle
// carries, as `extra` names it.
const CONFIGURED_INDEX = `import { where } from './lib/where'
/** @jsx h */
const h = (type) => type
const View = 'View'
console.log(JSON.stringify({ where, dev: typeof __DEV__ === 'undefined' ? 'unset' : __DEV__, el: <View /> }))
`
const withConfigured = (options, fn, index = CONFIGURED_INDEX) => withTmp(async (t, tmp) => {
  writeTree(tmp, { ...APP, ...RN_81, 'index.js': index, 'stasis.config.json': { extra: [], entries: { 'index.js': options } } })
  await succeeds(t, tmp, ['bundle', '--output=app.code.br'])
  return fn(t, tmp)
})

describe('stasis build takes the entry\'s options from the artifact\'s stasis.config.json (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  test('jsx, define and metro with one platform become --loader=.js:jsx, --define and --metro, under the flags given', withConfigured({ metro: true, platforms: ['ios'], jsx: true, define: ['__DEV__=false'] }, async (t, tmp) => {
    const { stderr, printed } = await builds(t, tmp, ['--format=cjs', 'app.code.br'], 'out.cjs')
    t.assert.match(stderr, /index\.js: --loader=\.js:jsx --define=__DEV__=false --metro=ios, as stasis\.config\.json's entries "index\.js" sets/u)
    t.assert.deepStrictEqual(JSON.parse(printed), { where: 'ios', dev: false, el: 'View' })

    // --define takes precedence over the config's.
    const own = await builds(t, tmp, ['--format=cjs', '--define=__DEV__=true', 'app.code.br'], 'own.cjs')
    t.assert.match(own.stderr, /index\.js: --loader=\.js:jsx --metro=ios, as/u)
    t.assert.equal(JSON.parse(own.printed).dev, true)
  }))

  test('metro alone builds as --metro does: JSX in .js and Metro\'s release defines, with no jsx or define set', withConfigured({ metro: true, platforms: ['ios'] }, async (t, tmp) => {
    const { stderr, printed } = await builds(t, tmp, ['--format=cjs', 'app.code.br'], 'out.cjs')
    t.assert.match(stderr, /index\.js: --metro=ios, as stasis\.config\.json's entries "index\.js" sets/u)
    t.assert.deepStrictEqual(JSON.parse(printed), { where: 'ios', dev: false, el: 'View' })
  }))

  test('metro with several platforms needs --metro, one of them', withConfigured({ metro: true, platforms: ['ios', 'android'], jsx: true }, async (t, tmp) => {
    await buildFails(t, tmp, ['--format=cjs', 'app.code.br'], /stasis\.config\.json bundles index\.js for ios, android: pass --metro=ios or --metro=android/u, 'out.cjs')
    t.assert.equal(JSON.parse((await builds(t, tmp, ['--format=cjs', '--metro=android', 'app.code.br'], 'out.cjs')).printed).where, 'android')
    await buildFails(t, tmp, ['--format=cjs', '--metro=web', 'app.code.br'], /--metro=web, but stasis\.config\.json bundles index\.js for ios, android alone: pass --metro=ios or --metro=android/u, 'web.cjs')
  }))

  test('flow becomes --flow', withConfigured({ flow: true }, async (t, tmp) => {
    const { stderr, printed } = await builds(t, tmp, ['--format=cjs', 'app.code.br'], 'out.cjs')
    t.assert.match(stderr, /index\.js: --flow, as stasis\.config\.json's entries "index\.js" sets/u)
    t.assert.equal(printed, '1')
  }, '// @flow\nconst n: number = 1\nconsole.log(String(n))\n'))
})
