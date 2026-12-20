import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { isBuiltin } from 'node:module'
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { Scan, getParser, impliesTypescript, rawTransferFits, scan, withoutSuffix } from '../stasis/src/scan.js'
import { inReactNative } from '../stasis/src/flow.js'
import { loadTsconfigCompilerOptions, loadTsconfigPaths, packageTsconfigPaths, tsconfigFiles } from '../stasis/src/resolve-typescript.js'
import { Vfs, createVfsHost } from '../stasis/src/vfs-bundle.js'
import { withTmp } from './tmp.helper.js'
import { diskHost } from '@exodus/stasis-core/host'

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'stasis', 'bin', 'stasis.js')
const cjsFixture = join(here, 'fixtures', 'cli-run-cjs')
const tsFixture = join(here, 'fixtures', 'cli-run-ts')
const nmCjsFixture = join(here, 'fixtures', 'cli-run-nm-cjs')
const esmConditionsFixture = join(here, 'fixtures', 'scan-esm-conditions')
const moduleSyncFixture = join(here, 'fixtures', 'scan-module-sync')

const {
  EXODUS_STASIS_LOCK: _l,
  EXODUS_STASIS_SCOPE: _s,
  EXODUS_STASIS_BUNDLE: _b,
  EXODUS_STASIS_BUNDLE_FILE: _bf,
  EXODUS_STASIS_DEBUG: _d,
  ...cleanEnv
} = process.env

const runCli = (args, opts = {}) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8', env: cleanEnv, ...opts })

// Collapse imports across condition keys into a flat parent->spec->file table. The runtime
// loader records whatever condition set Node reports for each edge (which can differ between
// CJS and ESM resolutions in the same run), while the static scan records the single
// condition set it was invoked with -- so we compare edges, not condition keys.
function flattenImports(imports) {
  const flat = new Map()
  const each = imports instanceof Map ? imports.values() : Object.values(imports)
  for (const byParent of each) {
    const entries = byParent instanceof Map ? byParent : Object.entries(byParent)
    for (const [parent, specs] of entries) {
      if (!flat.has(parent)) flat.set(parent, new Map())
      const dest = flat.get(parent)
      const specEntries = specs instanceof Map ? specs : Object.entries(specs)
      for (const [spec, file] of specEntries) dest.set(spec, file)
    }
  }
  return flat
}

// The disk host, counting the reads of each package.json made through it.
function manifestCountingHost() {
  const counts = { manifests: 0 }
  const host = new Proxy(diskHost, {
    get(target, key) {
      const value = target[key]
      if (key !== 'readFile') return typeof value === 'function' ? value.bind(target) : value
      return (path, ...rest) => {
        if (basename(String(path)) === 'package.json') counts.manifests++
        return value.call(target, path, ...rest)
      }
    },
  })
  return { host, counts }
}

function captureRuntimeBundle(fixture, entry, tmp, { full = false } = {}) {
  const bundlePath = join(tmp, 'snapshot.br')
  const args = ['run', '--lock=add', '--bundle=add', `--bundle-file=${bundlePath}`]
  // ed41d6f flipped `stasis run`'s default to scope=full; --dependencies is the
  // node_modules-only opt-in. The two fixtures have explicit scope in their
  // stasis.config.json (cli-run-cjs: full, cli-run-nm-cjs: node_modules), so
  // pass --dependencies for the nm-scoped one to avoid env-vs-file conflict.
  if (!full) args.push('--dependencies')
  args.push(entry)
  const r = runCli(args, { cwd: fixture })
  if (r.status !== 0) throw new Error(`stasis run failed: ${r.stderr}`)
  return JSON.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf-8'))
}

test('scan walks a relative CJS require chain without executing it', (t) => {
  const result = scan([join(cjsFixture, 'src/entry.cjs')]).toRelative(cjsFixture)
  t.assert.deepStrictEqual([...result.entries], ['src/entry.cjs'])
  t.assert.deepStrictEqual([...result.files.keys()].toSorted(), ['src/entry.cjs', 'src/hello.cjs'])
  t.assert.equal(result.files.get('src/entry.cjs').format, 'commonjs')
  t.assert.equal(result.files.get('src/hello.cjs').format, 'commonjs')
  t.assert.deepStrictEqual(result.unresolved, [])

  const edges = result.files.get('src/entry.cjs').edges
  t.assert.equal(edges.length, 1)
  t.assert.deepStrictEqual(edges[0], { kind: 'require', spec: './hello.cjs', child: 'src/hello.cjs' })
})

test('scan resolves bare specifiers through node_modules without executing them', (t) => {
  const result = scan([join(nmCjsFixture, 'src/entry.js')]).toRelative(nmCjsFixture)
  t.assert.deepStrictEqual([...result.files.keys()].toSorted(), [
    'node_modules/fake-cjs-nm/index.js',
    'src/entry.js',
  ])
  const entry = result.files.get('src/entry.js')
  t.assert.equal(entry.format, 'module')
  t.assert.equal(entry.edges.length, 1)
  t.assert.deepStrictEqual(entry.edges[0], {
    kind: 'import',
    spec: 'fake-cjs-nm',
    child: 'node_modules/fake-cjs-nm/index.js',
  })
})

test('a scan reads the package.json a file\'s format turns on once, however many files are under it', withTmp((t, dir) => {
  const manifestsRead = (count) => {
    const root = join(dir, `p${count}`)
    mkdirSync(root)
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'p', type: 'commonjs' }))
    writeFileSync(join(root, 'a.js'), Array.from({ length: count }, (_, i) => `require('./b${i}.js')\n`).join(''))
    for (let i = 0; i < count; i++) writeFileSync(join(root, `b${i}.js`), 'module.exports = 1\n')
    const { host, counts } = manifestCountingHost()
    const scanned = new Scan({ host }).walk([join(root, 'a.js')])
    t.assert.equal(scanned.files.size, count + 1)
    return counts.manifests
  }
  t.assert.equal(manifestsRead(6), manifestsRead(1))
}))

// Raw transfer, where the platform takes it, hands over the AST oxc's JSON does, its module record
// and errors too: literals whose values JSON can't carry (a BigInt, a RegExp) among them.
test('the parser\'s ASTs by raw transfer are those by JSON', (t) => {
  const source = (named) => [
    `import a, { ${named} } from 'a'`, "export * from 'b'", "export { c } from 'c'", "const d = require('d')",
    'if (__DEV__) import(`e`)', 'const big = 10n', 'const re = /f+/giu', "const tagged = String.raw`g${1}`",
    'const jsx = <H i="j" {...k} />', 'label: for (;;) break label', 'class L { #m = 1; static { this.n = 2 } }',
  ].join('\n')
  const parsed = (file, text, options) => [getParser().parseSync(file, text, options), getParser().parseSync(file, text, { ...options, experimentalRawTransfer: false })]
  for (const [file, named, options] of [['a.tsx', 'type T', { sourceType: 'module', lang: 'tsx' }], ['a.js', 'u', { sourceType: 'unambiguous', lang: 'jsx' }]]) {
    const [raw, json] = parsed(file, source(named), options)
    t.assert.ok(raw.program.body.length > 10)
    t.assert.deepStrictEqual(raw.program, json.program)
    t.assert.deepStrictEqual(raw.module, json.module)
    t.assert.deepStrictEqual(raw.errors, [])
  }
  const [raw, json] = parsed('b.js', "require('a')\nlet = ;\n", { sourceType: 'commonjs' })
  t.assert.ok(raw.errors.length > 0)
  t.assert.deepStrictEqual(raw.errors, json.errors)
  t.assert.deepStrictEqual(raw.program, json.program)
})

test('raw transfer takes a machine of 8 GiB, and never Vercel', (t) => {
  t.assert.strictEqual(rawTransferFits(4 * 2 ** 30, {}), false)
  t.assert.strictEqual(rawTransferFits(16 * 2 ** 30, {}), true)
  for (const VERCEL_ENV of ['production', 'preview', 'development', '']) t.assert.strictEqual(rawTransferFits(16 * 2 ** 30, { VERCEL_ENV }), false)
})

// Raw transfer's 6 GiB buffer can't be had on a 4 GiB machine: there the parser takes JSON. As a server's build parses,
// in a worker, under an address space with no room for that buffer (Linux's `ulimit -v`): on a machine said to be
// 4 GiB, and on Vercel whatever the machine says.
test('the parser parses where raw transfer\'s buffer can\'t be had', { skip: process.platform !== 'linux' && 'ulimit -v' }, (t) => {
  const scanUrl = new URL('../stasis/src/scan.js', import.meta.url).href
  const parse = `import(${JSON.stringify(scanUrl)}).then(({ getParser }) => require('node:worker_threads').parentPort.postMessage(getParser().parseSync('a.js', "require('a')", {}).program.body.length))`
  const small = "const os = require('node:os'); os.totalmem = () => 4 * 2 ** 30; require('node:module').syncBuiltinESMExports()\n"
  for (const [worker, env] of [[small + parse, process.env], [parse, { ...process.env, VERCEL_ENV: 'production' }]]) {
    const main = `new (require('node:worker_threads').Worker)(${JSON.stringify(worker)}, { eval: true }).on('message', (count) => process.stdout.write(\`\${count}\\n\`))`
    const run = spawnSync('sh', ['-c', 'ulimit -v 5600000 && exec "$0" -e "$1"', process.execPath, main], { encoding: 'utf-8', env })
    t.assert.strictEqual(run.stderr, '')
    t.assert.strictEqual(run.stdout, '1\n')
    t.assert.strictEqual(run.status, 0)
  }
})

test('scan does not load the target file (top-level side effects never fire)', (t) => {
  // entry.cjs prints "hello, world\n" if executed; scan should not produce any output.
  // Run in a child process so the assertion is bulletproof against in-process buffering.
  const probe = `const { scan } = await import(process.argv[1]); scan([process.argv[2]])`
  const r = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', probe, join(here, '..', 'stasis', 'src/scan.js'), join(cjsFixture, 'src/entry.cjs')],
    { encoding: 'utf-8' }
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.equal(r.stdout, '', 'scan must not emit anything entry.cjs would log')
  t.assert.equal(r.stderr, '')
})

test('scan records module files that fail to parse in parseErrors with no edges', withTmp((t, tmp) => {
  // oxc-parser recovers from syntax errors instead of throwing, so scan must
  // read parsed.errors itself -- otherwise a broken file silently scans as a
  // leaf and any imports inside it vanish from the graph. For module files the
  // partial records are discarded: a missed static edge is an invisible hole.
  const entry = join(tmp, 'entry.mjs')
  const broken = join(tmp, 'broken.mjs')
  writeFileSync(entry, "import './broken.mjs'\n")
  writeFileSync(broken, 'export const x = {\nimport "./hidden.mjs"\n')
  const result = scan([entry])
  t.assert.equal(result.parseErrors.length, 1)
  t.assert.ok(result.parseErrors[0].url.endsWith('/broken.mjs'))
  t.assert.ok(result.parseErrors[0].message.length > 0)
  t.assert.equal(result.parseErrors[0].format, 'module')
  t.assert.equal(result.parseErrors[0].recovered, true)
  const info = [...result.files].find(([url]) => url.endsWith('/broken.mjs'))[1]
  t.assert.ok(info.parseError, 'files entry must carry the parseError flag')
  t.assert.deepStrictEqual(info.edges, [], 'a module file we could not parse must not contribute edges')

  // toRelative carries parseErrors through, root-relative.
  const rel = scan([entry]).toRelative(tmp)
  t.assert.equal(rel.parseErrors.length, 1)
  t.assert.equal(rel.parseErrors[0].file, 'broken.mjs')
}))

test('scan salvages edges from a script (CJS) file with a parse error (import.meta in CJS)', withTmp((t, tmp) => {
  // `import.meta` is a SyntaxError in CJS; oxc reports it as an error but
  // error-recovers a complete AST. The require() edge must survive, with the
  // parse error recorded alongside it.
  const entry = join(tmp, 'entry.cjs')
  writeFileSync(entry, "require('./guard.cjs')\n")
  writeFileSync(join(tmp, 'guard.cjs'), "const dir = import.meta.dirname\nmodule.exports = require('./extra.cjs')\n")
  writeFileSync(join(tmp, 'extra.cjs'), 'module.exports = 1\n')
  const result = scan([entry])
  t.assert.equal(result.parseErrors.length, 1)
  t.assert.ok(result.parseErrors[0].url.endsWith('/guard.cjs'))
  t.assert.equal(result.parseErrors[0].format, 'commonjs')
  t.assert.equal(result.parseErrors[0].recovered, true)
  const info = [...result.files].find(([url]) => url.endsWith('/guard.cjs'))[1]
  t.assert.ok(info.parseError, 'files entry must carry the parseError flag')
  t.assert.equal(info.edges.length, 1, 'the require edge must be salvaged from the recovered AST')
  t.assert.ok([...result.files.keys()].some((u) => u.endsWith('/extra.cjs')), 'salvaged edges must be walked')
}))

test('scan reads and resolves an entry given as a link from its target, as node does its main, recorded at the path given', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'root', version: '1.0.0' },
    'app/package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'app/a.js': "import used from 'used'\nimport './b.js'\n",
    'app/b.js': '',
    'app/node_modules/used/package.json': { name: 'used', version: '1.0.0' },
    'app/node_modules/used/index.js': 'module.exports = 1\n',
  })
  symlinkSync(join('app', 'a.js'), join(tmp, 'entry.js'))
  const result = scan([join(tmp, 'entry.js')]).toRelative(tmp)
  t.assert.deepStrictEqual([...result.entries], ['entry.js'])
  t.assert.deepStrictEqual([...result.files.keys()].toSorted(), ['app/b.js', 'app/node_modules/used/index.js', 'entry.js'])
  t.assert.equal(result.files.get('entry.js').format, 'module')
  t.assert.deepStrictEqual(result.unresolved, [])
  t.assert.deepStrictEqual(Object.fromEntries(result.imports.get('node, import, module-sync, node-addons').get('entry.js')), { used: 'app/node_modules/used/index.js', './b.js': 'app/b.js' })
}))

test('scan parses a top-level return or new.target in CJS cleanly, as Node\'s module wrapper allows', withTmp((t, tmp) => {
  // Node runs CJS inside a wrapper function, so both are legal at the top level. Every way a file
  // is CJS must parse clean: .cjs, .js under "type": "commonjs", and a typeless .js Node detects
  // as CJS (parsed `unambiguous`, i.e. as a script, then re-parsed as `commonjs`).
  const guard = "if (!process.env.NEVER) return\nconsole.log(new.target)\nmodule.exports = require('./extra.cjs')\n"
  writeFileSync(join(tmp, 'extra.cjs'), 'module.exports = 1\n')
  const check = (entry, format) => {
    const result = scan([entry])
    t.assert.deepStrictEqual(result.parseErrors, [], `${entry} must parse clean`)
    const info = [...result.files].find(([url]) => url.endsWith(`/${basename(entry)}`))[1]
    t.assert.equal(info.format, format)
    t.assert.equal(info.parseError, undefined)
    t.assert.equal(info.edges.length, 1)
    t.assert.ok([...result.files.keys()].some((u) => u.endsWith('/extra.cjs')), 'the require edge must be walked')
  }

  writeFileSync(join(tmp, 'guard.cjs'), guard)
  check(join(tmp, 'guard.cjs'), 'commonjs')

  mkdirSync(join(tmp, 'typed'))
  writeFileSync(join(tmp, 'typed', 'package.json'), JSON.stringify({ name: 'typed', version: '0.0.0', type: 'commonjs' }))
  writeFileSync(join(tmp, 'typed', 'guard.js'), guard.replace('./extra.cjs', '../extra.cjs'))
  check(join(tmp, 'typed', 'guard.js'), 'commonjs')

  mkdirSync(join(tmp, 'typeless'))
  writeFileSync(join(tmp, 'typeless', 'package.json'), JSON.stringify({ name: 'typeless', version: '0.0.0' }))
  writeFileSync(join(tmp, 'typeless', 'guard.js'), guard.replace('./extra.cjs', '../extra.cjs'))
  check(join(tmp, 'typeless', 'guard.js'), 'commonjs')
  writeFileSync(join(tmp, 'typeless', 'guard.ts'), guard.replace('./extra.cjs', '../extra.cjs'))
  check(join(tmp, 'typeless', 'guard.ts'), 'commonjs-typescript')
}))

test('scan applies Node module-syntax detection to ambiguous .js (no "type" in scope)', withTmp((t, tmp) => {
  // package.json without "type": plain node runs ESM-syntax .js as ESM
  // (detect-module). scan must record format=module and resolve the file's
  // own edges under import conditions, or the bundle silently records the
  // wrong format and dies at load while plain node runs fine.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'detect', version: '0.0.0' }))
  const dep = join(tmp, 'dep.js')
  writeFileSync(dep, "export { y } from './leaf.js'\n")
  writeFileSync(join(tmp, 'leaf.js'), 'export const y = 1\n')
  const result = scan([dep])
  const depInfo = [...result.files].find(([url]) => url.endsWith('/dep.js'))[1]
  t.assert.equal(depInfo.format, 'module')
  t.assert.equal(depInfo.edges.length, 1)
  t.assert.deepStrictEqual(result.unresolved, [])
  // dynamic import() alone must NOT flip a CJS file to module (matches Node).
  const plain = join(tmp, 'plain.js')
  writeFileSync(plain, "import('./leaf.js').catch(() => {})\nmodule.exports = 1\n")
  const r2 = scan([plain])
  t.assert.equal([...r2.files].find(([url]) => url.endsWith('/plain.js'))[1].format, 'commonjs')
  // Top-level await alone MUST flip (Node counts TLA as module syntax, and so does oxc's
  // `unambiguous` mode since 0.109; before that, scan's retry-as-module caught it). Not a parse error.
  const tla = join(tmp, 'tla.js')
  writeFileSync(tla, 'const one = await Promise.resolve(1)\n')
  const r3 = scan([tla])
  t.assert.equal([...r3.files].find(([url]) => url.endsWith('/tla.js'))[1].format, 'module')
  t.assert.deepStrictEqual(r3.parseErrors, [])
  // Static imports AND top-level await: oxc < 0.109 flagged the await as an error even though it
  // saw the module syntax, and a module-family parse error is fatal -- plain node ran the file
  // while `stasis bundle` refused it. It must be a clean module with its edges.
  const mixed = join(tmp, 'mixed.js')
  writeFileSync(mixed, "import { y } from './leaf.js'\nconst one = await Promise.resolve(y)\n")
  const r4 = scan([mixed])
  const mixedInfo = [...r4.files].find(([url]) => url.endsWith('/mixed.js'))[1]
  t.assert.equal(mixedInfo.format, 'module')
  t.assert.equal(mixedInfo.edges.length, 1)
  t.assert.deepStrictEqual(r4.parseErrors, [])
}))

test('scan records a parse error for JSX in a .js file, and js:true parses past it', withTmp((t, tmp) => {
  // oxc (like tsc) only auto-enables JSX for .jsx/.tsx by extension, so JSX in a .js file is an
  // "Unexpected token" parse error by default. `jsx: true` opts the .js family into JSX parsing.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'jsx', version: '0.0.0', type: 'module' }))
  const entry = join(tmp, 'App.js')
  writeFileSync(entry, "import { greet } from './greet.js'\nexport const App = () => <Text>{greet}</Text>\n")
  writeFileSync(join(tmp, 'greet.js'), "export const greet = 'hi'\n")

  const def = scan([entry])
  t.assert.equal(def.parseErrors.length, 1, 'JSX in .js is a parse error by default')
  t.assert.ok(def.parseErrors[0].url.endsWith('/App.js'))
  // The parse failed, so the module edge to greet.js was never enumerated.
  t.assert.ok(![...def.files].some(([url]) => url.endsWith('/greet.js')), 'edge behind the JSX is unreachable by default')

  const withJsx = scan([entry], { jsx: true })
  t.assert.deepStrictEqual(withJsx.parseErrors, [], 'jsx:true parses the JSX cleanly')
  t.assert.ok([...withJsx.files].some(([url]) => url.endsWith('/greet.js')), 'the import past the JSX is now walked')
}))

test('scan jsx:true parses JSX in a typeless package and still detects module vs commonjs (RN convention)', withTmp((t, tmp) => {
  // React Native's package.json usually has no "type", so .js files hit oxc's `unambiguous`
  // sourceType (declared === null) -- the primary jsx path. JSX must parse AND syntax detection
  // must still pick the right format: ESM syntax -> module, require/module.exports -> commonjs.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-typeless', version: '0.0.0' })) // no "type"

  const esm = join(tmp, 'esm.js')
  writeFileSync(esm, "import { greet } from './greet.js'\nexport const App = () => <Text>{greet}</Text>\n")
  writeFileSync(join(tmp, 'greet.js'), "export const greet = 'hi'\n")
  const esmScan = scan([esm], { jsx: true })
  t.assert.deepStrictEqual(esmScan.parseErrors, [], 'JSX in a typeless .js must parse under jsx:true')
  t.assert.equal([...esmScan.files].find(([url]) => url.endsWith('/esm.js'))[1].format, 'module',
    'import/export syntax must still be detected as module even with JSX enabled')
  t.assert.ok([...esmScan.files].some(([url]) => url.endsWith('/greet.js')), 'the edge behind the JSX is walked')

  const cjs = join(tmp, 'cjs.js')
  writeFileSync(cjs, "const { Row } = require('./greet.js')\nmodule.exports = () => <Row/>\n")
  const cjsScan = scan([cjs], { jsx: true })
  t.assert.deepStrictEqual(cjsScan.parseErrors, [], 'JSX in a typeless CJS .js must parse under jsx:true')
  t.assert.equal([...cjsScan.files].find(([url]) => url.endsWith('/cjs.js'))[1].format, 'commonjs',
    'require/module.exports must still be detected as commonjs even with JSX enabled')
}))

test('scan jsx:true does not enable JSX for the .ts family (its <T> generics collide with JSX)', withTmp((t, tmp) => {
  // TypeScript reserves JSX for .tsx; a .ts file uses `<T>` for generics. jsx:true leaves .ts
  // JSX-free: a generic .ts still parses, and JSX in a .ts is still a parse error.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'jsxts', version: '0.0.0', type: 'module' }))
  const generic = join(tmp, 'ok.ts')
  writeFileSync(generic, 'export function id<T>(x: T): T {\n  return x\n}\n')
  t.assert.deepStrictEqual(scan([generic], { jsx: true }).parseErrors, [], 'a generic .ts still parses under jsx:true')

  const jsxTs = join(tmp, 'bad.ts')
  writeFileSync(jsxTs, 'export const App = () => <Text>hi</Text>\n')
  t.assert.equal(scan([jsxTs], { jsx: true }).parseErrors.length, 1, 'JSX in a .ts stays a parse error even with jsx:true')
}))

test('scan reports dynamic require() as unresolved', withTmp((t, tmp) => {
  const file = join(tmp, 'dyn.cjs')
  writeFileSync(file, `const name = process.env.MOD\nmodule.exports = require(name)\n`)
  const result = scan([file])
  t.assert.equal(result.unresolved.length, 1)
  t.assert.equal(result.unresolved[0].kind, 'require')
  t.assert.equal(result.unresolved[0].reason, 'dynamic')
  t.assert.ok(result.unresolved[0].parentURL.endsWith('/dyn.cjs'))
}))

test('withoutSuffix: the specifier before its query or fragment, a leading `#` kept', (t) => {
  t.assert.equal(withoutSuffix('./logo.svg?react'), './logo.svg')
  t.assert.equal(withoutSuffix('./worker.js?worker&url'), './worker.js')
  t.assert.equal(withoutSuffix('./icons.svg#check'), './icons.svg')
  t.assert.equal(withoutSuffix('pkg/icon.svg?url#x'), 'pkg/icon.svg')
  t.assert.equal(withoutSuffix('#icons/logo.svg?react'), '#icons/logo.svg')
  t.assert.equal(withoutSuffix('#internal'), null)
  t.assert.equal(withoutSuffix('./plain.js'), null)
})

// Vite (svgr's `?react`, its own `?url`/`?raw`/`?inline`), esbuild and webpack resolve the file before the suffix.
test('scan resolves an import that misses again without its query or fragment, by require() and import() too, keyed as written, but onto a module', withTmp((t, tmp) => {
  const files = {
    'package.json': JSON.stringify({ name: 'app', version: '0.0.0', type: 'module', imports: { '#icons/*': './icons/*' } }),
    'entry.js': [
      "import Logo from './logo.svg?react'",
      "import url from './logo.svg?url'",
      "import worker from './worker.js?worker&url'",
      "import data from './data.json?raw'",
      "import css from './style.css?inline'",
      "import check from './icons/check.svg#mark'",
      "import star from '#icons/star.svg?react'",
      "import pkgIcon from 'pkg/icon.svg?url'",
      "import odd from './odd?name.js'",
      "export { default as raw } from './logo.svg?raw'",
      "const required = require('./logo.svg?raw')",
      "const wasm = () => import('./logo.svg?module')",
      "const svgr = () => import('./logo.svg?svgr')",
      "const lazyWorker = () => import('./worker.js?worker')",
      'export default [Logo, url, worker, data, css, check, star, pkgIcon, odd, required, wasm, svgr, lazyWorker]',
      '',
    ].join('\n'),
    'logo.svg': '<svg/>',
    'worker.js': "import './dep.js'\n",
    'dep.js': '',
    'data.json': '{}',
    'style.css': '.a { color: red }',
    'odd?name.js': '',
    'odd': '',
    'icons/check.svg': '<svg/>',
    'icons/star.svg': '<svg/>',
    'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', version: '1.0.0', exports: { './icon.svg': './assets/icon.svg' } }),
    'node_modules/pkg/assets/icon.svg': '<svg/>',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), content)
  }
  const result = scan([join(tmp, 'entry.js')], { resources: new Set(['svg']) })
  const { files: scanned, imports, unresolved } = result.toRelative(tmp)
  // Not onto a module Node evaluates, which it loads apart from the file (`./dep.mjs?a` isn't `./dep.mjs`), where the
  // bundle's would be one: a miss, which behind an import() warns as any does.
  const SUFFIXED_MODULE = 'a query or fragment on a JS or JSON module, which Node loads as a module of its own'
  t.assert.deepStrictEqual(unresolved.map(({ kind, spec, reason }) => [kind, spec, reason]), [
    ['import', './worker.js?worker&url', SUFFIXED_MODULE],
    ['import', './data.json?raw', SUFFIXED_MODULE],
    ['dynamic-import', './worker.js?worker', SUFFIXED_MODULE],
  ])
  t.assert.deepStrictEqual(Object.fromEntries(flattenImports(imports).get('entry.js')), {
    './logo.svg?react': 'logo.svg',
    './logo.svg?url': 'logo.svg',
    './style.css?inline': 'style.css',
    './icons/check.svg#mark': join('icons', 'check.svg'),
    '#icons/star.svg?react': join('icons', 'star.svg'),
    'pkg/icon.svg?url': join('node_modules', 'pkg', 'assets', 'icon.svg'),
    // A file named so is the whole specifier's.
    './odd?name.js': 'odd?name.js',
    // An export-from's and a require()'s.
    './logo.svg?raw': 'logo.svg',
    './logo.svg?module': 'logo.svg',
    './logo.svg?svgr': 'logo.svg',
  })
  // What a suffix names is scanned as its file is: a stylesheet as one.
  t.assert.equal(scanned.get('logo.svg').resource, true)
  t.assert.equal(scanned.get('style.css').format, 'css')
  t.assert.ok(!scanned.has('worker.js'))

  // Without suffixes (Metro), each misses as written, but where Node's resolution makes a URL of the pattern's target.
  const strict = scan([join(tmp, 'entry.js')], { resources: new Set(['svg']), suffixes: false }).toRelative(tmp)
  t.assert.deepStrictEqual(strict.unresolved.map((u) => u.spec), ['./logo.svg?react', './logo.svg?url', './worker.js?worker&url', './data.json?raw', './style.css?inline', './icons/check.svg#mark', 'pkg/icon.svg?url', './logo.svg?raw', './logo.svg?raw', './logo.svg?module', './logo.svg?svgr', './worker.js?worker'])
}))

test('scan reports a suffixed import missing either way as written, its targets and tsc\'s hint without the suffix, but a module', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), "import a from './missing.svg?react'\nimport b from './util.js?raw'\nimport c from 'fs?raw'\nimport d from '@/logo.svg?react'\nexport default [a, b, c, d]\n")
  writeFileSync(join(tmp, 'util.ts'), 'export default 1\n')
  writeFileSync(join(tmp, 'logo.svg'), '<svg/>')
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } }))
  const typescriptPaths = loadTsconfigPaths(join(tmp, 'tsconfig.json'))
  const real = realpathSync(tmp)
  const result = scan([join(tmp, 'entry.ts')], { missTargets: true, typescriptPaths })
  t.assert.deepStrictEqual(result.unresolved.map(({ spec, reason, targets, typescriptURL }) => ({ spec, reason, targets, typescriptURL })), [
    { spec: './missing.svg?react', reason: 'MODULE_NOT_FOUND', targets: [join(real, 'missing.svg')], typescriptURL: undefined },
    // Node lands no `.js` on its `.ts` source; tsc would, but onto a module --typescript refuses as Node does.
    { spec: './util.js?raw', reason: 'MODULE_NOT_FOUND', targets: [join(real, 'util.js')], typescriptURL: undefined },
    // No builtin is named with a suffix.
    { spec: 'fs?raw', reason: 'MODULE_NOT_FOUND', targets: undefined, typescriptURL: undefined },
    // A `paths` alias, which only tsc's resolution maps.
    { spec: '@/logo.svg?react', reason: 'MODULE_NOT_FOUND', targets: undefined, typescriptURL: pathToFileURL(join(real, 'logo.svg')).toString() },
  ])
  // Under --typescript, the file tsc picks, but a module.
  const typed = scan([join(tmp, 'entry.ts')], { typescript: true, typescriptPaths, resources: new Set(['svg']) }).toRelative(tmp)
  t.assert.equal(flattenImports(typed.imports).get('entry.ts').get('@/logo.svg?react'), 'logo.svg')
  t.assert.deepStrictEqual(typed.unresolved.map(({ spec, reason }) => [spec, reason]), [
    ['./missing.svg?react', 'MODULE_NOT_FOUND'],
    ['./util.js?raw', 'a query or fragment on a JS or JSON module, which Node loads as a module of its own'],
    ['fs?raw', 'MODULE_NOT_FOUND'],
  ])
}))

// A native addon at each of `names` under `dir`: bytes that are no UTF-8, as one's are.
const writeNatives = (dir, names) => {
  for (const name of names) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), Buffer.from([0x7F, 0x45, 0x4C, 0x46, 0xFF, 0xFE]))
  }
}

// What a scan of `entry` carries beside it, each a resource, and its edges to them by specifier.
const nativesOf = (t, result, dir, entry) => {
  const { files, imports } = result.toRelative(dir)
  const natives = [...files].filter(([file]) => file !== entry)
  for (const [file, info] of natives) t.assert.deepStrictEqual(info, { format: null, edges: [], resource: true }, file)
  return { files: natives.map(([file]) => file).toSorted(), edges: Object.fromEntries(flattenImports(imports).get(entry) ?? []) }
}

test('scan follows a require() of a native addon whose path is spelled in part to each file it can name', withTmp((t, tmp) => {
  writeNatives(tmp, [
    'native/lib_linux-x64_nodejs.node', 'native/lib_darwin-arm64_nodejs.node', 'native/lib__nodejs.node',
    // Not spelled by it: another name, more after the extension, a directory deeper.
    'native/other.node', 'native/lib_win32_nodejs.node.bak', 'native/sub/lib_deep_nodejs.node',
  ])
  // A directory it spells names no addon, whatever Node resolves it to.
  mkdirSync(join(tmp, 'native', 'lib_dir_nodejs.node'))
  writeFileSync(join(tmp, 'native', 'lib_dir_nodejs.node', 'index.js'), 'module.exports = 1\n')
  const entry = join(tmp, 'index.cjs')
  writeFileSync(entry, 'const target = `${process.platform}-${process.arch}`\nmodule.exports = require(`./native/lib_${target}_nodejs.node`)\n')

  const result = scan([entry])
  t.assert.deepStrictEqual(result.unresolved, [], 'a require() followed to its addons is no dynamic one')
  const names = ['native/lib__nodejs.node', 'native/lib_darwin-arm64_nodejs.node', 'native/lib_linux-x64_nodejs.node']
  // Each an edge of the specifier that spells it, as a run records the one it loads; with no `resources` entry.
  t.assert.deepStrictEqual(nativesOf(t, result, tmp, 'index.cjs'), { files: names, edges: Object.fromEntries(names.map((name) => [`./${name}`, name])) })
  t.assert.deepStrictEqual(result.toRelative(tmp).files.get('index.cjs').edges.map(({ kind, spec, native }) => ({ kind, spec, native })),
    names.map((name) => ({ kind: 'require', spec: `./${name}`, native: true })))
  t.assert.deepStrictEqual([...result.imports.keys()], ['require, node, node-addons, module-sync'])
}))

test('scan follows a native addon spelled by a `+` of strings, above the file and through the directories it spells', withTmp((t, tmp) => {
  writeNatives(tmp, [
    'prebuilds/linux-x64/addon.node', 'prebuilds/darwin-arm64/addon.node', 'prebuilds/linux-x64/other.node', 'prebuilds/addon.node',
    'build/Release/a.node', 'build/Debug/a.node', 'build/a.node', 'bin/ab.node',
  ])
  mkdirSync(join(tmp, 'lib'))
  const entry = join(tmp, 'lib', 'load.cjs')
  writeFileSync(entry, [
    "exports.prebuilt = require('../prebuilds/' + process.platform + '-' + process.arch + '/addon.node')",
    "exports.built = require(('../build/' + (process.env.TYPE)) + `/${process.env.NAME}` + '.node')",
    // Expressions with nothing spelled between them are one.
    'exports.bin = require(`../bin/${process.env.A}${process.env.B}.node`)',
  ].join('\n'))

  const result = scan([entry])
  t.assert.deepStrictEqual(result.unresolved, [])
  const names = ['bin/ab.node', 'build/Debug/a.node', 'build/Release/a.node', 'prebuilds/darwin-arm64/addon.node', 'prebuilds/linux-x64/addon.node']
  t.assert.deepStrictEqual(nativesOf(t, result, tmp, 'lib/load.cjs'), { files: names, edges: Object.fromEntries(names.map((name) => [`../${name}`, name])) })
}))

test('scan spells a require() of many expressions against a directory\'s names in linear time', withTmp((t, tmp) => {
  writeNatives(tmp, ['addon.node'])
  writeFileSync(join(tmp, `${'a'.repeat(40)}.txt`), '')
  const entry = join(tmp, 'load.cjs')
  const holes = Array.from({ length: 12 }, (_, i) => `process.env.V${i}`).join(' + ')
  writeFileSync(entry, `exports.addon = require('./' + ${holes} + '.node')\n`)
  const started = performance.now()
  const result = scan([entry])
  t.assert.ok(performance.now() - started < 5000, 'twelve holes against a 44-character name must not backtrack')
  t.assert.deepStrictEqual(nativesOf(t, result, tmp, 'load.cjs').files, ['addon.node'])
}))

test('scan fails on a directory it cannot read, rather than spelling no addon there', withTmp((t, tmp) => {
  writeNatives(tmp, ['native/a.node'])
  const entry = join(tmp, 'index.cjs')
  writeFileSync(entry, 'require(`./native/${process.env.NAME}.node`)\n')
  const denied = join(tmp, 'native')
  const failing = (code) => ({ ...diskHost, readdir: (dir) => { if (dir === denied) throw Object.assign(new Error(code), { code }); return diskHost.readdir(dir) } })
  t.assert.throws(() => scan([entry], { host: failing('EACCES') }), { code: 'EACCES' })
  t.assert.deepStrictEqual(scan([entry], { host: failing('ENOENT') }).unresolved.map(({ reason }) => reason), ['dynamic'])
}))

test('scan leaves a require() dynamic where its path spells no native addon there', withTmp((t, tmp) => {
  writeNatives(tmp, ['native/a.node', 'node_modules/natives-linux/a.node'])
  writeFileSync(join(tmp, 'native', 'a.js'), 'module.exports = 1\n')
  const entry = join(tmp, 'index.cjs')
  const sources = [
    'require(`${__dirname}/native/a.node`)', // no relative path
    'require(`natives-${process.platform}/a.node`)', // a package's
    'require(`./native/${process.env.NAME}`)', // not spelled as an addon
    'require(`./native/${process.env.NAME}.js`)',
    'import(`./native/${process.env.NAME}.node`)', // a require() alone is followed
    'require(`./missing/${process.env.NAME}.node`)', // names none there
    "require('./native/' + 'a.node')", // spelled whole: no literal, as before
    'require(`./${process.env.DIR}.node`)', // an expression spells no `/`
  ]
  for (const source of sources) {
    writeFileSync(entry, `${source}\n`)
    const result = scan([entry])
    t.assert.deepStrictEqual(result.unresolved.map(({ reason }) => reason), ['dynamic'], source)
    t.assert.deepStrictEqual([...result.toRelative(tmp).files.keys()], ['index.cjs'], source)
    t.assert.equal(result.imports.size, 0, source)
  }
}))

test('scan follows a native addon spelled in part only as Node resolves, in the branches that run, and but for an excluded one', withTmp((t, tmp) => {
  writeNatives(tmp, ['native/lib_linux.node', 'native/lib_darwin.node'])
  const entry = join(tmp, 'index.cjs')
  writeFileSync(entry, 'if (__DEV__) module.exports = require(`./native/lib_${process.platform}.node`)\n')

  // A browser or React Native target loads no native addon.
  const bundled = scan([entry], { resolve: () => null })
  t.assert.deepStrictEqual(bundled.unresolved.map(({ reason }) => reason), ['dynamic'])
  // The edge of any dynamic require(), whatever its argument spells.
  t.assert.deepStrictEqual([...bundled.toRelative(tmp).files], [['index.cjs', { format: 'commonjs', edges: [{ kind: 'require', dynamic: true }] }]])

  const folded = scan([entry], { define: { __DEV__: false } })
  t.assert.deepStrictEqual(folded.unresolved, [])
  t.assert.deepStrictEqual([...folded.toRelative(tmp).files.keys()], ['index.cjs'])

  const excluded = scan([entry], { excludes: (path) => (path.endsWith('lib_darwin.node') ? {} : undefined) })
  t.assert.deepStrictEqual(nativesOf(t, excluded, tmp, 'index.cjs'), { files: ['native/lib_linux.node'], edges: { './native/lib_linux.node': 'native/lib_linux.node' } })
  t.assert.deepStrictEqual(excluded.toRelative(tmp).unresolved, [{ parent: 'index.cjs', kind: 'require', spec: './native/lib_darwin.node', reason: 'excluded by excludeModules' }])
}))

test('scan carries the WASM a require.resolve() names or an import loads, as a native addon', withTmp((t, tmp) => {
  // @workflow/next's loader require.resolve()s its SWC plugin, WASM that @swc/core loads by that path.
  writeTree(tmp, {
    'node_modules/@workflow/swc-plugin/package.json': JSON.stringify({ name: '@workflow/swc-plugin', version: '1.0.0', type: 'module', exports: { '.': './swc_plugin_workflow.wasm' } }),
    'node_modules/@workflow/swc-plugin/swc_plugin_workflow.wasm': '\0asm',
    'wasm/lib_linux.wasm': '\0asm',
    'index.cjs': "require.resolve('@workflow/swc-plugin')\nrequire(`./wasm/lib_${process.platform}.wasm`)\n",
    // Node's own WASM modules, by each kind of import.
    'a.wasm': '\0asm', 'b.wasm': '\0asm', 'c.wasm': '\0asm',
    'index.mjs': "import './a.wasm'\nimport source b from './b.wasm'\nexport * from './c.wasm'\nawait import('./a.wasm')\n",
  })
  const result = scan([join(tmp, 'index.cjs')])
  t.assert.deepStrictEqual(result.unresolved, [])
  const names = ['node_modules/@workflow/swc-plugin/swc_plugin_workflow.wasm', 'wasm/lib_linux.wasm']
  t.assert.deepStrictEqual(nativesOf(t, result, tmp, 'index.cjs'), { files: names, edges: { '@workflow/swc-plugin': names[0], './wasm/lib_linux.wasm': names[1] } })
  t.assert.deepStrictEqual(result.toRelative(tmp).files.get('index.cjs').edges.map(({ kind, native }) => ({ kind, native })),
    [{ kind: 'require-resolve', native: true }, { kind: 'require', native: true }])

  const modules = scan([join(tmp, 'index.mjs')])
  t.assert.deepStrictEqual(nativesOf(t, modules, tmp, 'index.mjs'), { files: ['a.wasm', 'b.wasm', 'c.wasm'], edges: { './a.wasm': 'a.wasm', './b.wasm': 'b.wasm', './c.wasm': 'c.wasm' } })
  // All but `import source` instantiate it.
  t.assert.deepStrictEqual(modules.toRelative(tmp).files.get('index.mjs').edges.map(({ kind, native, instance, phase }) => ({ kind, native, instance, phase })), [
    { kind: 'import', native: true, instance: true, phase: undefined },
    { kind: 'import', native: true, instance: undefined, phase: 'source' },
    { kind: 'export-from', native: true, instance: true, phase: undefined },
    { kind: 'dynamic-import', native: true, instance: true, phase: undefined },
  ])
  // A bundler's target, by `resources` alone.
  const resolve = (file, spec) => ({ url: pathToFileURL(join(dirname(file), spec)).toString() })
  t.assert.deepStrictEqual([...scan([join(tmp, 'index.mjs')], { resolve }).toRelative(tmp).files.keys()], ['index.mjs'])
}))

// A WASM module importing a function of each module name, as wasm-bindgen's `--target bundler` imports its glue.
const wasmImporting = (...names) => {
  const name = (text) => [Buffer.byteLength(text), ...Buffer.from(text)]
  const section = (id, body) => [id, body.length, ...body]
  const imports = names.flatMap((module) => [...name(module), ...name('f'), 0, 0])
  return Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, [1, 0x60, 0, 0]), ...section(2, [names.length, ...imports])])
}

test('scan follows what a WASM module an import instantiates imports, as Node links it', withTmp((t, tmp) => {
  writeTree(tmp, {
    // `wasm:` names V8's builtins, `wasm-js:` none Node links.
    'm.wasm': wasmImporting('./dep.js', 'wasm:js-string', 'wasm-js:x', 'node:process', './dep.js'),
    'dep.js': 'export const f = () => {}\n',
    'source.mjs': "import source m from './m.wasm'\n",
    // Carried whole by the require.resolve() first, scanned again once the import instantiates it.
    'index.cjs': "require.resolve('./m.wasm')\nrequire('./late.mjs')\n",
    'late.mjs': "import './m.wasm'\n",
  })
  const traced = { format: null, edges: [{ kind: 'import', spec: './dep.js', child: 'dep.js' }, { kind: 'import', spec: 'node:process', builtin: true }], resource: true }
  // A tree all unpacked: every file's scan is kept whole.
  const host = { ...diskHost, touches: () => 0 }
  const memo = new Map()
  for (const entry of ['index.cjs', 'late.mjs']) {
    const result = scan([join(tmp, entry)], { host, memo }).toRelative(tmp)
    t.assert.deepStrictEqual(result.unresolved, [], entry)
    t.assert.deepStrictEqual(result.files.get('m.wasm'), traced, entry)
    t.assert.deepStrictEqual([...result.imports.values()].flatMap((byParent) => [...byParent.get('m.wasm') ?? []]), [['./dep.js', 'dep.js']], entry)
  }
  // Never instantiated: a leaf, whatever the memo's earlier scans made of it.
  const compiled = scan([join(tmp, 'source.mjs')], { host, memo }).toRelative(tmp)
  t.assert.deepStrictEqual([[...compiled.files.keys()], compiled.files.get('m.wasm')], [['source.mjs', 'm.wasm'], { format: null, edges: [], resource: true }])
}))

test('scan refuses a WASM module an import instantiates under a second URL, which Node keeps apart', withTmp((t, tmp) => {
  writeTree(tmp, {
    'm.wasm': wasmImporting(),
    // An empty fragment is the same URL; `import source` of a refused specifier is refused too.
    'index.mjs': "import './m.wasm?a'\nimport './m.wasm?a#'\nimport source s from './m.wasm?b'\nawait import('./m.wasm?b')\n",
    'other.mjs': "import './m.wasm#c'\nimport source s from './m.wasm'\n",
  })
  const reason = 'a WASM module an import instantiates under another URL too, which Node loads as a module of its own'
  const result = scan([join(tmp, 'index.mjs'), join(tmp, 'other.mjs')]).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [
    { parent: 'index.mjs', kind: 'import', spec: './m.wasm?b', reason },
    { parent: 'index.mjs', kind: 'dynamic-import', spec: './m.wasm?b', reason },
    { parent: 'other.mjs', kind: 'import', spec: './m.wasm#c', reason },
  ])
  t.assert.deepStrictEqual(result.files.get('index.mjs').edges.map((e) => [e.spec, e.child ?? e.error]), [['./m.wasm?a', 'm.wasm'], ['./m.wasm?a#', 'm.wasm'], ['./m.wasm?b', reason], ['./m.wasm?b', reason]])
  const specs = [...result.imports.values()].flatMap((byParent) => [...byParent].flatMap(([parent, specMap]) => [...specMap.keys()].map((spec) => `${parent} ${spec}`)))
  t.assert.deepStrictEqual(specs, ['index.mjs ./m.wasm?a', 'index.mjs ./m.wasm?a#', 'other.mjs ./m.wasm'])
}))

test('scan carries the native addon a require() resolves to, spelled whole or as a package whose main is one', withTmp((t, tmp) => {
  // As napi-rs lays out a platform's binary: a package of its own, whose main is the addon.
  writeNatives(tmp, ['native/addon.node', 'node_modules/@swc/core-linux-x64-gnu/swc.linux-x64-gnu.node'])
  writeFileSync(join(tmp, 'node_modules', '@swc', 'core-linux-x64-gnu', 'package.json'), JSON.stringify({ name: '@swc/core-linux-x64-gnu', version: '1.0.0', main: 'swc.linux-x64-gnu.node' }))
  const entry = join(tmp, 'index.cjs')
  writeFileSync(entry, "exports.own = require('./native/addon.node')\nexports.swc = require('@swc/core-linux-x64-gnu')\n")
  const names = ['native/addon.node', 'node_modules/@swc/core-linux-x64-gnu/swc.linux-x64-gnu.node']
  const edges = { './native/addon.node': names[0], '@swc/core-linux-x64-gnu': names[1] }

  const result = scan([entry])
  t.assert.deepStrictEqual(result.unresolved, [])
  t.assert.deepStrictEqual(nativesOf(t, result, tmp, 'index.cjs'), { files: names, edges })
  t.assert.deepStrictEqual(result.toRelative(tmp).files.get('index.cjs').edges.map(({ kind, spec, native }) => ({ kind, spec, native })),
    Object.keys(edges).map((spec) => ({ kind: 'require', spec, native: true })))

  // An import of one is no addon Node loads, nor is a browser or React Native target's: carried by `resources` alone.
  const resolve = (file, spec) => ({ url: pathToFileURL(diskHost.resolve(file, spec, ['require'])).toString() })
  for (const [source, options] of [["import './native/addon.node'\n", {}], ["require('./native/addon.node')\n", { resolve }]]) {
    writeFileSync(entry, source)
    const unasked = scan([entry], options).toRelative(tmp)
    t.assert.deepStrictEqual([...unasked.files.keys()], ['index.cjs'], source)
    t.assert.deepStrictEqual(Object.fromEntries(flattenImports(unasked.imports).get('index.cjs')), { './native/addon.node': names[0] }, source)
    const asked = scan([entry], { ...options, resources: new Set(['node']) }).toRelative(tmp)
    t.assert.deepStrictEqual(asked.files.get('native/addon.node'), { format: null, edges: [], resource: true }, source)
  }
}))

test('scan follows a native addon spelled in part through a tree laid out in memory, as on disk', (t) => {
  const vfs = new Vfs()
  vfs.mkdir('/node_modules/dep/native', { recursive: true })
  vfs.writeFile('/package.json', JSON.stringify({ name: 'proj', version: '0.0.0' }))
  vfs.writeFile('/index.cjs', "module.exports = require('dep')\n")
  vfs.writeFile('/node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0' }))
  vfs.writeFile('/node_modules/dep/index.js', 'module.exports = require(`./native/lib_${process.platform}_nodejs.node`)\n')
  for (const name of ['lib_linux_nodejs.node', 'lib_darwin_nodejs.node', 'other.node']) vfs.writeFile(`/node_modules/dep/native/${name}`, new Uint8Array([0x7F, 0x45, 0xFF]))

  const result = scan(['/index.cjs'], { host: createVfsHost(vfs) })
  t.assert.deepStrictEqual(result.unresolved, [])
  const { files, imports } = result.toRelative('/')
  const natives = ['node_modules/dep/native/lib_darwin_nodejs.node', 'node_modules/dep/native/lib_linux_nodejs.node']
  t.assert.deepStrictEqual([...files.keys()].toSorted(), ['index.cjs', 'node_modules/dep/index.js', ...natives])
  for (const name of natives) t.assert.deepStrictEqual(files.get(name), { format: null, edges: [], resource: true })
  t.assert.deepStrictEqual(Object.fromEntries(flattenImports(imports).get('node_modules/dep/index.js')),
    { './native/lib_darwin_nodejs.node': natives[0], './native/lib_linux_nodejs.node': natives[1] })
})

test('scan carries a native addon as a resource where a round replays the file naming it but not the addon', withTmp((t, tmp) => {
  writeNatives(tmp, ['native/lib_linux.node'])
  const entry = join(tmp, 'index.cjs')
  writeFileSync(entry, 'module.exports = require(`./native/lib_${process.platform}.node`)\n')
  // A tree all unpacked: every file's scan is kept whole.
  const host = { ...diskHost, touches: () => 0 }
  const memo = new Map()
  const first = scan([entry], { host, memo })
  const addon = [...first.files.keys()].find((url) => url.endsWith('.node'))
  // As where a round ends between the two.
  t.assert.ok(memo.delete(addon))
  for (const again of [scan([entry], { host, memo }), scan([entry], { host, memo })]) {
    t.assert.deepStrictEqual(again.toRelative(tmp).files, first.toRelative(tmp).files)
    t.assert.deepStrictEqual(nativesOf(t, again, tmp, 'index.cjs'), { files: ['native/lib_linux.node'], edges: { './native/lib_linux.node': 'native/lib_linux.node' } })
  }
}))

// node-gyp-build at `dir`/node_modules, its loader in node-gyp-build.js from 4.6.0 (`split`), else in its main. Its
// source as the real one's in what a scan reads: a require() of the addon by an expression.
const writeNodeGypBuild = (dir, { split = true, name = 'node-gyp-build' } = {}) => {
  const at = join(dir, 'node_modules', 'node-gyp-build')
  mkdirSync(at, { recursive: true })
  writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: split ? '4.8.4' : '4.5.0', main: 'index.js' }))
  const loader = "const path = require('path')\nconst runtimeRequire = require\nmodule.exports = (dir) => runtimeRequire(path.join(dir, 'prebuilds', `${process.platform}-${process.arch}`, 'addon.node'))\n"
  if (split) {
    writeFileSync(join(at, 'index.js'), "module.exports = require('./node-gyp-build.js')\n")
    writeFileSync(join(at, 'node-gyp-build.js'), loader)
  } else {
    writeFileSync(join(at, 'index.js'), loader)
  }
}

// A package at `dir`/node_modules/`name` loading its addon through node-gyp-build by `source`, and its `natives`.
const writePrebuilt = (dir, name, natives, source = "module.exports = require('node-gyp-build')(__dirname)\n") => {
  const at = join(dir, 'node_modules', name)
  writeNatives(at, natives)
  writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  writeFileSync(join(at, 'index.js'), source)
}

const PREBUILDS = ['prebuilds/linux-x64/addon.node', 'prebuilds/linux-x64/addon.musl.node', 'prebuilds/darwin-arm64/addon.node']

// What `entry` reaches of node-gyp-build's: each edge of the file `loader`, a natives' resource leaves.
const loadedBy = (t, result, dir, loader) => {
  const { files, imports } = result.toRelative(dir)
  for (const [file, info] of files) if (file.endsWith('.node')) t.assert.deepStrictEqual(info, { format: null, edges: [], resource: true }, file)
  return Object.fromEntries(flattenImports(imports).get(loader) ?? [])
}

test('scan follows require(\'node-gyp-build\')(__dirname) to each prebuild of the package, as edges of its loader', withTmp((t, tmp) => {
  writeNodeGypBuild(tmp)
  // Not read by node-gyp-build 3 on: another extension, a flat or deeper one, a build of the install's own.
  writePrebuilt(tmp, 'addon', [...PREBUILDS, 'prebuilds/linux-x64/addon.node.sha256', 'prebuilds/addon.node', 'prebuilds/linux-x64/sub/addon.node', 'build/Release/addon.node'])
  // A directory it lists names no addon, whatever Node resolves it to.
  mkdirSync(join(tmp, 'node_modules', 'addon', 'prebuilds', 'win32-x64', 'addon.node'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'addon', 'prebuilds', 'win32-x64', 'addon.node', 'index.js'), 'module.exports = 1\n')
  const entry = join(tmp, 'index.cjs')
  writeFileSync(entry, "module.exports = require('addon')\n")

  const result = scan([entry])
  t.assert.deepStrictEqual(result.unresolved, [])
  const loader = 'node_modules/node-gyp-build/node-gyp-build.js'
  // Keyed as a run keys node-gyp-build's require() of each by its absolute path: from the loader's directory.
  const loaded = ['package.json', ...PREBUILDS].toSorted().map((name) => `node_modules/addon/${name}`)
  t.assert.deepStrictEqual(loadedBy(t, result, tmp, loader), Object.fromEntries(loaded.map((file) => [`../${file.slice('node_modules/'.length)}`, file])))
  const { files, imports } = result.toRelative(tmp)
  t.assert.deepStrictEqual([...files.keys()].toSorted(), ['index.cjs', 'node_modules/addon/index.js', 'node_modules/node-gyp-build/index.js', loader, ...loaded].toSorted())
  t.assert.deepStrictEqual(files.get('node_modules/addon/package.json'), { format: 'json', edges: [] })
  t.assert.deepStrictEqual(files.get(loader).edges.filter((e) => e.child).map(({ kind, spec, native }) => ({ kind, spec, native })),
    loaded.map((file) => ({ kind: 'require', spec: `../${file.slice('node_modules/'.length)}`, native: file.endsWith('.node') || undefined })))
  // The caller's own edges are its require()s alone.
  t.assert.deepStrictEqual(Object.fromEntries(flattenImports(imports).get('node_modules/addon/index.js')), { 'node-gyp-build': 'node_modules/node-gyp-build/index.js' })
  t.assert.deepStrictEqual([...result.imports.keys()], ['require, node, node-addons, module-sync'])
}))

test('scan gives node-gyp-build\'s main the prebuilds before 4.6.0, and the loader each caller\'s, whichever it scans first', withTmp((t, tmp) => {
  writeNodeGypBuild(tmp, { split: false })
  writePrebuilt(tmp, 'one', ['prebuilds/linux-x64/one.node'])
  writePrebuilt(tmp, 'two', ['prebuilds/linux-x64/two.node'])
  const entry = join(tmp, 'index.cjs')
  const expected = {
    '../one/package.json': 'node_modules/one/package.json', '../one/prebuilds/linux-x64/one.node': 'node_modules/one/prebuilds/linux-x64/one.node',
    '../two/package.json': 'node_modules/two/package.json', '../two/prebuilds/linux-x64/two.node': 'node_modules/two/prebuilds/linux-x64/two.node',
  }
  for (const source of ["require('one')\nrequire('two')\n", "require('node-gyp-build')\nrequire('one')\nrequire('two')\n", "require('two')\nrequire('node-gyp-build')\nrequire('one')\n"]) {
    writeFileSync(entry, source)
    const result = scan([entry])
    t.assert.deepStrictEqual(result.unresolved, [], source)
    const loaded = loadedBy(t, result, tmp, 'node_modules/node-gyp-build/index.js')
    t.assert.deepStrictEqual(Object.fromEntries(Object.entries(loaded).toSorted()), expected, source)
  }
}))

test('scan follows node-gyp-build to no prebuild but called with __dirname alone, and on the real package as Node resolves it', withTmp((t, tmp) => {
  writeNodeGypBuild(tmp)
  const entry = join(tmp, 'index.cjs')
  writeFileSync(entry, "module.exports = require('addon')\n")
  const loader = 'node_modules/node-gyp-build/node-gyp-build.js'
  const sources = [
    "module.exports = require('node-gyp-build')(require('path').join(__dirname, '..'))",
    "module.exports = require('node-gyp-build')()",
    "const load = require('node-gyp-build')\nmodule.exports = load(__dirname)",
    "module.exports = require('node-gyp-build').path(__dirname)",
  ]
  for (const source of sources) {
    writePrebuilt(tmp, 'addon', PREBUILDS, `${source}\n`)
    t.assert.deepStrictEqual(loadedBy(t, scan([entry]), tmp, loader), {}, source)
  }

  writePrebuilt(tmp, 'addon', PREBUILDS)
  // An npm alias of another package, which loads its own way.
  writeNodeGypBuild(tmp, { name: 'node-gyp-build-optional-packages' })
  t.assert.deepStrictEqual(loadedBy(t, scan([entry]), tmp, loader), {})
  writeNodeGypBuild(tmp)
  // A browser or React Native target loads no native addon.
  const custom = scan([entry], { resolve: (file, spec) => (isBuiltin(spec) ? { builtin: true } : { url: pathToFileURL(diskHost.resolve(file, spec, ['require'])).toString() }) })
  t.assert.deepStrictEqual(loadedBy(t, custom, tmp, loader), {})
  // Nor one an excluded node-gyp-build would load.
  const excludes = (path) => (path.includes('/node-gyp-build/') ? {} : undefined)
  t.assert.deepStrictEqual(loadedBy(t, scan([entry], { excludes }), tmp, loader), {})
  // But each other.
  const darwin = scan([entry], { excludes: (path) => (path.includes('/darwin-arm64/') ? {} : undefined) })
  t.assert.deepStrictEqual(Object.keys(loadedBy(t, darwin, tmp, loader)), ['../addon/package.json', '../addon/prebuilds/linux-x64/addon.musl.node', '../addon/prebuilds/linux-x64/addon.node'])
}))

test('scan follows node-gyp-build\'s prebuilds through a tree laid out in memory, and as a round replays the caller', withTmp((t, tmp) => {
  const vfs = new Vfs()
  vfs.mkdir('/node_modules/node-gyp-build', { recursive: true })
  vfs.mkdir('/node_modules/addon/prebuilds/linux-x64', { recursive: true })
  vfs.writeFile('/package.json', JSON.stringify({ name: 'proj', version: '0.0.0' }))
  vfs.writeFile('/index.cjs', "module.exports = require('addon')\n")
  vfs.writeFile('/node_modules/node-gyp-build/package.json', JSON.stringify({ name: 'node-gyp-build', version: '4.8.4' }))
  vfs.writeFile('/node_modules/node-gyp-build/index.js', "module.exports = require('./node-gyp-build.js')\n")
  vfs.writeFile('/node_modules/node-gyp-build/node-gyp-build.js', 'const runtimeRequire = require\nmodule.exports = (dir) => runtimeRequire(dir)\n')
  vfs.writeFile('/node_modules/addon/package.json', JSON.stringify({ name: 'addon', version: '1.0.0' }))
  vfs.writeFile('/node_modules/addon/index.js', "module.exports = require('node-gyp-build')(__dirname)\n")
  vfs.writeFile('/node_modules/addon/prebuilds/linux-x64/addon.node', new Uint8Array([0x7F, 0x45, 0xFF]))
  const loader = 'node_modules/node-gyp-build/node-gyp-build.js'
  const expected = { '../addon/package.json': 'node_modules/addon/package.json', '../addon/prebuilds/linux-x64/addon.node': 'node_modules/addon/prebuilds/linux-x64/addon.node' }
  t.assert.deepStrictEqual(loadedBy(t, scan(['/index.cjs'], { host: createVfsHost(vfs) }), '/', loader), expected)

  writeNodeGypBuild(tmp)
  writePrebuilt(tmp, 'addon', PREBUILDS)
  const entry = join(tmp, 'index.cjs')
  writeFileSync(entry, "module.exports = require('addon')\n")
  // A tree all unpacked: every file's scan is kept whole, the loader's without the edges its callers give it.
  const host = { ...diskHost, touches: () => 0 }
  const memo = new Map()
  const first = scan([entry], { host, memo }).toRelative(tmp)
  const kept = memo.get(pathToFileURL(join(tmp, loader)).toString())
  t.assert.ok(kept.file.edges.every((e) => !e.spec.startsWith('../addon/')))
  for (const again of [scan([entry], { host, memo }), scan([entry], { host, memo })]) {
    t.assert.deepStrictEqual(again.toRelative(tmp), first)
    t.assert.equal(Object.keys(loadedBy(t, again, tmp, loader)).length, 4)
  }
}))

// The files a scan of `entry` under `define` (and `options`) reaches, by name.
const reached = (entry, define, options) => [...scan([entry], { define, ...options }).files.keys()].map((url) => basename(url)).toSorted()

// One file per branch: `x.js` is reached exactly where the branch that requires it can run.
const writeBranches = (dir, entry, source, names) => {
  writeFileSync(join(dir, entry), source)
  for (const name of names) writeFileSync(join(dir, `${name}.js`), `module.exports = '${name}'\n`)
}

test('scan define leaves out the imports of the branches the defined values keep from running', withTmp((t, tmp) => {
  const names = ['dev', 'prod', 'ternaryDev', 'ternaryProd', 'and', 'or', 'typeofDev', 'neDev', 'looseEq', 'dynamicImport', 'nested', 'elseIf']
  writeBranches(tmp, 'entry.cts', [
    "if (__DEV__) { require('./dev.js') } else { require('./prod.js') }",
    "module.exports = __DEV__ ? require('./ternaryDev.js') : require('./ternaryProd.js')",
    "__DEV__ && require('./and.js')",
    "!__DEV__ || require('./or.js')",
    "if (typeof __DEV__ !== 'undefined' && (__DEV__ as boolean)) require('./typeofDev.js')",
    "if ('production' !== process.env.NODE_ENV) require('./neDev.js')",
    "if ((process.env).NODE_ENV == `development`) require('./looseEq.js')",
    "if (__DEV__) import('./dynamicImport.js')",
    "if (__DEV__) { if (process.env.NODE_ENV === 'production') require('./nested.js') }",
    "if (process.env.NODE_ENV === 'test') {} else if (!__DEV__) require('./elseIf.js')",
    // A dynamic require the define keeps from running is no unresolved edge either.
    'if (__DEV__) require(process.env.TOOL)',
  ].join('\n'), names)
  const entry = join(tmp, 'entry.cts')
  t.assert.deepStrictEqual(reached(entry), ['entry.cts', ...names.map((n) => `${n}.js`)].toSorted(), 'every branch is walked without a define')
  t.assert.deepStrictEqual(reached(entry, { __DEV__: false, 'process.env.NODE_ENV': 'production' }),
    ['entry.cts', 'prod.js', 'ternaryProd.js', 'elseIf.js'].toSorted())
  t.assert.deepStrictEqual(reached(entry, { __DEV__: true, 'process.env.NODE_ENV': 'development' }),
    ['entry.cts', 'dev.js', 'ternaryDev.js', 'and.js', 'or.js', 'typeofDev.js', 'neDev.js', 'looseEq.js', 'dynamicImport.js'].toSorted())
  t.assert.equal(scan([entry], { define: { __DEV__: false } }).unresolved.length, 0)
  t.assert.equal(scan([entry], { define: { __DEV__: true } }).unresolved.length, 1)
}))

// What it can't fold, nor be sure Metro's constant folding would, after inlining the same values.
test('scan define walks both sides of a test it can\'t fold', withTmp((t, tmp) => {
  writeBranches(tmp, 'entry.cjs', [
    "if (debug && __DEV__) require('./a.js')", // `debug` is no define
    "if (__DEV__ === debug) require('./b.js')",
    "if (process.env.DEBUG) require('./c.js')", // a path the define doesn't give
    "if (process.env.NODE_ENV.length) require('./d.js')", // a property of the value
    "if (__DEV__ > 0) require('./e.js')", // an operator it doesn't fold
    "if (process.env['NODE_ENV'] !== 'production') require('./g.js')", // not the path as written
    "if (process.env?.NODE_ENV !== 'production') require('./h.js')",
    "if (void require('./i.js')) require('./j.js')", // a void of no literal
    "if (__DEV__ || isDebug()) require('./k.js')", // a call: Metro never folds one
    // What React Native's Babel transforms make Metro unable to fold: `??` an assignment, and a
    // `typeof` compared with no string, or with 'object' or 'symbol', a call.
    "process.env.NODE_ENV ?? require('./l.js')",
    "if (typeof __DEV__) require('./m.js')",
    "if (typeof __DEV__ === 'object') require('./n.js')",
    "if (typeof __DEV__ === `boolean`) require('./o.js')",
    "if (__DEV__) require('./f.js')",
  ].join('\n'), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o'])
  t.assert.deepStrictEqual(reached(join(tmp, 'entry.cjs'), { __DEV__: false, 'process.env.NODE_ENV': 'production' }),
    ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'entry.cjs', 'g.js', 'h.js', 'i.js', 'j.js', 'k.js', 'l.js', 'm.js', 'n.js', 'o.js'])
}))

test('scan define leaves a name the file binds or writes itself to the file', withTmp((t, tmp) => {
  const own = {
    'const.cjs': 'const __DEV__ = true',
    'param.cjs': 'function f(__DEV__) {}',
    'pattern.cjs': 'const { a: [__DEV__] } = {}',
    'assign.cjs': '__DEV__ = true',
    'import.mjs': "import { env as __DEV__ } from 'node:process'",
    'process.cjs': 'const process = globalThis.process',
    'env.cjs': 'process.env = {}',
    'nodeEnv.cjs': "process.env.NODE_ENV = 'development'",
    'computedEnv.cjs': "process.env[name] = 'development'",
  }
  for (const [file, binding] of Object.entries(own)) {
    writeBranches(tmp, file, `${binding}\nif (__DEV__ || process.env.NODE_ENV !== 'production') require('./dev.js')\n`, ['dev'])
    t.assert.ok(reached(join(tmp, file), { __DEV__: false, 'process.env.NODE_ENV': 'production' }).includes('dev.js'), `${file}: ${binding}`)
  }
  // A name the file binds keeps only that define from applying; one it merely declares for the
  // type checker, or a path beside the define's that it writes, keeps none.
  const other = {
    'declare.ts': 'declare const __DEV__: boolean\ndeclare global { var __DEV__: boolean }',
    'otherEnv.cjs': "process.env.DEBUG = '1'",
  }
  for (const [file, binding] of Object.entries(other)) {
    writeBranches(tmp, file, `${binding}\nif (__DEV__ || process.env.NODE_ENV !== 'production') require('./dev.js')\n`, ['dev'])
    t.assert.ok(!reached(join(tmp, file), { __DEV__: false, 'process.env.NODE_ENV': 'production' }).includes('dev.js'), `${file}: ${binding}`)
  }
  writeBranches(tmp, 'shadowedDev.cjs', "const __DEV__ = true\nif (__DEV__) require('./dev.js')\nif (process.env.NODE_ENV !== 'production') require('./prod.js')\n", ['dev', 'prod'])
  t.assert.deepStrictEqual(reached(join(tmp, 'shadowedDev.cjs'), { __DEV__: false, 'process.env.NODE_ENV': 'production' }), ['dev.js', 'shadowedDev.cjs'])
}))

test('scan define keeps static imports, and leaves out the right of a test it folds that never runs', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0', type: 'module' }))
  writeBranches(tmp, 'entry.js', [
    "import './a.js'",
    "if (__DEV__) await import('./b.js')",
    "if (__DEV__ && import('./c.js')) import('./d.js')",
    "if (void 0) import('./e.js')",
  ].join('\n'), ['a', 'b', 'c', 'd', 'e'])
  t.assert.deepStrictEqual(reached(join(tmp, 'entry.js'), { __DEV__: false }), ['a.js', 'entry.js'])
}))

test('scan define refuses a name or value it can\'t fold', (t) => {
  t.assert.throws(() => new Scan({ define: { 'process.env[0]': 'x' } }), /--define names an identifier or a dotted path of them/u)
  t.assert.throws(() => new Scan({ define: { __DEV__: {} } }), /--define's value for __DEV__ must be a string, number, boolean or null, not \{\}/u)
  t.assert.throws(() => new Scan({ define: { __DEV__: undefined } }), /not undefined/u)
  t.assert.throws(() => new Scan({ define: ['__DEV__=false'] }), /define must be an object of each name's value/u)
})

// Set of `parent -> child` file edges. We compare on edges rather than full triples
// because Node's CJS->ESM bridge rewrites a `require('./hello.cjs')` specifier into a
// `file:` URL before our resolve hook sees it, while the static scan keeps the source
// spec -- so the runtime and static specifiers disagree on those edges by construction.
// Specifier preservation is verified directly against `Scan` output in scan-only tests.
function edgeSet(flat) {
  const edges = new Set()
  for (const [parent, specs] of flat) for (const child of specs.values()) edges.add(`${parent} -> ${child}`)
  return edges
}

// Two-directional: every runtime edge must appear in the static graph (no missing
// edges) AND every static edge must appear in the runtime graph (no spurious edges).
// The reverse direction is what catches false positives like shadowed-`require`
// resolutions, dual-package wrong-branch picks, etc.
function assertGraphAgrees(t, runtime, staticGraph) {
  const staticEdges = edgeSet(flattenImports(staticGraph.imports))
  const runtimeEdges = edgeSet(flattenImports(runtime.imports))
  for (const e of runtimeEdges) t.assert.ok(staticEdges.has(e), `static graph missing edge: ${e}`)
  for (const e of staticEdges) t.assert.ok(runtimeEdges.has(e), `static graph has spurious edge: ${e}`)
}

// Copy the fixture into tmp before invoking the runtime CLI, since --lock=add writes
// stasis.lock.json next to package.json and we don't want to mutate the source tree.
test('static scan agrees with runtime loader on the CJS fixture', withTmp((t, tmp) => {
  cpSync(cjsFixture, tmp, { recursive: true })
  const runtime = captureRuntimeBundle(tmp, 'src/entry.cjs', tmp, { full: true })
  const staticGraph = scan([join(tmp, 'src/entry.cjs')]).toRelative(tmp)

  t.assert.deepStrictEqual([...staticGraph.entries], runtime.entries)

  const runtimeFiles = new Set(Object.keys(runtime.sources['.'].files))
  const staticFiles = new Set(staticGraph.files.keys())
  for (const f of runtimeFiles) t.assert.ok(staticFiles.has(f), `static graph missing ${f}`)

  assertGraphAgrees(t, runtime, staticGraph)
}))

test('static scan agrees with runtime loader on the node_modules CJS fixture', withTmp((t, tmp) => {
  cpSync(nmCjsFixture, tmp, { recursive: true })
  const runtime = captureRuntimeBundle(tmp, 'src/entry.js', tmp)
  const staticGraph = scan([join(tmp, 'src/entry.js')]).toRelative(tmp)
  assertGraphAgrees(t, runtime, staticGraph)
}))

// --- TypeScript: .ts/.cts/.mts behave like their JS counterparts. ---

test('scan walks a TS import chain and records Node\'s type-stripping formats', (t) => {
  const result = scan([join(tsFixture, 'src/entry.ts')]).toRelative(tsFixture)
  t.assert.deepStrictEqual([...result.entries], ['src/entry.ts'])
  t.assert.deepStrictEqual([...result.files.keys()].toSorted(), ['src/entry.ts', 'src/hello.ts'])
  // type: module package → .ts files are module-typescript, mirroring .js → module
  t.assert.equal(result.files.get('src/entry.ts').format, 'module-typescript')
  t.assert.equal(result.files.get('src/hello.ts').format, 'module-typescript')
  t.assert.deepStrictEqual(result.unresolved, [])

  const edges = result.files.get('src/entry.ts').edges
  t.assert.deepStrictEqual(edges, [{ kind: 'import', spec: './hello.ts', child: 'src/hello.ts' }])
})

test('scan derives commonjs-typescript for .ts in a CJS package and per-extension for .cts/.mts', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-formats', version: '0.0.0' }))
  writeFileSync(join(tmp, 'entry.ts'), 'require("./a.cts")\n')
  writeFileSync(join(tmp, 'a.cts'), 'exports.x = 1 as number\n')
  writeFileSync(join(tmp, 'b.mts'), 'export const y: number = 2\n')
  const result = scan([join(tmp, 'entry.ts'), join(tmp, 'b.mts')]).toRelative(tmp)
  t.assert.equal(result.files.get('entry.ts').format, 'commonjs-typescript')
  t.assert.equal(result.files.get('a.cts').format, 'commonjs-typescript')
  t.assert.equal(result.files.get('b.mts').format, 'module-typescript')
}))

test('scan matches Node\'s module-syntax detection for typeless packages', withTmp((t, tmp) => {
  // No `type` in package.json: Node detects the module system from syntax.
  // Deriving commonjs(-typescript) here would record a format the CJS
  // translator can't execute under --bundle=load.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'detect', version: '0.0.0' }))
  writeFileSync(join(tmp, 'esm.ts'), 'export const x: number = 1\n')
  writeFileSync(join(tmp, 'cjs.ts'), 'exports.x = 1 as number\n')
  writeFileSync(join(tmp, 'esm.js'), 'export const y = 2\n')
  writeFileSync(join(tmp, 'cjs.js'), 'exports.y = 2\n')
  const result = scan([join(tmp, 'esm.ts'), join(tmp, 'cjs.ts'), join(tmp, 'esm.js'), join(tmp, 'cjs.js')]).toRelative(tmp)
  t.assert.equal(result.files.get('esm.ts').format, 'module-typescript')
  t.assert.equal(result.files.get('cjs.ts').format, 'commonjs-typescript')
  t.assert.equal(result.files.get('esm.js').format, 'module')
  t.assert.equal(result.files.get('cjs.js').format, 'commonjs')
}))

test('scan records `import x = require(...)` edges (TS-only CJS import form)', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-import-eq', version: '0.0.0' }))
  writeFileSync(join(tmp, 'entry.cts'), 'import lib = require("./dep.cts")\nlib.x()\n')
  writeFileSync(join(tmp, 'dep.cts'), 'exports.x = (): void => {}\n')
  const result = scan([join(tmp, 'entry.cts')]).toRelative(tmp)
  t.assert.ok(result.files.has('dep.cts'), 'import = require() target must be walked into the bundle')
  t.assert.deepStrictEqual(result.files.get('entry.cts').edges, [
    { kind: 'require', spec: './dep.cts', child: 'dep.cts' },
  ])
  t.assert.deepStrictEqual(result.unresolved, [])
}))

test('scan records no edge for `import type T = require(...)`, which tsc and Node erase', withTmp((t, tmp) => {
  // Regression: the type-only form was an edge, warned unresolved (or bundling ./types.js where there is one), and its
  // miss vetoed an implied --typescript, failing a build that passes without the line.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-import-type-eq', version: '0.0.0' }))
  writeFileSync(join(tmp, 'entry.cts'), 'import type T = require("./types")\nimport lib = require("./dep.cts")\nexport const v: T = lib.x\n')
  writeFileSync(join(tmp, 'types.d.cts'), 'declare const t: number\nexport = t\n')
  writeFileSync(join(tmp, 'dep.cts'), 'exports.x = 1\n')
  const result = scan([join(tmp, 'entry.cts')]).toRelative(tmp)
  t.assert.deepStrictEqual(result.files.get('entry.cts').edges, [{ kind: 'require', spec: './dep.cts', child: 'dep.cts' }])
  t.assert.deepStrictEqual(result.unresolved, [])
  writeFileSync(join(tmp, 'index.ts'), 'import type T = require("./types")\nimport { a } from "./a.js"\nexport const v: number = a\n')
  writeFileSync(join(tmp, 'a.ts'), 'export const a = 1\n')
  t.assert.equal(impliesTypescript([join(tmp, 'index.ts')]), true)
}))

test('scan erases statement-level type imports only, like Node type stripping (verbatimModuleSyntax)', withTmp((t, tmp) => {
  // `import type` / `export type` statements are erased whole, so no edge. A statement that
  // merely lists inline `type` specifiers (`import { type A }` runs as `import {}`) -- or none
  // at all (`import {}`, `export {} from`) -- still loads its module at runtime, so its edge is
  // recorded: exactly the set Node evaluates after stripping types.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-type-only', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'),
    'import type { A } from "./types-only.ts"\n' +
    'export type { B } from "./types-only.ts"\n' +
    'export type * from "./types-only.ts"\n' +
    'import { type C, real } from "./mixed.ts"\n' +
    'import { type D } from "./inline-only.ts"\n' +
    'import {} from "./empty.ts"\n' +
    'export { type E } from "./export-inline.ts"\n' +
    'export {} from "./export-empty.ts"\n' +
    'export const a: A | null = null\nreal()\n')
  writeFileSync(join(tmp, 'types-only.ts'), 'export interface A {}\nexport interface B {}\n')
  writeFileSync(join(tmp, 'mixed.ts'), 'export interface C {}\nexport const real = (): void => {}\n')
  writeFileSync(join(tmp, 'inline-only.ts'), 'export interface D {}\nexport const sideEffect: number = 1\n')
  writeFileSync(join(tmp, 'empty.ts'), 'export const sideEffect: number = 2\n')
  writeFileSync(join(tmp, 'export-inline.ts'), 'export interface E {}\nexport const sideEffect: number = 3\n')
  writeFileSync(join(tmp, 'export-empty.ts'), 'export const sideEffect: number = 4\n')
  const result = scan([join(tmp, 'entry.ts')]).toRelative(tmp)
  t.assert.ok(!result.files.has('types-only.ts'), 'a statement-level type import/re-export must not be bundled')
  for (const loaded of ['mixed.ts', 'inline-only.ts', 'empty.ts', 'export-inline.ts', 'export-empty.ts']) {
    t.assert.ok(result.files.has(loaded), `${loaded} still loads at runtime, so it must be bundled`)
  }
  t.assert.deepStrictEqual(result.unresolved, [])
}))

test('scan files TS ESM-parent edges under the full ESM condition key Node uses', (t) => {
  // module-typescript parents must resolve with the `import` condition set,
  // exactly like module parents -- not the `require` fallback.
  const result = scan([join(tsFixture, 'src/entry.ts')]).toRelative(tsFixture)
  t.assert.deepStrictEqual([...result.imports.keys()], ['node, import, module-sync, node-addons'])
})

test('scan without --flow cannot parse a Flow-typed file (edges vanish, parse error recorded)', withTmp((t, tmp) => {
  // oxc parses JS/TS, not Flow: a Flow-annotated module fails to parse, and (being an
  // eagerly-linked module file) its partial records are discarded, so its import edges vanish.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'flow', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.js'),
    '// @flow\nimport { dep } from "./dep.js"\nfunction f(x: number): string { return String(x) }\nexport const v: string = f(1)\n')
  writeFileSync(join(tmp, 'dep.js'), 'export const dep = 1\n')
  const result = scan([join(tmp, 'entry.js')]).toRelative(tmp)
  t.assert.equal(result.parseErrors.length, 1)
  t.assert.equal(result.parseErrors[0].file, 'entry.js')
  t.assert.deepStrictEqual(result.files.get('entry.js').edges, [], 'a Flow file oxc cannot parse contributes no edges')
  t.assert.ok(!result.files.has('dep.js'), 'the unparsed edge means dep.js is never walked')
}))

test('scan --flow still surfaces a genuine (non-Flow) parse error instead of masking it', withTmp((t, tmp) => {
  // The Flow strip is a fallback that only fires when oxc fails; on a broken-but-not-Flow file the
  // re-parse also fails, so oxc's original parse error must still be recorded (not swallowed).
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.mjs'), 'export const x = {\nimport "./hidden.mjs"\n')
  const result = scan([join(tmp, 'entry.mjs')], { flow: true }).toRelative(tmp)
  t.assert.equal(result.parseErrors.length, 1)
  t.assert.equal(result.parseErrors[0].file, 'entry.mjs')
}))

test('scan --flow strips Flow type syntax before oxc so the real import graph resolves', withTmp((t, tmp) => {
  // flow-remove-types blanks the annotations to whitespace; oxc then parses clean JS and the
  // value import survives, while the type-only import is erased (never loaded at runtime).
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'flow', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.js'),
    '// @flow\n' +
    'import type { T } from "./types.js"\n' +
    'import { dep } from "./dep.js"\n' +
    'type Local = { a: number }\n' +
    'function f(x: number): string { return String(x) }\n' +
    'export const v: Local = { a: f(dep).length }\n')
  writeFileSync(join(tmp, 'dep.js'), 'export const dep = 1\n')
  writeFileSync(join(tmp, 'types.js'), 'export const T = 1\n')
  const result = scan([join(tmp, 'entry.js')], { flow: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.parseErrors, [])
  t.assert.deepStrictEqual(result.unresolved, [])
  const edges = result.files.get('entry.js').edges
  t.assert.deepStrictEqual(edges, [{ kind: 'import', spec: './dep.js', child: 'dep.js' }])
  t.assert.ok(result.files.has('dep.js'), 'the value import is walked')
  t.assert.ok(!result.files.has('types.js'), 'the Flow type-only import is erased, so types.js is never walked')
}))

test('scan --flow reads a file as Metro\'s Babel does: one marked @flow as Flow, any other with types where oxc can\'t parse it', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'flow', version: '0.0.0', type: 'module' }))
  // react-native-prompt-android 1.0's index.ios.js: Flow types and no pragma, which Metro's Babel strips.
  writeFileSync(join(tmp, 'unmarked.js'), 'import { dep } from "./dep.js"\nexport default function prompt(\n    title: ?string,\n    options?: Object\n): void {}\nexport const v = dep\n')
  // Marked anywhere, `require<T>(...)` is Flow's call, though oxc parses it as comparisons, as
  // hermes-parser reads it there; in a file not marked, comparisons, as Babel's own parser reads it.
  writeFileSync(join(tmp, 'marked.js'), '/**\n * Loads a.\n * @flow strict\n */\nexport const a = require<number>("./a.js")\n')
  writeFileSync(join(tmp, 'ambiguous.js'), 'export const f = (x: number): number => x\nexport const b = require<number>("./b.js")\n')
  for (const name of ['dep.js', 'a.js', 'b.js']) writeFileSync(join(tmp, name), 'export const dep = 1\n')
  const result = scan(['unmarked.js', 'marked.js', 'ambiguous.js'].map((name) => join(tmp, name)), { flow: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.parseErrors, [])
  t.assert.ok(result.files.has('dep.js'), 'the unmarked file\'s types are stripped where oxc can\'t parse it')
  t.assert.ok(result.files.has('a.js'), 'the marked file is read as Flow, though oxc parses it')
  t.assert.ok(!result.files.has('b.js'), 'the unmarked file reads what JS can read as JS')

  // Without --flow, the marked file is JS, and the unmarked one a parse error.
  const plain = scan([join(tmp, 'marked.js'), join(tmp, 'unmarked.js')]).toRelative(tmp)
  t.assert.ok(!plain.files.has('a.js'))
  t.assert.deepStrictEqual(plain.parseErrors.map((e) => e.file), ['unmarked.js'])
}))

test('scan --flow leaves .ts sources to oxc (does not run flow-remove-types on TS constructs)', withTmp((t, tmp) => {
  // TS-only syntax (enum) must still bundle under --flow: .ts is excluded from Flow stripping
  // and handed straight to oxc's TS parser.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "./dep.ts"\nexport enum E { A, B }\nexport const v: E = dep\n')
  writeFileSync(join(tmp, 'dep.ts'), 'export const dep = 0\n')
  const result = scan([join(tmp, 'entry.ts')], { flow: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.parseErrors, [])
  t.assert.equal(result.files.get('entry.ts').format, 'module-typescript')
  t.assert.ok(result.files.has('dep.ts'), 'the TS import graph is unaffected by --flow')
}))

// A project tree under `tmp`: `files` maps paths to contents (objects are JSON).
const writeTree = (tmp, files) => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content))
  }
}

const FLOW_CODE = [
  '/**',
  ' * @flow strict-local',
  ' */',
  "import type { Label } from './types.js'",
  "import { prefix } from './prefix.js'",
  'export enum Mode { Quiet, Loud }',
  'hook useLabel(name: string, mode: Mode): Label {',
  '  return match (mode) { Mode.Quiet => prefix + name, Mode.Loud => prefix + name.toUpperCase() }',
  '}',
  'component Greeting(name: string, mode: Mode = Mode.Quiet) { return useLabel(name, mode) }',
  'export default Greeting',
  '',
].join('\n')

test('inReactNative holds for a file of the react-native package alone', (t) => {
  const paths = [
    'node_modules/react-native/Libraries/Text/Text.js',
    '/app/node_modules/.pnpm/react-native@0.85.3/node_modules/react-native/Libraries/Text/Text.js',
    'node_modules/react-native-greeting/Greeting.js',
    'node_modules/react-native/node_modules/nested/index.js',
    'Greeting.js',
  ]
  t.assert.deepStrictEqual(paths.map(inReactNative), [true, true, false, false, false])
})

test('scan --flow lowers the Flow code of a react-native file where stripping alone leaves it, and of no other package\'s', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '0.0.0', type: 'module' },
    'node_modules/react-native/package.json': { name: 'react-native', version: '0.85.3' },
    'node_modules/react-native/Greeting.js': FLOW_CODE,
    'node_modules/react-native/prefix.js': "export const prefix = '> '\n",
    'node_modules/flow-enums-runtime/package.json': { name: 'flow-enums-runtime', version: '0.0.6' },
    'node_modules/flow-enums-runtime/index.js': 'module.exports = (members) => members\n',
    'node_modules/react-native-greeting/package.json': { name: 'react-native-greeting', version: '1.0.0' },
    'node_modules/react-native-greeting/Greeting.js': FLOW_CODE,
  })
  const result = scan(['react-native', 'react-native-greeting'].map((name) => join(tmp, 'node_modules', name, 'Greeting.js')), { flow: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.parseErrors.map((e) => [e.file, e.message]), [['node_modules/react-native-greeting/Greeting.js', 'Flow is not supported']])
  t.assert.deepStrictEqual(result.files.get('node_modules/react-native/Greeting.js'), {
    format: 'module',
    edges: [
      { kind: 'import', spec: './prefix.js', child: 'node_modules/react-native/prefix.js' },
      { kind: 'require', spec: 'flow-enums-runtime', child: 'node_modules/flow-enums-runtime/index.js' },
    ],
  })
  t.assert.deepStrictEqual(result.unresolved, [])
}))

test('scan --flow lowers a react-native file only where stripping alone fails, keeping a genuine parse error', withTmp((t, tmp) => {
  const rn = join(tmp, 'node_modules', 'react-native')
  writeTree(tmp, {
    'node_modules/react-native/package.json': { name: 'react-native', version: '0.85.3', type: 'module' },
    'node_modules/react-native/Greeting.js': FLOW_CODE,
    'node_modules/react-native/typed.js': '// @flow\nimport type { T } from "./t.js"\nexport const f = (x: number): number => x\n',
    'node_modules/react-native/broken.js': '// @flow\nexport const x: number = {\n',
  })
  const scanner = new Scan({ flow: true })
  const typed = scanner.parseFile(join(rn, 'typed.js'))
  t.assert.equal(typed.source, readFileSync(join(rn, 'typed.js'), 'utf8'))
  t.assert.match(scanner.parseFile(join(rn, 'Greeting.js')).source, /function Greeting\(/u)

  const warn = t.mock.method(console, 'warn', () => {})
  const result = scan([join(rn, 'broken.js')], { flow: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.parseErrors.map((e) => e.file), ['node_modules/react-native/broken.js'])
  t.assert.equal(warn.mock.callCount(), 1)
  t.assert.match(warn.mock.calls[0].arguments[0], /^\[stasis\] --flow: could not strip Flow types from .*broken\.js; leaving it to oxc/u)
}))

// --- TypeScript resolution (typescript: true / --typescript). ---
//
// tsc never rewrites specifiers, so TS sources import each other by their OUTPUT names
// (`./x.js` for the file living on disk as `./x.ts`). Node's resolver refuses that mapping,
// so `typescript: true` retries a FAILED resolution with tsc's extension substitution
// (.js -> .ts, .mjs -> .mts, .cjs -> .cts) and TS extension/index probing for extensionless
// specifiers. Fallback-only: an on-disk .js always beats its .ts twin.

test('scan typescript:true maps a missing ./x.js to its on-disk ./x.ts, keyed by the original specifier', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { a } from "./a.js"\nexport const v: number = a\n')
  writeFileSync(join(tmp, 'a.ts'), 'export const a: number = 1\n')
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [])
  t.assert.deepStrictEqual(result.files.get('entry.ts').edges, [{ kind: 'import', spec: './a.js', child: 'a.ts' }])
  t.assert.equal(result.files.get('a.ts').format, 'module-typescript')
  // The recorded edge keeps the source's specifier -- only the target is the mapped file.
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('./a.js'), 'a.ts')
}))

test('scan typescript:true maps a missing ./x.jsx to ./x.tsx, else ./x.ts, as tsc does', withTmp((t, tmp) => {
  // Regression: a .jsx specifier tried only .tsx, so `./comp.jsx` of a comp.ts tsc resolves was left unresolved.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { a } from "./comp.jsx"\nimport { b } from "./both.jsx"\nexport const v: number = a + b\n')
  writeFileSync(join(tmp, 'comp.ts'), 'export const a: number = 1\n')
  writeFileSync(join(tmp, 'both.ts'), 'export const b: number = 2\n')
  writeFileSync(join(tmp, 'both.tsx'), 'export const b: number = 3\n')
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [])
  t.assert.deepStrictEqual(result.files.get('entry.ts').edges, [
    { kind: 'import', spec: './comp.jsx', child: 'comp.ts' },
    { kind: 'import', spec: './both.jsx', child: 'both.tsx' },
  ])
}))

test('scan typescript:true never remaps a specifier whose literal target resolves (.js wins over its .ts twin)', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { a } from "./a.js"\nexport const v: number = a\n')
  writeFileSync(join(tmp, 'a.js'), 'export const a = 1\n')
  writeFileSync(join(tmp, 'a.ts'), 'export const a: number = 999\n')
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.files.get('entry.ts').edges, [{ kind: 'import', spec: './a.js', child: 'a.js' }])
  t.assert.ok(!result.files.has('a.ts'), 'the shadowed .ts twin must not be walked')
}))

test('scan without typescript leaves the .js -> .ts mapping unresolved (off by default)', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { a } from "./a.js"\nexport const v: number = a\n')
  writeFileSync(join(tmp, 'a.ts'), 'export const a: number = 1\n')
  const result = scan([join(tmp, 'entry.ts')]).toRelative(tmp)
  t.assert.equal(result.unresolved.length, 1)
  t.assert.equal(result.unresolved[0].spec, './a.js')
  t.assert.ok(!result.files.has('a.ts'))
}))

test('scan typescript:true maps .mjs -> .mts and .cjs -> .cts', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { m } from "./m.mjs"\nimport c = require("./c.cjs")\nexport const v: number = m + c.x\n')
  writeFileSync(join(tmp, 'm.mts'), 'export const m: number = 1\n')
  writeFileSync(join(tmp, 'c.cts'), 'exports.x = 2 as number\n')
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [])
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('./m.mjs'), 'm.mts')
  t.assert.equal(byParent.get('entry.ts').get('./c.cjs'), 'c.cts')
}))

test('scan typescript:true completes extensionless and directory specifiers with .ts / index.ts', withTmp((t, tmp) => {
  // Node's CJS algorithm already probed .js/.json/.node and directory indexes; only the TS
  // completions are left. .mts/.cts stay explicit-extension-only, exactly like tsc (mirroring
  // how Node never probes .mjs/.cjs).
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0' }))
  writeFileSync(join(tmp, 'entry.ts'),
    'const { u } = require("./util")\nconst { d } = require("./dir")\nconst { s } = require("./x.service")\nrequire("./only-mts")\nmodule.exports = u + d + s\n')
  writeFileSync(join(tmp, 'util.ts'), 'exports.u = 1 as number\n')
  mkdirSync(join(tmp, 'dir'))
  writeFileSync(join(tmp, 'dir', 'index.ts'), 'exports.d = 2 as number\n')
  writeFileSync(join(tmp, 'x.service.ts'), 'exports.s = 3 as number\n')
  writeFileSync(join(tmp, 'only-mts.mts'), 'export const nope: number = 4\n')
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('./util'), 'util.ts')
  t.assert.equal(byParent.get('entry.ts').get('./dir'), 'dir/index.ts')
  t.assert.equal(byParent.get('entry.ts').get('./x.service'), 'x.service.ts')
  t.assert.deepStrictEqual(result.unresolved.map((u) => u.spec), ['./only-mts'], 'extensionless never lands on .mts/.cts')
}))

test('scan typescript:true maps to a .tsx twin without jsx (.tsx is parsed by extension)', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { App } from "./App.js"\nexport const v: unknown = App\n')
  writeFileSync(join(tmp, 'App.tsx'), 'import { dep } from "./dep.ts"\nexport function App(): unknown { return <span>{dep}</span> }\n')
  writeFileSync(join(tmp, 'dep.ts'), 'export const dep: number = 1\n')
  // Node never completes to .tsx, so without typescript the import stays unresolved.
  t.assert.equal(scan([join(tmp, 'entry.ts')]).toRelative(tmp).unresolved.length, 1)
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [])
  t.assert.deepStrictEqual(result.parseErrors, [])
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('./App.js'), 'App.tsx')
  // The .tsx was parsed as TSX and walked past its JSX.
  t.assert.equal(byParent.get('App.tsx').get('./dep.ts'), 'dep.ts')
}))

test('impliesTypescript: TS entries one of whose imports Node misses and tsc resolves, none refusing it', withTmp((t, tmp) => {
  const write = (files) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(tmp, name)), { recursive: true })
      writeFileSync(join(tmp, name), content)
    }
  }
  write({
    'a.ts': 'export const a: number = 1\n',
    'b.mts': 'export const b: number = 1\n',
    'c.tsx': 'export const c = (): unknown => <i />\n',
    'real.js': 'export const real = 1\n',
    'built.ts': 'export const built: number = 1\n',
    'built.js': 'export const built = 1\n',
    'types.d.ts': 'export type T = number\n',
    'decl.d.ts': 'export declare const d: number\n',
    'yes.ts': 'import { a } from "./a.js"\nexport { b } from "./b.mjs"\nimport type { T } from "./types.js"\nimport { x } from "pkg/x.js"\nexport const v: T = a + (await import("./c.jsx")).c\n',
    'yes2.mts': 'import { a } from "./a.js"\nexport const w: number = a\n',
    'plain.ts': 'import { a } from "./a.ts"\nexport const v: number = a\n',
    'bare.ts': 'import { a } from "./a"\nexport const v: number = a\n',
    'tsxbare.ts': 'import { c } from "./c"\nexport const v = c\n',
    'withts.ts': 'import { a } from "./a.ts"\nimport { e } from "./a"\nexport const v: number = a + e\n',
    'mixed.ts': 'import { a } from "./a.js"\nimport { real } from "./real.js"\nexport const v: number = a + real\n',
    'inplace.ts': 'import { a } from "./a.js"\nimport { built } from "./built.js"\nexport const v: number = a + built\n',
    'inplacebare.ts': 'import { a } from "./a"\nimport { built } from "./built"\nexport const v: number = a + built\n',
    'twinless.ts': 'import { a } from "./a.js"\nimport { m } from "./missing.js"\nexport const v: number = a + m\n',
    'twinlessbare.ts': 'import { a } from "./a"\nimport { m } from "./missing"\nexport const v: number = a + m\n',
    'declonly.ts': 'import { d } from "./decl.js"\nexport const v: number = d\n',
    'broken.ts': 'import { a } from "./a.js"\nexport const = \n',
    'entry.js': 'import { a } from "./a.js"\nexport const v = a\n',
    'logo.svg': '<svg/>',
    'svgr.tsx': 'import Logo from "./logo.svg?react"\nimport { a } from "./a.js"\nexport const v = [Logo, a]\n',
    'svgrmissing.tsx': 'import Logo from "./nologo.svg?react"\nimport { a } from "./a.js"\nexport const v = [Logo, a]\n',
    'suffixedts.ts': 'import { a } from "./a.js?raw"\nexport const v: number = a\n',
  })
  const tell = (...entries) => impliesTypescript(entries.map((e) => join(tmp, e)))
  // .js -> .ts, .mjs -> .mts, .jsx -> .tsx or .ts; a type-only import (erased) and a bare one don't count.
  t.assert.equal(tell('yes.ts'), true)
  t.assert.equal(tell('yes.ts', 'yes2.mts'), true)
  // Extensionless, as tsc's bundler and node10 resolution complete it: Node never lands one on a .ts.
  t.assert.equal(tell('bare.ts'), true)
  t.assert.equal(tell('tsxbare.ts'), true)
  t.assert.equal(tell('withts.ts'), true)
  // A JS entry, alone or among TS ones.
  t.assert.equal(tell('entry.js'), false)
  t.assert.equal(tell('yes.ts', 'entry.js'), false)
  // Node-compatible TS: every import resolves as Node does.
  t.assert.equal(tell('plain.ts'), false)
  // A JS source with no TS twin resolves alike either way (allowJs); a JS output beside its TS source refuses it,
  // however it is spelled, as does a relative import neither resolves (a declaration is none).
  t.assert.equal(tell('mixed.ts'), true)
  t.assert.equal(tell('inplace.ts'), false)
  t.assert.equal(tell('inplacebare.ts'), false)
  t.assert.equal(tell('twinless.ts'), false)
  t.assert.equal(tell('twinlessbare.ts'), false)
  t.assert.equal(tell('declonly.ts'), false)
  t.assert.equal(tell('yes.ts', 'inplace.ts'), false)
  // A file before a query or fragment (svgr's `?react`) resolves alike either way; one missing either way refuses it.
  t.assert.equal(tell('svgr.tsx'), true)
  t.assert.equal(tell('svgrmissing.tsx'), false)
  // A module's suffix is no file under --typescript either.
  t.assert.equal(tell('suffixedts.ts'), false)
  // An entry that doesn't parse decides nothing.
  t.assert.equal(tell('broken.ts'), false)
  t.assert.equal(tell(), false)
}))

test('impliesTypescript: directory imports tsc lands on an index.ts or a package.json main\'s source, by import and require alike', withTmp((t, tmp) => {
  const write = (files) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(tmp, name)), { recursive: true })
      writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
    }
  }
  write({
    'package.json': { name: 'dirs', version: '0.0.0', type: 'module' },
    'index.ts': 'export const root: number = 1\n',
    'lib/index.ts': 'export const lib: number = 1\n',
    'ui/index.tsx': 'export const ui = (): unknown => <i />\n',
    'sub/package.json': { name: 'sub', version: '0.0.1', main: './lib/main.js' },
    'sub/lib/main.ts': 'export const s: number = 1\n',
    'js/index.js': 'export const js = 1\n',
    'built/index.ts': 'export const built: number = 1\n',
    'built/index.js': 'export const built = 1\n',
    'empty/.keep': '',
    'dir.ts': 'import { lib } from "./lib"\nexport const v: number = lib\n',
    'slash.ts': 'import { lib } from "./lib/"\nexport const v: number = lib\n',
    'tsx.ts': 'import { ui } from "./ui"\nexport const v = ui\n',
    'main.ts': 'import { s } from "./sub"\nexport const v: number = s\n',
    'required.cts': 'const { lib } = require("./lib")\nmodule.exports = lib\n',
    'nested/dot.ts': 'import { root } from ".."\nexport const v: number = root\n',
    'lib/dot.ts': 'import { lib } from "."\nexport const v: number = lib\n',
    'jsdir.ts': 'import { js } from "./js"\nexport const v = js\n',
    'jsdirmixed.ts': 'import { js } from "./js"\nimport { lib } from "./lib"\nexport const v = js + lib\n',
    'builtdir.ts': 'import { built } from "./built"\nimport { lib } from "./lib"\nexport const v = built + lib\n',
    'emptydir.ts': 'import { lib } from "./lib"\nimport "./empty"\nexport const v = lib\n',
  })
  const tell = (...entries) => impliesTypescript(entries.map((e) => join(tmp, e)))
  t.assert.equal(tell('dir.ts'), true)
  t.assert.equal(tell('slash.ts'), true)
  t.assert.equal(tell('tsx.ts'), true)
  t.assert.equal(tell('main.ts'), true)
  t.assert.equal(tell('required.cts'), true)
  t.assert.equal(tell('nested/dot.ts'), true)
  t.assert.equal(tell('lib/dot.ts'), true)
  // A directory Node resolves to its index.js tells nothing, and refuses it where an index.ts lies beside that.
  t.assert.equal(tell('jsdir.ts'), false)
  t.assert.equal(tell('jsdirmixed.ts'), true)
  t.assert.equal(tell('builtdir.ts'), false)
  // A directory with no index either way is a relative import neither resolves.
  t.assert.equal(tell('emptydir.ts'), false)
}))

test('impliesTypescript: a tsconfig paths alias tells it; a bare import neither resolves does not refuse it', withTmp((t, tmp) => {
  for (const [name, content] of Object.entries({
    'package.json': { name: 'aliased', version: '0.0.0', type: 'module' },
    'tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    'src/x.ts': 'export const x: number = 1\n',
    'src/alias.ts': 'import { x } from "@/x"\nexport const v: number = x\n',
    'src/missing.ts': 'import { x } from "@/x"\nimport "not-installed"\nexport const v: number = x\n',
  })) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  const typescriptPaths = packageTsconfigPaths(tmp, { lenient: true })
  const tell = (entry, contexts) => impliesTypescript([join(tmp, entry)], contexts)
  t.assert.equal(tell('src/alias.ts', [{ typescriptPaths }]), true)
  t.assert.equal(tell('src/missing.ts', [{ typescriptPaths }]), true)
  // Without the tsconfig's paths nothing maps the alias.
  t.assert.equal(tell('src/alias.ts'), false)
}))

test('impliesTypescript: no tell where tsc\'s pick for a .js import lies in node_modules', withTmp((t, tmp) => {
  // x.ts links into an installed package, which the resolver refuses to map to -- with a local
  // x.tsx beside it too, since tsc picks x.ts first.
  mkdirSync(join(tmp, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'pkg', 'x.ts'), 'export const x: number = 1\n')
  symlinkSync(join('node_modules', 'pkg', 'x.ts'), join(tmp, 'x.ts'))
  writeFileSync(join(tmp, 'entry.ts'), 'import { x } from "./x.js"\nexport const v: number = x\n')
  t.assert.equal(impliesTypescript([join(tmp, 'entry.ts')]), false)
  writeFileSync(join(tmp, 'x.tsx'), 'export const x: number = 2\n')
  t.assert.equal(impliesTypescript([join(tmp, 'entry.ts')]), false)
}))

test("impliesTypescript reads an entry given as a link from its target, as the scan does", withTmp((t, tmp) => {
  // tsc's pick for ./x.js lies beside the target, not beside the link.
  mkdirSync(join(tmp, 'app'))
  writeFileSync(join(tmp, 'app', 'index.ts'), 'import { x } from "./x.js"\nexport const v: number = x\n')
  writeFileSync(join(tmp, 'app', 'x.ts'), 'export const x: number = 1\n')
  symlinkSync(join('app', 'index.ts'), join(tmp, 'entry.ts'))
  t.assert.equal(impliesTypescript([join(tmp, 'entry.ts')]), true)
}))

test('impliesTypescript parses CommonJS entries as the scan does (top-level return)', withTmp((t, tmp) => {
  // Node runs CJS in its module wrapper, where a top-level `return` is legal: a .cts entry, a .ts
  // one in a "type": "commonjs" package, and a typeless .ts one Node detects as CJS all parse.
  const body = 'const { dep } = require("./dep.cjs")\nif (!dep) return\nmodule.exports = dep\n'
  for (const [dir, pkg, entry] of [['cts', {}, 'entry.cts'], ['commonjs', { type: 'commonjs' }, 'entry.ts'], ['typeless', {}, 'entry.ts']]) {
    mkdirSync(join(tmp, dir))
    writeFileSync(join(tmp, dir, 'package.json'), JSON.stringify({ name: dir, version: '0.0.0', ...pkg }))
    writeFileSync(join(tmp, dir, entry), body)
    writeFileSync(join(tmp, dir, 'dep.cts'), 'exports.dep = 1\n')
    t.assert.equal(impliesTypescript([join(tmp, dir, entry)]), true, dir)
  }
}))

test('scan without typescript names the file a miss would resolve to under it', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { a } from "./a.js"\nimport { m } from "./missing.js"\nexport const v: number = a + m\n')
  writeFileSync(join(tmp, 'a.ts'), 'export const a: number = 1\n')
  const result = scan([join(tmp, 'entry.ts')]).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved.map((u) => [u.spec, u.typescript]), [['./a.js', 'a.ts'], ['./missing.js', undefined]])
  // Under typescript the miss resolves, so there is nothing to name.
  const on = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(on.unresolved.map((u) => [u.spec, u.typescript]), [['./missing.js', undefined]])
}))

// TS-source packages under `dir`: dep (no main/exports, sub.ts), maindep (main naming the unbuilt
// lib/main.js) and expdep (exports naming it), each with only the .ts on disk.
const writeTsPackages = (dir) => {
  for (const [name, manifest, files] of [
    ['dep', {}, ['sub.ts']],
    ['maindep', { main: './lib/main.js' }, ['lib/main.ts']],
    ['expdep', { exports: { '.': { default: './lib/main.js' } } }, ['lib/main.ts']],
  ]) {
    mkdirSync(join(dir, name, 'lib'), { recursive: true })
    writeFileSync(join(dir, name, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }))
    for (const file of files) writeFileSync(join(dir, name, file), 'export const x: number = 1\n')
  }
}

test('scan typescript:true substitutes bare package subpaths and manifest entry targets', withTmp((t, tmp) => {
  // tsc's node16 rules substitute wherever a path lands: a bare subpath into a package without
  // `exports`, a `main` naming the unbuilt compiled file, an `exports` target, and a `#` subpath
  // `imports` target -- all resolve to the on-disk TS source. The two resolvers share one
  // dispatcher (resolve-typescript.js), so this scan-side behavior matches --mainFields/--metro.
  // The packages are a monorepo's: in packages/, linked into node_modules, as pnpm links them.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({
    name: 'ts-res', version: '0.0.0', type: 'module', imports: { '#util': './util.js' },
  }))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { x } from "dep/sub.js"\nimport { m } from "maindep"\nimport { e } from "expdep"\n' +
    'import { u } from "#util"\nexport const v: number = x + m + e + u\n')
  writeFileSync(join(tmp, 'util.ts'), 'export const u: number = 1\n')
  writeTsPackages(join(tmp, 'packages'))
  mkdirSync(join(tmp, 'node_modules'))
  for (const name of ['dep', 'maindep', 'expdep']) symlinkSync(join('..', 'packages', name), join(tmp, 'node_modules', name))
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [])
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('dep/sub.js'), 'packages/dep/sub.ts')
  t.assert.equal(byParent.get('entry.ts').get('maindep'), 'packages/maindep/lib/main.ts')
  t.assert.equal(byParent.get('entry.ts').get('expdep'), 'packages/expdep/lib/main.ts')
  t.assert.equal(byParent.get('entry.ts').get('#util'), 'util.ts')
}))

test('scan typescript:true maps nothing from or into node_modules', withTmp((t, tmp) => {
  // The same packages installed in node_modules itself: no mapping into them, none of the
  // imports their own files make, and no --typescript hint either way. A linked workspace
  // package (wsdep) lies outside node_modules by its real path, so its own imports still map.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { x } from "dep/sub.js"\nimport { m } from "maindep"\nimport { e } from "expdep"\n' +
    'import { s } from "selfdep"\nimport { w } from "wsdep"\nexport const v: number = x + m + e + s + w\n')
  writeTsPackages(join(tmp, 'node_modules'))
  for (const [dir, name] of [[join(tmp, 'node_modules', 'selfdep'), 'selfdep'], [join(tmp, 'packages', 'wsdep'), 'wsdep']]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', main: './index.js' }))
    writeFileSync(join(dir, 'index.js'), `export { y as ${name[0]} } from "./y.js"\n`)
    writeFileSync(join(dir, 'y.ts'), 'export const y: number = 1\n')
  }
  symlinkSync(join('..', 'packages', 'wsdep'), join(tmp, 'node_modules', 'wsdep'))
  for (const typescript of [true, false]) {
    const result = scan([join(tmp, 'entry.ts')], { typescript }).toRelative(tmp)
    const missed = (u) => [u.parent, u.spec, u.typescript]
    t.assert.deepStrictEqual(result.unresolved.map(missed).toSorted(), [
      ['entry.ts', 'dep/sub.js', undefined],
      ['entry.ts', 'expdep', undefined],
      ['entry.ts', 'maindep', undefined],
      ['node_modules/selfdep/index.js', './y.js', undefined],
      ...(typescript ? [] : [['packages/wsdep/index.js', './y.js', 'packages/wsdep/y.ts']]),
    ], `typescript: ${typescript}`)
    if (typescript) t.assert.equal(flattenImports(result.imports).get('packages/wsdep/index.js').get('./y.js'), 'packages/wsdep/y.ts')
  }
}))

test('scan typescript:true respects the exports map (a subpath it does not export stays unresolved)', withTmp((t, tmp) => {
  // `exports` fully governs a bare import; the fallback substitutes only inside its targets,
  // never around the map (Node parity -- --bundle=load would refuse a wider edge anyway).
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { h } from "sealed/lib/hidden.js"\nexport const v: number = h\n')
  mkdirSync(join(tmp, 'node_modules', 'sealed', 'lib'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'sealed', 'package.json'),
    JSON.stringify({ name: 'sealed', version: '1.0.0', exports: { '.': './lib/main.js' } }))
  writeFileSync(join(tmp, 'node_modules', 'sealed', 'lib', 'hidden.ts'), 'export const h: number = 1\n')
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved.map((u) => u.spec), ['sealed/lib/hidden.js'])
}))

test('scan typescript:true resolves a relative directory through its package.json main', withTmp((t, tmp) => {
  // LOAD_AS_DIRECTORY with substitution: ./sub -> sub/package.json main './lib/main.js' -> lib/main.ts.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { s } from "./sub"\nexport const v: number = s\n')
  mkdirSync(join(tmp, 'sub', 'lib'), { recursive: true })
  writeFileSync(join(tmp, 'sub', 'package.json'), JSON.stringify({ name: 'sub', version: '0.0.1', main: './lib/main.js' }))
  writeFileSync(join(tmp, 'sub', 'lib', 'main.ts'), 'export const s: number = 1\n')
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [])
  t.assert.equal(flattenImports(result.imports).get('entry.ts').get('./sub'), 'sub/lib/main.ts')
}))

test("scan typescript:true treats '.', '..' and a trailing '/' as directory imports (index.ts, never a '.ts' dotfile)", withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0' }))
  mkdirSync(join(tmp, 'sub'))
  writeFileSync(join(tmp, 'entry.ts'), 'require("./sub/")\nmodule.exports = 1\n')
  writeFileSync(join(tmp, 'sub', 'entry.ts'), 'require(".")\nrequire("..")\nmodule.exports = 1\n')
  writeFileSync(join(tmp, 'index.ts'), 'exports.r = 1\n')
  writeFileSync(join(tmp, 'sub', 'index.ts'), 'exports.s = 1\n')
  // A file literally named '.ts': naive `spec + '.ts'` concatenation would land './sub/' on it.
  writeFileSync(join(tmp, 'sub', '.ts'), 'exports.bad = 1\n')
  const result = scan([join(tmp, 'entry.ts'), join(tmp, 'sub', 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [])
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('./sub/'), 'sub/index.ts')
  t.assert.equal(byParent.get('sub/entry.ts').get('.'), 'sub/index.ts')
  t.assert.equal(byParent.get('sub/entry.ts').get('..'), 'index.ts')
}))

// --- tsconfig `compilerOptions.paths` (typescriptPaths / --tsconfig). ---

test('scan typescriptPaths maps aliases: exact keys, longest-prefix patterns, JSONC, extends', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  // The base config (extended below) carries a key the child's wholesale-replaced paths must drop.
  writeFileSync(join(tmp, 'tsconfig.base.json'), JSON.stringify({
    compilerOptions: { paths: { 'dropped/*': ['./nowhere/*'] } },
  }))
  // JSONC on purpose: comments + a trailing comma must parse like tsc's own reader.
  writeFileSync(join(tmp, 'tsconfig.json'), `{
  "extends": "./tsconfig.base.json",
  // aliases for the src tree
  "compilerOptions": {
    "paths": {
      "@/*": ["./src/*"],
      "@/deep/*": ["./src/deeper/*"], /* longer prefix wins */
      "exact": ["./src/one.js"],
    },
  },
}`)
  mkdirSync(join(tmp, 'src', 'deeper'), { recursive: true })
  writeFileSync(join(tmp, 'entry.ts'),
    'import { a } from "@/one.js"\nimport { d } from "@/deep/two.js"\nimport { e } from "exact"\n' +
    'import { n } from "dropped/one.js"\nexport const v: number = a + d + e + n\n')
  writeFileSync(join(tmp, 'src', 'one.ts'), 'export const a: number = 1\nexport const e: number = 1\n')
  writeFileSync(join(tmp, 'src', 'deeper', 'two.ts'), 'export const d: number = 2\n')
  writeFileSync(join(tmp, 'nowhere.ts'), 'export const n: number = 3\n')
  const typescriptPaths = loadTsconfigPaths(join(tmp, 'tsconfig.json'))
  const result = scan([join(tmp, 'entry.ts')], { typescript: true, typescriptPaths }).toRelative(tmp)
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('@/one.js'), 'src/one.ts')
  t.assert.equal(byParent.get('entry.ts').get('@/deep/two.js'), 'src/deeper/two.ts')
  t.assert.equal(byParent.get('entry.ts').get('exact'), 'src/one.ts')
  // `paths` replaces wholesale across extends (tsc never merges maps), so the base key is gone.
  t.assert.deepStrictEqual(result.unresolved.map((u) => u.spec), ['dropped/one.js'])
}))

// Write each of `configs` (tmp-relative path -> JSON value) under tmp.
const writeJson = (tmp, configs) => {
  for (const [file, config] of Object.entries(configs)) {
    mkdirSync(dirname(join(tmp, file)), { recursive: true })
    writeFileSync(join(tmp, file), JSON.stringify(config))
  }
}

test('a tsconfig extending two bases that share one is no cycle, and merges as tsc does', withTmp((t, tmp) => {
  writeJson(tmp, {
    'tsconfig.json': { extends: ['./b/tsconfig.json', './c/tsconfig.json'], compilerOptions: { strict: true } },
    'b/tsconfig.json': { extends: '../d/tsconfig.json', compilerOptions: { paths: { '@/*': ['./b/*'] }, target: 'es2020' } },
    'c/tsconfig.json': { extends: '../d/tsconfig.json', compilerOptions: { module: 'esnext' } },
    'd/tsconfig.json': { compilerOptions: { paths: { '@/*': ['./d/*'] }, target: 'es2022' } },
  })
  // c's options, as it resolves them, carry d's over b's: tsc's `paths` (based at d/) and target.
  t.assert.deepStrictEqual(loadTsconfigPaths(join(tmp, 'tsconfig.json')).matchPaths('@/x'), [join(tmp, 'd', 'd', 'x')])
  t.assert.deepStrictEqual(loadTsconfigCompilerOptions(join(tmp, 'tsconfig.json')), {
    paths: { '@/*': ['./d/*'] }, pathsBasePath: join(tmp, 'd'), target: 'es2022', module: 'esnext', strict: true,
  })
}))

test('a tsconfig whose bases share bases level after level reads each once, not once a path', withTmp((t, tmp) => {
  const levels = 24
  const configs = { 'tsconfig.json': { extends: ['./a0.json', './b0.json'] } }
  for (let i = 0; i < levels; i++) {
    const next = i + 1 < levels ? { extends: [`./a${i + 1}.json`, `./b${i + 1}.json`] } : {}
    configs[`a${i}.json`] = { ...next, compilerOptions: { target: `a${i}` } }
    configs[`b${i}.json`] = { ...next, compilerOptions: { target: `b${i}` } }
  }
  writeJson(tmp, configs)
  const started = performance.now()
  t.assert.equal(tsconfigFiles(join(tmp, 'tsconfig.json')).length, 2 * levels + 1)
  // b0 folds last, over a0's merge, and its own target over its bases'.
  t.assert.deepStrictEqual(loadTsconfigCompilerOptions(join(tmp, 'tsconfig.json')), { target: 'b0' })
  t.assert.ok(performance.now() - started < 5000, `2^${levels} paths through the bases must not each be walked`)
}))

test('a tsconfig that extends itself through another is a cycle', withTmp((t, tmp) => {
  writeJson(tmp, { 'tsconfig.json': { extends: './a.json' }, 'a.json': { extends: './tsconfig.json', compilerOptions: { paths: { '@/*': ['./*'] } } } })
  const cycle = { message: `tsconfig extends cycle at ${join(tmp, 'tsconfig.json')}` }
  t.assert.throws(() => loadTsconfigPaths(join(tmp, 'tsconfig.json')), cycle)
  t.assert.throws(() => loadTsconfigCompilerOptions(join(tmp, 'tsconfig.json')), cycle)
}))

test('a tsconfig\'s compilerOptions hold each path a base declares as tsc resolves it', withTmp((t, tmp) => {
  writeJson(tmp, {
    'tsconfig.json': { extends: './base/tsconfig.json', compilerOptions: { rootDirs: ['./a'] } },
    'base/tsconfig.json': { compilerOptions: {
      outDir: './dist', typeRoots: ['./types', '${configDir}/types'], declarationDir: '${configDir}/decl', paths: { '@/*': ['./*'] }, target: 'es2022',
    } },
  })
  // Against the base's dir, but `${configDir}` against the config loaded, and `paths` as declared.
  t.assert.deepStrictEqual(loadTsconfigCompilerOptions(join(tmp, 'tsconfig.json')), {
    outDir: join(tmp, 'base', 'dist'),
    typeRoots: [join(tmp, 'base', 'types'), join(tmp, 'types')],
    declarationDir: join(tmp, 'decl'),
    paths: { '@/*': ['./*'] },
    pathsBasePath: join(tmp, 'base'),
    target: 'es2022',
    rootDirs: [join(tmp, 'a')],
  })
}))

test('a tsconfig\'s paths take the baseUrl tsc takes: `${configDir}`, and none where an extender unsets it', withTmp((t, tmp) => {
  writeJson(tmp, {
    'base/tsconfig.json': { compilerOptions: { baseUrl: '${configDir}/src', paths: { '@/*': ['./*'], '#/*': ['${configDir}/lib/*'] } } },
    'tsconfig.json': { extends: './base/tsconfig.json' },
    'unset-base.json': { extends: './base/tsconfig.json', compilerOptions: { baseUrl: null } },
    'unset-paths.json': { extends: './base/tsconfig.json', compilerOptions: { paths: null } },
  })
  const paths = loadTsconfigPaths(join(tmp, 'tsconfig.json'))
  t.assert.deepStrictEqual(paths.matchPaths('@/x'), [join(tmp, 'src', 'x')])
  t.assert.deepStrictEqual(paths.matchPaths('#/x'), [join(tmp, 'lib', 'x')])
  // Without the baseUrl, against the dir of the config declaring `paths`; without `paths`, none.
  t.assert.deepStrictEqual(loadTsconfigPaths(join(tmp, 'unset-base.json')).matchPaths('@/x'), [join(tmp, 'base', 'x')])
  t.assert.equal(loadTsconfigPaths(join(tmp, 'unset-paths.json')), null)
}))

test('scan typescriptPaths completes an alias target to .js/.jsx after the TS extensions, as tsc does', withTmp((t, tmp) => {
  // Node never probed an alias target (it saw a bare `@/...` package), so the fallback owns the
  // whole completion: tsc's .ts, .tsx, then .js, .jsx -- never .mjs/.cjs, which tsc never appends.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }))
  mkdirSync(join(tmp, 'src', 'dir'), { recursive: true })
  mkdirSync(join(tmp, 'src', 'file'))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { j } from "@/js"\nimport { i } from "@/dir"\nimport { b } from "@/both"\nimport { d } from "@/typed"\n' +
    'import { f } from "@/file"\nimport { m } from "@/mod"\nimport { c } from "@/comp"\nexport const v = [j, i, b, d, f, m, c]\n')
  writeFileSync(join(tmp, 'src', 'js.js'), 'export const j = 1\n')
  writeFileSync(join(tmp, 'src', 'dir', 'index.js'), 'export const i = 1\n')
  writeFileSync(join(tmp, 'src', 'both.js'), 'export const b = 1\n')
  writeFileSync(join(tmp, 'src', 'both.ts'), 'export const b: number = 1\n')
  writeFileSync(join(tmp, 'src', 'typed.d.ts'), 'export declare const d: number\n')
  writeFileSync(join(tmp, 'src', 'typed.js'), 'export const d = 1\n')
  writeFileSync(join(tmp, 'src', 'file.js'), 'export const f = 1\n')
  writeFileSync(join(tmp, 'src', 'file', 'index.ts'), 'export const f: number = 1\n')
  writeFileSync(join(tmp, 'src', 'mod.mjs'), 'export const m = 1\n')
  writeFileSync(join(tmp, 'src', 'comp.jsx'), 'export const c = <b>x</b>\n')
  const typescriptPaths = loadTsconfigPaths(join(tmp, 'tsconfig.json'))
  const result = scan([join(tmp, 'entry.ts')], { typescript: true, typescriptPaths }).toRelative(tmp)
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('@/js'), 'src/js.js')
  t.assert.equal(byParent.get('entry.ts').get('@/dir'), 'src/dir/index.js')
  t.assert.equal(byParent.get('entry.ts').get('@/both'), 'src/both.ts', 'the TS extensions come first')
  t.assert.equal(byParent.get('entry.ts').get('@/typed'), 'src/typed.js', 'a declaration is never a target')
  t.assert.equal(byParent.get('entry.ts').get('@/file'), 'src/file.js', 'the file comes before the directory')
  // .jsx is parsed by extension, so it is a target without jsx.
  t.assert.equal(byParent.get('entry.ts').get('@/comp'), 'src/comp.jsx')
  t.assert.deepStrictEqual(result.unresolved.map((u) => u.spec), ['@/mod'])
  t.assert.deepStrictEqual(result.parseErrors, [])
}))

const aliasTo = (target) => ({ compilerOptions: { paths: { '@/*': [target] } } })

test('packageTsconfigPaths: in a monorepo, each file takes its own package\'s tsconfig.json', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'tsconfig.json': aliasTo('./root/*'),
    '.git/HEAD': '',
    'packages/a/package.json': { name: '@org/a' },
    'packages/a/tsconfig.json': aliasTo('./src/*'),
    'packages/a/src/esm/package.json': { type: 'module' }, // a `type` marker: still package a's
    'packages/b/package.json': { name: '@org/b' }, // no tsconfig.json of its own
    'tools/x.ts': '',
  })
  const a = join(tmp, 'packages', 'a')
  for (const cwd of [tmp, a, join(a, 'src')]) {
    const paths = packageTsconfigPaths(cwd)
    const match = (file) => paths.matchPaths('@/x', join(tmp, file))
    t.assert.deepStrictEqual(match('packages/a/src/index.ts'), [join(a, 'src', 'x')], cwd)
    t.assert.deepStrictEqual(match('packages/a/src/esm/index.ts'), [join(a, 'src', 'x')], cwd)
    t.assert.deepStrictEqual(match('packages/b/index.ts'), [], cwd)
    // Outside any named package below the workspace root: the root's own.
    t.assert.deepStrictEqual(match('tools/x.ts'), [join(tmp, 'root', 'x')], cwd)
  }
}))

test('packageTsconfigPaths: outside a monorepo, every file takes the project\'s tsconfig.json', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app' },
    'tsconfig.json': aliasTo('./src/*'),
    '.git/HEAD': '',
    'src/esm/package.json': { type: 'module' },
    'examples/demo/package.json': { name: 'demo' },
    'examples/demo/tsconfig.json': aliasTo('./demo/*'),
  })
  // From the project's own directory, or one below it holding only a `type` marker.
  for (const cwd of [tmp, join(tmp, 'src'), join(tmp, 'src', 'esm')]) {
    const paths = packageTsconfigPaths(cwd)
    t.assert.deepStrictEqual(paths.matchPaths('@/x', join(tmp, 'src', 'a.ts')), [join(tmp, 'src', 'x')], cwd)
    // A named package.json nested in a project that declares no workspaces is no package of its own.
    t.assert.deepStrictEqual(paths.matchPaths('@/x', join(tmp, 'examples', 'demo', 'a.ts')), [join(tmp, 'src', 'x')], cwd)
  }
  // An app whose package.json names no package is still the project.
  writeTree(tmp, { 'package.json': { private: true } })
  t.assert.deepStrictEqual(packageTsconfigPaths(join(tmp, 'src', 'esm')).matchPaths('@/x', join(tmp, 'src', 'a.ts')), [join(tmp, 'src', 'x')])
}))

test('packageTsconfigPaths takes a linked workspace package by its real path, its relative `extends` included', withTmp((t, tmp) => {
  // The field resolver reaches a linked package's files through node_modules; read there, lib's
  // config would `extends` ../../tsconfig.base.json from node_modules/, not the repository root.
  writeTree(tmp, {
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'tsconfig.base.json': { compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['packages/lib/src/*'] } } },
    'packages/app/package.json': { name: 'app' },
    'packages/lib/package.json': { name: 'lib' },
    'packages/lib/tsconfig.json': { extends: '../../tsconfig.base.json' },
    'packages/lib/src/index.ts': '',
  })
  mkdirSync(join(tmp, 'packages', 'app', 'node_modules'))
  symlinkSync(join('..', '..', 'lib'), join(tmp, 'packages', 'app', 'node_modules', 'lib'))
  const linked = join(tmp, 'packages', 'app', 'node_modules', 'lib', 'src', 'index.ts')
  t.assert.deepStrictEqual(packageTsconfigPaths(tmp).matchPaths('@lib/x', linked), [join(tmp, 'packages', 'lib', 'src', 'x')])
}))

test('packageTsconfigPaths reads the project by real path, from a cwd reached through a link', withTmp((t, tmp) => {
  // An unnamed workspace root (the common `{ "private": true, "workspaces": [...] }`): a file of
  // its own is found as the root's only when the root is compared by the real path importers have.
  writeTree(tmp, {
    'real/package.json': { private: true, workspaces: ['packages/*'] },
    'real/tsconfig.json': aliasTo('./shared/*'),
    'real/.git/HEAD': '',
    'real/packages/a/package.json': { name: 'a' },
    'real/tools/a.ts': '',
  })
  symlinkSync('real', join(tmp, 'link'))
  for (const cwd of [join(tmp, 'link'), join(tmp, 'link', 'tools')]) {
    t.assert.deepStrictEqual(packageTsconfigPaths(cwd).matchPaths('@/x', join(tmp, 'real', 'tools', 'a.ts')), [join(tmp, 'real', 'shared', 'x')], cwd)
  }
}))

test('packageTsconfigPaths reads the project up to projectCwd, as the State stops at PROJECT_CWD', withTmp((t, tmp) => {
  // A nested project whose package.json names no package, inside a named repository: yarn's
  // PROJECT_CWD roots the State at the nested one, so its own tsconfig.json applies there.
  writeTree(tmp, {
    'package.json': { name: 'outer' },
    'tsconfig.json': aliasTo('./outer/*'),
    '.git/HEAD': '',
    'app/package.json': { type: 'module' },
    'app/tsconfig.json': aliasTo('./src/*'),
  })
  const app = join(tmp, 'app')
  const file = join(app, 'src', 'index.ts')
  t.assert.deepStrictEqual(packageTsconfigPaths(app).matchPaths('@/x', file), [join(tmp, 'outer', 'x')])
  t.assert.deepStrictEqual(packageTsconfigPaths(app, { projectCwd: app }).matchPaths('@/x', file), [join(app, 'src', 'x')])
}))

test('packageTsconfigPaths loads each config once, when first matched; lenient, one that does not load is none', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'root', workspaces: ['packages/*'] },
    '.git/HEAD': '',
    'packages/a/package.json': { name: 'a' },
    'packages/a/tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": "not-an-array" } } }',
    'packages/b/package.json': { name: 'b' },
    'packages/b/tsconfig.json': aliasTo('./*'),
  })
  const inA = join(tmp, 'packages', 'a', 'x.ts')
  const inB = join(tmp, 'packages', 'b', 'x.ts')
  // Nothing loads until a file of that package asks: b matches though a's config is malformed.
  t.assert.deepStrictEqual(packageTsconfigPaths(tmp).matchPaths('@/y', inB), [join(tmp, 'packages', 'b', 'y')])
  t.assert.throws(() => packageTsconfigPaths(tmp).matchPaths('@/y', inA), /must be an array of strings/u)
  t.assert.deepStrictEqual(packageTsconfigPaths(tmp, { lenient: true }).matchPaths('@/y', inA), [])
}))

// A monorepo whose workspace packages name their tsc outputs, which no build has written: only the
// sources are on disk. dep names them in `exports` (`types` the source) and `imports`, its tsconfig
// setting `outDir` and `rootDir`; old in `main`, its `outDir` and `rootDir` from a base through
// `${configDir}`, and a build that copied an asset alone into its `outDir`; each of the two with a
// package.json copied into its `outDir` to publish from, which builds nothing; plain in `main`, with
// `outDir` alone, so its root is its tsconfig's directory (TypeScript 6's); shared in `main`, into an
// `outDir` outside it; bare names an output too, with no tsconfig.json to map it by.
const unbuiltWorkspace = {
  'package.json': { name: 'root', private: true, workspaces: ['packages/*'] },
  '.git/HEAD': '',
  'tsconfig.base.json': { compilerOptions: { outDir: '${configDir}/dist', rootDir: '${configDir}/src' } },
  'packages/dep/package.json': {
    name: 'dep',
    type: 'module',
    imports: { '#internal': './dist/internal.js' },
    exports: {
      '.': { types: './src/index.ts', import: './dist/index.js', default: './dist/index.js' },
      './foo': { types: './src/foo.ts', import: './dist/foo.js', default: './dist/foo.js' },
    },
  },
  'packages/dep/tsconfig.json': '{\n  // tsc builds src/ into dist/\n  "compilerOptions": { "outDir": "./dist", "rootDir": "./src", },\n}\n',
  'packages/dep/src/index.ts': "import { i } from '#internal'\nexport const x: number = i\n",
  'packages/dep/src/internal.ts': 'export const i: number = 1\n',
  'packages/dep/src/foo.ts': 'export const foo: number = 2\n',
  'packages/dep/dist/package.json': { name: 'dep', type: 'module' },
  'packages/old/package.json': { name: 'old', main: 'dist/index.js' },
  'packages/old/tsconfig.json': { extends: '../../tsconfig.base.json' },
  'packages/old/src/index.ts': 'export const o: number = 3\n',
  'packages/old/src/deep.ts': 'export const d: number = 4\n',
  'packages/old/src/nested/index.ts': 'export const n: number = 7\n',
  'packages/old/dist/nested/styles.css': '',
  'packages/old/dist/package.json': { name: 'old' },
  'packages/plain/package.json': { name: 'plain', main: './dist/src/index.js' },
  'packages/plain/tsconfig.json': { compilerOptions: { outDir: 'dist' } },
  'packages/plain/src/index.ts': 'export const p: number = 5\n',
  'packages/bare/package.json': { name: 'bare', main: './dist/index.js' },
  'packages/bare/src/index.ts': 'export const b: number = 6\n',
  'packages/shared/package.json': { name: 'shared', main: '../../dist/shared/index.js' },
  'packages/shared/tsconfig.json': { compilerOptions: { outDir: '../../dist/shared', rootDir: 'src' } },
  'packages/shared/src/index.ts': 'export const s: number = 8\n',
}
const linkWorkspace = (tmp, names) => {
  mkdirSync(join(tmp, 'node_modules'), { recursive: true })
  for (const name of names) symlinkSync(join('..', 'packages', name), join(tmp, 'node_modules', name))
}

test("scan typescript:true maps a workspace package's unbuilt outputs to their sources, by its tsconfig's outDir and rootDir", withTmp((t, tmp) => {
  writeTree(tmp, {
    ...unbuiltWorkspace,
    'entry.ts': [
      "import { x } from 'dep'",
      "import { foo } from 'dep/foo'",
      "import { o } from 'old'",
      "import { d } from 'old/dist/deep.js'",
      "import { n } from 'old/dist/nested'",
      "import { d as relative } from './packages/old/dist/deep.js'",
      "import { p } from 'plain'",
      "import { b } from 'bare'",
      "import { s } from 'shared'",
      'export const v: number = x + foo + o + d + n + relative + p + b + s',
      '',
    ].join('\n'),
  })
  linkWorkspace(tmp, ['dep', 'old', 'plain', 'bare', 'shared'])
  const mapped = new Map([
    ['dep', 'packages/dep/src/index.ts'],
    ['dep/foo', 'packages/dep/src/foo.ts'],
    ['old', 'packages/old/src/index.ts'],
    ['old/dist/deep.js', 'packages/old/src/deep.ts'],
    ['old/dist/nested', 'packages/old/src/nested/index.ts'],
    ['./packages/old/dist/deep.js', 'packages/old/src/deep.ts'], // however reached
    ['shared', 'packages/shared/src/index.ts'],
    ['plain', 'packages/plain/src/index.ts'],
  ])
  // Each package's layout read as resolution asks for it, and through the build's matcher.
  for (const typescriptPaths of [null, packageTsconfigPaths(tmp)]) {
    const result = scan([join(tmp, 'entry.ts')], { typescript: true, typescriptPaths }).toRelative(tmp)
    t.assert.deepStrictEqual(result.unresolved.map((u) => u.spec), ['bare'], 'no tsconfig.json, no layout')
    const byParent = flattenImports(result.imports)
    t.assert.deepStrictEqual(byParent.get('entry.ts'), mapped)
    t.assert.equal(byParent.get('packages/dep/src/index.ts').get('#internal'), 'packages/dep/src/internal.ts')
  }
  // Without typescript, each miss names the source it would resolve to.
  const hinted = scan([join(tmp, 'entry.ts')], { typescriptPaths: packageTsconfigPaths(tmp, { lenient: true }) }).toRelative(tmp)
  t.assert.deepStrictEqual(new Map(hinted.unresolved.map((u) => [u.spec, u.typescript])), new Map([...mapped, ['bare', undefined]]))
}))

test('scan typescript:true maps no output but a missing one under its package\'s outDir, never in node_modules', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'root', private: true, workspaces: ['packages/*'] },
    '.git/HEAD': '',
    // Built: the output on disk is the target, as Node resolves it.
    'packages/built/package.json': { name: 'built', exports: './dist/index.js' },
    'packages/built/tsconfig.json': { compilerOptions: { outDir: 'dist', rootDir: 'src' } },
    'packages/built/dist/index.js': 'export const b = 1\n',
    'packages/built/src/index.ts': 'export const b: number = 1\n',
    // A target outside outDir is no output.
    'packages/elsewhere/package.json': { name: 'elsewhere', exports: './lib/index.js' },
    'packages/elsewhere/tsconfig.json': { compilerOptions: { outDir: 'dist', rootDir: 'src' } },
    'packages/elsewhere/src/index.ts': 'export const e: number = 1\n',
    'entry.ts': "import { b } from 'built'\nimport { e } from 'elsewhere'\nimport { n } from 'installed'\nexport const v: number = b + e + n\n",
    // An installed package is used as published, its tsconfig.json never read.
    'node_modules/installed/package.json': { name: 'installed', version: '1.0.0', exports: './dist/index.js' },
    'node_modules/installed/tsconfig.json': { extends: './missing.json', compilerOptions: { outDir: 'dist', rootDir: 'src' } },
    'node_modules/installed/src/index.ts': 'export const n: number = 1\n',
  })
  linkWorkspace(tmp, ['built', 'elsewhere'])
  for (const typescript of [true, false]) {
    const result = scan([join(tmp, 'entry.ts')], { typescript, typescriptPaths: packageTsconfigPaths(tmp, { lenient: !typescript }) }).toRelative(tmp)
    t.assert.deepStrictEqual(result.unresolved.map((u) => [u.spec, u.typescript]), [['elsewhere', undefined], ['installed', undefined]], `typescript: ${typescript}`)
    t.assert.equal(flattenImports(result.imports).get('entry.ts').get('built'), 'packages/built/dist/index.js')
  }
}))

test('scan typescript:true maps an unnamed root\'s outputs by its tsconfig, through a `type` marker among them', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { private: true, type: 'module', imports: { '#foo': './dist/foo.js', '#esm': './dist/esm/x.js' } },
    'tsconfig.json': { compilerOptions: { outDir: 'dist', rootDir: 'src' } },
    '.git/HEAD': '',
    'dist/esm/package.json': { type: 'module' },
    'src/foo.ts': 'export const foo: number = 1\n',
    'src/esm/x.ts': 'export const x: number = 2\n',
    'src/entry.ts': "import { foo } from '#foo'\nimport { x } from '#esm'\nexport const v: number = foo + x\n",
  })
  const result = scan([join(tmp, 'src', 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved, [])
  t.assert.deepStrictEqual(flattenImports(result.imports).get('src/entry.ts'), new Map([['#foo', 'src/foo.ts'], ['#esm', 'src/esm/x.ts']]))
}))

test("a workspace package's tsconfig.json that does not load fails a typescript:true miss into it, and hints none without", withTmp((t, tmp) => {
  writeTree(tmp, {
    ...unbuiltWorkspace,
    'packages/dep/tsconfig.json': { extends: './missing.json', compilerOptions: { outDir: 'dist', rootDir: 'src' } },
    'entry.ts': "import { foo } from 'dep/foo'\nexport const v: number = foo\n",
    // A main that substitution maps in place never reads the tsconfig.json.
    'packages/inplace/package.json': { name: 'inplace', main: 'dist/index.js' },
    'packages/inplace/tsconfig.json': { extends: './missing.json', compilerOptions: { outDir: 'dist', rootDir: 'src' } },
    'packages/inplace/dist/index.ts': 'export const i: number = 1\n',
    'inplace.ts': "import { i } from 'inplace'\nexport const v: number = i\n",
  })
  linkWorkspace(tmp, ['dep', 'inplace'])
  const entry = join(tmp, 'entry.ts')
  const missing = /^Error: tsconfig extends target not found: '\.\/missing\.json'/u
  t.assert.throws(() => scan([entry], { typescript: true }), missing)
  t.assert.throws(() => scan([entry], { typescript: true, typescriptPaths: packageTsconfigPaths(tmp) }), missing)
  for (const typescriptPaths of [null, packageTsconfigPaths(tmp)]) {
    const inplace = scan([join(tmp, 'inplace.ts')], { typescript: true, typescriptPaths }).toRelative(tmp)
    t.assert.equal(flattenImports(inplace.imports).get('inplace.ts').get('inplace'), 'packages/inplace/dist/index.ts')
  }
  const hinted = scan([entry], { typescriptPaths: packageTsconfigPaths(tmp, { lenient: true }) }).toRelative(tmp)
  t.assert.deepStrictEqual(hinted.unresolved.map((u) => [u.spec, u.typescript]), [['dep/foo', undefined]])
}))

test('scan typescriptPaths never applies to node_modules parents and never beats a real resolution', withTmp((t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { paths: { '*': ['./shim/*'] } },
  }))
  mkdirSync(join(tmp, 'shim'), { recursive: true })
  mkdirSync(join(tmp, 'node_modules', 'real'), { recursive: true })
  writeFileSync(join(tmp, 'entry.ts'), 'import { r } from "real"\nimport { d } from "dep"\nexport const v: number = r + d\n')
  // `real` resolves through node_modules -- the catch-all alias must not hijack it.
  writeFileSync(join(tmp, 'node_modules', 'real', 'package.json'), JSON.stringify({ name: 'real', version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(tmp, 'node_modules', 'real', 'index.js'), 'export const r = 1\n')
  // `real`'s own imports must not see the app's aliases either.
  writeFileSync(join(tmp, 'node_modules', 'real', 'index.js'), 'import "inner"\nexport const r = 1\n')
  writeFileSync(join(tmp, 'shim', 'inner.ts'), 'export const inner: number = 1\n')
  writeFileSync(join(tmp, 'shim', 'dep.ts'), 'export const d: number = 2\n')
  const typescriptPaths = loadTsconfigPaths(join(tmp, 'tsconfig.json'))
  const result = scan([join(tmp, 'entry.ts')], { typescript: true, typescriptPaths }).toRelative(tmp)
  const byParent = flattenImports(result.imports)
  t.assert.equal(byParent.get('entry.ts').get('real'), 'node_modules/real/index.js')
  t.assert.equal(byParent.get('entry.ts').get('dep'), 'shim/dep.ts')
  // The dependency's own bare import stays unresolved rather than mapping through the app alias.
  t.assert.deepStrictEqual(result.unresolved.map((u) => u.spec), ['inner'])
}))

test('scan typescriptPaths maps `#` specifiers as tsc and Next do: before `imports`, never over Node\'s resolution', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '0.0.0', type: 'module', imports: { '#lib/*': './lib/*.js', '#both': './both-imports.js', '#real': './real.js' } },
    'tsconfig.json': { compilerOptions: { paths: { '#/*': ['./src/*'], '#a/*': ['./a/*'], '#b/*': ['./b/*'], '#lib/*': ['./nowhere/*'], '#both': ['./both-paths'], '#real': ['./shadow'] } } },
    'entry.ts': [
      'import { x } from "#/x"', 'import { y } from "#a/y.js"', 'import { z } from "#b/z"', 'import { u } from "#lib/u"',
      'import { both } from "#both"', 'import { real } from "#real"', 'import { m } from "#/missing"',
      'export const v = [x, y, z, u, both, real, m]', '',
    ].join('\n'),
    'alias.ts': 'import { x } from "#/x"\nexport const v: number = x\n',
    'src/x.ts': 'export const x: number = 1\n',
    'a/y.ts': 'export const y: number = 1\n',
    'b/z/index.tsx': 'export const z: number = 1\n',
    'lib/u.ts': 'export const u: number = 1\n',
    'both-paths.ts': 'export const both: number = 1\n',
    'both-imports.ts': 'export const both: number = 2\n',
    'real.js': 'export const real = 1\n',
    'shadow.ts': 'export const real: number = 2\n',
  })
  const real = realpathSync(tmp)
  for (const typescriptPaths of [loadTsconfigPaths(join(tmp, 'tsconfig.json')), packageTsconfigPaths(tmp)]) {
    const result = scan([join(tmp, 'entry.ts')], { typescript: true, typescriptPaths, missTargets: true })
    t.assert.deepStrictEqual(flattenImports(result.toRelative(tmp).imports).get('entry.ts'), new Map([
      ['#/x', 'src/x.ts'],
      ['#a/y.js', 'a/y.ts'],
      ['#b/z', 'b/z/index.tsx'],
      // A `paths` target that misses falls through to `imports`, completed as tsc completes it.
      ['#lib/u', 'lib/u.ts'],
      // Where Node's `imports` misses, `paths` comes first, as in tsc.
      ['#both', 'both-paths.ts'],
      // Node's resolution through `imports` stands.
      ['#real', 'real.js'],
    ]))
    t.assert.deepStrictEqual(result.unresolved.map(({ spec, targets }) => [spec, targets]), [['#/missing', [join(real, 'src', 'missing')]]])
  }
  // Without --typescript, a hint naming the file it would take, and the tell that implies it.
  const typescriptPaths = packageTsconfigPaths(tmp, { lenient: true })
  const hinted = scan([join(tmp, 'alias.ts')], { typescriptPaths }).toRelative(tmp)
  t.assert.deepStrictEqual(hinted.unresolved.map((u) => [u.spec, u.typescript]), [['#/x', 'src/x.ts']])
  t.assert.equal(impliesTypescript([join(tmp, 'alias.ts')], [{ typescriptPaths }]), true)
  t.assert.equal(impliesTypescript([join(tmp, 'alias.ts')]), false)
}))

test('scan typescriptPaths maps no `#` specifier from node_modules', withTmp((t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '0.0.0', type: 'module' },
    'tsconfig.json': { compilerOptions: { paths: { '#/*': ['./src/*'] } } },
    'entry.ts': 'import { d } from "dep"\nexport const v: number = d\n',
    'src/x.ts': 'export const x: number = 1\n',
    'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', type: 'module', main: 'index.js' },
    'node_modules/dep/index.js': 'import { x } from "#/x"\nexport const d = x\n',
  })
  const result = scan([join(tmp, 'entry.ts')], { typescript: true, typescriptPaths: loadTsconfigPaths(join(tmp, 'tsconfig.json')), missTargets: true })
  t.assert.deepStrictEqual(result.unresolved.map(({ spec, targets }) => [spec, targets]), [['#/x', undefined]])
}))

test('scan typescript:true never lands on a type declaration (./x.d + .ts spells one)', withTmp((t, tmp) => {
  // `./x.d` + the probed `.ts` would name x.d.ts -- types only, erased at runtime, never a target.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-res', version: '0.0.0' }))
  writeFileSync(join(tmp, 'entry.ts'), 'require("./x.d")\nmodule.exports = 1\n')
  writeFileSync(join(tmp, 'x.d.ts'), 'export declare const x: number\n')
  const result = scan([join(tmp, 'entry.ts')], { typescript: true }).toRelative(tmp)
  t.assert.deepStrictEqual(result.unresolved.map((u) => u.spec), ['./x.d'])
  t.assert.ok(!result.files.has('x.d.ts'))
}))

test('scan instance is reusable via the Scan class', (t) => {
  const s = new Scan().walk([join(cjsFixture, 'src/entry.cjs')])
  t.assert.ok(s.files.size > 0)
  t.assert.ok(s.entries.size > 0)
})

// --- Conditions-aware resolution (the dual-package and ESM-only cases). ---
//
// Before passing { conditions: Set } to createRequire().resolve(), scan picked the CJS
// branch of dual-package exports regardless of the parent's format (wrong file for ESM
// parents) and rejected ESM-only packages with ERR_PACKAGE_PATH_NOT_EXPORTED. Both
// modes are now exercised by tests/fixtures/scan-esm-conditions.

test('scan picks the import branch of dual-package exports for ESM parents', (t) => {
  const result = scan([join(esmConditionsFixture, 'src/entry.js')]).toRelative(esmConditionsFixture)
  const edges = result.files.get('src/entry.js').edges
  const dual = edges.find((e) => e.spec === 'dualpkg')
  t.assert.equal(dual.child, 'node_modules/dualpkg/esm.mjs', 'ESM parent must resolve to the import target')
  t.assert.ok(result.files.has('node_modules/dualpkg/esm.mjs'))
  // The CJS sibling must NOT appear -- the import resolver never visits it.
  t.assert.ok(!result.files.has('node_modules/dualpkg/cjs.cjs'), 'CJS branch must not be reached from an ESM parent')
})

test('scan resolves ESM-only packages (the previous ERR_PACKAGE_PATH_NOT_EXPORTED case)', (t) => {
  const result = scan([join(esmConditionsFixture, 'src/entry.js')]).toRelative(esmConditionsFixture)
  const edges = result.files.get('src/entry.js').edges
  const esmOnly = edges.find((e) => e.spec === 'esmonly')
  t.assert.equal(esmOnly.child, 'node_modules/esmonly/idx.js')
  t.assert.equal(result.unresolved.length, 0, 'no specifier should be unresolved')
})

test('scan files ESM-parent edges under the full ESM condition key Node uses', (t) => {
  const result = scan([join(esmConditionsFixture, 'src/entry.js')]).toRelative(esmConditionsFixture)
  // The condition key must match what Node's resolve hook passes at runtime
  // (`node, import, module-sync, node-addons` on Node 22); a shorter key meant
  // packages whose `exports` map gated on `module-sync` resolved to a
  // different file under static scan than under plain Node.
  const ESM_KEY = 'node, import, module-sync, node-addons'
  t.assert.deepStrictEqual([...result.imports.keys()], [ESM_KEY])
  const specs = result.imports.get(ESM_KEY).get('src/entry.js')
  t.assert.deepStrictEqual(Object.fromEntries(specs), {
    dualpkg: 'node_modules/dualpkg/esm.mjs',
    esmonly: 'node_modules/esmonly/idx.js',
  })
})

test('static scan agrees with runtime loader on the ESM-conditions fixture (two-directional)', withTmp(async (t, tmp) => {
  cpSync(esmConditionsFixture, tmp, { recursive: true })
  const runtime = captureRuntimeBundle(tmp, 'src/entry.js', tmp, { full: true })
  const staticGraph = scan([join(tmp, 'src/entry.js')]).toRelative(tmp)
  assertGraphAgrees(t, runtime, staticGraph)
}))

// Regression: Node 22.10+ passes `module-sync` and `node-addons` in its
// resolve hook's condition set. If scan omits them, a package whose `exports`
// map gates on `module-sync` -- e.g. `{ "module-sync": "./sync.js", "import":
// "./async.js" }` -- resolves to async.js under static scan but to sync.js
// under plain Node. The bundle then silently runs different code than the
// same entry would when launched directly. Verified before the fix:
//   plain node:   prints "MODULE-SYNC"
//   static bundle: printed "IMPORT" -- silent wrong-file execution.
test('scan picks the same file as plain Node when exports gate on module-sync', (t) => {
  const result = scan([join(moduleSyncFixture, 'src/entry.js')]).toRelative(moduleSyncFixture)
  const edge = result.files.get('src/entry.js').edges.find((e) => e.spec === 'mspkg')
  t.assert.equal(edge.child, 'node_modules/mspkg/sync.js',
    'static scan must pick the module-sync branch when present (matches Node\'s resolver)')
  t.assert.ok(result.files.has('node_modules/mspkg/sync.js'))
  t.assert.ok(!result.files.has('node_modules/mspkg/async.js'),
    'the import branch must not be reached when module-sync is present')
})

test('stasis bundle of module-sync package executes the same code as plain Node', withTmp(async (t, tmp) => {
  cpSync(moduleSyncFixture, tmp, { recursive: true })
  // Plain node first: source of truth for which branch should execute.
  const plain = spawnSync(process.execPath, ['src/entry.js'], { cwd: tmp, encoding: 'utf-8' })
  t.assert.equal(plain.status, 0)
  t.assert.equal(plain.stdout, 'MODULE-SYNC\n')

  // Then via static bundle -- must match.
  const bundlePath = join(tmp, 'snap.br')
  const build = runCli(['bundle', `--scope=full`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  // ed41d6f made scope=full the default; no flag needed.
  const load = runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.js'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, plain.stdout,
    'static bundle must execute the same branch as plain Node; module-sync mismatch would print "IMPORT"')
}))

const edgesOf = (result, tmp, file) => result.toRelative(tmp).files.get(file).edges.map(({ kind, spec, child, asset }) => ({ kind, spec, ...(child && { child }), ...(asset && { asset }) }))

test('scan follows require.resolve() of a literal as a require()\'s resolution', withTmp((t, tmp) => {
  writeTree(tmp, {
    'node_modules/tw/package.json': JSON.stringify({ name: 'tw', exports: { '.': './index.js', './loader': { import: './loader.mjs', require: './loader.cjs' } } }),
    // Neither a variable's nor one given `paths`, which looks elsewhere.
    'node_modules/tw/index.js': "require.resolve('tw/loader')\nrequire.resolve(name)\nrequire.resolve('elsewhere', { paths: [__dirname] })\n",
    'node_modules/tw/loader.cjs': 'module.exports = 1\n',
    'a.mjs': "import 'tw'\ntry { require.resolve('optional') } catch {}\n",
  })
  const result = scan([join(tmp, 'a.mjs')])
  // Keyed as a run records a require.resolve(): by require()'s conditions.
  t.assert.deepStrictEqual(edgesOf(result, tmp, 'node_modules/tw/index.js'), [{ kind: 'require-resolve', spec: 'tw/loader', child: 'node_modules/tw/loader.cjs' }])
  t.assert.ok(result.toRelative(tmp).imports.get('require, node, node-addons, module-sync').get('node_modules/tw/index.js').has('tw/loader'))
  // A miss falls through, as require.resolve() throws where it's called.
  t.assert.deepStrictEqual(result.unresolved.map(({ kind, spec, reason }) => ({ kind, spec, reason })), [{ kind: 'require-resolve', spec: 'optional', reason: 'MODULE_NOT_FOUND' }])
  // None where `references` is off, as Metro takes none.
  t.assert.deepStrictEqual(reached(join(tmp, 'a.mjs'), undefined, { references: false }), ['a.mjs', 'index.js'])
}))

test('scan carries the file new URL(\'<file>\', import.meta.url) names: code as a module, else whole', withTmp((t, tmp) => {
  writeTree(tmp, {
    'index.mjs': [
      // Its query and fragment aside; not a directory, another scheme, the root or a file that isn't there.
      "new URL('./lib_bg.wasm?module#x', import.meta.url)", "new URL('worker.js', import.meta.url)", "new URL('../data/table.bin', import.meta.url)",
      "new URL('./', import.meta.url)", "new URL('.', import.meta.url)", "new URL('../data/', import.meta.url)", "new URL('https://example.com/x.js', import.meta.url)",
      "new URL('/etc/hosts', import.meta.url)", "new URL('./missing.wasm', import.meta.url)", "new URL('./lib.d.ts', 'file:///base/')", "new URL(name, import.meta.url)",
    ].join('\n'),
    'lib_bg.wasm': '\0asm',
    'worker.js': "import './dep.mjs'\n",
    'dep.mjs': 'export {}\n',
    'lib.d.ts': 'export {}\n',
    'sub/index.mjs': "new URL('../lib_bg.wasm', import.meta.url)\n",
  })
  const result = scan([join(tmp, 'index.mjs'), join(tmp, 'sub', 'index.mjs')])
  t.assert.deepStrictEqual(result.unresolved, [])
  const { files, imports } = result.toRelative(tmp)
  t.assert.deepStrictEqual(edgesOf(result, tmp, 'index.mjs'), [
    { kind: 'url', spec: './lib_bg.wasm?module#x', child: 'lib_bg.wasm', asset: true },
    { kind: 'url', spec: 'worker.js', child: 'worker.js' },
  ])
  // Whole, without `resources`; the worker scanned as a module is; no import resolves to either.
  t.assert.deepStrictEqual(files.get('lib_bg.wasm'), { format: null, edges: [], resource: true })
  t.assert.ok(files.has('dep.mjs'))
  t.assert.deepStrictEqual([...imports.values()].flatMap((byParent) => [...byParent.keys()]), ['worker.js'])
  // Not followed where `references` is off, as Metro takes none.
  t.assert.deepStrictEqual(reached(join(tmp, 'index.mjs'), undefined, { references: false }), ['index.mjs'])
}))

test('scan never carries an env file, or a name no bundle may carry, that new URL() names', withTmp((t, tmp) => {
  writeTree(tmp, {
    'index.mjs': ["new URL('./.env', import.meta.url)", "new URL('./.env.production', import.meta.url)", "new URL('./prod.env', import.meta.url)", "new URL('./.npmrc', import.meta.url)", "new URL('./link.txt', import.meta.url)", "new URL('./data.bin', import.meta.url)"].join('\n'),
    '.env': 'API_KEY=secret\n',
    '.env.production': 'API_KEY=secret\n',
    'prod.env': 'API_KEY=secret\n',
    '.npmrc': '//registry.npmjs.org/:_authToken=npm_secret\n',
    'data.bin': 'x',
  })
  symlinkSync(join(tmp, '.env'), join(tmp, 'link.txt'))
  const result = scan([join(tmp, 'index.mjs')])
  t.assert.deepStrictEqual([...result.toRelative(tmp).files.keys()].toSorted(), ['data.bin', 'index.mjs'])
}))

test('scan edgeConditions gives a custom resolver import or require by the edge\'s kind, as Turbopack does', withTmp((t, tmp) => {
  writeTree(tmp, {
    'node_modules/dual/esm.mjs': '',
    'node_modules/dual/cjs.cjs': '',
    'index.mjs': "import 'dual'\nrequire('dual')\n",
  })
  const resolve = (file, spec, conditions) => ({ url: pathToFileURL(join(tmp, 'node_modules/dual', conditions.has('import') ? 'esm.mjs' : 'cjs.cjs')).toString() })
  // By the file's format, as esbuild, webpack and Metro take it.
  t.assert.deepStrictEqual(reached(join(tmp, 'index.mjs'), undefined, { resolve }), ['esm.mjs', 'index.mjs'])
  t.assert.deepStrictEqual(reached(join(tmp, 'index.mjs'), undefined, { resolve, edgeConditions: true }), ['cjs.cjs', 'esm.mjs', 'index.mjs'])
}))

test('scan parses each file once across scans sharing `parses`', withTmp((t, tmp) => {
  writeTree(tmp, { 'index.mjs': "import './a.mjs'\n", 'a.mjs': 'export {}\n' })
  const parses = new Map()
  const parse = t.mock.method(Scan.prototype, 'parseFile')
  const first = scan([join(tmp, 'index.mjs')], { parses })
  t.assert.equal(parse.mock.callCount(), 2)
  const second = scan([join(tmp, 'index.mjs')], { parses, conditions: ['browser'] })
  t.assert.equal(parse.mock.callCount(), 2)
  t.assert.deepStrictEqual([...second.files.keys()], [...first.files.keys()])
}))
