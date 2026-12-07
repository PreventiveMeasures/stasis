import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

import { Vfs } from '../stasis/src/vfs-bundle.js'
import { POTHOS_VERSIONS, PRISMA_VERSIONS, TYPESCRIPT_VERSIONS, pothosPrints } from '../stasis/src/vfs-bundle/prisma.js'

// The corpus stasis's Pothos types are checked against, byte for byte: each Pothos's own `prisma-pothos-types`
// output beside a Prisma's `prisma generate` (fixtures/pothos-generate.json.br, from pothos-generate-truth.manual.js),
// the case's directory left out of the client's path it imports.
// A case: { files, outputs (the types' paths, in its generators' order), skipped (the generators stasis doesn't
// run, which it says so of), fails (where `prisma generate` is expected to, what stasis refuses it with) },
// `prisma generate` run at its root.

const CLIENT = 'generator client {\n  provider = "prisma-client"\n  output   = "../src/generated/prisma"\nPREVIEW}\n'
const client = (preview = '') => CLIENT.replace('PREVIEW', preview && `  previewFeatures = ${JSON.stringify(preview)}\n`)
const pothos = (lines = [], output = '../src/generated/pothos-types.ts', name = 'pothos') => `\ngenerator ${name} {\n  provider = "prisma-pothos-types"\n  output   = "${output}"\n${lines.map((line) => `  ${line}\n`).join('')}}\n`
const ds = (provider, more = '') => `\ndatasource db {\n  provider = "${provider}"\n${more}}\n`
const LEGACY = '\ngenerator legacy {\n  provider = "prisma-client-js"\n  output   = "../src/generated/legacy"\n}\n'

// Relations of each kind, a self-relation, compound and named keys, and names and docs beyond ASCII, which
// TypeScript's printer, Pothos's before 4.15.0, escapes.
const RICH = `
/// A person: "quoted", back\\slash, ünï ✓ \u{1F600}
model User {
  id        Int      @id @default(autoincrement())
  /// Their address,\tand ünï
  email     String   @unique
  name      String?
  role      Role     @default(USER)
  posts     Post[]   @relation("Authorship ✓")
  profile   Profile?
  managerId Int?
  manager   User?    @relation("Reports", fields: [managerId], references: [id])
  reports   User[]   @relation("Reports")
  meta      Json?
  updatedAt DateTime @updatedAt

  @@unique([name, role], name: "nameRole")
}

model Post {
  id       String @id @default(uuid())
  title    String
  author   User   @relation("Authorship ✓", fields: [authorId], references: [id])
  authorId Int
  tags     Tag[]
}

model Profile {
  userId Int    @id
  user   User   @relation(fields: [userId], references: [id])
  bio    String
}

model Tag {
  name  String @id
  posts Post[]
}

model Membership {
  userId Int
  teamId Int

  @@id([userId, teamId], name: "member")
}

enum Role {
  USER
  ADMIN
}
`

// A view: no create or update input.
const VIEW = '\nview Stats {\n  userId Int @unique\n  posts  Int\n}\n'

const MYSQL = `
model Article {
  id    Int    @id @default(autoincrement())
  title String @db.VarChar(255)
  body  String @db.Text

  @@fulltext([title, body])
}
`

const MONGO = `
type Address {
  street String
  city   String
}

model Customer {
  id      String   @id @default(auto()) @map("_id") @db.ObjectId
  name    String
  address Address?
  orders  Order[]
}

model Order {
  id         String   @id @default(auto()) @map("_id") @db.ObjectId
  customerId String   @db.ObjectId
  customer   Customer @relation(fields: [customerId], references: [id])
}
`

// Keys unnamed, a one-to-one on a compound key, an implicit many-to-many self-relation, lists and the scalars JSON
// lacks, and what Prisma leaves out of the client: an ignored model and field, and a type it doesn't support.
const KEYS = `
model Account {
  provider   String
  externalId String
  tags       String[]
  data       Bytes?
  balance    Decimal  @default(0)
  big        BigInt?
  at         DateTime @default(now())
  secret     String?  @ignore
  location   Unsupported("point")?
  session    Session?

  @@id([provider, externalId])
  @@unique([provider, at])
  @@map("accounts")
}

model Session {
  id         Int     @id @map("session_id")
  provider   String
  externalId String
  account    Account @relation(fields: [provider, externalId], references: [provider, externalId], onDelete: Cascade)

  @@unique([provider, externalId])
}

model Person {
  id       Int      @id
  friends  Person[] @relation("Friends")
  friendOf Person[] @relation("Friends")
}

model Legacy {
  id Int @id

  @@ignore
}
`

// Documentation of characters TypeScript's printer escapes as JSON doesn't: control characters, and NUL before a
// digit and not; and DEL, NEL and a BOM, which neither escapes as ASCII.
const CONTROL = `
/// bell \x07, nul \x00, nul-digit \x001, del \x7f, next \u0085, bom \ufeff
model Odd {
  /// vertical \x0b, feed \x0c, escape \x1b
  id Int @id
}
`

const SQLITE = `
model Author {
  id    Int    @id @default(autoincrement())
  name  String
  books Book[]
}

model Book {
  id       Int    @id @default(autoincrement())
  title    String
  cover    Bytes?
  authorId Int
  author   Author @relation(fields: [authorId], references: [id])
}
`

const SCHEMAS = `
model User {
  id     Int     @id
  orders Order[]

  @@schema("auth")
}

model Order {
  id     Int  @id
  userId Int
  user   User @relation(fields: [userId], references: [id])

  @@schema("shop")
}
`

const json = (v) => `${JSON.stringify(v, null, 2)}\n`
const PACKAGE = json({ name: 'case', private: true })

export const cases = {}
const OUTPUT = 'src/generated/pothos-types.ts'
const schemaCase = (name, schema, { outputs = [OUTPUT], skipped = [], fails = null } = {}) => {
  cases[name] = { files: { 'package.json': PACKAGE, 'prisma/schema.prisma': schema }, outputs, skipped, fails }
}

schemaCase('defaults', client() + pothos() + ds('postgresql') + RICH)
schemaCase('utils-views', client(['views']) + pothos(['prismaUtils = true']) + ds('postgresql') + RICH + VIEW)
schemaCase('documentation', client() + pothos(['documentation = "true"']) + ds('postgresql') + RICH)
schemaCase('datamodel-true', client() + pothos(['generateDatamodel = "true"']) + ds('postgresql') + RICH)
schemaCase('datamodel-false', client() + pothos(['generateDatamodel = "false"']) + ds('postgresql') + RICH)
schemaCase('dts', client() + pothos(['generateDatamodel = "true"'], '../src/generated/pothos-types.d.ts') + ds('postgresql') + RICH, { outputs: ['src/generated/pothos-types.d.ts'] })
// Two, each writing its own.
schemaCase('two-pothos', client() + pothos(['prismaUtils = true']) + pothos(['documentation = "true"', 'generateDatamodel = "true"'], '../src/generated/pothos-types.d.ts', 'declarations') + ds('postgresql') + RICH, { outputs: [OUTPUT, 'src/generated/pothos-types.d.ts'] })
schemaCase('client-output-dot', client() + pothos(['clientOutput = "./prisma"', 'pluginPath   = "../plugins/pothos"']) + ds('postgresql') + RICH)
schemaCase('client-output-parent', client() + pothos(['clientOutput = "../db/prisma"']) + ds('postgresql') + RICH)
schemaCase('client-output-scoped', client() + pothos(['clientOutput = "@db/client"']) + ds('postgresql') + RICH)
schemaCase('client-output-ext', client() + pothos(['clientOutput = "../prisma/client.ts"']) + ds('postgresql') + RICH)
// Paths beyond ASCII, the client's as Prisma resolves it.
schemaCase('unicode-paths', client().replace('../src/generated/prisma', '../src/généré/prisma') + pothos(['pluginPath = "../plugins/pöthos ✓"']) + ds('postgresql') + RICH)
// Declared before the client it imports, whose output Prisma resolves all the same.
schemaCase('pothos-first', pothos() + client() + ds('postgresql') + RICH)
// The first `prisma-client` generator's, before `prisma-client-js`'s; without one, `prisma-client-js`'s index.js.
schemaCase('both-clients', LEGACY + client() + pothos() + ds('postgresql') + RICH, { skipped: ['legacy'] })
schemaCase('js-client', LEGACY + pothos() + ds('postgresql') + RICH, { skipped: ['legacy'] })
schemaCase('postgres-fts', client(['fullTextSearchPostgres']) + pothos() + ds('postgresql') + RICH)
// A preview feature of Pothos's generator alone, which the schema's DMMF takes all the same.
schemaCase('preview-on-pothos', client() + pothos(['previewFeatures = ["fullTextSearchPostgres"]']) + ds('postgresql') + RICH)
schemaCase('keys', client() + pothos(['prismaUtils = true']) + ds('postgresql') + KEYS)
schemaCase('control', client() + pothos(['documentation = "true"', 'generateDatamodel = "true"']) + ds('postgresql') + CONTROL)
// Where the schema holds a line or paragraph separator, even in a comment, Pothos's generator fails.
schemaCase('line-separator', client() + pothos() + ds('postgresql') + '\n// a line\u2028separator\nmodel Note {\n  id Int @id\n}\n', { fails: /^Error: prisma: \/prisma\/schema\.prisma:\d+ holds U\+2028, /u })
schemaCase('paragraph-separator', client() + pothos() + ds('postgresql') + '\n/// a paragraph\u2029separator\nmodel Note {\n  id Int @id\n}\n', { fails: /^Error: prisma: \/prisma\/schema\.prisma:\d+ holds U\+2029, /u })
// Line ends as a Windows checkout has them, documentation carried.
schemaCase('crlf', (client() + pothos(['documentation = "true"']) + ds('postgresql') + RICH).replaceAll('\n', '\r\n'))
schemaCase('multi-schema', client() + pothos() + ds('postgresql', '  schemas  = ["auth", "shop"]\n') + SCHEMAS)
schemaCase('mysql', client() + pothos() + ds('mysql') + MYSQL)
schemaCase('sqlite', client() + pothos() + ds('sqlite') + SQLITE)
schemaCase('mongo', client() + pothos() + ds('mongodb') + MONGO)
schemaCase('empty', client() + pothos() + ds('postgresql'))
// Several files, Pothos's in one of its own, its output from that file's directory.
cases['multi-file'] = {
  files: {
    'package.json': PACKAGE,
    'prisma.config.ts': "import { defineConfig } from 'prisma/config'\nexport default defineConfig({ schema: 'prisma/schema' })\n",
    'prisma/schema/main.prisma': client().replace('../src/generated/prisma', '../../generated/prisma') + ds('postgresql'),
    'prisma/schema/sub/pothos.prisma': pothos(['prismaUtils = true'], '../../../generated/pothos-types.ts'),
    'prisma/schema/user.prisma': 'model User {\n  id    Int    @id\n  posts Post[]\n}\n',
    'prisma/schema/post.prisma': 'model Post {\n  id     Int  @id\n  userId Int\n  user   User @relation(fields: [userId], references: [id])\n}\n',
  },
  outputs: ['generated/pothos-types.ts'],
  skipped: [],
  fails: null,
}

// What's installed for a run, "<pothos> <prisma>[ <typescript>]", TypeScript beside a Pothos that prints with it:
// each Pothos beside the newest Prisma (and TypeScript), the newest Pothos beside each Prisma, and the newest Pothos
// that prints beside each TypeScript.
const install = (types, prisma, typescript = pothosPrints(types) ? TYPESCRIPT_VERSIONS[0] : undefined) => [types, prisma, typescript].filter(Boolean).join(' ')
export const PRINTING = POTHOS_VERSIONS.find(pothosPrints)
export const INSTALLS = [...new Set([
  ...POTHOS_VERSIONS.map((version) => install(version, PRISMA_VERSIONS[0])),
  ...PRISMA_VERSIONS.map((version) => install(POTHOS_VERSIONS[0], version)),
  ...TYPESCRIPT_VERSIONS.map((version) => install(PRINTING, PRISMA_VERSIONS[0], version)),
])]
export const installed = (key) => {
  const [types, prisma, typescript] = key.split(' ')
  return { pothos: types, prisma, typescript }
}

// Case `c` with `install`'s packages, each where npm puts it.
export function caseVfs(c, versions) {
  const files = {
    ...c.files,
    'node_modules/prisma/package.json': JSON.stringify({ name: 'prisma', version: versions.prisma }),
    'node_modules/@pothos/plugin-prisma/package.json': JSON.stringify({ name: '@pothos/plugin-prisma', version: versions.pothos }),
    ...(versions.typescript === undefined ? {} : { 'node_modules/typescript/package.json': JSON.stringify({ name: 'typescript', version: versions.typescript }) }),
  }
  const vfs = new Vfs()
  for (const [rel, text] of Object.entries(files)) {
    vfs.mkdir(posix.dirname(`/${rel}`), { recursive: true })
    vfs.writeFile(`/${rel}`, text)
  }
  return vfs
}

// { installs: install -> case -> each output's typesHash (null where `prisma generate` failed), texts: typesHash -> text }.
const fixture = join(import.meta.dirname, 'fixtures/pothos-generate.json.br')
export const readFixture = () => (existsSync(fixture) ? JSON.parse(brotliDecompressSync(readFileSync(fixture)).toString('utf8')) : { installs: {}, texts: {} })
export const writeFixture = (held) => writeFileSync(fixture, brotliCompressSync(`${JSON.stringify(held, null, 1)}\n`, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT } }))

export const typesHash = (text) => createHash('sha256').update(text).digest('hex')
