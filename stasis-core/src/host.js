import * as fs from 'node:fs'
import { createRequire, findPackageJSON } from 'node:module'
import { basename, dirname, join, matchesGlob, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

// Snapshotted before `stasis run --fs` patches node:fs: its realpathSync won't throw ENOENT, its statSync fakes modes.
const { globSync, lstatSync, opendirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } = fs

export const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

let lastParent
let lastRequire

export const diskHost = {
  stat(p) {
    try {
      return statSync(p, { throwIfNoEntry: false }) ?? null
    } catch {
      return null
    }
  },
  readFile: (p) => readFileSync(p),
  readdir: (p) => readdirSync(p, { withFileTypes: true }).toSorted(byName),
  // In the filesystem's own order (readdirSync sorts; opendir doesn't).
  readdirUnsorted(p) {
    const entries = []
    const handle = opendirSync(p)
    try {
      for (let e = handle.readSync(); e !== null; e = handle.readSync()) entries.push(e)
    } finally {
      handle.closeSync()
    }
    return entries
  },
  readlink: (p) => (lstatSync(p).isSymbolicLink() ? readlinkSync(p) : null),
  realpath: (p) => realpathSync(p),
  // `exclude` takes an absolute path, so that walk is over Dirents: else Node hands it a bare file name.
  glob(pattern, { cwd, exclude } = {}) {
    if (exclude === undefined) return globSync(pattern, { cwd })
    const pathOf = (dirent) => join(dirent.parentPath, dirent.name)
    return globSync(pattern, { cwd, withFileTypes: true, exclude: (dirent) => exclude(pathOf(dirent)) }).map((dirent) => relative(cwd, pathOf(dirent)))
  },
  matchesGlob,
  // Node answers a miss (its walk ends at a `node_modules` dir) with the path it looked from: undefined, as the Vfs host.
  findPackageJSON(p) {
    const found = findPackageJSON(pathToFileURL(p).href)
    return found !== undefined && basename(found) === 'package.json' && basename(dirname(found)) !== 'node_modules' ? found : undefined
  },
  resolve(parentFile, specifier, conditions) {
    if (parentFile !== lastParent) {
      lastRequire = createRequire(parentFile)
      lastParent = parentFile
    }
    return lastRequire.resolve(specifier, { conditions })
  },
}

export const realpathOr = (path, fallback, host = diskHost) => {
  try {
    return host.realpath(path)
  } catch {
    return fallback
  }
}
