import { posix } from 'node:path'

import { isValidRepoField } from '@exodus/stasis-core/bundle'
import { CONFIG_FILE, ROOT_FILES, dependencyEcosystem, memoized, moduleInfo, posixPathEscapes } from '@exodus/stasis-core/util'
import { decompress } from '@preventive/archive/compression.js'
import { ArchiveError, unpack } from '@preventive/archive/tar.js'
import { HttpError, createClient } from '@preventive/upstream/github.js'
import { vfsFromEntries } from '@preventive/vfs'
import { buildVfsBundle, configuredLockfiles, debugTimed, prismaClientsOf, readConfigFile } from '../cmd/bundle.js'
import { bundleFormat } from '../cmd/output.js'
import { ancestors } from '../loaders/paths.js'
import { MAX_TAR_BYTES } from '../parse.js'
import { checkAhead, defaultEntries, entriesOf, entriesTrees, entryPattern, expandEntries } from './entries.js'
import { checkNonEmpty, checkTree, detectPackageManager, forEntries, listsFile, lockfilesListed, lockfilesManagers, noLockfile, packageManagerOf, vfsHost } from './tree.js'

// As upstream's tree verification bounds a tarball's unpacked size.
// Upstream's verification refuses anything else from GitHub.
const TREE_TYPES = new Set(['file', 'directory', 'symlink'])
const LOCKFILE_ESCAPE = /(?:link:|file:|directory: |["'])\.\.(?![^/"'\s])/u
const TSCONFIG = /(?:^|\/)[jt]sconfig[^/]*\.json$/u
// A source's quoted path up out of its directory, as an import or include names one (`'../x'`, PHP's `__DIR__ . '/../x'`).
const SOURCE = /\.(?:[cm]?[jt]sx?|sol|rs|php|sh|bash)$/u
const CLIMBING = /(["'`])\/?((?:\.\.?\/)*\.\.\/[^"'`\n]*)\1/gu

const resolvesOutside = (from, target) => target.startsWith('/') || posixPathEscapes(posix.join(posix.dirname(from), target))

// As a checkout under umask 022 makes them: git keeps only the executable bit, and GitHub's tar.umask is 0002.
const checkoutMode = ({ type, mode }) => (type === 'symlink' ? mode : type === 'directory' || mode & 0o100 ? 0o755 : 0o644)

// For a `subtree`, a symlink out of it gives null: the whole repo resolves it.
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
    : (TSCONFIG.test(entry.name) && text(entry).matchAll(/"(\.\.?\/[^"]*)"/gu).some(([, path]) => resolvesOutside(entry.name, path)))
      || (SOURCE.test(entry.name) && text(entry).matchAll(CLIMBING).some(([, , path]) => resolvesOutside(entry.name, path)))))
}

const ancestorsOf = (directory) => [...ancestors(posix.dirname(directory)).filter((dir) => dir !== '.'), undefined]

// As the Bundle checks them, before anything is fetched.
function checkRepo(name, { github, sha, tag, branch, directory, path }) {
  if (github === undefined) throw new Error(`${name}: github is required`)
  checkNonEmpty(name, { tag, branch })
  if (sha !== undefined && tag !== undefined) throw new Error(`${name}: sha and tag both name the commit: give one`)
  if (tag !== undefined && branch !== undefined) throw new Error(`${name}: tag and branch both name the commit: give one`)
  if (directory !== undefined && path !== undefined) throw new Error(`${name}: directory and path both name the directory: give one`)
  for (const [key, value] of Object.entries({ github, commit: sha, directory: directory || undefined })) {
    if (value !== undefined && !isValidRepoField(key, value)) throw new Error(`${name}: invalid ${key}: ${JSON.stringify(value)}`)
  }
  // A file's name may hold what git allows (`app/[id]/page.js`): only its directory, once split off, becomes `repo.directory`.
  if (path) {
    if (typeof path !== 'string' || path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) throw new Error(`${name}: invalid path: ${JSON.stringify(path)}`)
    entryPattern(name, path)
  }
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

// What marks an entry's project, nearest first, else a package.json: a Solidity entry's is a Foundry project's, else a
// Hardhat one's; a Rust entry's is its Cargo workspace's root, where Cargo.lock and vendor/ are.
const PROJECT_FILES = [['.sol', ['foundry.toml', 'soldeer.toml'], ['package.json']], ['.rs', ['Cargo.lock']]]

async function splitPath(list, path, where) {
  const pattern = entryPattern(where, path)
  const matches = pattern?.matches ?? ((file) => file === posix.basename(path))
  const above = ancestorsOf(path)
  const listings = await listingsOf(list, above)
  const names = (listings?.[0] ?? []).filter((entry) => entry.type === 'blob' && entry.mode !== SYMLINK && matches(entry.path)).map((entry) => entry.path).toSorted()
  if (names.length === 0 && pattern) throw new Error(`${where}: ${JSON.stringify(path)} matches no file`)
  if (names.length === 0) return { directory: path }
  const marks = PROJECT_FILES.find(([ext]) => names.every((file) => file.endsWith(ext)))?.slice(1) ?? [['package.json']]
  const at = marks.map((files) => listings.findIndex((listing) => listing.some((entry) => files.includes(entry.path) && entry.type === 'blob'))).find((i) => i !== -1) ?? -1
  const directory = at === -1 ? undefined : above[at]
  const paths = names.map((file) => posix.join(posix.dirname(path), file))
  return { directory, entries: directory === undefined ? paths : paths.map((file) => posix.relative(directory, file)) }
}

async function listedPackageManager(list, { directory, entries, where }) {
  const listings = await listingsOf(list, directory ? [directory, ...ancestorsOf(directory)] : [undefined])
  if (listings === null) return { listed: undefined, configured: false }
  const configured = listsFile(listings[0], CONFIG_FILE)
  const listed = lockfilesListed(listings)
  // An entry below the directory, or a link maybe there, may be installed by a lockfile below it too, which no listing shows.
  const linked = (entry) => listings[0].some((item) => item.path === entry && item.mode === SYMLINK)
  const below = entries?.some((entry) => !posixPathEscapes(entry) && (posix.normalize(entry).includes('/') || linked(posix.normalize(entry))))
  if (listed.length === 0 && !configured && !below) throw noLockfile(where, posix.resolve('/', directory || '.'))
  const taken = forEntries(listed, () => entries)
  return { listed: taken.length === 1 ? taken[0] : undefined, configured }
}

// The directory's own files, at their place in the repo, where its build reads nothing above it; else null, for the
// whole repo. Mounted at the directory, not at `/`, so a path up out of it is missing rather than one of its own.
async function subtreeEntries(client, list, { github, directory, packageManager, entries, where }) {
  const pm = packageManagerOf('buildGitHubBundle', packageManager)
  if (entries?.some((entry) => typeof entry !== 'string' || posixPathEscapes(entry))) return null
  let listing
  try {
    listing = await list(directory)
  } catch {
    return null // no plain directory in git (a symlink, or under one): the whole repo resolves it
  }
  if (!listsFile(listing, pm.lockfile)) return null
  const above = ancestorsOf(directory)
  const aboveNames = await Promise.all(above.map(async (path) => (await list(path)).map((entry) => entry.path)))
  // A stasis.config.json, stasis.lock.json or bundle above may be the build's root: its config, the lockfile it is held to.
  if (aboveNames.some((names) => names.some((name) => ROOT_FILES.includes(name)))) return null
  if (!(await pm.alone(listing.map((entry) => entry.path), async () => aboveNames))) return null
  const tree = (await list(above[0])).find((entry) => entry.path === posix.basename(directory) && entry.type === 'tree')?.sha
  if (tree === undefined) return null
  let files
  try {
    // Upstream refuses symlinks above the tarball's root (its top directory) unless told how far they may climb: to the repo's.
    files = await treeEntries(await client.getRepoTreeTarball({ repo: github, tree, symlinksAbove: directory.split('/').length - 1 }), where, { subtree: true })
  } catch (error) {
    if (error instanceof ArchiveError) return null
    throw error
  }
  return files === null || refersAbove(files, pm.lockfile) ? null : files.map((entry) => ({ ...entry, name: posix.join(directory, entry.name) }))
}

// GitHub serves a commit pushed to any fork through the repo's name too, so a sha is held to the repo's own history
// (as `stasis validate` holds it), its `branch`'s first. A tag's and a branch's head are the repo's own already.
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

// A lone entry with no extension, within the directory, which may be a directory holding a stasis.config.json.
function loneDirectory(entries) {
  if (!Array.isArray(entries) || entries.length !== 1 || typeof entries[0] !== 'string' || entries[0].includes('*')) return undefined
  const dir = posix.normalize(entries[0]).replace(/\/+$/u, '')
  return posix.extname(dir) !== '' || dir === '.' || posixPathEscapes(dir) ? undefined : dir
}

async function repoTree(name, { github, sha, tag, branch, directory, path, client, packageManager, own = false }, options) {
  // Refused as an entry (a Solidity directory) only once it is no such directory, unless refused whatever the entries.
  const lone = loneDirectory(options.entries)
  let refused
  try {
    checkAhead(name, packageManager, options)
  } catch (error) {
    if (lone === undefined) throw error
    try {
      checkAhead(name, packageManager, { ...options, entries: undefined })
    } catch {
      throw error
    }
    refused = error
  }
  checkRepo(name, { github, sha, tag, branch, directory, path })
  client ??= createClient({ token: null })
  if (own && sha !== undefined) await debugTimed('Held the commit to the repo\'s history', () => assertOwnCommit(name, client, github, sha, branch))
  sha ??= tag === undefined ? (await client.getRepoHead({ repo: github, branch })).oid : (await client.getRepoTag({ repo: github, tag })).oid
  const where = `${name}: ${github}@${sha}`
  const list = memoized((dir) => client.listRepoDir({ repo: github, sha, directory: dir }))
  if (path) {
    const split = await splitPath(list, path, where)
    directory = split.directory
    if (directory !== undefined && !isValidRepoField('directory', directory)) throw new Error(`${name}: invalid path: ${JSON.stringify(path)}: its directory ${JSON.stringify(directory)} is no repo directory`)
    if (split.entries !== undefined) {
      options = { ...options, entries: [...split.entries, ...(options.entries ?? [])] }
      checkAhead(name, packageManager, options)
    }
  }
  // As owner/name/path names it: the directory to bundle, the config's entries its own.
  const named = lone !== undefined && options.entries.length === 1 ? posix.join(directory ?? '', lone) : undefined
  if (named !== undefined && isValidRepoField('directory', named) && listsFile((await listingsOf(list, [named]))?.[0] ?? [], CONFIG_FILE)) {
    directory = named
    options = { ...options, entries: undefined }
  } else if (refused !== undefined) {
    throw refused
  }
  const told = packageManager === undefined ? await listedPackageManager(list, { directory, entries: options.entries, where }) : { listed: packageManager }
  let found = told.listed
  // Unchecked where stasis.config.json may name the lockfiles in place of the one listed.
  const checked = packageManager ?? (told.configured ? undefined : found)
  if (checked !== packageManager) checkAhead(name, checked, options)
  const open = (files, at) => {
    const vfs = vfsFromEntries(files)
    return { vfs, host: vfsHost(vfs), cwd: posix.resolve('/', at) }
  }
  const whole = async () => open(await treeEntries(await client.getRepoTarball({ repo: github, sha }), where), directory ?? '.')
  const subtree = directory && found !== undefined ? await subtreeEntries(client, list, { github, directory, packageManager: found, entries: options.entries, where }) : null
  let opened = subtree === null ? await whole() : open(subtree, directory)
  // Lockfiles it names may climb out of the directory: the whole repo, which holds the same config there.
  const lockfiles = configuredLockfiles(where, opened.cwd, opened.host)
  if (lockfiles !== undefined && subtree !== null) opened = await whole()
  options = { ...options, entries: expandEntries(where, opened.host, opened.cwd, options.entries) }
  // Where no lockfile installs the directory, those installing its entries: the build's to lay out.
  const trees = lockfiles === undefined && packageManager === undefined ? entriesTrees(name, opened.host, opened.cwd, options, where) : undefined
  if (lockfiles === undefined && packageManager === undefined && trees === undefined) {
    found = detectPackageManager(where, opened.host, opened.cwd, { os: options.os, entriesOf: () => entriesOf(name, opened.host, opened.cwd, options) })
    if (found !== checked) checkAhead(name, found, options)
  }
  const detected = lockfiles === undefined && trees === undefined
  // With lockfiles, none detected: a package manager given is the build's to refuse.
  const packageManagers = trees?.map((tree) => tree.packageManager) ?? (lockfiles === undefined || packageManager !== undefined ? [found] : lockfilesManagers(where, lockfiles))
  return { ...opened, client, sha, where, packageManager: detected ? found : packageManager, packageManagers, directory, entries: options.entries }
}

// Nothing is read from disk: the tree comes from GitHub or setCacheDir's cache, held to its git tree id. `fetched`
// is told the `commit` and `directory` once the tree is fetched, its checks passed, before it is built.
export async function buildGitHubBundle({ github, sha, tag, branch, directory, path, client, packageManager, ...options } = {}, { fetched } = {}) {
  checkTree('buildGitHubBundle', options)
  const tree = await debugTimed('Fetched the repo', () => repoTree('buildGitHubBundle', { github, sha, tag, branch, directory, path, client, packageManager, own: true }, options))
  fetched?.({ commit: tree.sha, directory: tree.directory })
  const suggested = tree.entries === undefined ? defaultEntries('buildGitHubBundle', tree.host, tree.cwd, tree.packageManagers, options) : null
  if (suggested?.entries.length === 0) throw new Error(`${tree.where}: no entries given, and ${tree.directory || 'the repo root'} ${suggested.none}`)
  const entries = tree.entries ?? suggested.entries
  const repo = { github, commit: tree.sha }
  const built = await buildVfsBundle({ ...options, ...suggested?.options, entries, packageManager: tree.packageManager, vfs: tree.vfs, cwd: tree.cwd, innermostRoot: true, repo, client: tree.client })
  const at = posix.relative('/', built.root)
  built.bundle.repo = { ...repo, ...(isValidRepoField('directory', at) && { directory: at }) }
  // Onto buildVfsBundle's own, not a copy, which would read its lockfile, built only when read.
  built.directory = tree.directory
  // As `stasis bundle` reads its root's stasis.config.json (bundleFormat).
  const { format, bundleFile } = readConfigFile('buildGitHubBundle', built.root, tree.host) ?? {}
  built.configured = { format, bundleFile }
  // As the command writes it given no --format or --output; the build already refused a `format` but br or tgz.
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

// `private` for an older GitHub Enterprise Server. A 404 is not public: GitHub shows a public repo to anyone.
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

// Asked ahead of stampPrivateRepos, which takes these answers in place of asking again.
export const askedPublic = (client, ...names) => new Map(names.map((name) => [name.toLowerCase(), isPublicRepo(client, name)]))

// One GitHub doesn't answer for is left unstamped: a stamp outlives every merge.
export async function stampPrivateRepos(client, bundle, asked = new Map()) {
  const deps = [...bundle.modules].filter(([dir, { ecosystem }]) => dependencyEcosystem(dir, ecosystem) === 'github')
  const names = new Map()
  for (const repo of [bundle.repo, ...deps.map(([, record]) => record.repo)]) {
    if (repo?.github !== undefined && repo.private !== true && !names.has(repo.github.toLowerCase())) names.set(repo.github.toLowerCase(), repo.github)
  }
  const answers = new Map(await Promise.all([...names].map(async ([key, name]) => [key, await (asked.get(key) ?? isPublicRepo(client, name))])))
  for (const [key, name] of names) if (answers.get(key) === undefined) console.warn(`${name}: GitHub doesn't say whether it is public; not stamped private`)
  const stamped = (repo) => (answers.get(repo?.github?.toLowerCase()) === false ? Object.freeze({ ...repo, private: true }) : repo)
  bundle.repo = stamped(bundle.repo)
  for (const [dir, record] of deps) {
    const repo = stamped(record.repo)
    if (repo !== record.repo) bundle.modules.set(dir, moduleInfo({ ...record, repo }))
  }
}
