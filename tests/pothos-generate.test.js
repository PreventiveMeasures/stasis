import { test } from 'node:test'
import { posix } from 'node:path'

import { createVfsHost } from '../stasis/src/vfs-bundle.js'
import { generatePrismaClients } from '../stasis/src/vfs-bundle/prisma.js'
import { PAIRS, caseVfs, cases, readHashes, typesHash } from './pothos-generate.helper.js'

/* eslint-disable no-await-in-loop -- the cases are generated one at a time, each against its own hash */

// Every corpus case at every pair, byte for byte against that Pothos's own generator beside that Prisma's
// `prisma generate`.

const hashes = readHashes()

test('the fixture holds every case, at every pair of Pothos and Prisma stasis generates as', (t) => {
  t.assert.deepStrictEqual(Object.keys(hashes), PAIRS)
  for (const pair of PAIRS) t.assert.deepStrictEqual(Object.keys(hashes[pair]), Object.keys(cases))
})

for (const pair of PAIRS) {
  const [pothos, prisma] = pair.split(' ')
  test(`--generate=prisma writes each case's Pothos types as Pothos ${pothos}'s generator does beside Prisma ${prisma}`, async (t) => {
    // Of the client generator stasis doesn't run.
    t.mock.method(console, 'warn', () => {})
    for (const [name, c] of Object.entries(cases)) {
      const { outputs } = await generatePrismaClients({ host: createVfsHost(caseVfs(c, prisma, pothos)), root: '/', projects: new Set(['.']) })
      const types = outputs.filter((output) => output.pothos !== undefined)
      t.assert.deepStrictEqual(types.map((output) => [output.dir, output.pothos, [...output.files.keys()]]), [[posix.join('/', c.output), pothos, ['']]], name)
      t.assert.equal(typesHash(types[0].files.get('')), hashes[pair]?.[name], `${name}, as Pothos ${pothos} writes it beside Prisma ${prisma}`)
    }
  })
}
