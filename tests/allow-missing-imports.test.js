import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { parseBundleBytes } from '@exodus/stasis-core/brotli'
import { Config } from '@exodus/stasis-core/config'
import { missingAllower, parsePolicy } from '@exodus/stasis-core/policy'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { bundlePlan, readConfigEntries } from '../stasis/src/cmd/bundle-options.js'
import { buildGitHubBundle } from '../stasis/src/vfs-bundle.js'
import { fakeClient, json, lockfile } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// stasis.config.json's allowMissingImports: the specifiers of the imports a JS build may miss, at its top level and in
// each of its `entries`. A miss one matches fails no build, a static import's included, and is warned of nowhere; the
// bundle carries nothing for it, so it falls through at load time.

const writeTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content))
  }
}

const readBundle = (dir) => parseBundleBytes(readFileSync(join(dir, 'stasis.code.br')))
const sourcesOf = (dir) => [...readBundle(dir).sources.keys()].toSorted()

// a.mjs imports `opt`, which isn't installed, and ./generated/schema.js, which isn't there, statically; b.js requires
// `opt` where it catches the miss; c.mjs imports `opt` statically too. `left` is installed.
const project = (dir, config) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'a.mjs': "import opt from 'opt'\nimport schema from './generated/schema.js'\nimport left from 'left'\nconsole.log(opt, schema, left)\n",
  'b.js': "try { require('opt') } catch {}\nrequire('left')\n",
  'c.mjs': "import opt from 'opt'\nconsole.log(opt)\n",
  'node_modules/left/package.json': { name: 'left', version: '1.0.0', main: 'index.js' },
  'node_modules/left/index.js': "module.exports = 'left'\n",
  ...(config === undefined ? {} : { 'stasis.config.json': config }),
})

const OPT = /unresolved import opt from a\.mjs \(MODULE_NOT_FOUND\)/u
const SCHEMA = /unresolved import \.\/generated\/schema\.js from a\.mjs \(MODULE_NOT_FOUND\)/u
const unresolved = (warnings) => warnings.filter((line) => line.includes('unresolved'))

test('allowMissingImports matches an import\'s specifier as written, or as a glob of specifiers', (t) => {
  const allowed = missingAllower([null, parsePolicy('cfg', { allowMissingImports: ['opt', '@sentry/*', '**/generated/**', 'cloudflare:*', '#internal/{a,b}', '$env/**', '~/x', './w.js?worker'] })])
  for (const spec of ['opt', '@sentry/node', './generated/a.js', '../../generated/x/y.ts', 'cloudflare:workers', '#internal/a', '$env/static/private', '~/x', './w.js?worker']) {
    t.assert.equal(allowed(spec), true, spec)
  }
  // `*` stops at a `/`, and a relative specifier is matched as the source spells it, not by where it resolves.
  for (const spec of ['opt/sub', 'ops', '@sentry/node/esm', './generate/a.js', 'cloudflare', '#internal/c', '~/y', undefined]) {
    t.assert.equal(allowed(spec), false, spec)
  }
  // `foo/**` takes `foo` too, as a path pattern's `a/**` takes `a`.
  t.assert.equal(missingAllower([parsePolicy('cfg', { allowMissingImports: ['opt/**'] })])('opt'), true)
  // Each policy's own, the config's and an entry's alike.
  const both = missingAllower([parsePolicy('cfg', { allowMissingImports: ['a'] }), parsePolicy('entry', { allowMissingImports: ['b'] })])
  t.assert.deepStrictEqual(['a', 'b', 'c'].map(both), [true, true, false])
  t.assert.equal(missingAllower([null, parsePolicy('cfg', { excludeModules: ['opt'] })]), null)
})

test('parsePolicy refuses allowMissingImports that is no list of the patterns every glob reads alike', (t) => {
  t.assert.throws(() => parsePolicy('cfg', { allowMissingImports: 'opt' }), { message: 'cfg: allowMissingImports must be an array of non-empty strings' })
  t.assert.throws(() => parsePolicy('cfg', { allowMissingImports: [''] }), { message: 'cfg: allowMissingImports must be an array of non-empty strings' })
  for (const pattern of ['[ab]', 'a\\b', '!(a)', 'raw-loader!./x', 'a**', '{a,{b,c}}', '{a}']) {
    t.assert.throws(() => parsePolicy('cfg', { allowMissingImports: [pattern] }), {
      message: `cfg: allowMissingImports: ${JSON.stringify(pattern)} is not supported: use letters, digits, \`_.@+-:#~$\`, \`*\`, \`?\`, \`**\` and unnested \`{a,b}\``,
    }, pattern)
  }
  // A specifier's characters are no name's or path's.
  t.assert.throws(() => parsePolicy('cfg', { excludeModules: ['cloudflare:workers'] }), /^Error: cfg: excludeModules: "cloudflare:workers" is not supported: use letters, digits, `_\.@\+-`, /u)
})

test('Config takes allowMissingImports from stasis.config.json alone, which holds no artifact to anything', (t) => {
  const config = new Config({ env: {}, lock: 'add' })
  config.loadConfig(JSON.stringify({ allowMissingImports: ['opt', 'opt'] }))
  t.assert.equal(config.policy.key, JSON.stringify({ allowMissingImports: ['opt'] }))
  t.assert.equal(config.policy.allowsMissingImports, true)
  config.policy.assert({ paths: ['node_modules/opt/index.js'], packages: [{ dir: 'node_modules/opt', name: 'opt', version: '1.0.0' }] })
  config.policy.assertArtifact({ modules: new Map(), formats: new Map() }, { links: () => t.assert.fail('no link is looked up') })
  t.assert.throws(() => new Config({ env: {}, lock: 'add' }).loadConfig(JSON.stringify({ allowMissingImports: ['a[b]'] })), /allowMissingImports: "a\[b\]" is not supported/u)
  t.assert.throws(() => new Config({ env: {}, lock: 'add', allowMissingImports: ['opt'] }), /Unknown Config options: allowMissingImports/u)
})

test('bundleCommand fails no build on a miss allowMissingImports matches, a static import\'s too, and says nothing of it', withTmp(async (t, tmp) => {
  const builds = async (options) => {
    const what = JSON.stringify(options)
    project(tmp, {})
    const refused = await bundleCommand({ cwd: tmp, entries: ['a.mjs'], ...options }).then(() => t.assert.fail('refused'), (error) => error)
    t.assert.match(refused.message, OPT, what)
    t.assert.match(refused.message, SCHEMA, what)
    // Only those it matches.
    writeTree(tmp, { 'stasis.config.json': { allowMissingImports: ['opt'] } })
    const partly = await bundleCommand({ cwd: tmp, entries: ['a.mjs'], ...options }).then(() => t.assert.fail('refused'), (error) => error)
    t.assert.doesNotMatch(partly.message, OPT, what)
    t.assert.match(partly.message, SCHEMA, what)
    writeTree(tmp, { 'stasis.config.json': { allowMissingImports: ['opt', '**/generated/**'] } })
    const { warnings } = await captureWarningsAsync(() => bundleCommand({ cwd: tmp, entries: ['a.mjs'], ...options }))
    t.assert.deepStrictEqual(unresolved(warnings), [], what)
    t.assert.deepStrictEqual(sourcesOf(tmp), ['a.mjs', 'node_modules/left/index.js'], what)
    t.assert.equal(readBundle(tmp).imports.get('*').get('a.mjs').has('opt'), false, what)
    // A require() it matches, which misses with a warning, is said nothing of either.
    const required = await captureWarningsAsync(() => bundleCommand({ cwd: tmp, entries: ['b.js'], ...options }))
    t.assert.deepStrictEqual(unresolved(required.warnings), [], what)
    writeTree(tmp, { 'stasis.config.json': {} })
    const warned = await captureWarningsAsync(() => bundleCommand({ cwd: tmp, entries: ['b.js'], ...options }))
    t.assert.match(unresolved(warned.warnings).join('\n'), /fall through at load time:\n {2}require opt from b\.js \(MODULE_NOT_FOUND\)/u, what)
  }
  // Through a State, and with --mainFields' resolver, without one.
  await builds({})
  await builds({ mainFields: ['main'] })
}))

test('bundleCommand fails no build on a static import of a dependency excludeModules excludes where allowMissingImports matches it', withTmp(async (t, tmp) => {
  project(tmp, { excludeModules: ['left'], allowMissingImports: ['opt', '**/generated/**'] })
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['a.mjs'] }), {
    message: 'JS bundle would be broken at load time:\n  unresolved import left from a.mjs (excluded by excludeModules)',
  })
  project(tmp, { excludeModules: ['left'], allowMissingImports: ['opt', 'left', '**/generated/**'] })
  await bundleCommand({ cwd: tmp, entries: ['a.mjs'] })
  t.assert.deepStrictEqual(sourcesOf(tmp), ['a.mjs'])
}))

test('bundleCommand allows an entry\'s build what its own allowMissingImports matches, beside the config\'s', withTmp(async (t, tmp) => {
  const plan = () => bundlePlan({ cwd: tmp, entries: ['a.mjs', 'c.mjs'], values: {}, config: readConfigEntries(tmp) }).builds
  project(tmp, { entries: { 'a.mjs': { allowMissingImports: ['opt', './generated/*'] }, 'c.mjs': {} } })
  t.assert.equal(plan().length, 2, 'built apart')
  await t.assert.rejects(bundleCommand({ cwd: tmp, builds: plan() }), {
    message: 'JS bundle would be broken at load time:\n  unresolved import opt from c.mjs (MODULE_NOT_FOUND)',
  })
  project(tmp, { allowMissingImports: ['opt'], entries: { 'a.mjs': { allowMissingImports: ['./generated/*'] }, 'c.mjs': {} } })
  await bundleCommand({ cwd: tmp, builds: plan() })
  t.assert.deepStrictEqual(sourcesOf(tmp), ['a.mjs', 'c.mjs', 'node_modules/left/index.js'])
}))

test('buildGitHubBundle (stasis github-bundle) fails no build on a miss the repo\'s allowMissingImports matches', async (t) => {
  const client = (config) => fakeClient({
    'package.json': json({ name: 'p', version: '1.0.0', type: 'module' }),
    'pnpm-lock.yaml': lockfile('.'),
    'src/index.js': "import { env } from 'cloudflare:workers'\nimport schema from './generated/schema.js'\nexport default [env, schema]\n",
    ...(config !== undefined && { 'stasis.config.json': json(config) }),
  })
  const build = (config, options) => buildGitHubBundle({ github: 'ExodusOSS/example', sha: 'a'.repeat(40), packageManager: 'pnpm', client: client(config), entries: ['src/index.js'], ...options })
  const builds = async (options) => {
    await t.assert.rejects(build(undefined, options), {
      message: /^JS bundle would be broken at load time(?: \(mainFields\))?:\n {2}unresolved import cloudflare:workers from src\/index\.js \(MODULE_NOT_FOUND\)\n {2}unresolved import \.\/generated\/schema\.js from src\/index\.js \(MODULE_NOT_FOUND\)$/u,
    })
    const { result: { bundle }, warnings } = await captureWarningsAsync(() => build({ allowMissingImports: ['cloudflare:*', './generated/*'] }, options))
    t.assert.deepStrictEqual([...bundle.sources.keys()], ['src/index.js'], JSON.stringify(options))
    t.assert.deepStrictEqual(unresolved(warnings), [], JSON.stringify(options))
  }
  // One at a time, as each captures console.warn.
  await builds({})
  await builds({ mainFields: ['main'] })
  // An entry's own, as in stasis bundle.
  const { bundle } = await build({ entries: { 'src/index.js': { allowMissingImports: ['cloudflare:workers', '**/generated/**'] } } }, { entries: undefined })
  t.assert.deepStrictEqual([...bundle.sources.keys()], ['src/index.js'])
})

// An extensionless import below an entry that imports `./a/c.ts`, which the entries don't tell: Node's resolution misses
// it, tsc's takes src/a/generated/b.ts.
test('a miss that resolves under --typescript is none allowMissingImports allows: github-bundle builds with it then', async (t) => {
  const files = {
    'package.json': json({ name: 'p', version: '1.0.0', type: 'module' }),
    'pnpm-lock.yaml': lockfile('.'),
    'src/index.ts': "import { c } from './a/c.ts'\nexport const v: number = c\n",
    'src/a/c.ts': "import { b } from './generated/b'\nexport const c: number = b\n",
    'src/a/generated/b.ts': 'export const b: number = 1\n',
    'stasis.config.json': json({ allowMissingImports: ['**/generated/**'] }),
  }
  const { bundle } = await buildGitHubBundle({ github: 'ExodusOSS/example', sha: 'a'.repeat(40), packageManager: 'pnpm', client: fakeClient(files), entries: ['src/index.ts'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()], ['src/index.ts', 'src/a/c.ts', 'src/a/generated/b.ts'])
})

test('bundleCommand fails a miss allowMissingImports matches that resolves under --typescript, saying so', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'index.ts': "import { c } from './a/c.ts'\nexport const v: number = c\n",
    'a/c.ts': "import { b } from './generated/b'\nexport const c: number = b\n",
    'a/generated/b.ts': 'export const b: number = 1\n',
    'stasis.config.json': { allowMissingImports: ['**/generated/**'] },
  })
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['index.ts'] }), {
    message: 'JS bundle would be broken at load time:\n  unresolved import ./generated/b from a/c.ts (MODULE_NOT_FOUND; resolves to a/generated/b.ts under --typescript)',
  })
  await bundleCommand({ cwd: tmp, entries: ['index.ts'], typescript: true })
  t.assert.deepStrictEqual(sourcesOf(tmp), ['a/c.ts', 'a/generated/b.ts', 'index.ts'])
}))
