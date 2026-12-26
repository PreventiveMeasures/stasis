import { isUtf8 } from 'node:buffer'
import { basename, dirname, extname, isAbsolute, join, normalize, posix, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

import { ARCHIVE_ALGORITHM, BUNDLE_FILE, CONFIG_FILE, EXECUTE_BITS, LOCK_FILE, MDX_FORMATS, NODE_FORMATS, STYLESHEET_FORMATS, hasNodeModulesSegment, isForbiddenFile, isLockfileName, isNameOf, isPlainObject, splitNodeModulesPath } from './artifact-util.js'
import { diskHost } from './host.js'

export * from './artifact-util.js'

export const hexIntegrity = (algorithm, hex) => (typeof hex === 'string' && /^(?:[\da-f]{2})+$/u.test(hex) ? `${algorithm}-${Buffer.from(hex, 'hex').toString('base64')}` : undefined)
export const integrityHex = (integrity) => Buffer.from(integrity.slice(integrity.indexOf('-') + 1), 'base64').toString('hex')
export const archiveIntegrity = (ecosystem, hex) => hexIntegrity(ARCHIVE_ALGORITHM[ecosystem], hex)

// Where another package (stasis's run-installed.js) registers the reader of how packages were installed.
export const INSTALLED = Symbol.for('@exodus/stasis-core/installed')
export const installedAccounts = (modules, root, options) => (modules.size > 0 && globalThis[INSTALLED]?.(modules, root, options)) || new Map()

// A tar is no zero-dependency work: stasis's run-archived.js registers its reader and writer here.
export const TGZ_FILE = 'stasis.tgz'
export const ARCHIVED = Symbol.for('@exodus/stasis-core/archived')
export const isTgzName = (path) => isNameOf(basename(path), TGZ_FILE)
export const misnamedTgz = (path) => `${path}: a tgz must be named ${TGZ_FILE} or <name>.${TGZ_FILE}`
export const ROOT_FILES = [CONFIG_FILE, LOCK_FILE, BUNDLE_FILE, TGZ_FILE]

export const BUNDLE_FORMATS = new Set(['br', 'tgz'])
export const bundleFileOf = (format) => (format === 'tgz' ? TGZ_FILE : BUNDLE_FILE)
export const formatOf = (file) => (isTgzName(file) ? 'tgz' : 'br')
export function assertFormatOf(file, format, what) {
  if (format === undefined || file === undefined || formatOf(file) === format) return
  throw new RangeError(`${what}, but '${file}' ${format === 'tgz' ? "isn't" : 'is'} a .stasis.tgz`)
}
export function defaultBundleName(format, exists) {
  if (format !== undefined) return bundleFileOf(format)
  if (!exists(TGZ_FILE)) return BUNDLE_FILE
  if (exists(BUNDLE_FILE)) throw new Error(`stasis: both ${BUNDLE_FILE} and ${TGZ_FILE} exist; set format or bundleFile in ${CONFIG_FILE}`)
  return TGZ_FILE
}
// gzip's magic. No stasis bundle starts so: brotli's first byte would ask a 16 MiB window, where stasis writes zlib's 4 MiB.
export const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b

const NODE_EXT_FORMATS = new Map([
  ['mjs', 'module'], ['cjs', 'commonjs'], ['json', 'json'],
  ['mts', 'module-typescript'], ['cts', 'commonjs-typescript'],
])
// .js/.ts (type/syntax-dependent) and .jsx/.tsx (transformed) classify as null, not a format; metroFormat's is generic.
const GENERIC_EXT_FORMATS = new Map([['js', 'generic-javascript'], ['ts', 'generic-typescript'], ['jsx', 'generic-javascript'], ['tsx', 'generic-typescript']])
export const JS_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts', '.jsx', '.tsx'])
export const CODE_EXTENSIONS = new Set([...NODE_EXT_FORMATS.keys(), ...GENERIC_EXT_FORMATS.keys()])
// As Node spells them, by extname: `Foo.MJS` and a `.mjs` dotfile are none (require loads them as commonjs).
export const nodeExtFormat = (path) => NODE_EXT_FORMATS.get(extname(path).slice(1))
export const WASM_EXT = '.wasm'

// --bundle=load serves the bundle's one file as one module.
export const SUFFIXED_MODULE = 'a query or fragment on a JS or JSON module, which Node loads as a module of its own'
export const SPLIT_WASM = 'a WASM module an import instantiates under another URL too, which Node loads as a module of its own'

// A path's own `?` and `#` are escaped in its URL: one here starts a query or fragment.
export const splitSuffix = (url) => (url.startsWith('file:') ? /^([^?#]*)(.*)$/su.exec(url).slice(1) : [url, ''])

// None where the file can stand for the URL; a WASM module's first instance is checked where the import is recorded.
export function suffixedURLReason(url, format) {
  const [bare, suffix] = splitSuffix(url)
  const ext = extname(bare)
  if (suffix === '' || ext === WASM_EXT) return undefined
  if (NODE_FORMATS.has(format) || CODE_EXTENSIONS.has(ext.slice(1))) return SUFFIXED_MODULE
  return 'a query or fragment, which Node keeps in the URL it resolves to'
}

export const metroFormat = (path) => nodeExtFormat(path) ?? GENERIC_EXT_FORMATS.get(extname(path).slice(1))

export const pathExt = (filePath) => /\.([^./\\]+)$/.exec(filePath)?.[1].toLowerCase() ?? ''

// Off Windows `\` is no separator but part of a name, and a name holding one is refused rather than taken for another path.
export function toPosix(path) {
  if (sep === '\\') return path.replaceAll('\\', '/')
  if (path.includes('\\')) throw new Error(`stasis: a path holding '\\' is not supported: ${path}`)
  return path
}

// A `..` SEGMENT: a bare startsWith('..') would also reject a legitimate `..cache` name.
export const relativeEscapes = (rel) => rel === '..' || rel.startsWith('../') || rel.startsWith(`..${sep}`) || isAbsolute(rel)

// Lexical: resolve real paths first where symlinks matter.
export const isPathWithin = (base, path) => !relativeEscapes(relative(base, path))

// Both rules are needed: pathExt('.env.local') is 'local', and the extension rule alone misses `.env.*`.
export function isDotEnvFile(name) {
  const base = basename(name).toLowerCase()
  return base === '.env' || base.startsWith('.env.') || pathExt(base) === 'env'
}

// What a sweep (`new URL()` assets, the native capture) never takes: secrets, and a name no bundle may carry.
export const isNeverSwept = (path) => isDotEnvFile(path) || isForbiddenFile(basename(path))

// A dotted entry (`data.bin`) is rejected: a file with an extension is keyed by it and would never match.
export function parseResourcesOption(label, resources) {
  if (resources === undefined) return new Set()
  if (!Array.isArray(resources)) throw new TypeError(`${label}: resources must be an array of extension/filename strings`)
  const out = new Set()
  for (const entry of resources) {
    if (typeof entry !== 'string') throw new TypeError(`${label}: resources entry must be a string, got ${typeof entry}`)
    const clean = entry.toLowerCase().replace(/^\./, '')
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(clean)) {
      throw new Error(`${label}: resources entry '${entry}' is not a valid extension or filename`)
    }
    if (CODE_EXTENSIONS.has(clean)) {
      throw new Error(`${label}: resources entry '${entry}' is a code extension; remove it`)
    }
    out.add(clean)
  }
  return out
}

// `lock`'s in the order extract's error lists them.
export const LOCK_MODES = new Set(['frozen', 'add', 'replace', 'ignore', 'none'])
export const BUNDLE_MODES = new Set(['none', 'ignore', 'add', 'replace', 'load', 'frozen'])
export const FS_MODES = new Set(['sync', 'async'])

export function memoized(fn, keyOf = (arg) => arg) {
  const cache = new Map()
  return (arg) => {
    const key = keyOf(arg)
    if (!cache.has(key)) cache.set(key, fn(arg))
    return cache.get(key)
  }
}

export const withoutBom = (text) => (text.charCodeAt(0) === 0xFE_FF ? text.slice(1) : text)

const unnegated = (entry) => (entry.startsWith('!') ? entry.slice(1) : entry)

// The config adds itself, so its files travel with it, unless an entry names it (`!stasis.config.json` too).
export function parseExtraOption(label, extra) {
  if (extra === undefined) return []
  if (!Array.isArray(extra)) throw new TypeError(`${label}: extra must be an array of paths or glob patterns`)
  for (const entry of extra) {
    if (typeof entry !== 'string' || entry === '') {
      throw new TypeError(`${label}: extra entry must be a non-empty string, got ${JSON.stringify(entry)}`)
    }
    if (entry === '!') throw new Error(`${label}: extra entry '!' needs a pattern to exclude`)
    if (relativeEscapes(normalize(unnegated(entry)))) {
      throw new Error(`${label}: extra entry '${entry}' must be a path or pattern within the project root`)
    }
  }
  return extra.some((entry) => extraPattern(entry) === CONFIG_FILE) ? [...extra] : [...extra, CONFIG_FILE]
}

export const extraPattern = (entry) => posix.normalize(unnegated(entry)).replace(/\/+$/u, '')

export const isGlobPattern = (path) => /[*?[{]|[!+@]\(/u.test(path)

// An entry's `reason` in stasis.config.json: what its graph is, beside the code an app runs (unset), as the suffix its
// consumer takes (`bundle:build`, `run:tool`, `bundle:test`).
export const ENTRY_REASONS = new Set(['build', 'tool', 'test'])
// Less an entry reason's suffix: `run:tool`'s `run`.
export function consumerBase(consumer) {
  const at = consumer.lastIndexOf(':')
  return at !== -1 && ENTRY_REASONS.has(consumer.slice(at + 1)) ? consumer.slice(0, at) : consumer
}
export function parseEntryReason(label, reason) {
  if (reason !== undefined && !ENTRY_REASONS.has(reason)) throw new Error(`${label}: reason must be "build", "tool" or "test", got ${JSON.stringify(reason)}`)
  return reason
}

// React Native's CLI, bundle and codegen scripts: a `metro: true` app's build tools.
const REACT_NATIVE_TOOLS = /^(?:react-native|@react-native-community\/cli(?:-[^/]+)?)$/u
const isReactNativeTool = (key) => REACT_NATIVE_TOOLS.test(splitNodeModulesPath(posix.normalize(toPosix(key)))?.name ?? '')

// Each config entry's `reason`, and whether it is Metro's: a React Native tool beside a `metro: true` entry, `build`
// where unset.
export function configEntryReasons(entries) {
  const metro = Object.values(entries).some((options) => isPlainObject(options) && options.metro === true)
  return new Map(Object.entries(entries).map(([key, options]) => {
    const reason = isPlainObject(options) ? parseEntryReason(`${CONFIG_FILE}: entries ${JSON.stringify(key)}`, options.reason) : undefined
    const metroTool = metro && isReactNativeTool(key)
    return [key, { reason: reason ?? (metroTool ? 'build' : undefined), metroTool }]
  }))
}

// Globbed over a tree and matched against a path alike, so no `.` or `..`: a glob walks through one, a match can't.
export function entryGlob(label, key) {
  const pattern = toPosix(key).replace(/^(?:\.\/)+/u, '')
  if (/(?:^|[/{,])\.\.?(?=[/},]|$)/u.test(pattern)) throw new Error(`${label}: a glob pattern may hold no . or .. segment but a leading ./`)
  return pattern
}

// The `entries` key naming the file at root-relative `rels`: a path before a pattern, and no pattern a dependency's.
export function entryKeyOf(keys, root, rels, label) {
  return keys.find((key) => rels.includes(toPosix(relative(root, resolve(root, key))))) ??
    keys.find((key) => isGlobPattern(key) && rels.some((rel) => !hasNodeModulesSegment(rel) && posix.matchesGlob(rel, entryGlob(label(key), key))))
}

export function parseLockfilesOption(label, lockfiles) {
  if (lockfiles === undefined) return undefined
  if (!Array.isArray(lockfiles) || lockfiles.length === 0) throw new TypeError(`${label}: lockfiles must be a non-empty array of paths`)
  const out = []
  for (const entry of lockfiles) {
    if (typeof entry !== 'string' || entry === '') {
      throw new TypeError(`${label}: lockfiles entry must be a non-empty string, got ${JSON.stringify(entry)}`)
    }
    if (entry.includes('\\') || posix.isAbsolute(entry)) {
      throw new Error(`${label}: lockfiles entry '${entry}' must be a POSIX path relative to the directory holding ${CONFIG_FILE}`)
    }
    const path = posix.normalize(entry)
    if (path.endsWith('/') || path === '.' || path === '..' || path.endsWith('/..')) {
      throw new Error(`${label}: lockfiles entry '${entry}' must name a file`)
    }
    if (out.includes(path)) throw new Error(`${label}: lockfiles names ${path} twice`)
    out.push(path)
  }
  return out
}

export const isBrotliQuality = (n) => Number.isInteger(n) && n >= 0 && n <= 11

// `${n}` must round-trip to the input, so non-canonical forms ('5.0', '05', ' 5 ') throw.
export function parseBrotliQuality(name, value) {
  const n = Number(value)
  if (`${n}` !== value || !isBrotliQuality(n)) throw new RangeError(`${name} must be an integer 0..11 (got '${value}')`)
  return n
}

export const valueFlagsOf = (options) => Object.entries(options).filter(([, { type }]) => type === 'string')
  .flatMap(([name, { short }]) => (short === undefined ? [`--${name}`] : [`--${name}`, `-${short}`]))

export const commaList = (value) => value.split(',').map((s) => s.trim()).filter(Boolean)

// Stops at the first positional, so `run`'s forwarded child argv survives.
export function parseLeadingOptions(argv, options, { valueFlags = valueFlagsOf(options), onError } = {}) {
  const takesValue = new Set(valueFlags)
  const flags = []
  while (argv.length > 0 && (argv[0].startsWith('-') || takesValue.has(flags.at(-1)))) flags.push(argv.shift())
  try {
    return parseArgs({ args: flags, options }).values
  } catch (cause) {
    onError(`Error: ${cause.message}`) // usage(), which exits
  }
}

export function classifyExtension(filePath, resources) {
  const format = classifyFormat(filePath)
  // A stylesheet is code a bundler's graph reaches, `css` in `resources` or not.
  if (format === null || NODE_FORMATS.has(format) || STYLESHEET_FORMATS.has(format)) return 'code'
  return inResources(filePath, resources) ? 'resource' : 'unknown'
}

// Bundler's `.bundle/config` is keyed by its dir too: a bare `config` is too common a name.
const IMPLICIT_RESOURCE_NAMES = new Set(['.nvmrc', '.ruby-version'])
export function inResources(path, resources) {
  const base = basename(path).toLowerCase()
  if (resources.has(pathExt(path) || base) || IMPLICIT_RESOURCE_NAMES.has(base)) return true
  return base === 'config' && basename(dirname(path)).toLowerCase() === '.bundle'
}

// Non-deterministic across installs, so the native capture skips them; also matched on a dir (`*.framework`).
const NATIVE_ARTIFACT_EXTS = new Set([
  'a', 'so', 'o', 'obj', 'dylib', 'lib', 'dll', 'exe', 'pdb',
  'aar', 'jar', 'class', 'dex',
  'node',
  'framework', 'xcframework', 'dsym',
  'xcodeproj', 'xcworkspace',
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z',
])
export const isNativeArtifact = (name) => NATIVE_ARTIFACT_EXTS.has(pathExt(name))

// Its bytes can't ride the text-only 'xml' format a `.plist` gets, so it needs `.plist` in `resources`.
export const isBinaryPlist = (name, content) => pathExt(name) === 'plist' && Buffer.isBuffer(content) && !isUtf8(content)

// Every value must be in KNOWN_FORMATS.
const CODE_EXT_FORMATS = new Map([
  ['sol', 'solidity'],
  ['php', 'php'],
  ['sh', 'shell'], ['bash', 'shell'],
  ['rs', 'rust'],
  ['teal', 'teal'],
  ['css', 'css'],
  ['mdx', 'mdx'],
  ['patch', 'patch'],
  ['java', 'java'],
  ['kt', 'kotlin'], ['kts', 'kotlin'],
  ['gradle', 'gradle'],
  ['m', 'objc'],
  ['mm', 'objcpp'],
  ['swift', 'swift'],
  ['c', 'c'],
  ['cc', 'cpp'], ['cxx', 'cpp'], ['cpp', 'cpp'], ['c++', 'cpp'],
  ['h', 'c-header'],
  ['hh', 'cpp-header'], ['hxx', 'cpp-header'], ['hpp', 'cpp-header'], ['h++', 'cpp-header'],
  ['rb', 'ruby'],
  ['py', 'python'], ['pyi', 'python'], ['pyw', 'python'],
  ['cmake', 'cmake'],
  ['podspec', 'podspec'],
  ['template', 'template'],
  ['xml', 'xml'], ['plist', 'xml'], ['xcprivacy', 'xml'], ['xcscheme', 'xml'],
  ['storyboard', 'xml'], ['entitlements', 'xml'], ['xcworkspacedata', 'xml'],
  ['env', 'env'],
  ['pbxproj', 'pbxproj'],
])

const CODE_NAME_FORMATS = new Map([
  ['podfile', 'podfile'],
  ['podfile.lock', 'podfile-lock'],
  ['gemfile', 'gemfile'],
  ['gemfile.lock', 'gemfile-lock'],
  ['cmakelists.txt', 'cmake'],
  ['gradlew', 'shell'],
  ['appfile', 'fastlane'],
  ['fastfile', 'fastlane'],
  ['apple-app-site-association', 'json'],
])

const SHELL_SHEBANG = /^#![^\n]*\b(?:bash|sh)\b/u
const isShellShebang = (content) => Buffer.isBuffer(content) && isUtf8(content) && SHELL_SHEBANG.test(content.subarray(0, 256).toString('utf8'))

// Not build inputs, so the Metro native capture skips them. `flow` covers the `*.js.flow` sidecars.
const NATIVE_EXCLUDE_EXTS = new Set(['md', 'log', 'map', 'flow', 'swiftdoc'])
const NATIVE_EXCLUDE_NAMES = new Set([
  'license', 'licence', 'third-party-licenses',
  '.prettierrc', '.prettierignore', '.prettierrc.js', '.gitattributes', '.flowconfig', '.eslintignore',
  '.releaserc', '.clang-format', '.buckconfig', '.watchmanconfig', '.editorconfig', 'circle.yml', '.swiftlint.yml',
  'documentation.yml',
  'yarn.lock',
  '.project',
  'gradle-wrapper.properties', // the APP's wrapper drives the build, not a module's own
])
export function isExcludedNativeFile(name, { win32 = process.platform === 'win32' } = {}) {
  if (NATIVE_EXCLUDE_NAMES.has(basename(name).toLowerCase())) return true
  const ext = pathExt(name)
  return NATIVE_EXCLUDE_EXTS.has(ext) || (!win32 && ext === 'bat')
}

// Compiled output (`ios-arm64`) at ANY depth. The PLATFORM segment is deliberately loose: the ARCH is the precision.
const APPLE_ARCH = String.raw`(?:arm64e|arm64_32|arm64|armv7k|armv7s|armv7|x86_64|i386)`
const APPLE_SLICE_DIR = new RegExp(String.raw`^[a-z0-9]+-${APPLE_ARCH}(?:_${APPLE_ARCH})*(?:-(?:simulator|maccatalyst))?$`, 'u')
export const isAppleSliceDir = (name) => APPLE_SLICE_DIR.test(name)

// Never a runtime module: the resolvers must refuse to land on one and fall through to the real `.js`.
export const isTypeDeclaration = (name) => /\.d\.[cm]?ts$/u.test(basename(name).toLowerCase())

// Absent on a first run but present on a later one, so a capture recording one conflicts on the next run.
export function isStasisArtifactName(name) {
  const base = basename(name).toLowerCase()
  return isLockfileName(base) || (base.includes('stasis') && base.endsWith('.br')) || isNameOf(base, TGZ_FILE)
}

// `name` is a BARE dir name, matched at any depth, so every walk agrees on what "not source" means.
const AUTO_EXCLUDED_DIRS = new Set([
  '.git', '.github', '.settings',
  'example', 'examples', // sample apps -- they import the package, they aren't it
  '__tests__', '__mocks__', 'jest',
])
export function isAutoExcludedDir(name) {
  const base = name.toLowerCase()
  return AUTO_EXCLUDED_DIRS.has(base) || isAppleSliceDir(base)
}

// `.env` holds secrets, stasis's outputs would attest themselves; only a glob reaches this, a NAMED path is added.
export const isAutoExcludedFile = (name) =>
  isTypeDeclaration(name) || isDotEnvFile(name) || isStasisArtifactName(name) || isExcludedNativeFile(name)

export function nameFormat(name) {
  const base = basename(name).toLowerCase()
  if (base === 'package.json' || base.endsWith('.podspec.json')) return 'json'
  if (base.endsWith('.cmake.in')) return 'cmake'
  return CODE_NAME_FORMATS.get(base)
}

// A format, null for a JS-family file, undefined if unrecognized.
export function classifyFormat(name, { content } = {}) {
  const byName = nameFormat(name)
  if (byName !== undefined) return byName
  const ext = pathExt(name)
  if (CODE_EXTENSIONS.has(ext)) return nodeExtFormat(name) ?? null
  return CODE_EXT_FORMATS.get(ext) ?? (ext === '' && isShellShebang(content) ? 'shell' : undefined)
}

export const stylesheetFormat = (name) => {
  const format = classifyFormat(name)
  return STYLESHEET_FORMATS.has(format) ? format : undefined
}

export const mdxFormat = (name) => {
  const format = classifyFormat(name)
  return MDX_FORMATS.has(format) ? format : undefined
}

export const extSetsEqual = (a, b) => a.size === b.size && a.isSubsetOf(b)

export const isExecutableMode = (stats) => stats.isFile() && (stats.mode & EXECUTE_BITS) !== 0

// `undefined`: the mode could NOT be observed (gone, EACCES, ELOOP, synthetic), no evidence of "not executable".
export function observeExecutable(abs, host = diskHost) {
  const stats = host.stat(abs)
  return stats === null ? undefined : isExecutableMode(stats)
}

// Windows reports no POSIX execute bits: "no bit" there is no evidence a POSIX capture's bit was removed.
export const canObserveExecuteBits = () => process.platform !== 'win32'

// A crafted `link.sh -> /etc/passwd` must not pull an external file into an attestable bundle.
export function assertRealPathWithinBase(realBase, baseDir, relPath, host = diskHost) {
  const real = host.realpath(join(baseDir, relPath))
  if (!isPathWithin(realBase, real)) throw new Error(`Refusing to follow symlink escaping bundle root: ${relPath} -> ${real}`)
}
