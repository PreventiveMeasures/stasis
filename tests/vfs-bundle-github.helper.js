import { posix } from 'node:path'

import { compress, decompress } from '@preventive/archive/compression.js'
import { ArchiveError, pack, unpack } from '@preventive/archive/tar.js'
import { HttpError } from '../stasis/src/validate.js'
import { Vfs } from '../stasis/src/vfs-bundle.js'

// A fake @preventive/upstream/github.js client over a repo held in memory, for the buildGitHubBundle
// tests (vfs-bundle-github.test.js, and the child it spawns to watch the disk): nothing is fetched.

// A pnpm-lock.yaml of `importers` by id, each locking nothing.
export const lockfile = (...importers) => ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '', 'importers:', '', ...importers.map((id) => `  ${id}: {}`), ''].join('\n')

export const json = (value) => `${JSON.stringify(value)}\n`

// The commit the fake client's default branch is at.
export const HEAD = 'b'.repeat(40)

const encoder = new TextEncoder()

// A gzipped tarball of `files` under `dir`, as GitHub's: one top directory named for the tree, an
// entry for each directory before what it holds, as git archive writes them, and the modes its
// tar.umask 0002 gives. A `{ symlink }` value is a link to that target, wherever it leads, as git
// keeps it.
export const tarballOf = (files, dir = '') => {
  const prefix = dir ? `${dir}/` : ''
  const entries = [{ name: 'tree-id/', type: 'directory', mode: 0o775 }]
  const dirs = new Set()
  for (const [path, value] of Object.entries(files)) {
    if (!path.startsWith(prefix)) continue
    const rel = path.slice(prefix.length)
    const parts = rel.split('/').slice(0, -1)
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join('/')
      if (dirs.has(sub)) continue
      dirs.add(sub)
      entries.push({ name: `tree-id/${sub}/`, type: 'directory', mode: 0o775 })
    }
    const name = `tree-id/${rel}`
    entries.push(typeof value === 'string' ? { name, data: encoder.encode(value), mode: 0o664 } : { name, type: 'symlink', linkname: value.symlink })
  }
  return compress(pack(entries, { symlinksAbove: Number.MAX_SAFE_INTEGER }), 'gzip')
}

// A tarball as upstream holds it to the tree it is of: refused, with no ArchiveError, where a
// symlink climbs further above its root than `symlinksAbove` lets it, none unless given.
async function verified(method, tarball, symlinksAbove = 0) {
  const bytes = await tarball
  try {
    unpack(await decompress(bytes, 'gzip'), { symlinksAbove })
  } catch (error) {
    if (error instanceof ArchiveError) throw new Error(`${method}: integrity mismatch: no tree: ${error.message}`, { cause: error })
    throw error
  }
  return bytes
}

// `files` moved under the directory `dir`.
export const under = (dir, files) => Object.fromEntries(Object.entries(files).map(([path, text]) => [`${dir}/${path}`, text]))

// A Vfs holding `files` as fakeClient serves them.
export const vfsOf = (files) => {
  const vfs = new Vfs()
  for (const [path, value] of Object.entries(files)) {
    vfs.mkdir(posix.dirname(`/${path}`), { recursive: true })
    if (typeof value === 'string') vfs.writeFile(`/${path}`, value)
    else if (value !== undefined) vfs.symlink(value.symlink, `/${path}`)
  }
  return vfs
}

// `tags` maps each tag to the commit it names. `history` maps each branch to the commits in its history, the first
// its head (main's is HEAD, wherever it is listed); without it, every commit is in main's history, as of a repo's own.
// One in no branch's history, nor at a tag, GitHub's compare finds `diverged`, as it finds a fork's. `visibility` maps
// a repo to its visibility (`public` by default), 404, or the fields to answer with in its place.
export const fakeClient = (files, { tags = {}, history, visibility = {} } = {}) => {
  const calls = []
  const branches = history ?? { main: [] }
  const headOf = (branch) => (branch === 'main' ? HEAD : branches[branch][0])
  return {
    calls,
    async compareCommits({ repo, base, head }) {
      calls.push(['compareCommits', repo, base, head])
      if (base === headOf(head)) return { status: 'identical' }
      return { status: history === undefined || branches[head]?.includes(base) ? 'ahead' : 'diverged' }
    },
    async listRepoTags({ repo }) {
      calls.push(['listRepoTags', repo])
      return Object.entries(tags).map(([tag, oid]) => ({ tag, oid }))
    },
    async listRepoBranches({ repo }) {
      calls.push(['listRepoBranches', repo])
      return Object.keys(branches).map((branch) => ({ branch, oid: headOf(branch) }))
    },
    // A repo neither renamed nor transferred.
    async getRepo({ repo }) {
      calls.push(['getRepo', repo])
      const shown = visibility[repo] ?? 'public'
      if (shown === 404) throw new HttpError(404, `GET /repos/${repo} 404`)
      return { full_name: repo, ...(typeof shown === 'string' ? { visibility: shown, private: shown !== 'public' } : shown) }
    },
    // A branch the repo hasn't is a 404, as GitHub's ref of it is.
    async getRepoHead({ repo, branch = 'main' }) {
      calls.push(['getRepoHead', repo, branch === 'main' ? undefined : branch])
      if (!Object.hasOwn(branches, branch)) throw new HttpError(404, `GET git/ref/heads/${branch} 404: {"message":"Not Found"}`)
      return { branch, oid: headOf(branch) }
    },
    async getRepoTag({ repo, tag }) {
      calls.push(['getRepoTag', repo, tag])
      if (!Object.hasOwn(tags, tag)) throw new Error(`getRepoTag: ${repo} has no tag ${tag}`)
      return { tag, oid: tags[tag] }
    },
    async listRepoDir({ repo, sha, directory }) {
      calls.push(['listRepoDir', repo, sha, directory])
      const prefix = directory === undefined ? '' : `${directory}/`
      const names = Object.keys(files).filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length))
      // As upstream refuses a path that is no directory in git (a symlink, or under one).
      if (names.length === 0) throw new Error(`listRepoDir: ${repo}@${sha} has no directory at ${directory}`)
      // With the modes git gives a directory, a file and a symlink.
      return names.map((name) => (name.includes('/')
        ? { path: name.split('/')[0], mode: '040000', type: 'tree', sha: `tree:${prefix}${name.split('/')[0]}` }
        : { path: name, mode: files[`${prefix}${name}`]?.symlink === undefined ? '100644' : '120000', type: 'blob' }))
    },
    async getRepoTreeId({ repo, sha, directory }) {
      calls.push(['getRepoTreeId', repo, sha, directory])
      if (!Object.keys(files).some((f) => f.startsWith(`${directory}/`))) throw new Error(`getRepoTreeId: ${repo}@${sha} has no directory at ${directory}`)
      return `tree:${directory}`
    },
    // The id of the commit's own tree, as getRepoTreeId names trees: the root's, `tree:`.
    async getCommitTree({ repo, sha }) {
      calls.push(['getCommitTree', repo, sha])
      return 'tree:'
    },
    async getRepoTreeTarball({ repo, tree, symlinksAbove }) {
      calls.push(['getRepoTreeTarball', repo, tree])
      return verified('getRepoTreeTarball', tarballOf(files, tree.slice('tree:'.length)), symlinksAbove)
    },
    async getRepoTarball({ repo, sha, symlinksAbove }) {
      calls.push(['getRepoTarball', repo, sha])
      return verified('getRepoTarball', tarballOf(files), symlinksAbove)
    },
  }
}

// A module for `node --import` that hides the optional minimatch from what the process loads, as
// where it isn't installed.
export const HIDE_MINIMATCH = [
  "import { registerHooks } from 'node:module'",
  'registerHooks({ resolve(specifier, context, next) {',
  "  if (/^minimatch(\\/|$)/u.test(specifier)) throw Object.assign(new Error(`Cannot find module '${specifier}'`), { code: 'MODULE_NOT_FOUND' })",
  '  return next(specifier, context)',
  '} })',
].join('\n')
