import { realpathSync } from 'node:fs'
import { join } from 'node:path'

import { installFsHooks } from '../stasis-core/src/fs.js'
import { writeTree } from './files.helper.js'
import { capturing, fileURL } from './fs-state.helper.js'
import { withTmp } from './tmp.helper.js'

// The genuine `stasis run --fs` hooks (stasis-core/src/fs.js, internal, hence by its path), installed on node:fs as a run
// does: once, for the whole process. `state` is the State they capture into or serve from: with none they pass through,
// as for a test's own set-up and its cleanup. `aborted` is what a capture was aborted with.
export const hooks = { state: null, aborted: null }
installFsHooks({
  async: true,
  getState: () => hooks.state,
  markAborted: (err) => { hooks.aborted = err },
  isLoadingModule: () => false,
})

// A test body `fn(t, dir)`, which may set `hooks.state`, run in a temporary package of `files`.
export const withHooks = (files, fn) => withTmp(async (t, tmp) => {
  const dir = realpathSync(tmp)
  writeTree(dir, { 'package.json': { name: 'fs-hooks-fixture', version: '1.0.0', type: 'module' }, ...files })
  hooks.aborted = null
  try {
    await fn(t, dir)
  } finally {
    hooks.state = null
  }
})

// A test body that --fs doesn't record the module graph a bundler's plugin captures: into its own sidecar, beside the
// run's bundle ("main"). The plugin's read of a module comes before its addFile, so before a sidecar attests the file:
// what keeps it out of main is only that the plugin reads with the genuine reader (state-util.js's realReadFileSync),
// where installFsHooks rebinds a named import of node:fs. `plugin(options)` makes the plugin and returns what feeds it, as
// its bundler would, src/entry.js and the src/hello.js that imports.
export const pluginGraphStaysInSidecar = (plugin, preload) => withHooks({ 'src/entry.js': "import './hello.js'\n", 'src/hello.js': 'export const hello = 1\n' }, (t, dir) => {
  const main = capturing(dir, { preload: true, bundleFile: 'main.br', ...preload })
  const build = plugin({ scope: 'full', lock: 'add', bundle: 'add', bundleFile: join(dir, 'sidecar.br') })
  hooks.state = main
  build(join(dir, 'src/entry.js'), join(dir, 'src/hello.js'))
  for (const rel of ['src/entry.js', 'src/hello.js']) {
    t.assert.equal(main.attestedBySidecar(fileURL(dir, rel)), true, `sidecar should carry ${rel}`)
    t.assert.equal(main.getFsStat(fileURL(dir, rel)), undefined, `${rel} must not be recorded into main`)
  }
  t.assert.equal(hooks.aborted, null, 'no capture conflict should be raised')
})
