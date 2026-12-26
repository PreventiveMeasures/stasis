import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { jsProject, writeAssets } from './bundle-cmd.helper.js'
import { writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// --- --resources: carry reached assets instead of failing "can't carry" ---------------------
//
// Not every import graph is loadable in JS: an RN entry may `import logo from './logo.png'`, and
// Metro consumes such assets. Without --resources a reached non-code file is fatal ("a source
// bundle can't carry"). --resources=<ext|name> carries the allowlisted files as resources
// (resource for UTF-8, resource:base64 for binary) with their edges recorded.

test('buildBundle takes --resources, else stasis.config.json\'s resources, through a State or the field resolver', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nimport icon from './icon.svg'\nexport const assets = [logo, icon]\n" })
  writeAssets(tmp)
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png', 'svg'] }))
  await Promise.all([{}, { mainFields: ['main'] }, { metro: true, platforms: ['ios', 'android'] }].map(async (options) => {
    const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'index.js', 'logo.png'])
    t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
    // --resources overrides the config's allowlist rather than adding to it, an empty one too.
    await t.assert.rejects(
      () => buildBundle({ cwd: tmp, entries: ['index.js'], resources: ['svg'], ...options }),
      /\.\/logo\.png from index\.js resolves to logo\.png, which a source bundle can't carry/,
    )
    await t.assert.rejects(
      () => buildBundle({ cwd: tmp, entries: ['index.js'], resources: [], ...options }),
      /\.\/icon\.svg from index\.js resolves to icon\.svg, which a source bundle can't carry/,
    )
  }))
  // The config's allowlist is checked as --resources is.
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['js'] }))
  for (const options of [{}, { mainFields: ['main'] }]) {
    // eslint-disable-next-line no-await-in-loop -- each reads the same stasis.config.json
    await t.assert.rejects(
      () => buildBundle({ cwd: tmp, entries: ['index.js'], ...options }),
      /^Error: stasis\.config\.json: resources entry 'js' is a code extension/,
      JSON.stringify(options),
    )
  }
  writeFileSync(join(tmp, 'stasis.config.json'), '{"resources":')
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'] }), /^Error: buildBundle: stasis\.config\.json is not valid JSON$/)
}))

test('buildBundle through a State takes the resources of the stasis.config.json at its root, as stasis run does', withTmp(async (t, tmp) => {
  jsProject(tmp, {})
  mkdirSync(join(tmp, 'src'))
  writeFileSync(join(tmp, 'src', 'index.js'), "import logo from './logo.png'\nexport const app = logo\n")
  writeFileSync(join(tmp, 'src', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png'] }))
  const bundle = await buildBundle({ cwd: join(tmp, 'src'), entries: ['index.js'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/index.js', 'src/logo.png'])
  t.assert.equal(bundle.formats.get('src/logo.png'), 'resource:base64')
  // --mainFields reads the cwd's, which has none.
  await t.assert.rejects(() => buildBundle({ cwd: join(tmp, 'src'), entries: ['index.js'], mainFields: ['main'] }), /which a source bundle can't carry/)
}))

cliTest('CLI: bundle (plain, no --metro) --resources carries a reached asset', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nexport const app = logo\n" })
  writeAssets(tmp)
  const outPath = join(tmp, 'out.br')

  const noRes = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noRes.status, 0, 'plain path must also fail closed on a reached asset without --resources')
  t.assert.match(noRes.stderr, /which a source bundle can't carry/)

  const r = await runCli(['bundle', '--resources=png', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'logo.png'])
  t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
}))

cliTest('CLI: stasis bundle takes resources from stasis.config.json, for its entries\' builds too, an entry\'s own replacing it', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nexport const app = logo\n" })
  writeAssets(tmp)
  const outPath = join(tmp, 'out.br')
  const entries = (options) => ({ entries: { 'index.js': options } })
  for (const [config, args] of [[{}, ['index.js']], [entries({}), []], [entries({ mainFields: 'main' }), []]]) {
    const what = JSON.stringify(config)
    writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png'], ...config }))
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const r = await runCli(['bundle', `--output=${outPath}`, ...args], { cwd: tmp })
    t.assert.equal(r.status, 0, `${what}: ${r.stderr}`)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
    t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64', what)
  }
  for (const options of [{ resources: ['svg'] }, { resources: ['svg'], mainFields: 'main' }]) {
    writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png'], ...entries(options) }))
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const r = await runCli(['bundle', `--output=${outPath}`], { cwd: tmp })
    t.assert.notEqual(r.status, 0, JSON.stringify(options))
    t.assert.match(r.stderr, /logo\.png, which a source bundle can't carry/)
  }
}))

// Vite's svgr `?react` (and its own `?url`, `?raw`), which Node's resolution of a path never drops.
test('buildBundle resolves an import\'s query as Vite does, as Node and --mainFields, not --metro', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.jsx': "import Logo from './icon.svg?react'\nimport url from './icon.svg?url'\nexport const App = () => <Logo src={url} />\n" })
  writeAssets(tmp)
  const edgesOf = (bundle) => Object.fromEntries([...bundle.imports.values()].map((m) => m.get('index.jsx')).find(Boolean))
  await Promise.all([{}, { mainFields: ['browser', 'module', 'main'] }].map(async (options) => {
    const bundle = await buildBundle({ cwd: tmp, entries: ['index.jsx'], jsx: true, resources: ['svg'], ...options })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'index.jsx'])
    t.assert.equal(bundle.formats.get('icon.svg'), 'resource')
    t.assert.deepStrictEqual(edgesOf(bundle), { './icon.svg?react': 'icon.svg', './icon.svg?url': 'icon.svg' })
    // What it names is held to --resources as an import of it is.
    await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['index.jsx'], jsx: true, resources: [], ...options }),
      /\.\/icon\.svg\?react from index\.jsx resolves to icon\.svg, which a source bundle can't carry/)
  }))
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['index.jsx'], jsx: true, resources: ['svg'], metro: true, platforms: ['ios'] }),
    /unresolved import \.\/icon\.svg\?react from index\.jsx \(MODULE_NOT_FOUND\)/)
}))

// Behind an import() or a require() too, where a miss would only warn, the bundle building without the file.
test('buildBundle resolves a query behind an import() or require() as a static import\'s, held to --resources alike', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'lazy.js': "export const Logo = () => import('./icon.svg?svgr')\n", 'raw.cjs': "module.exports = require('./icon.svg?raw')\n" })
  writeAssets(tmp)
  const edgesOf = (bundle) => Object.fromEntries([...bundle.imports.values()].flatMap((byParent) => [...byParent].flatMap(([parent, specs]) => [...specs].map(([spec, file]) => [`${parent} ${spec}`, file]))))
  await Promise.all([{}, { mainFields: ['browser', 'module', 'main'] }].map(async (options) => {
    const bundle = await buildBundle({ cwd: tmp, entries: ['lazy.js', 'raw.cjs'], resources: ['svg'], ...options })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'lazy.js', 'raw.cjs'])
    t.assert.deepStrictEqual(edgesOf(bundle), { 'lazy.js ./icon.svg?svgr': 'icon.svg', 'raw.cjs ./icon.svg?raw': 'icon.svg' })
    await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['lazy.js', 'raw.cjs'], resources: [], ...options }),
      /\.\/icon\.svg\?svgr from lazy\.js resolves to icon\.svg, which a source bundle can't carry/)
  }))
}))

cliTest('CLI: bundle carries the native addons a require() names by a path spelled in part, as resources', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': 'const target = `${process.platform}-${process.arch}`\nmodule.exports = require(`./native/lib_${target}_nodejs.node`)\n',
    'literal.js': "module.exports = require('./native/lib_linux-x64_nodejs.node')\n",
  }, { name: 'natives', version: '0.0.0' })
  const addon = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe])
  writeTree(tmp, { 'native/lib_linux-x64_nodejs.node': addon, 'native/lib_darwin-arm64_nodejs.node': 'not an addon, but named as one\n', 'native/other.node': addon })
  const outPath = join(tmp, 'out.br')
  const lockPath = join(tmp, 'out.lock.json')

  // With no --resources: every file the path can name, for every target at once.
  const r = await runCli(['bundle', `--output=${outPath}`, `--lockfile=${lockPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /unresolved/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const natives = ['native/lib_darwin-arm64_nodejs.node', 'native/lib_linux-x64_nodejs.node']
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', ...natives])
  t.assert.equal(bundle.formats.get('native/lib_linux-x64_nodejs.node'), 'resource:base64')
  t.assert.equal(bundle.sources.get('native/lib_linux-x64_nodejs.node'), addon.toString('base64'))
  t.assert.equal(bundle.formats.get('native/lib_darwin-arm64_nodejs.node'), 'resource')
  // Each an edge of the specifier that spells it, which a run asks for.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), Object.fromEntries(natives.map((name) => [`./${name}`, name])))
  const lockfile = Lockfile.parse(readFileSync(lockPath, 'utf8'))
  t.assert.deepStrictEqual(Object.keys(lockfile.modules.get('.').files).toSorted(), ['index.js', ...natives])

  // A browser or React Native target loads no native addon.
  const fields = await runCli(['bundle', '--mainFields=main', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(fields.status, 0, `stderr: ${fields.stderr}`)
  t.assert.match(fields.stderr, /require <dynamic> from index\.js \(dynamic\)/)
  t.assert.deepStrictEqual([...Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8')).sources.keys()], ['index.js'])

  // One spelled whole is carried as well, with no --resources either.
  const literal = await runCli(['bundle', `--output=${outPath}`, 'literal.js'], { cwd: tmp })
  t.assert.equal(literal.status, 0, `stderr: ${literal.stderr}`)
  const spelled = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...spelled.sources.keys()].toSorted(), ['literal.js', 'native/lib_linux-x64_nodejs.node'])
  t.assert.equal(spelled.formats.get('native/lib_linux-x64_nodejs.node'), 'resource:base64')
  // But for a browser or React Native target, by --resources alone.
  const literalFields = await runCli(['bundle', '--mainFields=main', `--output=${outPath}`, 'literal.js'], { cwd: tmp })
  t.assert.notEqual(literalFields.status, 0)
  t.assert.match(literalFields.stderr, /\.\/native\/lib_linux-x64_nodejs\.node from literal\.js resolves to native\/lib_linux-x64_nodejs\.node, which a source bundle can't carry/)
  const allowed = await runCli(['bundle', '--mainFields=main', '--resources=node', `--output=${outPath}`, 'literal.js'], { cwd: tmp })
  t.assert.equal(allowed.status, 0, `stderr: ${allowed.stderr}`)
  t.assert.deepStrictEqual([...Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8')).sources.keys()].toSorted(), ['literal.js', 'native/lib_linux-x64_nodejs.node'])
}))

cliTest('CLI: bundle carries the WASM a require.resolve() names, as a native addon, with no --resources, and a load resolves it', withTmp(async (t, tmp) => {
  // @workflow/next's loader, which resolves the SWC plugin @swc/core loads by that path.
  jsProject(tmp, { 'loader.cjs': "const plugin = require.resolve('@workflow/swc-plugin')\nconsole.log(require('node:path').basename(plugin), require('node:fs').readFileSync(plugin, 'hex'))\n" })
  writeTree(tmp, {
    'node_modules/@workflow/swc-plugin/package.json': JSON.stringify({ name: '@workflow/swc-plugin', version: '1.0.0', type: 'module', main: 'swc_plugin_workflow.wasm', exports: { '.': './swc_plugin_workflow.wasm' } }),
    'node_modules/@workflow/swc-plugin/swc_plugin_workflow.wasm': '\0asm',
  })
  const outPath = join(tmp, 'out.br')
  const bundled = await runCli(['bundle', `--output=${outPath}`, 'loader.cjs'], { cwd: tmp })
  t.assert.equal(bundled.status, 0, `stderr: ${bundled.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const wasm = 'node_modules/@workflow/swc-plugin/swc_plugin_workflow.wasm'
  t.assert.equal(bundle.formats.get(wasm), 'resource')
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('loader.cjs')), { '@workflow/swc-plugin': wasm })
  // Resolved from the bundle, as a native addon is.
  const loaded = await runCli(['run', '--lock=ignore', '--bundle=load', `--bundle-file=${outPath}`, 'loader.cjs'], { cwd: tmp })
  t.assert.equal(loaded.status, 0, `stderr: ${loaded.stderr}`)
  t.assert.match(loaded.stdout, /^swc_plugin_workflow\.wasm 0061736d$/m)
}))

// `answer() -> 42`, with bytes that are no UTF-8 as a real module's are.
const ANSWER_WASM = Buffer.from('0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b0003016e80', 'hex')

cliTest('CLI: a WASM module an import loads is bundled, captured and served from the bundle, with no --resources', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { answer } from './m.wasm'\nimport source mod from './m.wasm'\nconsole.log(answer(), new WebAssembly.Instance(mod).exports.answer())\n" })
  writeFileSync(join(tmp, 'm.wasm'), ANSWER_WASM)
  const outputs = ['scanned.br', 'captured.br']
  const bundled = await runCli(['bundle', '--output=scanned.br', 'index.js'], { cwd: tmp })
  t.assert.equal(bundled.status, 0, `stderr: ${bundled.stderr}`)
  const captured = await runCli(['run', '--lock=ignore', '--bundle=add', '--bundle-file=captured.br', 'index.js'], { cwd: tmp })
  t.assert.equal(captured.status, 0, `stderr: ${captured.stderr}`)
  t.assert.equal(captured.stdout.trim(), '42 42')
  for (const output of outputs) t.assert.equal(Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, output))).toString('utf8')).formats.get('m.wasm'), 'resource:base64', output)
  // Its bytes the bundle's, not the disk's.
  rmSync(join(tmp, 'm.wasm'))
  for (const output of outputs) {
    // eslint-disable-next-line no-await-in-loop -- one load per bundle
    const loaded = await runCli(['run', '--lock=ignore', '--bundle=load', `--bundle-file=${output}`, 'index.js'], { cwd: tmp })
    t.assert.equal(loaded.status, 0, `${output}: ${loaded.stderr}`)
    t.assert.equal(loaded.stdout.trim(), '42 42', output)
  }
}))

cliTest('CLI: a run records a WASM module an import loads in its lockfile and bundle, and a frozen load serves it', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'p.js': "import * as m from './m.wasm'\nconsole.log('ok', Object.keys(m))\n" })
  // An empty module, its bytes valid UTF-8: a `resource` as text, not `resource:base64`, served back as the same bytes.
  const wasm = Buffer.from('0061736d01000000', 'hex')
  writeFileSync(join(tmp, 'm.wasm'), wasm)
  const captured = await runCli(['run', '--lock=add', '--bundle=add', '--bundle-file=p.br', 'p.js'], { cwd: tmp })
  t.assert.equal(captured.status, 0, `stderr: ${captured.stderr}`)
  t.assert.equal(captured.stdout.trim(), 'ok []')
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'p.br'))).toString('utf8'))
  t.assert.equal(bundle.formats.get('m.wasm'), 'resource')
  t.assert.deepStrictEqual(Buffer.from(bundle.sources.get('m.wasm')), wasm)
  t.assert.equal(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).formats.get('m.wasm'), 'resource')
  // The lockfile attests the bytes the bundle serves, with none on disk.
  rmSync(join(tmp, 'm.wasm'))
  const loaded = await runCli(['run', '--lock=frozen', '--bundle=load', '--bundle-file=p.br', 'p.js'], { cwd: tmp })
  t.assert.equal(loaded.status, 0, `stderr: ${loaded.stderr}`)
  t.assert.equal(loaded.stdout.trim(), 'ok []')
}))

cliTest('CLI: a WASM module\'s own imports are bundled, and a load links them from the bundle', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { run } from './m.wasm'\nconsole.log(run())\n", 'dep.js': 'export const answer = () => 42\n' })
  // `run() -> answer()`, `answer` imported from `./dep.js`.
  writeFileSync(join(tmp, 'm.wasm'), Buffer.from('0061736d010000000105016000017f021301082e2f6465702e6a7306616e737765720000030201000707010372756e00010a0601040010000b', 'hex'))
  const bundled = await runCli(['bundle', '--output=scanned.br', 'index.js'], { cwd: tmp })
  t.assert.equal(bundled.status, 0, `stderr: ${bundled.stderr}`)
  t.assert.deepStrictEqual([...Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'scanned.br'))).toString('utf8')).sources.keys()].toSorted(), ['dep.js', 'index.js', 'm.wasm'])
  rmSync(join(tmp, 'm.wasm'))
  rmSync(join(tmp, 'dep.js'))
  const loaded = await runCli(['run', '--lock=ignore', '--bundle=load', '--bundle-file=scanned.br', 'index.js'], { cwd: tmp })
  t.assert.equal(loaded.status, 0, `stderr: ${loaded.stderr}`)
  t.assert.equal(loaded.stdout.trim(), '42')
}))

cliTest('CLI: bundle refuses a WASM module an import instantiates under two URLs, which Node keeps apart', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { answer as a } from './m.wasm?a'\nimport { answer as b } from './m.wasm?b'\nconsole.log(a(), b())\n" })
  writeFileSync(join(tmp, 'm.wasm'), ANSWER_WASM)
  const bundled = await runCli(['bundle', '--output=out.br', 'index.js'], { cwd: tmp })
  t.assert.notEqual(bundled.status, 0)
  t.assert.match(bundled.stderr, /unresolved import \.\/m\.wasm\?b from index\.js \(a WASM module an import instantiates under another URL too/)
}))

cliTest('CLI: run refuses a JS module, or a WASM module\'s second instance, at a URL with a query or fragment, as bundle does', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'a.js': 'export const a = 1\n',
    'query.js': "import { a } from './a.js?x'\nconsole.log(a)\n",
    'fragment.js': "import { a } from './a.js#x'\nconsole.log(a)\n",
    'split.js': "import './m.wasm?module'\nimport './m.wasm'\n",
    // As Prisma's edge client imports its query compiler.
    'index.js': "import { a } from './a.js'\nimport { answer } from './m.wasm?module'\nconsole.log(a, answer())\nif (process.env.IMPORT) await import(new URL(process.env.IMPORT, import.meta.url))\n",
  })
  writeFileSync(join(tmp, 'm.wasm'), ANSWER_WASM)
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
  t.assert.deepStrictEqual(Object.fromEntries([...Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'index.js.br'))).toString('utf8')).imports.values()][0].get('index.js')), { './a.js': 'a.js', './m.wasm?module': 'm.wasm' })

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
  mkdirSync(join(tmp, 'node_modules/pkg'), { recursive: true })
  jsProject(tmp, {
    'node_modules/pkg/package.json': '{ "name": "pkg", "version": "1.0.0" }',
    'node_modules/pkg/a.mjs': 'export const a = 1\n',
    'add.js': "import 'pkg/a.mjs'\n",
    'load.js': "import './node_modules/pkg/a.mjs?x'\n",
  })
  const run = (bundle, entry) => runCli(['run', '--dependencies', '--lock=ignore', `--bundle=${bundle}`, entry], { cwd: tmp })
  t.assert.equal((await run('add', 'add.js')).status, 0)
  const loaded = await run('load', 'load.js')
  t.assert.notEqual(loaded.status, 0)
  t.assert.ok(loaded.stderr.includes('/node_modules/pkg/a.mjs?x: a query or fragment on a JS or JSON module, which Node loads as a module of its own, and a bundle records the file alone'), loaded.stderr)
}))

cliTest('CLI: bundle --resources rejects a code extension and non-JS bundles', async (t) => {
  const code = await runCli(['bundle', '--resources=js', 'index.js'])
  t.assert.notEqual(code.status, 0)
  t.assert.match(code.stderr, /resources entry 'js' is a code extension/)

  const nonJs = await runCli(['bundle', '--resources=png', 'a.sol'])
  t.assert.notEqual(nonJs.status, 0)
  t.assert.match(nonJs.stderr, /--resources is only valid for JS bundles/)
})

test('buildBundle threads resources through to the scanner (programmatic API)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'res-prog', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import icon from './icon.svg'\nexport const app = icon\n")
  writeFileSync(join(tmp, 'icon.svg'), '<svg/>\n')
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['index.js'] }),
    /which a source bundle can't carry/,
    'default (no resources) must fail closed on a reached asset',
  )
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], resources: ['svg'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'index.js'])
  t.assert.equal(bundle.formats.get('icon.svg'), 'resource')
}))

cliTest('CLI: bundle --resources carries an extensionless allowlisted filename and ignores unreached extensions', withTmp(async (t, tmp) => {
  // classifyExtension falls back to the basename for extensionless files, so --resources=NOTICE
  // carries a reached `NOTICE` by name. `png` is allowlisted but nothing imports one -> it's a no-op.
  jsProject(tmp, { 'index.js': "import notice from './NOTICE'\nexport const app = notice\n" })
  writeFileSync(join(tmp, 'NOTICE'), 'all rights reserved\n')
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--resources=NOTICE,png', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['NOTICE', 'index.js'],
    'the extensionless allowlisted file is carried; the unreached png extension adds nothing')
  t.assert.equal(bundle.formats.get('NOTICE'), 'resource')
}))

runCliTests()
