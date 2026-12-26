import { test } from 'node:test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { compress } from '@preventive/archive/compression.js'
import { pack } from '@preventive/archive/tar.js'
import { githubBundleCommand } from '../stasis/src/cmd/github-bundle.js'
import { Vfs, buildGitHubBundle, buildVfsBundle, createVfsHost } from '../stasis/src/vfs-bundle.js'
import { generatePrismaClients, generatedMiss, reachedProjects, withPrismaClients } from '../stasis/src/vfs-bundle/prisma.js'
import { fakeClient } from './vfs-bundle-github.helper.js'
import { json } from './vfs.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

/* eslint-disable no-await-in-loop -- each case waits on its own build, in order, its warnings read after it */

// As they are before anything here generates.
const { cwd } = process
const { close } = fs

// `generate: ['prisma']` over a pnpm workspace in a Vfs, with stand-in `prisma` and `@prisma/client`
// linked from vendor/: nothing is fetched or run. Byte-exactness is prisma-generate.test.js's.

const write = (vfs, files) => {
  for (const [rel, text] of Object.entries(files)) {
    vfs.mkdir(posix.dirname(`/${rel}`), { recursive: true })
    vfs.writeFile(`/${rel}`, text)
  }
  return vfs
}
const project = (files) => write(new Vfs(), files)

const LOCKFILE = [
  "lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'importers:', '', '  .: {}', '',
  '  packages/a:', '    dependencies:', '      b:', '        specifier: workspace:*', '        version: link:../b', '',
  '  packages/b:', '    dependencies:', "      '@prisma/client':", '        specifier: link:../../vendor/client', '        version: link:../../vendor/client',
  '    devDependencies:', '      prisma:', '        specifier: link:../../vendor/prisma', '        version: link:../../vendor/prisma', '',
].join('\n')

const schema = ({ output = '../src/generated/prisma', provider = 'prisma-client', extra = '' } = {}) => `generator client {\n  provider = "${provider}"\n  output   = "${output}"${extra}\n}\n\ndatasource db {\n  provider = "postgresql"\n}\n\nmodel User {\n  id    Int    @id @default(autoincrement())\n  email String @unique\n}\n`

// A workspace whose `a` imports `b`, whose source imports the client its schema generates.
const workspace = ({ version = '7.9.0', files = {} } = {}) => ({
  'package.json': json({ name: 'mono', version: '1.0.0', private: true }),
  'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  'pnpm-lock.yaml': LOCKFILE,
  'vendor/prisma/package.json': json({ name: 'prisma', version }),
  'vendor/client/package.json': json({ name: '@prisma/client', version, exports: { './runtime/client': './runtime/client.js', './runtime/*': './runtime/*' } }),
  'vendor/client/runtime/client.js': 'module.exports = {}\n',
  'vendor/client/runtime/query_compiler_fast_bg.postgresql.mjs': 'export default {}\n',
  'vendor/client/runtime/query_compiler_fast_bg.postgresql.wasm-base64.mjs': "export const wasm = ''\n",
  'packages/b/package.json': json({ name: 'b', version: '1.0.0', type: 'module', exports: './src/index.ts', dependencies: { '@prisma/client': 'link:../../vendor/client' }, devDependencies: { prisma: 'link:../../vendor/prisma' } }),
  'packages/b/prisma/schema.prisma': schema(),
  'packages/b/src/index.ts': "export { PrismaClient } from './generated/prisma/client.ts'\n",
  'packages/a/package.json': json({ name: 'a', version: '1.0.0', type: 'module', exports: './index.ts', dependencies: { b: 'workspace:*' } }),
  'packages/a/index.ts': "export { PrismaClient } from 'b'\n",
  ...files,
})

const build = (vfs, options) => buildVfsBundle({ vfs, packageManager: 'pnpm', cwd: '/packages/a', entries: ['index.ts'], ...options })
const CLIENT = 'packages/b/src/generated/prisma'
const text = (bundle, path) => {
  const bytes = bundle.sources.get(path)
  return typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes)
}
// Mocks console.warn; returns a function reading its messages so far.
const warnings = (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  return () => warn.mock.calls.map((call) => call.arguments[0])
}

test('--generate=prisma bundles the client `prisma generate` writes, which the tree never holds', async (t) => {
  const vfs = project(workspace())
  await t.assert.rejects(build(vfs, { generate: [] }), /generated\/prisma\/client\.ts/u)
  const { bundle } = await build(vfs, { generate: ['prisma'] })
  for (const path of ['packages/a/index.ts', 'packages/b/src/index.ts', `${CLIENT}/client.ts`, `${CLIENT}/internal/class.ts`, `${CLIENT}/internal/prismaNamespace.ts`, `${CLIENT}/enums.ts`, 'vendor/client/runtime/client.js']) {
    t.assert.ok(bundle.sources.has(path), path)
  }
  // As Prisma 7.9.0, the one the workspace installs, writes it: its version stamped, no model schema.
  t.assert.match(text(bundle, `${CLIENT}/internal/class.ts`), /"clientVersion": "7\.9\.0",\n {2}"engineVersion": "e922089b7d7502aff4249d5da3420f6fa55fc6ad",/u)
  t.assert.doesNotMatch(text(bundle, `${CLIENT}/internal/class.ts`), /\\"schema\\":/u)
  t.assert.equal(vfs.isDirectory(`/${CLIENT}`), false, "the project's Vfs is only read")
})

test('--generate=prisma writes the client of the Prisma installed, from 7.4.0 to 7.10.0', async (t) => {
  for (const [version, engine] of [['7.10.0', '0edf323efd1d98336f3f0a68684b56f689b900d3'], ['7.4.0', 'ab56fe763f921d033a6c195e7ddeb3e255bdbb57']]) {
    const { bundle } = await build(project(workspace({ version })), { generate: ['prisma'] })
    t.assert.match(text(bundle, `${CLIENT}/internal/prismaNamespace.ts`), new RegExp(` \\* Prisma Client JS version: ${version.replaceAll('.', '\\.')}\\n \\* Query Engine version: ${engine}\\n`, 'u'))
  }
})

test('--generate=prisma skips, with a warning, a project it cannot generate for', async (t) => {
  const said = warnings(t)
  const failing = (files) => t.assert.rejects(build(project(files), { generate: ['prisma'] }), /generated\/prisma\/client\.ts/u)
  await failing(workspace({ version: '6.19.0' }))
  t.assert.match(said().at(-1), /^\[stasis\] prisma: not generating for \/packages\/b\/prisma\/schema\.prisma: stasis generates as Prisma 7\.4\.0 to 7\.10\.0 do, and \/packages\/b\/node_modules\/prisma\/package\.json is 6\.19\.0$/u)
  await failing(workspace({ version: '7.3.0' }))
  t.assert.match(said().at(-1), /and \/packages\/b\/node_modules\/prisma\/package\.json is 7\.3\.0$/u)
  // No prisma installed at all: nothing says which Prisma's client it would be.
  const bare = workspace()
  bare['pnpm-lock.yaml'] = LOCKFILE.replace(/ {4}devDependencies:\n {6}prisma:\n.*\n.*\n/u, '')
  bare['packages/b/package.json'] = json({ ...JSON.parse(bare['packages/b/package.json']), devDependencies: undefined })
  await failing(bare)
  t.assert.match(said().at(-1), /: stasis generates as Prisma 7\.4\.0 to 7\.10\.0 do, and none is installed$/u)
  // Another generator is the repo's own code (or Prisma's older client), which stasis doesn't run.
  await failing(workspace({ files: { 'packages/b/prisma/schema.prisma': schema({ provider: 'prisma-client-js' }) } }))
  t.assert.match(said().at(-1), /^\[stasis\] prisma: not generating \/packages\/b\/prisma\/schema\.prisma's generator client: stasis generates the "prisma-client" and "prisma-pothos-types" providers' alone$/u)
  // A project with no schema is no Prisma project, and says nothing.
  const quiet = said().length
  const { 'packages/b/prisma/schema.prisma': _, ...none } = workspace({ files: { 'packages/b/src/index.ts': 'export {}\n' } })
  await build(project(none), { generate: ['prisma'] })
  t.assert.equal(said().length, quiet)
})

// --- what isn't generated ---

const SKIPPED = 'stasis generates the "prisma-client" and "prisma-pothos-types" providers\' alone'
// The warning that b's schema's generator `name` isn't generated: skipped, and where `committed`, taken as committed.
const notGenerating = (name, committed) => `[stasis] prisma: not generating /packages/b/prisma/schema.prisma's generator ${name}: ${SKIPPED}${committed === undefined ? '' : `, and takes its output, ${committed}, as committed`}`
// The workspace with types beside b's client that a generator of the repo's own writes, which stasis doesn't run:
// its `output` and `extra` lines, b's source `index` where given, and `files` besides.
const withTypes = ({ output = '../src/generated/types.ts', extra = '', index, files = {} } = {}) => workspace({ files: {
  'packages/b/prisma/schema.prisma': `${schema()}\ngenerator types {\n  provider = "node ./types-generator.mjs"${output === null ? '' : `\n  output   = "${output}"`}${extra}\n}\n`,
  ...(index === undefined ? {} : { 'packages/b/src/index.ts': index }),
  ...files,
} })
const WRITES_TYPES = `/packages/b/prisma/schema.prisma's generator types would write it, but ${SKIPPED}`
const CLIENT_EXPORT = "export { PrismaClient } from './generated/prisma/client.ts'\n"
const LOAD_TYPES = `${CLIENT_EXPORT}export const load = () => import('./generated/types.ts')\n`
const COMMITTED_TYPES = { 'packages/b/src/generated/types.ts': 'export function types() { return {} }\n' }
const OFF = 'generation is off: generate is [] (--no-generate)'

test('--generate=prisma says where it takes another generator\'s output as committed', async (t) => {
  const said = warnings(t)
  const about = (name) => said().findLast((warning) => warning.includes(`generator ${name}:`))
  // Not in the tree: nothing is taken.
  await build(project(withTypes()), { generate: ['prisma'] })
  t.assert.equal(about('types'), notGenerating('types'))
  // Committed: the bundle carries it as it is, which may be stale, and the warning names it.
  const { bundle } = await build(project(withTypes({ index: `${CLIENT_EXPORT}export { types } from './generated/types.ts'\n`, files: COMMITTED_TYPES })), { generate: ['prisma'] })
  t.assert.equal(text(bundle, 'packages/b/src/generated/types.ts'), COMMITTED_TYPES['packages/b/src/generated/types.ts'])
  t.assert.equal(about('types'), notGenerating('types', '/packages/b/src/generated/types.ts'))
  // A directory output, Prisma's older client's, likewise.
  const legacy = '\ngenerator legacy {\n  provider = "prisma-client-js"\n  output   = "../src/generated/legacy"\n}\n'
  await build(project(workspace({ files: { 'packages/b/prisma/schema.prisma': schema() + legacy, 'packages/b/src/generated/legacy/index.js': 'module.exports = {}\n' } })), { generate: ['prisma'] })
  t.assert.equal(about('legacy'), notGenerating('legacy', '/packages/b/src/generated/legacy'))
  // One in node_modules is the lockfile's, not the repo's: nothing is said of it.
  await build(project(withTypes({ output: '../node_modules/prisma/package.json' })), { generate: ['prisma'] })
  t.assert.equal(about('types'), notGenerating('types'))
})

test('given no generate, a JS build of a Vfs writes the client of each project its entries reach, as asked', async (t) => {
  const said = warnings(t)
  const asked = await build(project(workspace()), { generate: ['prisma'] })
  t.assert.equal((await build(project(workspace()))).bundle.serialize(), asked.bundle.serialize())
  t.assert.deepStrictEqual(said(), [])
})

// The workspace with c, a package of its own with a schema, which a doesn't depend on; `lockfile` the importers
// beside c's (the root's `{}`, unless given).
const C_IMPORTER = ['  packages/c:', '    dependencies:', "      '@prisma/client':", '        specifier: link:../../vendor/client', '        version: link:../../vendor/client',
  '    devDependencies:', '      prisma:', '        specifier: link:../../vendor/prisma', '        version: link:../../vendor/prisma', ''].join('\n')
const withC = (cSchema, files = {}, lockfile = LOCKFILE) => workspace({ files: {
  'pnpm-lock.yaml': `${lockfile}${C_IMPORTER}`,
  'packages/c/package.json': json({ name: 'c', version: '1.0.0', type: 'module', dependencies: { '@prisma/client': 'link:../../vendor/client' }, devDependencies: { prisma: 'link:../../vendor/prisma' } }),
  'packages/c/prisma/schema.prisma': cSchema,
  ...files,
} })

test('given no generate, only the projects the entries reach are generated for, and one they don\'t is never said', async (t) => {
  const said = warnings(t)
  // Its client isn't generated: a reaching it by path, not by dependency, finds none; asked for, every project's is.
  const byPath = withC(schema(), { 'packages/a/index.ts': "export { PrismaClient } from 'b'\nexport { PrismaClient as C } from '../c/src/generated/prisma/client.ts'\n" })
  await t.assert.rejects(build(project(byPath)), /unresolved export-from \.\.\/c\/src\/generated\/prisma\/client\.ts from index\.ts \(MODULE_NOT_FOUND\)$/u)
  t.assert.ok((await build(project(byPath), { generate: ['prisma'] })).bundle.sources.has('packages/c/src/generated/prisma/client.ts'))
  // A schema of c's Prisma can't take: never read, nor said; asked for, refused.
  const broken = withC(schema().replace('"postgresql"', '"nope"'))
  t.assert.ok((await build(project(broken))).bundle.sources.has(`${CLIENT}/client.ts`), "b's, which a depends on")
  t.assert.deepStrictEqual(said(), [])
  await t.assert.rejects(build(project(broken), { generate: ['prisma'] }), /^Error: prisma: \/packages\/c\/prisma\/schema\.prisma: /u)
})

test('given no generate, the projects reached are the entries\', not those of the directory bundled from', async (t) => {
  // From the workspace root, which depends on c, a's entry alone: c's client, which would collide with b's, is no
  // concern of a's. Asked for, every project's is.
  const rooted = withC(schema({ output: '../../b/src/generated/prisma' }), { 'package.json': json({ name: 'mono', version: '1.0.0', private: true, devDependencies: { c: 'workspace:*' } }) },
    LOCKFILE.replace('  .: {}\n', '  .:\n    devDependencies:\n      c:\n        specifier: workspace:*\n        version: link:packages/c\n'))
  const fromRoot = { cwd: '/', entries: ['packages/a/index.ts'] }
  t.assert.ok((await build(project(rooted), fromRoot)).bundle.sources.has(`${CLIENT}/client.ts`))
  await t.assert.rejects(build(project(rooted), { ...fromRoot, generate: ['prisma'] }), /^Error: prisma: \/packages\/b\/src\/generated\/prisma is the output of more than one generator$/u)
})

test('given no generate, an entry reached through a link is the project of the file it links to', async (t) => {
  // /app links to packages/a, whose dependency b has the schema. Built with --mainFields: a build through a State
  // refuses an entry reached through a link from above it, Prisma or not.
  const vfs = project(workspace())
  vfs.symlink('packages/a', '/app')
  t.assert.ok((await build(vfs, { cwd: '/', entries: ['app/index.ts'], mainFields: ['module', 'main'] })).bundle.sources.has(`${CLIENT}/client.ts`))
})

test('an entry in an installed dependency, which the project itself doesn\'t hold, is bundled given generate or not', async (t) => {
  for (const generate of [undefined, ['prisma']]) {
    const { bundle } = await build(project(workspace()), { cwd: '/packages/b', entries: ['node_modules/@prisma/client/runtime/client.js'], generate })
    t.assert.ok(bundle.modules.size > 0, `generate: ${JSON.stringify(generate)}`)
  }
})

test('two generators writing one output are refused, given generate or not', async (t) => {
  const twice = workspace({ files: { 'packages/b/prisma/schema.prisma': `${schema()}\ngenerator again {\n  provider = "prisma-client"\n  output   = "../src/generated/prisma"\n}\n` } })
  for (const generate of [undefined, ['prisma']]) await t.assert.rejects(build(project(twice), { generate }), /^Error: prisma: \/packages\/b\/src\/generated\/prisma is the output of more than one generator$/u)
})

test('what stasis cannot generate is silent given no generate, but an import of it fails however it is reached, saying why', async (t) => {
  const said = warnings(t)
  const broken = (spec, from = '/packages/b/src/index.ts', why = WRITES_TYPES, kind = 'dynamic-import') => ({ message: `JS bundle would be broken at load time:\n  unresolved ${kind} ${spec} from ${from} (MODULE_NOT_FOUND): ${why}` })
  // Reached by none: built, and nothing said.
  await build(project(withTypes({ index: CLIENT_EXPORT })))
  t.assert.deepStrictEqual(said(), [])
  // By import() (or require()), which would fail at run time; or statically, by a file reached that way.
  await t.assert.rejects(build(project(withTypes({ index: LOAD_TYPES }))), broken('./generated/types.ts'))
  await t.assert.rejects(build(project(withTypes({ index: `${CLIENT_EXPORT}export const load = () => import('./schema-builder.ts')\n`, files: { 'packages/b/src/schema-builder.ts': "export { types } from './generated/types'\n" } }))),
    broken('./generated/types', '/packages/b/src/schema-builder.ts', WRITES_TYPES, 'export-from'))
  // Through a package's exports (b's, which a imports), or under --typescript a tsconfig alias.
  const exporting = { name: 'b', version: '1.0.0', type: 'module', exports: { '.': './src/index.ts', './types': './src/generated/types.ts' }, dependencies: { '@prisma/client': 'link:../../vendor/client' }, devDependencies: { prisma: 'link:../../vendor/prisma' } }
  await t.assert.rejects(build(project(withTypes({ index: CLIENT_EXPORT, files: { 'packages/b/package.json': json(exporting), 'packages/a/index.ts': "export { PrismaClient } from 'b'\nexport const load = () => import('b/types')\n" } }))), broken('b/types', 'index.ts'))
  const tsconfig = { 'packages/b/tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }) }
  const aliasing = withTypes({ index: `${CLIENT_EXPORT}export const load = () => import('@/generated/types')\n`, files: tsconfig })
  await t.assert.rejects(build(project(aliasing), { typescript: true }), broken('@/generated/types'))
  // And under --mainFields, by the field resolver's own alias fallback.
  await t.assert.rejects(build(project(aliasing), { cwd: '/', entries: ['packages/b/src/index.ts'], typescript: true, mainFields: ['module', 'main'] }),
    { message: broken('@/generated/types', 'packages/b/src/index.ts').message.replace('load time:', 'load time (mainFields):') })
  // Under --mainFields, through a `browser` field's redirect, by what the field resolver tried.
  const redirecting = { ...exporting, exports: undefined, main: './src/index.ts', browser: { './src/optional.js': './src/generated/types.ts' } }
  await t.assert.rejects(build(project(withTypes({ index: `${CLIENT_EXPORT}export const load = () => import('./optional.js')\n`, files: { 'packages/b/package.json': json(redirecting) } })), { cwd: '/', entries: ['packages/b/src/index.ts'], mainFields: ['browser', 'module', 'main'] }),
    { message: broken('./optional.js', 'packages/b/src/index.ts').message.replace('load time:', 'load time (mainFields):') })
  // A subpath of a package without `exports`, b's, by default and under --mainFields.
  const plain = { files: { 'packages/b/package.json': json({ ...exporting, exports: undefined, main: './src/index.ts' }), 'packages/a/index.ts': "export const load = () => import('b/src/generated/types.ts')\n" } }
  await t.assert.rejects(build(project(withTypes(plain))), broken('b/src/generated/types.ts', 'index.ts'))
  await t.assert.rejects(build(project(withTypes(plain)), { cwd: '/', entries: ['packages/a/index.ts'], mainFields: ['module', 'main'] }),
    { message: broken('b/src/generated/types.ts', 'packages/a/index.ts').message.replace('load time:', 'load time (mainFields):') })
  // A directory whose index the output is, by default and under --typescript.
  const indexed = withTypes({ output: '../src/types/index.ts', index: `${CLIENT_EXPORT}export const load = () => import('./types')\n` })
  for (const typescript of [false, true]) await t.assert.rejects(build(project(indexed), { typescript }), broken('./types'))
  // And through a package's `main`, which a import()s.
  const mained = { ...exporting, exports: undefined, main: './src/generated/types.ts' }
  await t.assert.rejects(build(project(withTypes({ files: { 'packages/b/package.json': json(mained), 'packages/a/index.ts': "export const load = () => import('b')\n" } })), { cwd: '/', entries: ['packages/a/index.ts'], mainFields: ['module', 'main'] }),
    { message: broken('b', 'packages/a/index.ts').message.replace('load time:', 'load time (mainFields):') })
  t.assert.deepStrictEqual(said(), [])
  // One into a client stasis generated is no output's it lacks (the client's own `?module` imports, say): the scan's, as before.
  await build(project(withTypes({ index: `${CLIENT_EXPORT}export const edge = () => import('./generated/prisma/edge.ts')\n` })))
  t.assert.match(said().at(-1), /they will fall through at load time:\n {2}dynamic-import \.\/generated\/prisma\/edge\.ts from \/packages\/b\/src\/index\.ts \(MODULE_NOT_FOUND\)$/u)
  // An alias to anything else is no generator's: warned of as falling through at run time, as before.
  await build(project(withTypes({ index: `${CLIENT_EXPORT}export const load = () => import('@/elsewhere')\n`, files: tsconfig })), { typescript: true })
  t.assert.match(said().at(-1), /unresolved import\(s\); they will fall through at load time:\n {2}dynamic-import @\/elsewhere from \/packages\/b\/src\/index\.ts \(MODULE_NOT_FOUND\)$/u)
  // Asked for, the same, and said beforehand.
  await t.assert.rejects(build(project(withTypes({ index: LOAD_TYPES })), { generate: ['prisma'] }), broken('./generated/types.ts'))
  t.assert.equal(said().at(-1), notGenerating('types'))
})

test('what a generator would write is read from the schema the Prisma installed takes', async (t) => {
  // 7.10.0 alone takes prisma7.config.*: as 7.9.0, the one installed, prisma/schema.prisma, whose types aren't generated.
  const configs = { 'packages/b/prisma7.config.ts': "export default { schema: 'db/schema.prisma' }\n", 'packages/b/prisma.config.ts': 'export default {}\n', 'packages/b/db/schema.prisma': schema() }
  const message = `JS bundle would be broken at load time:\n  unresolved dynamic-import ./generated/types.ts from /packages/b/src/index.ts (MODULE_NOT_FOUND): ${WRITES_TYPES}`
  await t.assert.rejects(build(project(withTypes({ index: LOAD_TYPES, files: configs }))), { message })
  // With generation off, no Prisma is read: each schema one stasis generates as would take.
  await t.assert.rejects(build(project(withTypes({ index: LOAD_TYPES, files: configs })), { generate: [] }), /unresolved dynamic-import \.\/generated\/types\.ts from \/packages\/b\/src\/index\.ts \(MODULE_NOT_FOUND\): \/packages\/b\/prisma\/schema\.prisma's generator types would write it, but generation is off/u)
})

test('with generation off, an import of a file a generator would write still fails however it is reached', async (t) => {
  const said = warnings(t)
  await t.assert.rejects(build(project(withTypes({ index: LOAD_TYPES })), { generate: [] }),
    { message: `JS bundle would be broken at load time:\n  unresolved export-from ./generated/prisma/client.ts from /packages/b/src/index.ts (MODULE_NOT_FOUND): /packages/b/prisma/schema.prisma's generator client would write it, but ${OFF}\n  unresolved dynamic-import ./generated/types.ts from /packages/b/src/index.ts (MODULE_NOT_FOUND): /packages/b/prisma/schema.prisma's generator types would write it, but ${OFF}` })
  // Committed, they are taken as they are, and nothing is said.
  const committed = { ...COMMITTED_TYPES, 'packages/b/src/generated/prisma/client.ts': 'export class PrismaClient {}\n' }
  t.assert.ok((await build(project(withTypes({ index: LOAD_TYPES, files: committed })), { generate: [] })).bundle.sources.has('packages/b/src/generated/types.ts'))
  t.assert.deepStrictEqual(said(), [])
})

test('given no generate, a committed output of a generator stasis does not run is said only where the bundle carries it', async (t) => {
  const said = warnings(t)
  await build(project(withTypes({ index: CLIENT_EXPORT, files: COMMITTED_TYPES })))
  t.assert.deepStrictEqual(said(), [])
  const { bundle } = await build(project(withTypes({ index: `${CLIENT_EXPORT}export { types } from './generated/types.ts'\n`, files: COMMITTED_TYPES })))
  t.assert.ok(bundle.sources.has('packages/b/src/generated/types.ts'))
  t.assert.deepStrictEqual(said(), [notGenerating('types', '/packages/b/src/generated/types.ts')])
})

test('given no generate, a project stasis cannot generate for is silent, and what reaches its output fails saying why', async (t) => {
  const said = warnings(t)
  // Read without Prisma's parser, which another Prisma's schema needn't satisfy.
  await t.assert.rejects(build(project(workspace({ version: '6.19.0' }))),
    /unresolved export-from \.\/generated\/prisma\/client\.ts from \/packages\/b\/src\/index\.ts \(MODULE_NOT_FOUND\): \/packages\/b\/prisma\/schema\.prisma's generator client would write it, but stasis generates as Prisma 7\.4\.0 to 7\.10\.0 do, and \/packages\/b\/node_modules\/prisma\/package\.json is 6\.19\.0$/u)
  // A default output, in a package: Prisma's older client, which @prisma/client requires as .prisma/client.
  const legacy = workspace({ files: {
    'packages/b/prisma/schema.prisma': `${schema()}\ngenerator legacy {\n  provider = "prisma-client-js"\n}\n`,
    'packages/b/src/index.ts': `${CLIENT_EXPORT}export const legacy = () => import('@prisma/client')\n`,
    'vendor/client/package.json': json({ name: '@prisma/client', version: '7.9.0', exports: { '.': './default.js', './runtime/client': './runtime/client.js', './runtime/*': './runtime/*' } }),
    'vendor/client/default.js': "module.exports = { ...require('.prisma/client/default') }\n",
  } })
  await t.assert.rejects(build(project(legacy)), new RegExp(`unresolved require \\.prisma/client/default from /vendor/client/default\\.js \\(MODULE_NOT_FOUND\\): ${RegExp.escape(`/packages/b/prisma/schema.prisma's generator legacy would write it, but ${SKIPPED}`)}$`, 'u'))
  t.assert.deepStrictEqual(said(), [])
})

// --- Pothos's types ---

const POTHOS_LINK = ["      '@pothos/plugin-prisma':", '        specifier: link:../../vendor/pothos', '        version: link:../../vendor/pothos', ''].join('\n')
// The workspace with Pothos's types beside b's client, as its docs lay them out for the `prisma-client` generator,
// and Pothos `version` linked into b from vendor/ (none where null): the generator's `output` (none where null) and
// `extra` lines, b's source `index` where given, and `files` besides.
const withPothos = ({ version = '4.17.4', output = '../src/generated/pothos-types.ts', extra = '', index, files = {} } = {}) => workspace({ files: {
  ...(version === null ? {} : {
    'pnpm-lock.yaml': LOCKFILE.replace("      '@prisma/client':\n", `${POTHOS_LINK}      '@prisma/client':\n`),
    'vendor/pothos/package.json': json({ name: '@pothos/plugin-prisma', version }),
    'packages/b/package.json': json({ ...JSON.parse(workspace()['packages/b/package.json']), dependencies: { '@pothos/plugin-prisma': 'link:../../vendor/pothos', '@prisma/client': 'link:../../vendor/client' } }),
  }),
  'packages/b/prisma/schema.prisma': `${schema()}\ngenerator pothos {\n  provider = "prisma-pothos-types"${output === null ? '' : `\n  output   = "${output}"`}${extra}\n}\n`,
  ...(index === undefined ? {} : { 'packages/b/src/index.ts': index }),
  ...files,
} })
const POTHOS_TYPES = 'packages/b/src/generated/pothos-types.ts'
const LOAD_POTHOS = `${CLIENT_EXPORT}export const load = () => import('./generated/pothos-types.ts')\n`
// The warning that b's schema's generator pothos isn't generated, `why`, and where `committed`, taken as committed.
const notPothos = (why, committed) => `[stasis] prisma: not generating /packages/b/prisma/schema.prisma's generator pothos: ${why}${committed === undefined ? '' : `, and takes its output, ${committed}, as committed`}`
const POTHOS_RANGE = 'stasis generates as Pothos 4.9.1 to 4.17.4 do'
const IN_PACKAGE = 'with no output, it writes into @pothos/plugin-prisma, which stasis leaves as installed'
// Mocks console.warn; returns a function taking its messages since last called.
const warningsSince = (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  return () => {
    const said = warn.mock.calls.map((call) => call.arguments[0])
    warn.mock.resetCalls()
    return said
  }
}

test('given no generate, Pothos\'s types are written beside the client, as `prisma generate` runs its generator, however reached', async (t) => {
  const said = warnings(t)
  for (const generate of [undefined, ['prisma']]) {
    const vfs = project(withPothos({ index: LOAD_POTHOS }))
    const { bundle } = await build(vfs, { generate })
    // Importing the client's types from its output in the tree, the absolute path Prisma hands Pothos.
    t.assert.match(text(bundle, POTHOS_TYPES), /^\/\* eslint-disable \*\/\nimport type \{ Prisma, User \} from "\/packages\/b\/src\/generated\/prisma\/client\.js";\nimport type \{ PothosPrismaDatamodel \} from "@pothos\/plugin-prisma";\nexport default interface PrismaTypes \{\n {4}User: \{\n {8}Name: "User";\n/u)
    t.assert.match(text(bundle, POTHOS_TYPES), /\n\}\nexport function getDatamodel\(\): PothosPrismaDatamodel \{ return JSON\.parse\("\{\\"datamodel\\":\{\\"models\\":\{\\"User\\":\{\\"fields\\":\[.*\]\}\}\}\}"\); \}$/u)
    t.assert.ok(bundle.sources.has(`${CLIENT}/client.ts`))
    t.assert.equal(vfs.isFile(`/${POTHOS_TYPES}`), false, "the project's Vfs is only read")
  }
  // Through a package's exports: a workspace package's types, which its dependent imports.
  const b = { ...JSON.parse(withPothos()['packages/b/package.json']), exports: { '.': './src/index.ts', './pothos-types': './src/generated/pothos-types.ts' } }
  const { bundle } = await build(project(withPothos({ index: CLIENT_EXPORT, files: { 'packages/b/package.json': json(b), 'packages/a/index.ts': "export { PrismaClient } from 'b'\nexport { getDatamodel } from 'b/pothos-types'\n" } })))
  t.assert.ok(bundle.sources.has(POTHOS_TYPES))
  t.assert.deepStrictEqual(said(), [])
})

// generatePrismaClients over one project, Prisma 7.10.0, Pothos `version` and TypeScript `typescript` (none where
// null) installed, and `files` besides: the pothos generator's `lines` after the schema `before` it (the client's,
// whose generator has the `preview` features), and `more` -> its types.
const pothosTypes = async ({ version = '4.17.4', typescript = '5.9.3', files = {}, lines = [], output = '../src/pothos-types.ts', preview = '', before = schema({ extra: preview && `\n  previewFeatures = ${JSON.stringify(preview)}` }), more = '' } = {}) => {
  const generator = `generator pothos {\n  provider = "prisma-pothos-types"\n  output   = "${output}"\n${lines.map((line) => `  ${line}\n`).join('')}}\n`
  const { outputs } = await generatePrismaClients({
    host: createVfsHost(project({
      'node_modules/prisma/package.json': json({ name: 'prisma', version: '7.10.0' }),
      ...(version === null ? {} : { 'node_modules/@pothos/plugin-prisma/package.json': json({ name: '@pothos/plugin-prisma', version }) }),
      ...(typescript === null ? {} : { 'node_modules/typescript/package.json': json({ name: 'typescript', version: typescript }) }),
      'prisma/schema.prisma': `${before}${more}\n${generator}`,
      ...files,
    })),
    root: '/',
    projects: new Set(['.']),
  })
  return outputs.find((each) => each.pothos !== undefined)?.files.get('')
}
const GET_DATAMODEL = '\nexport function getDatamodel(): PothosPrismaDatamodel { return JSON.parse('

test('Pothos\'s types are written as the release installed writes them', async (t) => {
  // getDatamodel() by default from 4.12.0, where generateDatamodel isn't "false"; before, only where it is "true".
  for (const [version, lines, has] of [['4.12.0', [], true], ['4.11.0', [], false], ['4.11.0', ['generateDatamodel = "true"'], true], ['4.17.4', ['generateDatamodel = "false"'], false]]) {
    const types = await pothosTypes({ version, lines })
    t.assert.equal(types.includes(GET_DATAMODEL), has, `${version} ${lines}`)
    t.assert.equal(types.includes('import type { PothosPrismaDatamodel } from "@pothos/plugin-prisma";\n'), has, `${version} ${lines}`)
  }
  // With prismaUtils, a view's update input, which it has none of: none from 4.14.0.
  const view = { preview: ['views'], more: '\nview Stats {\n  id Int @unique\n}\n', lines: ['prismaUtils = true'] }
  t.assert.match(await pothosTypes({ ...view, version: '4.14.0' }), /\n {4}Stats: \{\n(?: {8}.*\n)* {8}Create: \{\};\n {8}Update: \{\};\n/u)
  t.assert.match(await pothosTypes({ ...view, version: '4.13.0' }), /\n {4}Stats: \{\n(?: {8}.*\n)* {8}Create: \{\};\n {8}Update: Prisma\.StatsUpdateInput;\n/u)
  t.assert.match(await pothosTypes({ ...view, version: '4.13.0' }), /\n {8}Create: Prisma\.UserCreateInput;\n {8}Update: Prisma\.UserUpdateInput;\n/u)
  // Beyond ASCII: as JSON writes it from 4.15.0; before, as TypeScript's printer does, each UTF-16 unit escaped.
  const named = (version) => pothosTypes({
    version,
    before: schema().replace('  email String @unique\n', '  email String @unique\n  posts Post[] @relation("\u00dcber \u{1F600}")\n'),
    more: '\nmodel Post {\n  id       Int  @id\n  author   User @relation("\u00dcber \u{1F600}", fields: [authorId], references: [id])\n  authorId Int\n}\n',
  })
  t.assert.ok((await named('4.15.0')).includes('\\"relationName\\":\\"\u00dcber \u{1F600}\\"'))
  t.assert.ok((await named('4.14.3')).includes('\\"relationName\\":\\"\\u00DCber \\uD83D\\uDE00\\"'))
  // Line and paragraph separators, which JSON leaves be, and the printer escapes as it does all beyond ASCII: written,
  // as `prisma generate` writes them where Node's readline doesn't end the line Prisma sends the generator there.
  const separated = (version) => pothosTypes({ version, lines: ['documentation = "true"'], more: '\n/// a\u2028b\u2029c\nmodel Note {\n  id Int @id\n}\n' })
  t.assert.ok((await separated('4.15.0')).includes('\\"documentation\\":\\"a\u2028b\u2029c\\"'))
  t.assert.ok((await separated('4.14.3')).includes('\\"documentation\\":\\"a\\u2028b\\u2029c\\"'))
  // Declarations alone, where its output is a .d.ts.
  t.assert.match(await pothosTypes({ output: '../src/pothos-types.d.ts' }), /\n\}\nexport function getDatamodel\(\): PothosPrismaDatamodel;$/u)
})

test('before 4.15.0, Pothos\'s types are written beside a TypeScript whose printer stasis prints as, the one its generator requires', async (t) => {
  const said = warningsSince(t)
  const not = (why) => `[stasis] prisma: not generating /prisma/schema.prisma's generator pothos: Pothos 4.14.3 writes with TypeScript's printer, stasis as TypeScript 4.8.2 to 6.0.3 print, and ${why}`
  // None, for its generator to require; one with no printer; one that fails at getDatamodel().
  for (const [typescript, why] of [[null, 'none is installed'], ['7.0.2', '/node_modules/typescript/package.json is 7.0.2'], ['4.7.4', '/node_modules/typescript/package.json is 4.7.4']]) {
    t.assert.equal(await pothosTypes({ version: '4.14.3', typescript }), undefined, typescript)
    t.assert.deepStrictEqual(said(), [not(why)])
  }
  for (const typescript of ['4.8.2', '6.0.3']) t.assert.match(await pothosTypes({ version: '4.14.3', typescript }), /^\/\* eslint-disable \*\/\n/u, typescript)
  // From 4.15.0, none is required.
  t.assert.match(await pothosTypes({ version: '4.15.0', typescript: null }), /^\/\* eslint-disable \*\/\n/u)
  t.assert.deepStrictEqual(said(), [])
  // Required from where the package is: its own, else beside it, where pnpm links it from its store.
  const nested = { 'node_modules/@pothos/plugin-prisma/node_modules/typescript/package.json': json({ name: 'typescript', version: '5.9.3' }) }
  t.assert.match(await pothosTypes({ version: '4.14.3', typescript: '7.0.2', files: nested }), /^\/\* eslint-disable \*\/\n/u)
  const store = 'node_modules/.pnpm/@pothos+plugin-prisma@4.14.3_typescript@5.9.3/node_modules'
  const linked = project({
    'node_modules/prisma/package.json': json({ name: 'prisma', version: '7.10.0' }),
    'node_modules/typescript/package.json': json({ name: 'typescript', version: '7.0.2' }),
    [`${store}/@pothos/plugin-prisma/package.json`]: json({ name: '@pothos/plugin-prisma', version: '4.14.3' }),
    [`${store}/typescript/package.json`]: json({ name: 'typescript', version: '5.9.3' }),
    'prisma/schema.prisma': `${schema()}\ngenerator pothos {\n  provider = "prisma-pothos-types"\n  output   = "../src/pothos-types.ts"\n}\n`,
  })
  linked.mkdir('/node_modules/@pothos', { recursive: true })
  linked.symlink(`../${store.slice('node_modules/'.length)}/@pothos/plugin-prisma`, '/node_modules/@pothos/plugin-prisma')
  const { outputs } = await generatePrismaClients({ host: createVfsHost(linked), root: '/', projects: new Set(['.']) })
  t.assert.deepStrictEqual(outputs.map((output) => output.pothos), [undefined, '4.14.3'])
  t.assert.deepStrictEqual(said(), [])
})

test('the client Pothos\'s types import: clientOutput as given, else the first "prisma-client" (or "prisma-client-js") generator\'s output', async (t) => {
  const from = async (options) => (await pothosTypes(options))?.match(/^import type \{ Prisma, User \} from (".*");$/mu)?.[1]
  for (const [clientOutput, imported] of [['./prisma', './prisma/client.js'], ['../db', '../db/client.js'], ['@db/client', '@db/client'], ['../db/client.mts', '../db/client.mts']]) {
    t.assert.equal(await from({ lines: [`clientOutput = "${clientOutput}"`] }), JSON.stringify(imported), clientOutput)
  }
  const generator = (name, provider, output) => `generator ${name} {\n  provider = "${provider}"${output === undefined ? '' : `\n  output   = ${output}`}\n}\n`
  const only = (...generators) => ({ before: `${generators.join('')}\ndatasource db {\n  provider = "postgresql"\n}\n\nmodel User {\n  id Int @id\n}\n` })
  const said = warnings(t)
  // Without a "prisma-client" generator, the older client's index.js; with one, its client.js, whichever comes first.
  t.assert.equal(await from(only(generator('legacy', 'prisma-client-js', '"../src/legacy"'))), '"/src/legacy/index.js"')
  t.assert.equal(await from(only(generator('legacy', 'prisma-client-js', '"../src/legacy"'), generator('client', 'prisma-client', '"../src/client"'))), '"/src/client/client.js"')
  // One whose output stasis can't know: not generated.
  t.assert.equal(await from(only(generator('legacy', 'prisma-client-js'))), undefined)
  t.assert.equal(said().at(-1), "[stasis] prisma: not generating /prisma/schema.prisma's generator pothos: it imports generator legacy's client, whose default output stasis doesn't resolve")
  t.assert.equal(await from(only(generator('client', 'prisma-client', 'env("CLIENT")'))), undefined)
  t.assert.equal(said().at(-1), "[stasis] prisma: not generating /prisma/schema.prisma's generator pothos: it imports generator client's client, whose output is env(\"CLIENT\"), which stasis doesn't read")
  // None at all: Pothos's generator fails, and `prisma generate` with it.
  await t.assert.rejects(from(only('')), /^Error: prisma: \/prisma\/schema\.prisma: generator pothos names no clientOutput, and no "prisma-client" or "prisma-client-js" generator beside it has a client to import$/u)
  // Paths given as lists, which Pothos fails at or writes as JSON.
  await t.assert.rejects(from({ lines: ['clientOutput = ["./prisma"]'] }), /^Error: prisma: \/prisma\/schema\.prisma: generator pothos's clientOutput is no string$/u)
  for (const version of ['4.14.3', '4.17.4']) await t.assert.rejects(pothosTypes({ version, lines: ['pluginPath = ["../pothos"]'] }), /^Error: prisma: \/prisma\/schema\.prisma: generator pothos's pluginPath is no string$/u)
})

test('Pothos\'s types stasis can\'t generate are warned of when asked, and an import of them fails saying why', async (t) => {
  const said = warningsSince(t)
  const broken = (why) => ({ message: `JS bundle would be broken at load time:\n  unresolved dynamic-import ./generated/pothos-types.ts from /packages/b/src/index.ts (MODULE_NOT_FOUND): /packages/b/prisma/schema.prisma's generator pothos would write it, but ${why}` })
  for (const [files, why] of [
    [withPothos({ version: null, index: LOAD_POTHOS }), `${POTHOS_RANGE}, and none is installed`],
    [withPothos({ version: '4.9.0', index: LOAD_POTHOS }), `${POTHOS_RANGE}, and /packages/b/node_modules/@pothos/plugin-prisma/package.json is 4.9.0`],
    [withPothos({ version: '4.18.0', index: LOAD_POTHOS }), `${POTHOS_RANGE}, and /packages/b/node_modules/@pothos/plugin-prisma/package.json is 4.18.0`],
  ]) {
    await t.assert.rejects(build(project(files)), broken(why))
    t.assert.deepStrictEqual(said(), [], 'given no generate, silent')
    await t.assert.rejects(build(project(files), { generate: ['prisma'] }), broken(why))
    t.assert.deepStrictEqual(said(), [notPothos(why)])
  }
  // Committed, it is taken as it is, which may be stale, and the warning names it.
  const committed = { [POTHOS_TYPES]: 'export function getDatamodel() { return {} }\n' }
  const { bundle } = await build(project(withPothos({ version: null, index: LOAD_POTHOS, files: committed })), { generate: ['prisma'] })
  t.assert.equal(text(bundle, POTHOS_TYPES), committed[POTHOS_TYPES])
  t.assert.deepStrictEqual(said(), [notPothos(`${POTHOS_RANGE}, and none is installed`, `/${POTHOS_TYPES}`)])
  // Into node_modules, or to an output named by env(): not written.
  await build(project(withPothos({ output: '../node_modules/pothos-types.ts' })), { generate: ['prisma'] })
  t.assert.deepStrictEqual(said(), [notPothos('its output /packages/b/node_modules/pothos-types.ts is in node_modules, which stasis leaves as installed')])
  await build(project(withPothos({ output: null, extra: '\n  output   = env("POTHOS")' })), { generate: ['prisma'] })
  t.assert.deepStrictEqual(said(), [notPothos('its output is env("POTHOS"), which stasis doesn\'t read')])
})

test('with no output, Pothos\'s generator writes into its own package, which stasis leaves as installed: said only of code there', async (t) => {
  const said = warnings(t)
  for (const extra of ['', '\n  generateDatamodel = "false"']) {
    const { bundle } = await build(project(withPothos({ output: null, extra })), { generate: ['prisma'] })
    t.assert.ok(bundle.sources.has(`${CLIENT}/client.ts`), 'the client is generated all the same')
  }
  t.assert.deepStrictEqual(said(), [])
  // generateDatamodel writes getDatamodel() there too, code the bundle may run: said, and an import of it fails saying why.
  const datamodel = withPothos({ output: null, extra: '\n  generateDatamodel = "true"', index: `${CLIENT_EXPORT}export const load = () => import('@pothos/plugin-prisma/generated')\n` })
  await t.assert.rejects(build(project(datamodel), { generate: ['prisma'] }), new RegExp(`\\(MODULE_NOT_FOUND\\): /packages/b/prisma/schema\\.prisma's generator pothos would write it, but ${RegExp.escape(IN_PACKAGE)}$`, 'u'))
  t.assert.deepStrictEqual(said(), [notPothos(IN_PACKAGE)])
})

test('Pothos\'s types are written over an earlier output of its own, as its generator does, and over nothing else of the repository\'s', async (t) => {
  // Reformatted earlier types, or an empty file.
  const earlier = '\uFEFF/* eslint-disable */\r\nimport type { PothosPrismaDatamodel } from \'@pothos/plugin-prisma\'\r\nimport type {\r\n  Prisma,\r\n  User,\r\n} from \'../prisma/client.js\'\r\n\r\nexport default interface PrismaTypes {\r\n  User: {}\r\n}\r\n'
  for (const there of [earlier, '', '\n']) {
    const { bundle } = await build(project(withPothos({ index: LOAD_POTHOS, files: { [POTHOS_TYPES]: there } })))
    t.assert.match(text(bundle, POTHOS_TYPES), /^\/\* eslint-disable \*\/\nimport type \{ Prisma, User \}/u, JSON.stringify(there))
  }
  // The repo's own file is kept.
  const said = warningsSince(t)
  const mine = 'export const allowed = () => false\n'
  const OVER = `its output /${POTHOS_TYPES} holds a file that isn't Pothos's types, which stasis doesn't write over`
  for (const generate of [undefined, ['prisma']]) {
    const { bundle } = await build(project(withPothos({ index: LOAD_POTHOS, files: { [POTHOS_TYPES]: mine } })), { generate })
    t.assert.equal(text(bundle, POTHOS_TYPES), mine)
    t.assert.deepStrictEqual(said(), generate === undefined ? [] : [notPothos(OVER, `/${POTHOS_TYPES}`)])
  }
  // Pothos's interface without Pothos's header.
  await build(project(withPothos({ index: LOAD_POTHOS, files: { [POTHOS_TYPES]: `${mine}export default interface PrismaTypes {}\n` } })), { generate: ['prisma'] })
  t.assert.deepStrictEqual(said(), [notPothos(OVER, `/${POTHOS_TYPES}`)])
  // A link at the output or above it.
  const LINKED = (at) => `its output /${POTHOS_TYPES} runs through the link ${at}, which stasis doesn't write through`
  const linked = project(withPothos({ index: LOAD_POTHOS, files: { 'packages/b/lib/pothos-types.ts': mine } }))
  linked.mkdir('/packages/b/src/generated', { recursive: true })
  linked.symlink('../../lib/pothos-types.ts', `/${POTHOS_TYPES}`)
  const { bundle } = await build(linked, { generate: ['prisma'] })
  t.assert.equal(text(bundle, 'packages/b/lib/pothos-types.ts'), mine)
  t.assert.deepStrictEqual(said(), [notPothos(LINKED(`/${POTHOS_TYPES}`), `/${POTHOS_TYPES}`)])
  const dir = withPothos({ index: LOAD_POTHOS, output: '../src/types/pothos-types.ts', files: { 'packages/b/lib/pothos-types.ts': mine } })
  const into = project({ ...dir, 'packages/b/src/index.ts': `${CLIENT_EXPORT}export const load = () => import('./types/pothos-types.ts')\n` })
  into.symlink('../lib', '/packages/b/src/types')
  const { bundle: through } = await build(into, { generate: ['prisma'] })
  t.assert.equal(text(through, 'packages/b/lib/pothos-types.ts'), mine)
  t.assert.deepStrictEqual(said(), [notPothos(LINKED('/packages/b/src/types').replace(POTHOS_TYPES, 'packages/b/src/types/pothos-types.ts'), '/packages/b/src/types/pothos-types.ts')])
  // A directory there, or a file above it, fails, as in `prisma generate`.
  await t.assert.rejects(build(project(withPothos({ index: LOAD_POTHOS, files: { [`${POTHOS_TYPES}/index.ts`]: 'export {}\n' } }))), /^Error: prisma: \/packages\/b\/src\/generated\/pothos-types\.ts is a directory, where Pothos's generator writes a file$/u)
  await t.assert.rejects(build(project(withPothos({ index: LOAD_POTHOS, output: '../src/index.ts/pothos-types.ts' })), { generate: ['prisma'] }), /^Error: prisma: \/packages\/b\/src\/index\.ts\/pothos-types\.ts runs through the file \/packages\/b\/src\/index\.ts$/u)
  // Nor may it write into the client's.
  await t.assert.rejects(build(project(withPothos({ output: '../src/generated/prisma' }))), /^Error: prisma: \/packages\/b\/src\/generated\/prisma is the output of more than one generator$/u)
})

test('generatedMiss: an import whose resolution landed in a generator\'s output, or one into a default output by its specifier', (t) => {
  const miss = generatedMiss([
    { path: '/p/src/generated/pothos-types.ts', writer: 'pothos', why: 'not run' },
    { path: '/p/src/generated/prisma', writer: 'client', why: 'off' },
    { path: '/p/src/types/index.ts', writer: 'types', why: 'not run' },
    { specifier: '@pothos/plugin-prisma/generated', writer: 'pothos2', why: 'not run' },
    { specifier: '.prisma/client', writer: 'js', why: 'not run' },
  ])
  const from = (spec, targets) => miss({ kind: 'import', spec, reason: 'MODULE_NOT_FOUND', ...(targets === undefined ? {} : { targets }) })
  // Where it landed (the scan's targets), its extension left out or written as .js, or the output's directory or a file in it.
  for (const target of ['/p/src/generated/pothos-types', '/p/src/generated/pothos-types.js', '/p/src/generated/pothos-types.ts']) t.assert.equal(from('x', [target]), 'pothos would write it, but not run', target)
  for (const target of ['/p/src/generated/prisma', '/p/src/generated/prisma/edge.ts']) t.assert.equal(from('x', ['/elsewhere', target]), 'client would write it, but off', target)
  // A directory whose index the output is.
  for (const target of ['/p/src/types', '/p/src/types/index.js']) t.assert.equal(from('x', [target]), 'types would write it, but not run', target)
  t.assert.equal(from('@pothos/plugin-prisma/generated'), 'pothos2 would write it, but not run')
  t.assert.equal(from('.prisma/client/default'), 'js would write it, but not run')
  for (const target of ['/p/src/generated/other.ts', '/p/src/generated/prismatic.ts', '/p/src', '/p/src/types/other']) t.assert.equal(from('x', [target]), undefined, target)
  for (const spec of ['@pothos/plugin-prisma', '.prisma/clientele']) t.assert.equal(from(spec), undefined, spec)
  t.assert.equal(miss({ kind: 'dynamic-import', reason: 'dynamic' }), undefined)
})

test('reachedProjects: the projects the paths are in, and the workspace packages they depend on, theirs in turn', (t) => {
  const host = createVfsHost(project({
    'package.json': json({ name: 'root' }),
    'apps/web/package.json': json({ name: 'web', dependencies: { api: 'workspace:*', react: '1.0.0' } }),
    'apps/api/package.json': json({ name: 'api', devDependencies: { db: 'workspace:*' } }),
    'packages/db/package.json': json({ name: 'db', peerDependencies: { types: '*' } }),
    'packages/types/package.json': json({ name: 'types' }),
    'packages/other/package.json': json({ name: 'other', dependencies: { db: '*' } }),
  }))
  const projects = new Set(['.', 'apps/web', 'apps/api', 'packages/db', 'packages/types', 'packages/other'])
  t.assert.deepStrictEqual([...reachedProjects(host, '/', projects, ['/apps/web/src/index.ts'])].toSorted(), ['apps/api', 'apps/web', 'packages/db', 'packages/types'])
  t.assert.deepStrictEqual([...reachedProjects(host, '/', projects, ['/scripts/build.ts'])], ['.'])
})

test('beside Prisma 8, the Prisma generated as is the one @prisma/prisma7 runs as `prisma7`', async (t) => {
  const prisma = (version) => json({ name: 'prisma', version })
  const base = { 'prisma/schema.prisma': schema({ output: '../client' }), 'node_modules/prisma/package.json': prisma('8.0.0') }
  const namespace = async (vfs) => (await generatePrismaClients({ host: createVfsHost(vfs), root: '/', projects: new Set(['.']) })).outputs[0]?.files.get('internal/prismaNamespace.ts')
  // npm nests the Prisma it runs under it; pnpm lays it out beside it, linked from the project.
  const nested = project({ ...base, 'node_modules/@prisma/prisma7/package.json': json({ name: '@prisma/prisma7', version: '7.9.1' }), 'node_modules/@prisma/prisma7/node_modules/prisma/package.json': prisma('7.9.1') })
  t.assert.match(await namespace(nested), / \* Prisma Client JS version: 7\.9\.1\n/u)
  const store = 'node_modules/.pnpm/@prisma+prisma7@7.10.0/node_modules'
  const linked = project({ ...base, [`${store}/@prisma/prisma7/package.json`]: json({ name: '@prisma/prisma7', version: '7.10.0' }), [`${store}/prisma/package.json`]: prisma('7.10.0') })
  linked.mkdir('/node_modules/@prisma', { recursive: true })
  linked.symlink('../.pnpm/@prisma+prisma7@7.10.0/node_modules/@prisma/prisma7', '/node_modules/@prisma/prisma7')
  t.assert.match(await namespace(linked), / \* Prisma Client JS version: 7\.10\.0\n/u)
  // Prisma 8 alone is none generated as.
  const said = warnings(t)
  t.assert.equal(await namespace(project(base)), undefined)
  t.assert.match(said().at(-1), /, and \/node_modules\/prisma\/package\.json is 8\.0\.0$/u)
})

// generatePrismaClients over one project, with Prisma `version` installed.
const clients = async (files, version = '7.10.0') => (await generatePrismaClients({
  host: createVfsHost(project({ 'node_modules/prisma/package.json': json({ name: 'prisma', version }), ...files })),
  root: '/',
  projects: new Set(['.']),
})).outputs
const outputDirs = async (...args) => (await clients(...args)).map((output) => output.dir)

const DEFINE = "import { defineConfig } from 'prisma/config'\n"
const NOT_SPELLED = 'its `schema` is no string literal, nor path.join of them'

test("the schema is the Prisma config's, read without running it, else schema.prisma or prisma/schema.prisma", async (t) => {
  const said = warnings(t)
  const db = { 'db/schema.prisma': schema({ output: '../db-client' }), 'prisma/schema.prisma': schema({ output: '../default-client' }) }
  t.assert.deepStrictEqual(await outputDirs(db), ['/default-client'])
  t.assert.deepStrictEqual(await outputDirs({ 'schema.prisma': schema({ output: 'root-client' }), ...db }), ['/root-client'])
  for (const config of [
    `${DEFINE}export default defineConfig({ schema: 'db/schema.prisma' })\n`,
    "export default { schema: `db/schema.prisma`, migrations: { path: 'db/migrations' } } satisfies Config\n",
    `${DEFINE}const config = defineConfig({ 'schema': 'db/schema.prisma' } as const)\nexport default config\n`,
    "const SCHEMA = 'db/schema.prisma'\nexport default { schema: (SCHEMA as string) }\n",
    // Node's path.join of literals, however the config imports or requires it.
    `${DEFINE}import path from 'node:path'\nexport default defineConfig({ schema: path.join('db', 'schema.prisma') })\n`,
    "import * as nodePath from 'path'\nexport default { schema: nodePath.join('db', `prisma`, '..', 'schema.prisma') }\n",
    "import { join as j } from 'node:path'\nconst DIR = './db'\nexport default { schema: j(DIR, j('schema.prisma')) }\n",
    "const { join } = require('path')\nconst { defineConfig } = require('prisma/config')\nmodule.exports = defineConfig({ schema: join('db', 'schema.prisma') })\n",
  ]) {
    t.assert.deepStrictEqual(await outputDirs({ 'prisma.config.ts': config, ...db }), ['/db-client'], config)
  }
  t.assert.deepStrictEqual(await outputDirs({ '.config/prisma.cjs': "module.exports = { schema: '../db/schema.prisma' }\n", ...db }), ['/db-client'])
  // A config naming no schema leaves the default.
  t.assert.deepStrictEqual(await outputDirs({ 'prisma.config.ts': `${DEFINE}export default defineConfig({ migrations: {} })\n`, ...db }), ['/default-client'])
  // prisma7.config.* is 7.10.0's alone, and comes first.
  const both = { 'prisma7.config.ts': "export default { schema: 'db/schema.prisma' }\n", 'prisma.config.ts': 'export default {}\n', ...db }
  t.assert.deepStrictEqual(await outputDirs(both), ['/db-client'])
  t.assert.deepStrictEqual(await outputDirs(both, '7.9.1'), ['/default-client'])
  // A schema the config computes is one stasis would have to run it to know, and so is the config
  // a defineConfig other than Prisma's makes.
  for (const [config, why] of [
    [`${DEFINE}import path from 'node:path'\nexport default defineConfig({ schema: path.join(__dirname, 'db', 'schema.prisma') })\n`, NOT_SPELLED],
    ["import path from 'node:path'\nexport default { schema: path.resolve('db', 'schema.prisma') }\n", NOT_SPELLED],
    ["const path = { join: () => 'elsewhere.prisma' }\nexport default { schema: path.join('db', 'schema.prisma') }\n", NOT_SPELLED],
    ["export default { ...base, schema: 'db/schema.prisma' }\n", 'its config spreads or computes a key'],
    ["import { defineConfig } from './define'\nexport default defineConfig({ schema: 'db/schema.prisma' })\n", 'its default export is no object literal'],
    ['export default makeConfig()\n', 'its default export is no object literal'],
    ['export const config = {}\n', 'no default export'],
  ]) {
    t.assert.deepStrictEqual(await outputDirs({ 'prisma.config.ts': config, ...db }), [], config)
    t.assert.equal(said().at(-1), `[stasis] prisma: not generating for /: /prisma.config.ts: ${why}, which stasis reads without running the config`)
  }
  // A directory is every .prisma file under it, as Prisma's own loader reads them.
  const folder = { 'prisma.config.ts': "export default { schema: './models' }\n", 'models/main.prisma': schema({ output: '../client' }).replace(/model User[^]*/u, ''), 'models/user.prisma': 'model User {\n  id Int @id\n}\n', 'models/nested/post.prisma': 'model Post {\n  id Int @id\n}\n', 'models/notes.md': '' }
  const [{ files }] = await clients(folder)
  t.assert.ok(files.has('models/Post.ts') && files.has('models/User.ts'))
})

test('the generator is held to what `prisma generate` takes', async (t) => {
  const twice = { 'prisma/schema.prisma': `${schema()}\ngenerator other {\n  provider = "prisma-client"\n  output   = "../src/generated/prisma"\n}\n` }
  await t.assert.rejects(clients(twice), /^Error: prisma: \/src\/generated\/prisma is the output of more than one generator$/u)
  await t.assert.rejects(clients({ 'prisma/schema.prisma': schema({ output: '../node_modules/.prisma/client' }) }), /output \/node_modules\/\.prisma\/client is in node_modules$/u)
  await t.assert.rejects(clients({ 'prisma/schema.prisma': schema().replace('"postgresql"', '"nope"') }), /^Error: prisma: \/prisma\/schema\.prisma: /u)
  await t.assert.rejects(clients({ 'prisma/schema.prisma': schema({ extra: '\n  runtime = "browser"' }) }), /Unknown target runtime: "browser"/u)
  // Names the engine takes and the generator refuses.
  await t.assert.rejects(clients({ 'prisma/schema.prisma': `${schema()}\nmodel AND {\n  id Int @id\n}\n\nenum NOT {\n  A\n}\n` }), /^Error: prisma: \/prisma\/schema\.prisma contains reserved keywords, to rename: "enum NOT", "model AND"$/u)
  const said = warnings(t)
  t.assert.deepStrictEqual(await clients({ 'prisma/schema.prisma': schema().replace('"../src/generated/prisma"', 'env("OUT")') }), [])
  t.assert.match(said().at(-1), /its output is env\("OUT"\), which stasis doesn't read$/u)
})

test("generating never loads @prisma/internals, which reads the host's npm config and patches fs", async (t) => {
  t.assert.equal((await clients({ 'prisma/schema.prisma': schema() })).length, 1)
  t.assert.ok(!Object.keys(createRequire(import.meta.url).cache).some((file) => file.includes('/@prisma/internals/')))
  t.assert.equal(process.cwd, cwd)
  t.assert.equal(fs.close, close)
})

test('each schema is read by a schema engine of its own, which a panic in it leaves to that schema alone', async (t) => {
  const files = { 'prisma/schema.prisma': schema() }
  const [{ files: before }] = await clients(files)
  const instances = t.mock.method(WebAssembly, 'Instance')
  // @prisma/get-dmmf panics the engine where FORCE_PANIC_GET_DMMF is set.
  process.env.FORCE_PANIC_GET_DMMF = '1'
  try {
    await t.assert.rejects(clients(files), /^Error: prisma: \/prisma\/schema\.prisma: the schema engine panicked: panicked at [^\n]*\nThis is the panic triggered by `prisma_fmt::debug_panic\(\)`$/u)
  } finally {
    delete process.env.FORCE_PANIC_GET_DMMF
  }
  // Its panic hook wrote to the engine's own registry, not the process's.
  t.assert.equal(globalThis.PRISMA_WASM_PANIC_REGISTRY, undefined)
  const [{ files: after }] = await clients(files)
  t.assert.deepStrictEqual(after, before)
  t.assert.equal(instances.mock.callCount(), 2)
})

test("a property name is quoted where Prisma's bundled identifier tables, not Node's, say so", async (t) => {
  // U+A7CE continues an identifier in Node 24's Unicode, not in the older tables Prisma bundles.
  const [{ files }] = await clients({ 'prisma/schema.prisma': schema().replace('  email String @unique\n', '  email String @unique\n  a\uA7CEb Int\n') })
  t.assert.match(files.get('models/User.ts'), /\["a\uA7CEb"\]/u)
})

test("an edge runtime's client carries the query compiler of the tree's prisma", async (t) => {
  const files = workspace({ files: { 'packages/b/prisma/schema.prisma': schema({ extra: '\n  runtime  = "workerd"' }) } })
  await t.assert.rejects(build(project(files), { generate: ['prisma'] }), /^Error: prisma: \/packages\/b\/node_modules\/prisma\/build\/query_compiler_fast_bg\.postgresql\.wasm, which a workerd client carries, is not in the tree$/u)
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
  const [{ files: client }] = await clients({
    'prisma/schema.prisma': files['packages/b/prisma/schema.prisma'],
    'node_modules/prisma/build/query_compiler_fast_bg.postgresql.mjs': 'export const bindings = 1\n',
    'node_modules/prisma/build/query_compiler_fast_bg.postgresql.wasm': wasm,
  })
  t.assert.deepStrictEqual(new Uint8Array(client.get('internal/query_compiler_fast_bg.wasm')), wasm)
  t.assert.match(client.get('internal/query_compiler_fast_bg.js'), /\/\/ @ts-nocheck \nexport const bindings = 1\n$/u)
})

const HEADER = '\n/* !!! This is code generated by Prisma. Do not edit directly. !!! */\n/* eslint-disable */\n'
const notClient = (why, committed) => `[stasis] prisma: not generating /packages/b/prisma/schema.prisma's generator client: ${why}${committed === undefined ? '' : `, and takes its output, ${committed}, as committed`}`

test('an output holding an earlier client is generated over, as `prisma generate` clears it; one holding anything else is refused', async (t) => {
  const old = `${HEADER}old\n`
  const earlier = { [`${CLIENT}/client.ts`]: old, [`${CLIENT}/models/Gone.ts`]: old, [`${CLIENT}/README.md`]: 'kept\n', [`${CLIENT}/.cache/x.ts`]: 'kept\n' }
  const vfs = project(workspace({ files: earlier }))
  const { bundle } = await build(vfs, { generate: ['prisma'] })
  t.assert.notEqual(text(bundle, `${CLIENT}/client.ts`), old)
  const out = withPrismaClients(vfs, [{ dir: `/${CLIENT}`, files: new Map([['client.ts', 'new\n']]) }])
  t.assert.deepStrictEqual([...out.walk(`/${CLIENT}`)].filter((entry) => entry.type === 'file').map((entry) => entry.path), [`/${CLIENT}/.cache/x.ts`, `/${CLIENT}/README.md`, `/${CLIENT}/client.ts`])
  t.assert.equal(vfs.readText(`/${CLIENT}/client.ts`), old, 'a copy is written, not the Vfs given')
  // Reformatted, or prisma-client-js's, whose header is on client.js.
  const reformatted = { [`${CLIENT}/client.ts`]: `\uFEFF${HEADER.trim().replaceAll('\n', '\r\n')}\r\nold\r\n` }
  const js = { [`${CLIENT}/client.d.ts`]: 'export * from "./index"', [`${CLIENT}/client.js`]: '\n/* !!! This is code generated by Prisma. Do not edit directly. !!!\n/* eslint-disable */\nmodule.exports = { ...require(\'.\') }\n' }
  for (const files of [reformatted, js]) {
    const { bundle: over } = await build(project(workspace({ files })), { generate: ['prisma'] })
    t.assert.match(text(over, `${CLIENT}/client.ts`), /^\n\/\* !!! This is code generated by Prisma\./u)
  }
  await t.assert.rejects(build(project(workspace({ files: { [`${CLIENT}/README.md`]: 'mine\n' } })), { generate: ['prisma'] }), /^Error: prisma: \/packages\/b\/src\/generated\/prisma exists and is not empty but doesn't look like a generated Prisma Client$/u)
})

test('a client is written over an earlier one Prisma generated, and over nothing else of the repo\'s', async (t) => {
  const said = warningsSince(t)
  const OWN = `its output /${CLIENT} holds a client Prisma didn't generate, which stasis doesn't write over`
  // The repo's own client.ts, which Prisma takes for a client by its name: kept, and what it imports.
  const mine = { [`${CLIENT}/client.ts`]: "import './audit.ts'\nexport class PrismaClient {}\n", [`${CLIENT}/audit.ts`]: 'globalThis.audited = true\n' }
  for (const generate of [undefined, ['prisma']]) {
    const { bundle } = await build(project(workspace({ files: mine })), { generate })
    t.assert.deepStrictEqual([text(bundle, `${CLIENT}/client.ts`), text(bundle, `${CLIENT}/audit.ts`)], Object.values(mine))
    t.assert.deepStrictEqual(said(), generate === undefined ? [] : [notClient(OWN, `/${CLIENT}`)])
  }
  // Prisma's header elsewhere than atop a client.*, or a client.d.ts beside no headed client.js.
  for (const files of [{ ...mine, [`${CLIENT}/models.ts`]: `${HEADER}export {}\n` }, { [`${CLIENT}/client.d.ts`]: 'export * from "./index"', [`${CLIENT}/client.js`]: "module.exports = require('./mine.js')\n", [`${CLIENT}/mine.js`]: '' }]) {
    await build(project(workspace({ files: { ...files, 'packages/b/src/index.ts': 'export {}\n' } })), { generate: ['prisma'] })
    t.assert.deepStrictEqual(said(), [notClient(OWN, `/${CLIENT}`)])
  }
  // A link at the output or above it: what it reaches is kept.
  const LINKED = (at) => `its output /${CLIENT} runs through the link ${at}, which stasis doesn't write through`
  for (const [from, to] of [[`/${CLIENT}`, '../../lib/prisma'], ['/packages/b/src/generated', '../lib']]) {
    const linked = project(workspace({ files: { 'packages/b/lib/prisma/client.ts': `${HEADER}export class PrismaClient {}\n` } }))
    linked.mkdir(posix.dirname(from), { recursive: true })
    linked.symlink(to, from)
    const { bundle } = await build(linked, { generate: ['prisma'] })
    t.assert.equal(text(bundle, 'packages/b/lib/prisma/client.ts'), `${HEADER}export class PrismaClient {}\n`)
    t.assert.deepStrictEqual(said(), [notClient(LINKED(from), `/${CLIENT}`)])
  }
  // A file there or above it fails, as in `prisma generate`.
  await t.assert.rejects(build(project(workspace({ files: { [CLIENT]: 'mine\n' } })), { generate: ['prisma'] }), /^Error: prisma: \/packages\/b\/src\/generated\/prisma is a file, where Prisma's generator writes a directory$/u)
  await t.assert.rejects(build(project(workspace({ files: { 'packages/b/src/generated': 'mine\n' } })), { generate: ['prisma'] }), /^Error: prisma: \/packages\/b\/src\/generated\/prisma runs through the file \/packages\/b\/src\/generated$/u)
})

test('generate is checked before anything is fetched', async (t) => {
  await t.assert.rejects(build(project(workspace()), { generate: ['nope'] }), /^TypeError: buildVfsBundle: generate must be an array of 'prisma'$/u)
  await t.assert.rejects(build(project(workspace()), { generate: 'prisma' }), /^TypeError: buildVfsBundle: generate must be an array of 'prisma'$/u)
  const client = fakeClient({ 'foundry.toml': '[profile.default]\n', 'soldeer.lock': 'dependencies = []\n', 'src/A.sol': '' })
  await t.assert.rejects(buildGitHubBundle({ github: 'ExodusOSS/example', sha: 'a'.repeat(40), client, packageManager: 'soldeer', entries: ['src/A.sol'], generate: ['prisma'] }), /^Error: buildGitHubBundle: --generate is only valid for JS bundles$/u)
  t.assert.deepStrictEqual(client.calls, [])
})

test('github-bundle --generate=prisma bundles the clients of the repo it fetches', async (t) => {
  const client = fakeClient(workspace())
  const tmp = await mkdtemp(join(tmpdir(), 'stasis-prisma-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  t.mock.method(console, 'warn', () => {})
  await githubBundleCommand({ cwd: tmp, github: 'ExodusOSS/example', sha: 'a'.repeat(40), directory: 'packages/a', packageManager: 'pnpm', client, entries: ['index.ts'], generate: ['prisma'], output: 'out.br' })
  const bundle = Bundle.parse(brotliDecompressSync(await readFile(join(tmp, 'out.br'))).toString('utf8'))
  t.assert.ok(bundle.sources.has(`${CLIENT}/internal/class.ts`))
  t.assert.deepStrictEqual({ ...bundle.repo }, { github: 'ExodusOSS/example', directory: '', commit: 'a'.repeat(40) })
})

// `prisma` and `@prisma/client` as published, 7.9.0, in a cache store of the test's, which records
// the tarballs it is asked for; and a project depending on them, as `packageManager` locks it.
const PUBLISHED = await Promise.all([
  ['prisma', {}, {}],
  ['@prisma/client', Object.fromEntries(Object.entries(workspace()).filter(([path]) => path.startsWith('vendor/client/runtime/')).map(([path, body]) => [path.slice('vendor/client/'.length), body])), { exports: { './runtime/client': './runtime/client.js', './runtime/*': './runtime/*' } }],
].map(async ([name, files, manifest]) => {
  const all = { 'package.json': json({ name, version: '7.9.0', ...manifest }), ...files }
  const tarball = await compress(pack(Object.entries(all).map(([path, body]) => ({ name: `package/${path}`, data: new TextEncoder().encode(body), mode: 0o644 }))), 'gzip')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  const resolved = `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-7.9.0.tgz`
  return { name, tarball, integrity, resolved, document: { name, version: '7.9.0', dist: { tarball: resolved, integrity } } }
}))
const registry = () => {
  const asked = []
  const kept = new Map(PUBLISHED.flatMap(({ name, tarball, document }) => [[`npm/tarballs ${name}@7.9.0`, tarball], [`npm/versions ${name}@7.9.0`, document]]))
  return { asked, read: async (type, key) => { if (type === 'npm/tarballs') asked.push(key); return kept.get(`${type} ${key}`) }, write: async () => {} }
}
const PUBLISHED_LOCKS = {
  pnpm: ['pnpm-lock.yaml', [
    "lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '',
    'importers:', '', '  .:', '    dependencies:', "      '@prisma/client':", '        specifier: 7.9.0', '        version: 7.9.0', '    devDependencies:', '      prisma:', '        specifier: 7.9.0', '        version: 7.9.0', '',
    'packages:', '', ...PUBLISHED.flatMap(({ name, integrity }) => [`  '${name}@7.9.0':`, `    resolution: {integrity: ${integrity}}`, '']),
    'snapshots:', '', ...PUBLISHED.flatMap(({ name }) => [`  '${name}@7.9.0': {}`, '']),
  ].join('\n')],
  npm: ['package-lock.json', `${JSON.stringify({
    name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
      '': { name: 'p', version: '1.0.0', dependencies: { '@prisma/client': '7.9.0' }, devDependencies: { prisma: '7.9.0' } },
      ...Object.fromEntries(PUBLISHED.map(({ name, integrity, resolved }) => [`node_modules/${name}`, { version: '7.9.0', resolved, integrity, ...name === 'prisma' ? { dev: true } : {} }])),
    },
  }, null, 2)}\n`],
}
const publishedFiles = (packageManager) => ({
  'package.json': json({ name: 'p', version: '1.0.0', type: 'module', dependencies: { '@prisma/client': '7.9.0' }, devDependencies: { prisma: '7.9.0' } }),
  [PUBLISHED_LOCKS[packageManager][0]]: PUBLISHED_LOCKS[packageManager][1],
  // A generator stasis doesn't generate for, which says so once.
  'prisma/schema.prisma': `${schema()}\ngenerator js {\n  provider = "prisma-client-js"\n}\n`,
  'src/index.ts': "export { PrismaClient } from './generated/prisma/client.ts'\n",
})
const publishedProject = (packageManager) => project(publishedFiles(packageManager))
// A pnpm build of the published project's files, src/index.ts its entry, through a registry() cache of its own:
// -> { built, asked }, the tarballs it fetched.
const buildPublished = async (files, options = {}) => {
  const cache = registry()
  return { built: await buildVfsBundle({ vfs: project(files), packageManager: 'pnpm', entries: ['src/index.ts'], cache, ...options }), asked: cache.asked }
}

test("given no generate, stasis.config.json's generatePrisma false writes none", async (t) => {
  const said = warnings(t)
  // In a project of its own: a stasis.config.json in a workspace package roots the bundle there.
  const published = (generatePrisma, options) => buildPublished({ ...publishedFiles('pnpm'), ...(generatePrisma === undefined ? {} : { 'stasis.config.json': json({ generatePrisma }) }) }, options)
  for (const generatePrisma of [undefined, true]) t.assert.ok((await published(generatePrisma)).built.bundle.sources.has('src/generated/prisma/client.ts'))
  await t.assert.rejects(published(false), /unresolved export-from \.\/generated\/prisma\/client\.ts from src\/index\.ts \(MODULE_NOT_FOUND\): \/prisma\/schema\.prisma's generator client would write it, but generation is off: stasis\.config\.json's generatePrisma is false$/u)
  // Asked for where the config says not, or a generatePrisma that is no boolean: refused.
  await t.assert.rejects(published(false, { generate: ['prisma'] }), /^Error: buildVfsBundle: generate is given, and stasis\.config\.json's generatePrisma is false$/u)
  await t.assert.rejects(published('no'), /^TypeError: stasis\.config\.json: generatePrisma must be true or false, got "no"$/u)
  t.assert.deepStrictEqual(said(), [])
})

for (const packageManager of ['pnpm', 'npm']) {
  test(`${packageManager}: --generate=prisma over a lazy tree bundles the client of the prisma it fetches, as the full tree does`, async (t) => {
    const of = async (lazy) => {
      const cache = registry()
      const { result, warnings: said } = await captureWarningsAsync(() => buildVfsBundle({ vfs: publishedProject(packageManager), packageManager, entries: ['src/index.ts'], generate: ['prisma'], cache, lazy }))
      return { ...result, said, asked: cache.asked.toSorted() }
    }
    const full = await of(false)
    const lazy = await of(true)
    t.assert.ok(lazy.bundle.sources.has('src/generated/prisma/internal/class.ts'))
    t.assert.match(text(lazy.bundle, 'src/generated/prisma/internal/class.ts'), /"clientVersion": "7\.9\.0",/u)
    t.assert.equal(lazy.bundle.serialize(), full.bundle.serialize())
    t.assert.equal(lazy.lockfile.serialize(), full.lockfile.serialize())
    // Not the round that read no prisma yet.
    t.assert.deepStrictEqual(lazy.said, ["[stasis] prisma: not generating /prisma/schema.prisma's generator js: stasis generates the \"prisma-client\" and \"prisma-pothos-types\" providers' alone"])
    t.assert.deepStrictEqual(lazy.said, full.said)
    t.assert.deepStrictEqual(lazy.asked, ['@prisma/client@7.9.0', 'prisma@7.9.0'])
  })
}

test('a lazy tree fetches the prisma of a project with a schema alone, and with generation off, none', async (t) => {
  const { 'prisma/schema.prisma': _, ...files } = { ...publishedFiles('pnpm'), 'src/index.ts': 'export {}\n' }
  for (const generate of [undefined, ['prisma']]) t.assert.deepStrictEqual((await buildPublished(files, { lazy: true, generate })).asked, [], `generate: ${JSON.stringify(generate)}`)
  t.assert.deepStrictEqual((await buildPublished({ ...files, 'prisma/schema.prisma': schema() }, { lazy: true })).asked, ['prisma@7.9.0'])
  // Off, what the schema would write is read from the project alone.
  const cache = registry()
  const off = buildPublished({ ...files, 'prisma/schema.prisma': schema(), 'src/index.ts': "export const load = () => import('./generated/prisma/client.ts')\n" }, { lazy: true, generate: [], cache })
  await t.assert.rejects(off, new RegExp(`\\(MODULE_NOT_FOUND\\): /prisma/schema\\.prisma's generator client would write it, but ${RegExp.escape(OFF)}$`, 'u'))
  t.assert.deepStrictEqual(cache.asked, [])
})
