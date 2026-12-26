// Calls the StasisMetro worker transformer as a Metro worker would (Metro isn't installed), with the cwd as the project
// root, EXODUS_STASIS_* its options and EXODUS_STASIS_METRO_BASE_TRANSFORMER the transformer it wraps.
//
// Usage: node tests/metro-transformer-run.helper.js [<project-relative file>...], printing as JSON { cacheKey, results },
// what transform() returned for each file.
// STASIS_TEST_DISK_BYTES -- the bytes Metro read of each file, in place of its own.
// STASIS_TEST_TRANSFORMER_CONFIG (JSON) -- Metro's transformer config (default {}).
// STASIS_TEST_PRELOAD=1 -- first construct the preload State a worker has under `stasis run --child-process`.

import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'

import { State } from '@exodus/stasis-core/state'
import { getCacheKey, transform } from '../stasis/src/metro-transformer.js'

if (process.env.STASIS_TEST_PRELOAD === '1') void new State(process.cwd(), { preload: true })

const { STASIS_TEST_DISK_BYTES: diskBytes, STASIS_TEST_TRANSFORMER_CONFIG: configJson = '{}' } = process.env
const config = JSON.parse(configJson)
const results = await Promise.all(process.argv.slice(2).map((file) =>
  transform(config, process.cwd(), file, diskBytes === undefined ? readFileSync(file) : Buffer.from(diskBytes), { dev: false, platform: 'ios' })))
console.log(JSON.stringify({ cacheKey: getCacheKey(config), results }))
