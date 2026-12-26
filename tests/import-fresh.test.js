import { test } from 'node:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import { fixturePath, readBundleJson } from './files.helper.js'
import { probeResolveFromBundle } from './resolve-from-bundle.helper.js'
import { succeeds } from './stasis-run.helper.js'
import { withCopy } from './tmp.helper.js'

// The real import-fresh@3.3.1, vendored in the fixture with its dependencies. It drops a module from Node's cache by
// `delete require.cache[require.resolve(id)]` and requires it again, and Node's ESM->CJS translator gives the CJS that a
// loader supplies a require() with no `cache`, which stasis's restores.
test('run --bundle=load runs the real import-fresh package from a bundle (node:59666)', withCopy(fixturePath('import-fresh'), async (t, tmp) => {
  // counter.cjs by two cached requires, then two fresh ones.
  const save = await succeeds(t, tmp, 'run --lock=add --bundle=add --bundle-file=snapshot.br src/entry.cjs')
  t.assert.equal(save.stdout, '[1,1,2,3]\n')
  const names = new Set(Object.values(readBundleJson(join(tmp, 'snapshot.br')).modules).map((m) => m.name))
  for (const pkg of ['import-fresh', 'resolve-from', 'parent-module', 'callsites']) {
    t.assert.ok(names.has(pkg), `bundle should capture ${pkg}; got ${[...names].join(', ')}`)
  }

  // import-fresh finds its target by resolve-from and parent-module, for which a Node that looks for it on disk will not
  // do. commonjs.test.js covers the require.cache on every Node.
  if (!(await probeResolveFromBundle())) {
    t.diagnostic(`skipping bundle-only import-fresh load on ${process.version} (Node loader limitation)`)
    return
  }
  rmSync(join(tmp, 'node_modules'), { recursive: true })
  const load = await succeeds(t, tmp, 'run --lock=frozen --bundle=load --bundle-file=snapshot.br src/entry.cjs')
  t.assert.equal(load.stdout, '[1,1,2,3]\n')
}))
