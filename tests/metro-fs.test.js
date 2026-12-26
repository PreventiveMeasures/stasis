import { test } from 'node:test'

import { StasisMetro } from '@exodus/stasis-plugins/metro'
import { pluginGraphStaysInSidecar } from './fs-hooks.helper.js'

// The preload has the childProcess, as under `stasis run --child-process`: the plugin requires it (Metro transforms in
// worker processes), and its sidecar takes the preload's.
test('--fs does not record the StasisMetro graph into main; the sidecar carries it', pluginGraphStaysInSidecar((options) => {
  const metro = new StasisMetro(options)
  // A minimal ReadOnlyGraph of Metro's, as tests/metro-run.helper.js has it.
  return (entry, hello) => metro.serializerHook({
    dependencies: new Map([
      [entry, { path: entry, dependencies: new Map([['dep0', { absolutePath: hello, data: { name: './hello.js' } }]]) }],
      [hello, { path: hello, dependencies: new Map() }],
    ]),
    entryPoints: new Set([entry]),
  })
}, { childProcess: true }))
