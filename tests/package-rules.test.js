import { test } from 'node:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { Lockfile } from '@exodus/stasis-core/lockfile'
import { buildBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { buildGitHubBundle, buildVfsBundle } from '../stasis/src/vfs-bundle.js'
import { fakeClient, json, lockfile, vfsOf } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// package-rules.js: the files a package reads at runtime by a path no import spells, carried where the graph reaches
// the module of it that reads them, by `stasis bundle`, buildVfsBundle and `stasis github-bundle` alike. drizzle-orm's
// migrator reads the migrations drizzle-kit generates from the `migrationsFolder` the app gives migrate().

// drizzle-orm as published, cut down to what the rule reads: its migrator (ESM and CommonJS), a dialect's that calls
// it, and expo-sqlite's, which takes the migrations as imports and calls nothing that reads.
const drizzle = (dir) => ({
  [`${dir}/package.json`]: json({
    name: 'drizzle-orm',
    version: '0.45.4',
    type: 'module',
    exports: {
      './migrator': { import: './migrator.js', require: './migrator.cjs' },
      './node-postgres/migrator': { import: './node-postgres/migrator.js', require: './node-postgres/migrator.cjs' },
      './expo-sqlite/migrator': './expo-sqlite/migrator.js',
    },
  }),
  [`${dir}/migrator.js`]: "import fs from 'node:fs'\nexport function readMigrationFiles({ migrationsFolder }) {\n  return fs.readFileSync(`${migrationsFolder}/meta/_journal.json`)\n}\n",
  [`${dir}/migrator.cjs`]: "const fs = require('node:fs')\nexports.readMigrationFiles = ({ migrationsFolder }) => fs.readFileSync(`${migrationsFolder}/meta/_journal.json`)\n",
  [`${dir}/node-postgres/migrator.js`]: "import { readMigrationFiles } from '../migrator.js'\nexport async function migrate(db, config) {\n  return readMigrationFiles(config)\n}\n",
  [`${dir}/node-postgres/migrator.cjs`]: "const { readMigrationFiles } = require('../migrator.cjs')\nexports.migrate = async (db, config) => readMigrationFiles(config)\n",
  [`${dir}/expo-sqlite/migrator.js`]: 'export async function migrate(db, { journal, migrations }) {\n  return [journal, migrations]\n}\n',
})

const journal = (...tags) => json({ version: '7', dialect: 'postgresql', entries: tags.map((tag, idx) => ({ idx, version: '7', when: 1_700_000_000_000 + idx, tag, breakpoints: true })) })

// What drizzle-kit generate writes before 1.0: the journal, a snapshot per migration (drizzle-kit's alone), the SQL.
const journalled = (dir) => ({
  [`${dir}/meta/_journal.json`]: journal('0000_init', '0001_more'),
  [`${dir}/meta/0000_snapshot.json`]: json({ id: '0' }),
  [`${dir}/meta/0001_snapshot.json`]: json({ id: '1' }),
  [`${dir}/0000_init.sql`]: 'CREATE TABLE "a" ("id" integer);\n',
  [`${dir}/0001_more.sql`]: 'CREATE TABLE "b" ("id" integer);\n--> statement-breakpoint\nCREATE TABLE "c" ("id" integer);\n',
  // An earlier migration's, which the journal no longer names: never read.
  [`${dir}/0002_dropped.sql`]: 'DROP TABLE "b";\n',
})
const JOURNALLED = (dir) => [`${dir}/0000_init.sql`, `${dir}/0001_more.sql`, `${dir}/meta/_journal.json`]

// And from 1.0: a folder per migration, its SQL beside its snapshot, and no journal.
const foldered = (dir) => ({
  [`${dir}/20250101000000_init/migration.sql`]: 'CREATE TABLE "a" ("id" integer);\n',
  [`${dir}/20250101000000_init/snapshot.json`]: json({ id: '0' }),
  [`${dir}/20250202000000_more/migration.sql`]: 'CREATE TABLE "b" ("id" integer);\n',
  [`${dir}/20250202000000_more/snapshot.json`]: json({ id: '1' }),
})
const FOLDERED = (dir) => [`${dir}/20250101000000_init/migration.sql`, `${dir}/20250202000000_more/migration.sql`]

const writeTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
}

// An app with drizzle-orm installed and its migrations in drizzle/, whose entry is `entry`.
const app = (entry, files = {}, { name = 'src/index.js', migrations = journalled('drizzle') } = {}) => ({
  'package.json': json({ name: 'app', version: '1.0.0', type: 'module' }),
  ...drizzle('node_modules/drizzle-orm'),
  ...migrations,
  [name]: entry,
  ...files,
})

const MIGRATE = "import { migrate } from 'drizzle-orm/node-postgres/migrator'\n"
const migrating = (folder, imports = "import { join } from 'node:path'\n") => `${imports}${MIGRATE}await migrate({}, { migrationsFolder: ${folder} })\n`

// The files the bundle carries under `dir`, sorted, and what it warned.
const built = async (tmp, files, options = {}) => {
  writeTree(tmp, files)
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildBundle({ cwd: tmp, entries: [options.entry ?? 'src/index.js'], ...options, entry: undefined }))
  return { bundle, warnings, under: (dir) => [...bundle.sources.keys()].filter((file) => file.startsWith(`${dir}/`)).toSorted() }
}

test('stasis bundle carries what drizzle-orm\'s migrator reads: the journal and the SQL files it names', withTmp(async (t, tmp) => {
  const { bundle, warnings, under } = await built(tmp, app(migrating("join(import.meta.dirname, '..', 'drizzle')")))
  t.assert.deepStrictEqual(warnings, [])
  // Not the snapshots, which drizzle-kit alone reads, nor a file the journal doesn't name.
  t.assert.deepStrictEqual(under('drizzle'), JOURNALLED('drizzle'))
  // The journal as JSON, as `stasis run --fs` records a read .json; the SQL as resources, with no --resources entry.
  t.assert.equal(bundle.formats.get('drizzle/meta/_journal.json'), 'json')
  t.assert.equal(bundle.formats.get('drizzle/0000_init.sql'), 'resource')
  t.assert.equal(bundle.sources.get('drizzle/0001_more.sql'), readFileSync(join(tmp, 'drizzle/0001_more.sql'), 'utf8'))
  // The app's, as the graph is; no edge reaches them.
  t.assert.ok(JOURNALLED('drizzle').every((file) => bundle.reason.bundle.includes(file)))
  t.assert.ok([...bundle.imports.values()].every((byParent) => [...byParent.values()].every((specs) => [...specs.values()].every((to) => !String(to).startsWith('drizzle/')))))
}))

test('stasis bundle carries the per-migration folders drizzle-orm 1.0 reads, its snapshots left out', withTmp(async (t, tmp) => {
  const { warnings, under } = await built(tmp, app(migrating("join(import.meta.dirname, '../drizzle')"), {}, { migrations: foldered('drizzle') }))
  t.assert.deepStrictEqual(warnings, [])
  t.assert.deepStrictEqual(under('drizzle'), FOLDERED('drizzle'))
}))

test('stasis bundle follows the ways a migrationsFolder is spelled', withTmp(async (t, tmp) => {
  const spellings = {
    'path.resolve() of import.meta.dirname': ["path.resolve(import.meta.dirname, '..', 'drizzle')", "import * as path from 'node:path'\n"],
    'fileURLToPath() of a URL': ["fileURLToPath(new URL('../drizzle', import.meta.url))", "import { fileURLToPath } from 'node:url'\n"],
    "a URL's pathname": ["new URL('../drizzle/', import.meta.url).pathname", ''],
    'a path from the cwd': ["'./drizzle'", ''],
    'a template of process.cwd()': ['`${process.cwd()}/drizzle`', ''],
    'path.join() of process.cwd()': ["join(process.cwd(), 'drizzle')", "import { join } from 'path'\n"],
    'a TypeScript assertion': ["join(import.meta.dirname, '../drizzle') as string", "import { join } from 'node:path'\n", 'src/index.ts'],
  }
  for (const [what, [folder, imports, name = 'src/index.js']] of Object.entries(spellings)) {
    rmSync(join(tmp, 'src'), { recursive: true, force: true })
    // eslint-disable-next-line no-await-in-loop -- one project directory, rewritten for each
    const { warnings, under } = await built(tmp, app(migrating(folder, imports), {}, { name }), { entry: name })
    t.assert.deepStrictEqual(warnings, [], what)
    t.assert.deepStrictEqual(under('drizzle'), JOURNALLED('drizzle'), what)
  }
  // A const the object takes by its name, as a shorthand property.
  rmSync(join(tmp, 'src'), { recursive: true, force: true })
  const named = await built(tmp, app(`import { join } from 'node:path'\n${MIGRATE}const migrationsFolder = join(import.meta.dirname, '..', 'drizzle')\nawait migrate({}, { migrationsFolder })\n`))
  t.assert.deepStrictEqual(named.under('drizzle'), JOURNALLED('drizzle'))
  // CommonJS, through __dirname and a destructured require, in a template or by `+`.
  for (const folder of ["path.join(__dirname, '../drizzle')", '`${__dirname}/../drizzle`', "resolve(__dirname + '/..', 'drizzle')"]) {
    rmSync(join(tmp, 'src'), { recursive: true, force: true })
    const source = `const path = require('node:path')\nconst { resolve } = require('path')\nconst { migrate } = require('drizzle-orm/node-postgres/migrator')\nmigrate({}, { migrationsFolder: ${folder} })\n`
    // eslint-disable-next-line no-await-in-loop -- one project directory, rewritten for each
    const cjs = await built(tmp, app(source, {}, { name: 'src/index.cjs' }), { entry: 'src/index.cjs' })
    t.assert.deepStrictEqual(cjs.warnings, [], folder)
    t.assert.deepStrictEqual(cjs.under('drizzle'), JOURNALLED('drizzle'), folder)
  }
}))

test('stasis bundle takes a relative migrationsFolder from the directory of the package that sets it', withTmp(async (t, tmp) => {
  // A workspace package's scripts run in its directory, as `pnpm --filter shared migrate` runs them.
  const { warnings, under } = await built(tmp, app("import { migrateAll } from '../packages/shared/src/db.js'\nawait migrateAll()\n", {
    'packages/shared/package.json': json({ name: 'shared', version: '1.0.0', type: 'module' }),
    'packages/shared/src/db.js': `${MIGRATE}export const migrateAll = () => migrate({}, { migrationsFolder: './drizzle' })\n`,
    ...journalled('packages/shared/drizzle'),
  }, { migrations: {} }))
  t.assert.deepStrictEqual(warnings, [])
  t.assert.deepStrictEqual(under('packages/shared/drizzle'), JOURNALLED('packages/shared/drizzle'))
}))

test('stasis bundle warns where it can\'t tell what drizzle-orm\'s migrator reads', withTmp(async (t, tmp) => {
  // Only the run knows it.
  const dynamic = await built(join(tmp, 'dynamic'), app(migrating('process.env.MIGRATIONS ?? "./drizzle"', '')))
  t.assert.deepStrictEqual(dynamic.under('drizzle'), [])
  t.assert.deepStrictEqual(dynamic.warnings, ["[stasis] drizzle-orm: src/index.js sets its migrationsFolder by an expression stasis can't follow: add the migrations to stasis.config.json's extra"])
  // Nothing of the bundle sets one: the config comes from elsewhere.
  const unset = await built(join(tmp, 'unset'), app(`${MIGRATE}await migrate({}, JSON.parse(process.argv[2]))\n`))
  t.assert.deepStrictEqual(unset.under('drizzle'), [])
  t.assert.deepStrictEqual(unset.warnings, ["[stasis] drizzle-orm: node_modules/drizzle-orm/migrator.js reads the migrations from a migrationsFolder no file of the bundle sets: add them to stasis.config.json's extra"])
  // A folder holding none.
  const empty = await built(join(tmp, 'empty'), app(migrating("'./migrations'", '')))
  t.assert.deepStrictEqual(empty.warnings, ['[stasis] drizzle-orm: migrations, the migrationsFolder src/index.js sets, holds no migrations (meta/_journal.json, nor any <name>/migration.sql)'])
  // A journal naming a migration that is missing, which migrate() would fail on: the rest carried.
  const { 'drizzle/0001_more.sql': _, ...rest } = journalled('drizzle')
  const missing = await built(join(tmp, 'missing'), app(migrating("join(import.meta.dirname, '../drizzle')"), {}, { migrations: rest }))
  t.assert.deepStrictEqual(missing.under('drizzle'), ['drizzle/0000_init.sql', 'drizzle/meta/_journal.json'])
  t.assert.deepStrictEqual(missing.warnings, ['[stasis] drizzle-orm: drizzle/meta/_journal.json names 0001_more, but drizzle/0001_more.sql is missing'])
}))

test('stasis bundle carries no migrations from outside the project root, and says so', withTmp(async (t, tmp) => {
  const root = join(tmp, 'app')
  writeTree(tmp, journalled('elsewhere'))
  const { under, warnings } = await built(root, app(migrating("join(import.meta.dirname, '../../elsewhere')"), {}, { migrations: {} }))
  t.assert.deepStrictEqual(under('..'), [])
  t.assert.deepStrictEqual(warnings, ['[stasis] drizzle-orm: not carried, outside the project root: ../elsewhere/meta/_journal.json, ../elsewhere/0000_init.sql, ../elsewhere/0001_more.sql'])
}))

test('stasis bundle carries nothing where the graph never reaches drizzle-orm\'s migrator', withTmp(async (t, tmp) => {
  // Expo's takes the migrations as imports, which the graph follows.
  const expo = await built(tmp, app("import { migrate } from 'drizzle-orm/expo-sqlite/migrator'\nawait migrate({}, { journal: {}, migrations: {}, migrationsFolder: './drizzle' })\n"))
  t.assert.deepStrictEqual(expo.warnings, [])
  t.assert.deepStrictEqual(expo.under('drizzle'), [])
  // A migrator.js of another package, though it is named so.
  rmSync(join(tmp, 'src'), { recursive: true, force: true })
  const other = await built(tmp, app("import { run } from 'other/migrator.js'\nrun({ migrationsFolder: './drizzle' })\n", {
    'node_modules/other/package.json': json({ name: 'other', version: '1.0.0', type: 'module' }),
    'node_modules/other/migrator.js': 'export const run = () => {}\n',
  }))
  t.assert.deepStrictEqual(other.warnings, [])
  t.assert.deepStrictEqual(other.under('drizzle'), [])
}))

test('stasis bundle --mainFields carries them as Node resolution does', withTmp(async (t, tmp) => {
  const { warnings, under } = await built(tmp, app(migrating("join(import.meta.dirname, '../drizzle')")), { mainFields: ['module', 'main'] })
  t.assert.deepStrictEqual(warnings, [])
  t.assert.deepStrictEqual(under('drizzle'), JOURNALLED('drizzle'))
}))

test('stasis bundle --lockfile attests them beside the bundle', withTmp(async (t, tmp) => {
  writeTree(tmp, app(migrating("join(import.meta.dirname, '../drizzle')")))
  await captureWarningsAsync(() => bundleCommand({ cwd: tmp, entries: ['src/index.js'], lockfile: 'stasis.lock.json' }))
  const lock = Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(Object.keys(lock.modules.get('.').files).filter((file) => file.startsWith('drizzle/')).toSorted(), JOURNALLED('drizzle'))
}))

// A pnpm workspace: an api whose shared package runs the migrations it holds, with drizzle-orm linked in as a
// workspace package of its own, so nothing is fetched.
const workspace = (folder) => ({
  'package.json': json({ name: 'root', version: '1.0.0', private: true }),
  'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  'pnpm-lock.yaml': lockfile('.', 'packages/api', 'packages/drizzle-orm', 'packages/shared')
    .replace('  packages/api: {}\n', '  packages/api:\n    dependencies:\n      shared:\n        specifier: workspace:*\n        version: link:../shared\n')
    .replace('  packages/shared: {}\n', '  packages/shared:\n    dependencies:\n      drizzle-orm:\n        specifier: workspace:*\n        version: link:../drizzle-orm\n'),
  ...drizzle('packages/drizzle-orm'),
  'packages/api/package.json': json({ name: 'api', version: '1.0.0', type: 'module', dependencies: { shared: 'workspace:*' } }),
  'packages/api/src/server.js': "import { migrateAll } from 'shared'\nawait migrateAll()\n",
  'packages/shared/package.json': json({ name: 'shared', version: '1.0.0', type: 'module', exports: './src/index.js', dependencies: { 'drizzle-orm': 'workspace:*' } }),
  'packages/shared/src/index.js': `import { join } from 'node:path'\n${MIGRATE}export const migrateAll = () => migrate({}, { migrationsFolder: ${folder} })\n`,
  'packages/shared/drizzle.config.ts': "export default { dialect: 'postgresql', out: './drizzle' }\n",
  ...journalled('packages/shared/drizzle'),
})

test('buildVfsBundle carries them, lazy or not', async (t) => {
  for (const folder of ["join(import.meta.dirname, '../drizzle')", "'./drizzle'"]) {
    for (const lazy of [true, false]) {
      // eslint-disable-next-line no-await-in-loop -- one build at a time, its warnings its own
      const { result: { bundle }, warnings } = await captureWarningsAsync(() => buildVfsBundle({ vfs: vfsOf(workspace(folder)), entries: ['packages/api/src/server.js'], packageManager: 'pnpm', lazy }))
      const label = `${folder}, lazy: ${lazy}`
      t.assert.deepStrictEqual(warnings, [], label)
      t.assert.deepStrictEqual([...bundle.sources.keys()].filter((file) => file.startsWith('packages/shared/drizzle')).toSorted(), JOURNALLED('packages/shared/drizzle'), label)
    }
  }
})

test('buildGitHubBundle carries them', async (t) => {
  const client = fakeClient(workspace("join(import.meta.dirname, '../drizzle')"))
  const { result: { bundle, lockfile: lock }, warnings } = await captureWarningsAsync(() => buildGitHubBundle({ github: 'ExodusOSS/example', sha: 'a'.repeat(40), packageManager: 'pnpm', client, entries: ['packages/api/src/server.js'] }))
  t.assert.deepStrictEqual(warnings, [])
  t.assert.deepStrictEqual([...bundle.sources.keys()].filter((file) => file.startsWith('packages/shared/drizzle')).toSorted(), JOURNALLED('packages/shared/drizzle'))
  t.assert.deepStrictEqual(Object.keys(lock.modules.get('packages/shared').files).filter((file) => file.startsWith('drizzle/')).toSorted(), JOURNALLED('drizzle'))
})
