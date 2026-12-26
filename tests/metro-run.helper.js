// Drives the StasisMetro plugin with the cwd as the project root, spawned by tests/metro.helper.js. Metro isn't
// installed: this hands the plugin a module graph as Metro hands its serializer one, holding what the plugin reads of it.
// See tests/plugin-run.helper.js for the options every such harness takes.
//
// Usage: node tests/metro-run.helper.js <entry>, printing as JSON { served, signalFlush, config, input }: what the base
// serializer returned for each build, the flag that has the build's children flush their shard on SIGTERM, and, in
// 'withStasis' mode, the config it returned and the one it was given.
//
// STASIS_TEST_METRO_GRAPH (JSON, required) -- the module graph, its paths from the cwd:
//   deps: a module's path -> its imports, a specifier -> the target's path, null for one Metro didn't resolve, or
//     { to, ...data } with what the stasis worker transformer adds to a dependency (stasisAsWritten, stasisInserted).
//     A target that isn't listed is a module with no imports.
//   consumed: a module's path -> the imports a Babel plugin consumed, as the worker transformer carries them.
//   assets: the modules that are assets.
//   preModules: the polyfills and runtime Metro prepends.
// STASIS_TEST_METRO_MODE -- 'hook' (default), 'customSerializer' or 'withStasis'.
// STASIS_TEST_METRO_BUILDS -- how many times to serialize, as a dev server does on a rebuild (default 1).
// STASIS_TEST_METRO_CONFIG (JSON) -- the Metro config given to withStasis(), but for its serializer.

import { resolve } from 'node:path'

import { entriesOf, jsonEnv, pluginOptions, preload, writePreload } from './plugin-run.helper.js'

const [entry] = entriesOf(1)
const manifest = jsonEnv('METRO_GRAPH')
if (!manifest) throw new Error('metro-run.helper.js requires STASIS_TEST_METRO_GRAPH')

preload()
const { StasisMetro, withStasis } = await import('../stasis/src/metro.js')

const buildModule = (rel) => {
  const path = resolve(rel)
  // Metro >= 0.72 keys them by an opaque hash, so a plugin reading the key for the specifier must fail here too.
  const dependencies = new Map(Object.entries(manifest.deps[rel] ?? {}).map(([name, target], i) => {
    const { to, ...data } = target !== null && typeof target === 'object' ? target : { to: target }
    return [`dep${i}`, { absolutePath: to === null ? undefined : resolve(to), data: { name, ...data } }]
  }))
  const type = manifest.assets?.includes(rel) ? 'js/module/asset' : 'js/module'
  return { path, dependencies, output: [{ type, data: { stasisConsumed: manifest.consumed?.[rel] } }] }
}

const targets = Object.values(manifest.deps).flatMap(Object.values).map((target) => target?.to ?? target).filter((to) => to !== null)
const modules = [...new Set([...Object.keys(manifest.deps), ...targets])].map(buildModule)
const preModules = (manifest.preModules ?? []).map(buildModule)
const graph = {
  dependencies: new Map(modules.map((module) => [module.path, module])),
  entryPoints: new Set([resolve(entry)]),
  transformOptions: { platform: 'ios', dev: false, type: 'module' },
}

const baseSerializer = (entryPoint, pre, { dependencies }) => ({ code: `${dependencies.size} modules, ${pre.length} preModules`, map: '' })

const mode = process.env.STASIS_TEST_METRO_MODE ?? 'hook'
const report = { served: [] }
const serialize = (customSerializer) => {
  for (let i = 0; i < Number(process.env.STASIS_TEST_METRO_BUILDS ?? 1); i++) report.served.push(customSerializer(resolve(entry), preModules, graph, {}).code)
}

if (mode === 'withStasis') {
  report.input = { ...jsonEnv('METRO_CONFIG'), serializer: { customSerializer: baseSerializer } }
  report.config = withStasis(report.input, pluginOptions)
  serialize(report.config.serializer.customSerializer)
} else if (mode === 'customSerializer') {
  serialize(new StasisMetro(pluginOptions).customSerializer(baseSerializer))
} else {
  // experimentalSerializerHook, which Metro hands no preModules.
  new StasisMetro(pluginOptions).serializerHook(graph)
}

writePreload()

report.signalFlush = process.env.EXODUS_STASIS_SHARD_SIGNAL_FLUSH
console.log(JSON.stringify(report))
