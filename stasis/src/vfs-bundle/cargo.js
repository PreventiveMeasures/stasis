import { join, posix } from 'node:path'

import { readText } from '@exodus/stasis-core/bundle-util'
import { isTomlTable, readToml } from '../loaders/toml.js'
import { ancestors } from '../loaders/paths.js'

export const VENDOR = 'vendor'

// One that doesn't parse is left for the build to refuse.
function manifestDoc(host, dir) {
  const file = join(dir, 'Cargo.toml')
  const text = readText(host, file)
  if (text === null) return null
  try {
    return readToml(text, file)
  } catch {
    return null
  }
}

const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [])

// As cargo's find_root: the nearest [workspace] at or above the package that doesn't exclude it.
function workspaceOf(host, pkg) {
  return ancestors(pkg).find((dir) => {
    const workspace = manifestDoc(host, dir)?.workspace
    return isTomlTable(workspace) && !strings(workspace.exclude).some((path) => {
      const excluded = posix.resolve(dir, path)
      return pkg === excluded || pkg.startsWith(`${excluded}/`)
    })
  }) ?? null
}

export const packageOf = (host, dir) => ancestors(dir).find((at) => host.stat(join(at, 'Cargo.toml'))?.isFile()) ?? null

// Where cargo keeps Cargo.lock for `cwd`: beside the root manifest of the nearest package's workspace, else its own.
export function cargoRoot(host, cwd) {
  const pkg = packageOf(host, cwd)
  return pkg === null ? null : workspaceOf(host, pkg) ?? pkg
}

// Of the configs cargo reads run from `from`, a directory source other than vendor/ would read the project's own
// copies, which nothing holds to Cargo.lock.
export function checkVendorSource(host, root, from = root) {
  const vendor = join(root, VENDOR)
  for (const dir of ancestors(from)) {
    // Cargo reads .cargo/config where it is, in .cargo/config.toml's stead.
    const file = ['.cargo/config', '.cargo/config.toml'].map((name) => join(dir, name)).find((path) => host.stat(path)?.isFile())
    const text = file === undefined ? null : readText(host, file)
    if (text === null) continue
    const sources = readToml(text, file).source
    for (const [name, source] of Object.entries(isTomlTable(sources) ? sources : {})) {
      const directory = isTomlTable(source) ? source.directory : undefined
      if (typeof directory !== 'string' || posix.resolve(dir, directory).replace(/\/+$/u, '') === vendor) continue
      throw new Error(`${file}: [source.${name}] directory names ${directory}, and the tree is laid out in ${vendor}, as \`cargo vendor\` writes it`)
    }
  }
}
