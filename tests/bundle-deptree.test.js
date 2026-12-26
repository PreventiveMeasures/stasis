import { describe, test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { npmFixtureFiles } from './npm-fixtures.helper.js'
import { fakeClient } from './vfs-bundle-github.helper.js'
import { lockfile } from './vfs.helper.js'
import { withTmp } from './tmp.helper.js'
import { NOT_UTF8_NPMRC, NPM_TOKEN, npmTokenVars, tokenHome, withoutNpmTokenVars } from './tokens.helper.js'

// `stasis bundle --deptree`: the dependencies laid out in memory from the lockfile, as
// @exodus/stasis/vfs-bundle lays them out, the rest of the project read from disk through them.
// What it refuses is refused before anything is fetched, so nothing here reaches the network; the
// builds themselves are held to a real install's in vfs-bundle.test.js and vfs-bundle-soldeer.test.js.

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'stasis', 'bin', 'stasis.js')
const fixtures = join(here, 'fixtures')

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EXODUS_STASIS_')))

// `node: true` runs node itself on `args` rather than the CLI.
const runCli = async (args, { cwd, node = false }) => {
  const child = spawn(process.execPath, node ? args : [cli, ...args], { cwd, env: cleanEnv })
  const stderr = []
  child.stderr.on('data', (d) => stderr.push(d))
  child.stdout.resume()
  const [status] = await once(child, 'close')
  return { status, stderr: stripVTControlCharacters(Buffer.concat(stderr).toString('utf8')) }
}

// That `stasis ...args` in `cwd` exits 1, saying what `said` matches.
const refused = async (t, args, cwd, said) => {
  const r = await runCli(args, { cwd })
  t.assert.equal(r.status, 1, args.join(' '))
  t.assert.match(r.stderr, said, args.join(' '))
}

// Write `files` (a path from `dir` -> its text) under `dir`, with their directories.
const writeTree = (dir, files) => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
}

// The pnpm fixture's files, written to `dir` without anything installed. -> its real path
const pnpmProject = (dir) => {
  writeTree(dir, npmFixtureFiles('pnpm-bundle'))
  return realpathSync(dir)
}

// Each module of @preventive/upstream or @preventive/deptree that is loaded, printed as it resolves.
const TRACE_FETCHERS = [
  "import { writeSync } from 'node:fs'",
  "import { registerHooks } from 'node:module'",
  'registerHooks({ resolve(specifier, context, next) {',
  '  const result = next(specifier, context)',
  "  if (/@preventive[+/](?:upstream|deptree)[@/]/u.test(result.url)) writeSync(2, `[loaded] ${result.url}\\n`)",
  '  return result',
  '} })',
].join('\n')

test('stasis bundle without --deptree never loads @preventive/upstream or @preventive/deptree, so it fetches and caches nothing', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': JSON.stringify({ name: 'p', version: '1.0.0', dependencies: { dep: '1.0.0' } }),
    'node_modules/dep/package.json': JSON.stringify({ name: 'dep', version: '1.0.0', main: 'index.js' }),
    'node_modules/dep/index.js': 'module.exports = 1\n',
    'src/a.js': "require('dep')\n",
    'src/A.sol': '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\ncontract A {}\n',
    'trace.mjs': TRACE_FETCHERS,
  })
  const traced = (args) => runCli(['--import', pathToFileURL(join(tmp, 'trace.mjs')).href, cli, ...args], { cwd: tmp, node: true })
  const [plain, deptree] = await Promise.all([traced(['bundle', '--output=out.br', 'src/a.js', 'src/A.sol']), traced(['bundle', '--deptree', 'src/a.js'])])
  t.assert.equal(plain.status, 0, plain.stderr)
  t.assert.ok(existsSync(join(tmp, 'out.br')))
  t.assert.doesNotMatch(plain.stderr, /\[loaded\]/u)
  // The trace sees them where they are loaded: --deptree loads them, then refuses the install there.
  t.assert.equal(deptree.status, 1)
  t.assert.match(deptree.stderr, /\[loaded\] .*@preventive[+/]deptree/u)
}))

describe('stasis bundle --deptree usage', { concurrency: 4 }, () => {
  test('is for JS, Solidity and Rust bundles alone', withTmp(async (t, tmp) => {
    writeTree(tmp, { 'a.sh': 'echo\n', 'a.php': '<?php\n', 'a.teal': '#pragma version 8\n' })
    await Promise.all(['a.sh', 'a.php', 'a.teal'].map((entry) => refused(t, ['bundle', '--deptree', entry], tmp, /^Error: --deptree is only valid for JS, \.sol and \.rs bundles\n/u)))
  }))

  test('runs nothing of the project from disk: --babel, --metro-resolver, --cargo and --cargo-target are refused', withTmp(async (t, tmp) => {
    writeTree(tmp, { 'a.js': '', 'a.rs': 'fn main() {}\n' })
    const metro = ['bundle', '--deptree', '--metro', '--platforms=ios']
    await Promise.all([
      refused(t, [...metro, '--babel', 'a.js'], tmp, /^Error: --babel can't be combined with --deptree\n/u),
      refused(t, [...metro, '--metro-resolver', 'a.js'], tmp, /^Error: --metro-resolver can't be combined with --deptree\n/u),
      refused(t, ['bundle', '--deptree', '--cargo', 'a.rs'], tmp, /^Error: --cargo can't be combined with --deptree\n/u),
      refused(t, ['bundle', '--deptree', '--cargo-target=host', 'a.rs'], tmp, /^Error: --cargo-target can't be combined with --deptree\n/u),
    ])
  }))

  test("is the bundle's flag, which stasis.config.json's entries set none of, and which goes with the entries it names", withTmp(async (t, tmp) => {
    const config = (options) => ({ 'a.js': '', 'stasis.config.json': JSON.stringify({ entries: { 'a.js': options } }) })
    writeTree(join(tmp, 'set'), config({ deptree: true }))
    writeTree(join(tmp, 'given'), config({ jsx: true }))
    await Promise.all([
      refused(t, ['bundle', 'a.js'], join(tmp, 'set'), /^Error: stasis\.config\.json: entries "a\.js": deptree is the bundle's option, not an entry's: pass --deptree\n/u),
      // Given for the entries the config names, it is taken: here, up to finding no lockfile.
      refused(t, ['bundle', '--deptree'], join(tmp, 'given'), /--deptree lays out the dependencies from a lockfile, and none of/u),
    ])
  }))
})

describe('stasis bundle --deptree refusals, before anything is fetched', { concurrency: 4 }, () => {
  test('without a lockfile that installs cwd: none of the ones it lays out from', withTmp(async (t, tmp) => {
    writeTree(tmp, { 'package.json': '{"name":"p"}', 'a.js': '', 'b.sol': '', 'Cargo.lock': '' })
    const none = new RegExp(`^Error: bundleCommand: --deptree lays out the dependencies from a lockfile, and none of pnpm-lock\\.yaml, yarn\\.lock, package-lock\\.json, soldeer\\.lock, Cargo\\.lock installs ${realpathSync(tmp)}$`, 'mu')
    await Promise.all(['a.js', 'b.sol'].map((entry) => refused(t, ['bundle', '--deptree', entry], tmp, none)))
    t.assert.deepStrictEqual(readdirSync(tmp).toSorted(), ['Cargo.lock', 'a.js', 'b.sol', 'package.json'], 'nothing is written')
  }))

  test('with more than one lockfile that installs cwd', withTmp(async (t, tmp) => {
    const real = pnpmProject(tmp)
    writeTree(tmp, { 'yarn.lock': npmFixtureFiles('yarn1-bundle')['yarn.lock'] })
    await refused(t, ['bundle', '--deptree', 'src/entry.js'], tmp, new RegExp(`^Error: bundleCommand: --deptree lays out the dependencies from a lockfile, and more than one lockfile installs ${real}: ${real}/pnpm-lock\\.yaml \\(pnpm\\), ${real}/yarn\\.lock \\(yarn1\\)$`, 'mu'))
  }))

  test('with a lockfile of the other kind of bundle', withTmp(async (t, tmp) => {
    const soldeer = join(tmp, 'soldeer')
    cpSync(join(fixtures, 'soldeer-bundle', 'project'), soldeer, { recursive: true })
    writeTree(soldeer, { 'a.js': '' })
    await t.assert.rejects(bundleCommand({ cwd: soldeer, entries: ['a.js'], deptree: true, env: {} }), /^Error: bundleCommand: only Solidity bundles are built with soldeer$/u)
    const pnpm = pnpmProject(join(tmp, 'pnpm'))
    writeTree(pnpm, { 'a.rs': '' })
    await t.assert.rejects(bundleCommand({ cwd: pnpm, entries: ['a.rs'], deptree: true, env: {} }), /^Error: bundleCommand: only JS and Solidity bundles are built with pnpm$/u)
  }))

  test('with node_modules where the tree installs, a link to nowhere too: it is laid out over nothing installed', withTmp(async (t, tmp) => {
    const real = pnpmProject(tmp)
    mkdirSync(join(tmp, 'node_modules'))
    await refused(t, ['bundle', '--deptree', 'src/entry.js'], tmp, new RegExp(`^Error: ${real}/node_modules is there already, and the tree is laid out from ${real}/pnpm-lock\\.yaml alone, over nothing installed: remove it first$`, 'mu'))
    t.assert.equal(existsSync(join(tmp, 'stasis.code.br')), false, 'nothing is written')
    const link = pnpmProject(join(tmp, 'link'))
    symlinkSync('nowhere', join(link, 'node_modules'))
    await t.assert.rejects(bundleCommand({ cwd: link, entries: ['src/entry.js'], deptree: true, env: {} }), new RegExp(`^Error: ${link}/node_modules is there already`, 'u'))
  }))

  test("with node_modules in any of a workspace's projects, from cwd in another", withTmp(async (t, tmp) => {
    writeTree(tmp, {
      'package.json': '{"name":"root","private":true}',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': lockfile('.', 'packages/a', 'packages/b'),
      'packages/a/package.json': '{"name":"a"}',
      'packages/a/index.js': '',
      'packages/b/package.json': '{"name":"b"}',
      'packages/b/node_modules/.keep': '',
    })
    const real = realpathSync(tmp)
    await t.assert.rejects(bundleCommand({ cwd: join(tmp, 'packages', 'a'), entries: ['index.js'], deptree: true, env: {} }), new RegExp(`^Error: ${real}/packages/b/node_modules is there already, and the tree is laid out from ${real}/pnpm-lock\\.yaml alone`, 'u'))
  }))

  test("with Soldeer's dependencies folder where the tree installs", withTmp(async (t, tmp) => {
    cpSync(join(fixtures, 'soldeer-bundle', 'project'), tmp, { recursive: true })
    cpSync(join(fixtures, 'soldeer-bundle', 'dependencies'), join(tmp, 'dependencies'), { recursive: true })
    const real = realpathSync(tmp)
    await refused(t, ['bundle', '--deptree', 'src'], tmp, new RegExp(`^Error: ${real}/dependencies is there already, and the tree is laid out from ${real}/soldeer\\.lock alone, over nothing installed: remove it first$`, 'mu'))
  }))
})

// How the npm token is chosen is withNpmToken's (tokens.test.js); here, that --deptree builds with it.
test("stasis bundle --deptree gives npm, as a fallback where the environment gives none, ~/.audit/config.json's npmToken, else the token ~/.npmrc gives npm's registry", withTmp(async (t, tmp) => {
  withoutNpmTokenVars(t)
  t.mock.method(console, 'warn', () => {})
  // A private package, which the npm client sends a token for (only a scoped one is private).
  const root = { name: 'p', version: '1.0.0', dependencies: { '@scope/q': '1.0.0' } }
  const q = { version: '1.0.0', resolved: 'https://registry.npmjs.org/@scope/q/-/q-1.0.0.tgz', integrity: `sha512-${'A'.repeat(86)}==` }
  const lock = { name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': root, 'node_modules/@scope/q': q } }
  writeTree(tmp, { 'package.json': `${JSON.stringify(root, null, 2)}\n`, 'package-lock.json': `${JSON.stringify(lock, null, 2)}\n`, 'index.js': "require('@scope/q')\n" })
  const npmrc = `//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n`
  const [home, audited, notUtf8] = await Promise.all([{ npmrc }, { npmrc, audit: { npmToken: 'npm-audit' } }, { npmrc: NOT_UTF8_NPMRC }].map((files) => tokenHome(t, files)))
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push(`${new URL(url).host} ${new Headers(init?.headers).get('authorization')}`)
    return new Response('Not Found', { status: 404 })
  })
  const bundleIn = (at) => bundleCommand({ cwd: tmp, home: at, entries: ['index.js'], deptree: true, env: {}, output: 'out.br' })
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

test('stasis bundle --deptree stamps the repo `private: true` where GitHub says it isn\'t public, asking only of a repo recorded', withTmp(async (t, tmp) => {
  t.mock.method(console, 'warn', () => {})
  const commit = 'a'.repeat(40)
  writeTree(tmp, { 'package.json': '{"name":"p","version":"1.0.0"}\n', 'pnpm-lock.yaml': lockfile('.'), 'index.js': 'module.exports = 1\n' })
  const built = async (client) => {
    await bundleCommand({ cwd: tmp, env: {}, entries: ['index.js'], deptree: true, output: 'out.br', client })
    const { repo } = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
    return repo && { ...repo }
  }
  const none = fakeClient({})
  t.assert.equal(await built(none), undefined)
  t.assert.deepStrictEqual(none.calls, [], 'no repo recorded: GitHub asked nothing')
  writeTree(tmp, { '.git/config': '[remote "origin"]\n\turl = git@github.com:o/app.git\n', '.git/HEAD': `${commit}\n` })
  const repo = { github: 'o/app', directory: '', commit }
  t.assert.deepStrictEqual(await built(fakeClient({}, { visibility: { 'o/app': 'internal' } })), { ...repo, private: true })
  t.assert.deepStrictEqual(await built(fakeClient({}, { visibility: { 'o/app': 'public' } })), repo)
}))
