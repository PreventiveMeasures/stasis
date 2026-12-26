import { describe, test } from 'node:test'
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { fixturePath, readBundle, writeTree } from './files.helper.js'
import { BOGUS, YARN_LOCK, registryProject } from './lockfiles.helper.js'
import { CONCURRENCY, runCli, spawnNode, stasisCli } from './spawn.helper.js'
import { withCopy, withTree } from './tmp.helper.js'
import { NOT_UTF8_NPMRC, NPM_TOKEN, npmTokenVars, tokenHome, withoutNpmTokenVars } from './tokens.helper.js'
import { fakeClient } from './vfs-bundle-github.helper.js'
import { lockfile, under } from './vfs.helper.js'

// `stasis bundle --deptree`: the dependencies laid out in memory from the lockfile, as @exodus/stasis/vfs-bundle lays
// them out, the rest of the project read from disk through them. What it builds is held to a real install's in
// vfs-bundle.test.js and vfs-bundle-soldeer.test.js.

// That `stasis ...command` in `cwd` exits 1, saying what `said` matches.
const refused = async (t, command, cwd, said) => {
  const r = await runCli(command.split(' '), { cwd })
  t.assert.equal(r.status, 1, command)
  t.assert.match(r.stderr, said, command)
}

// `stasis bundle --deptree <entry>` in `cwd`, in this process.
const deptree = (cwd, entry, options) => bundleCommand({ cwd, entries: [entry], deptree: true, env: {}, ...options })

// A project whose dependency, were it fetched, would be refused for its integrity.
const MS = [{ name: 'ms', version: '2.1.3', integrity: BOGUS }]
const PNPM = { ...registryProject('pnpm', MS), 'src/entry.js': '' }

// Each module of @preventive/upstream or @preventive/deptree that is loaded, printed as it resolves.
const TRACE_FETCHERS = `
import { writeSync } from 'node:fs'
import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context)
  if (/@preventive[+/](?:upstream|deptree)[@/]/u.test(result.url)) writeSync(2, \`[loaded] \${result.url}\\n\`)
  return result
} })
`

test('stasis bundle without --deptree never loads @preventive/upstream or @preventive/deptree, so it fetches and caches nothing', withTree({
  'package.json': { name: 'p', version: '1.0.0', dependencies: { dep: '1.0.0' } },
  'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', main: 'index.js' },
  'node_modules/dep/index.js': 'module.exports = 1\n',
  'src/a.js': "require('dep')\n",
  'src/A.sol': '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\ncontract A {}\n',
  'trace.mjs': TRACE_FETCHERS,
}, async (t, tmp) => {
  const traced = (...args) => spawnNode(['--import', pathToFileURL(join(tmp, 'trace.mjs')).href, stasisCli, 'bundle', ...args], { cwd: tmp })
  const [plain, laidOut] = await Promise.all([traced('--output=out.br', 'src/a.js', 'src/A.sol'), traced('--deptree', 'src/a.js')])
  t.assert.equal(plain.status, 0, plain.stderr)
  t.assert.ok(existsSync(join(tmp, 'out.br')))
  t.assert.doesNotMatch(plain.stderr, /\[loaded\]/u)
  // The trace sees them where they are loaded: --deptree loads them, then refuses the install there.
  t.assert.equal(laidOut.status, 1)
  t.assert.match(laidOut.stderr, /\[loaded\] .*@preventive[+/]deptree/u)
}))

describe('stasis bundle --deptree usage', { concurrency: CONCURRENCY }, () => {
  test('is for JS, Solidity and Rust bundles alone', withTree({ 'a.sh': 'echo\n', 'a.php': '<?php\n', 'a.teal': '#pragma version 8\n' }, async (t, tmp) => {
    await Promise.all(['a.sh', 'a.php', 'a.teal'].map((entry) => refused(t, `bundle --deptree ${entry}`, tmp, /^Error: --deptree is only valid for JS, \.sol and \.rs bundles\n/u)))
  }))

  test('runs nothing of the project from disk: --babel, --metro-resolver, --cargo and --cargo-target are refused', withTree({ 'a.js': '', 'a.rs': 'fn main() {}\n' }, async (t, tmp) => {
    const metro = 'bundle --deptree --metro --platforms=ios'
    await Promise.all([
      refused(t, `${metro} --babel a.js`, tmp, /^Error: --babel can't be combined with --deptree\n/u),
      refused(t, `${metro} --metro-resolver a.js`, tmp, /^Error: --metro-resolver can't be combined with --deptree\n/u),
      refused(t, 'bundle --deptree --cargo a.rs', tmp, /^Error: --cargo can't be combined with --deptree\n/u),
      refused(t, 'bundle --deptree --cargo-target=host a.rs', tmp, /^Error: --cargo-target can't be combined with --deptree\n/u),
    ])
  }))

  test("is the bundle's flag, which stasis.config.json's entries set none of, and which goes with the entries it names", withTree({
    'set/a.js': '',
    'set/stasis.config.json': { entries: { 'a.js': { deptree: true } } },
    'given/a.js': '',
    'given/stasis.config.json': { entries: { 'a.js': { jsx: true } } },
  }, async (t, tmp) => {
    await Promise.all([
      refused(t, 'bundle a.js', join(tmp, 'set'), /^Error: stasis\.config\.json: entries "a\.js": deptree is the bundle's option, not an entry's: pass --deptree\n/u),
      // Given for the entries the config names, it is taken: here, up to finding no lockfile.
      refused(t, 'bundle --deptree', join(tmp, 'given'), /--deptree lays out the dependencies from a lockfile, and none of/u),
    ])
  }))
})

describe('stasis bundle --deptree refusals, before anything is fetched', { concurrency: CONCURRENCY }, () => {
  test('without a lockfile that installs cwd: none of the ones it lays out from', withTree({ 'package.json': { name: 'p' }, 'a.js': '', 'b.sol': '', 'Cargo.lock': '' }, async (t, tmp) => {
    const none = new RegExp(`^Error: bundleCommand: --deptree lays out the dependencies from a lockfile, and none of pnpm-lock\\.yaml, yarn\\.lock, package-lock\\.json, soldeer\\.lock, Cargo\\.lock installs ${realpathSync(tmp)}$`, 'mu')
    await Promise.all(['a.js', 'b.sol'].map((entry) => refused(t, `bundle --deptree ${entry}`, tmp, none)))
    t.assert.deepStrictEqual(readdirSync(tmp).toSorted(), ['Cargo.lock', 'a.js', 'b.sol', 'package.json'], 'nothing is written')
  }))

  test('with more than one lockfile that installs cwd', withTree({ ...PNPM, 'yarn.lock': YARN_LOCK }, async (t, tmp) => {
    const real = realpathSync(tmp)
    await refused(t, 'bundle --deptree src/entry.js', tmp, new RegExp(`^Error: bundleCommand: --deptree lays out the dependencies from a lockfile, and more than one lockfile installs ${real}: ${real}/pnpm-lock\\.yaml \\(pnpm\\), ${real}/yarn\\.lock \\(yarn1\\)$`, 'mu'))
  }))

  test('with a lockfile of the other kind of bundle', withTree({
    ...under('pnpm', { ...PNPM, 'a.rs': '' }),
    ...under('soldeer', { 'foundry.toml': '[profile.default]\n', 'soldeer.lock': 'dependencies = []\n', 'a.js': '' }),
  }, async (t, tmp) => {
    await t.assert.rejects(deptree(join(tmp, 'pnpm'), 'a.rs'), /^Error: bundleCommand: only JS and Solidity bundles are built with pnpm$/u)
    await t.assert.rejects(deptree(join(tmp, 'soldeer'), 'a.js'), /^Error: bundleCommand: only Solidity bundles are built with soldeer$/u)
  }))

  test('with node_modules where the tree installs, a link to nowhere too: it is laid out over nothing installed', withTree({
    ...under('pnpm', PNPM),
    ...under('npm', { ...registryProject('npm', MS), 'src/entry.js': '' }),
    ...under('yarn1', { 'package.json': { name: 'p', version: '1.0.0' }, 'yarn.lock': YARN_LOCK, 'src/entry.js': '' }),
    'npm/node_modules/.keep': '',
    'yarn1/node_modules': { symlink: 'nowhere' },
  }, async (t, tmp) => {
    const real = realpathSync(tmp)
    const refusal = (dir, file) => new RegExp(`^Error: ${real}/${dir}/node_modules is there already, and the tree is laid out from ${real}/${dir}/${RegExp.escape(file)} alone, over nothing installed: remove it first$`, 'mu')
    mkdirSync(join(tmp, 'pnpm', 'node_modules'))
    await refused(t, 'bundle --deptree src/entry.js', join(tmp, 'pnpm'), refusal('pnpm', 'pnpm-lock.yaml'))
    await t.assert.rejects(deptree(join(tmp, 'npm'), 'src/entry.js'), refusal('npm', 'package-lock.json'))
    await t.assert.rejects(deptree(join(tmp, 'yarn1'), 'src/entry.js'), refusal('yarn1', 'yarn.lock'))
    for (const dir of ['pnpm', 'npm', 'yarn1']) t.assert.equal(existsSync(join(tmp, dir, 'stasis.code.br')), false, `nothing is written: ${dir}`)
  }))

  test("with node_modules in any of a workspace's projects, from cwd in another", withTree({
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': lockfile('.', 'packages/a', 'packages/b'),
    'packages/a/package.json': { name: 'a' },
    'packages/a/index.js': '',
    'packages/b/package.json': { name: 'b' },
    'packages/b/node_modules/.keep': '',
  }, async (t, tmp) => {
    const real = realpathSync(tmp)
    await t.assert.rejects(deptree(join(tmp, 'packages', 'a'), 'index.js'), new RegExp(`^Error: ${real}/packages/b/node_modules is there already, and the tree is laid out from ${real}/pnpm-lock\\.yaml alone`, 'u'))
  }))

  test("with Soldeer's dependencies folder where the tree installs", withCopy(fixturePath('soldeer-bundle', 'project'), async (t, tmp) => {
    writeTree(tmp, { 'dependencies/stasis-sol-lib-1.0.0/foundry.toml': '' })
    const real = realpathSync(tmp)
    await refused(t, 'bundle --deptree src', tmp, new RegExp(`^Error: ${real}/dependencies is there already, and the tree is laid out from ${real}/soldeer\\.lock alone, over nothing installed: remove it first$`, 'mu'))
  }))
})

// How the npm token is chosen is withNpmToken's (tokens.test.js); here, that --deptree builds with it.
test("stasis bundle --deptree gives npm, as a fallback where the environment gives none, ~/.audit/config.json's npmToken, else the token ~/.npmrc gives npm's registry", withTree({
  // A private package, which the npm client sends a token for (only a scoped one is private).
  ...registryProject('npm', [{ name: '@scope/q', version: '1.0.0', integrity: BOGUS }]),
  'index.js': "require('@scope/q')\n",
}, async (t, tmp) => {
  withoutNpmTokenVars(t)
  t.mock.method(console, 'warn', () => {})
  const npmrc = `//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n`
  const [home, audited, notUtf8] = await Promise.all([{ npmrc }, { npmrc, audit: { npmToken: 'npm-audit' } }, { npmrc: NOT_UTF8_NPMRC }].map((files) => tokenHome(t, files)))
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push(`${new URL(url).host} ${new Headers(init?.headers).get('authorization')}`)
    return new Response('Not Found', { status: 404 })
  })
  const bundleIn = (at) => deptree(tmp, 'index.js', { home: at, output: 'out.br' })
  // What the npm registry was sent for authorization, building with `at`'s home.
  const authorized = async (at) => {
    sent.length = 0
    await t.assert.rejects(bundleIn(at))
    t.assert.ok(sent.length > 0)
    return [...new Set(sent)]
  }
  t.assert.deepStrictEqual(await authorized(home), [`registry.npmjs.org Bearer ${NPM_TOKEN}`])
  t.assert.deepStrictEqual(npmTokenVars(), [undefined, undefined, undefined], 'process.env as it was after')
  t.assert.deepStrictEqual(await authorized(audited), ['registry.npmjs.org Bearer npm-audit'], "~/.audit/config.json's first")
  sent.length = 0
  await t.assert.rejects(bundleIn(notUtf8), { message: `${join(notUtf8, '.npmrc')} is not valid UTF-8` })
  t.assert.deepStrictEqual(sent, [], 'an ~/.npmrc that is not valid UTF-8 is refused before anything is fetched')
  process.env.NPM_TOKEN = 'npm-env'
  t.assert.deepStrictEqual(await authorized(audited), ['registry.npmjs.org Bearer npm-env'], "the environment's first")
  t.assert.equal(existsSync(join(tmp, 'out.br')), false, 'nothing is written')
}))

test('stasis bundle --deptree stamps the repo `private: true` where GitHub says it isn\'t public, asking only of a repo recorded', withTree({
  'package.json': { name: 'p', version: '1.0.0' },
  'pnpm-lock.yaml': lockfile('.'),
  'index.js': 'module.exports = 1\n',
}, async (t, tmp) => {
  t.mock.method(console, 'warn', () => {})
  const built = async (client) => {
    await deptree(tmp, 'index.js', { output: 'out.br', client })
    const { repo } = readBundle(join(tmp, 'out.br'))
    return repo && { ...repo }
  }
  const none = fakeClient({})
  t.assert.equal(await built(none), undefined)
  t.assert.deepStrictEqual(none.calls, [], 'no repo recorded: GitHub asked nothing')
  const repo = { github: 'o/app', directory: '', commit: 'a'.repeat(40) }
  writeTree(tmp, { '.git/config': '[remote "origin"]\n\turl = git@github.com:o/app.git\n', '.git/HEAD': `${repo.commit}\n` })
  t.assert.deepStrictEqual(await built(fakeClient({}, { visibility: { 'o/app': 'internal' } })), { ...repo, private: true })
  t.assert.deepStrictEqual(await built(fakeClient({}, { visibility: { 'o/app': 'public' } })), repo)
}))
