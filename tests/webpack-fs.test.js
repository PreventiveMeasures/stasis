import { test } from 'node:test'

import { StasisWebpack } from '@exodus/stasis-plugins/webpack'
import { pluginGraphStaysInSidecar } from './fs-hooks.helper.js'

// A tapable Hook, as far as the plugin uses one, and `call`s it as webpack would.
const mkHook = () => {
  const fns = []
  return { tap: (_name, fn) => fns.push(fn), call: (arg) => { for (const fn of fns) fn(arg) } }
}

test('--fs does not record the StasisWebpack graph into main; the sidecar carries it', pluginGraphStaysInSidecar((options) => {
  const webpack = new StasisWebpack(options)
  return (entry, hello) => {
    // The hooks a capture taps, which webpack 4 and 5 both have. The inputFileSystem is wrapped, never read here.
    const compiler = { inputFileSystem: { readFile() {}, stat() {} }, hooks: { normalModuleFactory: mkHook(), watchRun: mkHook(), done: mkHook() } }
    const factory = { hooks: { beforeResolve: mkHook(), afterResolve: mkHook() } }
    webpack.apply(compiler)
    compiler.hooks.normalModuleFactory.call(factory)
    factory.hooks.afterResolve.call({ resourceResolveData: { path: entry }, rawRequest: './entry.js', contextInfo: {} })
    factory.hooks.afterResolve.call({ resourceResolveData: { path: hello }, rawRequest: './hello.js', contextInfo: { issuer: entry } })
  }
}))
