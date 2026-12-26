/* eslint-disable no-await-in-loop -- one bundle at a time, each over the last */
import { test } from 'node:test'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { addCommand } from '@exodus/stasis-core/add'
import { moduleExcluder, parsePolicy } from '@exodus/stasis-core/policy'
import { State } from '@exodus/stasis-core/state'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { bundlePlan, readConfigEntries } from '../stasis/src/cmd/bundle-options.js'
import { pathsOf } from './bundle-cmd.helper.js'
import { readBundle, readLockfile, writeTree } from './files.helper.js'
import { runCliSync } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { layTree, withTree } from './tree.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// stasis.config.json's excludeModules: dependencies taken for absent. A file of one is missing wherever stasis looks
// for one, so a require() or import() of one falls through and a static import fails, and a lockfile or bundle that
// records one is refused.

const pathsIn = (dir, bundle = 'stasis.code.br') => pathsOf(readBundle(join(dir, bundle)))
const run = (cwd, ...args) => runCliSync(['run', ...args], { cwd })

const EXCLUDES = 'stasis.config.json: excludeModules excludes node_modules/opt ("opt")'
const ABSENT = 'absent MODULE_NOT_FOUND unresolved MODULE_NOT_FOUND left\n'

// `opt` is the dependency excluded, reaching `optdep`, which nothing else reaches. a.js requires it where it catches
// the miss; b.mjs imports it statically, c.mjs with import(); d.mjs import()s lazy.mjs, which imports it statically.
const project = (dir, config = { excludeModules: ['opt'] }) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'a.js': [
    "let opt; try { opt = require('opt') } catch (e) { opt = 'absent ' + e.code }",
    "let at; try { at = require.resolve('opt') } catch (e) { at = 'unresolved ' + e.code }",
    "console.log(opt, at, require('left'))",
    '',
  ].join('\n'),
  'b.mjs': "import opt from 'opt'\nconsole.log(opt)\n",
  'c.mjs': "console.log(await import('opt').then((m) => m.default, (e) => 'absent ' + e.code))\n",
  'd.mjs': "console.log(await import('./lazy.mjs').then((m) => m.default, (e) => 'absent ' + e.code))\n",
  'lazy.mjs': "import opt from 'opt'\nexport default opt\n",
  'f.js': "console.log(require('opt'))\n",
  'preload.mjs': "import { createRequire } from 'node:module'\ncreateRequire(import.meta.url)('opt')\n",
  'node_modules/opt/package.json': { name: 'opt', version: '1.0.0', main: 'index.js' },
  'node_modules/opt/index.js': "module.exports = 'opt ' + require('optdep')\n",
  'node_modules/optdep/package.json': { name: 'optdep', version: '1.0.0', main: 'index.js' },
  'node_modules/optdep/index.js': "module.exports = 'optdep'\n",
  'node_modules/left/package.json': { name: 'left', version: '1.0.0', main: 'index.js' },
  'node_modules/left/index.js': "module.exports = 'left'\n",
  'stasis.config.json': config,
})

test('excludeModules takes a dependency by its package.json name or the directory it is really installed in, never a workspace package', withTree({
  'package.json': { name: 'app', version: '1.0.0' },
  'node_modules/opt/index.js': '',
  'node_modules/renamed/package.json': { name: 'opt' },
  'node_modules/left/index.js': '',
  'node_modules/.pnpm/real@1.0.0/node_modules/real/index.js': '',
  'node_modules/nice': { symlink: '.pnpm/real@1.0.0/node_modules/real' },
  'packages/opt/index.js': '',
  'node_modules/linked': { symlink: '../packages/opt' },
}, (t, tmp) => {
  t.assert.equal(moduleExcluder([parsePolicy('cfg', { disallowedModules: ['opt'] })], tmp), null)
  const excluded = moduleExcluder([parsePolicy('cfg', { excludeModules: ['opt', 'real'] })], tmp)
  t.assert.deepStrictEqual(excluded(join(tmp, 'node_modules/opt/index.js')), { dir: 'node_modules/opt', pattern: 'opt', label: 'cfg' })
  for (const [path, dir, options] of [
    ['node_modules/opt', 'node_modules/opt'],
    ['node_modules/left/index.js', undefined],
    // By its package.json's name, which `installed` doesn't read.
    ['node_modules/renamed/index.js', 'node_modules/renamed'],
    ['node_modules/renamed/index.js', undefined, { installed: true }],
    // A pnpm alias, by the directory it is really installed in, as disallowedModules matches it.
    ['node_modules/nice/index.js', 'node_modules/.pnpm/real@1.0.0/node_modules/real', { installed: true }],
    ['packages/opt/index.js', undefined],
    ['node_modules/linked/index.js', undefined],
  ]) t.assert.equal(excluded(join(tmp, path), options)?.dir, dir, path)
  t.assert.equal(moduleExcluder([parsePolicy('cfg', { excludeModules: ['nice'] })], tmp)(join(tmp, 'node_modules/nice/index.js')), undefined)
}))

test('an artifact that records an excluded dependency is refused by its path, or a link\'s real one', (t) => {
  // One it has no record of (a --fs stat), by its directory.
  t.assert.throws(() => parsePolicy('cfg', { excludeModules: ['opt'] }).assert({ paths: ['node_modules/opt/index.js'], packages: [] }),
    { message: 'cfg: excludeModules excludes opt at node_modules/opt ("opt")' })
  // As at run time.
  const viaAlias = { paths: ['node_modules/nice/index.js'], packages: [], links: new Map([['node_modules/nice/index.js', 'node_modules/.pnpm/real@1.0.0/node_modules/real/index.js']]) }
  parsePolicy('cfg', { excludeModules: ['nice'] }).assert(viaAlias)
  t.assert.throws(() => parsePolicy('cfg', { excludeModules: ['real'] }).assert(viaAlias), /excludeModules excludes real at node_modules\/\.pnpm\/real@1\.0\.0\/node_modules\/real/u)
})

test('bundleCommand misses an excluded dependency: a require() or import() of it falls through, a static import fails', withTmp(async (t, tmp) => {
  project(tmp)
  // Through a State, and with --mainFields' resolver, without one.
  for (const options of [{}, { mainFields: ['main'] }]) {
    const bundle = (entry) => bundleCommand({ cwd: tmp, entries: [entry], ...options })
    const { warnings } = await captureWarningsAsync(() => bundle('a.js'))
    t.assert.match(warnings.join('\n'), /fall through at load time:\n {2}require opt from a\.js \(excluded by excludeModules\)/u)
    t.assert.deepStrictEqual(pathsIn(tmp), ['a.js', 'node_modules/left/index.js'], 'neither opt nor what only it reaches')
    await bundle('c.mjs')
    t.assert.deepStrictEqual(pathsIn(tmp), ['c.mjs'])
    // As for a miss, a static import past an import() falls through too.
    await bundle('d.mjs')
    t.assert.deepStrictEqual(pathsIn(tmp), ['d.mjs', 'lazy.mjs'])
    await t.assert.rejects(bundle('b.mjs'), {
      message: /^JS bundle would be broken at load time(?: \(mainFields\))?:\n {2}unresolved import opt from b\.mjs \(excluded by excludeModules\)$/u,
    })
  }
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['node_modules/opt/index.js'] }),
    { message: `entry not found: ${join(tmp, 'node_modules/opt/index.js')} (${EXCLUDES})` })
}))

test('bundleCommand misses what an entry\'s own excludeModules excludes, in its build alone', withTmp(async (t, tmp) => {
  project(tmp, { entries: { 'a.js': { excludeModules: ['opt'] }, 'f.js': {} } })
  await bundleCommand({ cwd: tmp, builds: bundlePlan({ cwd: tmp, entries: ['a.js', 'f.js'], values: {}, config: readConfigEntries(tmp) }).builds })
  const { imports } = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.equal(imports.get('*').get('a.js').has('opt'), false)
  t.assert.equal(imports.get('*').get('f.js').get('opt'), 'node_modules/opt/index.js')
}))

test('a lockfile or bundle that records an excluded dependency is refused, as one that conflicts', withTmp(async (t, tmp) => {
  project(tmp, {})
  await bundleCommand({ cwd: tmp, entries: ['f.js'], lockfile: 'stasis.lock.json' })
  writeTree(tmp, { 'stasis.config.json': { excludeModules: ['opt'] } })
  const refused = 'excludeModules excludes opt@1.0.0 at node_modules/opt ("opt") -- recorded in stasis.'
  for (const modes of [{ lock: 'frozen', bundle: 'load' }, { lock: 'ignore', bundle: 'frozen' }, { lock: 'add', bundle: 'add' }]) {
    t.assert.throws(() => new State(tmp, { ...modes, env: {}, claim: false }), { message: new RegExp(`${RegExp.escape(refused)}(lock\\.json|code\\.br); rebuild it`, 'u') })
  }
  t.assert.ok(run(tmp, '--lock=add', '--bundle=add', 'a.js').stderr.includes(`${refused}lock.json; rebuild it`))
  const already = { message: new RegExp(RegExp.escape(`${refused}code.br already`), 'u') }
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['package.json'] }), already)
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['a.js'], add: true }), already)
  const state = new State(tmp, { lock: 'replace', bundle: 'replace', env: {}, claim: false })
  t.assert.throws(() => state.addFile(pathToFileURL(join(tmp, 'node_modules/opt/index.js')).href), { message: /excludeModules excludes opt@1\.0\.0/u })
}))

test('stasis add and extra take an excluded dependency\'s file for missing: named, not found; swept, never found', withTmp(async (t, tmp) => {
  project(tmp)
  layTree(tmp, { 'src/link.js': { symlink: '../node_modules/opt/index.js' } })
  for (const rel of ['node_modules/opt/index.js', 'node_modules/opt', 'src/link.js']) {
    t.assert.throws(() => addCommand({ cwd: tmp, entries: [rel] }), { message: `add: file not found: ${rel} (${EXCLUDES})` })
  }
  addCommand({ cwd: tmp, entries: ['node_modules', 'src'] })
  t.assert.deepStrictEqual(pathsIn(tmp).filter((path) => path.includes('opt')), ['node_modules/optdep/index.js', 'node_modules/optdep/package.json'])
  rmSync(join(tmp, 'stasis.code.br'))
  // A glob matching an excluded dependency's files alone matches none.
  writeTree(tmp, { 'stasis.config.json': { excludeModules: ['opt'], extra: ['node_modules/opt/*.js'] } })
  const notFound = `extra: file not found: node_modules/opt/*.js (${EXCLUDES})`
  t.assert.ok(run(tmp, '--lock=add', 'a.js').stderr.includes(notFound))
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['a.js'], mainFields: ['main'] }), { message: notFound })
}))

test('CLI: stasis run misses an excluded dependency, records nothing of it, and a preload\'s copy is no more found', withTmp((t, tmp) => {
  project(tmp)
  const ran = run(tmp, '--lock=add', 'a.js')
  t.assert.equal(ran.stdout, ABSENT, ran.stderr)
  t.assert.deepStrictEqual([...readLockfile(join(tmp, 'stasis.lock.json')).modules.keys()].toSorted(), ['.', 'node_modules/left'])
  t.assert.equal(run(tmp, '--lock=frozen', 'a.js').stdout, ABSENT)
  t.assert.equal(run(tmp, '--lock=add', '--import=./preload.mjs', 'a.js').stdout, ABSENT)
  t.assert.equal(run(tmp, '--lock=add', 'c.mjs').stdout, 'absent ERR_MODULE_NOT_FOUND\n')
  const staticImport = run(tmp, '--lock=add', 'b.mjs')
  t.assert.notEqual(staticImport.status, 0)
  t.assert.match(staticImport.stderr, new RegExp(`Cannot find module 'opt' imported from .*b\\.mjs \\(${RegExp.escape(EXCLUDES)}\\)[^]*code: 'ERR_MODULE_NOT_FOUND'`, 'u'))
}))

test('CLI: stasis run --fs reads an excluded dependency\'s files as missing, a link to one from anywhere too', withTmp((t, tmp) => {
  project(tmp)
  layTree(tmp, {
    'r.js': "const fs = require('node:fs')\nconst read = (path) => { try { return fs.readFileSync(path, 'utf8') } catch (e) { return e.code } }\n" +
      "console.log(read('node_modules/opt/package.json'), read('link.js'), read('node_modules/left/link.js'), fs.existsSync('node_modules/opt'), fs.existsSync('node_modules/left'))\n",
    'link.js': { symlink: 'node_modules/opt/index.js' },
    'node_modules/left/link.js': { symlink: '../opt/index.js' },
  })
  for (const fs of ['sync', 'async']) {
    const runWith = (entry) => run(tmp, '--lock=replace', '--bundle=replace', `--fs=${fs}`, entry)
    const ran = runWith('r.js')
    t.assert.equal(ran.stdout, 'ENOENT ENOENT ENOENT false true\n', ran.stderr)
    t.assert.ok(!pathsIn(tmp).some((path) => path.startsWith('node_modules/opt')))
    // A require() of one still misses as a module does.
    t.assert.equal(runWith('a.js').stdout, ABSENT, fs)
  }
}))

test('CLI: stasis run --bundle=load misses an excluded dependency, in either scope', withTmp(async (t, tmp) => {
  for (const [scope, flags] of [['full', []], ['node_modules', ['--dependencies']]]) {
    project(tmp, { excludeModules: ['opt'], scope })
    await bundleCommand({ cwd: tmp, entries: ['a.js'] })
    // As any miss under --bundle=load: getImport's code where the resolve hook sees a require() first (Node 24.22).
    const ran = run(tmp, '--lock=ignore', '--bundle=load', ...flags, 'a.js')
    t.assert.match(ran.stdout, /^absent (ERR_)?MODULE_NOT_FOUND unresolved (ERR_)?MODULE_NOT_FOUND left\n$/u, ran.stderr)
  }
}))

test('a pnpm alias is excluded by its real name, through any resolver; a linked workspace package, or the project itself, never', withTree({
  'package.json': { name: 'app', version: '1.0.0', exports: './self.js' },
  'a.js': "let nice; try { nice = require('nice') } catch (e) { nice = e.code }\nconsole.log(nice, require('foo'), require('app'))\n",
  'self.js': "module.exports = 'self'\n",
  'n.js': "try { require('nice') } catch {}\n",
  'node_modules/app/package.json': { name: 'app', version: '2.0.0' },
  'node_modules/.pnpm/opt@1.0.0/node_modules/opt/package.json': { name: 'opt', version: '1.0.0' },
  'node_modules/.pnpm/opt@1.0.0/node_modules/opt/index.js': "module.exports = 'opt'\n",
  'packages/foo/package.json': { name: 'foo', version: '1.0.0' },
  'packages/foo/index.js': "module.exports = 'foo'\n",
  'node_modules/nice': { symlink: '.pnpm/opt@1.0.0/node_modules/opt' },
  'node_modules/foo': { symlink: '../packages/foo' },
  'stasis.config.json': { excludeModules: ['opt', 'foo', 'app'] },
}, async (t, tmp) => {
  await bundleCommand({ cwd: tmp, entries: ['a.js'], output: join(tmp, 'a.br') })
  t.assert.deepStrictEqual(pathsIn(tmp, 'a.br'), ['a.js', 'packages/foo/index.js', 'self.js'])
  // And through --mainFields' resolver.
  await bundleCommand({ cwd: tmp, entries: ['n.js'], mainFields: ['main'], output: join(tmp, 'n.br') })
  t.assert.deepStrictEqual(pathsIn(tmp, 'n.br'), ['n.js'])
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
  t.assert.equal(run(tmp, '--lock=add', 'a.js').stdout, 'MODULE_NOT_FOUND foo self\n')
}))
