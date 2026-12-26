import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { writeTree } from './files.helper.js'
import { runCli } from './spawn.helper.js'

// Whether this Node resolves, by the require.resolve() of a CommonJS module served from a bundle, a file that isn't on
// disk. From 24.15 to 26.2 it doesn't: the ESM->CJS translator's require.resolve ends in a resolveSync() that skips the
// hooks, so stats the disk (lib/internal/modules/esm/translators.js). 24.14 goes by Module._resolveFilename, which the
// loader patches, and 26.3+ gives the path recorded in the bundle. A require() of it is served on all of them. Probed,
// as the range is a fragile one.
export const probeResolveFromBundle = async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'stasis-resolve-probe-'))
  try {
    writeTree(cwd, {
      'package.json': { name: 'probe', version: '1.0.0', private: true },
      'pnpm-workspace.yaml': 'packages: []\n',
      'index.mjs': "import './r.cjs'\n",
      'r.cjs': "require.resolve('pd')\n",
      'node_modules/pd/package.json': { name: 'pd', version: '1.0.0', main: 'index.js' },
      'node_modules/pd/index.js': 'module.exports = 1\n',
    })
    const save = await runCli(['run', '--lock=add', '--bundle=add', '--bundle-file=p.br', 'index.mjs'], { cwd })
    if (save.status !== 0) return false
    rmSync(join(cwd, 'node_modules'), { recursive: true })
    const load = await runCli(['run', '--lock=frozen', '--bundle=load', '--bundle-file=p.br', 'index.mjs'], { cwd })
    return load.status === 0
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
