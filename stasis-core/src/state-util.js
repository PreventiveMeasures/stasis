import assert from 'node:assert/strict'
import { hash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { diskHost, realpathOr } from './host.js'
import { isPathWithin } from './util.js'

// Not a named import: --fs patches fs, then syncBuiltinESMExports() rebinds named imports to the patched fns.
export const realReadFileSync = fs.readFileSync
export const realReadFile = fs.promises.readFile
const writeAll = (io, fd, bytes) => {
  for (let at = 0; at < bytes.length;) at += io.writeSync(fd, bytes, at)
}

// A regular file, or none yet, is written beside and renamed over, so a reader, or a run killed partway, never meets half
// a file. Anything else is written through, as writeFileSync would: a device, a FIFO, or a link (`/dev/stdout` is one).
// By `io`, node:fs as it is now unless given: --mock's denials hold for any code that imports this.
export function writeFileAtomic(path, data, io = fs) {
  io.mkdirSync(dirname(path), { recursive: true })
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  const existing = io.lstatSync(path, { throwIfNoEntry: false })
  if (existing !== undefined && !existing.isFile()) {
    const fd = io.openSync(path, 'w')
    try {
      writeAll(io, fd, bytes)
    } finally {
      io.closeSync(fd)
    }
    return
  }
  // Beside it, for the rename to be atomic, but its own short name: the output's may already fill NAME_MAX.
  const tmp = join(dirname(path), `.stasis-${randomBytes(8).toString('hex')}.tmp`)
  let fd
  try {
    fd = io.openSync(tmp, 'wx', 0o666)
    // Not by openSync's mode, which the umask narrows; by path, as the permission model (--mock) disables fchmod.
    if (existing !== undefined) io.chmodSync(tmp, existing.mode & 0o777)
    writeAll(io, fd, bytes)
    io.closeSync(fd)
    fd = undefined
    io.renameSync(tmp, path)
  } catch (err) {
    if (fd !== undefined) io.closeSync(fd)
    io.rmSync(tmp, { force: true })
    throw err
  }
}

let realRootCache
// Capture-side containment: an in-tree symlink pointing OUT of `root`'s real path would pull external content in.
// By diskHost's realpath, a snapshot too.
export function realContained(root, abs) {
  if (realRootCache?.root !== root) realRootCache = { root, real: realpathOr(root, root) }
  const real = realpathOr(abs, null)
  return real !== null && isPathWithin(realRootCache.real, real)
}

assert.equal(sep, '/', 'Not tested on Windows')

export const sha512integrity = (x) => `sha512-${hash('sha512', x, 'base64')}`

export const bundledIntegrity = (content, format) => sha512integrity(format === 'resource:base64' ? Buffer.from(content, 'base64') : content)

export function readFileSyncMaybe(dir, file, encoding, host = diskHost) {
  let buf
  try {
    buf = host.readFile(join(dir, file))
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  return encoding === undefined ? buf : buf.toString(encoding)
}

export function noupsert(map, key, value) {
  if (!map.has(key)) map.set(key, value)
  else if (!Object.is(map.get(key), value)) assert.deepStrictEqual(map.get(key), value, `Conflict for ${JSON.stringify(key)}`)
}

// The host's realpath catches symlink aliases resolve() would miss; lexical fallback for not-yet-written targets.
export function canonicalizePath(p, host = diskHost) {
  const abs = resolve(p)
  return realpathOr(abs, abs, host)
}

export const sourceBytes = (source) => (Buffer.isBuffer(source) ? source : Buffer.from(source, 'utf8'))

// Over State's public members alone, so a plugin may ask it of a State another stasis-core copy made (State.preload).
export const inScope = (state, url) => state.config.full || state.inNodeModules(url)

export const servedByBundle = (state, absolute) => isPathWithin(state.root, absolute) && inScope(state, pathToFileURL(absolute).toString())
