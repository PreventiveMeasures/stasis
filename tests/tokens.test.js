import { test } from 'node:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { auditTokens, githubToken, npmrcToken, withNpmToken } from '../stasis/src/cmd/tokens.js'
import { NOT_UTF8_NPMRC, NPM_TOKEN, OTHER_NPM_TOKEN, npmTokenVars, tokenHome, withoutNpmTokenVars } from './tokens.helper.js'

test("auditTokens reads ~/.audit/config.json's token and npmToken, and nothing of a file it cannot", (t) => {
  const read = (audit) => auditTokens(tokenHome(t, { audit }))
  t.assert.deepStrictEqual(read({ token: 'ghp_abc', npmToken: 'npm_def', other: 1 }), { token: 'ghp_abc', npmToken: 'npm_def' })
  t.assert.deepStrictEqual(read({ token: ' ghp_abc\n' }), { token: 'ghp_abc', npmToken: undefined })
  t.assert.deepStrictEqual(read(undefined), {}, 'no ~/.audit')
  const home = tokenHome(t)
  mkdirSync(join(home, '.audit', 'config.json'), { recursive: true })
  t.assert.deepStrictEqual(auditTokens(home), {}, 'a directory')
  // Not JSON, not an object, or no token where one is named: none, and nothing to say of it.
  const unread = ['{', '', 'null', '"ghp_abc"', '[]', { token: 'two words', npmToken: 1 }, { token: '', npmToken: null }]
  for (const audit of unread) t.assert.deepStrictEqual(Object.values(read(audit)).filter(Boolean), [], JSON.stringify(audit))
})

test("npmrcToken reads the npm token ~/.npmrc gives npm's own registry, on a line of that alone", (t) => {
  const read = (npmrc) => npmrcToken(tokenHome(t, { npmrc }))
  const line = `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`
  const given = {
    'alone': `${line}\n`,
    'without a newline after it': line,
    'among other settings, CRLF': `registry=https://registry.npmjs.org/\r\n${line}\r\nsave-exact=true\r\n`,
    'the last, as npm takes it': `//registry.npmjs.org/:_authToken=${OTHER_NPM_TOKEN}\n${line}\n`,
    "beside another registry's": `${line}\n//npm.pkg.github.com/:_authToken=${OTHER_NPM_TOKEN}\n`,
    'UTF-8 beyond ASCII': `# café ✓\n${line}\n`,
  }
  for (const [where, npmrc] of Object.entries(given)) t.assert.equal(read(npmrc), NPM_TOKEN, where)
  // Another registry's, a token in another form, or a line that is not exactly that: none.
  const none = [
    `//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\n`,
    `//registry.yarnpkg.com/:_authToken=${NPM_TOKEN}\n`,
    `//registry.npmjs.org/foo/:_authToken=${NPM_TOKEN}\n`,
    `//registry.npmjs.org.evil.example/:_authToken=${NPM_TOKEN}\n`,
    `//registry.npmjs.org:443/:_authToken=${NPM_TOKEN}\n`,
    `https://registry.npmjs.org/:_authToken=${NPM_TOKEN}\n`,
    `_authToken=${NPM_TOKEN}\n`,
    '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n',
    '//registry.npmjs.org/:_authToken=00000000-0000-0000-0000-000000000000\n',
    '//registry.npmjs.org/:_authToken=npm_\n',
    `//registry.npmjs.org/:_authToken="${NPM_TOKEN}"\n`,
    `//registry.npmjs.org/:_authToken = ${NPM_TOKEN}\n`,
    ` ${line}\n`,
    `${line} \n`,
    `${line}x-y\n`,
    `# ${line}\n`,
    `; ${line}\n`,
    `//registry.npmjs.org/:_password=${NPM_TOKEN}\n`,
    '',
  ]
  for (const npmrc of none) t.assert.equal(read(npmrc), undefined, JSON.stringify(npmrc))
})

test('npmrcToken gives none, and says nothing, of an .npmrc that is missing or unreadable; one not valid UTF-8 it refuses', (t) => {
  t.mock.method(console, 'warn', () => t.assert.fail('said something'))
  const home = tokenHome(t)
  t.assert.equal(npmrcToken(home), undefined, 'missing')
  t.assert.equal(npmrcToken(join(home, 'nowhere')), undefined, 'no home')
  mkdirSync(join(home, '.npmrc'))
  t.assert.equal(npmrcToken(home), undefined, 'a directory')
  const notUtf8 = tokenHome(t, { npmrc: NOT_UTF8_NPMRC })
  t.assert.throws(() => npmrcToken(notUtf8), { message: `${join(notUtf8, '.npmrc')} is not valid UTF-8` })
})

test("withNpmToken gives the npm client, as a fallback where process.env gives it none, .audit's token, else ~/.npmrc's", async (t) => {
  withoutNpmTokenVars(t)
  const npmrc = `//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n`
  const audit = { npmToken: 'npm-audit' }
  const home = tokenHome(t, { npmrc })
  const audited = tokenHome(t, { npmrc, audit })
  const notUtf8 = tokenHome(t, { npmrc: NOT_UTF8_NPMRC })
  // What withNpmToken() gives, and the npm token variables as its function sees them, and after it.
  const seen = async (at) => {
    let during
    const given = await withNpmToken(at, async () => {
      during = npmTokenVars()
      return 'given'
    })
    return { given, during, after: npmTokenVars() }
  }
  const after = [undefined, undefined, undefined]
  t.assert.deepStrictEqual(await seen(home), { given: 'given', during: [undefined, NPM_TOKEN, undefined], after })
  t.assert.deepStrictEqual(await seen(audited), { given: 'given', during: [undefined, 'npm-audit', undefined], after }, ".audit's first")
  t.assert.deepStrictEqual(await seen(tokenHome(t)), { given: 'given', during: [undefined, undefined, undefined], after }, 'none without either')
  t.assert.equal((await seen(tokenHome(t, { npmrc: NOT_UTF8_NPMRC, audit }))).during[1], 'npm-audit', '~/.npmrc not read where .audit gives one')
  await t.assert.rejects(withNpmToken(notUtf8, () => t.assert.fail('ran')), { message: `${join(notUtf8, '.npmrc')} is not valid UTF-8` })
  const failing = withNpmToken(home, async () => {
    t.assert.equal(process.env.STASIS_NPM_TOKEN, NPM_TOKEN)
    throw new Error('fails')
  })
  await t.assert.rejects(failing, /^Error: fails$/u)
  t.assert.equal(process.env.STASIS_NPM_TOKEN, undefined, 'after one that fails')

  process.env.STASIS_NPM_TOKEN = ''
  t.assert.deepStrictEqual(await seen(home), { given: 'given', during: [undefined, NPM_TOKEN, undefined], after: [undefined, '', undefined] }, 'set but empty')
  process.env.NPM_TOKEN = 'npm-env'
  t.assert.deepStrictEqual(await seen(audited), { given: 'given', during: [undefined, '', 'npm-env'], after: [undefined, '', 'npm-env'] }, "the environment's first")
  t.assert.deepStrictEqual((await seen(notUtf8)).during, [undefined, '', 'npm-env'], '~/.npmrc not read where the environment gives one')
})

test('githubToken trims GITHUB_TOKEN, and refuses one that is no token without printing it', (t) => {
  const tokenOf = (env) => githubToken({ env, home: '/nonexistent' })
  t.assert.equal(tokenOf({ GITHUB_TOKEN: 'ghp_abc123\r\n' }), 'ghp_abc123')
  t.assert.equal(tokenOf({}), null)
  for (const value of ['ghp_abc 123', ' ', 'ghp_\u00e9']) {
    t.assert.throws(() => tokenOf({ GITHUB_TOKEN: value }), (error) => error.message.startsWith('GITHUB_TOKEN is not a token') && !error.message.includes('ghp_'))
  }
})
