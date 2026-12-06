import { join, posix } from 'node:path'

import { readText } from '@exodus/stasis-core/bundle-util'
import { isPathWithin } from '@exodus/stasis-core/util'
import { isTomlTable, readToml } from '../loaders/toml.js'
import { ancestors } from '../loaders/paths.js'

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

// As cargo's find_root: the workspace the package names, else the nearest [workspace] at or above it that doesn't
// exclude it, unless it lists it among its members too.
function workspaceOf(host, pkg) {
  const named = manifestDoc(host, pkg)?.package?.workspace
  if (typeof named === 'string') return posix.resolve(pkg, named)
  return ancestors(pkg).find((dir) => {
    const workspace = manifestDoc(host, dir)?.workspace
    const holds = (path) => isPathWithin(posix.resolve(dir, path), pkg)
    return isTomlTable(workspace) && (!strings(workspace.exclude).some(holds) || strings(workspace.members).some(holds))
  }) ?? null
}

export const packageOf = (host, dir) => ancestors(dir).find((at) => host.stat(join(at, 'Cargo.toml'))?.isFile()) ?? null

// Where cargo keeps Cargo.lock for `cwd`: beside the root manifest of the nearest package's workspace, else its own.
export function cargoRoot(host, cwd) {
  const pkg = packageOf(host, cwd)
  return pkg === null ? null : workspaceOf(host, pkg) ?? pkg
}
