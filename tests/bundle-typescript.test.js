import { test } from 'node:test'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { importTarget } from './bundle-cmd.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { fixturePath } from './files.helper.js'

const fixtures = fixturePath('solidity-bundle')
const fieldsFixture = fixturePath('resolve-fields')

// --- TypeScript entries: *.ts/.cts/.mts behave like JS files ---
const tsFixture = fixturePath('cli-run-ts')

cliTest('CLI: bundle accepts a .ts entry and records type-stripping formats', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/entry.ts'], { cwd: tsFixture })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Bundled 2 files in 1 package from src to /)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/entry.ts'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/entry.ts', 'src/hello.ts'],
  )
  // Sources are stored verbatim (types intact); Node strips them at load time.
  t.assert.equal(
    parsed.modules.get('.').files['src/hello.ts'],
    readFileSync(join(tsFixture, 'src/hello.ts'), 'utf8'),
  )
  t.assert.equal(parsed.formats.get('src/entry.ts'), 'module-typescript')
  t.assert.equal(parsed.formats.get('src/hello.ts'), 'module-typescript')
  t.assert.equal(parsed.imports.get('*').get('src/entry.ts').get('./hello.ts'), 'src/hello.ts')
}))

cliTest('CLI: bundle allows mixing .ts and .js entries (both are JS-family)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-js-mix', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'a.ts'), 'export const a: number = 1\n')
  writeFileSync(join(tmp, 'b.js'), 'export const b = 2\n')
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'a.ts', 'b.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries].toSorted(), ['a.ts', 'b.js'])
  t.assert.equal(parsed.formats.get('a.ts'), 'module-typescript')
  t.assert.equal(parsed.formats.get('b.js'), 'module')
}))

cliTest('CLI: bundle rejects mixing .sh and .ts entries', async (t) => {
  const r = await runCli(['bundle', 'a.sh', 'b.ts'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /must all be \.sol, all be \.php, all be \.js\/\.cjs\/\.mjs\/\.ts\/\.cts\/\.mts/)
})

cliTest('CLI: a bundled .ts entry runs via --bundle=load, serving ESM TS sources from the bundle', withTmp(async (t, tmp) => {
  cpSync(tsFixture, tmp, { recursive: true })
  const bundlePath = join(tmp, 'snap.br')
  const build = await runCli(['bundle', `--output=${bundlePath}`, 'src/entry.ts'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)

  // ESM resolution goes fully through the hooks, so the imported file can be
  // served from the bundle even when it no longer exists on disk.
  rmSync(join(tmp, 'src', 'hello.ts'))
  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.ts'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'hello, world\n')
}))

cliTest('CLI: a .ts entry with ESM syntax in a typeless package bundles with the detected format and runs via --bundle=load', withTmp(async (t, tmp) => {
  // No `type` field: Node decides by module-syntax detection. The bundle must
  // record module-typescript (matching Node), not commonjs-typescript derived
  // from the package default — the CJS-TS translator would throw
  // "Cannot use import statement outside a module" on these sources.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-detect', version: '0.0.0' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { greet } from "./hello.ts"\nconsole.log(greet("detected"))\n')
  writeFileSync(join(tmp, 'hello.ts'), 'export const greet = (name: string): string => `hello, ${name}`\n')

  const bundlePath = join(tmp, 'snap.br')
  const build = await runCli(['bundle', `--output=${bundlePath}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf8'))
  t.assert.equal(parsed.formats.get('entry.ts'), 'module-typescript')
  t.assert.equal(parsed.formats.get('hello.ts'), 'module-typescript')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'entry.ts'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'hello, detected\n')
}))

cliTest('CLI: a commonjs-typescript bundle (.ts requiring .cts) runs via --bundle=load', withTmp(async (t, tmp) => {
  // No `type` in package.json → .ts is commonjs-typescript, like .js → commonjs.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-cjs', version: '0.0.0' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  writeFileSync(join(tmp, 'entry.ts'), 'const { greet }: { greet: (n: string) => string } = require("./hello.cts")\nconsole.log(greet("cjs"))\n')
  writeFileSync(join(tmp, 'hello.cts'), 'exports.greet = (name: string): string => `hello, ${name}`\n')

  const bundlePath = join(tmp, 'snap.br')
  const build = await runCli(['bundle', `--output=${bundlePath}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf8'))
  t.assert.equal(parsed.formats.get('entry.ts'), 'commonjs-typescript')
  t.assert.equal(parsed.formats.get('hello.cts'), 'commonjs-typescript')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'entry.ts'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'hello, cjs\n')
}))

// --- TypeScript resolution (`--typescript`) ---
//
// tsc never rewrites specifiers, so TS sources import each other by their OUTPUT names
// (`import "./x.js"` for the file on disk as `./x.ts`) -- a mapping Node's resolver refuses.
// `--typescript` retries a failed resolution with tsc's extension substitution (.js -> .ts,
// .mjs -> .mts, .cjs -> .cts) and TS extension/index probing for extensionless specifiers,
// on both the built-in resolver and the legacy-field one. Fallback-only: an on-disk `.js`
// always wins over its `.ts` twin. See tests/scan.test.js and tests/resolve-fields.test.js
// for the per-resolver rules; these cover the command-level threading.
const writeTsProject = (dir) => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  writeFileSync(join(dir, 'entry.ts'),
    'import { dep } from "./dep.js"\n' +
    'export const v: number = dep\n')
  writeFileSync(join(dir, 'dep.ts'), 'export const dep: number = 1\n')
}

test('buildBundle (JS) --typescript resolves .js specifiers to their on-disk .ts sources', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], typescript: true })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.ts', 'entry.ts'])
  // The edge keeps the source's specifier; only the target is the mapped file.
  t.assert.equal(bundle.imports.get('*').get('entry.ts').get('./dep.js'), 'dep.ts')
  t.assert.equal(bundle.formats.get('dep.ts'), 'module-typescript')
}))

test('buildBundle (JS) takes --typescript as given where the TS entries import their TS sources by output name', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.ts', 'entry.ts'])
  t.assert.equal(bundle.imports.get('*').get('entry.ts').get('./dep.js'), 'dep.ts')
}))

test('buildBundle rejects --typescript for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], typescript: true }),
    /--typescript is only valid for JS bundles/,
  )
})

test('buildBundle rejects --typescript with --metro-resolver (it cannot substitute)', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, metroResolver: true, platforms: ['ios'], typescript: true }),
    /--typescript is not supported with --metro-resolver/,
  )
})

// A TS-source package whose `manifest` names the compiled lib/main.js, with only lib/main.ts on
// disk: in packages/ and linked into node_modules, as a monorepo links its workspace packages, or
// with `installed`, in node_modules itself, where --typescript maps nothing.
const writeTsDependency = (tmp, name, manifest, { installed = false } = {}) => {
  const dir = installed ? join(tmp, 'node_modules', name) : join(tmp, 'packages', name)
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '2.0.0', ...manifest }))
  writeFileSync(join(dir, 'lib', 'main.ts'), 'export const m: number = 5\n')
  if (!installed) {
    mkdirSync(join(tmp, 'node_modules'), { recursive: true })
    symlinkSync(join('..', 'packages', name), join(tmp, 'node_modules', name))
  }
}

test('buildBundle --typescript threads through the legacy-field resolver (--mainFields path)', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  // A workspace package whose main names the compiled file that isn't on disk.
  writeTsDependency(tmp, 'tsdep', { main: './lib/main.js' })
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "./dep.js"\nimport { m } from "tsdep"\nexport const v: number = dep + m\n')
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], mainFields: ['main'], typescript: true })
  // Keyed by its real path, where the link into node_modules leads, as Node's resolution keys it.
  t.assert.deepStrictEqual(
    [...bundle.sources.keys()].toSorted(),
    ['dep.ts', 'entry.ts', 'packages/tsdep/lib/main.ts'],
  )
  t.assert.equal(bundle.imports.get('*').get('entry.ts').get('./dep.js'), 'dep.ts')
  t.assert.equal(bundle.imports.get('*').get('entry.ts').get('tsdep'), 'packages/tsdep/lib/main.ts')
}))

test('buildBundle --typescript reads the tsconfig.json of the project PROJECT_CWD roots (--mainFields path)', withTmp(async (t, tmp) => {
  // yarn's PROJECT_CWD bounds the project as the State reads it: the nested app's own aliases apply,
  // not those of the named repository it sits in.
  for (const [name, content] of Object.entries({
    'package.json': { name: 'outer', version: '1.0.0' },
    'tsconfig.json': { compilerOptions: { paths: { '@/*': ['./outer/*'] } } },
    'app/package.json': { type: 'module' },
    'app/tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    'app/src/index.ts': 'import { x } from "@/x"\nexport const v: number = x\n',
    'app/src/x.ts': 'export const x: number = 1\n',
  })) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  const app = join(tmp, 'app')
  const bundle = await buildBundle({ cwd: app, env: { ...process.env, PROJECT_CWD: app }, entries: ['src/index.ts'], mainFields: ['main'], typescript: true })
  t.assert.equal(bundle.imports.get('*').get('src/index.ts').get('@/x'), 'src/x.ts')
}))

test('buildBundle --typescript maps nothing into a package installed in node_modules (--mainFields path)', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  writeTsDependency(tmp, 'tsdep', { main: './lib/main.js' }, { installed: true })
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "./dep.js"\nimport { m } from "tsdep"\nexport const v: number = dep + m\n')
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['entry.ts'], mainFields: ['main'], typescript: true }),
    /unresolved import tsdep from entry\.ts \(MODULE_NOT_FOUND\)/u,
  )
}))

test('buildBundle --typescript resolves per platform under --metro', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], metro: true, platforms: ['ios', 'android'], typescript: true })
  // Both platforms substitute identically, so the edge stays flat.
  t.assert.equal(importTarget(bundle, 'entry.ts', './dep.js'), 'dep.ts')
}))

cliTest('CLI: bundle --typescript bundles a nodenext-style TS project and the bundle loads', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "./dep.js"\nconsole.log("ts-loaded", (dep as number) + 1)\n')
  const r = await runCli(['bundle', '--typescript', '--output=stasis.code.br', 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['dep.ts', 'entry.ts'])
  // Stored source keeps the .js specifier verbatim; the recorded edge does the mapping at load.
  t.assert.match(parsed.sources.get('entry.ts'), /from "\.\/dep\.js"/)
  // The mapped edge round-trips: --bundle=load resolves ./dep.js -> dep.ts from the import map
  // (plain node would refuse it), and Node strips the types at load.
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'entry.ts'], { cwd: tmp })
  t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
  t.assert.match(run.stdout, /ts-loaded 2/)
}))

// --typescript is taken as given only where every entry is TypeScript, one of the entries' imports
// misses as the build resolves without it and lands on a source under it (./dep.js or ./dep as
// dep.ts, ./lib as lib/index.ts, a tsconfig paths alias), and none refuses it: a relative one landing
// nowhere either way, or on a JS output beside its TS source (an in-place tsc build). Anything less
// leaves it off -- a project of Node-compatible .ts files importing ./dep.ts must resolve as Node does
// -- and a miss --typescript would resolve names it instead.

cliTest('CLI: bundle takes --typescript as given where the TS entries import their TS sources by output name', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  // Beyond the entries, the whole of --typescript applies: dep.ts's extensionless ./util only
  // resolves under it.
  writeFileSync(join(tmp, 'dep.ts'), 'import { u } from "./util"\nexport const dep: number = u\n')
  writeFileSync(join(tmp, 'util.ts'), 'export const u: number = 1\n')
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', `--output=${out}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.ts', 'entry.ts', 'util.ts'])
  t.assert.equal(bundle.imports.get('*').get('dep.ts').get('./util'), 'util.ts')
}))

// Each imports its TS sources as tsc's bundler or node10 resolution does, or mixes in a JS source.
const typescriptTells = [
  ['an extensionless import', { 'entry.ts': 'import { dep } from "./dep"\nexport const v: number = dep\n' }, './dep', 'dep.ts'],
  ['a directory import', { 'entry.ts': 'import { lib } from "./lib"\nexport const v: number = lib\n', 'lib/index.ts': 'export const lib: number = 1\n' }, './lib', 'lib/index.ts'],
  ['a trailing-slash directory import', { 'entry.ts': 'import { lib } from "./lib/"\nexport const v: number = lib\n', 'lib/index.ts': 'export const lib: number = 1\n' }, './lib/', 'lib/index.ts'],
  ["a directory import through its package.json main", { 'entry.ts': 'import { s } from "./sub"\nexport const v: number = s\n', 'sub/package.json': '{"name":"sub","version":"0.0.1","main":"./lib/main.js"}', 'sub/lib/main.ts': 'export const s: number = 1\n' }, './sub', 'sub/lib/main.ts'],
  ['a JS source beside the TS ones (allowJs)', { 'entry.ts': 'import { dep } from "./dep.js"\nimport { real } from "./real.js"\nexport const v: number = dep + real\n', 'real.js': 'export const real = 1\n' }, './dep.js', 'dep.ts'],
  ['a tsconfig paths alias', { 'entry.ts': 'import { a } from "@/a"\nexport const v: number = a\n', 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'src/a.ts': 'export const a: number = 1\n' }, '@/a', 'src/a.ts'],
]

for (const [label, files, spec, target] of typescriptTells) {
  cliTest(`CLI: bundle takes --typescript as given with ${label}`, withTmp(async (t, tmp) => {
    writeTsProject(tmp)
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(tmp, name)), { recursive: true })
      writeFileSync(join(tmp, name), content)
    }
    const out = join(tmp, 'snap.br')
    const r = await runCli(['bundle', `--output=${out}`, 'entry.ts'], { cwd: tmp })
    t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
    t.assert.equal(bundle.imports.get('*').get('entry.ts').get(spec), target)
  }))
}

cliTest('CLI: bundle --metro takes --typescript as given where the TS entries import their TS sources by output name', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${out}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.ts', 'entry.ts'])
}))

cliTest('CLI: bundle takes --typescript as given for a CommonJS .cts entry with a top-level return', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'cts-app', version: '1.2.3' }))
  writeFileSync(join(tmp, 'entry.cts'), 'const { dep } = require("./dep.cjs")\nif (!dep) return\nmodule.exports = dep\n')
  writeFileSync(join(tmp, 'dep.cts'), 'exports.dep = 1\n')
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', `--output=${out}`, 'entry.cts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /unresolved/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.equal(bundle.imports.get('*').get('entry.cts').get('./dep.cjs'), 'dep.cts')
}))

// Each case leaves one of the three out; the build fails, naming --typescript.
const partialTypescriptTells = [
  ['a JS entry', { 'entry.js': 'import { dep } from "./dep.js"\nexport const v = dep\n' }, 'entry.js', /import \.\/dep\.js from entry\.js \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u],
  ['a JS output beside its TS source', { 'entry.ts': 'import { dep } from "./dep.js"\nimport { real } from "./real.js"\nexport const v: number = dep + real\n', 'real.js': 'export const real = 1\n', 'real.ts': 'export const real: number = 1\n' }, 'entry.ts', /import \.\/dep\.js from entry\.ts \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u],
  ['a directory import landing on an index.js beside its index.ts', { 'entry.ts': 'import { dep } from "./dep"\nimport { lib } from "./lib"\nexport const v: number = dep + lib\n', 'lib/index.js': 'export const lib = 1\n', 'lib/index.ts': 'export const lib: number = 1\n' }, 'entry.ts', /import \.\/dep from entry\.ts \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u],
  ['a relative import neither resolves', { 'entry.ts': 'import { dep } from "./dep"\nimport { m } from "./missing"\nexport const v: number = dep + m\n' }, 'entry.ts', /import \.\/dep from entry\.ts \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u],
]

for (const [label, files, entry, expected] of partialTypescriptTells) {
  cliTest(`CLI: bundle leaves --typescript off with ${label}, naming it on the miss it would resolve`, withTmp(async (t, tmp) => {
    writeTsProject(tmp)
    rmSync(join(tmp, 'entry.ts'))
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(tmp, name)), { recursive: true })
      writeFileSync(join(tmp, name), content)
    }
    const out = join(tmp, 'snap.br')
    const r = await runCli(['bundle', `--output=${out}`, entry], { cwd: tmp })
    t.assert.notEqual(r.status, 0)
    t.assert.match(r.stderr, /broken at load time/)
    t.assert.match(r.stderr, expected)
    t.assert.ok(!existsSync(out))
  }))
}

cliTest('CLI: bundle leaves --typescript off where a relative .js import has no TS source either, with no hint', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  rmSync(join(tmp, 'dep.ts'))
  const r = await runCli(['bundle', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import \.\/dep\.js from entry\.ts \(MODULE_NOT_FOUND\)/u)
}))

cliTest('CLI: bundle resolves Node-compatible .ts imports as Node does, with --typescript off', withTmp(async (t, tmp) => {
  // A TS entry importing ./dep.ts by its own name is Node's type stripping, not tsc: no tell, so
  // dep.ts's extensionless ./util stays a miss (named for --typescript) rather than resolving.
  writeTsProject(tmp)
  writeFileSync(join(tmp, 'entry.ts'), 'import { dep } from "./dep.ts"\nexport const v: number = dep\n')
  writeFileSync(join(tmp, 'dep.ts'), 'import { u } from "./util"\nexport const dep: number = u\n')
  writeFileSync(join(tmp, 'util.ts'), 'export const u: number = 1\n')
  const r = await runCli(['bundle', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import \.\/util from dep\.ts \(MODULE_NOT_FOUND; resolves to util\.ts under --typescript\)/u)

  writeFileSync(join(tmp, 'dep.ts'), 'export const dep: number = 1\n')
  const out = join(tmp, 'snap.br')
  const ok = await runCli(['bundle', `--output=${out}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(ok.status, 0, `stderr: ${ok.stderr}`)
  t.assert.equal(Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8')).imports.get('*').get('entry.ts').get('./dep.ts'), 'dep.ts')
}))

cliTest('CLI: bundle names --typescript on a miss only a tsconfig paths alias resolves', withTmp(async (t, tmp) => {
  // From a file past the Node-compatible entry, which tells nothing.
  writeTsProject(tmp)
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }))
  mkdirSync(join(tmp, 'src'))
  writeFileSync(join(tmp, 'src', 'a.ts'), 'export const a: number = 1\n')
  writeFileSync(join(tmp, 'entry.ts'), 'import { dep } from "./dep.ts"\nexport const v: number = dep\n')
  writeFileSync(join(tmp, 'dep.ts'), 'import { a } from "@/a"\nexport const dep: number = a\n')
  const r = await runCli(['bundle', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import @\/a from dep\.ts \(MODULE_NOT_FOUND; resolves to src\/a\.ts under --typescript\)/u)
}))

cliTest('CLI: bundle --metro takes no extensionless or directory import Metro resolves itself as telling --typescript', withTmp(async (t, tmp) => {
  // Metro lands ./dep on dep.ts and ./lib on lib/index.ts without it, so they tell nothing: util.ts's
  // ./x.js, past the entry, stays a miss named for --typescript.
  writeTsProject(tmp)
  mkdirSync(join(tmp, 'lib'))
  writeFileSync(join(tmp, 'lib', 'index.ts'), 'import { x } from "../x.js"\nexport const lib: number = x\n')
  writeFileSync(join(tmp, 'x.ts'), 'export const x: number = 1\n')
  writeFileSync(join(tmp, 'entry.ts'), 'import { dep } from "./dep"\nimport { lib } from "./lib"\nexport const v: number = dep + lib\n')
  const r = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import \.\.\/x\.js from lib\/index\.ts \(MODULE_NOT_FOUND; resolves to x\.ts under --typescript\)/u)
  // An entry's ./x.js Metro misses does tell it.
  writeFileSync(join(tmp, 'entry.ts'), 'import { dep } from "./dep"\nimport { lib } from "./lib"\nimport { x } from "./x.js"\nexport const v: number = dep + lib + x\n')
  const out = join(tmp, 'snap.br')
  const ok = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${out}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(ok.status, 0, `stderr: ${ok.stderr}`)
  t.assert.equal(Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8')).imports.get('*').get('lib/index.ts').get('../x.js'), 'x.ts')
}))

cliTest('CLI: bundle --metro names --typescript on a miss its --typescript resolver would resolve', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  rmSync(join(tmp, 'entry.ts'))
  writeFileSync(join(tmp, 'entry.js'), 'import { dep } from "./dep.js"\nexport const v = dep\n')
  const r = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${join(tmp, 'snap.br')}`, 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import \.\/dep\.js from entry\.js \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u)
}))

cliTest('CLI: bundle --typescript combines with --lockfile, attesting the mapped edge', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--typescript', `--lockfile=${lockPath}`, `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  t.assert.equal(lock.imports['*']['entry.ts']['./dep.js'], 'dep.ts')
  // The mapped TARGET is what gets attested (dep.ts's bytes); no phantom dep.js appears.
  t.assert.match(lock.sources['.'].files['dep.ts'], /^sha512-/)
  t.assert.ok(!('dep.js' in lock.sources['.'].files))
}))

cliTest('CLI: bundle rejects --typescript for .sol entries', async (t) => {
  const r = await runCli(['bundle', '--typescript', 'a.sol'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--typescript is only valid for JS bundles/)
})

cliTest('CLI: bundle rejects --typescript with --metro-resolver', async (t) => {
  const r = await runCli(['bundle', '--typescript', '--metro', '--metro-resolver', '--platforms=ios', 'entry.ts'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--typescript is not supported with --metro-resolver/)
})

// --- tsconfig `compilerOptions.paths` under --typescript ---

cliTest('CLI: bundle --typescript auto-discovers tsconfig paths and the aliased bundle loads', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  // JSONC on purpose (comments + trailing comma), like real tsconfigs.
  writeFileSync(join(tmp, 'tsconfig.json'), `{
  // path aliases
  "compilerOptions": { "paths": { "@/*": ["./src/*"], } },
}`)
  mkdirSync(join(tmp, 'src'))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "@/dep.js"\nconsole.log("aliased", (dep as number) + 1)\n')
  writeFileSync(join(tmp, 'src', 'dep.ts'), 'export const dep: number = 1\n')
  const r = await runCli(['bundle', '--typescript', '--output=stasis.code.br', 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['entry.ts', 'src/dep.ts'])
  t.assert.equal(parsed.imports.get('*').get('entry.ts').get('@/dep.js'), 'src/dep.ts')
  // The aliased edge round-trips: --bundle=load resolves it from the import map (plain node cannot).
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'entry.ts'], { cwd: tmp })
  t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
  t.assert.match(run.stdout, /aliased 2/)
}))

cliTest('CLI: bundle --typescript maps `#` specifiers through tsconfig paths and the bundle loads', withTmp(async (t, tmp) => {
  // `#/`, `#a/`, `#b/` with no `imports` entry for them: tsc and Next take them through `paths`.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module', imports: { '#internal': './internal.js' } }))
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '#/*': ['./src/*'], '#a/*': ['./a/*'], '#b/*': ['./b/*'] } } }))
  for (const dir of ['src', 'a', 'b']) mkdirSync(join(tmp, dir))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { x } from "#/x"\nimport { y } from "#a/y.js"\nimport { z } from "#b/z"\nimport { i } from "#internal"\nconsole.log("hashed", x + y + z + i)\n')
  writeFileSync(join(tmp, 'src', 'x.ts'), 'export const x: number = 1\n')
  writeFileSync(join(tmp, 'a', 'y.ts'), 'export const y: number = 2\n')
  writeFileSync(join(tmp, 'b', 'z.ts'), 'export const z: number = 3\n')
  writeFileSync(join(tmp, 'internal.ts'), 'export const i: number = 4\n')
  const r = await runCli(['bundle', '--typescript', '--output=stasis.code.br', 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['a/y.ts', 'b/z.ts', 'entry.ts', 'internal.ts', 'src/x.ts'])
  t.assert.deepStrictEqual(parsed.imports.get('*').get('entry.ts'), new Map([['#/x', 'src/x.ts'], ['#a/y.js', 'a/y.ts'], ['#b/z', 'b/z.ts'], ['#internal', 'internal.ts']]))
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'entry.ts'], { cwd: tmp })
  t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
  t.assert.match(run.stdout, /hashed 10/)
}))

cliTest('CLI: bundle --typescript --tsconfig=path uses the named config (and must exist)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  writeFileSync(join(tmp, 'tsconfig.build.json'), JSON.stringify({ compilerOptions: { paths: { '~/*': ['./lib/*'] } } }))
  mkdirSync(join(tmp, 'lib'))
  writeFileSync(join(tmp, 'entry.ts'), 'import { d } from "~/d.js"\nexport const v: number = d\n')
  writeFileSync(join(tmp, 'lib', 'd.ts'), 'export const d: number = 1\n')
  const r = await runCli(['bundle', '--typescript', '--tsconfig=tsconfig.build.json', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  // A named config that does not exist fails closed (a typo must not silently drop the aliases).
  const missing = await runCli(['bundle', '--typescript', '--tsconfig=tsconfig.nope.json', `--output=${join(tmp, 'snap2.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(missing.status, 0)
  t.assert.match(missing.stderr, /tsconfig not found/)
}))

cliTest('CLI: bundle --typescript maps an alias to a .tsx target without --jsx', withTmp(async (t, tmp) => {
  // The alias target exists only as .tsx, which --typescript maps to as tsc does; .tsx is parsed
  // by extension, so no --jsx is needed to carry it.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }))
  mkdirSync(join(tmp, 'src', 'x', 'y'), { recursive: true })
  mkdirSync(join(tmp, 'src', 'a'))
  writeFileSync(join(tmp, 'src', 'x', 'y', 'z.ts'), 'import { B } from "@/a/b"\nexport const v: unknown = B\n')
  writeFileSync(join(tmp, 'src', 'a', 'b.tsx'), 'export const B = (): unknown => <b>x</b>\n')
  const outPath = join(tmp, 'out.br')

  const r = await runCli(['bundle', '--typescript', `--output=${outPath}`, 'src/x/y/z.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/a/b.tsx', 'src/x/y/z.ts'])
}))

cliTest('CLI: bundle --typescript takes each workspace package\'s own tsconfig.json paths, wherever it runs from', withTmp(async (t, tmp) => {
  // A pnpm monorepo: app imports lib, which pnpm links into app's node_modules; both alias `@/*`
  // to their own src/ in their own tsconfig.json. lib's files lie in packages/lib by their real
  // path, so they take lib's aliases, not app's, whether stasis runs from the root or from app.
  const files = {
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/app/package.json': { name: '@org/app', version: '1.0.0', type: 'module', dependencies: { '@org/lib': 'workspace:*' } },
    'packages/app/tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    'packages/app/src/index.ts': 'import { x } from "@/x"\nimport { lib } from "@org/lib"\nexport const v: number = x + lib\n',
    'packages/app/src/x.ts': 'export const x: number = 1\n',
    'packages/lib/package.json': { name: '@org/lib', version: '1.0.0', type: 'module', exports: './src/index.ts' },
    'packages/lib/tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    'packages/lib/src/index.ts': 'import { x } from "@/x"\nexport const lib: number = x\n',
    'packages/lib/src/x.ts': 'export const x: number = 2\n',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'packages', 'app', 'node_modules', '@org'), { recursive: true })
  symlinkSync(join('..', '..', '..', 'lib'), join(tmp, 'packages', 'app', 'node_modules', '@org', 'lib'))
  await Promise.all([[tmp, 'packages/app/src/index.ts'], [join(tmp, 'packages', 'app'), 'src/index.ts']].map(async ([cwd, entry], i) => {
    const out = join(tmp, `snap${i}.br`)
    const r = await runCli(['bundle', '--typescript', `--output=${out}`, entry], { cwd })
    t.assert.equal(r.status, 0, `${cwd}: ${r.stderr}`)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
    t.assert.equal(importTarget(bundle, 'packages/app/src/index.ts', '@/x'), 'packages/app/src/x.ts', cwd)
    t.assert.equal(importTarget(bundle, 'packages/app/src/index.ts', '@org/lib'), 'packages/lib/src/index.ts', cwd)
    t.assert.equal(importTarget(bundle, 'packages/lib/src/index.ts', '@/x'), 'packages/lib/src/x.ts', cwd)
  }))
}))

cliTest('CLI: bundle --mainFields --typescript reads a linked workspace package\'s tsconfig.json where it lies', withTmp(async (t, tmp) => {
  // lib is a main-field package reached through its node_modules link; its config, which
  // `extends` ../../tsconfig.base.json, must be read from packages/lib, not through the link.
  const files = {
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'tsconfig.base.json': { compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['packages/lib/src/*'] } } },
    'packages/app/package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'packages/app/src/index.ts': 'import { lib } from "lib"\nexport const v: number = lib\n',
    'packages/lib/package.json': { name: 'lib', version: '1.0.0', type: 'module', main: './src/index.ts' },
    'packages/lib/tsconfig.json': { extends: '../../tsconfig.base.json' },
    'packages/lib/src/index.ts': 'import { x } from "@lib/x"\nexport const lib: number = x\n',
    'packages/lib/src/x.ts': 'export const x: number = 2\n',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'packages', 'app', 'node_modules'))
  symlinkSync(join('..', '..', 'lib'), join(tmp, 'packages', 'app', 'node_modules', 'lib'))
  const r = await runCli(['bundle', '--typescript', '--mainFields=main', `--output=${join(tmp, 'snap.br')}`, 'packages/app/src/index.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.doesNotMatch(r.stderr, /unresolved/u)
}))

cliTest('CLI: bundle rejects --tsconfig without --typescript', async (t) => {
  const r = await runCli(['bundle', '--tsconfig=tsconfig.json', 'entry.ts'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--tsconfig is only valid with --typescript/)
})

cliTest('CLI: bundle --typescript resolves an exports-bearing TS-source dependency', withTmp(async (t, tmp) => {
  // The modern-default package shape: `exports` pointing at compiled output that only exists as
  // TS source (an unbuilt workspace dep). Plain --typescript must handle it like a main-bearing one.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  writeTsDependency(tmp, 'expdep', { exports: './lib/main.js' })
  writeFileSync(join(tmp, 'entry.ts'), 'import { m } from "expdep"\nexport const v: number = m\n')
  const r = await runCli(['bundle', '--typescript', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'snap.br'))).toString('utf8'))
  t.assert.equal(parsed.imports.get('*').get('entry.ts').get('expdep'), 'packages/expdep/lib/main.ts')

  // Installed in node_modules rather than linked from the workspace, it maps to nothing, hint included.
  rmSync(join(tmp, 'node_modules'), { recursive: true })
  rmSync(join(tmp, 'packages'), { recursive: true })
  writeTsDependency(tmp, 'expdep', { exports: './lib/main.js' }, { installed: true })
  const installed = await runCli(['bundle', '--typescript', `--output=${join(tmp, 'snap2.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(installed.status, 0)
  t.assert.match(installed.stderr, /unresolved import expdep from entry\.ts \(MODULE_NOT_FOUND\)/u)
  t.assert.doesNotMatch(installed.stderr, /under --typescript/u)
}))

runCliTests()
