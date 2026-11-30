import { isAbsolute } from 'node:path'

import { cacheDirFor } from '@preventive/upstream/npm.js'

// A relative STASIS_CACHE_DIR is refused rather than ignored: it would resolve against whatever directory a command
// runs in. Else the directory @preventive/upstream itself reads as stasis's cache.
export function userCacheDir() {
  const own = process.env.STASIS_CACHE_DIR
  if (own) {
    if (!isAbsolute(own)) throw new Error(`STASIS_CACHE_DIR must be an absolute path, not ${JSON.stringify(own)}`)
    return own
  }
  const dir = cacheDirFor('stasis')
  if (dir === undefined) throw new Error('there is no cache directory, as no absolute home directory is known: set STASIS_CACHE_DIR')
  return dir
}
