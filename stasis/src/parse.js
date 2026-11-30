import { readFileSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'

import { brotliDecompressStrict } from '@exodus/stasis-core/brotli'
import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { sha512integrity } from '@exodus/stasis-core/state-util'
import { isGzip, isTgzName, misnamedTgz } from '@exodus/stasis-core/util'
import { pack, unpack } from '@preventive/archive/tar.js'

// As upstream's tree verification bounds a tarball.
export const MAX_TAR_BYTES = 2 ** 30

export function parseFileWithKind(file) {
  if (file instanceof Lockfile) return { kind: 'lockfile', artifact: file }
  if (file instanceof Bundle) return { kind: 'bundle', artifact: file }
  let buf
  try {
    buf = readFileSync(file)
  } catch (cause) {
    if (cause.code === 'ENOENT') throw new Error(`File not found: ${file}`, { cause })
    throw new Error(`Failed to read ${file}: ${cause.message}`, { cause })
  }
  if (isTgzName(file)) return readStasisTgz(buf, file)
  if (isGzip(buf)) throw new Error(misnamedTgz(file))
  if (buf[0] === 0x7b /* '{' */) {
    try {
      return { kind: 'lockfile', artifact: Lockfile.parse(buf.toString('utf8')) }
    } catch (cause) {
      throw new Error(`Failed to parse stasis lockfile: ${file}`, { cause })
    }
  }
  let text
  try {
    text = brotliDecompressStrict(buf).toString('utf8')
  } catch (cause) {
    const why = cause.code === 'ERR_TRAILING_JUNK_AFTER_STREAM_END' ? 'bytes after its brotli stream' : 'not brotli'
    throw new Error(`Failed to read ${file} as a stasis bundle (${why})`, { cause })
  }
  try {
    return { kind: 'bundle', artifact: Bundle.parse(text) }
  } catch (cause) {
    throw new Error(`Failed to parse stasis bundle: ${file}`, { cause })
  }
}

export function parseFile(file) {
  return parseFileWithKind(file).artifact
}

// gzip(1) and tar take trailing zeros for padding, but zlib takes a zero after a member for the end, whatever follows.
function gunzipStrict(bytes) {
  const { buffer, engine } = gunzipSync(bytes, { info: true, maxOutputLength: MAX_TAR_BYTES })
  if (!bytes.subarray(engine.bytesWritten).every((byte) => byte === 0)) throw new Error('bytes past its gzip stream')
  return buffer
}

// @preventive/archive's unpack refuses any byte past the tar's end but zeros.
export function readStasisTgz(bytes, file) {
  try {
    return { kind: 'bundle', artifact: Bundle.fromTar(unpack(gunzipStrict(bytes)), { integrityOf: sha512integrity }) }
  } catch (cause) {
    throw new Error(`${file}: ${cause.message}`, { cause })
  }
}

export const writeStasisTgz = (bundle) => gzipSync(pack(bundle.toTar({ integrityOf: sha512integrity })))
