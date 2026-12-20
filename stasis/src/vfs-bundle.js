import { posix } from 'node:path'

import { configuredLockfiles, installsDevDependencies } from './cmd/bundle.js'
import { checkAhead, defaultEntries, entriesOf, entriesTrees } from './vfs-bundle/entries.js'
import { suggestedRepoEntries } from './vfs-bundle/github.js'
import { NODE_MODULES_MANAGERS, checkTree, checkVfs, detectPackageManager, loadTree, lockfilesManagers, packageManagerFor, vfsHost } from './vfs-bundle/tree.js'

// Nothing touches disk but the tarballs and zips, each held to the lockfile's integrity, cached where setCacheDir says.

export { buildVfsBundle } from './cmd/bundle.js'
export { buildGitHubBundle } from './vfs-bundle/github.js'
export { bundleFileBytes } from './cmd/output.js'
export { setCacheDir } from '@preventive/deptree/pnpm.js'
export { Vfs } from '@preventive/vfs'

export function createVfsHost(vfs) {
  checkVfs('createVfsHost', vfs)
  return vfsHost(vfs, { cache: false })
}

// The host caches what it reads, so neither Vfs is to change meanwhile.
export async function loadNodeModules({ vfs, packageManager, cwd = '/', packageManagerVersion, os, cpu, libc, cache } = {}) {
  const name = 'loadNodeModules'
  checkVfs(name, vfs)
  checkTree(name, { os, cpu, libc, cache })
  const project = vfsHost(vfs)
  cwd = project.realpath(posix.resolve('/', cwd))
  packageManager = packageManagerFor(name, project, cwd, { packageManager, packageManagerVersion, os }, NODE_MODULES_MANAGERS)
  const installDevDependencies = installsDevDependencies(name, cwd, project)
  return loadTree({ project, packageManager, cwd, packageManagerVersion, os, cpu, libc, cache, installDevDependencies })
}

export async function suggestedEntries({ vfs, cwd = '/', packageManager, conditions, mainFields, metro, platforms, jsx, typescript, cargoFeatures, cargoNoDefaultFeatures, cargoAllFeatures, os, ...repo } = {}) {
  const name = 'suggestedEntries'
  checkTree(name, { os })
  const resolution = { conditions, mainFields, metro, platforms, jsx, typescript, cargoFeatures, cargoNoDefaultFeatures, cargoAllFeatures }
  if (vfs === undefined && repo.github === undefined) throw new Error(`${name}: a vfs or a github repo is required`)
  if (vfs !== undefined && repo.github !== undefined) throw new Error(`${name}: takes a vfs or a github repo, not both`)
  if (vfs === undefined) return suggestedRepoEntries({ ...repo, packageManager }, { ...resolution, os })
  checkVfs(name, vfs)
  const host = vfsHost(vfs)
  const at = posix.resolve('/', cwd)
  // As the build lays them out: a tree of each lockfile stasis.config.json names, none detected.
  const lockfiles = packageManager === undefined ? configuredLockfiles(name, at, host) : undefined
  // Where none installs `at`, a tree of each installing an entry its config names.
  const trees = lockfiles === undefined && packageManager === undefined ? entriesTrees(name, host, at, { ...resolution, os }) : undefined
  const one = lockfiles === undefined && trees === undefined ? packageManager ?? detectPackageManager(name, host, at, { os, entriesOf: () => entriesOf(name, host, at, resolution) }) : undefined
  checkAhead(name, one, resolution)
  return defaultEntries(name, host, at, trees?.map((tree) => tree.packageManager) ?? (lockfiles === undefined ? [one] : lockfilesManagers(name, lockfiles)), { ...resolution, os }).entries
}
