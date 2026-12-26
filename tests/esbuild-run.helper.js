// Test harness: an esbuild build with the StasisEsbuild plugin, the cwd its project root, writing the stasis state after.
// See tests/plugin-run.helper.js for the options every such harness takes.
//
// Usage: node tests/esbuild-run.helper.js <entry> [<entry>...]

import { resolve, join } from 'node:path'
import { rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as esbuild from 'esbuild'

import { entriesOf, jsonEnv, pluginOptions, preload, writePreload } from './plugin-run.helper.js'

const entries = entriesOf()
preload()
const { StasisEsbuild } = await import('../stasis/src/esbuild.js')

// STASIS_TEST_ESBUILD_LOADER (JSON) -- optional esbuild `loader` map, e.g.
// { ".png": "file", ".svg": "file" } so the build mirrors a real asset-copying config.
const loader = jsonEnv('ESBUILD_LOADER')

// STASIS_TEST_ESBUILD_OUTDIR -- when set, esbuild writes its build output to this
// directory (instead of a throwaway tmpdir). Used by round-trip tests that need to
// compare capture-mode output against load-mode output byte-for-byte.
const outdirEnv = process.env.STASIS_TEST_ESBUILD_OUTDIR
const dist = outdirEnv ?? await mkdtemp(join(tmpdir(), 'stasis-esbuild-test-'))
const writeOutput = Boolean(outdirEnv)
// STASIS_TEST_ESBUILD_EXTERNAL (JSON array) -- optional esbuild `external` list,
// e.g. ["electron"] so the build externalizes a non-builtin module the way a real
// app config would (esbuild has no electron preset; externals are user-declared).
const external = jsonEnv('ESBUILD_EXTERNAL')
// STASIS_TEST_ESBUILD_PLATFORM -- esbuild `platform` (default node), e.g. browser so
// package.json `browser` maps apply.
const platform = process.env.STASIS_TEST_ESBUILD_PLATFORM ?? 'node'
// STASIS_TEST_ESBUILD_PLAIN=1 -- build without the plugin: the plain-esbuild baseline a
// capture build's output must match byte-for-byte. Combine with STASIS_TEST_PRELOAD=0.
const plain = process.env.STASIS_TEST_ESBUILD_PLAIN === '1'
try {
  await esbuild.build({
    entryPoints: entries.map((e) => resolve(process.cwd(), e)),
    bundle: true,
    outdir: dist,
    platform,
    format: 'esm',
    write: writeOutput,
    logLevel: 'silent',
    ...(loader ? { loader } : {}),
    ...(external ? { external } : {}),
    plugins: plain ? [] : [new StasisEsbuild(pluginOptions)],
  })
} finally {
  if (!writeOutput) await rm(dist, { recursive: true, force: true })
}

writePreload()
