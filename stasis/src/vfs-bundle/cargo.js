import { join, posix } from 'node:path'

import { readText } from '@exodus/stasis-core/bundle-util'
import { isTomlTable, readToml } from '../loaders/toml.js'
import { ancestors } from '../loaders/paths.js'

// What a Rust build reads of a Cargo tree: the vendor/ `cargo vendor` writes beside Cargo.lock.

export const VENDOR = 'vendor'

// Strict, as cargo reads it; an unreadable one is the build's to refuse.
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

// Where cargo keeps Cargo.lock for `cwd`: beside the root manifest of the nearest package's workspace, else its own.
export function cargoRoot(host, cwd) {
  const pkg = ancestors(cwd).find((dir) => host.stat(join(dir, 'Cargo.toml'))?.isFile()) ?? null
  return pkg === null ? null : workspaceOf(host, pkg) ?? pkg
}

// A directory source elsewhere than the tree's vendor/ would have the build read the project's own copies, which
// nothing holds to Cargo.lock: refused, of every config cargo reads, before anything is fetched.
export function checkVendorSource(host, root) {
  const vendor = join(root, VENDOR)
  for (const dir of ancestors(root)) {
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
