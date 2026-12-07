import { test } from 'node:test'
import { posix } from 'node:path'

import { createVfsHost } from '../stasis/src/vfs-bundle.js'
import { TYPESCRIPT_VERSIONS, generatePrismaClients } from '../stasis/src/vfs-bundle/prisma.js'
import { INSTALLS, PRINTING, caseVfs, cases, installed, readFixture, typesHash } from './pothos-generate.helper.js'

/* eslint-disable no-await-in-loop -- the cases are generated one at a time, each against its own */

// Every corpus case at every install, byte for byte against that Pothos's own generator beside that Prisma's
// `prisma generate` (and that TypeScript's printer, before 4.15.0).

const { installs = {}, texts = {} } = readFixture()
const generated = async (c, install) => (await generatePrismaClients({ host: createVfsHost(caseVfs(c, installed(install))), root: '/', projects: new Set(['.']) })).outputs.filter((output) => output.pothos !== undefined)
// Beside the newest TypeScript, each other is held to print alike.
const reprinted = (install) => installed(install).typescript !== undefined && installed(install).typescript !== TYPESCRIPT_VERSIONS[0]

test('the fixture holds each case at each install stasis generates as, and the text of each hash', (t) => {
  t.assert.deepStrictEqual(Object.keys(installs), INSTALLS)
  const shape = (byCase) => Object.entries(byCase).map(([name, hashes]) => [name, hashes?.length ?? null])
  for (const install of INSTALLS) t.assert.deepStrictEqual(shape(installs[install]), shape(Object.fromEntries(Object.entries(cases).map(([name, c]) => [name, c.fails ? null : c.outputs]))), install)
  for (const [hash, text] of Object.entries(texts)) t.assert.equal(typesHash(text), hash)
})

for (const install of INSTALLS.filter((each) => !reprinted(each))) {
  const { pothos, prisma, typescript } = installed(install)
  const beside = `beside Prisma ${prisma}${typescript === undefined ? '' : ` and TypeScript ${typescript}`}`
  test(`--generate=prisma writes each case's Pothos types as Pothos ${pothos}'s generator does ${beside}`, async (t) => {
    const warn = t.mock.method(console, 'warn', () => {})
    for (const [name, c] of Object.entries(cases)) {
      const held = installs[install]?.[name]
      if (held === null) {
        await t.assert.rejects(generated(c, install), c.fails ?? /^$/u, `${name}, which Pothos ${pothos}'s generator fails at`)
        continue
      }
      const types = await generated(c, install)
      t.assert.deepStrictEqual(types.map((output) => [output.dir, output.pothos, [...output.files.keys()]]), c.outputs.map((output) => [posix.join('/', output), pothos, ['']]), name)
      for (const [i, output] of types.entries()) t.assert.equal(output.files.get(''), texts[held?.[i]], `${name}'s ${c.outputs[i]}, as Pothos ${pothos} writes it ${beside}`)
      // Saying so of the generators it doesn't run alone.
      t.assert.deepStrictEqual(warn.mock.calls.map((call) => call.arguments[0].match(/^\[stasis\] prisma: not generating \/prisma\/schema\.prisma's generator (\w+): /u)?.[1] ?? call.arguments[0]), c.skipped, name)
      warn.mock.resetCalls()
    }
  })
}

test(`Pothos ${PRINTING}'s generator writes each case alike beside each TypeScript stasis prints as, which stasis takes`, async (t) => {
  const newest = INSTALLS.find((install) => installed(install).pothos === PRINTING && installed(install).typescript === TYPESCRIPT_VERSIONS[0])
  for (const install of INSTALLS.filter(reprinted)) {
    t.assert.deepStrictEqual(installs[install], installs[newest], install)
    t.assert.equal((await generated(cases.defaults, install))[0]?.files.get(''), texts[installs[newest].defaults[0]], install)
  }
})
