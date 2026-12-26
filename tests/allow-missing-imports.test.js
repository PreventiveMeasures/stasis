import { test } from 'node:test'
import { join } from 'node:path'

import { Config } from '@exodus/stasis-core/config'
import { parsePolicy } from '@exodus/stasis-core/policy'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { bundlePlan, readConfigEntries } from '../stasis/src/cmd/bundle-options.js'
import { buildGitHubBundle } from '../stasis/src/vfs-bundle.js'
import { readBundle, writeTree } from './files.helper.js'
import { fakeClient } from './vfs-bundle-github.helper.js'
import { json, lockfile } from './vfs.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// stasis.config.json's allowMissingImports: the specifiers of the imports a JS build may miss. A miss one matches fails
// no build, a static import's included, and is warned of nowhere.

const sourcesOf = (dir) => [...readBundle(join(dir, 'stasis.code.br')).sources.keys()].toSorted()

// a.mjs and c.mjs import `opt`, which isn't installed, statically, and a.mjs ./generated/schema.js, which isn't there;
// b.js requires `opt` where it catches the miss.
const project = (dir, config) => writeTree(dir, {
  'package.json': { name: 'app', version: '1.0.0' },
  'a.mjs': "import opt from 'opt'\nimport schema from './generated/schema.js'\nimport left from 'left'\nconsole.log(opt, schema, left)\n",
  'b.js': "try { require('opt') } catch {}\nrequire('left')\n",
  'c.mjs': "import opt from 'opt'\nconsole.log(opt)\n",
  'node_modules/left/package.json': { name: 'left', version: '1.0.0', main: 'index.js' },
  'node_modules/left/index.js': "module.exports = 'left'\n",
  'stasis.config.json': config,
})

test('allowMissingImports matches an import\'s specifier as written, or as a glob of specifiers', (t) => {
  const policy = parsePolicy('cfg', { allowMissingImports: ['opt', '@sentry/*', '**/generated/**', 'cloudflare?workers'] })
  for (const spec of ['opt', '@sentry/node', './generated/a.js', '../../generated/x/y.ts', 'cloudflare:workers']) t.assert.ok(policy.allowsMissing(spec), spec)
  for (const spec of ['opt/sub', '@sentry/node/esm', './generate/a.js', undefined]) t.assert.ok(!policy.allowsMissing(spec), spec)
  // The config's patterns, as any of its rules', and no artifact held to them.
  t.assert.throws(() => parsePolicy('cfg', { allowMissingImports: 'opt' }), { message: 'cfg: allowMissingImports must be an array of non-empty strings' })
  t.assert.throws(() => parsePolicy('cfg', { allowMissingImports: ['cloudflare:*'] }), /^Error: cfg: allowMissingImports: "cloudflare:\*" is not supported/u)
  const config = new Config({ env: {}, lock: 'add' })
  config.loadConfig(JSON.stringify({ allowMissingImports: ['opt'] }))
  config.policy.assert({ paths: ['node_modules/opt/index.js'], packages: [{ dir: 'node_modules/opt', name: 'opt', version: '1.0.0' }] })
  t.assert.throws(() => new Config({ env: {}, lock: 'add', allowMissingImports: ['opt'] }), /Unknown Config options: allowMissingImports/u)
})

// Through a State, and with the field resolver, without one.
for (const [resolution, options] of [['Node\'s resolution', {}], ['--mainFields', { mainFields: ['main'] }]]) {
  test(`bundleCommand fails no build on a miss allowMissingImports matches, a static import's too, and says nothing of it, by ${resolution}`, withTmp(async (t, tmp) => {
    const bundle = (entry) => bundleCommand({ cwd: tmp, entries: [entry], ...options })
    project(tmp, { allowMissingImports: ['opt'] })
    await t.assert.rejects(bundle('a.mjs'), {
      message: /^JS bundle would be broken at load time(?: \(mainFields\))?:\n {2}unresolved import \.\/generated\/schema\.js from a\.mjs \(MODULE_NOT_FOUND\)$/u,
    })
    project(tmp, { allowMissingImports: ['opt', '**/generated/**'] })
    const { warnings } = await captureWarningsAsync(async () => {
      await bundle('a.mjs')
      t.assert.deepStrictEqual(sourcesOf(tmp), ['a.mjs', 'node_modules/left/index.js'])
      await bundle('b.js')
    })
    t.assert.deepStrictEqual(warnings.filter((line) => line.includes('unresolved')), [])
  }))
}

test('bundleCommand allows an entry\'s build what its own allowMissingImports matches, beside the config\'s', withTmp(async (t, tmp) => {
  const plan = () => bundlePlan({ cwd: tmp, entries: ['a.mjs', 'c.mjs'], values: {}, config: readConfigEntries(tmp) }).builds
  project(tmp, { entries: { 'a.mjs': { allowMissingImports: ['opt', './generated/*'] }, 'c.mjs': {} } })
  await t.assert.rejects(bundleCommand({ cwd: tmp, builds: plan() }), {
    message: 'JS bundle would be broken at load time:\n  unresolved import opt from c.mjs (MODULE_NOT_FOUND)',
  })
  project(tmp, { allowMissingImports: ['opt'], entries: { 'a.mjs': { allowMissingImports: ['./generated/*'] }, 'c.mjs': {} } })
  await bundleCommand({ cwd: tmp, builds: plan() })
  t.assert.deepStrictEqual(sourcesOf(tmp), ['a.mjs', 'c.mjs', 'node_modules/left/index.js'])
}))

const github = (files) => buildGitHubBundle({ github: 'ExodusOSS/example', sha: 'a'.repeat(40), packageManager: 'pnpm', client: fakeClient(files) })

test('buildGitHubBundle (stasis github-bundle) fails no build on a miss the repo\'s allowMissingImports matches', async (t) => {
  const { bundle } = await github({
    'package.json': json({ name: 'p', version: '1.0.0', type: 'module' }),
    'pnpm-lock.yaml': lockfile('.'),
    'src/index.js': "import { env } from 'cloudflare:workers'\nimport schema from './generated/schema.js'\nexport default [env, schema]\n",
    'stasis.config.json': json({ allowMissingImports: ['cloudflare?workers', './generated/*'], entries: { 'src/index.js': {} } }),
  })
  t.assert.deepStrictEqual([...bundle.sources.keys()], ['src/index.js'])
})

// An extensionless import below an entry that imports `./a/c.ts`, which the entries don't tell: Node's resolution misses
// it, tsc's takes a/generated/b.ts.
test('a miss that resolves under --typescript is not allowed: bundle names the file, github-bundle builds with it', withTmp(async (t, tmp) => {
  const files = {
    'package.json': json({ name: 'app', version: '1.0.0', type: 'module' }),
    'stasis.config.json': json({ allowMissingImports: ['**/generated/**'], entries: { 'index.ts': {} } }),
    'index.ts': "import { c } from './a/c.ts'\nexport const v: number = c\n",
    'a/c.ts': "import { b } from './generated/b'\nexport const c: number = b\n",
    'a/generated/b.ts': 'export const b: number = 1\n',
  }
  writeTree(tmp, files)
  await t.assert.rejects(bundleCommand({ cwd: tmp, entries: ['index.ts'] }), {
    message: 'JS bundle would be broken at load time:\n  unresolved import ./generated/b from a/c.ts (MODULE_NOT_FOUND; resolves to a/generated/b.ts under --typescript)',
  })
  const { bundle } = await github({ ...files, 'pnpm-lock.yaml': lockfile('.') })
  t.assert.deepStrictEqual([...bundle.sources.keys()], ['index.ts', 'a/c.ts', 'a/generated/b.ts'])
}))
