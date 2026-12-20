import { isUtf8 } from 'node:buffer'
import { dirname, join, posix, relative, resolve } from 'node:path'

import { isValidRepoField } from './bundle.js'
import { isPackageString, isSubpackage, posixPathEscapes } from './artifact-util.js'
import { diskHost } from './host.js'
import { assertRealPathWithinBase, hasNodeModulesSegment, memoized, relativeEscapes, splitNodeModulesPath, toPosix } from './util.js'

// As Node reads a package.json: UTF-8, past a byte order mark.
const utf8 = new TextDecoder()
export const packageJSONText = (bytes) => utf8.decode(bytes)

// Strict, as Node is: a broken one isn't `commonjs`.
export function packageType(file, host = diskHost, kept = (path, read) => read()) {
  const pkg = host.findPackageJSON(file)
  if (!pkg) return null
  return kept(pkg, () => {
    const type = readPackageJson('', pkg, { strict: true, host })?.type
    return type === 'module' || type === 'commonjs' ? type : null
  })
}

// By host package name, so any layout or alias matches. Add only a confirmed upstream layout, with its reason.
const VENDOR_DIRS = {
  __proto__: null,
  next: ['dist/compiled'], // the dependencies Next.js compiles in, ~140, each with a trimmed package.json
}

export const manifestIdentity = (pkg) => ({ name: pkg.name, ...(isPackageString(pkg.version) ? { version: pkg.version } : {}) })

export function vendoredPackageOf(rel, hostName, read) {
  const vendorDir = VENDOR_DIRS[hostName]?.find((dir) => rel.startsWith(`${dir}/`))
  if (vendorDir === undefined) return undefined
  let below = false
  for (let dir = posix.dirname(rel); dir.startsWith(`${vendorDir}/`); dir = posix.dirname(dir)) {
    const pkg = read(dir)
    if (pkg === null) continue
    below = true
    if (pkg?.name === undefined) continue // a `{"type":"module"}` marker inside the vendored package
    return isPackageString(pkg.name) ? { below, vendored: { dir, ...manifestIdentity(pkg) } } : { below }
  }
  return { below }
}

// Nested package.json files upstream leaves disagreeing with their root's. Add only a confirmed false positive.
const INCONSISTENT_PACKAGE_JSON_EXCEPTIONS = [
  'node_modules/@redis/client/dist/package.json', // stale build-time copy
  'node_modules/hashids/esm/package.json', // a `type` marker named `hashids-esm`, in every 2.x release
]

export const inNamespaceOf = (name, hostName) => typeof name === 'string' && name.startsWith(`${hostName}/`)

export function isPackagesManifest(file, pkg, host) {
  if (INCONSISTENT_PACKAGE_JSON_EXCEPTIONS.some((suffix) => file === suffix || file.endsWith(`/${suffix}`))) return true
  if (pkg.name !== undefined && pkg.name !== host.name && !inNamespaceOf(pkg.name, host.name)) return false
  return pkg.version === undefined || pkg.version === host.version
}

export function namedManifestOf(rel, read) {
  for (let dir = posix.dirname(rel); dir !== '.'; dir = posix.dirname(dir)) {
    const pkg = read(dir)
    if (pkg?.name !== undefined) return { dir, pkg }
  }
  return undefined
}

// A nearer package.json than the package's own, which Node takes the file's `type` from and Metro its fields.
export function scopeManifestOf(rel, pkgDir, exists) {
  if (pkgDir !== '.' && !rel.startsWith(`${pkgDir}/`)) return undefined
  for (let dir = posix.dirname(rel); dir !== pkgDir && dir !== '.'; dir = posix.dirname(dir)) {
    if (exists(`${dir}/package.json`)) return `${dir}/package.json`
  }
  return undefined
}

// `?? undefined` folds a literal `"version": null` into the one absent-version spelling.
function packageMetadata(pkgDir, pkg, inNodeModules, more) {
  const repo = inNodeModules ? packageRepo(pkg) : undefined
  return { pkgDir, name: pkg.name, version: pkg.version ?? undefined, ...(inNodeModules ? { ecosystem: 'npm' } : {}), ...(repo === undefined ? {} : { repo }), ...more }
}

// In node_modules a bucket's package.json needs name and version; outside, a name alone, as State#locateModule.
function findPackageMetadata(fileRelPath, read) {
  const file = toPosix(fileRelPath)
  const nm = splitNodeModulesPath(file)
  const hostPkg = nm === null ? undefined : read(`${nm.dir}/package.json`)
  const holds = hostPkg?.name && hostPkg.version
  // A file in a vendored package is its host's, as State#locateModule has it.
  const vendor = holds ? vendoredPackageOf(nm.rel, hostPkg.name, (sub) => read(`${nm.dir}/${sub}/package.json`)) : undefined
  if (vendor?.below) {
    const { dir: sub, ...identity } = vendor.vendored ?? {}
    return packageMetadata(nm.dir, hostPkg, true, vendor.vendored && { vendored: { [sub]: identity } })
  }
  const isHostsNested = (sub, pkg) => sub !== undefined && holds && (pkg.private === true || isPackagesManifest(`${nm.dir}/${sub}/package.json`, pkg, hostPkg))
  // As State#locateModule: past a subpackage, a nested one of the package's, or a `private` one (npm publishes none).
  let subpackages
  let nearest = true
  for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
    const pkg = read(posix.join(dir, 'package.json'))
    const inNodeModules = hasNodeModulesSegment(dir)
    const sub = nm !== null && dir.startsWith(`${nm.dir}/`) ? dir.slice(nm.dir.length + 1) : undefined
    if (isSubpackage(pkg?.name, hostPkg?.name, sub)) {
      if (nearest) subpackages = { [sub]: manifestIdentity(pkg) }
    } else if (pkg?.name && (pkg.version || !inNodeModules) && !isHostsNested(sub, pkg)) {
      const own = dir === nm?.dir ? subpackages : undefined
      return packageMetadata(dir, pkg, inNodeModules, own && { subpackages: own })
    }
    if (pkg?.name) nearest = false
    if (posix.dirname(dir) === dir) return null // '.' and a filesystem root are their own dirname
  }
}

// Keyed by directory, the only thing findPackageMetadata's answer depends on.
export function packageLookup(baseDir, options) {
  const read = memoized((rel) => readPackageJson(baseDir, rel, options))
  return memoized((path) => findPackageMetadata(path, read), (path) => posix.dirname(path))
}

export const NO_ENTRY = new Set(['ENOENT', 'ENOTDIR'])

// Only an absent dir has no entries: one unreadable would drop files without a word.
export function readdirOrEmpty(dir, host) {
  try {
    return host.readdir(dir)
  } catch (err) {
    if (NO_ENTRY.has(err?.code)) return []
    throw err
  }
}

export function lexists(p, host) {
  try {
    host.readlink(p)
    return true
  } catch (err) {
    if (NO_ENTRY.has(err.code)) return false
    throw err
  }
}

// host.stat answers null for any failure, as Node's module lookup does; this, only when nothing is there.
function statOrFail(host, file, fail) {
  const stat = host.stat(file)
  if (stat !== null) return stat
  try {
    host.readFile(file)
  } catch (err) {
    if (NO_ENTRY.has(err.code)) return null
    throw fail(err)
  }
  throw fail(new Error(`${file} could be read but not stat'ed`))
}

export const statStrict = (host, file, label) =>
  statOrFail(host, file, (cause) => new Error(`${label}: can't be read (${cause.code ?? cause.message})`, { cause }))

export const invalidPackageConfig = (path, cause) =>
  Object.assign(new Error(`Invalid package config ${path}.`, cause === undefined ? {} : { cause }), { code: 'ERR_INVALID_PACKAGE_CONFIG' })

export const packageJSONStat = (host, file) => statOrFail(host, file, (cause) =>
  Object.assign(new Error(`Cannot read package config ${file}: ${cause.code ?? cause.message}.`, { cause }), { code: 'ERR_INVALID_PACKAGE_CONFIG' }))

// A FIFO, a socket, a device or a link to one (`/dev/stdin`) throws rather than stalling or reading the process's input.
export function readRegularFileOrNull(file, label, host = diskHost) {
  const stat = statStrict(host, file, label)
  if (stat === null || stat.isDirectory()) return null
  if (!stat.isFile()) throw new Error(`${label}: not a regular file`)
  return host.readFile(file)
}

// Past a BOM, as npm and Node. null on any failure, unless `strict`: then only when nothing is there.
export function readPackageJson(baseDir, rel, { strict = false, check, host = diskHost } = {}) {
  const file = join(baseDir, rel)
  const stat = strict ? statStrict(host, file, rel) : host.stat(file)
  if (stat === null || stat.isDirectory()) return null
  check?.(rel)
  // Lenient lookups decode it as they always have (a stray byte as U+FFFD).
  if (!strict) return stat.isFile() ? readJson(file, host) : null
  if (!stat.isFile()) throw new Error(`${rel}: not a regular file`)
  const bytes = host.readFile(file)
  if (!isUtf8(bytes)) throw new Error(`${rel}: not valid UTF-8`)
  try {
    return JSON.parse(packageJSONText(bytes))
  } catch (err) {
    // Never the parser's message, which quotes the text (a file that isn't JSON may be anything, a secret included).
    const at = /\(line \d+ column \d+\)/u.exec(err.message)?.[0]
    // eslint-disable-next-line preserve-caught-error -- the parser's error quotes the file
    throw new Error(`${rel} is not valid JSON${at ? ` ${at}` : ''}`)
  }
}

// What a bundle records the project as. Strict: a broken package.json would record `workspace@0.0.0`.
export function projectIdentity(baseDir, host = diskHost) {
  const pkg = readPackageJson(baseDir, 'package.json', { strict: true, host }) ?? {}
  return { name: pkg.name ?? 'workspace', version: pkg.version ?? '0.0.0' }
}

export function normalizeEntries(entries, cwd) {
  const baseDir = resolve(cwd)
  return entries.map((e) => {
    const rel = toPosix(relative(baseDir, resolve(cwd, e)))
    if (relativeEscapes(rel)) throw new Error(`Entry escapes baseDir: ${e}`)
    return rel
  })
}

export function readModuleManifest({ baseDir, realBase, rel, host = diskHost } = {}) {
  const absolute = join(baseDir, rel)
  if (statStrict(host, absolute, rel) === null) return null
  assertRealPathWithinBase(realBase, baseDir, rel, host)
  const buf = host.readFile(absolute)
  if (!isUtf8(buf)) throw new Error(`package.json is not valid UTF-8: ${rel}`)
  return buf
}

// Never throws: a missing/unreadable/malformed file yields null.
export function readJson(file, host = diskHost) {
  try {
    return JSON.parse(packageJSONText(host.readFile(file)))
  } catch {
    return null
  }
}

// Userinfo holds only what RFC 3986 allows: `https://evil.example?@github.com/a/b` isn't GitHub's.
export function parseGithubRepository(url) {
  if (typeof url !== 'string') return null
  const match = /^(?:github:|(?:git\+)?(?:(?:https?|ssh|git):\/\/(?:[\w.~%!$&'()*+,;=:-]*@)?(?:www\.)?github\.com(?::\d+)?\/|ssh:\/\/(?:[\w.~%!$&'()*+,;=-]*@)?(?:www\.)?github\.com:|(?:[^@/:]+@)?(?:www\.)?github\.com:))?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/iu.exec(url.trim().replace(/#.*$/su, ''))
  const github = match && `${match[1]}/${match[2]}`
  return github && isValidRepoField('github', github) ? github : null
}

const GIT_ORIGIN_URL = '[remote "origin"]\n\turl = '
export function gitOriginUrl(text) {
  const at = text?.indexOf(GIT_ORIGIN_URL) ?? -1
  if (at === -1) return null
  return text.slice(at + GIT_ORIGIN_URL.length).split('\n', 1)[0].trim() || null
}

// Read through `host` (never the --fs-patched fs), it is never captured.
export const readText = (host, file) => {
  try {
    return host.readFile(file).toString('utf8')
  } catch {
    return null
  }
}

// The branch is taken as one segment: one holding a `/` reads as part of the dir.
export function githubHomepageDirectory(homepage, github) {
  if (typeof homepage !== 'string') return undefined
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/]+\/[^/]+)\/tree\/[^/#?]+\/([^#?]+)/iu.exec(homepage.trim())
  if (!match || match[1].toLowerCase() !== github.toLowerCase()) return undefined
  try {
    return decodeURIComponent(match[2])
  } catch {
    return undefined
  }
}

const repoLocation = (directory) => (isValidRepoField('directory', directory) ? { directory } : {})

function gitDirs(dotGit, host) {
  const pointer = readText(host, dotGit) // null for a `.git` directory (EISDIR)
  const gitDir = pointer?.startsWith('gitdir: ') ? resolve(dirname(dotGit), pointer.slice('gitdir: '.length).trim()) : dotGit
  const common = readText(host, join(gitDir, 'commondir'))?.trim()
  return { gitDir, commonDir: common ? resolve(gitDir, common) : gitDir }
}

function gitHeadCommit({ gitDir, commonDir }, host) {
  const head = readText(host, join(gitDir, 'HEAD'))?.trim()
  if (!head) return undefined
  let commit = head
  if (head.startsWith('ref: ')) {
    const ref = head.slice('ref: '.length)
    if (!ref.startsWith('refs/') || posixPathEscapes(ref)) return undefined
    commit = readText(host, join(commonDir, ref))?.trim() ??
      readText(host, join(commonDir, 'packed-refs'))?.split('\n').find((line) => line.endsWith(` ${ref}`))?.split(' ')[0]
  }
  return isValidRepoField('commit', commit) ? commit : undefined
}

// Read through `host`, under `.git` alone; git never runs.
export function checkoutCommit(dir, host = diskHost) {
  const dotGit = join(dir, '.git')
  return host.stat(dotGit) === null ? undefined : gitHeadCommit(gitDirs(dotGit, host), host)
}

function repositoryUrl(json) {
  const repository = json?.repository
  const url = typeof repository === 'string' ? repository : repository?.url
  return typeof url === 'string' ? url : undefined
}

function declaredRepo(json, rel) {
  const github = parseGithubRepository(repositoryUrl(json))
  if (!github) return undefined
  const declared = typeof json.repository.directory === 'string'
  // A GitHub tree `homepage` places a package below the root, never at it; Windows users write `\` as a separator.
  const path = (declared ? json.repository.directory : githubHomepageDirectory(json.homepage, github))?.replaceAll('\\', '/')
  const parts = path?.split('/')
  // No directory where none is declared (unknown, not the root) or it has a `..` part (`a/..` is no claim on the root).
  if (parts === undefined || parts.includes('..')) return { github }
  if (!declared && parts.every((part) => part === '' || part === '.')) return { github }
  const directory = posix.join(path, rel).replace(/^\/+|\/+$/gu, '')
  return { github, ...repoLocation(directory === '.' ? '' : directory) }
}

// lerna writes `gitHead` into package.json too (npm publish only into the registry's document), and npm keeps it.
export function packageRepo(json) {
  const repo = declaredRepo(json, '')
  return repo !== undefined && isValidRepoField('commit', json.gitHead) ? { ...repo, commit: json.gitHead } : repo
}

// Its commit is git's HEAD alone, never a package.json's `gitHead`: a project's own files likely changed since.
export function detectRepo(dir, host = diskHost) {
  const start = resolve(dir)
  let pkg = null // null: no package.json `repository` seen yet; undefined: one seen, not GitHub
  for (let cursor = start; ; cursor = dirname(cursor)) {
    const rel = toPosix(relative(cursor, start))
    if (pkg === null) {
      const json = readJson(join(cursor, 'package.json'), host)
      if (repositoryUrl(json) !== undefined) pkg = declaredRepo(json, rel)
    }
    const dotGit = join(cursor, '.git')
    if (host.stat(dotGit) !== null) {
      const dirs = gitDirs(dotGit, host)
      const github = parseGithubRepository(gitOriginUrl(readText(host, join(dirs.commonDir, 'config'))))
      if (!github) return pkg ?? undefined
      const commit = gitHeadCommit(dirs, host)
      return { github, ...repoLocation(rel), ...(commit === undefined ? {} : { commit }) }
    }
    if (dirname(cursor) === cursor) return pkg ?? undefined
  }
}
