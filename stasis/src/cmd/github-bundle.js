import { hash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { relative, resolve } from 'node:path'

import { BUNDLE_FILE, CONFIG_FILE, LOCK_FILE, bundleFileOf } from '@exodus/stasis-core/util'
import { createClient } from '@preventive/upstream/github.js'
import { askedPublic, buildGitHubBundle, stampPrivateRepos } from '../vfs-bundle/github.js'
import { debugTimed, heldToLockfile } from './bundle.js'
import { githubToken, withNpmToken } from './tokens.js'
import { bundleFileBytes, bundleFormat, summarize, unpackedSummary, writeFile, writeOutput } from './output.js'

// The longest file name ext4, APFS and NTFS take: 255 bytes, or characters, ours being ASCII.
const NAME_MAX = 255
const portable = (s) => s.replaceAll(/[^\w.-]/gu, '_')

// A valid `github` leaves a directory `room` for 91 at least, 89 for a lockfile.
export function githubBundleFile({ github, directory, commit }, suffix = BUNDLE_FILE) {
  const repo = portable(github.replace('/', '-'))
  const tail = `.${portable(commit.slice(0, 7))}.${suffix}`
  if (!directory) return `${repo}${tail}`
  const room = NAME_MAX - `${repo}.${tail}`.length
  let dir = portable(directory.replaceAll('/', '-'))
  if (dir.length > room) dir = `${dir.slice(0, room - 9)}_${hash('sha256', directory).slice(0, 8)}`
  return `${repo}.${dir}${tail}`
}

// Run `stasis github-bundle` (doc/github-bundle.md). Of `env`, only GITHUB_TOKEN and EXODUS_STASIS_LOCK are read.
export async function githubBundleCommand({ cwd = process.cwd(), env = process.env, home, output, format: asked, lockfile, lockfileOnly = false, brotliQuality, client, ...options } = {}) {
  // The flags', before the build; then the repo's stasis.config.json's too, as `stasis bundle` takes its root's.
  bundleFormat('githubBundleCommand: ', { lockfileOnly, lockfile, output, brotliQuality, format: asked })
  const locks = lockfile !== undefined || lockfileOnly
  // The local lockfile's mode is the environment's alone: a repo's `lock: frozen` pins its own stasis.lock.json.
  const mode = env.EXODUS_STASIS_LOCK || 'frozen'
  if (locks && (mode === 'ignore' || mode === 'none')) throw new Error(`githubBundleCommand: ${lockfile === undefined ? '--lockfile-only' : '--lockfile'}: lock = ${mode} writes no lockfile`)
  const lockAt = (tree) => lockfile ?? githubBundleFile({ github: options.github, ...tree }, LOCK_FILE)
  // What is written takes the repo's private stamp: the bundle, else --lockfile-only's lockfile, but for one there,
  // frozen, left as it is, which leaves nothing to stamp.
  const stamps = (present) => !(lockfileOnly && present && mode === 'frozen')
  client ??= createClient({ token: githubToken({ env, home }) })
  // Whether GitHub shows the repo public, asked once the tree is fetched, its checks passed: answered while it builds.
  let pending
  const fetched = (tree) => {
    if (stamps(existsSync(resolve(cwd, lockAt(tree))))) pending = askedPublic(client, options.github)
  }
  // buildGitHubBundle reads only whether a lockfile is asked for, refusing one but of a JS, Solidity or Rust bundle; it
  // writes none.
  const built = await withNpmToken(home, () => buildGitHubBundle({ ...options, lockfile: locks ? lockfile ?? LOCK_FILE : undefined, lock: env.EXODUS_STASIS_LOCK || undefined, client }, { fetched }))
  const { directory, bundle } = built
  const { format: configured, bundleFile } = built.configured ?? {}
  const format = lockfileOnly ? undefined : bundleFormat('githubBundleCommand: ', { format: asked, configured, configuredBy: `the repo's ${CONFIG_FILE} format`, output, brotliQuality, bundleFile })
  const named = (suffix) => githubBundleFile({ github: options.github, directory, commit: bundle.repo.commit }, suffix)
  const lockTarget = lockAt({ commit: bundle.repo.commit, directory })
  const lockAbs = resolve(cwd, lockTarget)
  const label = relative(resolve(cwd), lockAbs)
  const present = existsSync(lockAbs)
  if (present && locks && built.writeOnly) throw new Error(`githubBundleCommand: ${label} is there, and no lockfile is read for a Solidity or Rust build: remove it to write it anew`)
  // Before the lockfile is read: it takes the bundle's repo.
  if (stamps(present)) await stampPrivateRepos(client, bundle, pending)
  // Before anything is written: the build, and the lockfile it writes, take what the one there alone attests.
  const held = present && heldToLockfile(() => built.lockfile, lockAbs, label, mode, { bundle, accounts: built.accounts, repo: bundle.repo }) !== undefined
  const writes = locks && !(present && mode === 'frozen')
  // Built before anything is written, as `stasis bundle` builds it.
  const lockData = writes ? built.lockfile.serialize() : undefined
  let dest
  if (!lockfileOnly) dest = await debugTimed('Wrote the bundle', async () => writeOutput(cwd, output ?? named(bundleFileOf(format)), await bundleFileBytes(bundle, format, { brotliQuality })))
  // Serialized under --lockfile-only too, where it writes one: never write a lockfile of a bundle that couldn't be written.
  else if (writes) bundle.serializedBytes()
  if (lockData !== undefined) writeFile(lockAbs, lockData)
  const from = `${options.github}@${bundle.repo.commit}${directory ? `/${directory}` : ''}`
  console.warn(unpackedSummary(built.stats))
  summarize(bundle.sources.size, bundle.modules, from, { held: held ? label : undefined, dest, locked: writes ? lockTarget : undefined })
}
