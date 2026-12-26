import { test } from 'node:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Bundle } from '@exodus/stasis-core/bundle'
import { extractCommand } from '@exodus/stasis-core/extract'
import { readBundle, writeBundleJson, writeJson, writeTree } from './files.helper.js'
import { runCli, runCoreCli } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// The files no bundle may carry, in the project or in any package: package manager hooks and configs, Yarn PnP files, git
// metadata, and a stasis lockfile (bundle-lockfile.test.js has its producers), which extracted would replace the one a
// frozen extract checks the bundle against, or a build is held to, or root a stasis project of its own. Bundle refuses
// them both ways, so every producer and every reader does.

const EXTS = ['js', 'ts', 'mjs', 'mts', 'cjs', 'cts']
const FORBIDDEN = [
  ...EXTS.flatMap((ext) => [`.npm-extension.${ext}`, `.pnpmfile.${ext}`, `pnpmfile.${ext}`]),
  '.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml', '.bunfig.toml', '.pnp.cjs', '.pnp.js', '.pnp.loader.mjs', '.pnp.data.json',
  '.git', '.git/config', '.git/hooks/post-checkout',
  'stasis.lock.json', 'Stasis.Lock.json', 'app.stasis.lock.json', 'a.b.stasis.lock.json', '.stasis.lock.json', 'APP.Stasis.Lock.JSON',
]
const LOOKALIKES = [
  'npm-extension.mjs', '.npm-extension', '.npm-extension.json', '.npm-extension.jsx', '.npm-extension.mjs.map', 'a.npm-extension.mjs', '.npm-extension.mjs/index.js',
  '.pnpmfile', '.pnpmfile.cjsx', 'my.pnpmfile.cjs', '..pnpmfile.cjs', 'pnpmfile', 'pnpmfile.jsx', 'my-pnpmfile.js', 'pnpmfiles.js',
  'npmrc', '.npmrc.bak', 'my.npmrc', '.npmrc/index.js', 'yarnrc', '.yarnrc.yaml', '.yarnrc.yml.bak', 'bunfig', 'bunfig.json', 'my-bunfig.toml',
  'pnp.cjs', '.pnp.mjs', '.pnp.data.js', '.pnp.loader.cjs', '.pnp.cjs.map',
  '.gitignore', '.gitattributes', '.gitmodules', '.github/workflows/ci.yml', 'git/config', '.git.js', 'a.git/config', '.gits/config',
  'stasis.lock.json.bak', 'stasis.lock.jsonc', 'my-stasis.lock.json',
]

// Forbidden in a dependency only.
const IN_PACKAGE = ['pnpm-workspace.yaml', '.env', '.env.local', '.env.production.local', 'prod.env']
const IN_PACKAGE_LOOKALIKES = ['pnpm-workspace.yml', 'pnpm-workspace.json', 'my-pnpm-workspace.yaml', '.envrc', 'env', '.environment', 'x.env.bak', '.env.local/index.js']

const refusal = (key) => new RegExp(`bundle: ${key.replaceAll('.', '\\.')} is a file no bundle may carry`)

const DEP = 'node_modules/dep/'

// The packages of an app of src/a.js and a file at `key`, its own or its dependency's.
const packagesWith = (key, content = 'export {}\n') => {
  const inDep = key.startsWith(DEP)
  return {
    '.': { name: 'app', version: '1.0.0', files: { 'src/a.js': 'a\n', ...(!inDep && { [key]: content }) } },
    ...(inDep && { 'node_modules/dep': { name: 'dep', version: '1.0.0', files: { [key.slice(DEP.length)]: content } } }),
  }
}
const bundleWith = (key) => new Bundle({ config: { scope: 'full' }, modules: new Map(Object.entries(packagesWith(key))), formats: new Map([['src/a.js', 'module'], [key, 'module']]) })
// The JSON of that bundle, which no Bundle would write.
const jsonWith = (key, content) => {
  const { '.': app, ...modules } = packagesWith(key, content)
  return JSON.stringify({ version: 1, config: { scope: 'full' }, entries: [], formats: {}, imports: {}, sources: { '.': app }, modules })
}
// A node_modules-scope bundle's, of the dependency's index.js and `name`.
const dependencyJson = (name) => ({ version: 1, config: { scope: 'node_modules' }, formats: {}, imports: {}, modules: { 'node_modules/dep': { name: 'dep', version: '1.0.0', files: { 'index.js': 'export {}\n', [name]: 'x\n' } } } })

const inDependency = (name) => [`${DEP}${name}`, `${DEP}lib/${name}`, `${DEP}${name.toUpperCase()}`]
const inProject = (name) => [name, `packages/x/${name}`]
const assertCarried = (t, key) => t.assert.ok(Bundle.parse(bundleWith(key).serialize()).sources.has(key), key)

test('Bundle.serialize and Bundle.parse refuse a forbidden name in any package, at any depth and in any case, a node_modules-scope or legacy v0 bundle included', (t) => {
  for (const name of FORBIDDEN) {
    for (const key of [...inDependency(name), ...inProject(name)]) {
      t.assert.throws(() => bundleWith(key).serialize(), refusal(key), key)
      t.assert.throws(() => Bundle.parse(jsonWith(key)), refusal(key), key)
      const v0 = { version: 0, config: { scope: 'full' }, sources: { 'src/a.js': 'a\n', [key]: 'export {}\n' }, formats: {}, imports: {} }
      t.assert.throws(() => Bundle.parse(JSON.stringify(v0)), refusal(key), `v0 ${key}`)
    }
    t.assert.throws(() => Bundle.parse(JSON.stringify(dependencyJson(name))), refusal(`${DEP}${name}`), name)
  }
  // One that only resembles one is a file like any other.
  for (const name of LOOKALIKES) for (const key of [`${DEP}${name}`, name]) assertCarried(t, key)
})

test('Bundle refuses a dependency\'s pnpm workspace manifest or env file, and carries the project\'s own', (t) => {
  for (const name of IN_PACKAGE) {
    for (const key of [...inDependency(name), `node_modules/.pnpm/dep@1.0.0/${DEP}${name}`]) t.assert.throws(() => bundleWith(key).serialize(), refusal(key), key)
    t.assert.throws(() => Bundle.parse(JSON.stringify(dependencyJson(name))), refusal(`${DEP}${name}`), name)
    for (const key of [...inProject(name), `x_node_modules/${name}`]) assertCarried(t, key)
  }
  for (const name of IN_PACKAGE_LOOKALIKES) assertCarried(t, `${DEP}${name}`)
})

test('extract refuses a bundle carrying a forbidden name, writing nothing', withTmp((t, tmp) => {
  const bundleFile = join(tmp, 'evil.code.br')
  const output = join(tmp, 'out')
  for (const name of [...FORBIDDEN, ...IN_PACKAGE]) {
    writeBundleJson(bundleFile, dependencyJson(name))
    t.assert.throws(() => extractCommand({ bundleFile, output }), (err) => err.message.includes('extract: not a valid stasis bundle: ') && refusal(`${DEP}${name}`).test(err.cause?.message), name)
    t.assert.ok(!existsSync(output), name)
  }
}))

// --- Producers ---

// An app importing dep, whose index.js imports its own `name`, or with `read`, reads it.
const writeProject = (dir, name, { read = false, resources } = {}) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0', type: 'module', dependencies: { dep: '1.0.0' } },
  'stasis.config.json': resources && { resources },
  'src/entry.js': "import dep from 'dep'\nexport default dep\n",
  [`${DEP}package.json`]: { name: 'dep', version: '1.0.0', type: 'module', main: 'index.js' },
  [`${DEP}index.js`]: read
    ? `import { readFileSync } from 'node:fs'\nexport default readFileSync(new URL('./${name}', import.meta.url), 'utf8')\n`
    : `import hook from './${name}'\nexport default hook\n`,
  [`${DEP}${name}`]: name.endsWith('.cjs') ? 'module.exports = {}\n' : name.endsWith('.json') ? '{}\n' : 'export default {}\n',
})

const assertRefused = async (t, dir, name, args, run = runCli) => {
  const { status, stderr } = await run(args, { cwd: dir })
  const where = `${name}: ${args.join(' ')}`
  t.assert.notEqual(status, 0, where)
  t.assert.match(stderr, refusal(`${DEP}${name}`), where)
  t.assert.ok(!existsSync(join(dir, 'stasis.code.br')), where)
}

// Each refuses by the one check every Bundle makes, which the tests above hold each name to: so here each name is refused
// by a run and by a bundle, and each producer refuses several names.
const PRODUCERS = {
  run: [
    ['run', '--lock=ignore', '--bundle=add', 'src/entry.js'],
    ['run', '--lock=ignore', '--dependencies', '--bundle=add', 'src/entry.js'],
  ],
  bundle: [
    ['bundle', '--output=stasis.code.br', 'src/entry.js'],
    ['bundle', '--scope=node_modules', '--output=stasis.code.br', 'src/entry.js'],
  ],
}

test('no producer ships a package\'s hook it imports: run and bundle refuse, writing nothing', withTmp(async (t, tmp) => {
  const names = ['.npm-extension.mjs', '.npm-extension.cjs', '.pnpmfile.cjs', 'pnpmfile.mjs', '.pnp.cjs', '.pnp.loader.mjs']
  await Promise.all(names.map(async (name, i) => {
    const dir = join(tmp, name)
    writeProject(dir, name)
    // Every pairing of a run and a bundle producer, over the names.
    await assertRefused(t, dir, name, PRODUCERS.run[i % 2])
    await assertRefused(t, dir, name, PRODUCERS.bundle[(i >> 1) % 2])
  }))
}))

test('no run ships a package\'s config or git metadata it reads, even one declared a resource, writing nothing', withTmp(async (t, tmp) => {
  const names = [['.npmrc', 'npmrc'], ['.yarnrc', 'yarnrc'], ['.yarnrc.yml', 'yml'], ['bunfig.toml', 'toml'], ['.pnp.data.json'], ['.git/config', 'config'], ['.git', 'git']]
  await Promise.all(names.map(async ([name, resource], i) => {
    const dir = join(tmp, name)
    writeProject(dir, name, { read: true, resources: resource && [resource] })
    await assertRefused(t, dir, name, [...PRODUCERS.run[i % 2].slice(0, -1), '--fs=sync', 'src/entry.js'])
  }))
}))

test('bundle and add refuse a dependency\'s pnpm workspace manifest or env file that extra or add names, and take the project\'s own', withTmp(async (t, tmp) => {
  await Promise.all(['pnpm-workspace.yaml', '.env'].map(async (name) => {
    const dir = join(tmp, name)
    writeProject(dir, 'index.js')
    for (const path of [name, `${DEP}${name}`]) writeFileSync(join(dir, path), 'x: 1\n')
    const configure = (extra) => writeJson(join(dir, 'stasis.config.json'), { resources: ['yaml', 'env'], extra })
    configure([`${DEP}${name}`])
    await assertRefused(t, dir, name, ['bundle', '--output=stasis.code.br', 'src/entry.js'])
    configure()
    await assertRefused(t, dir, name, ['add', `${DEP}${name}`], runCoreCli)
    configure([name])
    const own = await runCli(['bundle', '--output=stasis.code.br', 'src/entry.js'], { cwd: dir })
    t.assert.equal(own.status, 0, own.stderr)
    t.assert.ok(readBundle(join(dir, 'stasis.code.br')).sources.has(name), name)
  }))
}))

// --- How a key may be spelled ---

test('Bundle.parse refuses a forbidden name spelled through Unicode case folding', (t) => {
  for (const key of ['ſtasis.lock.json', 'a.ſtasis.lock.json', 'STASIS.LOCK.JSON']) {
    t.assert.throws(() => Bundle.parse(jsonWith(key)), refusal(key), JSON.stringify(key))
  }
})

test('Bundle.parse refuses a key or content that is not well-formed, holds a control character or is too long', (t) => {
  // HFS+ drops some, so that `.g\u200cit` is `.git` there.
  for (const key of ['a\ud800.js', 'a\u001b[2K.js', 'a\u202e.js', 'a\u2028.js', '.g\u200cit/config', '.npm\ufeffrc', 'a\u206a.js']) {
    t.assert.throws(() => Bundle.parse(jsonWith(key)), /not well-formed Unicode, or holds a control or formatting character/u, JSON.stringify(key))
  }
  t.assert.throws(() => Bundle.parse(jsonWith(`${'a'.repeat(256)}.js`)), /has a segment longer than 255/u)
  t.assert.throws(() => Bundle.parse(jsonWith(`${'a/'.repeat(2100)}a.js`)), /longer than 4096 bytes/u)
  t.assert.throws(() => Bundle.parse(jsonWith('src/c.js', "'\ud800'\n")), /holds content that is not well-formed Unicode/u)
  t.assert.ok(Bundle.parse(jsonWith('src/ok.js', "'\ufffd'\n")).sources.has('src/ok.js'))
})

test('Bundle.parse measures a key without a Buffer global, as a browser has none', (t) => {
  const name = `${'a'.repeat(200)}.js`
  const [long, tooLong] = [jsonWith(name), jsonWith(`${'a'.repeat(256)}.js`)]
  const saved = globalThis.Buffer
  globalThis.Buffer = undefined
  try {
    t.assert.ok(Bundle.parse(long).sources.has(name))
    t.assert.throws(() => Bundle.parse(tooLong), /has a segment longer than 255/u)
  } finally {
    globalThis.Buffer = saved
  }
})
