import { test } from 'node:test'
import { join } from 'node:path'

import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { buildGitHubBundle, buildVfsBundle } from '../stasis/src/vfs-bundle.js'
import { writeProject } from './fixture-archive.helper.js'
import { fakeClient } from './vfs-bundle-github.helper.js'
import { json, lockfile, vfsOf } from './vfs.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// drizzle-orm cut down to its migrators: node-postgres' reads the migrationsFolder, expo-sqlite's takes imports.
const drizzle = (dir) => ({
  [`${dir}/package.json`]: json({
    name: 'drizzle-orm',
    version: '0.45.4',
    type: 'module',
    exports: {
      './node-postgres/migrator': { import: './node-postgres/migrator.js', require: './node-postgres/migrator.cjs' },
      './expo-sqlite/migrator': './expo-sqlite/migrator.js',
    },
  }),
  [`${dir}/migrator.js`]: 'export const readMigrationFiles = (config) => config.migrationsFolder\n',
  [`${dir}/migrator.cjs`]: 'exports.readMigrationFiles = (config) => config.migrationsFolder\n',
  [`${dir}/node-postgres/migrator.js`]: "import { readMigrationFiles } from '../migrator.js'\nexport const migrate = (config) => readMigrationFiles({ migrationsFolder: config.migrationsFolder })\n",
  [`${dir}/node-postgres/migrator.cjs`]: "exports.migrate = require('../migrator.cjs').readMigrationFiles\n",
  [`${dir}/expo-sqlite/migrator.js`]: 'export const migrate = () => {}\n',
})

// The snapshot is drizzle-kit's alone, and the journal no longer names 0002.
const journalled = (dir) => ({
  [`${dir}/meta/_journal.json`]: json({ entries: [{ tag: '0000_init' }, { tag: '0001_more' }] }),
  [`${dir}/meta/0000_snapshot.json`]: '{}',
  [`${dir}/0000_init.sql`]: 'CREATE TABLE a (id integer);\n',
  [`${dir}/0001_more.sql`]: 'CREATE TABLE b (id integer);\n',
  [`${dir}/0002_dropped.sql`]: 'DROP TABLE b;\n',
})
const JOURNALLED = ['0000_init.sql', '0001_more.sql', 'meta/_journal.json']

const app = (entry, { name = 'src/index.js', files = {}, migrations = journalled('drizzle') } = {}) => ({
  'package.json': json({ name: 'app', version: '1.0.0', type: 'module' }),
  ...drizzle('node_modules/drizzle-orm'),
  ...migrations,
  [name]: entry,
  ...files,
})

const MIGRATE = "import { migrate } from 'drizzle-orm/node-postgres/migrator'\n"
const migrating = (folder, imports = "import { join } from 'node:path'\n") => `${imports}${MIGRATE}migrate({ migrationsFolder: ${folder} })\n`

const under = (files, dir) => [...files].filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(dir.length + 1)).toSorted()

const built = async (dir, entry, { name = 'src/index.js', files, migrations, ...options } = {}) => {
  writeProject(dir, app(entry, { name, files, migrations }))
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildBundle({ cwd: dir, entries: [name], ...options }))
  return { bundle, warnings, carried: (sub) => under(bundle.sources.keys(), sub) }
}

test('stasis bundle carries the drizzle journal and the SQL it names', withTmp(async (t, tmp) => {
  const { bundle, warnings, carried } = await built(tmp, migrating("join(import.meta.dirname, '..', 'drizzle')"))
  t.assert.deepStrictEqual(warnings, [])
  t.assert.deepStrictEqual(carried('drizzle'), JOURNALLED)
  t.assert.equal(bundle.formats.get('drizzle/meta/_journal.json'), 'json')
  t.assert.equal(bundle.formats.get('drizzle/0000_init.sql'), 'resource')
}))

test('stasis bundle carries drizzle 1.0 migration folders', withTmp(async (t, tmp) => {
  const migrations = { 'drizzle/1_init/migration.sql': 'CREATE TABLE a (id integer);\n', 'drizzle/1_init/snapshot.json': '{}' }
  const { warnings, carried } = await built(tmp, migrating("'./drizzle'", ''), { migrations })
  t.assert.deepStrictEqual(warnings, [])
  t.assert.deepStrictEqual(carried('drizzle'), ['1_init/migration.sql'])
}))

test('stasis bundle follows the ways a migrationsFolder is spelled', withTmp(async (t, tmp) => {
  const CJS = "const path = require('node:path')\nconst { migrate } = require('drizzle-orm/node-postgres/migrator')\n"
  const spellings = [
    [migrating("path.resolve(import.meta.dirname, '..', 'drizzle')", "import * as path from 'node:path'\n")],
    [migrating("fileURLToPath(new URL('../drizzle', import.meta.url))", "import { fileURLToPath } from 'node:url'\n")],
    [`${MIGRATE}const migrationsFolder = new URL('../drizzle', import.meta.url).pathname\nmigrate({ migrationsFolder })\n`],
    [migrating('`${process.cwd()}/drizzle`', '')],
    [migrating("join(import.meta.dirname, '../drizzle') as string"), 'src/index.ts'],
    [`import { join } from 'node:path'\n${MIGRATE}const migrationsFolder = join(import.meta.dirname, '../drizzle')\nmigrate({ migrationsFolder })\n`],
    [`${CJS}migrate({ migrationsFolder: path.join(__dirname, '..', 'drizzle') })\n`, 'src/index.cjs'],
    [`${CJS}migrate({ migrationsFolder: __dirname + '/../drizzle' })\n`, 'src/index.cjs'],
  ]
  for (const [i, [entry, name]] of spellings.entries()) {
    // eslint-disable-next-line no-await-in-loop -- one build at a time, its warnings its own
    const { warnings, carried } = await built(join(tmp, String(i)), entry, { name })
    t.assert.deepStrictEqual([warnings, carried('drizzle')], [[], JOURNALLED], entry)
  }
}))

test('stasis bundle takes a relative migrationsFolder from the package that sets it', withTmp(async (t, tmp) => {
  // A workspace package imported by path, and an installed one.
  for (const [i, [dir, spec]] of [['packages/shared', '../packages/shared/src/db.js'], ['node_modules/shared', 'shared/src/db.js']].entries()) {
    const files = {
      [`${dir}/package.json`]: json({ name: 'shared', version: '1.0.0', type: 'module' }),
      [`${dir}/src/db.js`]: `${MIGRATE}export const migrateAll = () => migrate({ migrationsFolder: './drizzle' })\n`,
      ...journalled(`${dir}/drizzle`),
    }
    // eslint-disable-next-line no-await-in-loop -- one build at a time, its warnings its own
    const { warnings, carried } = await built(join(tmp, String(i)), `import { migrateAll } from '${spec}'\nmigrateAll()\n`, { files, migrations: {} })
    t.assert.deepStrictEqual([warnings, carried(`${dir}/drizzle`)], [[], JOURNALLED], dir)
  }
}))

test('stasis bundle warns where it can\'t tell what drizzle reads', withTmp(async (t, tmp) => {
  const cases = [
    [migrating('process.env.MIGRATIONS', ''), "src/index.js sets its migrationsFolder by an expression stasis can't follow: add the migrations to stasis.config.json's extra"],
    // The parameter shadows the const.
    [`${MIGRATE}const folder = './drizzle'\nexport const run = (folder) => migrate({ migrationsFolder: folder })\n`, "src/index.js sets its migrationsFolder by an expression stasis can't follow: add the migrations to stasis.config.json's extra"],
    [`${MIGRATE}migrate(JSON.parse(process.argv[2]))\n`, "no bundled file sets the migrationsFolder its migrator reads: add the migrations to stasis.config.json's extra"],
    [migrating("'./migrations'", ''), 'migrations, the migrationsFolder src/index.js sets, holds no migrations'],
    [migrating("'../elsewhere'", ''), 'not carried, outside the project root: ../elsewhere/meta/_journal.json, ../elsewhere/0000_init.sql, ../elsewhere/0001_more.sql'],
  ]
  writeProject(tmp, journalled('elsewhere'))
  for (const [i, [entry, warning]] of cases.entries()) {
    // eslint-disable-next-line no-await-in-loop -- one build at a time, its warnings its own
    const { warnings, carried } = await built(join(tmp, String(i)), entry)
    t.assert.deepStrictEqual([warnings, carried('drizzle')], [[`[stasis] drizzle-orm: ${warning}`], []])
  }
}))

test('stasis bundle carries nothing where no drizzle migrator that reads is bundled', withTmp(async (t, tmp) => {
  const expo = await built(join(tmp, 'expo'), "import { migrate } from 'drizzle-orm/expo-sqlite/migrator'\nmigrate({ migrationsFolder: './drizzle' })\n")
  const files = { 'node_modules/other/package.json': json({ name: 'other', version: '1.0.0', type: 'module' }), 'node_modules/other/migrator.js': 'export const run = () => {}\n' }
  const other = await built(join(tmp, 'other'), "import { run } from 'other/migrator.js'\nrun({ migrationsFolder: './drizzle' })\n", { files })
  for (const { warnings, carried } of [expo, other]) t.assert.deepStrictEqual([warnings, carried('drizzle')], [[], []])
}))

test('stasis bundle --mainFields carries them', withTmp(async (t, tmp) => {
  const { warnings, carried } = await built(tmp, migrating("'./drizzle'", ''), { mainFields: ['module', 'main'] })
  t.assert.deepStrictEqual([warnings, carried('drizzle')], [[], JOURNALLED])
}))

// A pnpm workspace whose shared package runs the migrations it holds, drizzle-orm linked in so nothing is fetched.
const workspace = {
  'package.json': json({ name: 'root', private: true }),
  'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  'pnpm-lock.yaml': lockfile('.', 'packages/api', 'packages/drizzle-orm', 'packages/shared')
    .replace('  packages/api: {}\n', '  packages/api:\n    dependencies:\n      shared:\n        specifier: workspace:*\n        version: link:../shared\n')
    .replace('  packages/shared: {}\n', '  packages/shared:\n    dependencies:\n      drizzle-orm:\n        specifier: workspace:*\n        version: link:../drizzle-orm\n'),
  ...drizzle('packages/drizzle-orm'),
  'packages/api/package.json': json({ name: 'api', version: '1.0.0', type: 'module', dependencies: { shared: 'workspace:*' } }),
  'packages/api/src/server.js': "import { migrateAll } from 'shared'\nmigrateAll()\n",
  'packages/shared/package.json': json({ name: 'shared', version: '1.0.0', type: 'module', exports: './src/index.js', dependencies: { 'drizzle-orm': 'workspace:*' } }),
  'packages/shared/src/index.js': `${MIGRATE}export const migrateAll = () => migrate({ migrationsFolder: './drizzle' })\n`,
  ...journalled('packages/shared/drizzle'),
}
const entries = ['packages/api/src/server.js']

test('buildVfsBundle and buildGitHubBundle carry them', async (t) => {
  for (const lazy of [true, false]) {
    // eslint-disable-next-line no-await-in-loop -- one build at a time, its warnings its own
    const { result: { bundle }, warnings } = await captureWarningsAsync(() => buildVfsBundle({ vfs: vfsOf(workspace), entries, packageManager: 'pnpm', lazy }))
    t.assert.deepStrictEqual([warnings, under(bundle.sources.keys(), 'packages/shared/drizzle')], [[], JOURNALLED], `lazy: ${lazy}`)
  }
  const github = { github: 'ExodusOSS/example', sha: 'a'.repeat(40), packageManager: 'pnpm', client: fakeClient(workspace), entries }
  const { result: { bundle, lockfile: lock }, warnings } = await captureWarningsAsync(() => buildGitHubBundle(github))
  t.assert.deepStrictEqual([warnings, under(bundle.sources.keys(), 'packages/shared/drizzle')], [[], JOURNALLED])
  t.assert.deepStrictEqual(under(Object.keys(lock.modules.get('packages/shared').files), 'drizzle'), JOURNALLED)
})
