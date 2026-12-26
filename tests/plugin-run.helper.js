// What the harnesses that run a bundler's build with its stasis plugin share (tests/<bundler>-run.helper.js, spawned by
// tests/<bundler>.test.js, one child per test, so that each gets a fresh State). The build's options come as env, JSON
// where they are no plain string:
//
// STASIS_TEST_PLUGIN_OPTIONS (JSON)  -- the plugin's options.
// STASIS_TEST_PRELOAD_OPTIONS (JSON) -- the preload State's, in place of the plugin's: a preload at one bundleFile and
//                                       a plugin at another (rule 6 / sidecar).
// STASIS_TEST_PRELOAD=0              -- no preload State, for the standalone / noop / hard-throw paths.
//
// By default there is a preload State, with the plugin's options, as there is under the real stasis loader: the
// plugin's resolvePluginState then reuses it (rules 3/5), so the tests that set neither exercise the unified lockfile,
// not a standalone plugin.

import { State } from '@exodus/stasis-core/state'

// STASIS_TEST_<name> of the env as JSON, undefined where unset.
export const jsonEnv = (name) => {
  const raw = process.env[`STASIS_TEST_${name}`]
  return raw ? JSON.parse(raw) : undefined
}

// The entries named on the command line, at most `max`.
export const entriesOf = (max = Infinity) => {
  const entries = process.argv.slice(2)
  if (entries.length === 0 || entries.length > max) throw new Error(`Usage: ${process.argv[1]} <entry>${max === 1 ? '' : ' [<entry>...]'}`)
  return entries
}

export const pluginOptions = jsonEnv('PLUGIN_OPTIONS')

// The options State takes too.
const STATE_OPTIONS = new Set(['scope', 'lock', 'bundle', 'bundleFile', 'debug', 'resources', 'childProcess'])

// To call before the plugin's module is imported. Constructing a preload State makes it State.preload.
export const preload = () => {
  if (process.env.STASIS_TEST_PRELOAD === '0') return
  const options = Object.entries(jsonEnv('PRELOAD_OPTIONS') ?? pluginOptions ?? {}).filter(([key]) => STATE_OPTIONS.has(key))
  void new State(process.cwd(), { preload: true, ...Object.fromEntries(options) })
}

// As the stasis loader does on exit.
export const writePreload = () => State.preload?.write()
