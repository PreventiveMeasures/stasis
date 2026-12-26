import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { State } from '@exodus/stasis-core/state'

// What the tests of `stasis run --fs` on a State in-process share.

export const fileURL = (dir, ...rel) => pathToFileURL(join(dir, ...rel)).toString()

// A State of `dir` that captures into its `bundleFile`, and one that serves from it: frozen, so verifying what it serves
// against the lockfile's hashes.
export const capturing = (dir, { bundleFile = 'b.br', ...options } = {}) => new State(dir, { scope: 'full', lock: 'add', bundle: 'add', bundleFile: join(dir, bundleFile), ...options })
export const loading = (dir, { bundleFile = 'b.br', ...options } = {}) => new State(dir, { scope: 'full', lock: 'frozen', bundle: 'load', bundleFile: join(dir, bundleFile), ...options })
