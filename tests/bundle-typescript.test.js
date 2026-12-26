import { test } from 'node:test'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { importTarget, jsProject, pathsOf, planOf } from './bundle-cmd.helper.js'
import { edgesOf, failBundle, runBundle, stasisRun } from './bundle-run.helper.js'
import { fixturePath, readJson, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

// What `entry` prints, run from the bundle runBundle() wrote.
const loadBundle = (t, cwd, entry) => stasisRun(t, cwd, ['--lock=none', '--bundle=load', '--bundle-file=out.br', entry])

// --- TypeScript entries: .ts, .cts and .mts, as JS ones ---

cliTest('CLI: bundle accepts a .ts entry, recording type-stripping formats, and a load serves its ESM TS sources from the bundle', withCopy(fixturePath('cli-run-ts'), async (t, tmp) => {
  const { bundle, stderr } = await runBundle(t, tmp, ['src/entry.ts'])
  t.assert.match(stderr, /\[stasis\] Bundled 2 files in 1 package from src to /)
  t.assert.deepStrictEqual([...bundle.entries], ['src/entry.ts'])
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/entry.ts', 'src/hello.ts'])
  // Types and all: Node strips them at load time.
  t.assert.equal(bundle.modules.get('.').files['src/hello.ts'], readFileSync(join(tmp, 'src/hello.ts'), 'utf8'))
  t.assert.equal(bundle.formats.get('src/entry.ts'), 'module-typescript')
  t.assert.equal(bundle.formats.get('src/hello.ts'), 'module-typescript')
  t.assert.equal(importTarget(bundle, 'src/entry.ts', './hello.ts'), 'src/hello.ts')

  // ESM resolution goes through the hooks alone, so what the entry imports needn't be on disk.
  rmSync(join(tmp, 'src', 'hello.ts'))
  t.assert.equal(await loadBundle(t, tmp, 'src/entry.ts'), 'hello, world\n')
}))

cliTest('CLI: bundle allows mixing .ts and .js entries (both are JS-family)', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'a.ts': 'export const a: number = 1\n', 'b.js': 'export const b = 2\n' })
  const { bundle } = await runBundle(t, tmp, ['a.ts', 'b.js'])
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['a.ts', 'b.js'])
  t.assert.equal(bundle.formats.get('a.ts'), 'module-typescript')
  t.assert.equal(bundle.formats.get('b.js'), 'module')
}))

cliTest('CLI: bundle rejects mixing .sh and .ts entries', async (t) => {
  const r = await runCli(['bundle', 'a.sh', 'b.ts'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /must all be \.sol, all be \.php, all be \.js\/\.cjs\/\.mjs\/\.ts\/\.cts\/\.mts/)
})

// With no `type`, Node tells a .ts file's module system from its syntax. The bundle records what it finds, not the
// package's default: Node's CommonJS TypeScript translator would throw on an import statement.
for (const [syntax, format, dep, files] of [
  ['ESM', 'module-typescript', 'hello.ts', {
    'entry.ts': 'import { greet } from "./hello.ts"\nconsole.log(greet("typeless"))\n',
    'hello.ts': 'export const greet = (name: string): string => `hello, ${name}`\n',
  }],
  ['CommonJS', 'commonjs-typescript', 'hello.cts', {
    'entry.ts': 'const { greet }: { greet: (n: string) => string } = require("./hello.cts")\nconsole.log(greet("typeless"))\n',
    'hello.cts': 'exports.greet = (name: string): string => `hello, ${name}`\n',
  }],
]) {
  cliTest(`CLI: a .ts entry with ${syntax} syntax in a typeless package bundles as ${format} and runs via --bundle=load`, withTmp(async (t, tmp) => {
    jsProject(tmp, { ...files, 'stasis.config.json': { scope: 'full' } }, { name: 'typeless', version: '0.0.0' })
    const { bundle } = await runBundle(t, tmp, ['entry.ts'])
    t.assert.equal(bundle.formats.get('entry.ts'), format)
    t.assert.equal(bundle.formats.get(dep), format)
    t.assert.equal(await loadBundle(t, tmp, 'entry.ts'), 'hello, typeless\n')
  }))
}

// --- TypeScript resolution (`--typescript`) ---
//
// tsc never rewrites specifiers, so TS sources import each other by their output names (`./x.js` for ./x.ts), which
// Node's resolver refuses. --typescript retries a failed resolution with tsc's extension substitution and index
// probing, on both the built-in resolver and the legacy-field one; a .js on disk always wins over its .ts twin.
// tests/scan.test.js and tests/resolve-fields.test.js cover each resolver's rules; these, the command's threading.

const tsProject = (dir, files) => writeTree(dir, {
  'package.json': { name: 'ts-app', version: '1.2.3', type: 'module' },
  'entry.ts': 'import { dep } from "./dep.js"\nexport const v: number = dep\n',
  'dep.ts': 'export const dep: number = 1\n',
  ...files,
})
const PATHS_TSCONFIG = { compilerOptions: { paths: { '@/*': ['./src/*'] } } }

test('buildBundle (JS) resolves .js specifiers to their on-disk .ts sources with --typescript, given or taken as given', withTmp(async (t, tmp) => {
  tsProject(tmp)
  await Promise.all([true, undefined].map(async (typescript) => {
    const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], typescript })
    t.assert.deepStrictEqual(pathsOf(bundle), ['dep.ts', 'entry.ts'])
    // The edge keeps the source's specifier; only the target is the mapped file.
    t.assert.equal(importTarget(bundle, 'entry.ts', './dep.js'), 'dep.ts')
    t.assert.equal(bundle.formats.get('dep.ts'), 'module-typescript')
  }))
}))

test('buildBundle rejects --typescript for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fixturePath('solidity-bundle', 'basic'), entries: ['src/A.sol'], typescript: true }),
    /--typescript is only valid for JS bundles/,
  )
})

test('buildBundle rejects --typescript with --metro-resolver (it cannot substitute)', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fixturePath('resolve-fields'), entries: ['src/entry.js'], metro: true, metroResolver: true, platforms: ['ios'], typescript: true }),
    /--typescript is not supported with --metro-resolver/,
  )
})

// A TS-source package whose `manifest` names the compiled lib/main.js, with only lib/main.ts on disk: in packages/ and
// linked into node_modules, as a monorepo links its workspace packages, or with `installed`, in node_modules itself,
// where --typescript maps nothing.
const writeTsDependency = (tmp, name, manifest, { installed = false } = {}) => {
  const dir = installed ? `node_modules/${name}` : `packages/${name}`
  writeTree(tmp, {
    [`${dir}/package.json`]: { name, version: '2.0.0', ...manifest },
    [`${dir}/lib/main.ts`]: 'export const m: number = 5\n',
  })
  if (!installed) writeTree(tmp, { [`node_modules/${name}`]: { symlink: `../${dir}` } })
}

test('buildBundle --typescript threads through the legacy-field resolver (--mainFields path)', withTmp(async (t, tmp) => {
  tsProject(tmp, { 'entry.ts': 'import { dep } from "./dep.js"\nimport { m } from "tsdep"\nexport const v: number = dep + m\n' })
  writeTsDependency(tmp, 'tsdep', { main: './lib/main.js' })
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], mainFields: ['main'], typescript: true })
  // Keyed by its real path, where the link into node_modules leads, as Node's resolution keys it.
  t.assert.deepStrictEqual(pathsOf(bundle), ['dep.ts', 'entry.ts', 'packages/tsdep/lib/main.ts'])
  t.assert.deepStrictEqual(edgesOf(bundle, 'entry.ts'), { './dep.js': 'dep.ts', tsdep: 'packages/tsdep/lib/main.ts' })
}))

test('buildBundle --typescript maps nothing into a package installed in node_modules (--mainFields path)', withTmp(async (t, tmp) => {
  tsProject(tmp, { 'entry.ts': 'import { dep } from "./dep.js"\nimport { m } from "tsdep"\nexport const v: number = dep + m\n' })
  writeTsDependency(tmp, 'tsdep', { main: './lib/main.js' }, { installed: true })
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['entry.ts'], mainFields: ['main'], typescript: true }),
    /unresolved import tsdep from entry\.ts \(MODULE_NOT_FOUND\)/u,
  )
}))

test('buildBundle --typescript reads the tsconfig.json of the project PROJECT_CWD roots (--mainFields path)', withTmp(async (t, tmp) => {
  // yarn's PROJECT_CWD bounds the project as the State reads it: the nested app's own aliases apply,
  // not those of the named repository it sits in.
  writeTree(tmp, {
    'package.json': { name: 'outer', version: '1.0.0' },
    'tsconfig.json': { compilerOptions: { paths: { '@/*': ['./outer/*'] } } },
    'app/package.json': { type: 'module' },
    'app/tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    'app/src/index.ts': 'import { x } from "@/x"\nexport const v: number = x\n',
    'app/src/x.ts': 'export const x: number = 1\n',
  })
  const app = join(tmp, 'app')
  const bundle = await buildBundle({ cwd: app, env: { ...process.env, PROJECT_CWD: app }, entries: ['src/index.ts'], mainFields: ['main'], typescript: true })
  t.assert.equal(importTarget(bundle, 'src/index.ts', '@/x'), 'src/x.ts')
}))

test('buildBundle --typescript resolves per platform under --metro', withTmp(async (t, tmp) => {
  tsProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], metro: true, platforms: ['ios', 'android'], typescript: true })
  // Both platforms substitute identically, so the edge stays flat.
  t.assert.equal(importTarget(bundle, 'entry.ts', './dep.js'), 'dep.ts')
}))

cliTest('CLI: bundle --typescript bundles a nodenext-style TS project and the bundle loads', withTmp(async (t, tmp) => {
  tsProject(tmp, { 'entry.ts': 'import { dep } from "./dep.js"\nconsole.log("ts-loaded", (dep as number) + 1)\n' })
  const { bundle } = await runBundle(t, tmp, ['--typescript', 'entry.ts'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['dep.ts', 'entry.ts'])
  t.assert.match(bundle.sources.get('entry.ts'), /from "\.\/dep\.js"/)
  // The load takes ./dep.js to dep.ts by the recorded edge, which plain node would refuse.
  t.assert.equal(await loadBundle(t, tmp, 'entry.ts'), 'ts-loaded 2\n')
}))

// --typescript is taken as given only where every entry is TypeScript, one of the entries' imports
// misses as the build resolves without it and lands on a source under it (./dep.js or ./dep as
// dep.ts, ./lib as lib/index.ts, a tsconfig paths alias), and none refuses it: a relative one landing
// nowhere either way, or on a JS output beside its TS source (an in-place tsc build). Anything less
// leaves it off -- a project of Node-compatible .ts files importing ./dep.ts must resolve as Node does
// -- and a miss --typescript would resolve names it instead.

cliTest('CLI: bundle takes --typescript as given where the TS entries import their TS sources by output name', withTmp(async (t, tmp) => {
  // Beyond the entries, the whole of --typescript applies: dep.ts's extensionless ./util only
  // resolves under it.
  tsProject(tmp, { 'dep.ts': 'import { u } from "./util"\nexport const dep: number = u\n', 'util.ts': 'export const u: number = 1\n' })
  const { bundle } = await runBundle(t, tmp, ['entry.ts'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['dep.ts', 'entry.ts', 'util.ts'])
  t.assert.equal(importTarget(bundle, 'dep.ts', './util'), 'util.ts')
}))

// An entry importing its TS sources as tsc's bundler or node10 resolution does, or a JS one beside them.
for (const [label, spec, target, files] of [
  ['an extensionless import', './a', 'a.ts'],
  ['a directory import', './lib', 'lib/index.ts'],
  ['a trailing-slash directory import', './lib/', 'lib/index.ts'],
  ['a directory import through its package.json main', './sub', 'sub/lib/main.ts', { 'sub/package.json': { name: 'sub', version: '0.0.1', main: './lib/main.js' } }],
  ['a JS source beside the TS ones (allowJs)', './a.js', 'a.ts', { 'entry.ts': 'import { a } from "./a.js"\nimport { real } from "./real.js"\nexport const v: number = a + real\n', 'real.js': 'export const real = 1\n' }],
  ['a tsconfig paths alias', '@/a', 'src/a.ts', { 'tsconfig.json': PATHS_TSCONFIG }],
]) {
  test(`buildBundle takes --typescript as given with ${label}`, withTmp(async (t, tmp) => {
    tsProject(tmp, { 'entry.ts': `import { a } from "${spec}"\nexport const v: number = a\n`, [target]: 'export const a: number = 1\n', ...files })
    t.assert.equal(importTarget(await buildBundle({ cwd: tmp, entries: ['entry.ts'] }), 'entry.ts', spec), target)
  }))
}

cliTest('CLI: bundle --metro takes --typescript as given where the TS entries import their TS sources by output name', withTmp(async (t, tmp) => {
  tsProject(tmp)
  const { bundle } = await runBundle(t, tmp, ['--metro', '--platforms=ios', 'entry.ts'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['dep.ts', 'entry.ts'])
}))

cliTest('CLI: bundle takes --typescript as given for a CommonJS .cts entry with a top-level return', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'cts-app', version: '1.2.3' },
    'entry.cts': 'const { dep } = require("./dep.cjs")\nif (!dep) return\nmodule.exports = dep\n',
    'dep.cts': 'exports.dep = 1\n',
  })
  const { bundle, stderr } = await runBundle(t, tmp, ['entry.cts'])
  t.assert.doesNotMatch(stderr, /unresolved/)
  t.assert.equal(importTarget(bundle, 'entry.cts', './dep.cjs'), 'dep.cts')
}))

// Each leaves one of the three out: the build fails on the miss, naming --typescript where it would resolve it.
const IMPORTS_DEP = 'import { dep } from "./dep.js"\nexport const v = dep\n'
const DEP_HINT = '(MODULE_NOT_FOUND; resolves to dep.ts under --typescript)'
for (const [label, files, options, misses] of [
  ['a JS entry', { 'entry.js': IMPORTS_DEP }, { entries: ['entry.js'] }, [`./dep.js from entry.js ${DEP_HINT}`]],
  ['a JS entry under --metro', { 'entry.js': IMPORTS_DEP }, { entries: ['entry.js'], metro: true, platforms: ['ios'] }, [`./dep.js from entry.js ${DEP_HINT}`]],
  ['a JS output beside its TS source', {
    'entry.ts': 'import { dep } from "./dep.js"\nimport { real } from "./real.js"\nexport const v: number = dep + real\n',
    'real.js': 'export const real = 1\n',
    'real.ts': 'export const real: number = 1\n',
  }, {}, [`./dep.js from entry.ts ${DEP_HINT}`]],
  ['a directory import landing on an index.js beside its index.ts', {
    'entry.ts': 'import { dep } from "./dep"\nimport { lib } from "./lib"\nexport const v: number = dep + lib\n',
    'lib/index.js': 'export const lib = 1\n',
    'lib/index.ts': 'export const lib: number = 1\n',
  }, {}, [`./dep from entry.ts ${DEP_HINT}`]],
  ['a relative import neither resolves', {
    'entry.ts': 'import { dep } from "./dep"\nimport { m } from "./missing"\nexport const v: number = dep + m\n',
  }, {}, [`./dep from entry.ts ${DEP_HINT}`, './missing from entry.ts (MODULE_NOT_FOUND)']],
  ['no TS source of a relative .js import', { 'dep.ts': undefined }, {}, ['./dep.js from entry.ts (MODULE_NOT_FOUND)']],
  ['a tsconfig paths alias only past the entry', {
    'tsconfig.json': PATHS_TSCONFIG,
    'entry.ts': 'import { dep } from "./dep.ts"\nexport const v: number = dep\n',
    'dep.ts': 'import { a } from "@/a"\nexport const dep: number = a\n',
    'src/a.ts': 'export const a: number = 1\n',
  }, {}, ['@/a from dep.ts (MODULE_NOT_FOUND; resolves to src/a.ts under --typescript)']],
]) {
  test(`buildBundle leaves --typescript off with ${label}`, withTmp(async (t, tmp) => {
    tsProject(tmp, files)
    const where = options.metro ? ' (ios)' : ''
    await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['entry.ts'], ...options }), {
      message: `JS bundle would be broken at load time${where}:\n${misses.map((miss) => `  unresolved import ${miss}`).join('\n')}`,
    })
  }))
}

cliTest('CLI: bundle resolves Node-compatible .ts imports as Node does, with --typescript off', withTmp(async (t, tmp) => {
  // A TS entry importing ./dep.ts by its own name is Node's type stripping, not tsc: no tell, so
  // dep.ts's extensionless ./util stays a miss (named for --typescript) rather than resolving.
  tsProject(tmp, {
    'entry.ts': 'import { dep } from "./dep.ts"\nexport const v: number = dep\n',
    'dep.ts': 'import { u } from "./util"\nexport const dep: number = u\n',
    'util.ts': 'export const u: number = 1\n',
  })
  await failBundle(t, tmp, ['entry.ts'], /broken at load time/, /import \.\/util from dep\.ts \(MODULE_NOT_FOUND; resolves to util\.ts under --typescript\)/u)
  writeTree(tmp, { 'dep.ts': 'export const dep: number = 1\n' })
  const { bundle } = await runBundle(t, tmp, ['entry.ts'])
  t.assert.equal(importTarget(bundle, 'entry.ts', './dep.ts'), 'dep.ts')
}))

cliTest('CLI: bundle --metro takes no extensionless or directory import Metro resolves itself as telling --typescript', withTmp(async (t, tmp) => {
  // Metro lands ./dep on dep.ts and ./lib on lib/index.ts without it, so they tell nothing: lib/index.ts's
  // ../x.js, past the entry, stays a miss named for --typescript.
  tsProject(tmp, {
    'entry.ts': 'import { dep } from "./dep"\nimport { lib } from "./lib"\nexport const v: number = dep + lib\n',
    'lib/index.ts': 'import { x } from "../x.js"\nexport const lib: number = x\n',
    'x.ts': 'export const x: number = 1\n',
  })
  const metro = ['--metro', '--platforms=ios', 'entry.ts']
  await failBundle(t, tmp, metro, /import \.\.\/x\.js from lib\/index\.ts \(MODULE_NOT_FOUND; resolves to x\.ts under --typescript\)/u)
  // An entry's ./x.js Metro misses does tell it.
  writeTree(tmp, { 'entry.ts': 'import { dep } from "./dep"\nimport { lib } from "./lib"\nimport { x } from "./x.js"\nexport const v: number = dep + lib + x\n' })
  const { bundle } = await runBundle(t, tmp, metro)
  t.assert.equal(importTarget(bundle, 'lib/index.ts', '../x.js'), 'x.ts')
}))

cliTest('CLI: bundle --typescript combines with --lockfile, attesting the mapped edge', withTmp(async (t, tmp) => {
  tsProject(tmp)
  await runBundle(t, tmp, ['--typescript', '--lockfile=stasis.lock.json', 'entry.ts'])
  const lock = readJson(join(tmp, 'stasis.lock.json'))
  t.assert.equal(lock.imports['*']['entry.ts']['./dep.js'], 'dep.ts')
  // The mapped target is what gets attested (dep.ts's bytes); no phantom dep.js appears.
  t.assert.match(lock.sources['.'].files['dep.ts'], /^sha512-/)
  t.assert.ok(!('dep.js' in lock.sources['.'].files))
}))

test('the CLI\'s --typescript is refused for .sol entries and with --metro-resolver, and --tsconfig without it', (t) => {
  t.assert.throws(() => planOf(['--typescript', 'a.sol']), /--typescript is only valid for JS bundles/)
  t.assert.throws(() => planOf(['--typescript', '--metro', '--metro-resolver', '--platforms=ios', 'entry.ts']), /--typescript is not supported with --metro-resolver/)
  t.assert.throws(() => planOf(['--tsconfig=tsconfig.json', 'entry.ts']), /--tsconfig is only valid with --typescript/)
})

// --- tsconfig `compilerOptions.paths` under --typescript ---

cliTest('CLI: bundle --typescript auto-discovers tsconfig paths, `#` specifiers among them, and the aliased bundle loads', withTmp(async (t, tmp) => {
  tsProject(tmp, {
    // `#/` and `#a/` with no `imports` entry for them: tsc and Next take them through `paths`.
    'package.json': { name: 'ts-app', version: '1.2.3', type: 'module', imports: { '#internal': './internal.js' } },
    // JSONC, as real tsconfigs are: comments, and a trailing comma.
    'tsconfig.json': `{
  // path aliases
  "compilerOptions": { "paths": { "@/*": ["./src/*"], "#/*": ["./src/*"], "#a/*": ["./a/*"], "#b/*": ["./b/*"], } },
}`,
    'entry.ts': [
      'import { dep } from "@/dep.js"',
      'import { x } from "#/x"',
      'import { y } from "#a/y.js"',
      'import { z } from "#b/z"',
      'import { i } from "#internal"',
      'console.log("aliased", (dep as number) + x + y + z + i)',
      '',
    ].join('\n'),
    'dep.ts': undefined,
    'src/dep.ts': 'export const dep: number = 1\n',
    'src/x.ts': 'export const x: number = 2\n',
    'a/y.ts': 'export const y: number = 4\n',
    'b/z.ts': 'export const z: number = 8\n',
    'internal.ts': 'export const i: number = 16\n',
  })
  const { bundle } = await runBundle(t, tmp, ['--typescript', 'entry.ts'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['a/y.ts', 'b/z.ts', 'entry.ts', 'internal.ts', 'src/dep.ts', 'src/x.ts'])
  t.assert.deepStrictEqual(edgesOf(bundle, 'entry.ts'), { '@/dep.js': 'src/dep.ts', '#/x': 'src/x.ts', '#a/y.js': 'a/y.ts', '#b/z': 'b/z.ts', '#internal': 'internal.ts' })
  // The load takes the aliased edges from the import map, which plain node cannot.
  t.assert.equal(await loadBundle(t, tmp, 'entry.ts'), 'aliased 31\n')
}))

cliTest('CLI: bundle --typescript --tsconfig=path uses the named config (and must exist)', withTmp(async (t, tmp) => {
  tsProject(tmp, {
    'tsconfig.build.json': { compilerOptions: { paths: { '~/*': ['./lib/*'] } } },
    'entry.ts': 'import { d } from "~/d.js"\nexport const v: number = d\n',
    'lib/d.ts': 'export const d: number = 1\n',
  })
  await runBundle(t, tmp, ['--typescript', '--tsconfig=tsconfig.build.json', 'entry.ts'])
  // A typo must not silently drop the aliases.
  await failBundle(t, tmp, ['--typescript', '--tsconfig=tsconfig.nope.json', 'entry.ts'], /tsconfig not found/)
}))

cliTest('CLI: bundle --typescript maps an alias to a .tsx target without --jsx', withTmp(async (t, tmp) => {
  // The alias target exists only as .tsx, which --typescript maps to as tsc does, and which is parsed
  // by its extension.
  tsProject(tmp, {
    'tsconfig.json': PATHS_TSCONFIG,
    'src/x/y/z.ts': 'import { B } from "@/a/b"\nexport const v: unknown = B\n',
    'src/a/b.tsx': 'export const B = (): unknown => <b>x</b>\n',
  })
  const { bundle } = await runBundle(t, tmp, ['--typescript', 'src/x/y/z.ts'])
  t.assert.deepStrictEqual(pathsOf(bundle), ['src/a/b.tsx', 'src/x/y/z.ts'])
}))

cliTest('CLI: bundle --typescript takes each workspace package\'s own tsconfig.json paths, wherever it runs from', withTmp(async (t, tmp) => {
  // A pnpm monorepo: app imports lib, which pnpm links into app's node_modules; both alias `@/*`
  // to their own src/ in their own tsconfig.json. lib's files lie in packages/lib by their real
  // path, so they take lib's aliases, not app's, whether stasis runs from the root or from app.
  writeTree(tmp, {
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/app/package.json': { name: '@org/app', version: '1.0.0', type: 'module', dependencies: { '@org/lib': 'workspace:*' } },
    'packages/app/tsconfig.json': PATHS_TSCONFIG,
    'packages/app/src/index.ts': 'import { x } from "@/x"\nimport { lib } from "@org/lib"\nexport const v: number = x + lib\n',
    'packages/app/src/x.ts': 'export const x: number = 1\n',
    'packages/lib/package.json': { name: '@org/lib', version: '1.0.0', type: 'module', exports: './src/index.ts' },
    'packages/lib/tsconfig.json': PATHS_TSCONFIG,
    'packages/lib/src/index.ts': 'import { x } from "@/x"\nexport const lib: number = x\n',
    'packages/lib/src/x.ts': 'export const x: number = 2\n',
  })
  writeTree(tmp, { 'packages/app/node_modules/@org/lib': { symlink: '../../../lib' } })
  await Promise.all([['.', 'packages/app/src/index.ts'], ['packages/app', 'src/index.ts']].map(async ([from, entry]) => {
    const { bundle } = await runBundle(t, join(tmp, from), ['--typescript', entry])
    t.assert.deepStrictEqual(edgesOf(bundle, 'packages/app/src/index.ts'), { '@/x': 'packages/app/src/x.ts', '@org/lib': 'packages/lib/src/index.ts' }, from)
    t.assert.deepStrictEqual(edgesOf(bundle, 'packages/lib/src/index.ts'), { '@/x': 'packages/lib/src/x.ts' }, from)
  }))
}))

cliTest('CLI: bundle --mainFields --typescript reads a linked workspace package\'s tsconfig.json where it lies', withTmp(async (t, tmp) => {
  // lib is a main-field package reached through its node_modules link; its config, which
  // `extends` ../../tsconfig.base.json, must be read from packages/lib, not through the link.
  writeTree(tmp, {
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'tsconfig.base.json': { compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['packages/lib/src/*'] } } },
    'packages/app/package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'packages/app/src/index.ts': 'import { lib } from "lib"\nexport const v: number = lib\n',
    'packages/lib/package.json': { name: 'lib', version: '1.0.0', type: 'module', main: './src/index.ts' },
    'packages/lib/tsconfig.json': { extends: '../../tsconfig.base.json' },
    'packages/lib/src/index.ts': 'import { x } from "@lib/x"\nexport const lib: number = x\n',
    'packages/lib/src/x.ts': 'export const x: number = 2\n',
  })
  writeTree(tmp, { 'packages/app/node_modules/lib': { symlink: '../../lib' } })
  const { stderr } = await runBundle(t, tmp, ['--typescript', '--mainFields=main', 'packages/app/src/index.ts'])
  t.assert.doesNotMatch(stderr, /unresolved/u)
}))

cliTest('CLI: bundle --typescript resolves an exports-bearing TS-source dependency', withTmp(async (t, tmp) => {
  // The modern-default package shape: `exports` pointing at compiled output that only exists as
  // TS source (an unbuilt workspace dep). Plain --typescript must handle it like a main-bearing one.
  tsProject(tmp, { 'entry.ts': 'import { m } from "expdep"\nexport const v: number = m\n' })
  writeTsDependency(tmp, 'expdep', { exports: './lib/main.js' })
  const { bundle } = await runBundle(t, tmp, ['--typescript', 'entry.ts'])
  t.assert.equal(importTarget(bundle, 'entry.ts', 'expdep'), 'packages/expdep/lib/main.ts')

  // Installed in node_modules rather than linked from the workspace, it maps to nothing, hint included.
  rmSync(join(tmp, 'node_modules'), { recursive: true })
  rmSync(join(tmp, 'packages'), { recursive: true })
  writeTsDependency(tmp, 'expdep', { exports: './lib/main.js' }, { installed: true })
  const stderr = await failBundle(t, tmp, ['--typescript', 'entry.ts'], /unresolved import expdep from entry\.ts \(MODULE_NOT_FOUND\)/u)
  t.assert.doesNotMatch(stderr, /under --typescript/u)
}))

runCliTests()
