import { join, normalize, posix, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readJson, readText } from '@exodus/stasis-core/bundle-util'
import { isAutoExcludedDir, isPathWithin, isPlainObject, memoized, posixPathEscapes, relativeEscapes } from '@exodus/stasis-core/util'
import { Vfs } from '@preventive/vfs'
import { checkVfsOptions, fieldResolverFor, viteResolved } from '../cmd/bundle.js'
import { configuredBuilds } from '../cmd/bundle-options.js'
import { VENDOR_DIR, checkVendorDir, createCargoContext, normalizeRel, parseCargoManifest, workspaceMembers } from '../loaders/cargo.js'
import { foundrySourceDir } from '../loaders/foundry.js'
import { isTomlTable, readToml } from '../loaders/toml.js'
import { nextConfigIn } from '../next-entries.js'
import { resolveConditions } from '../resolve-fields.js'
import { resolveTypescriptFallback, typescriptExportsTarget } from '../resolve-typescript.js'
import { KIND_LABELS, andList, checkKind, checkLazy, checkVersion, entryTrees, packageManagerOf, vfsHost } from './tree.js'

const JS = /\.(?:[cm]?[jt]s|[jt]sx)$/u
const NODE_CONDITIONS = [['require', 'node', 'node-addons', 'module-sync'], ['import', 'node', 'node-addons', 'module-sync']]
const FIELD_CONDITIONS = ['commonjs', 'module'].map((format) => resolveConditions(format))

function packageEntries(host, dir, { conditions = [], mainFields, metro = false, platforms = [], typescript = false } = {}) {
  const real = host.realpath(dir)
  const manifest = join(real, 'package.json')
  const pkg = readJson(manifest, host)
  if (!isPlainObject(pkg)) return []
  const found = new Set()
  const add = (file) => {
    const rel = file === undefined ? '' : relative(real, file)
    if (rel !== '' && !relativeEscapes(rel) && JS.test(rel)) found.add(rel)
  }
  const passes = metro || mainFields !== undefined
    ? (metro ? platforms : [null]).map((platform) => fieldResolverFor(platform, { mainFields, metro, conditions, typescript, host }))
    : [{ extras: conditions, mainFields: ['main'] }]
  const viaNode = (specifier, names, extras, mapped) => {
    const set = new Set([...names, ...extras])
    try {
      return host.resolve(manifest, specifier, set)
    } catch {
      const hit = typescript ? mapped(set) : null
      return hit === null ? undefined : host.realpath(hit)
    }
  }
  for (const { extras, mainFields: fields, resolver } of passes) {
    const entry = fields.map((name) => pkg[name]).find((value) => typeof value === 'string' && value !== '')
    if (entry !== undefined && posixPathEscapes(entry)) continue
    if (resolver === undefined) {
      add(viaNode('./', NODE_CONDITIONS[0], extras, (set) => resolveTypescriptFallback(manifest, './', { conditions: set, host })))
    } else {
      // A real path, as Node's resolution gives and the scan takes.
      const hit = resolver(manifest, './')
      if (hit?.url !== undefined) add(host.realpath(fileURLToPath(hit.url)))
    }
  }
  const { exports, name } = pkg
  const keyed = isPlainObject(exports) && Object.keys(exports).some((key) => key.startsWith('.'))
  const subpaths = keyed ? Object.keys(exports) : exports === undefined || exports === null ? [] : ['.']
  for (const subpath of typeof name === 'string' ? subpaths : []) {
    if (!subpath.startsWith('.') || subpath.includes('*') || subpath.endsWith('/')) continue
    const specifier = subpath === '.' ? name : `${name}${subpath.slice(1)}`
    for (const { extras, resolver } of passes) {
      for (const names of resolver === undefined ? NODE_CONDITIONS : FIELD_CONDITIONS) add(viaNode(specifier, names, extras, (set) => typescriptExportsTarget(real, exports, subpath, { conditions: set, host })))
    }
  }
  const bins = typeof pkg.bin === 'string' ? [pkg.bin] : pkg.bin !== null && typeof pkg.bin === 'object' ? Object.values(pkg.bin) : []
  for (const bin of bins) {
    if (typeof bin === 'string' && !posixPathEscapes(bin) && host.stat(join(real, bin))?.isFile()) add(host.realpath(join(real, bin)))
  }
  return [...found]
}

const SKIPPED_DIRS = new Set(['test', 'tests', 'script', 'scripts', 'mock', 'mocks', 'lib', 'node_modules', 'dependencies', 'out', 'cache', 'artifacts', 'build'])
const isEntrySol = (entry) => entry.isFile() && entry.name.endsWith('.sol') && !/\.(?:t|s|test|spec)\.sol$/u.test(entry.name)

const isRealDirectory = (host, real, rel) => !posixPathEscapes(rel) && host.stat(join(real, rel))?.isDirectory() && host.readlink(join(real, rel)) === null

function solidityEntries(host, dir) {
  const real = host.realpath(dir)
  const isDirectory = (rel) => isRealDirectory(host, real, rel)
  const walk = (sub) => host.readdir(join(real, sub)).flatMap((entry) => {
    const path = sub === '.' ? entry.name : `${sub}/${entry.name}`
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name.toLowerCase()) || isAutoExcludedDir(entry.name) ? [] : walk(path)
    return isEntrySol(entry) ? [path] : []
  })
  const under = (rel) => (isDirectory(rel) ? walk(rel).toSorted() : [])
  const src = normalize(foundrySourceDir(real, { host })).replace(/\/+$/u, '')
  const own = host.readdir(real).filter(isEntrySol).map((entry) => entry.name).toSorted()
  return [...new Set([...own, ...under('contracts'), ...(src === 'contracts' ? [] : under(src))])]
}

// The tree, not yet laid out, replaces the vendor/ the project holds.
function withoutVendor(host, real) {
  const hidden = (p) => isPathWithin(join(real, VENDOR_DIR), p)
  const guard = (read) => (p) => {
    if (hidden(p)) throw new Error(`ENOENT: ${p}`)
    return read(p)
  }
  return { ...host, stat: (p) => (hidden(p) ? null : host.stat(p)), readFile: guard(host.readFile), readdir: guard(host.readdir) }
}

// Whether a required feature is surely off. Cargo resolves features for every member, whatever targets it then skips;
// what can't be settled before layout counts as on: platform-only, `dep/feature`, and what a [patch] reaches.
function featureOff(host, real, packages, { cargoFeatures, cargoNoDefaultFeatures, cargoAllFeatures }) {
  // Another source directory would be read unhidden; the build refuses it too.
  checkVendorDir(real, '.', host)
  const { warn } = console
  // The build gives the same warnings, bar one of a vendor/ not laid out yet.
  console.warn = () => {}
  try {
    const cargo = createCargoContext(real, {
      // Manifests stand for their packages; the root's first, where cargo runs.
      entries: ['Cargo.toml', ...packages.map((at) => posix.join(at, 'Cargo.toml'))],
      features: cargoFeatures, noDefaultFeatures: cargoNoDefaultFeatures, allFeatures: cargoAllFeatures, files: withoutVendor(host, real),
    })
    const reached = cargo.patchReach()
    const maybeOn = new Map([...cargo.featureResolution('target')].filter(([at]) => !reached.has(at)).map(([at, { on, maybe }]) => [at, new Set([...on, ...maybe])]))
    return (at, feature) => typeof feature === 'string' && !feature.includes('/') && maybeOn.get(at)?.has(feature) === false
  } finally {
    console.warn = warn
  }
}

// What `cargo build --workspace` builds of each package: its library and binaries, not its tests, examples, benches,
// build script, or a binary whose required-features are off; each workspace member's, or the package's.
function rustEntries(host, dir, options = {}) {
  const real = host.realpath(dir)
  const isDirectory = (rel) => isRealDirectory(host, real, rel)
  const isRustFile = (rel) => !posixPathEscapes(rel) && host.stat(join(real, rel))?.isFile() === true
  const subdirs = (at) => (isDirectory(at) ? host.readdir(join(real, at)).filter((entry) => entry.isDirectory()).map((entry) => posix.join(at, entry.name)) : [])
  const textOf = (at) => readText(host, join(real, at, 'Cargo.toml'))
  const top = textOf('.')
  if (top === null) return []
  const root = { dir: '.', ...parseCargoManifest(top, 'Cargo.toml') }
  const manifestAt = memoized((at) => {
    const text = textOf(at)
    if (text === null) return null
    const file = posix.join(at, 'Cargo.toml')
    const m = { ...parseCargoManifest(text, file, root), doc: readToml(text, file) }
    for (const r of m.deps.values().flatMap((d) => d.kinds.values())) r.dir = r.path === null ? null : normalizeRel(r.inherited ? '.' : at, r.path)
    return m
  })
  const targetsOf = (at) => {
    const { doc, package: { edition } } = manifestAt(at)
    const pkg = doc.package
    const own = (rel) => posix.join(at, rel)
    const found = []
    const add = (rels, requires = []) => found.push(...rels.map((rel) => ({ rel: own(rel), requires })))
    // A [lib] is built whatever autolib or its required-features say.
    if (typeof doc.lib?.path === 'string') add([doc.lib.path])
    else if (isTomlTable(doc.lib) || pkg.autolib !== false) add(['src/lib.rs'])
    const bins = Array.isArray(doc.bin) ? doc.bin.filter(isTomlTable) : []
    for (const bin of bins) {
      const requires = Array.isArray(bin['required-features']) ? bin['required-features'] : []
      if (typeof bin.path === 'string') add([bin.path], requires)
      else if (typeof bin.name === 'string') add([bin.name === pkg.name ? 'src/main.rs' : null, `src/bin/${bin.name}.rs`, `src/bin/${bin.name}/main.rs`].filter(Boolean), requires)
    }
    // A [[bin]] takes the place of the one found by its name or at its path; in edition 2015, declaring any stops the
    // search unless autobins.
    const declared = new Set(bins.map((bin) => bin.name))
    const declaredAt = new Set(bins.filter((bin) => typeof bin.path === 'string').map((bin) => own(bin.path)))
    if (pkg.autobins ?? (!Array.isArray(doc.bin) || edition !== '2015')) {
      const binDir = own('src/bin')
      const inBin = (isDirectory(binDir) ? host.readdir(join(real, binDir)) : []).map((entry) => (entry.isDirectory() ? [entry.name, `src/bin/${entry.name}/main.rs`] : [entry.name.replace(/\.rs$/u, ''), `src/bin/${entry.name}`]))
      add([[pkg.name, 'src/main.rs'], ...inBin].filter(([name, rel]) => !declared.has(name) && !declaredAt.has(own(rel))).map(([, rel]) => rel))
    }
    return found.filter(({ rel }) => rel.endsWith('.rs') && isRustFile(rel))
  }
  const packages = (workspaceMembers(root, manifestAt, subdirs) ?? []).filter((at) => isTomlTable(manifestAt(at)?.doc.package))
  const targets = packages.map((at) => [at, targetsOf(at)])
  const off = targets.some(([, found]) => found.some(({ requires }) => requires.length > 0)) ? featureOff(host, real, packages, options) : () => false
  // A package left with nothing keeps its binaries: the build resolves features only for its entries' packages.
  const built = targets.flatMap(([at, found]) => {
    const kept = found.filter(({ requires }) => !requires.some((feature) => off(at, feature)))
    return (kept.length > 0 ? kept : found).map(({ rel }) => rel)
  })
  return [...new Set(built)].toSorted()
}

// Its `*` takes no leading `.`, as a shell's.
export function entryPattern(name, entry) {
  if (typeof entry !== 'string' || !entry.includes('*')) return null
  const dir = entry.slice(0, entry.lastIndexOf('/') + 1)
  const [prefix, suffix, ...more] = entry.slice(dir.length).split('*')
  if (dir.includes('*') || more.length > 0) throw new Error(`${name}: ${JSON.stringify(entry)}: a pattern holds one *, in its last segment (prefix*suffix)`)
  const matches = (file) => file.length >= prefix.length + suffix.length && file.startsWith(prefix) && file.endsWith(suffix) && (prefix !== '' || !file.startsWith('.'))
  return { dir, matches }
}

export function expandEntries(name, host, cwd, entries) {
  if (!Array.isArray(entries)) return entries
  return entries.flatMap((entry) => {
    const pattern = entryPattern(name, entry)
    if (pattern === null) return [entry]
    const dir = posix.resolve(cwd, pattern.dir)
    const files = host.stat(dir)?.isDirectory() ? host.readdir(dir).filter((dirent) => dirent.isFile() && pattern.matches(dirent.name)) : []
    if (files.length === 0) throw new Error(`${name}: ${JSON.stringify(entry)} matches no file`)
    return files.map((dirent) => `${pattern.dir}${dirent.name}`).toSorted()
  })
}

// A Next.js app's package.json names none: its next.config.* stands for its files then.
function jsEntries(host, dir, options) {
  const named = packageEntries(host, dir, options)
  const config = named.length === 0 ? nextConfigIn(dir, host) : undefined
  return config === undefined ? named : [config]
}

const KINDS = {
  js: { standIn: 'index.js', entries: jsEntries, none: 'has no package.json naming a JS entry point there, nor a next.config.*' },
  sol: { standIn: 'index.sol', entries: solidityEntries, none: 'has no .sol entry point directly in it, under contracts/, or under its source directory' },
  rust: { standIn: 'index.rs', entries: rustEntries, none: 'has no Cargo.toml whose package, or a workspace member, has a library or a binary' },
}

const EMPTY = vfsHost(new Vfs())

export function defaultEntries(name, host, dir, packageManagers, options) {
  const configured = configuredBuilds(name, { cwd: dir, host, options })
  if (configured !== null) return { entries: configured.entries, none: 'has a stasis.config.json whose entries name none' }
  const kinds = new Set(packageManagers.map((pm) => packageManagerOf(name, pm).kind))
  if (kinds.size > 1) {
    const labels = Object.keys(KINDS).filter((kind) => kinds.has(kind)).map((kind) => KIND_LABELS[kind])
    return { entries: [], none: `has a stasis.config.json whose lockfiles lay out ${andList(labels)} trees, and no entries naming which to bundle` }
  }
  const kind = KINDS[[...kinds][0]]
  checkVfsOptions(name, { ...options, entries: [kind.standIn], cwd: '/', host: EMPTY, fetched: false })
  return { entries: kind.entries(host, dir, viteResolved(options)), none: kind.none }
}

// Where no lockfile installs dir, the tree of each lockfile installing an entry given, else one its config names.
export const entriesTrees = (name, host, dir, options, where = name) => entryTrees(where, host, dir, () => options.entries ?? configuredBuilds(name, { cwd: dir, host, options })?.entries, { os: options.os })

export function checkAhead(name, packageManager, options) {
  checkVersion(name, { packageManager, ...options })
  if (options.lazy !== undefined && typeof options.lazy !== 'boolean') throw new TypeError(`${name}: lazy must be a boolean`)
  const pm = packageManager === undefined ? undefined : packageManagerOf(name, packageManager)
  if (options.lazy && pm !== undefined) checkLazy(name, packageManager)
  const refusal = (entries) => {
    try {
      checkKind(name, checkVfsOptions(name, { ...options, entries, cwd: '/', host: EMPTY, fetched: false, partial: true }), packageManager === undefined ? undefined : [packageManager])
      return null
    } catch (error) {
      return error
    }
  }
  // A pattern is checked as an entry of the kind its extension names, if any (not `src/*`).
  const told = Array.isArray(options.entries) ? options.entries.filter((entry) => !entryPattern(name, entry) || /^\.[^*]+$/u.test(posix.extname(entry))) : options.entries
  const entries = told?.length === 0 && options.entries.length > 0 ? undefined : told
  const refusals = entries === undefined ? (pm === undefined ? Object.values(KINDS) : [KINDS[pm.kind]]).map(({ standIn }) => refusal([standIn])) : [refusal(entries)]
  if (!refusals.includes(null)) throw refusals[0]
}
