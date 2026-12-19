import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { join, parse as parsePath, posix, relative, sep } from 'node:path'

import { CONFIG_FILE, EMPTY_MODULE_PATH, archiveIntegrity, assertAttested, attestedOf, compareText, dependencyEcosystem, ecosystemFamily, hasNodeModulesSegment, integrityHex, isStatFormat, LOCK_FILE, memoized, moduleFileKey, NPM_DIRECTORY, parseLockfilesOption, posixPathEscapes, sha512Of, upsert, withoutBom } from '@exodus/stasis-core/util'
import { decompress } from '@preventive/archive/compression.js'
import { unpack } from '@preventive/archive/tar.js'
import { getCrate, verifyChecksum } from '@preventive/upstream/cargo.js'
import { HttpError, getTarball, verifyDist } from '@preventive/upstream/npm.js'
import { parseCargoChecksum, parseCargoLock } from '@preventive/lockfile/cargo.js'
import { parseComposerLock } from '@preventive/lockfile/composer.js'
import { parseNpmLockfile } from '@preventive/lockfile/npm.js'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { parseSoldeerLockfile } from '@preventive/lockfile/soldeer.js'
import { parseYarn1Lockfile } from '@preventive/lockfile/yarn1.js'
import { createVfs } from '@preventive/vfs'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { bundledIntegrity, sha512integrity, sourceBytes } from '@exodus/stasis-core/state-util'

import { isPatchOf, lfShebang, nameAt, STORE_HASH, resolutionCommit, yarnDirectory } from './installed.js'
import { findCargoLock } from './loaders/cargo.js'
import { MAX_TAR_BYTES, parseFileWithKind } from './parse.js'
import { DIM, formatTable, painter } from './table.js'
import { FILE_REASONS, LOCKFILE_ERRORS, OWN_REASONS, generatedBy, noteText } from './validate-notes.js'
import { lockfileOf, lockfileRoot, vfsHost } from './vfs-bundle/tree.js'

export const MAX_TOLD = 500
const AT_ONCE = 6
// patch-package looks for a hunk this many lines either side of where its header says.
const FUZZ = 20
// `cargo vendor` writes it beside a vendored crate, which holds none: held to the crate (checksumOf).
const CARGO_CHECKSUM = '.cargo-checksum.json'
const EMPTY_INTEGRITY = sha512integrity(new Uint8Array())

const utf8 = new TextEncoder()
// patch-package keeps a BOM.
const asText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class PatchError extends Error {
  constructor(code) {
    super(code)
    this.name = 'PatchError'
    this.code = code
  }
}

export class ValidateError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ValidateError'
    this.code = code
  }
}

const unreadableLockfile = (path, error) => new ValidateError('lockfile-unreadable', `${path}: ${error.message}`)
function ofLockfile(what, read) {
  try {
    return read()
  } catch (error) {
    throw unreadableLockfile(what, error)
  }
}
const readLockfileText = (read, path) => Promise.try(read, path).catch((error) => {
  throw unreadableLockfile(path, error)
})

// A workspace package outside node_modules is own code; bundles from before only dependencies were tagged tag it npm.
const moduleEcosystem = (dir, ecosystem) => (dir === '.' || (ecosystem === 'npm' && !hasNodeModulesSegment(dir)) ? undefined : dependencyEcosystem(dir, ecosystem))

export function validationPlan(bundle, { lockfile = false } = {}) {
  const formats = bundle.formats ?? new Map()
  const own = []
  const patches = new Map()
  const packages = new Map()
  for (const [dir, info] of bundle.modules) {
    const ecosystem = moduleEcosystem(dir, info.ecosystem)
    const key = `${ecosystem}\0${info.name ?? ''}\0${info.version ?? ''}`
    for (const [rel, content] of Object.entries(info.files)) {
      const path = moduleFileKey(dir, rel)
      const format = formats.get(path)
      if (typeof content !== 'string' || format === 'directory' || isStatFormat(format)) continue
      if (lockfile && rel === CARGO_CHECKSUM && ecosystem === 'cargo') continue
      const file = lockfile ? { path, dir, rel, format, integrity: content } : { path, dir, rel, format, bytes: () => (format === 'resource:base64' ? Buffer.from(content, 'base64') : utf8.encode(content)) }
      if (ecosystem !== undefined) {
        upsert(packages, key, () => ({ ecosystem, name: info.name ?? '', version: info.version ?? '', files: [], recorded: new Map(), patchFiles: new Map(), integrities: new Map(), repos: new Map(), directories: new Map() })).files.push(file)
      } else if (path !== EMPTY_MODULE_PATH || content !== (lockfile ? EMPTY_INTEGRITY : '')) {
        if (!lockfile && (format === 'patch' || path.endsWith('.patch'))) patches.set(path, content)
        own.push(file)
      }
    }
    const pkg = packages.get(key)
    if (pkg === undefined) continue
    // In hex, as pnpm's and Cargo's lockfiles spell them.
    if (info.patch) pkg.recorded.set(dir, integrityHex(info.patch.integrity))
    if (info.patch?.file) pkg.patchFiles.set(dir, info.patch.file)
    if (info.integrity) pkg.integrities.set(dir, ecosystem === 'cargo' ? integrityHex(info.integrity) : info.integrity)
    if (info.repo) pkg.repos.set(dir, info.repo)
    if (info.directory) pkg.directories.set(dir, info.directory)
  }
  const listed = [...packages.values()]
  return { files: listed.reduce((sum, pkg) => sum + pkg.files.length, own.length), own, packages: listed, patches, entries: [...bundle.entries ?? []] }
}

export const gitBlobId = (bytes) => createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex')

// Its top directory left out, as npm unpacks a package (crates.io's and GitHub's tarballs have one too).
export async function tarballFiles(tarball) {
  const files = new Map()
  for (const entry of unpack(await decompress(tarball, 'gzip', { limit: MAX_TAR_BYTES }), { symlinksAbove: Number.MAX_SAFE_INTEGER })) {
    const name = entry.name.slice(entry.name.indexOf('/') + 1)
    if (!entry.name.includes('/') || name === '' || entry.type === 'directory') continue
    files.set(name, entry.type === 'symlink' ? { symlink: entry.linkname } : entry.data)
  }
  return files
}

export const FETCHED = new Set(['npm', 'cargo'])
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const tarballPath = (name, version) => `/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
// A digest the repo or the bundle gives is the registry's or refused: held to it alone, upstream answers from npm's
// content-addressed cache (or cargo's, of any registry), where a tarball nobody published may sit under it.
async function registryBound(ecosystem, name, version, dist) {
  try {
    await (ecosystem === 'npm' ? verifyDist(name, version, dist) : verifyChecksum(name, version, dist.integrity))
  } catch (error) {
    if (error?.code !== 'ERR_ASSERTION' || !/ on (?:the registry|crates\.io), not /u.test(error.message)) throw error
    throw Object.assign(new Error(`${name}@${version}: integrity mismatch with the registry (${error.message})`, { cause: error }), { code: 'ERR_ASSERTION' })
  }
}

// With `integrity`, upstream refuses a tarball other than the one it locks.
export async function fetchPackage(ecosystem, name, version, integrity) {
  const dist = integrity === undefined ? undefined : { tarball: `https://registry.npmjs.org${tarballPath(name, version)}`, integrity }
  if (dist !== undefined) await registryBound(ecosystem, name, version, dist)
  const tarball = ecosystem === 'npm' ? await getTarball(name, version, dist) : await getCrate(name, version, integrity)
  const files = new Map((await tarballFiles(tarball)).entries().filter(([, data]) => data instanceof Uint8Array))
  if (ecosystem === 'cargo') files.checksum = integrity ?? sha256(tarball)
  return files
}

function checksumOf(bytes, crate) {
  let parsed
  try {
    parsed = parseCargoChecksum(asText.decode(bytes))
  } catch {
    return false
  }
  return (crate.checksum === undefined || parsed.checksum === crate.checksum)
    && Object.entries(parsed.files).every(([path, listed]) => crate.has(path) && sha256(crate.get(path)) === listed)
}

// Re-exported for a caller's `fetch` to throw, as fetchFailure reads it.
export { HttpError }
export function fetchFailure(error) {
  if (error instanceof HttpError) return error.status === 404 ? 'not-published' : [401, 403].includes(error.status) ? 'unreadable' : 'failed'
  if (error?.code === 'ERR_ASSERTION' && /integrity mismatch/u.test(error.message)) return 'integrity-mismatch'
  return 'failed'
}

export { isPatchOf }

// git quotes a path as C writes a string, bytes past ASCII in octal; null where it is quoted otherwise.
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
function unquoted(path) {
  if (!path.startsWith('"')) return path
  const bytes = []
  for (let at = 1; at < path.length; at++) {
    const char = path[at]
    if (char === '"') return at === path.length - 1 ? asText.decode(Uint8Array.from(bytes)) : null
    if (char !== '\\') {
      bytes.push(...utf8.encode(char))
      continue
    }
    const next = path[++at] ?? ''
    const octal = /^[0-3][0-7]{2}/u.exec(path.slice(at))?.[0]
    if (octal) {
      bytes.push(Number.parseInt(octal, 8))
      at += 2
    } else if (Object.hasOwn(ESCAPES, next)) bytes.push(ESCAPES[next])
    else return null
  }
  return null
}

const unreadable = () => new PatchError('patch-unreadable')
const inPackage = (path) => path.length > 0 && path.split('/').every((name) => name !== '' && name !== '.' && name !== '..')

// git writes a tab after a path with a space in it.
function sidePath(named, prefix) {
  const path = unquoted(named.endsWith('\t') ? named.slice(0, -1) : named)
  if (path === '/dev/null') return null
  if (path === null || !path.startsWith(prefix)) throw unreadable()
  return path.slice(prefix.length)
}

function gitPath(named) {
  if (named.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/u.exec(named)
    const [a, b] = quoted ? [unquoted(quoted[1]), unquoted(quoted[2])] : []
    return a?.startsWith('a/') && b?.startsWith('b/') && a.slice(2) === b.slice(2) ? a.slice(2) : null
  }
  const length = (named.length - 5) / 2
  const path = named.slice(2, 2 + length)
  return Number.isInteger(length) && named.startsWith('a/') && named.slice(2 + length) === ` b/${path}` ? path : null
}

function readHunk(lines, start, end) {
  let at = start
  const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(lines[at++])
  if (!range) throw unreadable()
  let news = Number(range[4] ?? 1)
  let olds = Number(range[2] ?? 1)
  const hunk = { at: Math.max(Number(range[1]), 1) - 1, length: olds, parts: [] }
  while (olds > 0 || news > 0) {
    if (at >= end) throw unreadable()
    const line = lines[at++]
    const kind = line === '' || line === '\r' || line[0] === ' ' ? 'context' : line[0] === '-' ? 'deletion' : line[0] === '+' ? 'insertion' : null
    if (!kind) throw unreadable()
    let part = hunk.parts.at(-1)
    if (part?.kind !== kind) hunk.parts.push(part = { kind, lines: [] })
    part.lines.push(line.slice(1))
    if (kind !== 'insertion') olds--
    if (kind !== 'deletion') news--
    if (olds < 0 || news < 0) throw unreadable()
    if (lines[at]?.startsWith('\\')) {
      if (!lines[at++].startsWith('\\ No newline at end of file')) throw unreadable()
      part.unended = true
    }
  }
  return { hunk, next: at }
}

// As pnpm writes a patch; a CRLF one's headers read without their CRs, as patch-package reads them.
export function parsePatch(patch) {
  const lines = patch.split('\n')
  const end = lines.length - (patch.endsWith('\n') ? 1 : 0)
  const headerAt = (at) => lines[at]?.replace(/\r$/u, '') ?? ''
  const files = []
  for (let at = 0; at < lines.length;) {
    const head = headerAt(at++)
    if (!head.startsWith('diff --git ')) continue
    let created = false
    let deleted = false
    let from = null
    let to = null
    let sides = null
    for (; at < lines.length && !/^(?:diff --git |@@ |--- )/u.test(lines[at]); at++) {
      const header = headerAt(at)
      if (/^(?:GIT binary patch$|Binary files |copy from |copy to )/u.test(header)) throw new PatchError('patch-unsupported')
      if (header.startsWith('deleted file mode ')) deleted = true
      else if (header.startsWith('new file mode ')) created = true
      else if (header.startsWith('rename from ')) from = unquoted(header.slice('rename from '.length))
      else if (header.startsWith('rename to ')) to = unquoted(header.slice('rename to '.length))
    }
    if (lines[at]?.startsWith('--- ')) {
      if (!lines[at + 1]?.startsWith('+++ ')) throw unreadable()
      sides = [sidePath(headerAt(at).slice(4), 'a/'), sidePath(headerAt(at + 1).slice(4), 'b/')]
      at += 2
    }
    const named = gitPath(head.slice('diff --git '.length))
    const after = to ?? (sides ? sides[1] : named)
    const before = from ?? (sides ? sides[0] : named)
    if ((from === null) !== (to === null) || (deleted && created)) throw unreadable()
    const path = deleted ? before : after
    if (path == null || (!created && before == null) || (!deleted && after == null) || ![before, after].every((side) => side == null || inPackage(side))
      || (from === null && !deleted && !created && before !== after)) throw unreadable()
    const hunks = []
    while (lines[at]?.startsWith('@@ ')) {
      const { hunk, next } = readHunk(lines, at, end)
      hunks.push(hunk)
      at = next
    }
    files.push({ path, ...(from !== null && { from: before }), ...(deleted && { deleted: true }), ...(created && { created: true }), hunks: deleted ? [] : hunks })
  }
  return files
}

const doesNotApply = () => new PatchError('patch-does-not-apply')

// Lines the same but for the space they end in match, as patch-package finds a hunk.
function changesAt(hunk, lines, start) {
  let at = start
  if (at < 0 || lines.length - at < hunk.length) return null
  const changes = []
  for (const part of hunk.parts) {
    if (part.kind === 'insertion') {
      changes.push({ splice: at, remove: 0, insert: part.lines })
      if (part.unended) changes.push('pop')
      continue
    }
    for (const line of part.lines) if (lines[at++].trimEnd() !== line.trimEnd()) return null
    if (part.kind === 'deletion') {
      changes.push({ splice: at - part.lines.length, remove: part.lines.length, insert: [] })
      if (part.unended) changes.push('push')
    }
  }
  return changes
}

function applied(text, hunks) {
  const lines = text.split('\n')
  const changes = hunks.flatMap((hunk) => {
    for (let offset = 0; Math.abs(offset) <= FUZZ; offset = offset < 0 ? -offset : -offset - 1) {
      const found = changesAt(hunk, lines, hunk.at + offset)
      if (found) return found
    }
    throw doesNotApply()
  })
  let shift = 0
  for (const change of changes) {
    if (change === 'push') lines.push('')
    else if (change === 'pop') lines.pop()
    else {
      lines.splice(change.splice + shift, change.remove, ...change.insert)
      shift += change.insert.length - change.remove
    }
  }
  return lines.join('\n')
}

// A file it creates holds its first hunk's first lines, as patch-package writes it.
export function patchedFiles(files, patch) {
  const next = new Map(files)
  for (const file of patch) {
    if (file.created) {
      const first = file.hunks[0]?.parts[0]
      next.set(file.path, utf8.encode(first ? `${first.lines.join('\n')}${first.unended ? '' : '\n'}` : ''))
      continue
    }
    const source = file.from ?? file.path
    const bytes = next.get(source)
    if (!bytes) throw doesNotApply()
    if (file.deleted) {
      next.delete(source)
      continue
    }
    if (file.hunks.length > 0 && !isUtf8(bytes)) throw doesNotApply()
    const changed = file.hunks.length > 0 ? utf8.encode(applied(asText.decode(bytes), file.hunks)) : bytes
    if (file.from !== undefined) {
      if (next.has(file.path)) throw doesNotApply()
      next.delete(source)
    }
    next.set(file.path, changed)
  }
  return next
}

const asBuffer = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
const equal = (a, b) => asBuffer(a).equals(b)
const isFile = (file, bytes) => (file.integrity === undefined ? equal(file.bytes(), bytes) : sha512integrity(bytes) === file.integrity)
// A CR changes their meaning: a binary's bytes, which no checkout converts, a shell command's or env value's last word.
const CR_CHANGES = new Set(['resource:base64', 'shell', 'env'])
// git converts a text file's line endings whole.
function checkedOut(bytes, format, toLf) {
  if (CR_CHANGES.has(format)) return undefined
  const text = asBuffer(bytes).toString('latin1')
  if (toLf) return text.includes('\r\n') && !/(?<!\r)\n/u.test(text) ? Buffer.from(text.replaceAll('\r\n', '\n'), 'latin1') : undefined
  return text.includes('\n') && !text.includes('\r\n') ? Buffer.from(text.replaceAll('\n', '\r\n'), 'latin1') : undefined
}
const packageKey = ({ ecosystem, name, version }) => `${ecosystem}:${name}@${version}`
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u
// Undefined for an alias no lockfile read tells of. pnpm names a store directory `<name, / as +>@<version>` unless hashed.
function placed(pkg, dir, locked) {
  const segments = dir.split('/')
  const at = segments.lastIndexOf('node_modules')
  const as = segments.slice(at + 1).join('/')
  const store = at >= 3 && segments[at - 2] === '.pnpm' && segments[at - 3] === 'node_modules' ? segments[at - 1] : ''
  const split = STORE_HASH.test(store) ? -1 : store.indexOf('@', 1)
  if (split > 0) {
    const name = store.slice(0, split)
    const version = store.slice(split + 1).split('_')[0]
    if ((name.startsWith('@') ? name.replace('+', '/') : name) !== pkg.name || as !== pkg.name) return false
    if (VERSION.test(version) && version !== pkg.version) return false
  }
  const named = `${pkg.name}@${pkg.version}`
  const there = locked?.installed?.(dir)
  if (there !== undefined) return there === named
  if (as === pkg.name) return true
  return locked?.aliased?.(as, named)
}
const KINDS = ['differs', 'unexpected', 'unverified']
const STATUSES = ['invalid', 'unverified', 'valid']
const byProblem = (a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || (a.of === 'own' ? 0 : 1) - (b.of === 'own' ? 0 : 1)
  || compareText(a.of, b.of) || compareText(a.path, b.path)
const byPackage = (a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || compareText(packageKey(a), packageKey(b))
const pnpmPatchName = (name, version) => `${name.replace('/', '__')}@${version}.patch`

// A bundle's patch is own code: refused where the repository holds it otherwise (`verdicts`).
async function patchOf(patches, pkg, files, locked, verdicts, recorded, recordedFile) {
  const lock = locked?.of(pkg.name, pkg.version)
  const hash = lock === undefined ? recorded : lock?.hash
  let patch
  let text
  let file
  try {
    const own = hash !== undefined && patches.get(recordedFile)
    const bundled = own && isPatchOf(own, hash) ? [recordedFile, own]
      : hash !== undefined ? patches.entries().find(([, held]) => isPatchOf(held, hash))
        : lock === undefined && patches.entries().find(([path]) => posix.basename(path) === pnpmPatchName(pkg.name, pkg.version))
    if (bundled) {
      ;[file, text] = bundled
      patch = { ...(hash !== undefined && { hash }), path: file, from: 'bundle' }
    } else if (lock?.path) {
      patch = { hash, path: lock.path, from: locked.from }
      file = lock.file
      text = await locked.read(lock.path)
      if (!isPatchOf(text, hash)) throw new PatchError('patch-mismatch')
    } else {
      // pnpm 11 names it by its hash alone: the file of that hash in a patches directory.
      const found = lock ? await locked.locate?.(lock) : undefined
      if (!found) return hash === undefined ? { patched: null } : { patch: { hash, error: 'patch-not-found' }, patched: null }
      patch = { hash, path: found.path, from: locked.from }
      ;({ text, file } = found)
    }
    let unverified = false
    if (patch.from === 'bundle') {
      const verdict = (await verdicts).get(patch.path)
      if (verdict === 'differs' || verdict === 'unexpected') throw new PatchError('patch-not-in-repository')
      unverified = verdict !== 'matched'
      patch.verified = !unverified
    }
    return { patch, patched: patchedFiles(files, parsePatch(text)), unverified, file }
  } catch (error) {
    return { patch: { ...patch, error: error instanceof PatchError ? error.code : 'patch-unreadable' }, patched: null }
  }
}

// A path git can have in a tree, as upstream's unexported isRepoPath (src/args.js) has it.
const inTree = (path) => path.length <= 4096 && path.isWellFormed() && !/\p{Cc}/u.test(path) && path.split('/').every((part) => !['', '.', '..', '.git'].includes(part.toLowerCase()))

const pathIn = (dir, name) => (dir ? `${dir}/${name}` : name)
const repoDir = (dir) => (dir === '.' ? '' : dir)
function inRepository(root, directory) {
  const path = posix.join(root, directory)
  return posixPathEscapes(path) ? null : repoDir(path)
}

async function eachOf(items, run) {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    // eslint-disable-next-line no-await-in-loop -- a worker takes the next item once its own is done
    while (next < items.length) await run(items[next++])
  }))
}

export async function validateBundle(plan, own, { fetch = fetchPackage, locked: lockfiles = null, generated, submodules, directories, deadline = Number.POSITIVE_INFINITY, now = Date.now } = {}) {
  const units = plan.packages.flatMap((pkg) => lockfiles?.split?.(pkg) ?? [{ pkg, locked: lockfiles }])
  const problems = []
  const counts = { files: plan.files, own: plan.own.length, dependencies: plan.files - plan.own.length, matched: 0, eol: 0, generated: 0, differs: 0, unexpected: 0, unverified: 0,
    skipped: 0, packages: units.length, validPackages: 0, lockFailures: 0, misplaced: 0 }
  const tell = (problem) => {
    counts[problem.kind]++
    problems.push(problem)
  }
  // Resolved once own code is checked: patchOf awaits a bundle's patch's verdict.
  const { promise: verdicts, resolve: checked } = Promise.withResolvers()

  const told = []
  const fetching = eachOf(units, async ({ pkg, locked }) => {
    const of = packageKey(pkg)
    const tellPackage = (status, more) => told.push({ ecosystem: pkg.ecosystem, name: pkg.name, version: pkg.version, files: pkg.files.length, status, ...more })
    const unverified = (reason, more = {}, status = 'unverified') => {
      counts.unverified += pkg.files.length
      tellPackage(status, { reason, ...more })
    }
    const fails = (reason, more, counted = 'lockFailures') => {
      counts[counted]++
      unverified(reason, more, 'invalid')
    }
    if (!pkg.name || !pkg.version) return unverified('unnamed')
    const copies = Map.groupBy(pkg.files, (file) => file.dir)
    const dirs = [...copies.keys()]
    const fromDirectory = pkg.ecosystem === NPM_DIRECTORY
    const places = new Map(ecosystemFamily(pkg.ecosystem) === 'npm' ? dirs.map((dir) => [dir, placed(pkg, dir, locked)]) : [])
    const misplaced = dirs.find((dir) => places.get(dir) === false)
    if (misplaced !== undefined) return fails('misplaced', { at: misplaced }, 'misplaced')
    // A package from a directory is held to that directory's files, under whatever name it is installed.
    const aliased = fromDirectory ? [] : dirs.filter((dir) => places.has(dir) && places.get(dir) === undefined)
    if (aliased.length === dirs.length) return unverified('alias-unverified', { at: aliased[0] })
    const lock = locked?.lock?.(pkg.ecosystem, pkg.name, pkg.version)
    if (lock === null) return fails('not-locked')
    if (lock?.conflict) return fails('integrity-conflict')
    // A registry's version locked with no integrity is held to the tarball fetched with the one recorded.
    const recordedBy = (by) => new Set(dirs.map(by).filter((value) => value !== undefined))
    const [recordedIntegrity, otherIntegrity] = recordedBy((dir) => pkg.integrities.get(dir))
    if (otherIntegrity !== undefined) return fails('integrity-conflict')
    const fetchedWith = lock?.from === 'registry' && lock.integrity === undefined && FETCHED.has(pkg.ecosystem)
    if (recordedIntegrity !== undefined && lock !== undefined && !fetchedWith && lock.integrity !== recordedIntegrity) return fails('integrity-not-locked')
    const [recordedPatch, conflicting] = recordedBy((dir) => attestedOf({ integrity: pkg.integrities.get(dir), patch: pkg.recorded.get(dir) }, 'patch'))
    if (conflicting !== undefined) return fails('patch-conflict')
    const lockedPatch = pkg.ecosystem === 'npm' ? locked?.of(pkg.name, pkg.version) : undefined
    // npm's and yarn's lockfiles lock no patch, as they patch nothing.
    const installedPatch = lockedPatch === undefined && locked?.unpatched ? null : lockedPatch
    const otherwise = recordedPatch !== undefined && installedPatch !== undefined && (installedPatch?.hash ?? null) !== recordedPatch
    if (otherwise) return recordedPatch === null ? fails('patch-not-recorded') : fails('patch-not-locked', { patch: { hash: recordedPatch, recorded: true } })
    if (lock?.from === 'git' && !(lock.at && locked.git)) return unverified('git')
    let pin
    if (pkg.ecosystem === 'github' && submodules) {
      const at = new Map(await Promise.all(dirs.map(async (dir) => [dir, await submodules.at(dir)])))
      if (dirs.some((dir) => at.get(dir) === null)) return unverified('not-a-submodule')
      if (dirs.some((dir) => pkg.repos.get(dir)?.commit !== undefined && pkg.repos.get(dir).commit !== at.get(dir))) return fails('commit-not-locked')
      if (dirs.every((dir) => pkg.repos.get(dir)?.github !== undefined)) pin = (dir) => submodules.read({ github: pkg.repos.get(dir).github, commit: at.get(dir), path: '' })
    }
    // Lockfiles hold no directory's package to a version: one they don't install from the directory it records fails.
    let local
    if (fromDirectory) {
      const recorded = (dir) => pkg.directories.get(dir)
      const unlocked = dirs.find((dir) => locked?.locksDirectory?.(pkg.name, recorded(dir)) === false)
      if (unlocked !== undefined) return fails('directory-not-locked', { at: recorded(unlocked) })
      if (directories === undefined) return unverified('local', { at: recorded(dirs[0]) })
      local = new Map(dirs.map((dir) => [dir, inRepository(directories.root, recorded(dir))]))
      const outside = dirs.find((dir) => local.get(dir) === null)
      if (outside !== undefined) return unverified('directory-outside', { at: recorded(outside) })
      pin = (dir) => directories.tree(local.get(dir))
    }
    let pinned
    try {
      pinned = pin && new Map(await Promise.all(dirs.map(async (dir) => [dir, await pin(dir)])))
    } catch (error) {
      return unverified(fetchFailure(error))
    }
    if (!FETCHED.has(pkg.ecosystem) && lock?.from !== 'git' && !pinned) return unverified('unsupported')
    if (lock?.from === 'elsewhere') return unverified('not-registry')
    if (lock?.from === 'local' && !locked.tree) return unverified('local')
    if (lock?.from === 'registry' && lock.integrity === undefined && recordedIntegrity === undefined) return unverified('no-integrity')
    if (now() > deadline) return unverified('timeout')
    // Patched alone where the lockfile locks the patch, as pnpm patches every copy, or the copy records it.
    let candidates
    let published
    let patch
    let patched
    let patchFile
    let unverifiedPatch = false
    try {
      if (pinned) candidates = []
      else if (lock?.from === 'local') candidates = await Promise.all(lock.directories.map((dir) => locked.tree(dir)))
      else {
        published = lock?.from === 'git' ? await locked.git(lock.at) : await fetch(pkg.ecosystem, pkg.name, pkg.version, lock?.integrity ?? recordedIntegrity)
        ;({ patch, patched, unverified: unverifiedPatch = false, file: patchFile } = pkg.ecosystem === 'npm' && recordedPatch !== null ? await patchOf(plan.patches, pkg, published, locked, verdicts, recordedPatch, dirs.map((dir) => pkg.patchFiles.get(dir)).find(Boolean)) : {})
        candidates = patched && !unverifiedPatch ? [patched, published] : [published]
      }
    } catch (error) {
      const reason = fetchFailure(error)
      return reason === 'integrity-mismatch' ? fails(reason) : unverified(reason)
    }
    const elsewhere = patchFile === undefined ? undefined : dirs.map((dir) => pkg.patchFiles.get(dir)).find((file) => file !== undefined && file !== patchFile)
    if (elsewhere !== undefined) return fails('patch-file-mismatch', { at: elsewhere, patch: { ...patch, recorded: true } })
    const checksum = (file) => pkg.ecosystem === 'cargo' && file.rel === CARGO_CHECKSUM
    // A directory's bin with a CRLF `#!` line is copied with that CR dropped by pnpm before 12, as a build takes it.
    const isCopy = (file, bytes) => {
      if (isFile(file, bytes)) return true
      const copied = fromDirectory || lock?.from === 'local' ? lfShebang(bytes) : undefined
      return copied !== undefined && isFile(file, copied)
    }
    const matches = (file, candidate) => (checksum(file) ? checksumOf(file.bytes(), candidate) : candidate.has(file.rel) && isCopy(file, candidate.get(file.rel)))
    let missed = 0
    let asPatched = 0
    let notVerified = 0
    for (const [dir, copy] of copies) {
      if (aliased.includes(dir)) {
        notVerified += copy.length
        continue
      }
      const missing = memoized((candidate) => copy.filter((file) => !matches(file, candidate)))
      const patching = published !== undefined && Boolean(lockedPatch || pkg.recorded.has(dir))
      const heldTo = pinned ? [pinned.get(dir)] : patched && patching ? [patched] : candidates
      const held = heldTo.find((candidate) => missing(candidate).length === 0) ?? heldTo[0]
      let misses = missing(held)
      // Patched by a patch not verified against the repository: neither as they should be nor not.
      if (unverifiedPatch && missing(patched).length === 0 && missing(published).length > 0) {
        notVerified += copy.length
        continue
      }
      // Of a git dependency, a file its repository hasn't there is one an install may build: unverified.
      const built = lock?.from === 'git' ? misses.filter((file) => !held.has(file.rel)) : []
      notVerified += built.length
      if (built.length > 0) misses = misses.filter((file) => held.has(file.rel))
      for (const file of misses) tell({ path: file.path, kind: checksum(file) || held.has(file.rel) ? 'differs' : 'unexpected', of })
      missed += misses.length
      if (misses.length === 0 && held === patched) asPatched++
      // Its patch unread or unapplied, nothing tells what its files should be: those as published are unverified.
      if (patching && !patched) notVerified += copy.length - misses.length - built.length
    }
    counts.matched += pkg.files.length - missed - notVerified
    counts.unverified += notVerified
    const status = missed > 0 ? 'invalid' : notVerified > 0 ? 'unverified' : 'valid'
    if (status === 'valid') counts.validPackages++
    if (status !== 'valid' || patch) {
      let why
      if (status === 'unverified') why = aliased.length > 0 ? { reason: 'alias-unverified', at: aliased[0] } : patch?.error ? {} : { reason: lock?.from === 'git' ? 'git-built' : 'patch-unverified' }
      tellPackage(status, {
        ...why,
        ...(patch && { patch: { ...patch, ...(recordedPatch !== undefined && { recorded: true }), ...(patched && status === 'valid' && { applied: asPatched > 0 }) } }),
        ...(lock?.from === 'local' && { directory: lock.directories[0] }),
        ...(local && { directory: local.get(dirs[0]) }),
      })
    }
    return undefined
  })

  let read
  let skipped
  const found = new Map()
  const verdict = (file, kind, reason) => {
    if (kind === 'matched') counts.matched++
    else tell({ path: file.path, kind, of: 'own', ...(reason && { reason }) })
    found.set(file.path, kind)
  }
  const unmatched = []
  let generatedClients = []
  let generatedError
  try {
    read = await own
    skipped = 'reason' in read
    // A patch, which no client generates, told at once.
    const mismatch = (file, kind, reason) => (generated && !skipped && !plan.patches.has(file.path) ? unmatched.push({ file, kind, reason }) : verdict(file, kind, reason))
    let submodulePaths
    const inSubmodule = (path) => (submodulePaths ??= [...read.entries].filter(([, entry]) => entry.submodule).map(([at]) => `${at}/`)).some((prefix) => path.startsWith(prefix))
    for (const file of plan.own) {
      // Own code skipped, the bundle's patches are checked all the same where the repository is read.
      if (skipped && !(read.entries && plan.patches.has(file.path))) {
        counts[read.reason === 'skipped' ? 'skipped' : 'unverified']++
        continue
      }
      const path = pathIn(read.directory, file.path)
      const entry = read.entries.get(path)
      // One at a path no tree can have is no file left unlisted.
      if (entry?.submodule || (entry === undefined && inSubmodule(path))) verdict(file, 'unexpected', 'submodule')
      else if (entry === undefined && read.cut && inTree(path)) mismatch(file, 'unverified', 'tree-cut')
      else if (entry === undefined) mismatch(file, 'unexpected')
      else if (entry.symlink !== undefined) verdict(file, 'differs', 'symlink')
      else if (file.integrity !== undefined && entry.data === undefined) verdict(file, 'unverified', 'listed')
      else {
        // Either side may be as a checkout with CRLF line endings writes the other's LF text.
        const byIntegrity = file.integrity !== undefined
        const bytes = byIntegrity ? entry.data : file.bytes()
        const same = (candidate) => (byIntegrity ? isFile(file, candidate)
          : entry.data === undefined ? gitBlobId(candidate) === entry.sha : equal(candidate, entry.data))
        if (same(bytes)) verdict(file, 'matched')
        else {
          const converted = checkedOut(bytes, file.format, !byIntegrity)
          if (converted !== undefined && same(converted)) {
            counts.eol++
            verdict(file, 'matched')
          } else mismatch(file, 'differs')
        }
      }
    }
    // Told before the clients are generated: checking a package's patch the bundle holds awaits it.
    checked(found)
    if (unmatched.length > 0) {
      const clients = await Promise.try(generated).catch((error) => {
        generatedError = error.message
        return []
      })
      generatedClients = heldToClients(unmatched, clients, verdict)
      counts.generated = generatedClients.reduce((sum, client) => sum + client.files.length, 0)
    }
  } finally {
    checked(found)
  }
  await fetching

  const patchesChecked = skipped && read.entries ? plan.own.filter((file) => plan.patches.has(file.path)).length : 0
  return {
    validatedAt: now(),
    status: counts.differs + counts.unexpected + counts.lockFailures + counts.misplaced > 0 ? 'invalid' : counts.unverified > 0 ? 'incomplete' : 'valid',
    own: skipped ? { checked: false, reason: read.reason, ...(patchesChecked > 0 && { patches: patchesChecked }) }
      : { checked: true, repository: read.repository, ...(read.movedFrom && { movedFrom: read.movedFrom }), commit: read.commit, ...(read.ref && { ref: read.ref }), directory: read.directory, ...(read.cut && { cut: true }) },
    lockfiles: lockfiles?.lockfiles ?? null,
    counts,
    problems: problems.toSorted(byProblem).slice(0, MAX_TOLD),
    moreProblems: Math.max(0, problems.length - MAX_TOLD),
    packages: told.toSorted(byPackage).slice(0, MAX_TOLD),
    generated: generatedClients,
    ...(generatedError !== undefined && { generatedError }),
  }
}

// A Pothos output is the one file at `dir`, at ''.
const relIn = (dir, path) => (dir === '' ? path : path === dir ? '' : path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : undefined)

function heldToClients(unmatched, clients, verdict) {
  const listed = new Map()
  for (const { file, kind, reason } of unmatched) {
    const outputs = clients.map((client) => ({ client, rel: relIn(client.dir, file.path) })).filter(({ rel }) => rel !== undefined)
    const generating = outputs.filter(({ client, rel }) => client.files.has(rel))
    const by = generating.find(({ client, rel }) => isFile(file, sourceBytes(client.files.get(rel))))?.client
    if (by) {
      verdict(file, 'matched')
      upsert(listed, by, () => ({ output: by.dir, schema: by.schema, generator: by.generator, prisma: by.prisma, ...(by.pothos && { pothos: by.pothos }), files: [] })).files.push(file.path)
    } else if (generating.length > 0 && kind !== 'unverified') verdict(file, 'differs', 'generated')
    else verdict(file, kind, reason ?? (outputs.length > 0 && kind === 'unexpected' ? 'not-generated' : undefined))
  }
  return [...listed.values()].map((client) => ({ ...client, files: client.files.toSorted() })).toSorted((a, b) => compareText(a.output, b.output))
}

export const exitCodeOf = (report, { allowUnverified = false } = {}) => (report.status === 'invalid' ? 1 : report.status === 'incomplete' && !allowUnverified ? 2 : 0)

// Upstream holds the tarball to the tree's id; its symlinks may climb as far as the repository's root.
export async function repositoryFiles(client, { github, commit, directory = '' }) {
  const tree = await client.getRepoTreeId({ repo: github, sha: commit, ...(directory && { directory }) })
  const tarball = await client.getRepoTreeTarball({ repo: github, tree, symlinksAbove: directory ? directory.split('/').length - 1 : 0 })
  const entries = new Map()
  for (const [path, value] of await tarballFiles(tarball)) entries.set(pathIn(directory, path), value instanceof Uint8Array ? { data: value } : value)
  return entries
}

function filesUnder(entries, dir) {
  const prefix = dir ? `${dir}/` : ''
  return new Map(entries.entries().filter(([path, entry]) => path.startsWith(prefix) && entry.data).map(([path, entry]) => [path.slice(prefix.length), entry.data]))
}

const LOCKFILES = new Map([['pnpm-lock.yaml', 'npm'], ['npm-shrinkwrap.json', 'npm'], ['package-lock.json', 'npm'], ['yarn.lock', 'npm'], ['Cargo.lock', 'cargo'], ['composer.lock', 'composer'], ['soldeer.lock', 'soldeer']])
const BESIDE = new Map([['composer', 'composer.lock'], ['soldeer', 'soldeer.lock']])
const CRATES_IO = new Set(['registry+https://github.com/rust-lang/crates.io-index', 'sparse+https://index.crates.io/'])

// None is, as npm writes one of its registry's where set to.
function registryTarball(tarball, name, version) {
  if (tarball === undefined) return true
  const url = URL.parse(tarball)
  return url !== null && /^https?:$/u.test(url.protocol) && url.pathname.endsWith(tarballPath(name, version))
}

function lockedFrom(git, registry, integrity, resolution) {
  if (!git) return { from: registry ? 'registry' : 'elsewhere', integrity }
  const at = resolutionCommit(resolution)
  return { from: 'git', integrity, ...(at && { at: { ...at, path: (resolution.path ?? '').replace(/^\/+|\/+$/gu, '') } }) }
}
const fromGit = (resolution) => resolution?.type === 'git' || resolution?.gitHosted === true || resolutionCommit(resolution) !== undefined

// Its BOM passed over but Cargo.lock's, as cargo reads it.
function readLockfile(name, read) {
  const text = name === 'Cargo.lock' ? read : withoutBom(read)
  const entries = new Map()
  const locals = new Map()
  const add = (pkg, version, entry) => upsert(entries, `${pkg}@${version}`, () => []).push(entry)
  const local = (pkg, dir) => upsert(locals, pkg, () => new Set()).add(posix.normalize(dir))
  const aliases = new Set()
  const directoryAliases = new Set()
  if (name === 'pnpm-lock.yaml') {
    const { lockfile } = parsePnpmLockfile(text)
    // pnpm locks an alias `foo: ms@2.1.3`, and a directory's `foo: lib@file:lib`, as a `file:` override installs it.
    for (const node of [...Object.values(lockfile?.importers ?? {}), ...Object.values(lockfile?.packages ?? {})]) {
      for (const [as, ref] of Object.entries({ ...node.dependencies, ...node.devDependencies, ...node.optionalDependencies })) {
        const split = typeof ref === 'string' ? ref.indexOf('@', 1) : -1
        if (split < 0) continue
        const target = ref.slice(0, split)
        const of = ref.slice(split + 1)
        const version = of.split('(')[0]
        if (VERSION.test(version)) aliases.add(`${as}\0${target}@${version}`)
        else if (of.startsWith('file:') && as !== target) directoryAliases.add(`${as}\0${target}`)
      }
    }
    const hashes = new Map()
    for (const [key, pkg] of Object.entries(lockfile?.packages ?? {})) {
      // A directory has no version in the lockfile: pnpm reads the one it has as it installs it.
      if (pkg.resolution.type === 'directory') local(pkg.name, pkg.resolution.directory)
      if (pkg.version === undefined) continue
      // A registry version's key is its name and version, its peers and patch after them.
      const ref = key.slice(pkg.name.length + 1)
      add(pkg.name, pkg.version, lockedFrom(fromGit(pkg.resolution), ref === pkg.version || ref.startsWith(`${pkg.version}(`), sha512Of(pkg.resolution.integrity), pkg.resolution))
      hashes.set(`${pkg.name}@${pkg.version}`, pkg.patchHash ?? null)
    }
    const paths = new Map()
    for (const [selector, { hash, path }] of Object.entries(lockfile?.patchedDependencies ?? {})) {
      const known = paths.get(hash)
      paths.set(hash, { path: known?.path ?? path, selectors: [...(known?.selectors ?? []), selector] })
    }
    return { entries, locals, aliases, directoryAliases, patches: { hashes, paths }, importers: new Set(Object.keys(lockfile?.importers ?? {})) }
  }
  if (name === 'Cargo.lock') {
    for (const pkg of Object.values(parseCargoLock(text).packages)) add(pkg.name, pkg.version, lockedFrom(pkg.source?.startsWith('git+'), CRATES_IO.has(pkg.source), pkg.checksum))
    return { entries }
  }
  // Composer's: a dist archive, else its git source; a path repository's is a directory's, elsewhere.
  if (name === 'composer.lock') {
    for (const pkg of Object.values(parseComposerLock(text, {}).packages)) {
      const git = pkg.dist == null && pkg.source?.type === 'git'
      add(pkg.name, pkg.version, lockedFrom(git, pkg.dist != null && pkg.dist.type !== 'path', archiveIntegrity('composer', pkg.dist?.shasum), git ? { type: 'git', repo: pkg.source.url, commit: pkg.source.reference } : undefined))
    }
    return { entries }
  }
  if (name === 'soldeer.lock') {
    for (const dep of Object.values(parseSoldeerLockfile(text).dependencies)) add(dep.name, dep.version, lockedFrom(dep.type === 'git', true, archiveIntegrity('soldeer', dep.checksum), dep.type === 'git' ? { type: 'git', repo: dep.git, commit: dep.rev } : undefined))
    return { entries }
  }
  const npm = name === 'yarn.lock' ? undefined : parseNpmLockfile(text, { checkVersions: false })
  for (const [location, target] of Object.entries(npm?.links ?? {})) {
    if (Object.hasOwn(npm.importers, target)) local(nameAt(location), target)
  }
  const packages = npm ? Object.values(npm.packages) : new Set(Object.values(parseYarn1Lockfile(text, { checkVersions: false }).packages))
  for (const { name: pkg, version, resolution, patterns } of packages) {
    // yarn locks an alias by its pattern, `foo@npm:ms@^2.1.0`.
    for (const pattern of patterns ?? []) {
      const split = pattern.indexOf('@', 1)
      if (pattern.startsWith('npm:', split + 1)) aliases.add(`${pattern.slice(0, split)}\0${pkg}@${version}`)
    }
    // yarn locks a directory by its spec alone, as it last read the version there.
    const dir = yarnDirectory({ patterns, resolution })
    if (dir !== undefined) local(pkg, dir)
    else if (version !== undefined) add(pkg, version, lockedFrom(fromGit(resolution), resolution?.type === 'tarball' && registryTarball(resolution.tarball, pkg, version), sha512Of(resolution?.integrity), resolution))
  }
  return { entries, locals, aliases, ...(npm && {
    locations: new Map(Object.entries(npm.packages).filter(([, pkg]) => pkg.version !== undefined).map(([location, pkg]) => [location, `${pkg.name}@${pkg.version}`])),
    links: new Set(Object.keys(npm.links)),
    importers: new Set(Object.keys(npm.importers)),
  }) }
}

const lockOf = (path, text) => ofLockfile(path, () => readLockfile(posix.basename(path), text))

export function lockedBy(lockfiles) {
  const all = []
  for (const lockfile of lockfiles) {
    const { path, text, from, read, tree, git, patches, root = '', at = '' } = lockfile
    const ecosystem = LOCKFILES.get(posix.basename(path))
    if (ecosystem === undefined) throw new ValidateError('lockfile-unsupported', `${path}: not a lockfile validate reads (${[...LOCKFILES.keys()].join(', ')})`)
    const other = all.find((one) => one.ecosystem === ecosystem && one.at === at)
    if (other !== undefined) throw new ValidateError('lockfile-ambiguous', `${other.path} and ${path} both lock ${ecosystem} packages: give one`)
    const locks = lockOf(path, text)
    // Given on disk, a lockfile's place in the repository isn't known: take the longest tail of `root` it imports.
    const tails = root.split('/').map((_, start, parts) => parts.slice(start).join('/'))
    const within = locks.importers === undefined || from !== 'local' ? root : tails.find((tail) => locks.importers.has(tail)) ?? ''
    // A recorded patch's `file` is from the bundle's root.
    const bundleDir = posix.join(posix.dirname(path), within)
    all.push({ ...locks, ecosystem, given: lockfile, path, from, read, tree, git, root: within, at, bundleDir, patchDirs: patches ?? [posix.join(posix.dirname(path), 'patches')] })
  }
  const by = Map.groupBy(all, (one) => one.ecosystem)
  const npms = by.get('npm') ?? []
  // A lockfile beside the bundle's root (`../tools`) holds no copy: no path of the bundle climbs out of its root.
  const above = (at) => at === '' || at.split('/').every((part) => part === '..')
  const depth = (at) => (at === '' ? 0 : above(at) ? -at.split('/').length : at.split('/').length)
  const innermost = (of, dir) => of.filter(({ at }) => above(at) || dir.startsWith(`${at}/`)).toSorted((a, b) => depth(b.at) - depth(a.at))[0]
  const aloneOf = memoized((one) => lockedBy([one.given]))
  const locationIn = (one, dir) => (above(one.at) ? pathIn(one.root, dir) : dir.slice(one.at.length + 1))
  const localsOf = (one, name) => [...(one.locals?.get(name) ?? [])].map((dir) => posix.join(posix.dirname(one.path), dir))
  return {
    lockfiles: all.map(({ path }) => path),
    locks: (ecosystem) => by.has(ecosystem),
    split(pkg) {
      const same = by.get(ecosystemFamily(pkg.ecosystem)) ?? []
      if (same.length < 2) return undefined
      return [...Map.groupBy(pkg.files, (file) => innermost(same, file.dir))].map(([one, files]) => ({ pkg: { ...pkg, files }, locked: one === undefined ? this : aloneOf(one) }))
    },
    lock(ecosystem, name, version) {
      const same = by.get(ecosystem)
      if (same === undefined) return undefined
      const locks = same.flatMap(({ entries }) => entries.get(`${name}@${version}`) ?? [])
      if (locks.length === 0) {
        const dirs = same.flatMap((one) => localsOf(one, name).map(repoDir))
        return dirs.length > 0 ? { from: 'local', directories: [...new Set(dirs)] } : null
      }
      const integrities = new Set(locks.filter((entry) => entry.from === 'registry').map((entry) => entry.integrity))
      if (integrities.size === 0) {
        const locking = new Set(locks.map((entry) => entry.integrity))
        const archive = locking.size === 1 && !locking.has(undefined) && { integrity: locks[0].integrity }
        if (!locks.every((entry) => entry.from === 'git')) return { from: 'elsewhere', ...archive }
        const [at, other] = new Set(locks.map((entry) => JSON.stringify(entry.at ?? null)))
        return { from: 'git', ...archive, ...(other === undefined && at !== 'null' && { at: JSON.parse(at) }) }
      }
      return integrities.size === 1 ? { from: 'registry', integrity: [...integrities][0] } : { from: 'registry', conflict: true }
    },
    // Null where the pnpm lockfiles lock the version with no patch, undefined where none of them locks it.
    of(name, version) {
      let found
      for (const npm of npms) {
        const hash = npm.patches?.hashes.get(`${name}@${version}`)
        if (hash === null) found = null
        if (hash == null) continue
        const { path, selectors = [] } = npm.patches.paths.get(hash) ?? {}
        const at = path && posix.join(posix.dirname(npm.path), path)
        if (at) return { hash, path: at, file: posix.relative(npm.bundleDir, at) }
        return { hash, names: [...new Set([...selectors.map((selector) => `${selector.replace('/', '__')}.patch`), pnpmPatchName(name, version)])] }
      }
      return found
    },
    async locate({ hash, names = [] }) {
      const tried = new Set()
      for (const npm of npms) {
        for (const path of npm.patchDirs.flatMap((dir) => names.map((name) => pathIn(dir, name)))) {
          if (tried.has(path)) continue
          tried.add(path)
          // eslint-disable-next-line no-await-in-loop -- the first of them that is there
          const text = await Promise.try(() => this.read(path)).catch(() => null)
          if (text !== null && isPatchOf(text, hash)) return { path, text, file: posix.relative(npm.bundleDir, path) }
        }
      }
      return null
    },
    // Null where it installs none at `dir`; undefined where it locks no location, links it to a directory, or none is read.
    installed(dir) {
      const npm = innermost(npms, dir)
      if (npm === undefined) return npms.length > 0 ? null : undefined
      if (npm.locations === undefined) return undefined
      const location = locationIn(npm, dir)
      return npm.links.has(location) ? undefined : npm.locations.get(location) ?? null
    },
    locksDirectory: (name, directory) => (npms.length === 0 ? undefined : npms.some((npm) => localsOf(npm, name).includes(posix.join(npm.bundleDir, directory)))),
    aliased: (as, named) => (npms.length === 0 ? undefined : npms.some((npm) => npm.aliases.has(`${as}\0${named}`)
      || (!npm.entries.has(named) && Boolean(npm.directoryAliases?.has(`${as}\0${named.slice(0, named.lastIndexOf('@'))}`))))),
    from: npms[0]?.from,
    tree: npms[0]?.tree,
    git: all.find((one) => one.git)?.git,
    unpatched: npms.length > 0 && npms.every((npm) => npm.patches === undefined),
    read: memoized((path) => Promise.resolve().then(() => npms[0].read(path))),
  }
}

function lockfilesNamed(path, text) {
  let config
  try {
    config = JSON.parse(text)
    return parseLockfilesOption(path, config?.lockfiles)
  } catch (error) {
    // parseLockfilesOption's message names the file.
    throw config === undefined ? unreadableLockfile(path, error) : new ValidateError('lockfile-unreadable', error.message)
  }
}

export async function configuredLockfiles({ directory = '', list, read }) {
  if (!(await list(directory)).includes(CONFIG_FILE)) return undefined
  const path = pathIn(directory, CONFIG_FILE)
  return lockfilesNamed(path, await readLockfileText(read, path))?.map((one) => {
    const at = posix.normalize(pathIn(directory, one))
    if (at === '..' || at.startsWith('../')) throw new ValidateError('lockfile-unreadable', `${path}: lockfiles names ${one}, which is outside the repository`)
    return at
  })
}

async function besideLockfiles({ directory, names, entries = [], list, read }) {
  const listed = await list(directory)
  const beside = await Promise.all(names.filter((name) => listed.includes(name)).map(async (name) => ({ path: pathIn(directory, name), text: await read(pathIn(directory, name)) })))
  const ofEntries = names.includes('soldeer.lock') && !listed.includes('soldeer.lock') && entries.length > 0 ? await entryLockfiles({ directory, entries, list, read }) : null
  return [...beside, ...(ofEntries ?? []).filter((one) => posix.basename(one.path) === 'soldeer.lock')]
}

// As github-bundle lays out, where no lockfile installs the directory, the tree of the one lockfile installing each
// entry, of whichever package manager; null where an entry is the directory's own, which is refused as it is.
async function entryLockfiles({ directory = '', entries, list, read }) {
  const dirs = [...new Set(entries.map((entry) => repoDir(posix.dirname(pathIn(directory, entry)))))]
  if (dirs.includes(directory)) return null
  const none = unless((error) => error instanceof ValidateError && error.code === 'no-lockfile', [])
  const each = await Promise.all(dirs.map(async (dir) => {
    const found = (await Promise.all(['npm', 'soldeer'].map((ecosystem) => repositoryLockfiles({ directory: dir, ecosystems: new Set([ecosystem]), list, read }).catch(none)))).flat()
    if (found.length === 0) throw new ValidateError('no-lockfile', `no lockfile at or above ${dir} installs the bundle's entries there (pnpm-lock.yaml, package-lock.json, npm-shrinkwrap.json, yarn.lock, soldeer.lock): give --lockfile=path, or --no-lockfile to hold its dependencies to their registry alone`)
    if (found.length > 1) throw new ValidateError('lockfile-ambiguous', `more than one lockfile installs ${dir}: ${found.map((one) => one.path).join(', ')}; give --lockfile=path`)
    return found
  }))
  return [...new Map(each.flat().map((one) => [one.path, one])).values()]
}

// As the build finds them, in a sparse tree of the directories at and above `directory`.
export async function repositoryLockfiles({ directory = '', ecosystems, entries = [], list, read }) {
  const dirs = []
  for (let dir = directory; ; dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '') {
    dirs.push(dir)
    if (dir === '') break
  }
  const listed = await Promise.all(dirs.map(list))
  const where = directory || 'the repository\'s root'
  const lists = (...names) => listed.some((inDir) => names.some((name) => inDir.includes(name)))
  const manifests = new Set([
    ...ecosystems.has('npm') && lists('package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock') ? ['package.json'] : [],
    ...ecosystems.has('cargo') ? ['Cargo.toml'] : [],
  ])
  const files = Object.fromEntries(dirs.filter(Boolean).map((dir) => [dir, { type: 'directory' }]))
  await Promise.all(dirs.flatMap((dir, index) => listed[index].map(async (name) => {
    if (manifests.has(name)) files[pathIn(dir, name)] = await read(pathIn(dir, name))
    // npm reads npm-shrinkwrap.json in place of package-lock.json, at the root it finds by either.
    else if (LOCKFILES.has(name) || ['pnpm-workspace.yaml', 'foundry.toml', 'soldeer.toml'].includes(name)) files[pathIn(dir, name === 'npm-shrinkwrap.json' ? 'package-lock.json' : name)] ??= ''
  })))
  const host = vfsHost(createVfs(files))
  const cwd = posix.resolve('/', directory || '.')
  const fromRoot = (path) => path.slice(1)

  const chosen = []
  const ofEntries = []
  if (ecosystems.has('npm')) {
    const found = []
    for (const pm of ['pnpm', 'npm', 'yarn1']) {
      const root = ofLockfile(`${where}'s ${pm} root`, () => lockfileRoot(host, pm, cwd))
      if (root === null) continue
      const names = listed[dirs.indexOf(fromRoot(root))]
      found.push(pathIn(fromRoot(root), pm === 'npm' && names.includes('npm-shrinkwrap.json') ? 'npm-shrinkwrap.json' : lockfileOf(pm)))
    }
    const installing = found.length === 0 && entries.length > 0 ? await entryLockfiles({ directory, entries, list, read }) : null
    if (installing !== null) {
      ofEntries.push(...installing.filter((one) => LOCKFILES.get(posix.basename(one.path)) === 'npm'))
    } else {
      if (found.length === 0) {
        const bun = ['bun.lock', 'bun.lockb'].find((name) => lists(name))
        throw bun === undefined
          ? new ValidateError('no-lockfile', `no lockfile at or above ${where} locks its npm packages (pnpm-lock.yaml, package-lock.json, npm-shrinkwrap.json, yarn.lock): give --lockfile=path, or --no-lockfile to hold them to their registry alone`)
          : new ValidateError('lockfile-unsupported', `${bun}, which validate doesn't read, locks its npm packages: give --lockfile=path, or --no-lockfile to hold them to their registry alone`)
      }
      if (found.length > 1) throw new ValidateError('lockfile-ambiguous', `more than one lockfile installs ${where}: ${found.join(', ')}; give --lockfile=path`)
      chosen.push(found[0])
    }
  }
  if (ecosystems.has('soldeer')) {
    const root = ofLockfile(`${where}'s Soldeer project`, () => lockfileRoot(host, 'soldeer', cwd))
    if (root === null) throw new ValidateError('no-lockfile', `no soldeer.lock at or above ${where} locks its Soldeer dependencies: give --lockfile=path, or --no-lockfile to hold them to their registry alone`)
    chosen.push(pathIn(fromRoot(root), 'soldeer.lock'))
  }
  if (ecosystems.has('cargo')) {
    const lock = ofLockfile(`${where}'s Cargo workspace`, () => findCargoLock(cwd, host))
    if (lock === null) throw new ValidateError('no-lockfile', `no Cargo.lock beside ${where}'s workspace root locks its crates: give --lockfile=path, or --no-lockfile to hold them to crates.io alone`)
    chosen.push(fromRoot(lock))
  }
  return [...ofEntries, ...await Promise.all(chosen.map(async (path) => ({ path, text: await read(path) })))]
}

export async function installedNpmPackages(dir) {
  const { root } = parsePath(dir)
  const at = (path) => join(root, ...path.split('/'))
  const found = await repositoryLockfiles({
    directory: relative(root, dir).split(sep).join('/'),
    ecosystems: new Set(['npm']),
    list: (path) => readdir(at(path)).catch(() => []),
    read: (path) => readFile(at(path), 'utf8'),
  }).catch((error) => {
    if (!(error instanceof ValidateError)) throw error
    if (error.code === 'no-lockfile') return null
    throw new ValidateError(error.code, error.message.replace(/[:;] give --lockfile=path.*$/su, '').replace("which validate doesn't read", "which isn't read"))
  })
  return found && registryPackages(at(found[0].path), found[0].text)
}

function registryPackages(path, text) {
  const packages = [...lockOf(path, text).entries].filter(([, entries]) => entries.some((entry) => entry.from === 'registry')).map(([key]) => {
    const split = key.lastIndexOf('@')
    return { name: key.slice(0, split), version: key.slice(split + 1) }
  })
  return { path, packages }
}

export async function lockedNpmPackages(dir) {
  const configPath = join(dir, CONFIG_FILE)
  const text = await readFile(configPath, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw unreadableLockfile(configPath, error)
  })
  const named = text === undefined ? undefined : lockfilesNamed(configPath, text)
  if (named === undefined) {
    const one = await installedNpmPackages(dir)
    return one === null ? [] : [{ ...one, name: parsePath(one.path).base }]
  }
  return Promise.all(named.filter((rel) => LOCKFILES.get(posix.basename(rel)) === 'npm').map(async (rel) => {
    const path = join(dir, ...rel.split('/'))
    return { ...registryPackages(path, await readLockfileText((at) => readFile(at, 'utf8'), path)), name: rel }
  }))
}

const MOVED = new Set([301, 302, 307, 308])

// GitHub's API won't follow a redirect itself; what is read is held to the commit's and tree's ids all the same.
export function followingMoves(client, github) {
  let name = github
  let moved
  const read = (method) => async (options) => {
    try {
      return await client[method]({ ...options, repo: name })
    } catch (error) {
      if (!(error instanceof HttpError && MOVED.has(error.status))) throw error
      moved ??= client.getRepo({ repo: github, followRedirect: true }).then((info) => {
        name = info.full_name
        return name
      })
      await moved
      if (name === github) throw error
      return client[method]({ ...options, repo: name })
    }
  }
  const methods = ['getRepoTreeId', 'getRepoTreeTarball', 'listRepoDir', 'getRepoFile', 'getRepoHead', 'listRepoTags', 'listRepoBranches', 'compareCommits']
  return { name: () => name, ...Object.fromEntries(methods.map((method) => [method, read(method)])) }
}

const MAX_COMPARED = 100
const unless = (isNone, none) => (error) => {
  if (isNone(error)) return none
  throw error
}
// GitHub 404s a commit it has none of, or none in common with the ref, and a branch or directory it has none of.
const unless404 = (none) => unless((error) => error instanceof HttpError && error.status === 404, none)

// Null for none, as of a fork's commit, which GitHub serves through its name too.
export async function historyOf(repository, commit, { branch: said, maxCompared = MAX_COMPARED, deadline = Number.POSITIVE_INFINITY, now = Date.now } = {}) {
  const holds = (ref) => Promise.try(() => repository.compareCommits({ base: commit, head: ref }))
    .then(({ status }) => ['ahead', 'identical'].includes(status), unless404(false))
  const named = said !== undefined && (await Promise.try(() => repository.getRepoHead({ branch: said })).catch(unless404(false)))
  if (named && (named.oid === commit || (await holds(named.branch)))) return { branch: named.branch }
  const head = await repository.getRepoHead({})
  if (head.oid === commit || (await holds(head.branch))) return { branch: head.branch }
  const tag = (await repository.listRepoTags({})).find((entry) => entry.oid === commit)
  if (tag) return { tag: tag.tag }
  const branches = (await repository.listRepoBranches({})).filter((entry) => entry.branch !== head.branch)
  const at = branches.find((entry) => entry.oid === commit)
  if (at) return { branch: at.branch }
  let found = null
  let compared = 0
  await eachOf(branches.slice(0, maxCompared), async ({ branch }) => {
    if (found !== null || now() > deadline) return
    compared++
    if (await holds(branch)) found ??= { branch }
  })
  const left = branches.length - compared
  if (found === null && left > 0) {
    throw new ValidateError('history-unread', `${commit} is at no tag or branch head of ${repository.name()} nor in its default branch's history, and ${left} of its ${branches.length} other branches were left uncompared${now() > deadline ? ' past the deadline' : ` (${maxCompared} compared at most)`}: give --sha= a commit of its default branch or at a tag`)
  }
  return found
}

const fetchedEcosystems = (plan) => new Set(plan.packages.filter((pkg) => FETCHED.has(pkg.ecosystem) && pkg.name && pkg.version).map((pkg) => pkg.ecosystem))

function listedEntries(listed, dir = '') {
  const entries = new Map()
  for (const entry of listed) {
    const value = entry.type === 'commit' ? { submodule: true } : entry.mode === '120000' ? { symlink: '' } : entry.type === 'blob' ? { sha: entry.sha } : undefined
    if (value) entries.set(pathIn(dir, entry.path), value)
  }
  return entries
}

export async function validateRepository(plan, { repository = null, commit, directory = '' }, { own = true, lockfile = true, listTree, strict = true, fetch, deadline, generated, attested, client } = {}) {
  const ecosystems = fetchedEcosystems(plan)
  const fromDirectories = plan.packages.some((pkg) => pkg.ecosystem === NPM_DIRECTORY)
  const fromRepository = lockfile === true && ecosystems.size > 0
  const atCommit = repository !== null && commit !== undefined
  const beside = [...new Set(plan.packages.map((pkg) => BESIDE.get(pkg.ecosystem)).filter(Boolean))]
  const readsBeside = lockfile === true && beside.length > 0 && atCommit
  const github = repository?.name()
  const told = (error) => {
    if (strict || !(error instanceof ValidateError)) throw error
    return error.code
  }
  let ref
  try {
    if ((own || fromRepository) && !atCommit) {
      const [code, what] = repository === null ? ['no-repository', 'repository to read it of'] : ['no-commit', 'commit to read it at']
      throw new ValidateError(code, `no ${what}: ${own ? 'its own code' : 'its lockfile'} is read of the repository`)
    }
    // At a commit of its own history alone, as GitHub serves a commit of any fork of it through its name too.
    const pinsSubmodules = plan.packages.some((pkg) => pkg.ecosystem === 'github')
    ref = atCommit && (own || fromRepository || readsBeside || pinsSubmodules || fromDirectories || plan.patches.size > 0) ? await historyOf(repository, commit, { deadline }) : undefined
    if (ref === null) {
      throw new ValidateError('commit-not-in-history', `${commit} is in the history of no branch or tag of ${repository.name()}: give --sha= a commit of its own`)
    }
  } catch (error) {
    const code = told(error)
    const report = await validateBundle(plan, { reason: own ? code : 'skipped' }, { fetch, deadline })
    return fromRepository ? { ...report, lockfileError: code } : report
  }
  const reading = own && !listTree ? repositoryFiles(repository, { commit, directory }) : null
  const listing = own && listTree
    ? listTree([...new Set([...plan.own.map((file) => pathIn(directory, file.path)), pathIn(directory, 'package.json')])].filter(inTree)).then(({ entries, cut }) => {
      const listed = listedEntries(entries)
      const dirs = new Set(entries.map((entry) => posix.dirname(entry.path)))
      return { entries: listed, cut, dirs, names: Map.groupBy(listed.keys().filter((path) => !listed.get(path).submodule), (path) => posix.dirname(path)) }
    })
    : null
  reading?.catch(() => {})
  listing?.catch(() => {})
  const listDir = (dir) => repository.listRepoDir({ sha: commit, ...(dir && { directory: dir }) })
  const list = memoized(async (dir) => {
    const listed = await listing
    if (listed && (!listed.cut || listed.dirs.has(dir || '.'))) return (listed.names.get(dir || '.') ?? []).map((path) => posix.basename(path))
    return (await listDir(dir)).filter((entry) => entry.type === 'blob').map((entry) => entry.path)
  })
  // A directory that isn't there, as upstream tells it, holds `none`.
  const absent = (none) => unless((error) => /has no directory at/u.test(error?.message ?? ''), none)
  const under = (path) => reading && (directory === '' || path === directory || path.startsWith(`${directory}/`))
  const tree = memoized((dir) => (under(dir) ? reading : repositoryFiles(repository, { commit, directory: dir }))
    .catch(absent(new Map()))
    .then((entries) => filesUnder(entries, dir)))
  const patchEntries = async () => {
    const dirs = new Set([...plan.patches.keys()].map((path) => repoDir(posix.dirname(pathIn(directory, path)))))
    const listed = await Promise.all([...dirs].map(async (dir) => [...listedEntries(await listDir(dir).catch(absent([])), dir)]))
    return new Map(listed.flat())
  }
  const readRepository = async (path) => {
    const held = under(path) ? (await reading).get(path)?.data : undefined
    return held ? asText.decode(held) : repository.getRepoFile({ path, ref: commit })
  }
  const git = client && (async (at) => filesUnder(await repositoryFiles(followingMoves(client, at.github), { commit: at.commit, directory: at.path }), at.path))
  let locked = null
  let lockfileError
  const ofRepository = (path, besides = []) => ({
    from: 'repository', read: readRepository, tree, root: posix.relative(posix.dirname(path), directory), at: posix.relative(directory, posix.dirname(path)),
    patches: [...new Set([...besides, pathIn(directory, 'patches'), 'patches'])],
  })
  try {
    const directoriesAlone = lockfile === true && atCommit && !ecosystems.has('npm') && fromDirectories
    const needed = lockfile === true ? fromRepository || readsBeside || directoriesAlone : ecosystems.size > 0 || beside.length > 0 || fromDirectories
    const configured = lockfile === true && needed ? await configuredLockfiles({ directory, list, read: readRepository }) : undefined
    const files = lockfile === false ? null : !needed ? [] : lockfile !== true ? lockfile.map((one) => ({ git, ...one }))
      : configured !== undefined
        ? await Promise.all(configured.filter((path) => LOCKFILES.has(posix.basename(path))).map(async (path) => ({ path, text: await readLockfileText(readRepository, path), git, ...ofRepository(path, [pathIn(repoDir(posix.dirname(path)), 'patches')]) })))
        : (await Promise.all([
          ecosystems.size > 0 ? repositoryLockfiles({ directory, ecosystems, entries: plan.entries, list, read: readRepository }) : [],
          directoriesAlone ? repositoryLockfiles({ directory, ecosystems: new Set(['npm']), entries: plan.entries, list, read: readRepository })
            .catch(unless((error) => error instanceof ValidateError && error.code === 'no-lockfile', [])) : [],
          readsBeside ? besideLockfiles({ directory, names: beside, entries: plan.entries, list, read: readRepository }) : [],
        ])).flat().map((one) => ({ ...one, git, ...ofRepository(one.path) }))
    const held = files && lockedBy(files)
    for (const ecosystem of held ? ecosystems : []) {
      if (held.locks(ecosystem)) continue
      throw new ValidateError('no-lockfile', configured === undefined
        ? `no lockfile given locks its ${ecosystem} packages: give it with --lockfile=path, or --no-lockfile to hold them to their registry alone`
        : `none of the lockfiles ${pathIn(directory, CONFIG_FILE)} names locks its ${ecosystem} packages: give one with --lockfile=path, or --no-lockfile to hold them to their registry alone`)
    }
    locked = held
  } catch (error) {
    lockfileError = told(error)
  }
  const read = reading?.then((entries) => ({ entries })) ?? listing?.then(({ entries, cut }) => ({ entries, cut }))
    ?? (atCommit && plan.patches.size > 0 ? patchEntries().then((entries) => ({ reason: 'skipped', entries })) : null)
  const checked = read ? read.then((found) => ({ ...found, repository: repository.name(), ...(repository.name() !== github && { movedFrom: github }), commit, ref, directory })) : { reason: 'skipped' }
  const submoduleAt = async (dir) => {
    const path = pathIn(directory, dir)
    const entry = (await listDir(repoDir(posix.dirname(path))).catch(() => [])).find((one) => one.path === posix.basename(path) && one.type === 'commit')
    return entry?.sha ?? null
  }
  const submodules = ref && client ? { at: submoduleAt, read: git } : undefined
  const directories = ref ? { tree, root: directory } : undefined
  const [report, stasisLockfile] = await Promise.all([validateBundle(plan, checked, { fetch, locked, submodules, directories, deadline, generated }), ref && attested ? heldToCommitted(attested, directory, list, readRepository) : undefined])
  return { ...report, ...(stasisLockfile && { stasisLockfile, ...(stasisLockfile.error && { status: 'invalid' }) }), ...(lockfileError && { lockfileError }) }
}

// Held as `stasis bundle` holds a build to the stasis.lock.json the repository commits.
async function heldToCommitted(attested, directory, list, read) {
  const listed = await list(directory).catch(unless404([]))
  if (!listed.includes(LOCK_FILE)) return undefined
  const path = pathIn(directory, LOCK_FILE)
  try {
    const committed = Lockfile.parse(await read(path))
    const artifact = attested()
    committed.mergeAgreeing(artifact, path, { held: true })
    // A build held to it records what it does of a module: one the artifact has none of contradicts it.
    for (const [dir, info] of artifact.modules) {
      if (committed.modules.has(dir)) assertAttested(committed.modules.get(dir), info, `${path}: module '${dir}'`)
    }
    return { path }
  } catch (error) {
    return { path, error: error.message }
  }
}

export async function validate(file, { client, github, sha, directory, own = true, lockfile = true, fetch, deadline } = {}) {
  const { kind, artifact } = parseFileWithKind(file)
  const plan = validationPlan(artifact, { lockfile: kind === 'lockfile' })
  const attested = () => (kind === 'lockfile' ? artifact : Lockfile.fromBundle(artifact, (path, content) => bundledIntegrity(content, artifact.formats?.get(path))))
  const repo = artifact.repo ?? {}
  const where = { github: github ?? repo.github, commit: sha ?? repo.commit, directory: directory ?? repo.directory ?? '' }
  const readLocal = (path) => ofLockfile(path, () => readFileSync(path, 'utf8'))
  const lockfiles = Array.isArray(lockfile) ? lockfile.map((path) => ({ path, get text() { return readLocal(path) }, from: 'local', read: readLocal, root: where.directory })) : lockfile
  const repository = where.github === undefined ? null : followingMoves(client, where.github)
  // Refused as validateRepository refuses it, told of the file.
  const fromRepository = lockfile === true && fetchedEcosystems(plan).size > 0
  if ((own || fromRepository) && (repository === null || where.commit === undefined)) {
    const or = !own ? 'or --lockfile=path, or --no-lockfile to hold its dependencies to their registry alone'
      : fromRepository ? 'or, to validate its dependencies alone, --only-deps with --lockfile=path or --no-lockfile' : 'or --only-deps to validate its dependencies alone'
    const what = own ? 'its own code' : 'its lockfile'
    throw repository === null
      ? new ValidateError('no-repository', `${file} records no repository to read ${what} of: give --github=owner/name and --sha=commit, ${or}`)
      : new ValidateError('no-commit', `${file} records no commit to read ${what} at: give --sha=commit, ${or}`)
  }
  const generated = own && client
    ? async () => (await import('./vfs-bundle/github.js')).repoPrismaClients({ github: repository.name(), sha: where.commit, directory: where.directory, client })
    : undefined
  return validateRepository(plan, { repository, commit: where.commit, directory: where.directory }, { own, lockfile: lockfiles, fetch, deadline, generated, attested, client })
}

const TONES = { differs: 'red', unexpected: 'red', invalid: 'red', unverified: 'yellow', incomplete: 'yellow', valid: 'green', generated: 'green' }

export function printValidationReport(report, { out = process.stdout, err = process.stderr, showValid = false, colors } = {}) {
  const paintOut = painter(out, colors)
  const paintErr = painter(err, colors)
  const paint = (text, column, row) => paintOut(column === 'status' ? TONES[row.status] : column === 'of' && row.of === 'own code' ? DIM : null, text)
  const tables = []
  const files = [...Map.groupBy(report.problems, (problem) => `${problem.kind}\0${problem.of}`).values()].map((group) => ({
    status: group[0].kind,
    of: group[0].of === 'own' ? 'own code' : group[0].of.replace(/^npm:/u, ''),
    files: group.map((problem) => `${problem.path}${problem.reason ? ` (${FILE_REASONS[problem.reason] ?? problem.reason})` : ''}`).join('\n'),
  }))
  if (files.length > 0) tables.push(formatTable(files, ['status', 'of', 'files'], { multiline: ['files'], paint }) + (report.moreProblems > 0 ? `\n... and ${report.moreProblems} more files` : ''))
  const told = report.packages.filter((pkg) => (showValid || pkg.status !== 'valid') && noteText(pkg) !== '')
  const ecosystems = told.some((pkg) => pkg.ecosystem !== 'npm')
  const packages = told.map((pkg) => ({ status: pkg.status, ...(ecosystems && { ecosystem: pkg.ecosystem }), package: `${pkg.name}@${pkg.version}`, note: noteText(pkg) }))
  if (packages.length > 0) tables.push(formatTable(packages, ['status', ...(ecosystems ? ['ecosystem'] : []), 'package', 'note'], { paint }))
  const generated = (report.generated ?? []).map((client) => ({ status: 'generated', of: generatedBy(client), files: client.files.join('\n') }))
  if (generated.length > 0) tables.push(formatTable(generated, ['status', 'of', 'files'], { multiline: ['files'], paint }))
  if (tables.length > 0) out.write(`${tables.join('\n\n')}\n`)

  const { counts, own } = report
  const lines = [
    `${paintErr(['bold', TONES[report.status]], report.status)}: ${counts.matched} of ${counts.files} files as they should be, ${counts.differs} differ, ${counts.unexpected} unexpected, ${counts.unverified} unverified${counts.skipped ? `, ${counts.skipped} skipped` : ''}; ${counts.validPackages} of ${counts.packages} packages as published${counts.lockFailures ? `, ${counts.lockFailures} failing their lockfile` : ''}${counts.misplaced ? `, ${counts.misplaced} installed where another is` : ''}${counts.eol ? `; ${counts.eol} with a checkout's CRLF line endings` : ''}${counts.generated ? `; ${counts.generated} generated by the repository's Prisma schemas` : ''}`,
    own.checked ? `Own code held to ${own.repository}${own.movedFrom ? ` (moved from ${own.movedFrom})` : ''} at ${own.commit}${own.ref ? (own.ref.tag ? `, tag ${own.ref.tag}` : ` of ${own.ref.branch}`) : ''}${own.directory ? ` under ${own.directory}` : ''}`
      : paintErr('yellow', `Own code not verified: ${OWN_REASONS[own.reason] ?? own.reason}${own.patches ? `; the ${own.patches === 1 ? 'patch' : `${own.patches} patches`} the bundle holds checked all the same` : ''}`),
    ...(report.generatedError === undefined ? [] : [paintErr('yellow', `No Prisma Client generated to hold the files the repository doesn't hold to: ${report.generatedError}`)]),
    ...(report.stasisLockfile ? [report.stasisLockfile.error ? paintErr('red', `Contradicts ${report.stasisLockfile.path}: ${report.stasisLockfile.error}`) : `Held to ${report.stasisLockfile.path}`] : []),
    ...(report.lockfiles?.length > 0 ? [`Dependencies held to ${report.lockfiles.join(', ')}`]
      : report.lockfiles === null && counts.packages > 0
        ? [paintErr('yellow', `Dependencies held to no lockfile (${report.lockfileError ? LOCKFILE_ERRORS[report.lockfileError] ?? report.lockfileError : '--no-lockfile'}): each to its registry's integrity alone`)] : []),
  ]
  err.write(`${lines.join('\n')}\n`)
}
