import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createFieldResolver, resolveConditions } from '../stasis/src/resolve-fields.js'
import { fixturePath } from './files.helper.js'

// The fixture the field resolver and the metro-resolver adapter are both tested over.
export const fx = fixturePath('resolve-fields')
export const entry = join(fx, 'src', 'entry.js')
export const fxPackage = (pkg, file) => join(fx, 'node_modules', pkg, file)

// The adapter runs the metro-resolver the project has. For the tests it is a workspace devDependency, found from the
// fixtures by the walk up. This is its real path, which its own dependencies resolve from, or null where not installed.
export const metroResolverDir = (() => {
  try {
    return realpathSync(dirname(createRequire(import.meta.url).resolve('metro-resolver/package.json')))
  } catch {
    return null
  }
})()
export const ifMetro = { skip: metroResolverDir ? false : 'metro-resolver not installed' }

export const posixRelative = (base, path) => relative(base, path).split(/[\\/]/u).join('/')

// A resolution as a path relative to `base`, or a marker.
export const shown = (base, resolved) => {
  if (resolved == null) return null
  if (resolved.empty) return '<empty>'
  if (resolved.builtin) return '<builtin>'
  return posixRelative(base, fileURLToPath(resolved.url))
}

// The built-in resolver as --mainFields drives it, or --metro with `metro`. `extras` are conditions beside its own. With
// no `platform` it probes no platform suffix, and for web no `.native`.
export const fieldResolver = ({ mainFields = ['react-native', 'browser', 'main'], extras = [], platform = null, metro = false } = {}) =>
  createFieldResolver({ conditions: resolveConditions('module', extras), mainFields, platform, preferNative: platform !== null && platform !== 'web', metro })
