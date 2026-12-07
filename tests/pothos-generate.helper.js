import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

import { Vfs } from '../stasis/src/vfs-bundle.js'
import { POTHOS_VERSIONS, PRISMA_VERSIONS } from '../stasis/src/vfs-bundle/prisma.js'

// The corpus stasis's Pothos types are checked against, byte for byte, by the hashes of each Pothos's own
// `prisma-pothos-types` output beside a Prisma's `prisma generate` (fixtures/pothos-generate.json.br, from
// pothos-generate-truth.manual.js), the case's directory left out of the client's path it imports.
// A case: { files, output } (the types' path), `prisma generate` run at its root.

const CLIENT = 'generator client {\n  provider = "prisma-client"\n  output   = "../src/generated/prisma"\nPREVIEW}\n'
const client = (preview = '') => CLIENT.replace('PREVIEW', preview && `  previewFeatures = ${JSON.stringify(preview)}\n`)
const pothos = (lines = [], output = '../src/generated/pothos-types.ts') => `\ngenerator pothos {\n  provider = "prisma-pothos-types"\n  output   = "${output}"\n${lines.map((line) => `  ${line}\n`).join('')}}\n`
const ds = (provider) => `\ndatasource db {\n  provider = "${provider}"\n}\n`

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

const json = (v) => `${JSON.stringify(v, null, 2)}\n`
const PACKAGE = json({ name: 'case', private: true })

export const cases = {}
const schemaCase = (name, schema, { output = 'src/generated/pothos-types.ts', more = {} } = {}) => {
  cases[name] = { files: { 'package.json': PACKAGE, 'prisma/schema.prisma': schema, ...more }, output }
}

schemaCase('defaults', client() + pothos() + ds('postgresql') + RICH)
schemaCase('utils-views', client(['views']) + pothos(['prismaUtils = true']) + ds('postgresql') + RICH + VIEW)
schemaCase('documentation', client() + pothos(['documentation = "true"']) + ds('postgresql') + RICH)
schemaCase('datamodel-true', client() + pothos(['generateDatamodel = "true"']) + ds('postgresql') + RICH)
schemaCase('datamodel-false', client() + pothos(['generateDatamodel = "false"']) + ds('postgresql') + RICH)
schemaCase('dts', client() + pothos(['generateDatamodel = "true"'], '../src/generated/pothos-types.d.ts') + ds('postgresql') + RICH, { output: 'src/generated/pothos-types.d.ts' })
schemaCase('client-output-dot', client() + pothos(['clientOutput = "./prisma"', 'pluginPath   = "../plugins/pothos"']) + ds('postgresql') + RICH)
schemaCase('client-output-parent', client() + pothos(['clientOutput = "../db/prisma"']) + ds('postgresql') + RICH)
schemaCase('client-output-scoped', client() + pothos(['clientOutput = "@db/client"']) + ds('postgresql') + RICH)
schemaCase('client-output-ext', client() + pothos(['clientOutput = "../prisma/client.ts"']) + ds('postgresql') + RICH)
// Declared before the client it imports, whose output Prisma resolves all the same.
schemaCase('pothos-first', pothos() + client() + ds('postgresql') + RICH)
// The first `prisma-client` generator's, before `prisma-client-js`'s.
schemaCase('both-clients', '\ngenerator legacy {\n  provider = "prisma-client-js"\n  output   = "../src/generated/legacy"\n}\n' + client() + pothos() + ds('postgresql') + RICH)
schemaCase('postgres-fts', client(['fullTextSearchPostgres']) + pothos() + ds('postgresql') + RICH)
schemaCase('mysql', client() + pothos() + ds('mysql') + MYSQL)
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
  output: 'generated/pothos-types.ts',
}

// Each Pothos beside the newest Prisma, and the newest Pothos beside each Prisma: "<pothos> <prisma>".
export const PAIRS = [...new Set([...POTHOS_VERSIONS.map((version) => `${version} ${PRISMA_VERSIONS[0]}`), ...PRISMA_VERSIONS.map((version) => `${POTHOS_VERSIONS[0]} ${version}`)])]

// Case `c` with Prisma `prisma` and Pothos `version` installed.
export function caseVfs(c, prisma, version) {
  const files = {
    ...c.files,
    'node_modules/prisma/package.json': JSON.stringify({ name: 'prisma', version: prisma }),
    'node_modules/@pothos/plugin-prisma/package.json': JSON.stringify({ name: '@pothos/plugin-prisma', version }),
  }
  const vfs = new Vfs()
  for (const [rel, text] of Object.entries(files)) {
    vfs.mkdir(posix.dirname(`/${rel}`), { recursive: true })
    vfs.writeFile(`/${rel}`, text)
  }
  return vfs
}

// pair -> case -> typesHash.
const fixture = join(import.meta.dirname, 'fixtures/pothos-generate.json.br')
export const readHashes = () => (existsSync(fixture) ? JSON.parse(brotliDecompressSync(readFileSync(fixture)).toString('utf8')) : {})
export const writeHashes = (hashes) => writeFileSync(fixture, brotliCompressSync(`${JSON.stringify(hashes, null, 1)}\n`, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT } }))

export const typesHash = (text) => createHash('sha256').update(text).digest('hex')
