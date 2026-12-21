import { basename, isAbsolute, relative, resolve } from 'node:path'

import { diskHost } from '@exodus/stasis-core/host'
import { POLICY_KEYS, parsePolicy } from '@exodus/stasis-core/policy'
import { CONFIG_FILE, entryGlob, hasNodeModulesSegment, isGlobPattern, isPlainObject, JS_EXTENSIONS, mdxFormat, parseBrotliQuality, configEntryReasons, parseResourcesOption, relativeEscapes, SCOPES, sortedByPath, stylesheetFormat, toPosix } from '@exodus/stasis-core/util'
import { parseFeatureList } from '../loaders/cargo.js'
import { PRODUCTION_DEFINE, parseDefineFlags } from '../define.js'
import { directoryEntryError, isProduction, isSolidityEntry, readConfigFile } from './bundle.js'
import { bundleFormat } from './output.js'

export const BUNDLE_FLAGS = {
  mapping: { type: 'string' },
  manifests: { type: 'boolean' },
  output: { type: 'string', short: 'o' },
  format: { type: 'string' },
  scope: { type: 'string' },
  lockfile: { type: 'string' },
  'lockfile-only': { type: 'boolean' },
  conditions: { type: 'string' },
  mainFields: { type: 'string' },
  metro: { type: 'boolean' },
  vite: { type: 'boolean' },
  'metro-resolver': { type: 'boolean' },
  babel: { type: 'boolean' },
  'babel-aliases': { type: 'string' },
  platforms: { type: 'string', multiple: true },
  jsx: { type: 'boolean' },
  flow: { type: 'boolean' },
  typescript: { type: 'boolean' },
  tsconfig: { type: 'string' },
  resources: { type: 'string' },
  'package-json': { type: 'boolean' },
  next: { type: 'boolean' },
  define: { type: 'string', multiple: true },
  cargo: { type: 'boolean' },
  'cargo-features': { type: 'string', multiple: true },
  'cargo-no-default-features': { type: 'boolean' },
  'cargo-all-features': { type: 'boolean' },
  'cargo-workspace': { type: 'boolean' },
  'cargo-target': { type: 'string' },
  'cargo-manifests': { type: 'boolean' },
  'brotli-quality': { type: 'string' },
  add: { type: 'boolean' },
  deptree: { type: 'boolean' },
}

const OUTPUT_FLAGS = new Set(['output', 'format', 'lockfile', 'lockfile-only', 'brotli-quality', 'add', 'deptree'])
const LIST_FLAGS = new Set(['conditions', 'mainFields', 'platforms', 'resources', 'cargo-features'])
// Given once per value, which a comma doesn't separate (a define's JSON value may hold one).
const REPEATED_FLAGS = new Set(['define'])
// Set in stasis.config.json, these take effect only with the same flag (and value) given too, as consent: the config
// can't make a bare `stasis bundle` run anything.
const CONSENT_FLAGS = new Map([
  ['babel', "the project's Babel config"],
  ['metro-resolver', "the project's metro-resolver"],
  ['cargo', "cargo, and what the project's .cargo/config.toml names"],
  ['cargo-target', 'rustc'],
])
export const OPTION_FLAGS = {
  mappingFile: 'mapping', manifests: 'manifests', scope: 'scope', conditions: 'conditions', mainFields: 'mainFields', metro: 'metro', vite: 'vite', metroResolver: 'metro-resolver', babel: 'babel', babelAliases: 'babel-aliases', platforms: 'platforms', jsx: 'jsx', flow: 'flow', typescript: 'typescript', tsconfig: 'tsconfig', resources: 'resources', define: 'define', packageJSON: 'package-json', next: 'next', cargo: 'cargo', cargoFeatures: 'cargo-features', cargoNoDefaultFeatures: 'cargo-no-default-features', cargoAllFeatures: 'cargo-all-features', cargoWorkspace: 'cargo-workspace', cargoTarget: 'cargo-target', cargoManifests: 'cargo-manifests',
}
// By entriesLanguage key, bundle.js's KINDS'.
export const LANGUAGE_FLAGS = [
  [['sol'], '.sol', ['mapping', 'manifests']],
  [['rust'], 'Rust', ['cargo', 'cargo-features', 'cargo-no-default-features', 'cargo-all-features', 'cargo-workspace', 'cargo-target', 'cargo-manifests']],
  [['js'], 'JS', ['scope', 'conditions', 'flow', 'typescript', 'mainFields', 'metro', 'vite', 'jsx', 'package-json', 'next', 'resources', 'define']],
  [['js', 'sol', 'rust'], 'JS, .sol and .rs', ['lockfile']],
]
const flagText = (name, value) => (value === true ? `--${name}` : `--${name}=${value}`)
const isStrings = (value) => typeof value === 'string' || (Array.isArray(value) && value.every((v) => typeof v === 'string'))
export const nonEmpty = (list) => Array.isArray(list) && list.length > 0

// `partial`: a stasis.config.json entry may yet complete them, so what one needs of another is left to the build.
export function checkCombinations(prefix, { metro, vite, conditions, mainFields, platforms, metroResolver, babel, babelAliases, typescript, tsconfig, next, scope }, partial = false) {
  const refusal = [
    [vite && metro, "--vite can't be combined with --metro"],
    [vite && next, "--vite can't be combined with --next"],
    [vite && mainFields !== undefined, "--mainFields can't be combined with --vite, whose mainFields are Vite's"],
    [vite && scope !== undefined && scope !== 'full', `--vite can't be combined with --scope=${scope}`],
    [next && metro, "--next can't be combined with --metro"],
    [next && mainFields !== undefined, "--next can't be combined with --mainFields"],
    [next && scope !== undefined && scope !== 'full', `--next can't be combined with --scope=${scope}`],
    [tsconfig !== undefined && !typescript && !partial, '--tsconfig is only valid with --typescript'],
    [metro && nonEmpty(conditions), "--conditions can't be combined with --metro"],
    [metro && mainFields !== undefined, "--mainFields can't be combined with --metro"],
    [metro && !nonEmpty(platforms) && !partial, '--metro requires --platforms'],
    [!metro && nonEmpty(platforms) && !partial, '--platforms is only valid with --metro'],
    [metroResolver && !metro, '--metro-resolver is only valid with --metro'],
    [babel && !metro, '--babel is only valid with --metro'],
    [babelAliases !== undefined && !metro && !partial, '--babel-aliases is only valid with --metro'],
    [babelAliases !== undefined && babel, "--babel-aliases can't be combined with --babel"],
    [typescript && metroResolver, '--typescript is not supported with --metro-resolver'],
  ].find(([refused]) => refused)
  if (refusal) throw new Error(`${prefix}${refusal[1]}`)
}

function listFlag(value, error) {
  if (value === undefined) return undefined
  const list = value.split(',').map((s) => s.trim()).filter(Boolean)
  if (list.length === 0) throw new Error(error)
  return list
}

function entryKey(cwd, entry) {
  const rel = relative(resolve(cwd), resolve(cwd, entry))
  return relativeEscapes(rel) ? null : toPosix(rel) || '.'
}

function namedIn(cwd, entries, config, prefix = '') {
  const named = entries.map((entry) => config?.get(entryKey(cwd, entry)))
  const first = entries.find((_, i) => named[i] !== undefined)
  const unnamed = first === undefined ? undefined : entries.find((_, i) => named[i] === undefined)
  if (unnamed !== undefined) {
    throw new Error(`${prefix}${CONFIG_FILE}'s entries name ${first} but not ${unnamed}: bundle either the entries it names or others, not both`)
  }
  return { named, first }
}

function prefixed(prefix, fn) {
  try {
    return fn()
  } catch (cause) {
    throw new Error(`${prefix}${cause.message}`, { cause })
  }
}

// A stylesheet or an MDX document is an entry of a JS bundle, whose graph reaches them.
const isJsEntry = (entry) => JS_EXTENSIONS.values().some((ext) => entry.endsWith(ext)) || stylesheetFormat(entry) !== undefined || mdxFormat(entry) !== undefined

// The languages whose entries, given together, are built apart and merged: a directory entry is Solidity's.
const MIXED = [['js', isJsEntry], ['rust', (entry) => entry.endsWith('.rs')], ['sol', (...args) => isSolidityEntry(...args)]]
const mixedLanguage = (entry, cwd, host = diskHost) => MIXED.find(([, is]) => is(entry, cwd, host))?.[0]

function entriesLanguage(entries, cwd, host = diskHost) {
  const dirError = directoryEntryError(entries.filter((f) => !isJsEntry(f) && !f.endsWith('.rs')), cwd, host)
  if (dirError !== null) throw new Error(dirError)
  const lang = {
    sol: entries.every((f) => isSolidityEntry(f, cwd, host)),
    php: entries.every((f) => f.endsWith('.php')),
    js: entries.every(isJsEntry),
    bash: entries.every((f) => /\.(?:sh|bash)$/u.test(f)),
    rust: entries.every((f) => f.endsWith('.rs')),
    teal: entries.every((f) => f.endsWith('.teal')),
  }
  if (Object.values(lang).some(Boolean)) return lang
  if (entries.every((f) => mixedLanguage(f, cwd, host) !== undefined)) return { ...lang, mixed: true }
  throw new Error('bundle entries must all be .sol, all be .php, all be .js/.cjs/.mjs/.ts/.cts/.mts/.jsx/.tsx/.css, all be .sh/.bash, all be .rs, or all be .teal, or mix .js/.cjs/.mjs/.ts/.cts/.mts/.jsx/.tsx/.css, .sol and .rs')
}

function buildOptions(values, lang) {
  const options = Object.fromEntries(Object.entries(OPTION_FLAGS).map(([key, flag]) => [key, BUNDLE_FLAGS[flag].type === 'boolean' ? Boolean(values[flag]) : values[flag]]))
  const { metro, scope } = options
  options.platforms = [...new Set((values.platforms ?? []).flatMap((p) => p.split(',')).map((s) => s.trim()).filter(Boolean))]
  for (const [only, what, flags] of LANGUAGE_FLAGS) {
    // --platforms counts as --metro.
    const flag = only.some((kind) => lang[kind]) ? undefined : flags.find((name) => (name === 'metro' ? metro || options.platforms.length > 0 : values[name]))
    if (flag !== undefined) throw new Error(`--${flag} is only valid for ${what} bundles`)
  }
  options.cargoFeatures = parseFeatureList(values['cargo-features'] ?? [])
  if (values['cargo-features'] !== undefined && options.cargoFeatures.length === 0) {
    throw new Error('--cargo-features must list at least one feature')
  }
  options.cargoTarget ??= null
  if (options.cargoTarget !== null && !/^[\w.-]+$/u.test(options.cargoTarget)) {
    throw new Error('--cargo-target must be a target triple or "host"')
  }
  if (scope && !SCOPES.has(scope)) throw new Error('--scope must be node_modules or full')
  if (scope !== undefined && scope !== 'full' && (values.mainFields !== undefined || metro)) {
    throw new Error(`--scope=${scope} is not supported with --mainFields or --metro`)
  }
  options.conditions = listFlag(values.conditions, '--conditions must list at least one condition name') ?? []
  // --metro parses JSX and Flow, as Metro's Babel does in every file.
  options.jsx ||= metro
  options.flow ||= metro
  options.mainFields = listFlag(values.mainFields, '--mainFields must list at least one field')
  // A platform name becomes an edge key, so no '/' (parsers reject it) or '*' (a reserved placeholder).
  for (const p of options.platforms) {
    if (p === '*' || p.includes('/')) throw new Error(`invalid --platforms value '${p}' (a platform name can't contain '/' or be '*')`)
  }
  options.resources = listFlag(values.resources, '--resources must list at least one extension or filename')
  parseResourcesOption('--resources', options.resources) // checked here, for a clean usage error
  checkCombinations('', options)
  if (values.define !== undefined) options.define = parseDefineFlags(null, values.define)
  return options
}

function outputOptions(values, { js, sol, rust, mixed }) {
  if ((values.lockfile || values['lockfile-only']) && !js && !sol && !rust && !mixed) throw new Error(`--${values.lockfile ? 'lockfile' : 'lockfile-only'} is only valid for JS, .sol and .rs bundles`)
  const deptree = Boolean(values.deptree)
  if (deptree && !js && !sol && !rust && !mixed) throw new Error('--deptree is only valid for JS, .sol and .rs bundles')
  // Each runs a program on the disk, where --deptree installs nothing.
  for (const flag of deptree ? CONSENT_FLAGS.keys() : []) {
    if (values[flag]) throw new Error(`--${flag} can't be combined with --deptree`)
  }
  const brotliQuality = values['brotli-quality'] === undefined ? undefined : parseBrotliQuality('--brotli-quality', values['brotli-quality'])
  const add = Boolean(values.add)
  if (add && values.output === '-') throw new Error('--add cannot be combined with --output=-')
  const lockfileOnly = Boolean(values['lockfile-only'])
  bundleFormat('', { lockfileOnly, lockfile: values.lockfile, output: values.output, add, brotliQuality: values['brotli-quality'], format: values.format })
  return { output: values.output, format: values.format, lockfile: values.lockfile, lockfileOnly, brotliQuality, add, deptree }
}

// As parseArgs would give the flags they alias: `false` is no flag, a list flag's array is one string.
function entryFlags(what, options) {
  if (!isPlainObject(options)) throw new Error(`${what} must be an object of stasis bundle options`)
  const values = {}
  for (const [flag, value] of Object.entries(options)) {
    // The policy's and `reason`, which no flag gives: readConfigEntries reads them apart.
    if (POLICY_KEYS.includes(flag) || flag === 'reason') continue
    if (OUTPUT_FLAGS.has(flag)) throw new Error(`${what}: ${flag} is the bundle's option, not an entry's: pass --${flag}`)
    if (!Object.hasOwn(BUNDLE_FLAGS, flag)) throw new Error(`${what}: unknown option ${JSON.stringify(flag)}`)
    const { type, multiple } = BUNDLE_FLAGS[flag]
    if (type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`${what}: ${flag} must be true or false`)
      if (value) values[flag] = true
      continue
    }
    const takesArray = LIST_FLAGS.has(flag) || REPEATED_FLAGS.has(flag)
    if (typeof value !== 'string' && !(takesArray && isStrings(value))) throw new Error(`${what}: ${flag} must be a string${takesArray ? ' or an array of strings' : ''}`)
    const list = [value].flat()
    if (REPEATED_FLAGS.has(flag)) values[flag] = list
    else values[flag] = multiple ? [list.join(',')] : list.join(',')
  }
  return values
}

// An entry setting its own beside it is refused, which of the two it builds with being no guess to make.
function configDefine(config) {
  const define = config?.define
  if (define === undefined) return undefined
  const what = `${CONFIG_FILE}: define`
  if (!isStrings(define)) throw new Error(`${what} must be a string or an array of strings`)
  const flags = [define].flat()
  parseDefineFlags(what, flags)
  const entries = isPlainObject(config.entries) ? config.entries : {}
  const own = Object.keys(entries).find((entry) => isPlainObject(entries[entry]) && Object.hasOwn(entries[entry], 'define'))
  if (own !== undefined) {
    throw new Error(`${what} can't be combined with entries ${JSON.stringify(own)}'s define`)
  }
  return flags
}

export const readConfigDefine = (cwd = process.cwd(), host = diskHost) => configDefine(readConfigFile(undefined, cwd, host))

// The config's production: __DEV__ defined as false and process.env.NODE_ENV as "production", beneath every other define
// of a JS build, the config's, an entry's or --define, any of which may give either name another value.
const readConfigProduction = (name, cwd, host = diskHost) => isProduction(readConfigFile(name, cwd, host))
const underProduction = (production, define) => (production ? { ...PRODUCTION_DEFINE, ...define } : define)
const produced = (production, entries, options) => (production && entries.every(isJsEntry) ? { ...options, define: underProduction(production, options.define) } : options)

// Node's glob `*` skips dotfiles. None in a node_modules: a build laying its tree out from the lockfile globs before
// any is there. A brace list may yet climb out of `cwd` (`..{,a}/b.js`).
function keysNamed(what, cwd, entry, host) {
  const key = isAbsolute(entry) ? null : entryKey(cwd, entry)
  if (key === null) return null
  if (!isGlobPattern(entry)) return [key]
  const found = host.glob(entryGlob(what, entry), { cwd, exclude: (path) => basename(path) === 'node_modules' }).map((path) => entryKey(cwd, path))
  if (found.includes(null)) return null
  // Node holds `exclude` to its `**` alone.
  const matches = sortedByPath(new Set(found.filter((path) => !hasNodeModulesSegment(path))))
  return matches.length > 0 ? matches : [key]
}

export function readConfigEntries(cwd = process.cwd(), host = diskHost) {
  const config = readConfigFile(undefined, cwd, host)
  const define = configDefine(config)
  const entries = config?.entries
  if (entries === undefined) return null
  if (!isPlainObject(entries)) throw new Error(`${CONFIG_FILE}: entries must be an object of each entry's stasis bundle options`)
  const named = new Map()
  const reasons = configEntryReasons(entries)
  for (const [entry, options] of Object.entries(entries)) {
    const what = `${CONFIG_FILE}: entries ${JSON.stringify(entry)}`
    const keys = keysNamed(what, cwd, entry, host)
    if (keys === null) throw new Error(`${what}: an entry must be a path relative to the directory of ${CONFIG_FILE}, within it`)
    const values = entryFlags(what, options)
    const policy = parsePolicy(what, options)
    const { reason, metroTool } = reasons.get(entry)
    for (const key of keys) {
      const same = named.get(key)
      if (same !== undefined) throw new Error(`${what} names the same entry as ${JSON.stringify(same.entry)}: ${key}`)
      named.set(key, { entry, values: define !== undefined && isJsEntry(key) ? { ...values, define } : values, ...(reason !== undefined && { reason }), ...(metroTool && { metroTool }), ...(policy !== null && { policy }) })
    }
  }
  return named
}

export const configEntries = (config) => [...(config ?? [])].map(([key, { entry }]) => (isGlobPattern(entry) ? key : entry))

export function bundlePlan({ cwd = process.cwd(), entries, values, config = null }) {
  const lang = entriesLanguage(entries, cwd)
  const output = outputOptions(values, lang)
  const define = readConfigDefine(cwd)
  if (define !== undefined && values.define !== undefined) throw new Error(`--define can't be given, as ${CONFIG_FILE}'s define gives every entry's: set it there`)
  const production = readConfigProduction(undefined, cwd)
  // As readConfigEntries gives it to the entries it names.
  const defined = (part) => (define !== undefined && part.every(isJsEntry) ? { ...values, define } : values)
  const { named, first } = namedIn(cwd, entries, config)
  if (first === undefined && !lang.mixed) return { ...output, entries, ...produced(production, entries, buildOptions(defined(entries), lang)) }
  if (first === undefined) {
    return { ...output, builds: [...Map.groupBy(entries, (entry) => mixedLanguage(entry, cwd)).values()].map((part) => {
      try {
        return { entries: part, ...produced(production, part, buildOptions(defined(part), entriesLanguage(part, cwd))) }
      } catch (cause) {
        throw new Error(`${cause.message}, and ${part[0]} is not of one: give each language's entries' options apart, in ${CONFIG_FILE}'s entries`, { cause })
      }
    }) }
  }
  const flag = Object.keys(values).find((name) => !OUTPUT_FLAGS.has(name) && !CONSENT_FLAGS.has(name))
  if (flag !== undefined) throw new Error(`--${flag} can't be given for ${first}, whose options ${CONFIG_FILE}'s entries set: set it there`)
  for (const consent of CONSENT_FLAGS.keys()) {
    const given = values[consent]
    if (given !== undefined && !named.some(({ values: flags }) => flags[consent] === given)) {
      throw new Error(`${flagText(consent, given)} is given, but ${CONFIG_FILE}'s entries set ${flagText(consent, given).slice(2)} for none of ${entries.join(', ')}`)
    }
  }
  return { ...output, builds: grouped('', entries.map((entry, i) => {
    const { entry: name, values: flags } = named[i]
    const unconsented = CONSENT_FLAGS.keys().find((consent) => flags[consent] !== undefined && values[consent] !== flags[consent])
    if (unconsented !== undefined) {
      const consent = flagText(unconsented, flags[unconsented])
      throw new Error(`${CONFIG_FILE}: entries ${JSON.stringify(name)} sets ${consent.slice(2)}, which runs ${CONSENT_FLAGS.get(unconsented)}: pass ${consent} to allow it`)
    }
    return entryBuild(`${CONFIG_FILE}: entries ${JSON.stringify(name)}: `, entry, named[i], cwd, { production })
  })) }
}

function entryBuild(what, entry, named, cwd, { host = diskHost, production }) {
  const language = prefixed(what, () => entriesLanguage([entry], cwd, host))
  return { entry, named, language, options: produced(production, [entry], prefixed(what, () => buildOptions(named.values, language))) }
}

function grouped(prefix, built) {
  const groups = Map.groupBy(built, ({ language, options, named }) => JSON.stringify([language, options, named.policy?.key, named.reason, named.metroTool]))
  return [...groups.values()].map((group) => {
    const [{ options, named: { policy, reason, metroTool } }] = group
    const build = { entries: group.map(({ entry }) => entry), ...options, ...(reason !== undefined && { reason }), ...(metroTool && { metroTool }) }
    if (policy === undefined) return build
    const keys = new Set(group.map(({ named }) => JSON.stringify(named.entry)))
    return { ...build, policy: policy.withLabel(`${prefix}${CONFIG_FILE}: entries ${[...keys].join(', ')}`) }
  })
}

const SET_OPTIONS = new Set(['conditions', 'platforms', 'resources', 'cargoFeatures'])
const DEFAULT_OPTIONS = buildOptions({}, {})
// Each of `resources` as parseResourcesOption takes it.
const comparable = (key, value) => {
  if (value === undefined || value === null || (key === 'define' && isPlainObject(value) && Object.keys(value).length === 0)) return 'null'
  if (key === 'resources' && Array.isArray(value)) value = value.map((v) => (typeof v === 'string' ? v.toLowerCase().replace(/^\./u, '') : v))
  if (SET_OPTIONS.has(key) && Array.isArray(value)) return JSON.stringify([...new Set(value)].toSorted())
  if (key === 'define' && isPlainObject(value)) return JSON.stringify(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
  return JSON.stringify(value)
}
const optionText = (key, value) => (key === 'define'
  ? Object.entries(value).map(([name, v]) => `--define=${name}=${JSON.stringify(v)}`).join(' ')
  : flagText(OPTION_FLAGS[key], Array.isArray(value) ? value.join(',') : value))

// A define given is compared with the config's as each would build: beneath production's, where it is set.
const heldDefine = (production, define) => (comparable('define', define) === 'null' ? define : underProduction(production, define))

function configuredDefine(name, { cwd, host, options, production }) {
  const flags = prefixed(`${name}: `, () => readConfigDefine(cwd, host))
  if (flags === undefined) return undefined
  const define = parseDefineFlags(null, flags)
  const given = comparable('define', heldDefine(production, options.define))
  if (given !== 'null' && given !== comparable('define', underProduction(production, define))) {
    throw new Error(`${name}: ${optionText('define', options.define)} is given, but ${CONFIG_FILE}'s define builds every entry with ${optionText('define', underProduction(production, define))}`)
  }
  return define
}

// For vfs-bundle's builds of entries the config doesn't name, as configuredBuilds gives the entries it names.
export function withConfigDefine(name, options, { cwd, host = diskHost }) {
  const production = readConfigProduction(name, cwd, host)
  const define = configuredDefine(name, { cwd, host, options, production })
  if (!Array.isArray(options.entries) || !options.entries.every(isJsEntry)) return options
  return produced(production, options.entries, define === undefined ? options : { ...options, define })
}

// For vfs-bundle's bundle of a project it runs nothing of; null where the config names none of `entries`.
export function configuredBuilds(name, { cwd, host = diskHost, entries, options = {} }) {
  const config = prefixed(`${name}: `, () => readConfigEntries(cwd, host))
  if (config === null || (entries !== undefined && !Array.isArray(entries))) return null
  const production = readConfigProduction(name, cwd, host)
  // Before each entry's, which takes it as its own.
  configuredDefine(name, { cwd, host, options, production })
  if (entries === undefined) {
    entries = [...config.keys()]
    if (entries.length === 0) return { entries, builds: [] }
  }
  const { named, first } = namedIn(cwd, entries, config, `${name}: `)
  if (first === undefined) return null
  const held = { ...options, define: heldDefine(production, options.define) }
  const given = Object.keys(OPTION_FLAGS).filter((key) => options[key] !== undefined && comparable(key, options[key]) !== comparable(key, DEFAULT_OPTIONS[key]))
  const compared = given.filter((key) => !CONSENT_FLAGS.has(OPTION_FLAGS[key]))
  const built = entries.map((entry, i) => {
    const { entry: written, values } = named[i]
    const what = `${name}: ${CONFIG_FILE}: entries ${JSON.stringify(written)}`
    const running = CONSENT_FLAGS.keys().find((flag) => values[flag] !== undefined)
    if (running !== undefined) throw new Error(`${what} sets ${running}, which runs ${CONSENT_FLAGS.get(running)}, and nothing of the project runs here`)
    const build = entryBuild(`${what}: `, entry, named[i], cwd, { host, production })
    const differing = compared.find((key) => comparable(key, held[key]) !== comparable(key, build.options[key]))
    if (differing !== undefined) {
      const set = build.options[differing]
      const as = comparable(differing, set) === comparable(differing, DEFAULT_OPTIONS[differing]) ? `without --${OPTION_FLAGS[differing]}` : `with ${optionText(differing, set)}`
      throw new Error(`${name}: ${optionText(differing, options[differing])} is given, but ${CONFIG_FILE}'s entries build ${JSON.stringify(written)} ${as}`)
    }
    return build
  })
  const running = given.find((key) => CONSENT_FLAGS.has(OPTION_FLAGS[key]))
  if (running !== undefined) throw new Error(`${name}: ${optionText(running, options[running])} is given, which runs ${CONSENT_FLAGS.get(OPTION_FLAGS[running])}, and nothing of the project runs here`)
  return { entries, builds: grouped(`${name}: `, built) }
}
