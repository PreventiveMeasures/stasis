// Imports no Node builtin, so `./bundle` and `./lockfile` load in any JS runtime.

export const NODE_FORMATS = new Set(['module', 'commonjs', 'json', 'module-typescript', 'commonjs-typescript'])
export const SOURCE_LANGUAGE_FORMATS = new Set(['solidity', 'php', 'shell', 'rust', 'teal'])
export const NATIVE_BUILD_FORMATS = new Set([
  'java', 'kotlin', 'gradle', 'objc', 'objcpp', 'swift', 'c', 'cpp', 'c-header', 'cpp-header',
  'ruby', 'python', 'cmake', 'podspec', 'podfile', 'podfile-lock', 'gemfile', 'gemfile-lock', 'template', 'xml', 'env', 'fastlane', 'pbxproj',
])
export const GENERIC_FORMATS = new Set(['generic-javascript', 'generic-typescript'])
export const STYLESHEET_FORMATS = new Set(['css'])
export const MDX_FORMATS = new Set(['mdx'])
export const RESOURCE_FORMATS = new Set(['resource', 'resource:base64'])
export const STAT_FORMATS = new Set(['stat:file', 'stat:directory'])
export const KNOWN_FORMATS = new Set([
  ...NODE_FORMATS,
  ...SOURCE_LANGUAGE_FORMATS,
  ...NATIVE_BUILD_FORMATS,
  ...GENERIC_FORMATS,
  ...STYLESHEET_FORMATS,
  ...MDX_FORMATS,
  ...RESOURCE_FORMATS,
  'patch',
  'directory',
  ...STAT_FORMATS,
])

export const isStatFormat = (format) => STAT_FORMATS.has(format)

export const EMPTY_MODULE_PATH = '.stasis/empty-module.js'

export const erasedTypeScriptFormat = (format) =>
  format === 'module-typescript' ? 'module' : format === 'commonjs-typescript' ? 'commonjs' : undefined

const formatKind = (format) => (format === 'directory' || format === 'stat:directory' ? 'directory' : 'file')

const NODE_JS_FORMATS = new Set(['module', 'commonjs', 'module-typescript', 'commonjs-typescript'])
const yieldsTo = (generic, format) => GENERIC_FORMATS.has(generic) && NODE_JS_FORMATS.has(format)

export const attestsFormat = (attested, format) => attested === format || yieldsTo(format, attested)

export function reconcileFormat(format, currentFormat, name) {
  if (format === currentFormat) return format
  if (yieldsTo(format, currentFormat)) return currentFormat
  if (yieldsTo(currentFormat, format)) return format
  const stat = isStatFormat(format)
  if (stat !== isStatFormat(currentFormat) && formatKind(format) === formatKind(currentFormat)) return stat ? currentFormat : format
  throw new Error(`format conflict for '${name}' ('${currentFormat}' vs '${format}')`)
}

// `rel === ''` (a `directory` capture whose path IS a module root) keys the bare dir: `${dir}/` breaks the round-trip.
export const moduleFileKey = (dir, rel) => (rel === '' ? dir : dir === '.' ? rel : `${dir}/${rel}`)

export const fileInBucket = (dir, path) => (dir === '.' ? path : path.slice(dir.length + 1))

const GITHUB_REPO = /^(?=[A-Za-z0-9-]{1,39}\/)[A-Za-z0-9](?:-?[A-Za-z0-9])*\/(?!\.\.?$)[\w.-]{1,100}$/u
const REPO_DIRECTORY = /^(?!\.\.?(?:\/|$))[\w.~@+-]+(?:\/(?!\.\.?(?:\/|$))[\w.~@+-]+)*$/u
const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
export const REPO_FIELDS = {
  github: (v) => typeof v === 'string' && GITHUB_REPO.test(v),
  directory: (v) => typeof v === 'string' && v.length <= 1024 && (v === '' || REPO_DIRECTORY.test(v)),
  commit: (v) => typeof v === 'string' && GIT_SHA.test(v),
  // `true` alone: no build detects that a repository is public, so none says it is.
  private: (v) => v === true,
}

export const sameGithub = (a, b) => a?.toLowerCase() === b?.toLowerCase()

// A merge dropping the private stamp would send the name where it must not go.
export const stampedRepo = (repo, other) => {
  if (repo === undefined || repo.private === true || other?.private !== true || !sameGithub(repo.github, other.github)) return undefined
  return Object.freeze({ ...repo, private: true })
}

// Messages are built on failure alone: a dependency's `repo` is checked on every parse and write.
export const normalizeBlock = (block, fields, what) => {
  if (block === undefined) return undefined
  if (!isPlainObject(block)) assert(false, `${what} must be an object`)
  for (const key of Object.keys(block)) if (!Object.hasOwn(fields, key)) assert(false, `unknown ${what} key '${key}'`)
  const entries = Object.entries(fields).map(([key, check]) => {
    if (typeof check === 'object') return [key, normalizeBlock(block[key], check, `${what}.${key}`)]
    if (block[key] !== undefined && !check(block[key])) assert(false, `invalid ${what}.${key}: ${JSON.stringify(block[key])}`)
    return [key, block[key]]
  }).filter(([, value]) => value !== undefined)
  return entries.length === 0 ? undefined : Object.freeze(fromEntries(entries))
}

export const normalizeRepo = (repo, what = 'bundle repo') => normalizeBlock(repo, REPO_FIELDS, what)

// An untagged node_modules bucket is npm's: an artifact from before the `ecosystem` tag records none.
export const dependencyEcosystem = (dir, ecosystem) => ecosystem ?? (hasNodeModulesSegment(dir) ? 'npm' : undefined)

export const NPM_DIRECTORY = 'npm:directory'

export const ecosystemFamily = (ecosystem) => (ecosystem === NPM_DIRECTORY ? 'npm' : ecosystem)

export const isNpmInstalled = (dir, ecosystem) => hasNodeModulesSegment(dir) && ecosystemFamily(dependencyEcosystem(dir, ecosystem)) === 'npm'

const blockMetadata = (field, fields, required, carries, kind) => (dir, { ecosystem, [field]: block }, what) => {
  if (block === undefined) return undefined
  if (!carries(dir, ecosystem)) assert(false, `${what}: '${dir}' is no ${kind} bucket, and carries no ${field}`)
  const normalized = normalizeBlock(block, fields, `${what} module '${dir}' ${field}`)
  if (normalized?.[required] === undefined) assert(false, `${what} module '${dir}' ${field} has no ${required}`)
  return normalized
}

const normalizeModuleRepo = blockMetadata('repo', REPO_FIELDS, 'github',
  (dir, ecosystem) => dependencyEcosystem(dir, ecosystem) !== undefined, "dependency's")

const SRI = { sha1: /^sha1-[A-Za-z\d+/]{27}=$/u, sha256: /^sha256-[A-Za-z\d+/]{43}=$/u, sha512: /^sha512-[A-Za-z\d+/]{86}==$/u }
// From the bundle root, `..` leading it alone: pnpm names a patch from the lockfile's directory, which may be above it.
const PATCH_FILE = /^(?:\.\.\/)*(?!\.\.?(?:\/|$))[^/\\\p{Cc}]+(?:\/(?!\.\.?(?:\/|$))[^/\\\p{Cc}]+)*$/u
const PATCH_FIELDS = { integrity: (v) => typeof v === 'string' && SRI.sha256.test(v), file: (v) => typeof v === 'string' && v.length <= 4096 && PATCH_FILE.test(v) }
const isDirectoryPath = (v) => typeof v === 'string' && (v === '.' || /^\.\.(?:\/\.\.)*$/u.test(v) || PATCH_FIELDS.file(v))

const normalizeModuleDirectory = (dir, { ecosystem, directory }, what) => {
  const tagged = ecosystem === NPM_DIRECTORY && hasNodeModulesSegment(dir)
  if (directory === undefined) {
    if (ecosystem === NPM_DIRECTORY) assert(false, `${what}: '${dir}' is ${tagged ? 'tagged' : 'no node_modules bucket, though tagged'} ${NPM_DIRECTORY}, and records no directory`)
    return undefined
  }
  if (!tagged) assert(false, `${what}: '${dir}' is no ${NPM_DIRECTORY} dependency's bucket, and carries no directory`)
  if (!isDirectoryPath(directory)) assert(false, `invalid ${what} module '${dir}' directory: ${JSON.stringify(directory)}`)
  return directory
}

export function sha512Of(integrity) {
  const found = new Set((integrity ?? '').split(/\s+/u).filter((token) => token.startsWith('sha512-')).map((token) => token.split('?')[0]))
  return found.size === 1 ? [...found][0] : undefined
}
export const tarballIntegrityOf = (integrity) => {
  const one = sha512Of(integrity)
  return SRI.sha512.test(one ?? '') ? one : undefined
}

export const isNpmDependency = (dir, ecosystem) => hasNodeModulesSegment(dir) && dependencyEcosystem(dir, ecosystem) === 'npm'

export const ARCHIVE_ALGORITHM = { npm: 'sha512', cargo: 'sha256', composer: 'sha1', soldeer: 'sha256' }

const normalizeModuleIntegrity = (dir, { ecosystem, integrity }, what) => {
  if (integrity === undefined) return undefined
  const of = dependencyEcosystem(dir, ecosystem)
  if (of === NPM_DIRECTORY) assert(false, `${what}: '${dir}' was installed from a directory, no archive, and carries no integrity`)
  if (!Object.hasOwn(ARCHIVE_ALGORITHM, of) || (of === 'npm' && !hasNodeModulesSegment(dir))) assert(false, `${what}: '${dir}' is no npm, cargo, composer or soldeer dependency's bucket, and carries no integrity`)
  if (typeof integrity !== 'string' || !SRI[ARCHIVE_ALGORITHM[of]].test(integrity)) assert(false, `invalid ${what} module '${dir}' integrity: ${JSON.stringify(integrity)}`)
  return integrity
}

const normalizeModulePatch = blockMetadata('patch', PATCH_FIELDS, 'integrity', isNpmDependency, "npm dependency's")

export const isPackageString = (v) => typeof v === 'string' && /^[\w.+@/~'!()*-]+$/u.test(v)
export const PACKAGE_BLOCK = { name: isPackageString, version: isPackageString }

// Through no `node_modules`: a package installed there is a bucket of its own.
const isBucketDir = (dir) => typeof dir === 'string' && dir !== '' && !dir.includes('\\') &&
  dir.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && segment !== 'node_modules')

export const isSubpackage = (manifestName, hostName, dir) =>
  typeof manifestName === 'string' && isBucketDir(dir) && manifestName === `${hostName}/${dir}`

export const entryDirOf = (entries, rel) => {
  for (let slash = rel.lastIndexOf('/'); slash > 0; slash = rel.lastIndexOf('/', slash - 1)) {
    if (Object.hasOwn(entries, rel.slice(0, slash))) return rel.slice(0, slash)
  }
  return undefined
}

function carriedEntries(entries, files) {
  if (entries === undefined) return undefined
  const carried = new Set(Object.keys(files).map((rel) => entryDirOf(entries, rel)).filter((dir) => dir !== undefined))
  return carried.size === 0 ? undefined : Object.freeze(fromEntries(sortedByPath(carried).map((dir) => [dir, entries[dir]])))
}

const dirMetadata = (field, named) => (dir, { name, ecosystem, files, [field]: entries }, what) => {
  if (entries === undefined) return undefined
  if (dependencyEcosystem(dir, ecosystem) === undefined) assert(false, `${what}: '${dir}' is no dependency's bucket, and carries no ${field}`)
  if (!isPlainObject(entries)) assert(false, `${what} module '${dir}' ${field} must be an object`)
  const normalized = fromEntries(Object.entries(entries).map(([sub, block]) => {
    if (!isBucketDir(sub)) assert(false, `${what} module '${dir}' ${field}: invalid directory ${JSON.stringify(sub)}`)
    const entry = normalizeBlock(block, PACKAGE_BLOCK, `${what} module '${dir}' ${field} '${sub}'`)
    if (entry?.name === undefined) assert(false, `${what} module '${dir}' ${field} '${sub}' has no name`)
    if (!named(entry.name, name, sub)) assert(false, `${what} module '${dir}' ${field} '${sub}' is named '${entry.name}', not '${name}/${sub}'`)
    return [sub, entry]
  }))
  const carried = carriedEntries(normalized, files)
  const idle = Object.keys(normalized).find((sub) => !Object.hasOwn(carried ?? {}, sub))
  if (idle !== undefined) assert(false, `${what} module '${dir}' ${field} '${idle}' holds none of its files`)
  return carried
}

const RECORD_METADATA = { directory: normalizeModuleDirectory, integrity: normalizeModuleIntegrity, patch: normalizeModulePatch, repo: normalizeModuleRepo }
const DIR_METADATA = { vendored: dirMetadata('vendored', () => true), subpackages: dirMetadata('subpackages', isSubpackage) }
const DIR_FIELDS = Object.keys(DIR_METADATA)
const METADATA = { ...RECORD_METADATA, ...DIR_METADATA }
const MODULE_METADATA = Object.keys(METADATA)
const OPTIONAL_KEYS = ['ecosystem', ...MODULE_METADATA]

// The tag follows `directory`, which State#absorbBundleRecord may take off a record and later give back.
const ecosystemOf = ({ ecosystem, directory }) => {
  if (directory !== undefined) return ecosystem === undefined || ecosystem === 'npm' ? NPM_DIRECTORY : ecosystem
  return ecosystemFamily(ecosystem)
}

export const moduleInfo = (info) => {
  const record = { name: info.name, version: info.version }
  for (const key of OPTIONAL_KEYS) {
    const value = key === 'ecosystem' ? ecosystemOf(info) : info[key]
    if (value !== undefined) record[key] = value
  }
  record.files = info.files
  return record
}

const AGREE = {
  directory: (a, b) => a === b,
  integrity: (a, b) => a === b,
  patch: (a, b) => a?.integrity === b?.integrity && (a?.file === undefined || b?.file === undefined || a.file === b.file),
}
export const ATTESTED_METADATA = Object.keys(AGREE)
export const sameAttested = (field, a, b) => AGREE[field](a, b)

export const attestsAny = (record) => ATTESTED_METADATA.some((field) => record[field] !== undefined)
export const withAttestedOf = (record, from) => moduleInfo({ ...record, ...Object.fromEntries(ATTESTED_METADATA.map((field) => [field, from[field]])) })

const ATTESTS_NONE = { directory: ['integrity', 'patch'], integrity: ['directory'], patch: ['integrity', 'directory'] }
// null where it attests there is none; undefined: it tells nothing.
export const attestedOf = (record, field) => record[field] ?? (ATTESTS_NONE[field].some((by) => record[by] !== undefined) ? null : undefined)

const agree = (field, record, other, what) => {
  if (sameAttested(field, record[field], other[field])) return
  const [ours, theirs] = [record[field], other[field]].map((value) => JSON.stringify(value) ?? 'none')
  assert(false, `${what} ${field} mismatch (${ours} vs ${theirs})`)
}

export function assertAttested(record, other, what) {
  for (const field of ATTESTED_METADATA) if (attestedOf(record, field) !== undefined) agree(field, record, other, what)
}

const filledBlock = (field, record, other) => {
  const [ours, theirs] = [record[field], other[field]]
  if (![ours, theirs].every((block) => block !== null && typeof block === 'object')) return undefined
  return Object.keys(theirs).some((key) => ours[key] === undefined) ? Object.freeze({ ...theirs, ...ours }) : undefined
}

function withOf(record, other, what, attests, adds) {
  let added
  for (const field of Object.keys(RECORD_METADATA)) {
    if (Object.hasOwn(AGREE, field) && attests(record, field) !== undefined && attests(other, field) !== undefined) {
      agree(field, record, other, what)
      const filled = filledBlock(field, record, other)
      if (filled) (added ??= {})[field] = filled
    } else if (adds && record[field] === undefined && other[field] !== undefined) (added ??= {})[field] = other[field]
  }
  const stamped = stampedRepo(record.repo, other.repo)
  if (stamped) (added ??= {}).repo = stamped
  for (const field of adds ? DIR_FIELDS : []) {
    if (other[field] === undefined || Object.keys(other[field]).every((sub) => Object.hasOwn(record[field] ?? {}, sub))) continue
    ;(added ??= {})[field] = Object.freeze(fromEntries([...Object.entries(other[field]), ...Object.entries(record[field] ?? {})]))
  }
  return added === undefined ? record : moduleInfo({ ...record, ...added })
}

export const withFilledOf = (record, other, what = 'module') => withOf(record, other, what, (of, field) => of[field], false)
export const withMetadataOf = (record, other, what = 'module') => withOf(record, other, what, attestedOf, true)

export function heldToAccounts(modules, accounts, prefix = '') {
  for (const [dir, account] of accounts) {
    if (modules.has(dir)) assertAttested(modules.get(dir), account, `${prefix}module '${dir}' (recorded vs ${account.locked ? 'locked' : 'installed'})`)
  }
}

export const mapFiles = (modules, map) => new Map(modules.entries().map(([dir, info]) => {
  const files = Object.create(null)
  for (const [rel, value] of Object.entries(info.files)) {
    const mapped = map(moduleFileKey(dir, rel), value)
    if (mapped !== undefined) files[rel] = mapped
  }
  return [dir, moduleInfo({ ...info, files })]
}))

// `scope` MUST be the artifact's own: a non-full-scope artifact records only its node_modules buckets.
export function moduleFileKeys(modules, { scope = 'full' } = {}) {
  const keys = new Set()
  for (const [dir, { files }] of modules) {
    if (scope !== 'full' && !hasNodeModulesSegment(dir)) continue
    for (const rel of Object.keys(files)) keys.add(moduleFileKey(dir, rel))
  }
  return keys
}

function executableEntryProblem(file, { what, files, formats, scope }) {
  if (file.includes('\\')) return "holds a '\\'"
  if (posixPathEscapes(file)) return 'escapes the root'
  if (scope !== 'full' && !hasNodeModulesSegment(file)) return `is outside node_modules, which a '${scope}'-scope ${what} does not record`
  if (!files.has(file)) return `names no file the ${what} records`
  const format = formats.get(file)
  if (format === 'directory') return 'is a directory capture, not a file'
  if (isStatFormat(format)) return `is a payload-free '${format}' record, not a file`
  return null
}

export function narrowExecutable(executable, { modules, formats, scope }) {
  if (executable.size === 0) return new Set()
  const files = moduleFileKeys(modules, { scope })
  return new Set(executable.values().filter((file) => executableEntryProblem(file, { what: 'artifact', files, formats, scope }) === null))
}

function assertExecutable(executable, { what, files, formats, scope }) {
  for (const file of executable) {
    const problem = executableEntryProblem(file, { what, files, formats, scope })
    assert(problem === null, `${what}: executable entry '${file}' ${problem}`)
  }
}

function parsePathList(list, at, entry, check) {
  assert(Array.isArray(list), `${at} must be an array of file paths`)
  const out = new Set()
  for (const path of list) {
    check(path)
    // A dupe would silently collapse in the Set and round-trip to different bytes.
    assert(!out.has(path), `${entry} '${path}' is listed twice`)
    out.add(path)
  }
  return out
}

export function parseExecutable(list, { what, files, formats, scope }) {
  if (list === undefined) return new Set()
  const entry = `${what}: executable entry`
  const out = parsePathList(list, `${what}: executable`, entry, (file) =>
    assert(typeof file === 'string' && file !== '', `${entry} must be a non-empty string`))
  assertExecutable(out, { what, files, formats, scope })
  return out
}

// Omitted when empty, so every pre-`executable` artifact rewrites byte-identical.
export function serializeExecutable(executable, { what, modules, formats, scope }) {
  if (executable.size === 0) return undefined
  assertExecutable(executable, { what, files: moduleFileKeys(modules, { scope }), formats, scope })
  return sortedByPath(executable)
}

export function assert(condition, msg) {
  if (!condition) throw new Error(msg)
}

export const LOCK_FILE = 'stasis.lock.json'
export const EXECUTE_BITS = 0o111
export const CONFIG_FILE = 'stasis.config.json'
export const BUNDLE_FILE = 'stasis.code.br'

export const SCOPES = new Set(['node_modules', 'full'])
export const assertScope = (scope, what) => assert(SCOPES.has(scope), `${what} scope must be node_modules or full, got ${JSON.stringify(scope)}`)

export const isNameOf = (base, file) => base === file || base.endsWith(`.${file}`)

// Folded as a case-insensitive disk folds: `STASIS.LOCK.JSON` and `ſtasis.lock.json` are it too.
const LOCKFILE_NAME = new RegExp(`(?:^|[/.])${RegExp.escape(LOCK_FILE)}$`, 'iu')
export const isLockfileName = (path) => LOCKFILE_NAME.test(path)

// Once extracted these are the project's own, and run code or redirect installs and imports.
const FORBIDDEN = /(?:^|\/)(?:\.git(?:\/|$)|(?:\.npm-extension\.[cm]?[jt]s|\.?pnpmfile\.[cm]?[jt]s|\.npmrc|\.yarnrc(?:\.yml)?|\.?bunfig\.toml|\.pnp\.(?:c?js|loader\.mjs|data\.json))$)/iu
// The project's own may be carried; a dependency's would root a pnpm workspace, or be loaded as the project's env.
const FORBIDDEN_IN_PACKAGE = /(?:^|\/)node_modules\/(?:[^/]*\/)*(?:pnpm-workspace\.yaml|\.env\.[^/]*|[^/]*\.env)$/iu
// Ignored in names by HFS+ (and git's is_hfs_dotgit): `.g\u200cit` is `.git` there.
const HFS_IGNORED = '\\u200c-\\u200f\\u202a-\\u202e\\u206a-\\u206f\\ufeff'
const HFS_IGNORED_ALL = new RegExp(`[${HFS_IGNORED}]`, 'gu')
// Stripped too, for a walk that skips such files (next-toolchain's) rather than refusing them as keys.
export const isForbiddenFile = (raw) => {
  const path = raw.replaceAll(HFS_IGNORED_ALL, '')
  return isLockfileName(path) || FORBIDDEN.test(path) || FORBIDDEN_IN_PACKAGE.test(path)
}

export const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function compareSegments(al, bl) {
  let i = 0
  while (i < al.length && al[i] === bl[i]) i++
  const ar = al.length - i
  const br = bl.length - i
  if (ar === 0 && br === 0) return 0

  if (ar < 2) return br < 2 && (al[i] ?? '') > (bl[i] ?? '') ? 1 : -1
  if (br < 2) return 1

  if (al[i] === '*') return -1
  if (bl[i] === '*') return 1

  if (al[i] === 'node_modules') return 1
  if (bl[i] === 'node_modules') return -1

  // Prefer example/ over example-something/: past segment i, the rest can't decide the order.
  const an = `${al[i]}\0`
  const bn = `${bl[i]}\0`
  if (an < bn) return -1
  if (an > bn) return 1
  throw new Error('Unreachable')
}

export const sortPaths = (a, b) => compareSegments(a.split('/'), b.split('/'))

export const sortedByPath = (items, keyOf = (item) => item) => Array.from(items, (item) => ({ item, segments: keyOf(item).split('/') }))
  .toSorted((a, b) => compareSegments(a.segments, b.segments))
  .map(({ item }) => item)

const entryKey = ([key]) => key

export function isPlainObject(x) {
  if (!x) return false
  const proto = Object.getPrototypeOf(x)
  return proto === null || proto === Object.prototype
}

export const fromEntries = (entries) => Object.setPrototypeOf(Object.fromEntries(entries), null)

export const fileMapToObject = (map) =>
  fromEntries(sortedByPath(map, entryKey).map(([k, v]) => [k, v instanceof Map ? fileMapToObject(v) : v]))

export function upsert(map, key, make) {
  let value = map.get(key)
  if (value === undefined) map.set(key, (value = make()))
  return value
}

export const nestedMap = (map, key) => upsert(map, key, () => new Map())

export const objectToMaps = (obj) => new Map(
  Object.entries(obj).map(([k, v]) => [k, isPlainObject(v) ? objectToMaps(v) : v])
)

// A segment walk, not posix.normalize, so this module stays free of node:path; a mid-path `..` (`a/../../x`) counts.
export function posixPathEscapes(path) {
  if (path.startsWith('/')) return true
  if (!path.includes('..')) return false
  let depth = 0
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '') continue
    if (segment !== '..') depth++
    else if (--depth < 0) return true
  }
  return false
}

// `\` is part of a name off Windows, refused rather than taken for another path; on Windows `..\x` would climb out.
export const isRefusedPath = (path) => path.includes('\\') || posixPathEscapes(path)

export const assertArtifactPath = (path, what) =>
  assert(!isRefusedPath(path), `${what}: path '${path}' escapes the root or holds a '\\'`)

export const isArtifactKey = (key) => typeof key === 'string' && key !== '' && !isRefusedPath(key)
const assertEntry = (entry, what) => assert(isArtifactKey(entry), `${what}: invalid entry ${JSON.stringify(entry)}`)

export const parseEntries = (list, what) => parsePathList(list, `${what}: entries`, `${what}: entry`, (entry) => assertEntry(entry, what))

// What an entry's build resolved its imports by, as `stasis bundle` took it: its `conditions` and a bundler's
// `mainFields`. `stasis build` of the entry looks its imports up by them.
const ENTRY_OPTION_KEYS = ['conditions', 'mainFields']
const recordedOptionsOf = (options) => Object.fromEntries(ENTRY_OPTION_KEYS.filter((key) => options[key] !== undefined).map((key) => [key, [...options[key]]]))
const sameEntryOptions = (a, b) => JSON.stringify(recordedOptionsOf(a)) === JSON.stringify(recordedOptionsOf(b))

function assertEntryOptions(entry, options, entries, what) {
  const named = `${what}: entryOptions ${JSON.stringify(entry)}`
  assert(entries.has(entry), `${named} names no entry`)
  assert(isPlainObject(options) && Object.keys(options).length > 0 && Object.keys(options).every((key) => ENTRY_OPTION_KEYS.includes(key)), `${named} must set conditions or mainFields, and nothing else`)
  // As the flags name them, a list split at commas: a bundler's mainFields may be none.
  for (const [key, list] of Object.entries(options)) {
    assert(Array.isArray(list) && (key === 'mainFields' || list.length > 0) && list.every((name) => typeof name === 'string' && name !== '' && !name.includes(',')), `${named}: ${key} must be a list of names`)
  }
}

function parseEntryOptions(json, entries, what) {
  if (json === undefined) return new Map()
  assert(isPlainObject(json), `${what}: entryOptions must be an object`)
  return new Map(Object.entries(json).map(([entry, options]) => {
    assertEntryOptions(entry, options, entries, what)
    return [entry, recordedOptionsOf(options)]
  }))
}

// An entry the two record apart, or one records and the other bundles with none, keeps none: its imports could be either's.
function mergeEntryOptions(a, b) {
  const merged = new Map()
  for (const [one, other] of [[a, b], [b, a]]) {
    for (const [entry, options] of one.entryOptions ?? []) {
      const theirs = other.entryOptions?.get(entry)
      if (theirs === undefined ? !other.entries.has(entry) : sameEntryOptions(options, theirs)) merged.set(entry, options)
    }
  }
  return merged
}

function assertFormat(file, format) {
  assertArtifactPath(file, 'formats')
  assert(KNOWN_FORMATS.has(format), `unknown format '${format}' for ${file}`)
}

// '' and '.' alias to one key: older artifacts keyed the root listing ''.
export function parseFormats(json) {
  assert(isPlainObject(json))
  const formats = new Map()
  for (const [file, format] of Object.entries(json)) {
    assertFormat(file, format)
    const key = file === '' ? '.' : file
    assert(!formats.has(key), `duplicate format key '${key}'`)
    formats.set(key, format)
  }
  return formats
}

function assertImports(imports) {
  for (const [key, byParent] of imports) {
    // An unreleased build's one key for every bundler's resolution: no lookup can tell whose it is, and Node's would take it.
    assert(keyParts(key)[0] !== 'bundler', "imports: the 'bundler' key names no build's conditions and mainFields: bundle the entries anew")
    assert(byParent instanceof Map)
    for (const [parent, specifiers] of byParent) {
      assertArtifactPath(parent, 'imports')
      assert(specifiers instanceof Map)
      for (const [, target] of specifiers) {
        if (typeof target === 'string') {
          assertArtifactPath(target, 'imports')
          continue
        }
        assert(target instanceof Map && target.size > 0, 'import target must be a file or a non-empty {platform: file} map')
        for (const [platform, file] of target) {
          assert(typeof platform === 'string' && platform.length > 0 && !platform.includes('/'), `invalid platform key '${platform}'`)
          assert(typeof file === 'string')
          assertArtifactPath(file, 'imports')
        }
      }
    }
  }
}

function heldRecord(dir, record, what, fields) {
  const metadata = {}
  for (const [field, normalize] of Object.entries(METADATA)) metadata[field] = fields.includes(field) ? normalize(dir, record, what) : undefined
  return moduleInfo({ ...record, ...metadata })
}

export function groupModules(modules, { skipEmpty = false, metadata = MODULE_METADATA, what } = {}) {
  const grouped = { modules: [], sources: [] }
  for (const [dir, info] of modules) {
    if (skipEmpty && Object.keys(info.files).length === 0) continue
    const inNodeModules = hasNodeModulesSegment(dir)
    if (inNodeModules) assert(info.name && info.version && info.files)
    const record = { ...info, files: fromEntries(sortedByPath(Object.entries(info.files), entryKey)) }
    // A sub-directory listed of none of its files (a bundle half's) is dropped, which parse refuses.
    for (const field of DIR_FIELDS) if (metadata.includes(field)) record[field] = carriedEntries(info[field], record.files)
    grouped[inNodeModules ? 'modules' : 'sources'].push([dir, heldRecord(dir, record, what, metadata)])
  }
  return { modules: fromEntries(sortedByPath(grouped.modules, entryKey)), sources: fromEntries(sortedByPath(grouped.sources, entryKey)) }
}

// A literal null version folds into undefined, so identity comparisons and JSON round-trips can't split on it.
export function parseBuckets(json, what, fields = MODULE_METADATA) {
  const modules = new Map()
  for (const key of json.config.scope === 'full' ? ['modules', 'sources'] : ['modules']) {
    if (key === 'modules' && json.modules === undefined) continue
    assert(isPlainObject(json[key]), `${what}: ${key} must be an object`)
    const inNodeModules = key === 'modules'
    for (const [dir, info] of Object.entries(json[key])) {
      assert(hasNodeModulesSegment(dir) === inNodeModules)
      assertArtifactPath(dir, what)
      assert(info?.name && (info.version || !inNodeModules) && info.files)
      assert(info.ecosystem === undefined || typeof info.ecosystem === 'string')
      // An array or a string would read as files named by index ('0', '1'...).
      if (!isPlainObject(info.files)) assert(false, `${what}: module '${dir}' files must be an object`)
      const files = fromEntries(Object.entries(info.files))
      modules.set(dir, heldRecord(dir, { ...info, version: info.version ?? undefined, files }, what, fields))
    }
  }
  return modules
}

// Unique across buckets: hashes, attestation lookups and a bundle's `sources` key on the flat path.
export function checkedFileKeys(modules, formats, { what, regenerate, checkFiles }) {
  const flatKeys = flatFileKeys(modules, what, (key) => assert(false,
    `duplicate file key '${key}' across ${what} buckets; regenerate the ${regenerate}`))
  checkFiles?.(flatKeys, formats)
  return flatKeys
}

export function parseParts(json, kind, modules) {
  const { what } = kind
  const { scope } = json.config
  // Validated into a typed Map first: a raw-object lookup like `__proto__` would hit the prototype.
  const formats = parseFormats(json.formats)
  modules ??= parseBuckets(json, what, kind.metadata)
  const flatKeys = checkedFileKeys(modules, formats, kind)
  assert(isPlainObject(json.imports))
  const imports = objectToMaps(json.imports)
  assertImports(imports)
  // Empty entries are valid (`stasis add` attests files without making them entry points).
  const entries = scope === 'full' && json.entries !== undefined ? parseEntries(json.entries, what) : new Set()
  return {
    config: json.config,
    entries,
    entryOptions: parseEntryOptions(json.entryOptions, entries, what),
    modules,
    formats,
    imports,
    executable: parseExecutable(json.executable, { what, files: flatKeys, formats, scope }),
  }
}

export function serializedParts({ config: { scope }, entries, entryOptions = new Map(), modules, formats, imports, executable }, kind) {
  const { what } = kind
  checkedFileKeys(modules, formats, kind)
  const full = scope === 'full'
  const grouped = groupModules(modules, kind)
  if (full) for (const entry of entries) assertEntry(entry, what)
  for (const [entry, options] of entryOptions) assertEntryOptions(entry, options, full ? entries : new Set(), what)
  for (const [file, format] of formats ?? []) assertFormat(file, format)
  if (imports !== null) assertImports(imports)
  return {
    entries: full ? sortedByPath(entries) : undefined,
    // Absent where none is recorded, as in an artifact predating it.
    entryOptions: entryOptions.size === 0 ? undefined : Object.fromEntries(sortedByPath(entryOptions.keys()).map((entry) => [entry, recordedOptionsOf(entryOptions.get(entry))])),
    sources: full ? grouped.sources : undefined,
    modules: grouped.modules,
    formats: formats === null ? undefined : fileMapToObject(formats),
    imports: imports === null ? undefined : fileMapToObject(imports),
    executable: serializeExecutable(executable, { what, modules, formats: formats ?? new Map(), scope }),
  }
}

const WITH = ' (with: '
const MAIN_FIELDS = ' (mainFields: '
// A key's conditions, and its import attributes' suffix ('' where none).
export function keyParts(key) {
  const at = key.indexOf(WITH)
  return at === -1 ? [key, ''] : [key.slice(0, at), key.slice(at)]
}

// Where builds resolve an edge apart, none under `*`: a bundler's resolution goes under its conditions (beside `import`,
// `require` and `default`) and the fields it reads a package's entry and `browser` map by, which no Node key spells.
export function bundlerKey(conditions, mainFields) {
  const names = [...conditions, ...mainFields]
  assert(names.every((name) => name !== '' && !/[(),]/u.test(name)), `a key's condition or field name can't be empty or hold '(', ')' or ',': ${names.join(', ')}`)
  return `${conditions.join(', ')}${MAIN_FIELDS}${mainFields.join(', ')})`
}
export const isBundlerKey = (key) => keyParts(key)[0].includes(MAIN_FIELDS)

export const METRO_MAIN_FIELDS = ['react-native', 'browser', 'main']
// --vite: Vite's client resolution, its defaultClientConditions (`module` is every bundler lookup's, below) and
// defaultClientMainFields, then `main`, in `vite build`'s mode, or its dev server's where NODE_ENV is `development`.
export const viteResolutionOf = (development) => ({ conditions: ['browser', development ? 'development' : 'production'], mainFields: ['browser', 'module', 'jsnext:main', 'jsnext', 'main'] })
// What a --mainFields or --metro build's lookups name: its conditions beside `module`, which esbuild and webpack 5
// assert and Node and Metro never do.
export const bundlerLookupOf = ({ conditions = [], mainFields, metro = false }) => (metro
  ? { conditions: ['react-native'], mainFields: METRO_MAIN_FIELDS }
  : { conditions: [...new Set(['module', ...conditions.map((name) => name.trim()).filter(Boolean)])], mainFields })

// A key as a lookup names it: `conditions` '*' or a list, `mainFields` a bundler's.
export function parseKey(key) {
  const [base, suffix] = keyParts(key)
  const importAttributes = suffix === '' ? undefined : JSON.parse(suffix.slice(WITH.length, -1))
  const at = base.indexOf(MAIN_FIELDS)
  const listed = (text) => (text === '' ? [] : text.split(', '))
  if (at !== -1) return { conditions: listed(base.slice(0, at)), mainFields: listed(base.slice(at + MAIN_FIELDS.length, -1)), importAttributes }
  return { conditions: base === '*' ? '*' : listed(base), importAttributes }
}

export function* importEdges(imports) {
  for (const [key, byParent] of imports) for (const [parent, specs] of byParent) for (const [spec, target] of specs) yield [key, parent, spec, target]
}
// One file, or one per platform.
export const importTargetFiles = (target) => (target instanceof Map ? target.values() : [target])

export function importTargetsEqual(a, b) {
  if (!(a instanceof Map) || !(b instanceof Map)) return a === b
  return a.size === b.size && a.entries().every(([platform, file]) => b.get(platform) === file)
}

const fmtTarget = (t) => (t instanceof Map ? `{${[...t].map(([p, f]) => `${p}: ${f}`).join(', ')}}` : t)

export function unionImports(maps, put) {
  const out = new Map()
  for (const imports of maps) {
    for (const [conditions, byParent] of imports) {
      const outByParent = nestedMap(out, conditions)
      for (const [parent, specs] of byParent) {
        const outSpecs = nestedMap(outByParent, parent)
        for (const [spec, target] of specs) put(outSpecs, spec, target, parent)
      }
    }
  }
  return out
}

const mergeImportMaps = (a, b, label) => unionImports([a, b], (specs, spec, target, parent) => {
  if (specs.has(spec)) {
    assert(importTargetsEqual(specs.get(spec), target),
      `${label}: import '${spec}' from '${parent}' resolves differently ('${fmtTarget(specs.get(spec))}' vs '${fmtTarget(target)}')`)
  } else {
    specs.set(spec, target instanceof Map ? new Map(target) : target)
  }
})

export function upsertFormat(map, file, format) {
  const currentFormat = map.get(file)
  map.set(file, currentFormat === undefined ? format : reconcileFormat(format, currentFormat, file))
}

export function mergeFormatMaps(a, b, label) {
  const out = new Map()
  try {
    for (const formats of [a, b]) for (const [file, format] of formats) upsertFormat(out, file, format)
  } catch (cause) {
    throw new Error(`${label}: ${cause.message}`, { cause })
  }
  return out
}

// `b`, the INCOMING newer artifact, is authoritative for its own files: a since-lost execute bit is cleared.
export const mergeExecutableSets = (a, b, bModules, scope) =>
  (a.size === 0 ? new Set(b) : new Set(b).union(a.difference(moduleFileKeys(bModules, { scope }))))

const NON_CANONICAL_SEGMENT = /(?:^|\/)\.{0,2}(?:\/|$)/u
// A lone surrogate lands on disk as U+FFFD, and HFS+ drops an ignored character (two keys, one file); a control,
// separator or bidi character rewrites the line a message prints it on.
const UNSAFE_KEY = new RegExp(`[\\p{Cc}\\p{Zl}\\p{Zp}\\p{Bidi_Control}${HFS_IGNORED}]`, 'u')
const PATH_MAX = 4096
const NAME_MAX = 255
// UTF-8 is at most 3 bytes per UTF-16 unit. TextEncoder, not Buffer: this parses in any JS runtime. Into one buffer, as
// this runs for every key: past it, the text is over any max.
const utf8 = new TextEncoder()
const scratch = new Uint8Array(PATH_MAX + 1)
const overBytes = (text, max) => {
  if (text.length * 3 <= max) return false
  const { read, written } = utf8.encodeInto(text, scratch)
  return read < text.length || written > max
}

// '.' is canonical only as the root listing (rel ''). Messages are built only on failure: this runs for every file.
export function canonicalFileKey(dir, rel, what) {
  const key = moduleFileKey(dir, rel)
  if (!key.isWellFormed() || UNSAFE_KEY.test(key)) assert(false, `${what}: file key ${JSON.stringify(key)} is not well-formed Unicode, or holds a control or formatting character`)
  if (overBytes(key, PATH_MAX) || (overBytes(key, NAME_MAX) && key.split('/').some((segment) => overBytes(segment, NAME_MAX)))) {
    assert(false, `${what}: file key ${JSON.stringify(key.slice(0, 200))} is longer than ${PATH_MAX} bytes, or has a segment longer than ${NAME_MAX}`)
  }
  if ((key !== '.' || rel !== '') && NON_CANONICAL_SEGMENT.test(key)) assert(false, `${what}: non-canonical file key ${JSON.stringify(key)}`)
  if (key.includes('\\')) assert(false, `${what}: file key '${key}' holds a '\\', which no path may`)
  return key
}

export function flatFileKeys(modules, what, onDuplicate) {
  const owners = new Map()
  for (const [dir, { files }] of modules) {
    if (typeof dir !== 'string') assert(false, `${what}: bucket dir ${String(dir)} is not a string`)
    assertArtifactPath(dir, what)
    for (const rel of Object.keys(files)) {
      const key = canonicalFileKey(dir, rel, what)
      const owner = owners.get(key)
      if (owner !== undefined) onDuplicate(key, owner, dir)
      owners.set(key, dir)
    }
  }
  return owners
}

// Result `files` objects are null-prototype, so a `__proto__` file name is a plain own key.
export function mergeModuleMaps(a, b, label, { held = false } = {}) {
  const out = new Map()
  for (const modules of [a, b]) {
    for (const [dir, info] of modules) {
      const existing = out.get(dir)
      if (existing === undefined) {
        out.set(dir, moduleInfo({ ...info, files: Object.assign(Object.create(null), info.files) }))
        continue
      }
      assert(existing.name === info.name,
        `${label}: module '${dir}' name mismatch ('${existing.name}' vs '${info.name}')`)
      assert(existing.version === info.version,
        `${label}: module '${dir}' version mismatch ('${existing.version}' vs '${info.version}')` +
        ((existing.version == null) === (info.version == null) ? '' : '; regenerate it (bundle=replace / lock=replace)'))
      // By family: withMetadataOf checks the directory, and an older stasis's npm record of one attests none.
      assert(ecosystemFamily(existing.ecosystem) === ecosystemFamily(info.ecosystem),
        `${label}: module '${dir}' ecosystem mismatch ('${existing.ecosystem ?? '(none)'}' vs '${info.ecosystem ?? '(none)'}')`)
      // An attested value one side alone records is of its files alone: the other may add none.
      out.set(dir, withMetadataOf(existing, info, `${label}: module '${dir}'`))
      for (const field of ATTESTED_METADATA) {
        if ((existing[field] === undefined) === (info[field] === undefined) || (held && existing[field] === undefined)) continue
        const [attests, adds] = existing[field] === undefined ? [info, existing] : [existing, info]
        const added = Object.keys(adds.files).find((rel) => !Object.hasOwn(attests.files, rel))
        if (added !== undefined) assert(false, `${label}: module '${dir}' ${field} is recorded of one side's files, not of '${moduleFileKey(dir, added)}' the other adds`)
      }
      for (const [rel, value] of Object.entries(info.files)) {
        if (!Object.hasOwn(existing.files, rel)) existing.files[rel] = value
        else assert(existing.files[rel] === value, `${label}: content mismatch for '${moduleFileKey(dir, rel)}'`)
      }
    }
  }
  // Bucketing can change between releases, which per-dir absorption can't see: never WRITE what the next parse rejects.
  flatFileKeys(out, label, (key, owner, dir) => assert(false,
    `${label}: file '${key}' is bucketed under both '${owner}' and '${dir}'; regenerate the artifact (bundle=replace / lock=replace)`))
  return out
}

// A strict union: any genuine conflict throws, an artifact being an attestation.
export function mergedParts(a, b, label, options) {
  assert(a.config.scope === b.config.scope, `${label}: scope mismatch ('${a.config.scope}' vs '${b.config.scope}')`)
  for (const part of ['imports', 'formats']) {
    if ((a[part] === null) !== (b[part] === null)) assert(false, `${label}: cannot merge ${part} (one lockfile attests ${part}, the other does not)`)
  }
  return {
    config: { scope: a.config.scope },
    entries: new Set([...a.entries, ...b.entries]),
    entryOptions: mergeEntryOptions(a, b),
    modules: mergeModuleMaps(a.modules, b.modules, label, options),
    formats: a.formats === null ? null : mergeFormatMaps(a.formats, b.formats, label),
    imports: a.imports === null ? null : mergeImportMaps(a.imports, b.imports, label),
    executable: mergeExecutableSets(a.executable, b.executable, b.modules, a.config.scope),
  }
}

// A full path SEGMENT, NOT a bare substring (`foo_node_modules/dep` is a source dir, not a bucket).
export const hasNodeModulesSegment = (path) =>
  path === 'node_modules' || path.startsWith('node_modules/') || path.endsWith('/node_modules') || path.includes('/node_modules/')

const NODE_MODULES_MARKER = 'node_modules/'

export function splitNodeModulesPath(path) {
  // Segment-aligned: `lastIndexOf` alone would also match a bare substring (`foo_node_modules/`).
  let idx = path.lastIndexOf(NODE_MODULES_MARKER)
  while (idx > 0 && path[idx - 1] !== '/') idx = path.lastIndexOf(NODE_MODULES_MARKER, idx - 1)
  if (idx === -1) return null
  const after = idx + NODE_MODULES_MARKER.length
  const parts = path.slice(after).split('/')
  const pkgLen = parts[0].startsWith('@') ? 2 : 1
  const nameParts = parts.slice(0, pkgLen)
  if (parts.length <= pkgLen || nameParts.includes('')) return null
  const name = nameParts.join('/')
  return { dir: path.slice(0, after) + name, rel: parts.slice(pkgLen).join('/'), name }
}
