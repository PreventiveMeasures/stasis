import { join } from 'node:path'

import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { readBundleJson, readJson } from './files.helper.js'

// index.js bundled in `dir` through a State, and by `mainFields` through the field resolver: each bundle's modules, and
// its lockfile's.
export const bundleBothWays = (dir, mainFields) => Promise.all([['state', {}], ['resolver', { mainFields }]].map(async ([label, options]) => {
  await bundleCommand({ cwd: dir, entries: ['index.js'], output: `${label}.br`, lockfile: `${label}.lock.json`, ...options })
  return { label, modules: readBundleJson(join(dir, `${label}.br`)).modules, locked: readJson(join(dir, `${label}.lock.json`)).modules }
}))
