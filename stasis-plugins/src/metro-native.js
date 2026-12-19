import { isUtf8 } from 'node:buffer'
import { basename, dirname, join, posix, relative, sep } from 'node:path'

import { NO_ENTRY, readJson } from '@exodus/stasis-core/bundle-util'
import { diskHost } from '@exodus/stasis-core/host'
import { CODE_EXTENSIONS, classifyFormat, isAutoExcludedDir, isBinaryPlist, isDotEnvFile, isExcludedNativeFile, isForbiddenFile, isNativeArtifact, metroFormat, nameFormat, pathExt, toPosix, upsert } from '@exodus/stasis-core/util'

// Shared by the Metro plugin's capture and `stasis bundle --metro` so the two carry the same files.

// Neither Metro's graph nor a run's loader carries setup_env.sh, which the RN CLI runs as every command starts.
export const AUTO_INCLUDES = ['@react-native-community/cli/setup_env.sh']

export function listing(dir, fs) {
  try {
    return fs.readdir(dir)
  } catch (err) {
    // Only an absent dir has no entries: one unreadable would drop native inputs without a word.
    if (NO_ENTRY.has(err?.code)) return []
    throw err
  }
}

// RN's podspecs run these at pod-install, so Metro never sees them; joined to RN's path, as its `exports` hides them.
export const RN_CORE_INCLUDE_FILES = ['sdks/hermes-engine/utils/replace_hermes_version.js']

// By name: RN scatters podspecs in subdirs `react-native config` misses.
const isPodspec = (name) => name.endsWith('.podspec') || name.endsWith('.podspec.json')

export function isExcludedNativeDir(name, { win32 = process.platform === 'win32' } = {}) {
  return !win32 && name === 'windows'
}

// Nested packages are attested separately; the rest is regenerated build output.
const NATIVE_BUILD_OUTPUT_DIRS = new Set(['node_modules', 'build', '.gradle', '.cxx', 'Pods', 'DerivedData'])
const isSkippedNativeWalkDir = (name) => NATIVE_BUILD_OUTPUT_DIRS.has(name) || isAutoExcludedDir(name) || isNativeArtifact(name)

export function classifyNativeCapture(name, { win32 = process.platform === 'win32', content } = {}) {
  // `.env` files carry secrets, and no bundle may carry a forbidden one: an automated capture must never sweep them in.
  if (isExcludedNativeFile(name, { win32 }) || isDotEnvFile(name) || isForbiddenFile(name)) return { action: 'skip' }
  // Metro owns JS-family files, but name-matched code is a native build input even where its tag is a Node format.
  if (nameFormat(name) === undefined && CODE_EXTENSIONS.has(pathExt(name))) return { action: 'skip' }
  const format = classifyFormat(name, { content })
  return format === undefined ? { action: 'resource' } : { action: 'code', format }
}

// The bytes only ever demote classifyNativeCapture's verdict.
export function refineNativeCapture(classified, name, content, resources = new Set()) {
  // A compiled tool (Hermes' `hermesc`), never source.
  if (pathExt(name) === '' && Buffer.isBuffer(content) && !isUtf8(content)) return { action: 'skip' }
  if (isBinaryPlist(name, content)) return { action: resources.has('plist') ? 'resource' : 'skip' }
  return classified
}

// As Metro's AssetPaths: `a@2x.png` is `a.png`'s, as is `a.ios.png` for ios, but `a.android.png` is its own asset.
const METRO_PLATFORM_FILE = /^(.+?)(?:\.([^.]+))?\.([^.]+)$/u
const METRO_ASSET_SCALE = /^(.+?)(?:@[\d.]+x)?$/u
function parseMetroAssetName(name, platform) {
  const match = METRO_PLATFORM_FILE.exec(name)
  if (match === null) return null
  const [, base, suffix, type] = match
  const ofPlatform = suffix === platform
  const [, root] = METRO_ASSET_SCALE.exec(suffix === undefined || ofPlatform ? base : `${base}.${suffix}`)
  return { asset: `${root}.${type}`, platform: ofPlatform ? platform : null }
}

export const FILE_STAT = { isFile: () => true }

export function bundleDirHost(state) {
  const dirs = Map.groupBy([...state.sources.keys(), ...state.resources.keys()], (rel) => posix.dirname(rel))
  return {
    readdir: (dir) => (dirs.get(toPosix(state.relative(dir)) || '.') ?? []).map((rel) => ({ name: posix.basename(rel) })),
    stat: () => FILE_STAT,
  }
}

// As Metro's getAbsoluteAssetRecord: the files it reads to build the asset module and copies out with it.
export function metroAssetFiles(path, platform = null, host = diskHost) {
  const own = parseMetroAssetName(basename(path), platform)
  if (own === null) return []
  const dir = dirname(path)
  const byPlatform = new Map()
  for (const { name } of host.readdir(dir)) {
    const parsed = parseMetroAssetName(name, platform)
    if (parsed?.asset !== own.asset || host.stat(join(dir, name))?.isFile() !== true) continue
    upsert(byPlatform, parsed.platform, () => []).push(join(dir, name))
  }
  return byPlatform.get(platform) ?? byPlatform.get(null) ?? []
}

export function looksNative(root, fs) {
  return fs.stat(join(root, 'ios')) !== null || fs.stat(join(root, 'android')) !== null || hasPodspec(root, fs)
}

function hasPodspec(dir, fs) {
  return listing(dir, fs).some((ent) => !ent.isSymbolicLink() &&
    (ent.isFile() ? isPodspec(ent.name) : ent.isDirectory() && !isSkippedNativeWalkDir(ent.name) && hasPodspec(join(dir, ent.name), fs)))
}

// As React Native codegen's filterJSFile.
const isCodegenSpec = (name) => /^(?:Native.+|.+NativeComponent)/u.test(name) && /\.(?:jsx?|tsx?)$/u.test(name) && !name.endsWith('.d.ts')

// Walked whole: a podspec may compile `cpp/` beside `ios/`.
export function* nativeInputs(root, fs, { resources = new Set(), skip = () => false } = {}) {
  yield* walk(root, true)
  for (const dir of codegenSources(root, fs)) yield* sources(dir)
  function* sources(dir) {
    for (const ent of listing(dir, fs)) {
      // As codegen skips a dot, node_modules or tests directory.
      if (ent.isSymbolicLink() || ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name.startsWith('__tests')) continue
      const file = join(dir, ent.name)
      if (ent.isDirectory()) yield* sources(file)
      else if (ent.isFile() && isCodegenSpec(ent.name) && !skip(file)) yield { file, source: fs.readFile(file), action: 'code', format: metroFormat(file) }
    }
  }
  function* walk(dir, atRoot) {
    for (const ent of listing(dir, fs)) {
      if (ent.isSymbolicLink()) continue
      const file = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (!isSkippedNativeWalkDir(ent.name) && !(atRoot && isExcludedNativeDir(ent.name))) yield* walk(file, false)
        continue
      }
      if (!ent.isFile() || isNativeArtifact(ent.name) || skip(file)) continue
      const byName = classifyNativeCapture(ent.name)
      if (byName.action === 'skip') continue
      const source = fs.readFile(file)
      const { action, format } = refineNativeCapture(byName, ent.name, source, resources)
      if (action !== 'skip') yield { file, source, action, format }
    }
  }
}

function codegenSources(root, fs) {
  const config = readJson(join(root, 'package.json'), fs)?.codegenConfig
  const named = [config?.jsSrcsDir, ...(Array.isArray(config?.libraries) ? config.libraries.map((library) => library?.jsSrcsDir) : [])]
  return named.filter((dir) => typeof dir === 'string' && dir !== '').map((dir) => packageDir(root, dir, fs)).filter((dir) => dir !== null)
}

// Through no link, as the walk follows none.
function packageDir(root, rel, fs) {
  let dir = root
  for (const name of relative(root, join(root, rel)).split(sep)) {
    if (name === '') continue
    if (!listing(dir, fs).some((ent) => ent.name === name && ent.isDirectory())) return null
    dir = join(dir, name)
  }
  return dir
}

// `name` or `@scope/name`, which a path can't climb out with.
const PACKAGE_NAME = /^(?:@[^/\\@.][^/\\]*\/)?[^/\\@.][^/\\]*$/u

// As `react-native config` reads them, but as data: what a react-native.config.js changes isn't seen.
export function linkedPackages(projectDir, fs) {
  const manifest = readJson(join(projectDir, 'package.json'), fs)
  const listed = (field) => (manifest?.[field] && typeof manifest[field] === 'object' ? Object.keys(manifest[field]) : [])
  const names = new Set(['dependencies', 'peerDependencies', 'devDependencies'].flatMap(listed))
  const dirs = []
  for (const name of names) {
    if (!PACKAGE_NAME.test(name)) continue
    for (let dir = projectDir; ; dir = dirname(dir)) {
      const found = join(dir, 'node_modules', name)
      if (fs.stat(found)?.isDirectory()) {
        dirs.push(found)
        break
      }
      if (dirname(dir) === dir) break
    }
  }
  return dirs
}

export function linkedNativePackages(projectDir, fs) {
  return linkedPackages(projectDir, fs).filter((dir) => looksNative(dir, fs))
}
