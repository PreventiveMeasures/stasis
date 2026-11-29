import { hash } from 'node:crypto'
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path'

import { isValidRepoField } from '@exodus/stasis-core/bundle'
import { parseGithubRepository, readText } from '@exodus/stasis-core/bundle-util'
import { diskHost } from '@exodus/stasis-core/host'
import { hexIntegrity, isNpmInstalled, isPlainObject, memoized, moduleInfo, relativeEscapes, tarballIntegrityOf, toPosix, upsert, withoutBom } from '@exodus/stasis-core/util'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { parseYaml } from '@preventive/lockfile/yaml.js'
import { parseYarn1Lockfile } from '@preventive/lockfile/yarn1.js'

// What the package manager that laid out a node_modules recorded there; one missing names nothing, and so does
// one that can't be read, which is said so (RECORD).

function githubCommit(repo, commit) {
  const github = parseGithubRepository(repo)
  return github !== null && isValidRepoField('commit', commit) ? { github, commit } : undefined
}

const CODELOAD = /^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\/([^/]+)$/u
const githubTarball = (url) => {
  const [, github, commit] = CODELOAD.exec(url) ?? []
  return isValidRepoField('github', github) ? githubCommit(github, commit) : undefined
}

export const resolutionCommit = (resolution) => {
  if (resolution?.type === 'git') return githubCommit(resolution.repo, resolution.commit)
  return resolution?.type === 'tarball' ? githubTarball(resolution.tarball ?? '') : undefined
}

// As pnpm hashes a patch: a sha256 in hex of its text with its CRLFs as LFs, or as it is.
export const isPatchOf = (text, patchHash) => [text.replaceAll('\r\n', '\n'), text].some((one) => hash('sha256', one) === patchHash)

export const patchIntegrity = (patchHash) => (/^[\da-f]{64}$/u.test(patchHash ?? '') ? hexIntegrity('sha256', patchHash) : undefined)

const repoAt = (commit, path = '') => {
  const directory = path.replace(/^\/+|\/+$/gu, '')
  return commit && { github: commit.github, ...(isValidRepoField('directory', directory) && { directory }), commit: commit.commit }
}

const NONE = () => undefined

// A git dependency's `resolved` is the URL npm clones, `#` and the commit.
const npmCommit = (resolved) => {
  if (typeof resolved !== 'string') return undefined
  if (!/^git(?:\+[\w.-]+)?:/u.test(resolved)) return githubTarball(resolved)
  const at = resolved.lastIndexOf('#')
  return at === -1 ? undefined : githubCommit(resolved.slice(0, at), resolved.slice(at + 1))
}

const unreadable = (file, cause) => new Error(`${file}: ${cause?.message ?? 'not a lockfile'}`, { cause })

// What a file that is there but can't be read is taken as, by what reads it: the lockfile beside a
// node_modules stops the build (LOCKFILE); an install record names nothing, as one missing does, and is
// said so, once a process for each way it can't be (each build of several reads it anew), as what the
// packages it installed record goes with it (RECORD); the yarn.lock .yarn-integrity is read with names
// nothing (QUIET), as the build then reads it as the lockfile beside it, and so does .modules.yaml, whose
// locations alone go with it, each package then held by its name and version.
const LOCKFILE = (file, cause) => {
  throw unreadable(file, cause)
}
const warned = new Set()
const RECORD = (file, cause) => {
  const warning = `[stasis] ${unreadable(file, cause).message}; read as no install record, so no package installed there records its integrity, patch or commit`
  if (!warned.has(warning)) console.warn(warning)
  warned.add(warning)
  return undefined
}
const QUIET = () => undefined

function parseLock(file, host, onUnreadable, parse) {
  const text = readText(host, file)
  if (text === null) return host.stat(file) === null ? undefined : onUnreadable(file, new Error("can't be read"))
  try {
    return parse(withoutBom(text))
  } catch (cause) {
    return onUnreadable(file, cause)
  }
}

export const nameAt = (location) => location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length)

// By name and version, or `name@` (a directory's): of two that differ, either may be the one installed, so its version
// alone, `ambiguous`. Of `location`'s package by its own `name` (an alias's), else the name it is installed as.
function byId(entries) {
  const records = new Map()
  for (const [id, record] of entries) {
    const known = records.get(id)
    records.set(id, known === undefined || JSON.stringify(known) === JSON.stringify(record) ? record : { version: record.version, ambiguous: true })
  }
  const find = (name, version) => records.get(`${name}@${version}`) ?? records.get(`${name}@`)
  return (location, version, name) => (name === undefined ? undefined : find(name, version)) ?? find(nameAt(location), version)
}

function npmLocks(file, host, onUnreadable) {
  const parsed = parseLock(file, host, onUnreadable, (text) => ({ packages: JSON.parse(text).packages }))
  if (parsed === undefined) return undefined
  const { packages } = parsed
  if (!isPlainObject(packages)) return onUnreadable(file)
  return (location) => {
    const entry = Object.hasOwn(packages, location) ? packages[location] : undefined
    return isPlainObject(entry) ? { version: entry.version, repo: repoAt(npmCommit(entry.resolved)), integrity: entry.integrity } : undefined
  }
}

const resolutionOf = (resolution) => (resolution?.type === 'git' ? `${resolution.repo}#${resolution.commit}` : resolution?.sha1 === undefined ? resolution?.tarball : `${resolution.tarball}#${resolution.sha1}`)

// The directory a `file:` spec names, or with `linked` a `link:` one; none for a tarball's.
function localDirectory(spec, linked) {
  const path = (linked ? /^(?:file|link):(.+)$/u : /^file:(.+)$/u).exec(spec)?.[1]
  return path === undefined || /\.(?:tgz|tar\.gz|tar)$/u.test(path) ? undefined : path
}

// yarn locks a directory by its spec alone, from yarn.lock's directory (a workspace's too): the one of a yarn.lock
// entry's patterns, or with `linked` its `link:`'s too.
export const yarnDirectory = ({ patterns, resolution }, { linked = true } = {}) => (resolution === undefined
  ? (patterns ?? []).map((pattern) => localDirectory(pattern.slice(pattern.indexOf('@', 1) + 1), linked)).find(Boolean)
  : undefined)

// A directory's entry as .yarn-integrity has it resolved, at ''.
const yarnEntries = (file, host, onUnreadable) => parseLock(file, host, onUnreadable, (text) => {
  const entries = new Set(Object.values(parseYarn1Lockfile(text, { checkVersions: false }).packages))
  return [...entries].map(({ patterns, name, version, resolution }) => {
    const local = yarnDirectory({ patterns, resolution }, { linked: false })
    return {
      id: `${name}@${version}`,
      patterns,
      record: local === undefined
        ? { version, resolved: resolutionOf(resolution), repo: repoAt(resolutionCommit(resolution)), integrity: resolution?.integrity }
        : { version, resolved: '', directory: resolve(dirname(file), local) },
    }
  })
})

// As pnpm 10 to 12's depPathToFilename names `key`'s store directory, and the `_<hash>` one cut short ends with.
const storeNames = (key) => {
  let name = key.replace(/[\\/:*?"<>|#]/gu, '+')
  if (name.includes('(')) name = name.replace(/\)$/u, '').replace(/\)\(|\(|\)/gu, '_')
  return [name, `_${hash('sha256', name).slice(0, 32)}`]
}
export const STORE_HASH = /_[\da-f]{32}$/u

// node_modules/.pnpm/lock.yaml copies the pnpm-lock.yaml beside node_modules, its paths from there.
const pnpmBase = (file) => (basename(file) === 'lock.yaml' ? resolve(file, '../../..') : dirname(file))

// Of the lockfile `file` and the `patchers` (`[selector, { hash, path }]`) it locks: the file each hash's patch is in.
function patchLocator(file, patchers, host) {
  const base = pnpmBase(file)
  const settings = join(base, 'pnpm-workspace.yaml')
  const named = memoized(() => {
    const patches = parseLock(settings, host, LOCKFILE, parseYaml)?.patchedDependencies
    return isPlainObject(patches) ? patches : {}
  })
  // Every file named for the hash held to it; of two of one text, the first named, as deptree records it.
  return memoized((patchHash) => {
    const [first] = patchers.filter(([, patch]) => patch.hash === patchHash).map(([selector, patch]) => {
      const refused = (why) => new Error(`${file} patches ${selector} with ${patchHash}: ${why}`)
      // pnpm 11's lockfile names a patch by its hash alone, its file in pnpm-workspace.yaml.
      const path = patch.path ?? named()[selector]
      if (typeof path !== 'string') throw refused(`neither it nor ${settings} names the patch's file`)
      const at = resolve(base, path)
      const text = readText(host, at)
      if (text === null) throw refused(`${at} can't be read`)
      if (!isPatchOf(text, patchHash)) throw refused(`${at} is a patch of another hash`)
      return at
    })
    return first
  })
}

// Where pnpm hoists, the key of the package it put at each location from `dir` (pnpm 10 to 12 write .modules.yaml as
// JSON), as its `hoistedLocations` records them; a location given two keys, none. None recorded, or unreadable, none.
function hoistedAt(dir, host) {
  const modules = parseLock(join(dir, 'node_modules', '.modules.yaml'), host, QUIET, (text) => {
    try {
      return JSON.parse(text)
    } catch {
      return parseYaml(text)
    }
  })
  if (!isPlainObject(modules?.hoistedLocations)) return undefined
  const keys = new Map()
  for (const [key, locations] of Object.entries(modules.hoistedLocations)) {
    if (!Array.isArray(locations)) continue
    for (const location of locations.filter((one) => typeof one === 'string').map((one) => one.split(sep).join('/'))) {
      keys.set(location, keys.has(location) && keys.get(location) !== key ? undefined : key)
    }
  }
  return keys
}

// Where pnpm hoists, a project's (an importer's) dependency is the package at the first `node_modules/<name>` up from
// its directory, as Node resolves it: that location holds the one the project locks (an alias's or an override's too).
// `aliases`, the names pnpm's copy of the lockfile lists a project's dependency by where it is read, are those held so:
// the place of one it left out (a devDependency `pnpm install --prod` skips) holds whatever hoists into it. `named`
// carries the names this one lists. Any other location's package is, with `hoisted` (hoistedAt's), the one of the key
// pnpm put there, else (one the lockfile lacks, or none recorded) held by its name and version: a workspace's
// dependency nested in it, the top-level location of its name may hold another version, hoisted from deeper. pnpm's
// copy is its current lockfile, whose snapshots of an install that left devDependencies out keep in their keys the
// optional peers only those install, and lose their edges to them.
function pnpmLocks(file, host, onUnreadable, { aliases, hoisted } = {}) {
  const current = basename(file) === 'lock.yaml'
  const parsed = parseLock(file, host, onUnreadable, (text) => ({ lockfile: parsePnpmLockfile(text, { current }).lockfile }))
  if (parsed === undefined) return undefined
  const { lockfile } = parsed
  // Of its patches alone: the cache keeps a run's locators, which must not hold the lockfile.
  const patchers = Object.entries(lockfile?.patchedDependencies ?? {})
  const patchAt = patchers.length === 0 ? undefined : patchLocator(file, patchers, host)
  const stored = new Map()
  const keyed = new Map()
  const ids = []
  for (const [key, { name, version, resolution, patchHash }] of Object.entries(lockfile?.packages ?? {})) {
    // A directory's from the lockfile's, which pnpm copies into the store: no archive, no commit.
    const from = resolution?.type === 'directory' ? { directory: resolve(pnpmBase(file), resolution.directory) } : { repo: repoAt(resolutionCommit(resolution), resolution?.path), integrity: resolution?.integrity }
    const record = { version, ...from, patchHash, ...(patchHash !== undefined && { patchAt }) }
    for (const store of storeNames(key)) stored.set(store, record)
    keyed.set(key, record)
    ids.push([`${name}@${version ?? ''}`, record])
  }
  // Each project's dependencies by the name each is installed as, and the project's directory from the lockfile's.
  const depending = new Map()
  const listed = new Set()
  for (const [project, importer] of Object.entries(lockfile?.importers ?? {})) {
    for (const [as, key] of [importer.dependencies, importer.devDependencies, importer.optionalDependencies].flatMap((deps) => Object.entries(deps ?? {}))) {
      const record = keyed.get(key)
      if (record === undefined || !(aliases?.has(as) ?? true)) continue
      listed.add(as)
      upsert(depending, as, () => []).push([project, record])
    }
  }
  const base = pnpmBase(file)
  const resolving = new Map()
  const resolvedAt = (project, as) => upsert(resolving, `${project}\n${as}`, () => {
    for (let at = posix.normalize(project); ; at = posix.dirname(at)) {
      const location = posix.join(at, 'node_modules', as)
      if (host.stat(join(base, location)) !== null) return location
      if (posix.dirname(at) === at) return undefined
    }
  })
  // Of projects that resolve it there and lock it otherwise, one of another version than `version`, else the first.
  const atProjects = (location, version) => {
    const as = nameAt(location)
    const records = (depending.get(as) ?? []).filter(([project]) => resolvedAt(project, as) === location).map(([, record]) => record)
    const distinct = [...new Map(records.map((record) => [JSON.stringify(record), record])).values()]
    return distinct.length > 1 ? distinct.find((record) => record.version !== version) ?? distinct[0] : distinct[0]
  }
  const named = byId(ids)
  const placed = (location) => keyed.get(hoisted?.get(location))
  return {
    stored: (name) => stored.get(name) ?? stored.get(STORE_HASH.exec(name)?.[0]),
    named: Object.assign((location, version, name) => atProjects(location, version) ?? placed(location) ?? named(location, version, name), { aliases: listed, hoisted }),
  }
}

const MANAGERS = [
  {
    marker: '.package-lock.json',
    lockfiles: ['npm-shrinkwrap.json', 'package-lock.json'],
    installed: (dir, host) => {
      const locks = npmLocks(join(dir, 'node_modules', '.package-lock.json'), host, RECORD)
      return locks && ((location, version) => {
        const record = locks(location)
        return record?.version === version ? record : undefined
      })
    },
    locks: (file, host) => npmLocks(file, host, LOCKFILE),
    none: () => 'it locks none there',
  },
  {
    marker: '.yarn-integrity',
    lockfiles: ['yarn.lock'],
    installed: (dir, host) => {
      const file = join(dir, 'node_modules', '.yarn-integrity')
      const integrity = parseLock(file, host, RECORD, (text) => {
        const { lockfileEntries } = JSON.parse(text)
        if (!isPlainObject(lockfileEntries)) throw new Error('no lockfileEntries')
        return lockfileEntries
      })
      const entries = integrity !== undefined && yarnEntries(join(dir, 'yarn.lock'), host, QUIET)
      if (!entries) return undefined
      // What .yarn-integrity has of an entry installed otherwise: a changed yarn.lock often moves a git dependency's commit.
      const installedAs = ({ patterns, record }) => patterns.map((pattern) => (Object.hasOwn(integrity, pattern) ? integrity[pattern] : 'none')).find((resolved) => resolved !== record.resolved)
      return byId(entries.map((entry) => {
        const resolved = installedAs(entry)
        return [entry.id, resolved === undefined ? entry.record : { version: entry.record.version, resolved }]
      }))
    },
    locks: (file, host) => byId(yarnEntries(file, host, LOCKFILE).map(({ id, record }) => [id, record])),
    none: (version) => `${version}; it locks none`,
  },
  {
    marker: '.modules.yaml',
    lockfiles: ['pnpm-lock.yaml'],
    // Its copy of the lockfile missing, .modules.yaml's locations still place what pnpm-lock.yaml locks.
    installed: (dir, host) => {
      const hoisted = hoistedAt(dir, host)
      return pnpmLocks(join(dir, 'node_modules', '.pnpm', 'lock.yaml'), host, RECORD, { hoisted })?.named ?? (hoisted && Object.assign(() => undefined, { hoisted }))
    },
    locks: (file, host, { aliases, hoisted }) => pnpmLocks(file, host, LOCKFILE, { aliases, hoisted }).named,
    none: (version) => `${version}; it locks none`,
  },
]

// Null where there is neither record nor lockfile. Of several lockfiles, the one whose package manager alone left its
// record, else refused; of several records, none is read, as which was last is not known.
function layoutOf(dir, host) {
  const marked = MANAGERS.filter(({ marker }) => host.stat(join(dir, 'node_modules', marker)) !== null)
  const locking = MANAGERS.flatMap((manager) => manager.lockfiles.map((name) => join(dir, name)).filter((file) => host.stat(file) !== null).slice(0, 1).map((file) => [manager, file]))
  if (marked.length === 0 && locking.length === 0) return null
  const held = locking.length > 1 ? locking.filter(([manager]) => marked.length === 1 && marked[0] === manager) : locking
  if (locking.length > 1 && held.length === 0) throw new Error(`${dir}: ${locking.map(([, file]) => basename(file)).join(' and ')} are both there, and which installed its node_modules isn't known`)
  const [manager = marked.length === 1 ? marked[0] : undefined, lockfile] = held[0] ?? []
  const installed = (marked.length === 1 && marked[0] === manager && manager.installed(dir, host)) || NONE
  return { installed, lockfile, locks: lockfile && manager.locks(lockfile, host, installed), none: manager?.none }
}

// pnpm's, where it isolates: `store`'s lock.yaml held to the pnpm-lock.yaml of the directory the store is in.
function storeOf(store, host) {
  const lockfile = join(dirname(dirname(store)), 'pnpm-lock.yaml')
  return { installed: pnpmLocks(join(store, 'lock.yaml'), host, RECORD)?.stored ?? NONE, lockfile, locks: pnpmLocks(lockfile, host, LOCKFILE)?.stored, none: () => 'it locks none there' }
}

const commitLabel = (repo) => (repo ? `${repo.github}${repo.directory ? `/${repo.directory}` : ''}@${repo.commit}` : 'none')

function lockDiffers(version, installed, locked, none) {
  if (locked === undefined) return none(version)
  if (locked.version !== undefined && locked.version !== version) return `${version}; it locks ${locked.version}`
  if (installed === undefined) return undefined
  if (installed.resolved !== undefined && installed.resolved !== locked.resolved) return `installed from ${installed.resolved}; it locks ${locked.resolved ?? 'none'}`
  if (installed.directory !== locked.directory) return `installed from ${installed.directory ?? 'no directory'}; it locks ${locked.directory ?? 'none'}`
  if (commitLabel(installed.repo) !== commitLabel(locked.repo)) return `at ${commitLabel(installed.repo)}; it locks ${commitLabel(locked.repo)}`
  if (tarballIntegrityOf(installed.integrity) !== tarballIntegrityOf(locked.integrity)) return `installed with ${installed.integrity ?? 'no integrity'}; it locks ${locked.integrity ?? 'none'}`
  if (installed.patchHash !== locked.patchHash) return `installed with the patch ${installed.patchHash ?? 'none'}; it locks ${locked.patchHash ?? 'none'}`
  return undefined
}

const PNPM_PACKAGE = /^(.*\/node_modules\/\.pnpm)\/([^/]+)\/node_modules\/(?:@[^/]+\/)?[^/]+$/u

// An npm tarball's integrity is its sha512 alone; only an npm dependency has a patch. One installed from a `directory`
// (from the bundle root) has neither: a patch to it would be to the directory's files, whose copy no record tells of.
export function installedMetadata(dir, ecosystem, { repo, integrity, patchHash, directory } = {}) {
  const npm = isNpmInstalled(dir, ecosystem)
  if (npm && directory !== undefined) {
    if (patchHash !== undefined) throw new Error(`${dir} is installed from ${directory} with a patch, which stasis records of no package installed from a directory`)
    return { ...(repo && { repo }), directory }
  }
  const tarball = npm ? tarballIntegrityOf(integrity) : integrity
  const patch = npm ? patchIntegrity(patchHash) : undefined
  return { ...(repo && { repo }), ...(tarball && { integrity: tarball }), ...(patch && { patch: { integrity: patch } }) }
}

// `source` as pnpm before 12 copies a bin with a CRLF `#!` line, that line's CR dropped; undefined for any other.
export function lfShebang(source) {
  const lf = source.indexOf(0x0a)
  if (source[0] !== 0x23 || source[1] !== 0x21 || lf < 2 || source[lf - 1] !== 0x0d) return undefined
  return Buffer.concat([source.subarray(0, lf - 1), source.subarray(lf)])
}

const isCopyOf = (copy, source) => Buffer.compare(copy, source) === 0 || Buffer.compare(copy, lfShebang(source) ?? source) === 0

// One file, its two names hardlinks pnpm makes: what a host tells no inode of is read.
const sameFile = (a, b) => a.ino > 0 && a.dev === b.dev && a.ino === b.ino

// Each of `files` the copy at `real` holds is the one at `source` it was copied from, else the copy is stale: it was
// edited apart from its source, or its source since (a hardlink pnpm made broken as an editor saves anew). Where no
// source is there (node_modules alone copied into an image), nothing tells. Each copy once, of those `held` holds.
function heldToSource(dir, real, files, source, directory, host, held) {
  if (!host.stat(source)?.isDirectory()) return
  for (const rel of files) {
    const [copy, from] = [join(real, rel), join(source, rel)]
    const copied = held.has(copy) ? null : host.stat(copy)
    if (!copied?.isFile()) continue // held already, none there, or a directory: the run reads none of it from here
    const original = host.stat(from)
    if (!original?.isFile()) throw new Error(`${dir}/${rel} was installed from ${posix.join(directory, rel)}, which is gone: install from it again`)
    if (!sameFile(copied, original) && !isCopyOf(host.readFile(copy), host.readFile(from))) throw new Error(`${dir}/${rel} is not ${posix.join(directory, rel)}, which it was installed from: install from it again`)
    held.add(copy)
  }
}

// With `locate`, a patch's record carries its file, from `root`: found and held to its hash, else refused. `stores`,
// `layouts` and `held` (the copies held to their directories) are what a caller reading them again keeps of them.
export function installedRecords(modules, root, host = diskHost, { stores = new Map(), layouts = new Map(), held = new Set(), locate = false } = {}) {
  const accounts = new Map()
  let top // the bundle root's real path, as each package's is compared with it
  const rootReal = () => (top ??= resolve(host.realpath(resolve(root))))
  // A root that can't be resolved reaches none of them.
  const rooted = () => {
    try {
      rootReal()
      return true
    } catch {
      return false
    }
  }
  const layoutAt = (dir) => upsert(layouts, dir, () => layoutOf(dir, host))
  for (const [dir, info] of modules) {
    // An untagged bucket under node_modules is npm's too (an artifact from before the tag).
    if (!isNpmInstalled(dir, info.ecosystem)) continue
    let real
    try {
      real = toPosix(host.realpath(resolve(root, dir)))
    } catch {
      continue
    }
    let layout
    let at
    const pnpm = PNPM_PACKAGE.exec(real)
    if (pnpm !== null) {
      const [, store, name] = pnpm
      ;[layout, at] = [upsert(stores, store, () => storeOf(store, host)), [name]]
    } else {
      if (!rooted()) return accounts
      const rel = relative(top, real)
      const parts = toPosix(rel).split('/')
      const segment = parts.indexOf('node_modules')
      if (relativeEscapes(rel) || segment === -1) continue
      let from = resolve(top, ...parts.slice(0, segment))
      while (layoutAt(from) === null && from !== top) from = dirname(from)
      ;[layout, at] = [layoutAt(from) ?? { installed: NONE }, [toPosix(relative(from, real)), info.version, info.name]]
    }
    const { installed, lockfile, locks, none } = layout
    const record = installed(...at)
    const locked = locks?.(...at)
    const differs = locks && lockDiffers(info.version, record, locked, none)
    if (differs) throw new Error(`${lockfile} doesn't lock ${dir} as installed (${differs}): install from it again`)
    const told = record ?? locked
    if (told === undefined || told.ambiguous) continue
    let directory
    if (told.directory !== undefined) {
      if (!rooted()) return accounts
      directory = toPosix(relative(top, told.directory)) || '.'
      heldToSource(dir, real, Object.keys(info.files), told.directory, directory, host, held)
    }
    const metadata = installedMetadata(dir, info.ecosystem, { ...told, directory })
    // A record of the lockfile alone is held to, never recorded: its patch is not looked for.
    if (locate && record !== undefined && metadata.patch) metadata.patch.file = toPosix(relative(rootReal(), told.patchAt(told.patchHash)))
    accounts.set(dir, { ...metadata, ...(record === undefined && { locked: true }) })
  }
  return accounts
}

// A record given a directory is tagged npm:directory (moduleInfo). `cache` as installedRecords keeps it.
export function pinInstalled(bundle, root, host = diskHost, cache = {}) {
  const accounts = installedRecords(bundle.modules, root, host, { ...cache, locate: true })
  for (const [dir, { locked, ...metadata }] of accounts) if (!locked) bundle.modules.set(dir, moduleInfo({ ...bundle.modules.get(dir), ...metadata }))
  return accounts
}
