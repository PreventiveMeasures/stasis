/**
 * Validates a bundle, a `stasis.lock.json` or a `.stasis.tgz`: its own code against its repository at the commit it
 * was built from, and each dependency as published, held to its lockfile. See doc/validate.md.
 *
 * ```js
 * import { createClient } from '@preventive/upstream/github.js'
 * import { exitCodeOf, printValidationReport, validate } from '@exodus/stasis/validate'
 *
 * const client = createClient({ token: process.env.GITHUB_TOKEN ?? null })
 * const report = await validate('stasis.code.br', { client })
 * printValidationReport(report)
 * process.exitCode = exitCodeOf(report)
 * ```
 *
 * @module @exodus/stasis/validate
 */

import type { Client, RepoDirEntry } from '@preventive/upstream/github.js'

/** For a custom `fetch` to throw: `fetchFailure` reads its status. */
export { HttpError } from '@preventive/upstream/npm.js'

/**
 * Validates `file` as `stasis validate` does.
 *
 * @throws {ValidateError} Where the file can't be checked at all (no repository or commit, no lockfile).
 */
export function validate(file: string, options?: ValidateOptions): Promise<BundleValidation>

export interface ValidateOptions {
  /** Reads the repository. */
  client?: RepositoryClient
  /** `owner/name`, in place of the `repo` the file records. */
  github?: string
  /** The commit, in place of the one the file records. */
  sha?: string
  /** The directory the file was built in, in place of the one it records. */
  directory?: string
  /** `false` skips own code (`--only-deps`). Default: `true`. */
  own?: boolean
  /** `true`: the repository's (the default); paths of lockfiles on disk; `false`: registries alone. */
  lockfile?: boolean | string[]
  fetch?: Fetch
  /** A `Date.now()` time after which nothing more is fetched; what's left is unverified. */
  deadline?: number
}

/**
 * Validates a plan against `repository` at `commit`, as `validate` does a file.
 *
 * @throws {ValidateError} With `strict`, where it can't be checked; without, the report says why instead.
 */
export function validateRepository(
  plan: ValidationPlan,
  where: { repository?: Repository | null; commit?: string; directory?: string },
  options?: ValidateRepositoryOptions,
): Promise<BundleValidation>

export interface ValidateRepositoryOptions {
  /** `false` skips own code. Default: `true`. */
  own?: boolean
  /** `true`: the repository's (the default); lockfiles as `lockedBy` takes them; `false`: registries alone. */
  lockfile?: boolean | Lockfile[]
  /** Reads own code from a listing of the commit's tree, by git blob id, in place of its bytes. */
  listTree?: (paths: string[]) => Promise<{ entries: RepoDirEntry[]; cut?: boolean }>
  /** `false` reports a missing repository, commit or lockfile rather than throwing. Default: `true`. */
  strict?: boolean
  fetch?: Fetch
  deadline?: number
  generated?: () => Promise<PrismaClientOutput[]>
  /** What is validated, as a `Lockfile` of `@exodus/stasis-core/lockfile`, held to the one the repository commits. */
  attested?: () => object
  client?: RepositoryClient
}

/** The exit code `stasis validate` gives a report: 0 valid, 1 invalid, 2 incomplete. */
export function exitCodeOf(report: BundleValidation, options?: { allowUnverified?: boolean }): 0 | 1 | 2

/** Prints the report as `stasis validate` does. */
export function printValidationReport(report: BundleValidation, options?: PrintOptions): void

export interface PrintOptions {
  /** Default: `process.stdout`. */
  out?: { write(chunk: string): unknown }
  /** Default: `process.stderr`. */
  err?: { write(chunk: string): unknown }
  /** Lists valid packages too. */
  showValid?: boolean
  /** Default: where each stream supports them. */
  colors?: boolean
}

/** At most this many problems and packages a report lists. */
export const MAX_TOLD: number

export interface BundleValidation {
  /** `Date.now()` when it finished. */
  validatedAt: number
  /** `incomplete`: nothing failed, but some files went unverified. */
  status: 'valid' | 'invalid' | 'incomplete'
  /** Where own code was read, or why it wasn't (an `OWN_REASONS` key of `@exodus/stasis/validate-notes`). */
  own: (RepositoryCommit & { checked: true; cut?: true }) | { checked: false; reason: string; patches?: number }
  /** The lockfiles dependencies were held to; null for none. */
  lockfiles: string[] | null
  counts: Record<
    | 'files' | 'own' | 'dependencies' | 'matched' | 'eol' | 'generated' | 'differs' | 'unexpected' | 'unverified'
    | 'skipped' | 'packages' | 'validPackages' | 'lockFailures' | 'misplaced',
    number
  >
  problems: Problem[]
  /** How many problems past `MAX_TOLD` were left out. */
  moreProblems: number
  packages: PackageReport[]
  /** The Prisma Clients the bundle's generated files are held to. */
  generated: GeneratedClient[]
  /** Why the Prisma Clients couldn't be generated. */
  generatedError?: string
  /** Why no lockfile was held to, with `strict: false`. */
  lockfileError?: ValidateErrorCode
  /** The `stasis.lock.json` the repository commits; `error`: what the bundle contradicts in it. */
  stasisLockfile?: { path: string; error?: string }
}

/** Where own code was read. */
export interface RepositoryCommit {
  /** `owner/name`. */
  repository: string
  /** The name it had, where GitHub says it moved. */
  movedFrom?: string
  commit: string
  /** The branch or tag whose history holds `commit`. */
  ref?: Ref
  directory: string
}

/** A file that fails; `reason` is a `FILE_REASONS` key of `@exodus/stasis/validate-notes`. */
export interface Problem {
  path: string
  kind: 'differs' | 'unexpected' | 'unverified'
  /** `own`, or the package as `ecosystem:name@version`. */
  of: string
  reason?: string
}

/** `reason` is a `PACKAGE_REASONS` key of `@exodus/stasis/validate-notes`; `noteOf` words it. */
export interface PackageReport {
  ecosystem: string
  name: string
  version: string
  files: number
  status: 'valid' | 'invalid' | 'unverified'
  reason?: string
  /** The copy's directory the reason is about. */
  at?: string
  /** The repository directory an npm:directory package is held to. */
  directory?: string
  /** `error` is a `PATCH_ERRORS` key of `@exodus/stasis/validate-notes`. */
  patch?: {
    hash?: string
    path?: string
    from?: 'repository' | 'local' | 'bundle'
    error?: string
    verified?: boolean
    applied?: boolean
    recorded?: true
  }
}

/** `files`: the bundle's files it generates, from the bundle's root. `pothos`: for Pothos's types, the version they're generated as. */
export interface GeneratedClient {
  output: string
  schema: string
  generator: string
  prisma: string
  pothos?: string
  files: string[]
}

export type ValidateErrorCode =
  | 'no-repository'
  | 'no-commit'
  | 'commit-not-in-history'
  | 'history-unread'
  | 'no-lockfile'
  | 'lockfile-ambiguous'
  | 'lockfile-unsupported'
  | 'lockfile-unreadable'

/** Thrown where a file can't be checked at all; `code` says why. */
export class ValidateError extends Error {
  constructor(code: ValidateErrorCode, message: string)
  code: ValidateErrorCode
}

/** A patch that can't be read, parsed or applied. */
export class PatchError extends Error {
  constructor(code: string)
  code: string
}

/** What `validateBundle` checks of a parsed bundle, or with `lockfile`, of a parsed `stasis.lock.json`. */
export function validationPlan(bundle: PlannedBundle, options?: { lockfile?: boolean }): ValidationPlan

/** A parsed bundle or lockfile, as `Bundle.parse` or `Lockfile.parse` of `@exodus/stasis-core` gives it. */
export interface PlannedBundle {
  modules: Map<string, PlannedModule>
  formats?: Map<string, string>
  entries?: Set<string>
}

export interface PlannedModule {
  name?: string
  version?: string
  ecosystem?: string
  directory?: string
  integrity?: string
  repo?: RecordedRepo
  patch?: { integrity: string; file?: string }
  files: Record<string, unknown>
}

export interface RecordedRepo {
  github: string
  directory?: string
  commit?: string
  /** GitHub said it isn't public. */
  private?: true
}

export interface ValidationPlan {
  files: number
  own: PlanFile[]
  packages: PlanPackage[]
  patches: Map<string, string>
  /** The bundle's entries, by path from its root. */
  entries: string[]
}

/** A bundle's file has its bytes; a lockfile's, their integrity. */
export type PlanFile = { path: string; dir: string; rel: string; format?: string } & (
  | { bytes(): Uint8Array }
  | { integrity: string }
)

/** One version of a package, by the directories of its copies. */
export interface PlanPackage {
  ecosystem: string
  name: string
  version: string
  files: PlanFile[]
  recorded: Map<string, string>
  integrities: Map<string, string>
  repos: Map<string, RecordedRepo>
  directories: Map<string, string>
}

/** The report for a plan and its own code, fetching each package meanwhile. */
export function validateBundle(
  plan: ValidationPlan,
  own: OwnCode | Promise<OwnCode>,
  options?: ValidateBundleOptions,
): Promise<BundleValidation>

/** The repository's files, from its root, or why they weren't read (`entries`: those patches are still checked by). */
export type OwnCode =
  | (RepositoryCommit & { entries: Map<string, RepositoryEntry>; cut?: boolean })
  | (Partial<RepositoryCommit> & { reason: string; entries?: Map<string, RepositoryEntry> })

/** `sha`: git's blob id. */
export type RepositoryEntry = { data: Uint8Array } | { sha: string } | { symlink: string } | { submodule: true }

export interface ValidateBundleOptions {
  fetch?: Fetch
  /** `lockedBy`'s; null holds each package to its registry alone. */
  locked?: Locked | null
  /** The Prisma Clients the repository's schemas generate, asked for only if own code needs them. */
  generated?: () => Promise<PrismaClientOutput[]>
  deadline?: number
  now?: () => number
  /** `at`: the commit the repository pins a submodule at, null for none. */
  submodules?: { at(dir: string): Promise<string | null>; read(at: GitAt): Promise<Map<string, Uint8Array>> }
  /** What an npm:directory package is held to: the repository's files, and the bundle's root in it. */
  directories?: { tree(dir: string): Promise<Map<string, Uint8Array>>; root: string }
}

/** `files` from `dir`; `dir` and `schema` from the bundle's root. Pothos's types (`pothos` the version they're generated as) are one file, `dir`, at ''. */
export interface PrismaClientOutput {
  dir: string
  files: Map<string, string | Uint8Array>
  schema: string
  generator: string
  prisma: string
  pothos?: string
}

type Read =
  | 'getRepoTreeId'
  | 'getRepoTreeTarball'
  | 'listRepoDir'
  | 'getRepoFile'
  | 'getRepoHead'
  | 'listRepoTags'
  | 'listRepoBranches'
  | 'compareCommits'

/** The reads of an `@preventive/upstream/github.js` client that validation makes. */
export type RepositoryClient = Pick<Client, Read | 'getRepo'>

/** A client's reads of one repository (`followingMoves`'s). */
export type Repository = { name(): string } & {
  [M in Read]: (options: Omit<Parameters<Client[M]>[0], 'repo'>) => ReturnType<Client[M]>
}

/** `client`'s reads of `github`, following GitHub where it says the repository moved. */
export function followingMoves(client: RepositoryClient, github: string): Repository

export type Ref = { branch: string } | { tag: string }

/**
 * A branch or tag of `repository` whose history holds `commit`, or null.
 *
 * @throws {ValidateError} `history-unread`, where a branch it didn't compare might hold it.
 */
export function historyOf(repository: Repository, commit: string, options?: HistoryOptions): Promise<Ref | null>

export interface HistoryOptions {
  /** Tried first. */
  branch?: string
  /** At most this many branches compared. Default: 100. */
  maxCompared?: number
  deadline?: number
  now?: () => number
}

/** The repository's files under `directory` at `commit`, held to the commit's tree. */
export function repositoryFiles(
  repository: Repository,
  where: { github?: string; commit: string; directory?: string },
): Promise<Map<string, RepositoryEntry>>

/** A lockfile for `lockedBy`. */
export interface Lockfile {
  path: string
  text: string
  from?: 'repository' | 'local'
  /** Reads a file the lockfile names, a patch. */
  read?: (path: string) => string | Promise<string>
  /** The repository's files in a directory, for npm:directory packages. */
  tree?: (dir: string) => Promise<Map<string, Uint8Array>>
  /** A git dependency's files. */
  git?: (at: GitAt) => Promise<Map<string, Uint8Array>>
  /** Where patches are found. Default: `patches` beside the lockfile. */
  patches?: string[]
  /** The bundle's directory, from the lockfile's. */
  root?: string
  /** The lockfile's directory, from the bundle's. Default: `''`. */
  at?: string
}

export type GitAt = { github: string; commit: string; path: string }

/** How lockfiles lock each package. */
export function lockedBy(lockfiles: Lockfile[]): Locked

export interface Locked {
  lockfiles: string[]
  /** Whether a lockfile of `ecosystem` was read. */
  locks(ecosystem: string): boolean
  /** null: not locked; undefined: no lockfile of its ecosystem. */
  lock(ecosystem: string, name: string, version: string): Lock | null | undefined
  /** The patch pnpm's lockfile locks it with; null for none, undefined if unknown. */
  of(name: string, version: string): LockedPatch | null | undefined
  locate(patch: { hash: string; names?: string[] }): Promise<{ path: string; text: string } | null>
  /** `name@version` npm's lockfile installs at `dir`; null for none, undefined if it locks no location. */
  installed(dir: string): string | null | undefined
  /** `directory` from the bundle's root; undefined where no npm lockfile is read. */
  locksDirectory(name: string, directory: string): boolean | undefined
  /** Whether it installs `named` under the name `as`; undefined for no lockfile. */
  aliased(as: string, named: string): boolean | undefined
  from?: 'repository' | 'local'
  tree?: (dir: string) => Promise<Map<string, Uint8Array>>
  git?: (at: GitAt) => Promise<Map<string, Uint8Array>>
  read(path: string): Promise<string>
  split(pkg: PlanPackage): { pkg: PlanPackage; locked: Locked }[] | undefined
}

export interface Lock {
  from: 'registry' | 'git' | 'elsewhere' | 'local'
  integrity?: string
  conflict?: true
  directories?: string[]
  at?: GitAt
}

/** By its path, or by its hash alone, in a file of one of `names` in a patches directory. */
export type LockedPatch = { hash: string; path: string } | { hash: string; names: string[] }

/** The repository's lockfiles that install `directory` (of `ecosystems`: npm, cargo or soldeer), as `lockedBy` takes them; where no npm one does, the npm ones installing `entries`. */
export function repositoryLockfiles(options: {
  directory?: string
  ecosystems: Set<string>
  /** The bundle's entries, by path from `directory`. */
  entries?: string[]
  list: (dir: string) => Promise<string[]>
  read: (path: string) => Promise<string>
}): Promise<{ path: string; text: string }[]>

/** The lockfiles the `stasis.config.json` in `directory` names, from the repository's root; undefined for none. */
export function configuredLockfiles(options: {
  directory?: string
  list: (dir: string) => Promise<string[]>
  read: (path: string) => Promise<string>
}): Promise<string[] | undefined>

/** The registry npm versions locked by each lockfile `stasis.config.json` names in `dir`, else the one found. */
export function lockedNpmPackages(dir: string): Promise<{ path: string; name: string; packages: NpmVersion[] }[]>

/** The registry npm versions the lockfile installing `dir` locks; null where none does. */
export function installedNpmPackages(dir: string): Promise<{ path: string; packages: NpmVersion[] } | null>

export interface NpmVersion {
  name: string
  version: string
}

/** Fetches a published version's files; with `integrity`, refuses any other tarball. */
export type Fetch = (ecosystem: string, name: string, version: string, integrity?: string) => Promise<PackageFiles>

/** `checksum`: a crate's sha256, in hex. */
export type PackageFiles = Map<string, Uint8Array> & { checksum?: string }

/** The ecosystems `fetchPackage` fetches: npm and cargo. */
export const FETCHED: ReadonlySet<string>

/** The default `fetch`: npm's registry and crates.io. */
export const fetchPackage: Fetch

/** Why a `fetch` failed, for a package's `reason`. */
export function fetchFailure(error: unknown): 'not-published' | 'unreadable' | 'integrity-mismatch' | 'failed'

/** A tarball's files by path, its top directory stripped. */
export function tarballFiles(tarball: Uint8Array): Promise<Map<string, Uint8Array | { symlink: string }>>

/** Git's blob id of `bytes`. */
export function gitBlobId(bytes: Uint8Array): string

export interface PatchFile {
  path: string
  from?: string
  deleted?: true
  created?: true
  hunks: unknown[]
}

/** @throws {PatchError} */
export function parsePatch(patch: string): PatchFile[]

/**
 * `files` with `patch` applied, as patch-package applies it.
 *
 * @throws {PatchError}
 */
export function patchedFiles(files: Map<string, Uint8Array>, patch: PatchFile[]): Map<string, Uint8Array>

/** Whether `text` is the patch of pnpm's `hash`. */
export function isPatchOf(text: string, hash: string): boolean
