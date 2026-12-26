// Test harness: a rollup build with the StasisRollup plugin, the cwd its project root, into dist/, writing the stasis
// state after. See tests/plugin-run.helper.js for the options every such harness takes.
//
// Rollup core resolves only relative and absolute specifiers and parses only JS, so the build has stand-ins for the
// plugins a real config has beside this one (node-resolve, json, url), after StasisRollup, as it requires: capture
// resolves through them, and an asset's loader reads the disk itself.
//
// Usage: node tests/rollup-run.helper.js <entry>
// STASIS_TEST_ROLLUP_EXTERNAL (JSON array) -- rollup's `external`.

import { existsSync, readFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { rollup } from 'rollup'

import { entriesOf, jsonEnv, pluginOptions, preload, writePreload } from './plugin-run.helper.js'

const [entry] = entriesOf(1)
preload()
const { StasisRollup } = await import('../stasis/src/rollup.js')

// @rollup/plugin-node-resolve's, enough for the node_modules fixture. At bundle=load it is reached only for an edge the
// bundle does not attest.
const nodeResolve = {
  name: 'test-node-resolve',
  resolveId(source, importer) {
    if (!importer || source.startsWith('.')) return null
    const dir = resolve('node_modules', source)
    if (!existsSync(join(dir, 'package.json'))) return null
    return join(dir, JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).main)
  },
}

// @rollup/plugin-json's: a transform, so of whatever the load chain gave, attested bytes under bundle=load.
const json = {
  name: 'test-json',
  transform: (code, id) => (extname(id) === '.json' ? { code: `export default ${code.trim()}`, map: null } : null),
}

// @rollup/plugin-url's: it reads the file from disk itself, so bundle=load can't hand it the attested bytes.
const url = {
  name: 'test-url',
  load: (id) => (/\.(?:png|svg)$/u.test(id) ? `export default ${JSON.stringify(`${basename(id)}:${readFileSync(id).length}`)}` : null),
}

const bundle = await rollup({
  input: resolve(entry),
  plugins: [new StasisRollup(pluginOptions), nodeResolve, json, url],
  external: jsonEnv('ROLLUP_EXTERNAL'),
  logLevel: 'silent',
})
try {
  await bundle.write({ dir: 'dist', format: 'es' })
} finally {
  await bundle.close()
}

writePreload()
