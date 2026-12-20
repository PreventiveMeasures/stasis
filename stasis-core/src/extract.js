import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { Bundle } from './bundle.js'
import { bundleFileReader } from './bundle-file.js'
import { Lockfile } from './lockfile.js'
import { sha512integrity } from './state-util.js'
import { EXECUTE_BITS, canObserveExecuteBits, LOCK_FILE, LOCK_MODES, moduleFileKey, relativeEscapes } from './util.js'

// Buffer.from silently drops invalid chars, so a tampered `resource:base64` could hash-spoof; require a fixed point.
function decoded(bundle, file, content) {
  if (bundle.formats.get(file) !== 'resource:base64') return content
  const buf = Buffer.from(content, 'base64')
  if (buf.toString('base64') !== content) throw new Error(`extract: non-canonical base64 in resource:base64 content for ${file}`)
  return buf
}

export const lockfileFromBundle = (bundle) => Lockfile.fromBundle(bundle, (file, content) => sha512integrity(decoded(bundle, file, content)))

function firstDifference(bundle, lock, path = '') {
  if (bundle === lock) return null
  const nested = (x) => typeof x === 'object' && x !== null
  if (!nested(bundle) || !nested(lock) || Array.isArray(bundle) !== Array.isArray(lock)) {
    return `${path} ${bundle === undefined ? 'is only in the lockfile' : lock === undefined ? 'is only in the bundle' : 'differs'}`
  }
  // Own keys only: JSON.parse makes a `__proto__` file name an own property, never the prototype.
  const own = (x, key) => (Object.hasOwn(x, key) ? x[key] : undefined)
  for (const key of new Set([...Object.keys(bundle), ...Object.keys(lock)])) {
    const diff = firstDifference(own(bundle, key), own(lock, key), `${path}[${Array.isArray(bundle) ? key : JSON.stringify(key)}]`)
    if (diff) return diff
  }
  return null
}

// Less `repo`, where a build was made: github-bundle's lockfile records one, which no lockfile of a bundle carries.
function attestedFields(lockfile) {
  const { repo: _repo, ...fields } = JSON.parse(lockfile.serialize())
  return fields
}

function parsedFile(what, path, parse) {
  try {
    return parse()
  } catch (cause) {
    throw new Error(`extract: not a valid stasis ${what}: ${path}`, { cause })
  }
}

function parsedBundle(path) {
  const bytes = parsedFile('bundle', path, () => readFileSync(path))
  const read = bundleFileReader(bytes, path)
  return parsedFile('bundle', path, () => read(bytes, path))
}

function addToLockfile(lock, derived, lockAbs) {
  try {
    return lock.mergeAgreeing(derived)
  } catch (cause) {
    throw new Error(`extract: --lock=add: the bundle conflicts with ${lockAbs}: ${cause.message}`, { cause })
  }
}

// As bigints: a number can round a large Windows file id.
const bigStat = (path) => statSync(path, { throwIfNoEntry: false, bigint: true })
const fileId = (stats) => stats && `${stats.dev}:${stats.ino}`

function dirsBelow(outDir, abs) {
  const dirs = []
  for (let d = dirname(abs); d.length > outDir.length; d = dirname(d)) dirs.push(d)
  return dirs
}

// Extract never overwrites a file with other bytes, nor the bundle it reads, under any name (symlink, hard link).
function alreadyInPlace(abs, file, content, bundleId) {
  const stats = bigStat(abs)
  if (stats === undefined) {
    // A dangling symlink: the write would create its target, wherever that is.
    if (lstatSync(abs, { throwIfNoEntry: false }) !== undefined) throw new Error(`extract: ${file} is a dangling symlink`)
    return false
  }
  if (fileId(stats) === bundleId) throw new Error(`extract: ${file} is the bundle being extracted`)
  if (!stats.isFile()) throw new Error(`extract: ${file} exists and is not a file`)
  if (!readFileSync(abs).equals(Buffer.from(content))) throw new Error(`extract: ${file} exists with other content`)
  return true
}

// Only the execute bit is attested, so only it is touched: never widen a 0600 target's rw bits. False where the chmod
// failed, as on a mode-less filesystem (vfat/exFAT/CIFS); setuid, setgid or sticky left set is refused.
function applyMode(abs, exec, file) {
  const stats = lstatSync(abs)
  // Never chmod through a symlink: +x on a link's target could make an arbitrary file outside outDir runnable.
  if (stats.isSymbolicLink()) return true
  const perms = stats.mode & 0o7777
  const rwx = perms & 0o777
  // Execute wherever readable, with owner-execute as a floor so an aggressive umask can't defeat it.
  const want = exec ? rwx | ((rwx & 0o444) >> 2) | 0o100 : rwx & ~EXECUTE_BITS
  if (want === perms) return true
  let cause
  // Nor a hard link (pnpm's store): its mode is every name's.
  if (stats.nlink === 1) {
    try {
      chmodSync(abs, want)
      return true
    } catch (error) {
      cause = error
    }
  }
  if (perms & 0o7000) throw new Error(`extract: could not clear the setuid, setgid or sticky bit of ${file}`, { cause })
  return cause === undefined
}

export function extractCommand({ cwd = process.cwd(), bundleFile, output, lock: lockMode, logLabel = 'stasis-core' } = {}) {
  if (!bundleFile) throw new Error('extract: a bundle file is required')
  if (lockMode !== undefined && !LOCK_MODES.has(lockMode)) {
    throw new Error(`extract: lock must be one of ${[...LOCK_MODES].join(', ')} (got ${JSON.stringify(lockMode)})`)
  }
  const bundleAbs = resolve(cwd, bundleFile)
  if (!existsSync(bundleAbs)) throw new Error(`extract: bundle file not found: ${bundleAbs}`)
  const bundle = parsedBundle(bundleAbs)

  // v0 bundles have null metadata, so no lockfile can be derived (serialize requires name+version).
  const withLockfile = bundle.version === Bundle.VERSION

  const outDir = resolve(cwd, output ?? '.')
  const outPrefix = outDir === sep ? outDir : `${outDir}${sep}`
  const lockAbs = join(outDir, LOCK_FILE)
  const outStats = statSync(outDir, { throwIfNoEntry: false })
  if (outStats === undefined ? lstatSync(outDir, { throwIfNoEntry: false }) !== undefined : !outStats.isDirectory()) {
    throw new Error(`extract: output dir ${outDir} is not a directory`)
  }
  // lstat, not existsSync: a dangling symlink there is a lockfile too, so the default fails closed on it.
  const lockPresent = lstatSync(lockAbs, { throwIfNoEntry: false }) !== undefined
  const lock = lockMode ?? (lockPresent ? 'frozen' : 'none')
  const frozen = lock === 'frozen'
  if (frozen && !lockPresent) throw new Error(`extract: --lock=frozen needs ${lockAbs}`)
  if (lock === 'none' && lockPresent) {
    throw new Error(`extract: unexpected ${lockAbs} with --lock=none`)
  }
  if (lockPresent && !withLockfile && lock !== 'ignore') {
    throw new Error(`extract: a legacy v0 bundle can not ${{ frozen: 'be checked against', add: 'be added to', replace: 'replace' }[lock]} ${lockAbs}`)
  }
  const merging = lock === 'add' && lockPresent

  // Not the last-wins `sources` getter. Containment is lexical: untrusted bundles need a fresh dir (doc/extract.md).
  const writes = []
  const targets = new Set()
  for (const [dir, { files }] of bundle.modules) {
    for (const [rel, content] of Object.entries(files)) {
      const key = moduleFileKey(dir, rel)
      if (bundle.formats.get(key) === 'directory') continue
      // The plain join, so a non-`directory` rel === '' fails the canonical-path check, not writes at the bucket root.
      const file = dir === '.' ? rel : `${dir}/${rel}`
      if (typeof content !== 'string') throw new Error(`extract: bundle file content is not a string: ${file}`)
      const abs = resolve(outDir, file)
      const relToOut = relative(outDir, abs)
      if (relativeEscapes(relToOut) || !abs.startsWith(outPrefix)) throw new Error(`extract: bundle path escapes output dir: ${file}`)
      // A non-canonical path changes under the resolve+relative round-trip; writing it desyncs tree from lockfile.
      if (relToOut !== file) throw new Error(`extract: non-canonical bundle path: ${file}`)
      // No bundle Bundle.parse takes carries a stasis.lock.json, so no write lands on the lockfile.
      if (targets.has(abs)) throw new Error(`extract: duplicate bundle path: ${file}`)
      targets.add(abs)
      // Executability rides the plan, so the chmod can only ever reach a file we actually wrote.
      const exec = bundle.executable.has(key)
      writes.push({ abs, content: decoded(bundle, key, content), exec, file })
    }
  }
  // A file planned as another's parent directory would make the writes throw halfway through.
  for (const { abs } of writes) {
    const clash = dirsBelow(outDir, abs).find((d) => targets.has(d))
    if (clash !== undefined) throw new Error(`extract: bundle path used as both file and directory: ${relative(outDir, clash)}`)
  }
  const writesLock = lock === 'add' || lock === 'replace'
  const derived = withLockfile && (frozen || writesLock) ? lockfileFromBundle(bundle) : null
  const onDisk = frozen || merging ? parsedFile('lockfile', lockAbs, () => Lockfile.parse(readFileSync(lockAbs, 'utf-8'))) : null
  const diff = frozen ? firstDifference(attestedFields(derived), attestedFields(onDisk)) : null
  if (diff !== null) throw new Error(`extract: --lock=frozen: the bundle does not match ${lockAbs}: ${diff}`)
  const lockText = derived === null || frozen ? null : (merging ? addToLockfile(onDisk, derived, lockAbs) : derived).serialize()

  const bundleId = fileId(bigStat(bundleAbs))
  if (lockText !== null && fileId(bigStat(lockAbs)) === bundleId) throw new Error(`extract: ${LOCK_FILE} is the bundle being extracted`)
  const withModes = withLockfile && canObserveExecuteBits()
  const checkedDirs = new Set()
  const inPlace = new Set()
  for (const { abs, content, file } of writes) {
    // Top-down, so a stat never runs into a file higher up (ENOTDIR).
    for (const d of dirsBelow(outDir, abs).toReversed()) {
      if (checkedDirs.has(d)) continue
      const stats = statSync(d, { throwIfNoEntry: false })
      if (stats === undefined && lstatSync(d, { throwIfNoEntry: false }) === undefined) break
      if (!stats?.isDirectory()) throw new Error(`extract: ${relative(outDir, d) || '.'} is in the way of ${file}: not a directory`)
      checkedDirs.add(d)
    }
    if (!alreadyInPlace(abs, file, content, bundleId)) continue
    inPlace.add(abs)
    // A hard link's mode is every name's, so applyMode would refuse it: before anything is written.
    const stats = lstatSync(abs)
    if (withModes && !stats.isSymbolicLink() && stats.nlink > 1 && stats.mode & 0o7000) {
      throw new Error(`extract: ${file} is a hard link with the setuid, setgid or sticky bit set`)
    }
  }

  let chmodFailures = 0
  for (const { abs, content, exec, file } of writes) {
    if (!inPlace.has(abs)) {
      mkdirSync(dirname(abs), { recursive: true })
      // Exclusive: a file that appeared since the check, or one a case-insensitive disk folds onto another, fails.
      writeFileSync(abs, content, { flag: 'wx' })
    }
    if (withModes && !applyMode(abs, exec, file)) chmodFailures += 1
  }
  mkdirSync(outDir, { recursive: true }) // for an empty bundle, where no write created it
  if (lockText !== null) writeFileSync(lockAbs, lockText)

  const executables = writes.filter(({ exec }) => exec).length
  const notes = [executables > 0 && `${executables} executable`, inPlace.size > 0 && `${inPlace.size} already in place`].filter(Boolean)
  const execNote = notes.length > 0 ? ` (${notes.join(', ')})` : ''
  const andLock = lockText !== null && !merging ? ` and ${LOCK_FILE}` : ''
  const lockNote = frozen ? `, verified against ${LOCK_FILE}` : merging ? `, added to ${LOCK_FILE}` : ''
  console.warn(`[${logLabel}] Extracted ${writes.length} file(s)${execNote}${andLock} to ${outDir}${lockNote}`)
  if (chmodFailures > 0) {
    console.warn(`[${logLabel}] Warning: could not set file modes on ${chmodFailures} file(s); contents were written`)
  }
  if (!withLockfile && writesLock) {
    console.warn(`[${logLabel}] Warning: legacy v0 bundle records no package name/version; ${LOCK_FILE} not written`)
  }
  return { dir: outDir, files: writes.length, executable: executables, inPlace: inPlace.size, lock }
}
