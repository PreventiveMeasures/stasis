import { compressBundle, parseBundleBytes } from './brotli.js'
import { ARCHIVED, assert, isGzip, isTgzName, misnamedTgz } from './util.js'

// What reads and writes a .stasis.tgz, which stasis registers (run-archived.js): stasis-core, importing nothing, has none.
function archived(path) {
  assert(globalThis[ARCHIVED], `stasis: ${path}: a .stasis.tgz needs stasis, not stasis-core`)
  return globalThis[ARCHIVED]
}

export function bundleFileReader(bytes, path) {
  if (isTgzName(path)) {
    const tgz = archived(path)
    return (tgzBytes, tgzPath) => tgz.read(tgzBytes, tgzPath)
  }
  assert(!isGzip(bytes), `stasis: ${misnamedTgz(path)}`)
  return parseBundleBytes
}

export const parseBundleFile = (bytes, path) => bundleFileReader(bytes, path)(bytes, path)

export const bundleFileBytes = (bundle, path, brotliQuality) => (isTgzName(path) ? archived(path).write(bundle) : compressBundle(bundle, brotliQuality))
