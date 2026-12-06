import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

import { Bundle } from '@exodus/stasis-core/bundle'
import { State } from '@exodus/stasis-core/state'
import { sha512integrity } from '@exodus/stasis-core/state-util'
import { bundlerLookupOf, CONFIG_FILE, entryGlob, parseKey, hasNodeModulesSegment, isGlobPattern, isPlainObject, JS_EXTENSIONS, toPosix, viteResolutionOf } from '@exodus/stasis-core/util'
import { StasisEsbuild } from '@exodus/stasis-plugins/esbuild'
import { bundleDirHost } from '@exodus/stasis-plugins/metro-native'
import { assetsDestFiles } from '@preventive/rn/assets-dest.js'
import { assetData, assetModule } from '@preventive/rn/metro-assets.js'
import { HERMES_UNSUPPORTED, createBabelConfigTransform, createHermesTransform } from '../babel.js'
import { METRO_RELEASE_DEFINE, PRODUCTION_DEFINE } from '../define.js'
import { FLOW_EXTS, hasFlowPragma, stripFlow } from '../flow.js'
import { assetRegistryResolver } from '../metro-resolver.js'
import { parseFileWithKind } from '../parse.js'
import { getParser, nodeConditions, syntaxErrors } from '../scan.js'
import { writeFile } from './output.js'

export function bundleFromLockfile(lockfile, { root }) {
  const read = (file) => {
    try {
      return readFileSync(resolve(root, file))
    } catch (cause) {
      throw new Error(`stasis: file attested by the lockfile is missing on disk: ${file}`, { cause })
    }
  }
  return Bundle.fromLockfile(lockfile, { read, integrityOf: sha512integrity })
}

// An allowlist, so that a bundle format added later fails closed here rather than in a cryptic esbuild error.
const BUILDABLE_FORMATS = new Set([
  'module', 'commonjs', 'json', 'module-typescript', 'commonjs-typescript', 'generic-javascript', 'generic-typescript',
  'css', 'resource', 'resource:base64', 'directory', 'stat:file', 'stat:directory',
])

async function importEsbuild() {
  let mod
  try {
    mod = await import('esbuild')
  } catch (cause) {
    if (cause?.code !== 'ERR_MODULE_NOT_FOUND' && cause?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw cause
    const globalMain = resolveGlobalEsbuild()
    if (!globalMain) {
      throw new Error('stasis build requires esbuild, which could not be found', { cause })
    }
    mod = await import(pathToFileURL(globalMain).href)
  }
  // A globally-imported CJS copy may land its exports on `default`.
  return typeof mod.build === 'function' ? mod : mod.default
}

function resolveGlobalEsbuild() {
  for (const [cmd, args] of [['npm', ['root', '-g']], ['pnpm', ['root', '-g']], ['yarn', ['global', 'dir']]]) {
    let out
    try {
      out = spawnSync(cmd, args, { encoding: 'utf8' })
    } catch {
      continue
    }
    const base = out?.status === 0 ? out.stdout?.trim() : undefined
    if (!base) continue
    // `npm/pnpm root -g` print the global node_modules; `yarn global dir` a dir whose node_modules holds them.
    for (const nm of [base, join(base, 'node_modules')]) {
      if (!existsSync(join(nm, 'esbuild', 'package.json'))) continue
      try {
        return createRequire(join(nm, 'noop.js')).resolve('esbuild')
      } catch { /* try the next */ }
    }
  }
  return undefined
}

// Only it and what it reaches must be buildable: another entry or a `stasis add` attachment doesn't block it.
function buildableEntry(artifact, entryArg, { cwd, root, label }) {
  if (artifact.config.scope !== 'full') {
    throw new Error(
      `stasis build requires a full-scope artifact; ${label} is scope='${artifact.config.scope}'`
    )
  }
  if (artifact.entries.size === 0) throw new Error(`stasis build: ${label} declares no entries to build`)
  const recorded = [...artifact.entries]
  const list = recorded.map((e) => `  ${e}`).join('\n')
  let entry = recorded[0]
  if (entryArg === undefined) {
    if (recorded.length !== 1) throw new Error(`stasis build: ${label} has ${recorded.length} entry points; pass one as the second argument:\n${list}`)
  } else {
    const candidates = new Set([entryArg, entryArg.replace(/^\.\//u, ''), relative(root, resolve(cwd, entryArg)).split(sep).join('/')])
    entry = recorded.find((e) => candidates.has(e))
    if (entry === undefined) throw new Error(`stasis build: '${entryArg}' is not an entry point of ${label}; available:\n${list}`)
  }
  if (!JS_EXTENSIONS.has(extname(entry))) {
    throw new Error(`stasis build only builds JavaScript/TypeScript entries (esbuild); got non-JS entry '${entry}' in ${label}`)
  }
  // As esbuild loads them: every conditions bucket's edges, every platform's target (a Set visits what is added to it).
  const reachable = new Set([entry])
  for (const parent of reachable) {
    for (const byParent of artifact.imports?.values() ?? []) {
      for (const target of byParent.get(parent)?.values() ?? []) {
        for (const file of typeof target === 'string' ? [target] : target.values()) reachable.add(file)
      }
    }
  }
  for (const [file, format] of artifact.formats ?? new Map()) {
    if (reachable.has(file) && !BUILDABLE_FORMATS.has(format)) {
      throw new Error(`stasis build only supports JavaScript/TypeScript bundles (esbuild); ${label} carries a '${format}' file (${file})`)
    }
  }
  return entry
}

function loadStateForBundle(root, bundle) {
  const state = new State(root, { bundle: 'load', lock: 'ignore', scope: bundle.config.scope, skipDiscovery: true })
  const served = Map.groupBy(bundle.sources, ([file]) => Bundle.isResourceFormat(bundle.formats.get(file)))
  state.sources = new Map(served.get(false))
  state.resources = new Map(served.get(true))
  state.formats = bundle.formats
  state.imports = bundle.imports
  state.entries = new Set(bundle.entries)
  // Not state.modules or state.executable: the load path reads neither.
  return state
}

const asNode = (extra) => (kind) => [...nodeConditions(kind.startsWith('require') ? 'require' : 'import', extra)]
// As the entry's build looks an edge up where builds resolve it apart: --metro's and a --mainFields build's by their
// conditions and mainFields, whatever esbuild's platform; else Node's (with its --conditions) under --platform=node, a
// bundler's otherwise.
function lookupOf({ metro, conditions, mainFields, platform }) {
  if (metro === undefined && mainFields === undefined) return { conditions: platform === 'node' ? asNode(conditions ?? []) : undefined }
  const bundled = bundlerLookupOf({ metro: metro !== undefined, conditions, mainFields })
  return { conditions: () => bundled.conditions, mainFields: bundled.mainFields }
}
// The flags naming each build a bundle keeps an edge apart for.
const lookupFlags = (keys) => keys.map((key) => {
  const { conditions, mainFields } = parseKey(key)
  const own = conditions.filter((condition) => condition !== 'module')
  return [...own.length > 0 ? [`--conditions=${own.join(',')}`] : [], `--mainFields=${mainFields.join(',')}`].join(' ')
})

const asBytes = (source) => (Buffer.isBuffer(source) ? source : Buffer.from(source))

// Verified by getFile.
const readCarried = (state, file) => asBytes(state.getFile(pathToFileURL(resolve(state.root, file)).toString()).source)

// From the artifact's bytes, never disk; its require of the registry added as Metro adds it.
function metroAssetResource(state, platform, built) {
  const listing = bundleDirHost(state)
  const registryFor = assetRegistryResolver(platform, state.sources)
  return (source, { path }) => {
    const rel = toPosix(state.relative(path))
    const host = {
      readdir: (dir) => listing.readdir(dir).map(({ name }) => name),
      readFile: (file) => (file === path ? asBytes(source) : readCarried(state, file)),
    }
    const data = assetData(path, { urlPath: rel, platform, host })
    const registry = registryFor(rel)
    state.addImport(pathToFileURL(path).href, registry.specifier, pathToFileURL(resolve(state.root, registry.file)).href)
    built.set(rel, data)
    return { contents: assetModule(data, registry.specifier), loader: 'js' }
  }
}

// As Metro's Babel builds a file: Flow stripped from a file marked `@flow`, else only where esbuild can't parse it.
function createFlowTransform(esbuild) {
  return async (source, { path, loader }) => {
    if (!FLOW_EXTS.has(extname(path))) return undefined
    const text = String(source)
    if (!hasFlowPragma(text)) {
      try {
        await esbuild.transform(text, { loader, sourcefile: path, logLevel: 'silent' })
        return undefined
      } catch { /* stripped below */ }
    }
    // oxc, as the scan checks it, so the build lowers what the bundle's scan lowered.
    const lang = loader === 'jsx' ? 'jsx' : 'js'
    const parses = (code) => syntaxErrors(getParser().parseSync(path, code, { sourceType: 'unambiguous', lang })).length === 0
    const { stripped } = stripFlow(text, path, parses, { removeEmptyImports: true })
    return stripped === undefined ? undefined : { contents: stripped, loader }
  }
}

const chainTransforms = (first, second) => async (source, file) => {
  const firstMade = await first(source, file)
  return (await second(firstMade?.contents ?? source, { ...file, loader: firstMade?.loader ?? file.loader })) ?? firstMade
}

// The entry's build's conditions and mainFields, as the artifact records them, where no flag names another build:
// what its imports are looked up by.
function withRecordedOptions(artifact, entry, flags, label) {
  const recorded = artifact.entryOptions?.get(entry)
  if (recorded === undefined || flags.conditions !== undefined || flags.mainFields !== undefined || flags.metro !== undefined) return flags
  const { conditions, mainFields } = recorded
  const shown = [...conditions ? [`--conditions=${conditions.join(',')}`] : [], ...mainFields ? [`--mainFields=${mainFields.join(',')}`] : []]
  console.warn(`[stasis] ${entry}: ${shown.join(' ')}, as ${label} records its build`)
  return { ...flags, conditions, mainFields, recorded: true }
}

// Only where the flags given, or the artifact's record of the entry's build, leave them unset (flow not under --babel,
// whose config compiles it).
function withConfigOptions(state, entry, flags) {
  if (!state.sources.has(CONFIG_FILE) && !state.resources.has(CONFIG_FILE)) return flags
  const carried = `stasis build: the artifact's ${CONFIG_FILE}`
  let config
  try {
    config = JSON.parse(readCarried(state, CONFIG_FILE).toString('utf8'))
  } catch (cause) {
    throw new Error(`${carried} is not valid JSON`, { cause })
  }
  const entries = config?.entries
  const shared = config?.define !== undefined
  const production = config?.production ?? false
  if (typeof production !== 'boolean') throw new Error(`${carried}: production must be true or false, got ${JSON.stringify(production)}`)
  if (entries !== undefined && !isPlainObject(entries)) throw new Error(`${carried}: entries must be an object`)
  // As `stasis bundle` names it.
  const what = (key) => `${carried}: entries ${JSON.stringify(key)}`
  const matches = (key) => isGlobPattern(key) && !hasNodeModulesSegment(entry) && posix.matchesGlob(entry, entryGlob(what(key), key))
  const keys = Object.keys(entries ?? {})
  const name = keys.find((key) => toPosix(relative(state.root, resolve(state.root, key))) === entry) ?? keys.find(matches)
  if (name === undefined && !shared && !production) return flags
  const options = name === undefined ? {} : entries[name]
  const named = what(name)
  if (!isPlainObject(options)) throw new Error(`${named} must be an object of options`)
  for (const flag of ['jsx', 'flow', 'metro', 'vite']) {
    if (options[flag] !== undefined && typeof options[flag] !== 'boolean') throw new Error(`${named}: ${flag} must be true or false`)
  }
  const stringsOf = (value = [], whose) => {
    if (typeof value !== 'string' && !(Array.isArray(value) && value.every((v) => typeof v === 'string'))) {
      throw new Error(`${whose} must be a string or an array of strings`)
    }
    return [value].flat()
  }
  const defineWhat = shared ? `${carried}: define` : `${named}: define`
  const own = shared ? keys.find((key) => isPlainObject(entries[key]) && Object.hasOwn(entries[key], 'define')) : undefined
  if (own !== undefined) throw new Error(`${defineWhat} can't be combined with entries ${JSON.stringify(own)}'s define`)
  const configured = {}
  for (const pair of stringsOf(shared ? config.define : options.define, defineWhat)) {
    const eq = pair.indexOf('=')
    if (eq <= 0) throw new Error(`${defineWhat} must be KEY=VALUE (got '${pair}')`)
    configured[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  // Beneath the config's other defines and the flags, as `stasis bundle` scans it.
  const produced = production ? Object.entries(PRODUCTION_DEFINE).filter(([key]) => !Object.hasOwn(configured, key) && !Object.hasOwn(flags.define, key)) : []
  let { loader, flow, define, metro } = flags
  const taken = []
  if (options.jsx === true && loader['.js'] === undefined) {
    loader = { ...loader, '.js': 'jsx' }
    taken.push('--loader=.js:jsx')
  }
  if (options.flow === true && !flow && !flags.babel) {
    flow = true
    taken.push('--flow')
  }
  const defined = Object.entries(configured).filter(([key]) => !Object.hasOwn(define, key)).map(([key, value]) => `--define=${key}=${value}`)
  define = { ...configured, ...define }
  if (!shared) taken.push(...defined)
  if (options.metro === true && !flags.recorded) {
    const platforms = [...new Set(stringsOf(options.platforms, `${named}: platforms`).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean))]
    if (platforms.length === 0) throw new Error(`${named} sets metro but names no platforms`)
    const choices = platforms.map((platform) => `--metro=${platform}`).join(' or ')
    const sets = `${CONFIG_FILE} bundles ${entry} for ${platforms.join(', ')}`
    if (metro === undefined && platforms.length > 1) throw new Error(`stasis build: ${sets}: pass ${choices}`)
    if (metro !== undefined && !platforms.includes(metro)) throw new Error(`stasis build: --metro=${metro}, but ${sets} alone: pass ${choices}`)
    if (metro === undefined) {
      metro = platforms[0]
      taken.push(`--metro=${metro}`)
    }
  }
  // Its build's conditions and mainFields, which its resolution of an edge builds resolve apart is looked up by.
  const listOf = (value, whose) => (value === undefined ? undefined : stringsOf(value, whose).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean))
  let { conditions, mainFields } = flags
  if (!flags.recorded && conditions === undefined && mainFields === undefined && options.metro !== true) {
    conditions = listOf(options.conditions, `${named}: conditions`)
    mainFields = listOf(options.mainFields, `${named}: mainFields`)
    // Beside its conditions, in the mode its define gives, as `stasis bundle` resolves it.
    if (options.vite === true) {
      const vite = viteResolutionOf(define['process.env.NODE_ENV'] === '"development"')
      conditions = [...new Set([...vite.conditions, ...conditions ?? []])]
      mainFields = vite.mainFields
    }
    const shown = [...conditions ? [`--conditions=${conditions.join(',')}`] : [], ...mainFields ? [`--mainFields=${mainFields.join(',')}`] : []]
    taken.push(...shown)
  }
  if (taken.length > 0) console.warn(`[stasis] ${entry}: ${taken.join(' ')}, as ${CONFIG_FILE}'s entries ${JSON.stringify(name)} sets`)
  if (shared && defined.length > 0) console.warn(`[stasis] ${entry}: ${defined.join(' ')}, as ${CONFIG_FILE}'s define sets`)
  if (produced.length > 0) {
    define = { ...Object.fromEntries(produced.map(([key, value]) => [key, JSON.stringify(value)])), ...define }
    console.warn(`[stasis] ${entry}: ${produced.map(([key, value]) => `--define=${key}=${JSON.stringify(value)}`).join(' ')}, as ${CONFIG_FILE}'s production sets`)
  }
  return { loader, flow, define, metro, conditions, mainFields }
}

// Run `stasis build` (doc/build.md). `external` only steers the specifiers the artifact doesn't record.
export async function buildCommand({
  cwd = process.cwd(), artifact, entry, output, format, platform = 'node', babel = false, flow = false, minify = false,
  sourcemap = false, define = {}, external = [], loader = {}, metro, assetsDest, conditions, mainFields,
} = {}) {
  if (!artifact) throw new Error('stasis build: an artifact (bundle or lockfile) is required')
  if (!output) throw new Error('stasis build: --output is required (a .js/.cjs/.mjs file, or a directory)')
  if (!Array.isArray(external)) throw new Error('stasis build: external must be an array of esbuild patterns')
  if (metro !== undefined && (typeof metro !== 'string' || !/^[^/,]+$/u.test(metro))) {
    throw new Error(`stasis build: --metro takes one platform to build for (got '${metro}')`)
  }
  if (flow && babel) {
    throw new Error("stasis build: --flow and --babel don't combine: pass one")
  }
  for (const [flag, list] of [['--conditions', conditions], ['--mainFields', mainFields]]) {
    if (list === undefined) continue
    if (!Array.isArray(list) || list.length === 0 || !list.every((name) => typeof name === 'string' && name !== '')) throw new Error(`stasis build: ${flag} must list at least one name`)
    if (metro !== undefined) throw new Error(`stasis build: ${flag} can't be combined with --metro, whose own it looks edges up by`)
  }
  if (conditions !== undefined && mainFields === undefined && platform !== 'node') {
    throw new Error('stasis build: --conditions alone names a Node build\'s, looked up under --platform=node: give a bundler\'s --mainFields too')
  }
  // --platform=hermes is stasis's target, esbuild's 'neutral': code downleveled to Hermes' dialect.
  const hermes = platform === 'hermes'
  format ??= hermes ? 'iife' : 'esm'
  if (hermes && format === 'esm') {
    throw new Error('stasis build: --platform=hermes cannot emit ESM; use --format=iife or cjs')
  }
  const artifactAbs = resolve(cwd, artifact)
  const { kind, artifact: parsed } = parseFileWithKind(artifactAbs)
  const root = dirname(artifactAbs)
  const selectedEntry = buildableEntry(parsed, entry, { cwd, root, label: artifact })

  const bundle = kind === 'lockfile' ? bundleFromLockfile(parsed, { root }) : parsed
  const state = loadStateForBundle(root, bundle)
  const entryPoint = resolve(state.root, selectedEntry)

  const recorded = withRecordedOptions(bundle, selectedEntry, { metro, conditions, mainFields }, artifact)
  ;({ loader, flow, define, metro, conditions, mainFields } = withConfigOptions(state, selectedEntry, { loader, flow, babel, define, ...recorded }))
  // As `stasis bundle --metro` reads the files; outside Metro's prelude `__DEV__` is no global at all.
  if (metro !== undefined) {
    if (loader['.js'] === undefined) loader = { ...loader, '.js': 'jsx' }
    if (!babel) flow = true
    define = { ...Object.fromEntries(Object.entries(METRO_RELEASE_DEFINE).map(([key, value]) => [key, JSON.stringify(value)])), ...define }
  }
  if (assetsDest !== undefined && metro === undefined) {
    throw new Error('stasis build: --assets-dest requires --metro=PLATFORM')
  }

  const esbuild = await importEsbuild()
  let transform
  if (babel) transform = createBabelConfigTransform({ projectDir: cwd })
  else if (hermes) transform = createHermesTransform({ projectDir: cwd, esbuild })
  if (flow) transform = transform === undefined ? createFlowTransform(esbuild) : chainTransforms(createFlowTransform(esbuild), transform)
  const builtAssets = new Map()
  const resource = metro === undefined ? undefined : metroAssetResource(state, metro, builtAssets)

  const outAbs = resolve(cwd, output)
  const asFile = /\.[cm]?js$/u.test(output)
  // Never overwrite an attested file: esbuild checks only after writing, so it builds write:false and checks first.
  const attested = new Set([...state.sources.keys(), ...state.resources.keys()].map((f) => resolve(state.root, f)))

  const result = await esbuild.build({
    entryPoints: [entryPoint],
    absWorkingDir: state.root,
    bundle: true,
    write: false,
    platform: hermes ? 'neutral' : platform,
    format,
    logLevel: 'silent',
    supported: hermes ? HERMES_UNSUPPORTED : undefined,
    minify: Boolean(minify),
    sourcemap: Boolean(sourcemap),
    external,
    define,
    ...(asFile ? { outfile: outAbs } : { outdir: outAbs }),
    // Loaders go through the plugin: it serves every file, so esbuild's own `loader` option never sees them.
    plugins: [new StasisEsbuild(state, { loaders: new Map(Object.entries(loader)), transform, resource, platform: metro, ...lookupOf({ metro, conditions, mainFields, platform }) })],
  }).catch(async (err) => {
    // Under logLevel:'silent' esbuild puts the real errors on err.errors.
    if (!Array.isArray(err?.errors) || err.errors.length === 0) throw err
    for (const line of await esbuild.formatMessages(err.errors, { kind: 'error', color: false })) process.stderr.write(line)
    const unloaded = err.errors.map((e) => /^No loader is configured for "([^"]+)" files/u.exec(e.text)?.[1]).find(Boolean)
    if (unloaded !== undefined) {
      process.stderr.write(
        `[stasis] Build a "${unloaded}" resource with --loader=${unloaded}:NAME, or with --metro=PLATFORM\n`
      )
    }
    const ambiguous = err.errors.find((e) => e.detail?.code === 'ERR_STASIS_AMBIGUOUS_RESOLUTION')
    if (ambiguous !== undefined) {
      process.stderr.write(`[stasis] Builds of the bundle resolve an import apart: name the entry's, as it was bundled, with ${lookupFlags(ambiguous.detail.keys).join(' or ')}\n`)
    }
    if (metro === undefined && err.errors.some((e) => e.detail?.code === 'ERR_STASIS_PLATFORM_SPECIFIC')) {
      process.stderr.write('[stasis] A --metro multi-platform bundle builds for one platform at a time: pass --metro=PLATFORM\n')
    }
    throw new Error(`stasis build failed: esbuild reported ${err.errors.length} error(s)`, { cause: err })
  })

  // As `react-native bundle --assets-dest` lays them out, in a stable order (esbuild loads in parallel).
  const assetFiles = assetsDest === undefined
    ? []
    : assetsDestFiles([...builtAssets.keys()].toSorted().map((rel) => builtAssets.get(rel)), metro)
        .map(({ dest, src, contents }) => ({ path: resolve(cwd, assetsDest, dest), contents: contents ?? readCarried(state, src) }))
  const writes = [...result.outputFiles, ...assetFiles]
  for (const { path } of writes) {
    if (attested.has(path)) {
      throw new Error(
        `stasis build: refusing to write '${relative(cwd, path)}' -- it is a source the artifact records`
      )
    }
  }

  if (result.warnings.length > 0) {
    for (const line of await esbuild.formatMessages(result.warnings, { kind: 'warning', color: false })) process.stderr.write(line)
  }

  for (const { path, contents } of writes) writeFile(path, contents)

  console.warn(`[stasis] Built ${selectedEntry} from ${kind} ${artifact} to ${output}`)
  if (assetsDest !== undefined) {
    console.warn(`[stasis] Copied ${builtAssets.size} asset${builtAssets.size === 1 ? '' : 's'} (${assetFiles.length} file${assetFiles.length === 1 ? '' : 's'}) for ${metro} to ${assetsDest}`)
  } else if (builtAssets.size > 0) {
    console.warn(`[stasis] Built ${builtAssets.size} asset${builtAssets.size === 1 ? '' : 's'} for ${metro}; pass --assets-dest to copy their files out`)
  }
  return { entry: selectedEntry, dir: asFile ? undefined : outAbs, outfile: asFile ? outAbs : undefined }
}
