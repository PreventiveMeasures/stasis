import { describe, test } from 'node:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import { ASSETS, loadEnv, pluginOpts, pluginTests } from './plugin-tests.helper.js'
import { CONCURRENCY } from './spawn.helper.js'

const rollup = pluginTests({
  name: 'rollup',
  fixtures: 'esbuild',
  output: 'entry.js',
  esm: true,
  imported: (name) => new RegExp(`from '${name}'`),
  missing: /file not attested in bundle: file:.*\/src\/hello\.js/,
})
const { build, capture, load, fails, inFixture, cleanDir, defers, builtinsNotRedirected } = rollup

describe('StasisRollup (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  rollup.coreTests()
  rollup.sharedTests()
  rollup.lockTests()

  for (const [what, externals] of [['Node built-ins', ['node:constants', 'path']], ['user externals (electron)', ['electron']]]) {
    defers(`bundle=load defers ${what} to rollup instead of looking them up in the bundle`, externals, { STASIS_TEST_ROLLUP_EXTERNAL: JSON.stringify(externals) })
  }

  builtinsNotRedirected("bundle=load does not follow a tampered bundle's edge for a built-in", {
    async check(t, dir, env) {
      const emitted = await build(t, dir, env)
      for (const name of ['fs', 'node:fs']) t.assert.match(emitted, new RegExp(`from '${name}'`))
      t.assert.doesNotMatch(emitted, /greet/)
    },
  })

  // src/ is out of scope, and still loads from disk.
  test('node_modules scope bundle=load serves the package from the bundle after node_modules is deleted', inFixture('nm', async (t, dir) => {
    const env = { EXODUS_STASIS_LOCK: 'ignore', EXODUS_STASIS_SCOPE: 'node_modules' }
    const captured = await capture(t, dir, env)
    rmSync(join(dir, 'node_modules'), { recursive: true })
    t.assert.equal(await load(t, dir, env), captured)
  }))

  // A rollup asset plugin reads the file from disk in its own load hook, with no way to hand it the attested bytes.
  test('bundle=load refuses resource imports with a clear error (no unattested disk read)', inFixture('assets', async (t, dir) => {
    const env = pluginOpts({ resources: ASSETS })
    await capture(t, dir, env)
    const clean = cleanDir(dir)
    await fails(t, clean, { ...loadEnv(clean), ...env }, /bundle=load can't serve resource '.*\/src\/(?:logo\.png|icon\.svg)'/)
  }))
})
