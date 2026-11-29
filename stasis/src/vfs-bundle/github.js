import { posix } from 'node:path'

import { isValidRepoField } from '@exodus/stasis-core/bundle'
import { CONFIG_FILE, dependencyEcosystem, memoized, moduleInfo, posixPathEscapes } from '@exodus/stasis-core/util'
import { decompress } from '@preventive/archive/compression.js'
import { ArchiveError, unpack } from '@preventive/archive/tar.js'
import { HttpError, createClient } from '@preventive/upstream/github.js'
import { vfsFromEntries } from '@preventive/vfs'
import { buildVfsBundle, configuredLockfiles, debugTimed, prismaClientsOf, readConfigFile } from '../cmd/bundle.js'
import { bundleFormat } from '../cmd/output.js'
import { ancestors } from '../loaders/paths.js'
import { checkAhead, defaultEntries, entryPattern, expandEntries } from './entries.js'
import { checkNonEmpty, checkTree, detectPackageManager, listsFile, lockfilesListed, lockfilesManagers, noLockfile, packageManagerOf, vfsHost } from './tree.js'

// As upstream's tree verification bounds a tarball's unpacked size.
const MAX_TAR_BYTES = 2 ** 30
// Upstream's verification refuses anything else from GitHub.
const TREE_TYPES = new Set(['file', 'directory', 'symlink'])
// A lockfile's reference to `..` or under it (conservatively: any importer's).
const LOCKFILE_ESCAPE = /(?:link:|file:|directory: |["'])\.\.(?![^/"'\s])/u
const TSCONFIG = /(?:^|\/)[jt]sconfig[^/]*\.json$/u

const resolvesOutside = (from, target) => target.startsWith('/') || posixPathEscapes(posix.join(posix.dirname(from), target))

// As a checkout under umask 022 makes them: git keeps only the executable bit, and GitHub's tar.umask is 0002.
const checkoutMode = ({ type, mode }) => (type === 'symlink' ? mode : type === 'directory' || mode & 0o100 ? 0o755 : 0o644)

// A symlink out of them is refused, or for a `subtree`, null: the whole repo resolves it.
async function treeEntries(tarball, where, { subtree = false } = {}) {
  const entries = []
  for (const entry of unpack(await decompress(tarball, 'gzip', { limit: MAX_TAR_BYTES }))) {
    const name = entry.name.slice(entry.name.indexOf('/') + 1)
    if (!TREE_TYPES.has(entry.type)) throw new Error(`${where}: unexpected ${entry.type} ${JSON.stringify(name)} in the tarball`)
    if (entry.name.includes('/')) entries.push({ ...entry, name, mode: checkoutMode(entry) })
  }
  const link = entries.find((entry) => entry.type === 'symlink' && resolvesOutside(entry.name, entry.linkname))
  if (link === undefined) return entries
  if (subtree) return null
  throw new Error(`${where}: symlink ${JSON.stringify(link.name)} points outside the repo`)
}

function refersAbove(entries, lockfile) {
  const text = (entry) => new TextDecoder().decode(entry.data)
  return entries.some((entry) => entry.type === 'file' && (entry.name === lockfile
    ? LOCKFILE_ESCAPE.test(text(entry))
    : TSCONFIG.test(entry.name) && text(entry).matchAll(/"(\.\.?\/[^"]*)"/gu).some(([, path]) => resolvesOutside(entry.name, path))))
}

// The repo's root (undefined) last.
const ancestorsOf = (directory) => [...ancestors(posix.dirname(directory)).filter((dir) => dir !== '.'), undefined]

// Checked as the Bundle checks them, before anything is fetched; a `path` as a `directory`, but for a pattern's `*`.
function checkRepo(name, { github, sha, tag, branch, directory, path }) {
  if (github === undefined) throw new Error(`${name}: github is required`)
  checkNonEmpty(name, { tag, branch })
  if (sha !== undefined && tag !== undefined) throw new Error(`${name}: sha and tag both name the commit: give one`)
  if (tag !== undefined && branch !== undefined) throw new Error(`${name}: tag and branch both name the commit: give one`)
  if (directory !== undefined && path !== undefined) throw new Error(`${name}: directory and path both name the directory: give one`)
  for (const [key, value] of Object.entries({ github, commit: sha, directory: directory || undefined })) {
    if (value !== undefined && !isValidRepoField(key, value)) throw new Error(`${name}: invalid ${key}: ${JSON.stringify(value)}`)
  }
  if (path && !isValidRepoField('directory', entryPattern(name, path) ? path.replace('*', '_') : path)) throw new Error(`${name}: invalid path: ${JSON.stringify(path)}`)
}

const SYMLINK = '120000'

// Null where one is no plain directory in git (a symlink, or under one); the root's failure is GitHub's.
async function listingsOf(list, dirs) {
  try {
    return await Promise.all(dirs.map(list))
  } catch {
    await list(undefined)
    return null
  }
}

async function splitPath(list, path, where) {
  const pattern = entryPattern(where, path)
  const matches = pattern?.matches ?? ((file) => file === posix.basename(path))
  const above = ancestorsOf(path)
  const listings = await listingsOf(list, above)
  const names = (listings?.[0] ?? []).filter((entry) => entry.type === 'blob' && entry.mode !== SYMLINK && matches(entry.path)).map((entry) => entry.path).toSorted()
  if (names.length === 0 && pattern) throw new Error(`${where}: ${JSON.stringify(path)} matches no file`)
  if (names.length === 0) return { directory: path }
  const files = names.every((file) => file.endsWith('.sol')) ? ['foundry.toml', 'soldeer.toml'] : ['package.json']
  const at = listings.findIndex((listing) => listing.some((entry) => files.includes(entry.path) && entry.type === 'blob'))
  const directory = at === -1 ? undefined : above[at]
  const paths = names.map((file) => posix.join(posix.dirname(path), file))
  return { directory, entries: directory === undefined ? paths : paths.map((file) => posix.relative(directory, file)) }
}

async function listedPackageManager(list, { directory, where }) {
  const listings = await listingsOf(list, directory ? [directory, ...ancestorsOf(directory)] : [undefined])
  if (listings === null) return { listed: undefined, configured: false }
  const configured = listsFile(listings[0], CONFIG_FILE)
  const listed = lockfilesListed(listings)
  if (listed.length === 0 && !configured) throw noLockfile(where, posix.resolve('/', directory || '.'))
  return { listed: listed.length === 1 ? listed[0] : undefined, configured }
}

async function subtreeEntries(client, list, { github, directory, packageManager, where }) {
  const pm = packageManagerOf('buildGitHubBundle', packageManager)
  const names = async (path) => (await list(path)).map((entry) => entry.path)
  let listing
  try {
    listing = await list(directory)
  } catch {
    return null // no plain directory in git (a symlink, or under one): the whole repo resolves it
  }
  if (!listsFile(listing, pm.lockfile)) return null
  const above = ancestorsOf(directory)
  const aboveNames = () => Promise.all(above.map(names))
  if (!(await pm.alone(listing.map((entry) => entry.path), aboveNames))) return null
  // Its tree id, as the listing above it holds it, held to that directory's own.
  const tree = (await list(above[0])).find((entry) => entry.path === posix.basename(directory) && entry.type === 'tree')?.sha
  if (tree === undefined) return null
  let files
  try {
    // Upstream refuses symlinks above the tarball's root (its top directory) unless told how far they may climb: to the repo's.
    files = await treeEntries(await client.getRepoTreeTarball({ repo: github, tree, symlinksAbove: directory.split('/').length - 1 }), where, { subtree: true })
  } catch (error) {
    if (error instanceof ArchiveError) return null // e.g. a symlink out of the subtree
    throw error
  }
  return files === null || refersAbove(files, pm.lockfile) ? null : files
}

// GitHub serves a commit pushed to any fork of a repo through the repo's name too, its tarball and trees alike: one
// given by its sha is held to the repo's own history, as `stasis validate` holds it (historyOf), that of the
// `branch` it is said to be of first. A tag's and a branch's head are the repo's own already.
async function assertOwnCommit(name, client, github, sha, branch) {
  const { ValidateError, followingMoves, historyOf } = await import('../validate.js')
  const repository = followingMoves(client, github)
  let ref
  try {
    ref = await historyOf(repository, sha, { branch })
  } catch (error) {
    if (error instanceof ValidateError) throw new Error(`${name}: ${error.message}`, { cause: error })
    throw error
  }
  if (ref === null) throw new Error(`${name}: ${sha} is in the history of no branch or tag of ${repository.name()}: give a commit of its own`)
}

// `own`: a given sha is held to the repo's history (assertOwnCommit), before anything else is fetched. Without
// one, the commit is the one `tag` names, else the head of `branch`, the default one where none is given.
async function repoTree(name, { github, sha, tag, branch, directory, path, client, packageManager, own = false }, options) {
  checkAhead(name, packageManager, options)
  checkRepo(name, { github, sha, tag, branch, directory, path })
  client ??= createClient({ token: null })
  if (own && sha !== undefined) await debugTimed('Held the commit to the repo\'s history', () => assertOwnCommit(name, client, github, sha, branch))
  sha ??= tag === undefined ? (await client.getRepoHead({ repo: github, branch })).oid : (await client.getRepoTag({ repo: github, tag })).oid
  const where = `${name}: ${github}@${sha}`
  const list = memoized((dir) => client.listRepoDir({ repo: github, sha, directory: dir }))
  if (path) {
    const split = await splitPath(list, path, where)
    directory = split.directory
    if (split.entries !== undefined) {
      options = { ...options, entries: [...split.entries, ...(options.entries ?? [])] }
      checkAhead(name, packageManager, options)
    }
  }
  const told = packageManager === undefined ? await listedPackageManager(list, { directory, where }) : { listed: packageManager }
  let found = told.listed
  // Unchecked where stasis.config.json may name the lockfiles in place of the one listed.
  const checked = packageManager ?? (told.configured ? undefined : found)
  if (checked !== packageManager) checkAhead(name, checked, options)
  const open = (files, at) => {
    const vfs = vfsFromEntries(files)
    return { vfs, host: vfsHost(vfs), cwd: posix.resolve('/', at) }
  }
  const whole = async () => open(await treeEntries(await client.getRepoTarball({ repo: github, sha }), where), directory ?? '.')
  let subtree = directory && found !== undefined ? await subtreeEntries(client, list, { github, directory, packageManager: found, where }) : null
  let opened = subtree === null ? await whole() : open(subtree, '.')
  // Lockfiles it names may climb out of the directory: the whole repo, which holds the same config there.
  const lockfiles = configuredLockfiles(where, opened.cwd, opened.host)
  if (lockfiles !== undefined && subtree !== null) {
    subtree = null
    opened = await whole()
  }
  options = { ...options, entries: expandEntries(where, opened.host, opened.cwd, options.entries) }
  if (lockfiles === undefined && packageManager === undefined) {
    found = detectPackageManager(where, opened.host, opened.cwd, { os: options.os })
    if (found !== checked) checkAhead(name, found, options)
  }
  // With lockfiles, none detected: a package manager given is the build's to refuse.
  const packageManagers = lockfiles === undefined || packageManager !== undefined ? [found] : lockfilesManagers(where, lockfiles)
  return { ...opened, client, subtree, sha, where, packageManager: lockfiles === undefined ? found : packageManager, packageManagers, directory, entries: options.entries }
}

// Nothing is read from disk: the tree comes from GitHub or setCacheDir's cache, held to its git tree id.
export async function buildGitHubBundle({ github, sha, tag, branch, directory, path, client, packageManager, ...options } = {}) {
  checkTree('buildGitHubBundle', options)
  const tree = await debugTimed('Fetched the repo', () => repoTree('buildGitHubBundle', { github, sha, tag, branch, directory, path, client, packageManager, own: true }, options))
  let { entries } = tree
  if (entries === undefined) {
    const suggested = defaultEntries('buildGitHubBundle', tree.host, tree.cwd, tree.packageManagers, options)
    entries = suggested.entries
    if (entries.length === 0) throw new Error(`${tree.where}: no entries given, and ${tree.directory || 'the repo root'} ${suggested.none}`)
  }
  const repo = { github, commit: tree.sha }
  const built = await buildVfsBundle({ ...options, entries, packageManager: tree.packageManager, vfs: tree.vfs, cwd: tree.cwd, innermostRoot: true, repo, client: tree.client })
  // The Vfs is the repo's tree, or the subtree at `directory`: a layout known, so its root is `''`.
  const at = posix.join(tree.subtree ? tree.directory : '.', posix.relative('/', built.root)).replace(/^\.$/u, '')
  built.bundle.repo = { ...repo, ...(isValidRepoField('directory', at) && { directory: at }) }
  // Onto buildVfsBundle's own, not a copy, which would read its lockfile, built only when read.
  built.directory = tree.directory
  // What its root's stasis.config.json says of its bundle's format, as `stasis bundle` reads its root's (bundleFormat).
  const { format, bundleFile } = readConfigFile('buildGitHubBundle', built.root, tree.host) ?? {}
  built.configured = { format, bundleFile }
  // The format the command writes it in, given no --format or --output (bundleFormat's of `configured`): the build
  // refused a `format` but br or tgz.
  built.format = bundleFormat('buildGitHubBundle: ', { configured: format, configuredBy: `the repo's ${CONFIG_FILE} format`, bundleFile })
  // The lockfile records the repo too, as the bundle does: a GitHub build's alone does.
  const { get } = Object.getOwnPropertyDescriptor(built, 'lockfile')
  Object.defineProperty(built, 'lockfile', {
    get() {
      const lockfile = get.call(this)
      if (lockfile !== undefined) lockfile.repo = built.bundle.repo
      return lockfile
    },
  })
  return built
}

export async function repoPrismaClients({ github, sha, directory, client }) {
  const tree = await repoTree('repoPrismaClients', { github, sha, directory: directory || undefined, client }, {})
  const outputs = await prismaClientsOf({ vfs: tree.vfs, cwd: tree.cwd, packageManager: tree.packageManager, client })
  const from = (path) => posix.relative(tree.cwd, path)
  return outputs.map((output) => ({ ...output, dir: from(output.dir), schema: from(output.schema) })).filter(({ dir }) => !posixPathEscapes(dir))
}

export async function suggestedRepoEntries(repo, resolution) {
  const tree = await repoTree('suggestedEntries', repo, resolution)
  return tree.entries ?? defaultEntries('suggestedEntries', tree.host, tree.cwd, tree.packageManagers, resolution).entries
}

// By `visibility`, else `private` (an older GitHub Enterprise Server). A 404 is not public: GitHub shows a public repo to
// anyone. Undefined where GitHub doesn't answer.
async function isPublicRepo(client, github) {
  let info
  try {
    info = await client.getRepo({ repo: github, followRedirect: true })
  } catch (error) {
    return error instanceof HttpError && error.status === 404 ? false : undefined
  }
  if (typeof info?.visibility === 'string') return info.visibility === 'public'
  return typeof info?.private === 'boolean' ? !info.private : undefined
}

// The bundle's repo and its GitHub repo dependencies'. One GitHub doesn't answer for is left unstamped: a stamp
// outlives every merge.
export async function stampPrivateRepos(client, bundle) {
  const deps = [...bundle.modules].filter(([dir, { ecosystem }]) => dependencyEcosystem(dir, ecosystem) === 'github')
  const names = new Map()
  for (const repo of [bundle.repo, ...deps.map(([, record]) => record.repo)]) {
    if (repo?.github !== undefined && repo.private !== true && !names.has(repo.github.toLowerCase())) names.set(repo.github.toLowerCase(), repo.github)
  }
  const answers = new Map(await Promise.all([...names].map(async ([key, name]) => [key, await isPublicRepo(client, name)])))
  for (const [key, name] of names) if (answers.get(key) === undefined) console.warn(`${name}: GitHub doesn't say whether it is public; not stamped private`)
  const stamped = (repo) => (answers.get(repo?.github?.toLowerCase()) === false ? Object.freeze({ ...repo, private: true }) : repo)
  bundle.repo = stamped(bundle.repo)
  for (const [dir, record] of deps) {
    const repo = stamped(record.repo)
    if (repo !== record.repo) bundle.modules.set(dir, moduleInfo({ ...record, repo }))
  }
}
