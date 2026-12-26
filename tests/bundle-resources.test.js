import { test } from 'node:test'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { bundleHere, jsProject, pathsOf, planOf, writeAssets } from './bundle-cmd.helper.js'
import { edgesOf, failBundle, runBundle, stasisRun } from './bundle-run.helper.js'
import { readBundle, readLockfile, writeJson, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// --- --resources: carry reached assets instead of failing "can't carry" ---
//
// Not every import graph is loadable in JS: an RN entry may `import logo from './logo.png'`, and
// Metro consumes such assets. Without --resources a reached non-code file is fatal ("a source
// bundle can't carry"). --resources=<ext|name> carries the allowlisted files as resources
// (resource for UTF-8, resource:base64 for binary) with their edges recorded.

test('buildBundle takes --resources, else stasis.config.json\'s resources, through a State or the field resolver', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nimport icon from './icon.svg'\nexport const assets = [logo, icon]\n" })
  writeAssets(tmp)
  const config = join(tmp, 'stasis.config.json')
  const build = (options) => buildBundle({ cwd: tmp, entries: ['index.js'], ...options })
  writeJson(config, { resources: ['png', 'svg'] })
  await Promise.all([{}, { mainFields: ['main'] }, { metro: true, platforms: ['ios', 'android'] }].map(async (options) => {
    const bundle = await build(options)
    t.assert.deepStrictEqual(pathsOf(bundle), ['icon.svg', 'index.js', 'logo.png'])
    t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
    // --resources overrides the config's allowlist rather than adding to it, an empty one too.
    await t.assert.rejects(build({ resources: ['svg'], ...options }), /\.\/logo\.png from index\.js resolves to logo\.png, which a source bundle can't carry/)
    await t.assert.rejects(build({ resources: [], ...options }), /\.\/icon\.svg from index\.js resolves to icon\.svg, which a source bundle can't carry/)
  }))
  // The config's allowlist is checked as --resources is.
  writeJson(config, { resources: ['js'] })
  await Promise.all([{}, { mainFields: ['main'] }].map((options) => t.assert.rejects(build(options), /^Error: stasis\.config\.json: resources entry 'js' is a code extension/, JSON.stringify(options))))
  writeTree(tmp, { 'stasis.config.json': '{"resources":' })
  await t.assert.rejects(build({ mainFields: ['main'] }), /^Error: buildBundle: stasis\.config\.json is not valid JSON$/)
}))

test('buildBundle through a State takes the resources of the stasis.config.json at its root, as stasis run does', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'src/index.js': "import logo from './logo.png'\nexport const app = logo\n", 'stasis.config.json': { resources: ['png'] } })
  writeAssets(join(tmp, 'src'))
  const options = { cwd: join(tmp, 'src'), entries: ['index.js'] }
  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual(pathsOf(bundle), ['src/index.js', 'src/logo.png'])
  t.assert.equal(bundle.formats.get('src/logo.png'), 'resource:base64')
  // --mainFields reads the cwd's, which has none.
  await t.assert.rejects(buildBundle({ ...options, mainFields: ['main'] }), /which a source bundle can't carry/)
}))

cliTest('CLI: bundle (plain, no --metro) --resources carries a reached asset, which fails the build without', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nexport const app = logo\n" })
  writeAssets(tmp)
  await failBundle(t, tmp, ['index.js'], /which a source bundle can't carry/)
  const { bundle } = await runBundle(t, tmp, ['--resources=png', 'index.js'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', 'logo.png'])
  t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
}))

test('stasis bundle takes resources from stasis.config.json, for its entries\' builds too, an entry\'s own replacing it', withTmp(async (t, tmp) => {
  const bundled = async (name, config) => {
    const cwd = join(tmp, name)
    jsProject(cwd, { 'index.js': "import logo from './logo.png'\nexport const app = logo\n", 'stasis.config.json': { resources: ['png'], ...config } })
    writeAssets(cwd)
    await bundleHere(['index.js'], cwd)
    return readBundle(join(cwd, 'stasis.code.br')).formats.get('logo.png')
  }
  const entry = (options) => ({ entries: { 'index.js': options } })
  t.assert.equal(await bundled('unnamed', {}), 'resource:base64')
  t.assert.equal(await bundled('entry', entry({})), 'resource:base64')
  t.assert.equal(await bundled('fields', entry({ mainFields: 'main' })), 'resource:base64')
  await t.assert.rejects(bundled('own', entry({ resources: ['svg'] })), /logo\.png, which a source bundle can't carry/)
  await t.assert.rejects(bundled('own-fields', entry({ resources: ['svg'], mainFields: 'main' })), /logo\.png, which a source bundle can't carry/)
}))

// Vite's svgr `?react` (and its own `?url`, `?raw`), which Node's resolution of a path never drops. One behind an
// import() or a require() is held to --resources too, where a miss would only warn, the bundle building without the file.
for (const [label, files, edges, refused] of [
  ['an import\'s query', {
    'index.jsx': "import Logo from './icon.svg?react'\nimport url from './icon.svg?url'\nexport const App = () => <Logo src={url} />\n",
  }, { 'index.jsx': { './icon.svg?react': 'icon.svg', './icon.svg?url': 'icon.svg' } }, /\.\/icon\.svg\?react from index\.jsx resolves to icon\.svg, which a source bundle can't carry/],
  ['a query behind an import() or require()', {
    'lazy.js': "export const Logo = () => import('./icon.svg?svgr')\n",
    'raw.cjs': "module.exports = require('./icon.svg?raw')\n",
  }, { 'lazy.js': { './icon.svg?svgr': 'icon.svg' }, 'raw.cjs': { './icon.svg?raw': 'icon.svg' } }, /\.\/icon\.svg\?svgr from lazy\.js resolves to icon\.svg, which a source bundle can't carry/],
]) {
  test(`buildBundle resolves ${label} as Vite does, as Node and --mainFields, held to --resources`, withTmp(async (t, tmp) => {
    jsProject(tmp, files)
    writeAssets(tmp)
    await Promise.all([{}, { mainFields: ['browser', 'module', 'main'] }].map(async (options) => {
      const build = (resources) => buildBundle({ cwd: tmp, entries: Object.keys(files), resources, ...options })
      const bundle = await build(['svg'])
      t.assert.deepStrictEqual(pathsOf(bundle), ['icon.svg', ...Object.keys(files)])
      t.assert.equal(bundle.formats.get('icon.svg'), 'resource')
      t.assert.deepStrictEqual([...bundle.imports.keys()], ['*'])
      t.assert.deepStrictEqual(Object.fromEntries([...bundle.imports.get('*')].map(([file, specs]) => [file, Object.fromEntries(specs)])), edges)
      await t.assert.rejects(build([]), refused)
    }))
  }))
}

test('buildBundle --metro resolves no import with a query', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.jsx': "import Logo from './icon.svg?react'\nexport const App = () => <Logo />\n" })
  writeAssets(tmp)
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['index.jsx'], resources: ['svg'], metro: true, platforms: ['ios'] }),
    /unresolved import \.\/icon\.svg\?react from index\.jsx \(MODULE_NOT_FOUND\)/)
}))

const ADDON = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe])

cliTest('CLI: bundle carries the native addons a require() names by a path spelled in part, as resources', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': 'const target = `${process.platform}-${process.arch}`\nmodule.exports = require(`./native/lib_${target}_nodejs.node`)\n',
    'native/lib_linux-x64_nodejs.node': ADDON,
    'native/lib_darwin-arm64_nodejs.node': 'not an addon, but named as one\n',
    'native/other.node': ADDON,
  }, { name: 'natives', version: '0.0.0' })
  // With no --resources: every file the path can name, for every target at once.
  const { bundle, stderr } = await runBundle(t, tmp, ['--lockfile=out.lock.json', 'index.js'])
  t.assert.doesNotMatch(stderr, /unresolved/)
  const natives = ['native/lib_darwin-arm64_nodejs.node', 'native/lib_linux-x64_nodejs.node']
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', ...natives])
  t.assert.equal(bundle.formats.get('native/lib_linux-x64_nodejs.node'), 'resource:base64')
  t.assert.equal(bundle.sources.get('native/lib_linux-x64_nodejs.node'), ADDON.toString('base64'))
  t.assert.equal(bundle.formats.get('native/lib_darwin-arm64_nodejs.node'), 'resource')
  // Each an edge of the specifier that spells it, which a run asks for.
  t.assert.deepStrictEqual(edgesOf(bundle, 'index.js'), Object.fromEntries(natives.map((name) => [`./${name}`, name])))
  t.assert.deepStrictEqual(Object.keys(readLockfile(join(tmp, 'out.lock.json')).modules.get('.').files).toSorted(), ['index.js', ...natives])

  // A browser or React Native target loads no native addon.
  const fields = await runBundle(t, tmp, ['--mainFields=main', 'index.js'])
  t.assert.match(fields.stderr, /require <dynamic> from index\.js \(dynamic\)/)
  t.assert.deepStrictEqual(pathsOf(fields.bundle), ['index.js'])
}))

test('buildBundle carries the native addon a require() names whole with no resources, but for a browser or React Native target', withTmp(async (t, tmp) => {
  const native = 'native/lib_linux-x64_nodejs.node'
  jsProject(tmp, { 'index.js': `module.exports = require('./${native}')\n`, [native]: ADDON }, { name: 'natives', version: '0.0.0' })
  const options = { cwd: tmp, entries: ['index.js'] }
  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual(pathsOf(bundle), ['index.js', native])
  t.assert.equal(bundle.formats.get(native), 'resource:base64')
  await t.assert.rejects(buildBundle({ ...options, mainFields: ['main'] }),
    /\.\/native\/lib_linux-x64_nodejs\.node from index\.js resolves to native\/lib_linux-x64_nodejs\.node, which a source bundle can't carry/)
  t.assert.deepStrictEqual(pathsOf(await buildBundle({ ...options, mainFields: ['main'], resources: ['node'] })), ['index.js', native])
}))

cliTest('CLI: bundle carries the WASM a require.resolve() names, as a native addon, with no --resources, and a load resolves it', withTmp(async (t, tmp) => {
  const wasm = 'node_modules/@workflow/swc-plugin/swc_plugin_workflow.wasm'
  jsProject(tmp, {
    // @workflow/next's loader, which resolves the SWC plugin @swc/core loads by that path.
    'loader.cjs': "const plugin = require.resolve('@workflow/swc-plugin')\nconsole.log(require('node:path').basename(plugin), require('node:fs').readFileSync(plugin, 'hex'))\n",
    'node_modules/@workflow/swc-plugin/package.json': { name: '@workflow/swc-plugin', version: '1.0.0', type: 'module', main: 'swc_plugin_workflow.wasm', exports: { '.': './swc_plugin_workflow.wasm' } },
    [wasm]: '\0asm',
  })
  const { bundle } = await runBundle(t, tmp, ['loader.cjs'])
  t.assert.equal(bundle.formats.get(wasm), 'resource')
  t.assert.deepStrictEqual(edgesOf(bundle, 'loader.cjs'), { '@workflow/swc-plugin': wasm })
  // Resolved from the bundle, as a native addon is.
  t.assert.equal(await stasisRun(t, tmp, ['--lock=ignore', '--bundle=load', '--bundle-file=out.br', 'loader.cjs']), 'swc_plugin_workflow.wasm 0061736d\n')
}))

// `answer() -> 42`, with bytes that are no UTF-8 as a real module's are.
const ANSWER_WASM = Buffer.from('0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b0003016e80', 'hex')

cliTest('CLI: a WASM module an import loads is bundled, captured and served from the bundle, with no --resources', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import { answer } from './m.wasm'\nimport source mod from './m.wasm'\nconsole.log(answer(), new WebAssembly.Instance(mod).exports.answer())\n",
    'm.wasm': ANSWER_WASM,
  })
  const scanned = await runBundle(t, tmp, ['index.js'])
  t.assert.equal(await stasisRun(t, tmp, ['--lock=ignore', '--bundle=add', '--bundle-file=captured.br', 'index.js']), '42 42\n')
  for (const bundle of [scanned.bundle, readBundle(join(tmp, 'captured.br'))]) t.assert.equal(bundle.formats.get('m.wasm'), 'resource:base64')
  // Its bytes the bundle's, not the disk's.
  rmSync(join(tmp, 'm.wasm'))
  await Promise.all(['out.br', 'captured.br'].map(async (file) => {
    t.assert.equal(await stasisRun(t, tmp, ['--lock=ignore', '--bundle=load', `--bundle-file=${file}`, 'index.js']), '42 42\n', file)
  }))
}))

cliTest('CLI: a run records a WASM module an import loads in its lockfile and bundle, and a frozen load serves it', withTmp(async (t, tmp) => {
  // An empty module, its bytes valid UTF-8: a `resource` as text, not `resource:base64`, served back as the same bytes.
  const wasm = Buffer.from('0061736d01000000', 'hex')
  jsProject(tmp, { 'p.js': "import * as m from './m.wasm'\nconsole.log('ok', Object.keys(m))\n", 'm.wasm': wasm })
  t.assert.equal(await stasisRun(t, tmp, ['--lock=add', '--bundle=add', '--bundle-file=p.br', 'p.js']), 'ok []\n')
  const bundle = readBundle(join(tmp, 'p.br'))
  t.assert.equal(bundle.formats.get('m.wasm'), 'resource')
  t.assert.deepStrictEqual(Buffer.from(bundle.sources.get('m.wasm')), wasm)
  t.assert.equal(readLockfile(join(tmp, 'stasis.lock.json')).formats.get('m.wasm'), 'resource')
  // The lockfile attests the bytes the bundle serves, with none on disk.
  rmSync(join(tmp, 'm.wasm'))
  t.assert.equal(await stasisRun(t, tmp, ['--lock=frozen', '--bundle=load', '--bundle-file=p.br', 'p.js']), 'ok []\n')
}))

cliTest('CLI: a WASM module\'s own imports are bundled, and a load links them from the bundle', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import { run } from './m.wasm'\nconsole.log(run())\n",
    'dep.js': 'export const answer = () => 42\n',
    // `run() -> answer()`, `answer` imported from `./dep.js`.
    'm.wasm': Buffer.from('0061736d010000000105016000017f021301082e2f6465702e6a7306616e737765720000030201000707010372756e00010a0601040010000b', 'hex'),
  })
  const { bundle } = await runBundle(t, tmp, ['index.js'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['dep.js', 'index.js', 'm.wasm'])
  rmSync(join(tmp, 'm.wasm'))
  rmSync(join(tmp, 'dep.js'))
  t.assert.equal(await stasisRun(t, tmp, ['--lock=ignore', '--bundle=load', '--bundle-file=out.br', 'index.js']), '42\n')
}))

test('buildBundle refuses a WASM module an import instantiates under two URLs, which Node keeps apart', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { answer as a } from './m.wasm?a'\nimport { answer as b } from './m.wasm?b'\nconsole.log(a(), b())\n", 'm.wasm': ANSWER_WASM })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['index.js'] }), /unresolved import \.\/m\.wasm\?b from index\.js \(a WASM module an import instantiates under another URL too/)
}))

cliTest('CLI: run refuses a JS module, or a WASM module\'s second instance, at a URL with a query or fragment, as bundle does', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'a.js': 'export const a = 1\n',
    'm.wasm': ANSWER_WASM,
    'query.js': "import { a } from './a.js?x'\nconsole.log(a)\n",
    'fragment.js': "import { a } from './a.js#x'\nconsole.log(a)\n",
    'split.js': "import './m.wasm?module'\nimport './m.wasm'\n",
    // As Prisma's edge client imports its query compiler.
    'index.js': "import { a } from './a.js'\nimport { answer } from './m.wasm?module'\nconsole.log(a, answer())\nif (process.env.IMPORT) await import(new URL(process.env.IMPORT, import.meta.url))\n",
  })
  const capture = (entry) => runCli(['run', '--lock=ignore', '--bundle=add', `--bundle-file=${entry}.br`, entry], { cwd: tmp })
  const JS = 'a query or fragment on a JS or JSON module, which Node loads as a module of its own'
  const [captured] = await Promise.all([capture('index.js'), ...[
    ['query.js', `'./a.js?x' from query.js: ${JS}, and a bundle records a.js alone`],
    ['fragment.js', `'./a.js#x' from fragment.js: ${JS}, and a bundle records a.js alone`],
    ['split.js', "'./m.wasm' from split.js: a WASM module an import instantiates under another URL too, which Node loads as a module of its own (first as m.wasm?module), and a bundle records m.wasm alone"],
  ].map(async ([entry, refused]) => {
    const r = await capture(entry)
    t.assert.notEqual(r.status, 0, entry)
    t.assert.ok(r.stderr.includes(`stasis: can't record ${refused}`), r.stderr)
    t.assert.ok(!existsSync(join(tmp, `${entry}.br`)), entry)
  })])
  t.assert.equal(captured.status, 0, captured.stderr)
  const [imports] = readBundle(join(tmp, 'index.js.br')).imports.values()
  t.assert.deepStrictEqual(Object.fromEntries(imports.get('index.js')), { './a.js': 'a.js', './m.wasm?module': 'm.wasm' })

  rmSync(join(tmp, 'a.js'))
  rmSync(join(tmp, 'm.wasm'))
  const load = (env) => runCli(['run', '--lock=none', '--bundle=load', '--bundle-file=index.js.br', 'index.js'], { cwd: tmp, env })
  const [loaded, wasmURL, jsURL] = await Promise.all([load({}), load({ IMPORT: './m.wasm?module' }), load({ IMPORT: './a.js?x' })])
  for (const r of [loaded, wasmURL]) {
    t.assert.equal(r.status, 0, r.stderr)
    t.assert.equal(r.stdout, '1 42\n')
  }
  t.assert.notEqual(jsURL.status, 0)
  t.assert.ok(jsURL.stderr.includes(`/a.js?x: ${JS}, and a bundle records the file alone`), jsURL.stderr)
}))

cliTest('CLI: run --dependencies --bundle=load refuses a dependency at a URL with a query, rather than reading it from disk', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'node_modules/pkg/package.json': { name: 'pkg', version: '1.0.0' },
    'node_modules/pkg/a.mjs': 'export const a = 1\n',
    'add.js': "import 'pkg/a.mjs'\n",
    'load.js': "import './node_modules/pkg/a.mjs?x'\n",
  })
  await stasisRun(t, tmp, ['--dependencies', '--lock=ignore', '--bundle=add', 'add.js'])
  const loaded = await runCli(['run', '--dependencies', '--lock=ignore', '--bundle=load', 'load.js'], { cwd: tmp })
  t.assert.notEqual(loaded.status, 0)
  t.assert.ok(loaded.stderr.includes('/node_modules/pkg/a.mjs?x: a query or fragment on a JS or JSON module, which Node loads as a module of its own, and a bundle records the file alone'), loaded.stderr)
}))

test('the CLI\'s --resources is refused for a code extension, and for non-JS bundles', async (t) => {
  await t.assert.rejects(bundleHere(['--resources=js', 'index.js']), /resources entry 'js' is a code extension/)
  t.assert.throws(() => planOf(['--resources=png', 'a.sol']), /--resources is only valid for JS bundles/)
})

test('buildBundle resources carries an extensionless allowlisted filename and ignores unreached extensions', withTmp(async (t, tmp) => {
  // An extensionless file is classified by its basename. `png` is allowlisted, but nothing imports one.
  jsProject(tmp, { 'index.js': "import notice from './NOTICE'\nexport const app = notice\n", NOTICE: 'all rights reserved\n' })
  writeAssets(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], resources: ['NOTICE', 'png'] })
  t.assert.deepStrictEqual(pathsOf(bundle), ['NOTICE', 'index.js'])
  t.assert.equal(bundle.formats.get('NOTICE'), 'resource')
}))

runCliTests()
