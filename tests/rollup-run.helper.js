// Test harness: a rollup build with the StasisRollup plugin, the cwd its project root, writing the stasis state after.
// See tests/plugin-run.helper.js for the options every such harness takes.
//
// Rollup core resolves only relative/absolute specifiers and parses only JS, so the
// build includes minimal stand-ins for the sibling plugins a real config would have
// (node-resolve, @rollup/plugin-json, an asset loader) -- wired AFTER StasisRollup,
// the ordering the plugin requires. They also exercise the sibling-plugin chain:
// capture resolutions flow through ctx.resolve into the shim, and asset loads read
// the disk themselves exactly like @rollup/plugin-url would.
//
// Usage: node tests/rollup-run.helper.js <entry> [<entry>...]

import { existsSync, readFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { rollup } from 'rollup'

import { entriesOf, jsonEnv, pluginOptions, preload, writePreload } from './plugin-run.helper.js'

const entries = entriesOf()
preload()
const { StasisRollup } = await import('../stasis/src/rollup.js')

// Bare-specifier resolver stand-in (rollup core has none): main-field lookup under the
// project's node_modules, enough for the nm fixture. Runs after StasisRollup, so at
// capture it answers through the plugin's ctx.resolve and at bundle=load it is only
// reached for edges the bundle does not attest.
const nodeResolveShim = {
  name: 'test-node-resolve',
  resolveId(source, importer) {
    if (!importer || source.startsWith('.') || source.startsWith('/') || source.startsWith('\0')) return null
    if (source.startsWith('node:')) return null
    const dir = join(process.cwd(), 'node_modules', source)
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(pkgPath)) return null
    const target = join(dir, JSON.parse(readFileSync(pkgPath, 'utf8')).main ?? 'index.js')
    return existsSync(target) ? target : null
  },
}

// @rollup/plugin-json stand-in: same mechanics (a transform, so it consumes whatever
// the load chain produced -- attested bytes under bundle=load included).
const jsonShim = {
  name: 'test-json',
  transform(code, id) {
    if (extname(id) !== '.json') return null
    return { code: `export default ${code.trim()}`, map: null }
  },
}

// STASIS_TEST_ROLLUP_ASSETS=1 -- add an @rollup/plugin-url-style asset loader for
// png/svg/css/txt: reads the file from DISK itself (the behavior that makes attested replay
// impossible under bundle=load) and exports a deterministic content-derived string.
const assetShim = {
  name: 'test-assets',
  load(id) {
    const ext = extname(id)
    if (ext !== '.png' && ext !== '.svg' && ext !== '.css' && ext !== '.txt') return null
    const bytes = readFileSync(id)
    return `export default ${JSON.stringify(`asset:${basename(id)}:${bytes.length}`)}`
  },
}

// STASIS_TEST_ROLLUP_EXTERNAL (JSON array) -- rollup `external` list, e.g. ["electron"],
// so the build externalizes a non-builtin module the way a real app config would.
const external = jsonEnv('ROLLUP_EXTERNAL')

const plugins = [new StasisRollup(pluginOptions), nodeResolveShim, jsonShim]
if (process.env.STASIS_TEST_ROLLUP_ASSETS === '1') plugins.push(assetShim)

const bundle = await rollup({
  input: entries.map((e) => resolve(process.cwd(), e)),
  plugins,
  ...(external ? { external } : {}),
  logLevel: 'silent',
  onwarn: () => {},
})
try {
  // STASIS_TEST_ROLLUP_OUTDIR -- when set, rollup writes its build output to this
  // directory. Used by round-trip tests that need to compare capture-mode output
  // against load-mode output byte-for-byte; otherwise generate in-memory only.
  const outdir = process.env.STASIS_TEST_ROLLUP_OUTDIR
  if (outdir) await bundle.write({ dir: outdir, format: 'es' })
  else await bundle.generate({ format: 'es' })
} finally {
  await bundle.close()
}

writePreload()
