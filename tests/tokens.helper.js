import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NPM_TOKEN_VARS } from '../stasis/src/cmd/tokens.js'
import { writeTree } from './files.helper.js'

// The npm token variables of process.env, in NPM_TOKEN_VARS's order.
export const npmTokenVars = () => NPM_TOKEN_VARS.map((name) => process.env[name])

// process.env without any of NPM_TOKEN_VARS for the test `t`, and as it was after it.
export function withoutNpmTokenVars(t) {
  const saved = NPM_TOKEN_VARS.map((name) => [name, process.env[name]])
  for (const name of NPM_TOKEN_VARS) delete process.env[name]
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
}

// A home of its own, removed after the test `t`, whose ~/.npmrc is `npmrc` and ~/.audit/config.json `audit`, as
// writeTree() takes them, each where given. -> its path
export function tokenHome(t, { npmrc, audit } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'stasis-tokens-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeTree(home, { '.npmrc': npmrc, '.audit/config.json': audit })
  return home
}

// An npm token as npm writes one, and another.
export const NPM_TOKEN = `npm_${'aB3'.repeat(12)}`
export const OTHER_NPM_TOKEN = `npm_${'Zy9'.repeat(12)}`

// An ~/.npmrc giving npm's registry NPM_TOKEN after a line that is not valid UTF-8.
export const NOT_UTF8_NPMRC = Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from(`\n//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n`)])
