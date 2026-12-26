/* eslint-disable no-await-in-loop -- one bundle at a time, each in the same project */
import { test } from 'node:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { addCommand } from '@exodus/stasis-core/add'
import { Config } from '@exodus/stasis-core/config'
import { parsePolicy } from '@exodus/stasis-core/policy'
import { State } from '@exodus/stasis-core/state'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { bundlePlan, readConfigEntries } from '../stasis/src/cmd/bundle-options.js'
import { buildVfsBundle } from '../stasis/src/vfs-bundle.js'
import { pathsOf } from './bundle-cmd.helper.js'
import { readBundle, readLockfile, writeTree } from './files.helper.js'
import { runCliSync } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { layTree } from './tree.helper.js'
import { json, lockfile, vfsOf } from './vfs.helper.js'

// stasis.config.json's allowedPaths / disallowedPaths / allowedModules / disallowedModules, at its
// top level and in each of its `entries`: every rule checked on its own, none overriding another.

const configure = (dir, config) => writeTree(dir, { 'stasis.config.json': config })

const stateIn = (dir, modes) => new State(dir, { env: {}, claim: false, ...modes })
// The file URL of `rel` in `dir`, as a State takes it.
const urlOf = (dir, rel) => pathToFileURL(join(dir, rel)).href

const noBundle = (t, dir) => t.assert.ok(!existsSync(join(dir, 'stasis.code.br')))

// `stasis bundle` of `entries` refused with `message`, built without a State (--mainFields) and with one.
const bundleRefused = async (t, cwd, entries, message) => {
  for (const options of [{ mainFields: ['main'] }, {}]) await t.assert.rejects(bundleCommand({ cwd, entries, ...options }), { message })
  noBundle(t, cwd)
}

// `stasis run` refused with `message`, no lockfile written.
const runRefused = (t, cwd, entry, message) => {
  const { status, stderr } = runCliSync(['run', '--lock=add', entry], { cwd })
  t.assert.notEqual(status, 0)
  t.assert.ok(stderr.includes(message), stderr)
  t.assert.ok(!existsSync(join(cwd, 'stasis.lock.json')))
}

// A project of two entries: a.js reaching the dependency `left` and src/util.js, b.js `right` and test/fixture.js.
const project = (dir, config) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'a.js': "require('left')\nrequire('./src/util.js')\n",
  'b.js': "require('right')\nrequire('./test/fixture.js')\n",
  'src/util.js': 'module.exports = 1\n',
  'test/fixture.js': 'module.exports = 2\n',
  'node_modules/left/package.json': { name: 'left', version: '1.0.0', main: 'index.js' },
  'node_modules/left/index.js': 'module.exports = "left"\n',
  'node_modules/right/package.json': { name: 'right', version: '2.0.0', main: 'index.js' },
  'node_modules/right/index.js': 'module.exports = "right"\n',
  'stasis.config.json': config,
})

// The message of the error `fn` throws, or null.
const messageOf = (fn) => {
  try {
    fn()
    return null
  } catch (error) {
    return error.message
  }
}

// Whether the rule `key` of `patterns` refuses the path `path` (of the dependency `name`, if any).
// Parsed outside messageOf: a refused pattern fails the test rather than count as a match.
const refuses = (key, patterns, path, name) => {
  const policy = parsePolicy('cfg', { [key]: patterns })
  return messageOf(() => policy.assertPath(path, name === undefined ? undefined : { dir: `node_modules/${name}`, name, version: '1.0.0' })) !== null
}

test('a path pattern matches the path or a directory above it, its wildcards dotfiles too', (t) => {
  for (const [pattern, matched, others = []] of [
    ['src', ['src/a.js'], ['srcs/a.js']],
    ['src/', ['src/a/b.js']],
    ['./src', ['src/a.js']],
    ['src/**', ['src']],
    ['**/*.pem', ['.secrets/key.pem']],
    ['*.js', ['a.js'], ['src/a.ts']],
    ['a/**/b', ['a/b', 'a/x/y/b/c.js']],
    ['{src,lib}/x', ['lib/x/y.js'], ['test/x/y.js']],
    ['node_modules/.pnpm/**/left', ['node_modules/.pnpm/left@1.0.0/node_modules/left/index.js']],
    // `?` is one character of a name, never a `/`: what matches one that is no supported one.
    ['x/?b.md', ['x/ab.md'], ['x/aab.md']],
    ['a?b', ['a*b'], ['a/b']],
    ['app/?group?/+page@1.js', ['app/(group)/+page@1.js']],
    // A name may hold a line break, which `**` and a directory's paths take in too.
    ['secrets', ['secrets/key\n.js']],
    ['secrets/*', ['secrets/key\n.js']],
    ['secrets/**', ['secrets/key\n.js', 'secrets/.key']],
    ['**/*.js', ['secrets/key\n.js']],
    ['a/**/b', ['a/x\ny/b']],
    // A name an object inherits is a name like any other.
    ['constructor', ['constructor']],
    ['__proto__', ['__proto__'], ['other']],
    ['{toString,hasOwnProperty}', ['toString']],
    // `.` is the config's directory: everything; the root's own listing is `.` and `**`'s alone.
    ['.', ['a/b.js', '.']],
    ['**', ['.env', 'secrets/key\n.js', '.']],
    ['*', [], ['.']],
  ]) {
    for (const path of matched) t.assert.ok(refuses('disallowedPaths', [pattern], path), `${pattern} matches ${path}`)
    for (const path of others) t.assert.ok(!refuses('disallowedPaths', [pattern], path), `${pattern} doesn't match ${path}`)
  }
})

test('a module pattern matches a dependency by its name, or as a glob of names', (t) => {
  for (const [pattern, name, matches] of [
    ['left-pad', 'left-pad', true],
    ['lodash', 'lodash.get', false],
    ['lodash*', 'lodash.get', true],
    ['@babel/*', '@babel/core', true],
    ['*', '@babel/core', false],
    ['**', '@babel/core', true],
  ]) t.assert.equal(refuses('disallowedModules', [pattern], `node_modules/${name}/index.js`, name), matches, `${pattern} of ${name}`)
  // The project's own files are no dependency's.
  t.assert.ok(!refuses('disallowedModules', ['**'], 'src/a.js'))
  t.assert.ok(!refuses('allowedModules', [], 'src/a.js'))
  t.assert.ok(refuses('allowedModules', [], 'node_modules/x/index.js', 'x'))
})

test('a module pattern is the shape of a name: one segment, or a scope\'s two', (t) => {
  for (const pattern of ['left-pad', '@babel/core', '@babel/*', '@scope/**', '**', 'lodash.*', '{left,right}']) parsePolicy('cfg', { disallowedModules: [pattern] })
  for (const pattern of ['node_modules/evil', './evil', 'a/b/c', '{left,node_modules/evil}', '@scope/', '..']) {
    t.assert.throws(() => parsePolicy('cfg', { disallowedModules: [pattern] }), { message: `cfg: disallowedModules: ${JSON.stringify(pattern)} is no package name or pattern of names` }, pattern)
  }
})

test('parsePolicy refuses what is no list of patterns within the config\'s directory', (t) => {
  t.assert.equal(parsePolicy('cfg', { scope: 'full' }), null)
  for (const [config, message] of [
    [{ allowedPaths: 'src' }, 'cfg: allowedPaths must be an array of non-empty strings'],
    [{ disallowedModules: [''] }, 'cfg: disallowedModules must be an array of non-empty strings'],
    [{ allowedPaths: ['../x'] }, 'cfg: allowedPaths: "../x" must be a path or pattern within the directory of stasis.config.json'],
    [{ disallowedPaths: ['/etc'] }, /must be a path or pattern within/u],
    [{ disallowedPaths: ['{a,..}/x'] }, /must be a path or pattern within/u],
    [{ allowedPaths: ['{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}'] }, /expands to more than 256 patterns/u],
  ]) t.assert.throws(() => parsePolicy('cfg', config), { message })
})

test('parsePolicy supports simple patterns alone, refusing any other a glob may read otherwise', (t) => {
  const refused = (key, pattern) => t.assert.throws(() => parsePolicy('cfg', { [key]: [pattern] }), { message: `cfg: ${key}: ${JSON.stringify(pattern)} is not supported: use letters, digits, \`_.@+-\`, \`*\`, \`?\`, \`**\` and unnested \`{a,b}\`` }, pattern)
  const unsupported = [
    'src\\a.js', 'app/[id].tsx', 'x]y', 'a[[:digit:]]', // a class, an escape
    '@(a|b).js', '!(a)', '{@,x}(a)', '(group)/page.js', 'a$b', 'a b', 'a,b', // an extglob, and what one is made of
    'v{1..3}', '{a}', 'x${a,b}', '{{a,b}}', '{a,{b,c}}', 'a{b', 'a}b', '{a,b}}', // a range, a lone or nested brace
    'a**', '**b/c', 'src/a**/b', 'a/***/b', '{**,x}/y', // a `**` within a name
  ]
  for (const pattern of unsupported) refused('disallowedPaths', pattern)
  for (const pattern of ['@scope/[ab]*', 'left-{1..3}', '@(left|right)', 'evil pkg']) refused('allowedModules', pattern)
  for (const pattern of ['{1..3,4}', 'src/{a,b}/*.{js,ts}', '@scope/*', 'node_modules/.pnpm/left@1.0.0+x/**', 'ünï/**']) parsePolicy('cfg', { allowedPaths: [pattern] })
  // As Node's glob, an empty alternative is dropped.
  t.assert.ok(!refuses('allowedPaths', ['{src,}'], 'src/a.js'))
  t.assert.ok(refuses('allowedPaths', ['{src,}'], 'lib/a.js'))
  t.assert.throws(() => parsePolicy('cfg', { allowedPaths: ['{,}'] }), { message: 'cfg: allowedPaths: "{,}" expands to no pattern' })
})

test('a Policy names every offender of every rule at once', (t) => {
  const policy = parsePolicy('stasis.config.json', { allowedPaths: ['src', 'node_modules'], disallowedPaths: ['**/*.pem'], allowedModules: ['left'], disallowedModules: ['right'] })
  const contents = {
    paths: new Set(['src/a.js', 'lib/b.js', 'src/key.pem', 'node_modules/right/index.js']),
    packages: [{ dir: 'node_modules/right', name: 'right', version: '2.0.0' }],
  }
  t.assert.throws(() => policy.assert(contents), {
    message: 'stasis.config.json: allowedPaths does not allow lib/b.js; disallowedPaths refuses src/key.pem ("**/*.pem"); ' +
      'allowedModules does not allow right@2.0.0 at node_modules/right; disallowedModules refuses right@2.0.0 at node_modules/right ("right")',
  })
})

test('a dependency is refused by either name it goes by, and allowed by both', (t) => {
  // Its package.json names it `left`; installed at node_modules/evil (a package naming itself otherwise, or an alias).
  const contents = { paths: [], packages: [{ dir: 'node_modules/evil', name: 'left', version: '1.0.0' }] }
  for (const [rules, message] of [
    [{ disallowedModules: ['evil'] }, 'cfg: disallowedModules refuses left@1.0.0 at node_modules/evil (installed as evil) ("evil")'],
    [{ disallowedModules: ['left'] }, 'cfg: disallowedModules refuses left@1.0.0 at node_modules/evil (installed as evil) ("left")'],
    [{ allowedModules: ['left'] }, 'cfg: allowedModules does not allow left@1.0.0 at node_modules/evil (installed as evil)'],
    [{ allowedModules: ['evil'] }, 'cfg: allowedModules does not allow left@1.0.0 at node_modules/evil (installed as evil)'],
    [{ allowedModules: ['left', 'evil'] }, null],
  ]) t.assert.equal(messageOf(() => parsePolicy('cfg', rules).assert(contents)), message)
  // pnpm's layout installs it under its name in .pnpm, which is the directory taken.
  const pnpm = { paths: [], packages: [{ dir: 'node_modules/.pnpm/@scope+evil@1.0.0/node_modules/@scope/evil', name: '@scope/evil', version: '1.0.0' }] }
  t.assert.doesNotThrow(() => parsePolicy('cfg', { allowedModules: ['@scope/*'] }).assert(pnpm))
})

test('Config takes the four rules from stasis.config.json alone', (t) => {
  const config = new Config({ env: {}, lock: 'add' })
  t.assert.equal(config.policy, null)
  config.loadConfig(JSON.stringify({ disallowedModules: ['right'], allowedPaths: ['src'] }))
  t.assert.equal(config.policy.key, JSON.stringify({ allowedPaths: ['src'], disallowedModules: ['right'] }))
  t.assert.throws(() => new Config({ env: {}, lock: 'add' }).loadConfig(JSON.stringify({ allowedModules: 'left' })), /allowedModules must be an array/u)
  t.assert.throws(() => new Config({ env: {}, lock: 'add', allowedModules: ['left'] }), /Unknown Config options: allowedModules/u)
})

test('State refuses a path or dependency its config refuses as it records it, and at write', withTmp((t, tmp) => {
  project(tmp, { disallowedModules: ['right'], disallowedPaths: ['test'] })
  const url = (rel) => urlOf(tmp, rel)
  const state = stateIn(tmp, { lock: 'add' })
  state.addFile(url('a.js'))
  state.addFile(url('node_modules/left/index.js'))
  t.assert.throws(() => state.addFile(url('node_modules/right/index.js')), { message: 'stasis.config.json: disallowedModules refuses right@2.0.0 at node_modules/right ("right")' })
  t.assert.throws(() => state.addFile(url('test/fixture.js')), { message: 'stasis.config.json: disallowedPaths refuses test/fixture.js ("test")' })
  t.assert.throws(() => state.addFsStat(url('test/fixture.js'), 'file'), /disallowedPaths refuses test\/fixture\.js/u)
  state.write()
  t.assert.deepStrictEqual([...readLockfile(join(tmp, 'stasis.lock.json')).modules.keys()].toSorted(), ['.', 'node_modules/left'])
  // A run checks no path of the project's own in node_modules scope, which it doesn't record.
  const scoped = stateIn(tmp, { lock: 'ignore', bundle: 'add', scope: 'node_modules' })
  scoped.addFile(url('test/fixture.js'))
}))

test('State refuses a lockfile or bundle it loads that records what its config refuses', withTmp((t, tmp) => {
  project(tmp)
  const url = (rel) => urlOf(tmp, rel)
  const writer = stateIn(tmp, { lock: 'add', bundle: 'add' })
  writer.addFile(url('a.js'), { isEntry: true })
  writer.addFile(url('node_modules/right/index.js'))
  writer.write()
  configure(tmp, { allowedModules: ['left'] })
  const hint = /^stasis\.config\.json: allowedModules does not allow right@2\.0\.0 at node_modules\/right -- recorded in stasis\.(?:lock\.json|code\.br); rebuild it \(lock=replace \/ bundle=replace\)$/u
  for (const modes of [{ lock: 'frozen', bundle: 'ignore' }, { lock: 'frozen', bundle: 'load' }, { lock: 'add', bundle: 'add' }, { lock: 'ignore', bundle: 'frozen' }]) {
    t.assert.throws(() => stateIn(tmp, modes), { message: hint }, JSON.stringify(modes))
  }
  // A replace starts over, loading none.
  stateIn(tmp, { lock: 'replace', bundle: 'replace' }).addFile(url('node_modules/left/index.js'))
}))

test('CLI: stasis run refuses to load a dependency its config refuses, and writes nothing', withTmp((t, tmp) => {
  project(tmp, { disallowedModules: ['right'] })
  runRefused(t, tmp, 'b.js', 'stasis.config.json: disallowedModules refuses right@2.0.0 at node_modules/right ("right")')
  const ran = runCliSync(['run', '--lock=add', 'a.js'], { cwd: tmp })
  t.assert.equal(ran.status, 0, ran.stderr)
  t.assert.deepStrictEqual([...readLockfile(join(tmp, 'stasis.lock.json')).modules.keys()].toSorted(), ['.', 'node_modules/left'])
}))

test('stasis add refuses a file its config refuses, before anything is written', withTmp((t, tmp) => {
  project(tmp, { disallowedPaths: ['test'] })
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['src', 'test'] }), { message: 'stasis.config.json: disallowedPaths refuses test/fixture.js ("test")' })
  noBundle(t, tmp)
  addCommand({ cwd: tmp, entries: ['src'] })
  // What the bundle there carries already is held to it too.
  configure(tmp, { allowedPaths: ['test'] })
  t.assert.throws(() => addCommand({ cwd: tmp, entries: ['test'] }), { message: /^stasis\.config\.json: allowedPaths does not allow src\/util\.js -- recorded in stasis\.code\.br already$/u })
}))

test('bundleCommand holds the bundle to the config\'s rules, whatever builds it', withTmp(async (t, tmp) => {
  project(tmp, { disallowedModules: ['right'], disallowedPaths: ['test'] })
  // Every offender at once.
  await bundleRefused(t, tmp, ['b.js'], 'stasis.config.json: disallowedPaths refuses test/fixture.js ("test"); disallowedModules refuses right@2.0.0 at node_modules/right ("right")')
  await bundleCommand({ cwd: tmp, entries: ['a.js'] })
  t.assert.deepStrictEqual(pathsOf(readBundle(join(tmp, 'stasis.code.br'))), ['a.js', 'node_modules/left/index.js', 'src/util.js'])
}))

test('bundleCommand --add holds what the bundle on disk carries to the config\'s rules too', withTmp(async (t, tmp) => {
  project(tmp)
  await bundleCommand({ cwd: tmp, entries: ['b.js'] })
  configure(tmp, { disallowedModules: ['right'] })
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['a.js'], add: true }), { message: /^stasis\.config\.json: disallowedModules refuses right@2\.0\.0 at node_modules\/right \("right"\) -- recorded in stasis\.code\.br already$/u })
}))

test('bundleCommand --add --lockfile holds what the lockfile on disk records to the config\'s rules too, beyond its bundle', withTmp(async (t, tmp) => {
  project(tmp)
  await bundleCommand({ cwd: tmp, entries: ['a.js'], lockfile: 'stasis.lock.json' })
  // A lockfile recording more than the bundle beside it: b.js's graph too.
  await bundleCommand({ cwd: tmp, entries: ['b.js'], output: 'b.br', lockfile: 'b.lock.json' })
  const file = join(tmp, 'stasis.lock.json')
  const recorded = readLockfile(file).merge(readLockfile(join(tmp, 'b.lock.json'))).serialize()
  writeFileSync(file, recorded)
  configure(tmp, { disallowedModules: ['right'] })
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['a.js'], add: true, lockfile: 'stasis.lock.json' }), {
    message: /^stasis\.config\.json: disallowedModules refuses right@2\.0\.0 at node_modules\/right \("right"\) -- recorded in stasis\.lock\.json already$/u,
  })
  t.assert.equal(readFileSync(file, 'utf8'), recorded)
}))

test('readConfigEntries reads an entry\'s rules apart from its flags', withTmp((t, tmp) => {
  project(tmp, { entries: { 'a.js': { jsx: true, allowedModules: ['left'] }, 'b.js': {} } })
  t.assert.deepStrictEqual([...readConfigEntries(tmp)].map(([entry, { values, policy }]) => [entry, values, policy?.key]), [
    ['a.js', { jsx: true }, JSON.stringify({ allowedModules: ['left'] })],
    ['b.js', {}, undefined],
  ])
  configure(tmp, { entries: { 'a.js': { allowedModules: 'left' } } })
  t.assert.throws(() => readConfigEntries(tmp), { message: 'stasis.config.json: entries "a.js": allowedModules must be an array of non-empty strings' })
}))

const buildsOf = (cwd, entries) => bundlePlan({ cwd, entries, values: {}, config: readConfigEntries(cwd) }).builds

test('bundlePlan builds entries held to different rules apart, the same ones together', withTmp((t, tmp) => {
  project(tmp, { entries: { 'a.js': { allowedModules: ['left'] }, 'b.js': { allowedModules: ['left'] }, 'src/util.js': {} } })
  t.assert.deepStrictEqual(buildsOf(tmp, ['a.js', 'b.js', 'src/util.js']).map(({ entries, policy }) => [entries, policy?.label]), [
    [['a.js', 'b.js'], 'stasis.config.json: entries "a.js", "b.js"'],
    [['src/util.js'], undefined],
  ])
}))

test('bundleCommand holds each entry\'s build to its own rules and the config\'s, every rule on its own', withTmp(async (t, tmp) => {
  project(tmp)
  for (const [config, message] of [
    // An entry's rule is its own build's: b.js reaches `right`, which a.js's alone refuses.
    [{ entries: { 'a.js': { disallowedModules: ['right'] }, 'b.js': {} } }, null],
    [{ entries: { 'a.js': {}, 'b.js': { disallowedModules: ['right'] } } },
      'stasis.config.json: entries "b.js": disallowedModules refuses right@2.0.0 at node_modules/right ("right")'],
    // The config's rule is every entry's: an entry allowing it doesn't take it back.
    [{ disallowedModules: ['right'], entries: { 'a.js': {}, 'b.js': { allowedModules: ['right'] } } },
      'stasis.config.json: disallowedModules refuses right@2.0.0 at node_modules/right ("right")'],
    [{ disallowedPaths: ['test'], entries: { 'a.js': {}, 'b.js': { allowedPaths: ['.'] } } },
      'stasis.config.json: disallowedPaths refuses test/fixture.js ("test")'],
    // An allowlist of each is met on its own: the config's by the union, an entry's by its build.
    [{ allowedModules: ['left', 'right'], entries: { 'a.js': { allowedModules: ['left'] }, 'b.js': { allowedModules: ['right'] } } }, null],
    [{ allowedModules: ['left'], entries: { 'a.js': { allowedModules: ['left'] }, 'b.js': { allowedModules: ['right'] } } },
      'stasis.config.json: allowedModules does not allow right@2.0.0 at node_modules/right'],
    [{ allowedModules: ['left', 'right'], entries: { 'a.js': { allowedModules: ['right'] }, 'b.js': {} } },
      'stasis.config.json: entries "a.js": allowedModules does not allow left@1.0.0 at node_modules/left'],
    // An entry's rules are checked against its own graph, never the `extra` the bundle adds once.
    [{ extra: ['test'], entries: { 'a.js': { disallowedPaths: ['test'] }, 'b.js': {} } }, null],
    [{ extra: ['test'], disallowedPaths: ['test'], entries: { 'a.js': {}, 'b.js': {} } },
      'stasis.config.json: disallowedPaths refuses test/fixture.js ("test")'],
  ]) {
    configure(tmp, config)
    const refusal = await bundleCommand({ cwd: tmp, builds: buildsOf(tmp, ['a.js', 'b.js']) }).then(() => null, (error) => error.message)
    t.assert.equal(refusal, message, JSON.stringify(config))
  }
}))

test('CLI: stasis bundle alone holds the entries stasis.config.json names to their rules', withTmp((t, tmp) => {
  project(tmp, { entries: { 'a.js': {}, 'b.js': { disallowedPaths: ['test/*.js'] } } })
  const r = runCliSync(['bundle'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /stasis\.config\.json: entries "b\.js": disallowedPaths refuses test\/fixture\.js \("test\/\*\.js"\)/u)
  noBundle(t, tmp)
}))

test('buildVfsBundle (stasis github-bundle) holds the bundle to the config\'s rules and each entry\'s', async (t) => {
  const projectOf = (config) => vfsOf({
    'package.json': json({ name: 'p', version: '1.0.0' }),
    'pnpm-lock.yaml': lockfile('.'),
    'a.js': "require('./src/util.js')\n",
    'b.js': "require('./test/fixture.js')\n",
    'src/util.js': '',
    'test/fixture.js': '',
    'stasis.config.json': json(config),
  })
  await t.assert.rejects(buildVfsBundle({ vfs: projectOf({ disallowedPaths: ['test'] }), entries: ['b.js'] }), {
    message: 'buildVfsBundle: stasis.config.json: disallowedPaths refuses test/fixture.js ("test")',
  })
  await t.assert.rejects(buildVfsBundle({ vfs: projectOf({ entries: { 'a.js': {}, 'b.js': { allowedPaths: ['b.js', 'src'] } } }) }), {
    message: 'buildVfsBundle: stasis.config.json: entries "b.js": allowedPaths does not allow test/fixture.js',
  })
  const built = await buildVfsBundle({ vfs: projectOf({ allowedPaths: ['*.js', 'src', 'test'], entries: { 'a.js': { allowedPaths: ['a.js', 'src'] }, 'b.js': { disallowedPaths: ['src'] } } }) })
  t.assert.deepStrictEqual(pathsOf(built.bundle), ['a.js', 'b.js', 'src/util.js', 'test/fixture.js'])
})

test('bundleCommand and stasis run hold a dependency to the rules by the name it is installed under too', withTmp(async (t, tmp) => {
  // Its package.json names it `left`.
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0' },
    'a.js': "require('evil')\n",
    'node_modules/evil/package.json': { name: 'left', version: '1.0.0', main: 'index.js' },
    'node_modules/evil/index.js': 'module.exports = 1\n',
    'stasis.config.json': { disallowedModules: ['evil'] },
  })
  const message = 'stasis.config.json: disallowedModules refuses left@1.0.0 at node_modules/evil (installed as evil) ("evil")'
  await bundleRefused(t, tmp, ['a.js'], message)
  runRefused(t, tmp, 'a.js', message)
  configure(tmp, { allowedModules: ['left'] })
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['a.js'] }), { message: 'stasis.config.json: allowedModules does not allow left@1.0.0 at node_modules/evil (installed as evil)' })
  configure(tmp, { allowedModules: ['left', 'evil'] })
  await bundleCommand({ cwd: tmp, entries: ['a.js'] })
}))

// A project whose src/link.js links to secrets/key.js, src/dep.js to node_modules/evil's index.js, and
// src/nice.js to node_modules/nice's, whose package.json names it `evil`.
const linked = (dir, config) => layTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'a.js': '',
  'r.js': "require('node:fs').readFileSync(require('node:path').join(__dirname, 'src/link.js'))\n",
  'secrets/key.js': 'module.exports = "secret"\n',
  'node_modules/evil/package.json': { name: 'evil', version: '1.0.0' },
  'node_modules/evil/index.js': 'module.exports = 1\n',
  'node_modules/nice/package.json': { name: 'evil', version: '2.0.0' },
  'node_modules/nice/index.js': 'module.exports = 2\n',
  'src/link.js': { symlink: '../secrets/key.js' },
  'src/dep.js': { symlink: '../node_modules/evil/index.js' },
  'src/nice.js': { symlink: '../node_modules/nice/index.js' },
  'stasis.config.json': config,
})

test('a file stasis add names or sweeps is held to the rules as the file it links to too', withTmp((t, tmp) => {
  linked(tmp)
  for (const [rules, entry, message] of [
    [{ disallowedPaths: ['secrets'] }, 'src/link.js', 'disallowedPaths refuses src/link.js (a link to secrets/key.js) ("secrets")'],
    [{ allowedPaths: ['src', 'a.js'] }, 'src', 'allowedPaths allows none of 3 paths: src/dep.js (a link to node_modules/evil/index.js), src/link.js (a link to secrets/key.js), src/nice.js (a link to node_modules/nice/index.js)'],
    [{ disallowedModules: ['evil'] }, 'src/dep.js', 'disallowedModules refuses evil@1.0.0 at node_modules/evil (linked from src/dep.js) ("evil")'],
    // A link into a package is held to the rules by both its names too: its package.json's, and its directory's.
    [{ allowedModules: ['nice'] }, 'src/nice.js', 'allowedModules does not allow evil@2.0.0 at node_modules/nice (installed as nice) (linked from src/nice.js)'],
    [{ disallowedModules: ['evil'] }, 'src/nice.js', 'disallowedModules refuses evil@2.0.0 at node_modules/nice (installed as nice) (linked from src/nice.js) ("evil")'],
  ]) {
    configure(tmp, rules)
    t.assert.throws(() => addCommand({ cwd: tmp, entries: [entry] }), { message: `stasis.config.json: ${message}` })
  }
  // So does a State, as it records the link.
  t.assert.throws(() => stateIn(tmp, { lock: 'add' }).addFile(urlOf(tmp, 'src/nice.js'), { inferFormat: false }), { message: /disallowedModules refuses evil@2\.0\.0 at node_modules\/nice \(installed as nice\) \(linked from src\/nice\.js\)/u })
  noBundle(t, tmp)
}))

test('a file extra names, or a run reads, is held to the rules as the file it links to too', withTmp(async (t, tmp) => {
  linked(tmp, { disallowedPaths: ['secrets'], extra: ['src/link.js'] })
  const message = 'stasis.config.json: disallowedPaths refuses src/link.js (a link to secrets/key.js) ("secrets")'
  await bundleRefused(t, tmp, ['a.js'], message)
  runRefused(t, tmp, 'a.js', message)
  configure(tmp, { disallowedPaths: ['secrets'] })
  const read = runCliSync(['run', '--bundle=add', '--fs=sync', 'r.js'], { cwd: tmp })
  t.assert.ok(read.stderr.includes(message), read.stderr)
  noBundle(t, tmp)
  // A State records the link's path, refused as it is recorded.
  t.assert.throws(() => stateIn(tmp, { lock: 'add' }).addFile(urlOf(tmp, 'src/link.js'), { inferFormat: false }), { message })
}))
