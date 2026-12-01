import { ARCHIVED } from '@exodus/stasis-core/util'

import { readStasisTgz, writeStasisTgz } from './parse.js'

// Preloaded by `stasis run`, imported by `stasis add`: stasis-core, importing nothing, can't do a .stasis.tgz's tar.
globalThis[ARCHIVED] = { read: (bytes, path) => readStasisTgz(bytes, path).artifact, write: writeStasisTgz }
