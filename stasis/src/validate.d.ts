import type { Client, RepoDirEntry } from '@preventive/upstream/github.js'

export { HttpError } from '@preventive/upstream/npm.js'

export const MAX_TOLD: number
export const FETCHED: ReadonlySet<string>

export class PatchError extends Error {
  constructor(code: string)
  code: string
}

export type ValidateErrorCode = 'no-repository' | 'no-commit' | 'commit-not-in-history' | 'history-unread'
  | 'no-lockfile' | 'lockfile-ambiguous' | 'lockfile-unsupported' | 'lockfile-unreadable'
export class ValidateError extends Error {
  constructor(code: ValidateErrorCode, message: string)
  code: ValidateErrorCode
}

// A bundle's file has its bytes; a stasis.lock.json's, their integrity.
export type PlanFile = { path: string; dir: string; rel: string; format?: string } & ({ bytes(): Uint8Array } | { integrity: string })
export interface PlanPackage { ecosystem: string; name: string; version: string; files: PlanFile[]; recorded: Map<string, string>; integrities: Map<string, string>; repos: Map<string, { github: string; directory?: string; commit?: string; private?: true }>; directories: Map<string, string> }
export interface ValidationPlan { files: number; own: PlanFile[]; packages: PlanPackage[]; patches: Map<string, string> }
// A parsed bundle (Bundle.parse's, or parseFileWithKind's artifact).
export interface PlannedBundle {
  modules: Map<string, { name?: string; version?: string; ecosystem?: string; directory?: string; integrity?: string; repo?: { github: string; directory?: string; commit?: string; private?: true }; patch?: { integrity: string; file?: string }; files: Record<string, unknown> }>
  formats?: Map<string, string>
}
export function validationPlan(bundle: PlannedBundle, options?: { lockfile?: boolean }): ValidationPlan

export function gitBlobId(bytes: Uint8Array): string
export function tarballFiles(tarball: Uint8Array): Promise<Map<string, Uint8Array | { symlink: string }>>

// `checksum`: a crate's sha256, in hex.
export type PackageFiles = Map<string, Uint8Array> & { checksum?: string }
export type Fetch = (ecosystem: string, name: string, version: string, integrity?: string) => Promise<PackageFiles>
export const fetchPackage: Fetch
export function fetchFailure(error: unknown): 'not-published' | 'unreadable' | 'integrity-mismatch' | 'failed'

export interface PatchFile { path: string; from?: string; deleted?: true; created?: true; hunks: unknown[] }
export function isPatchOf(text: string, hash: string): boolean
export function parsePatch(patch: string): PatchFile[]
export function patchedFiles(files: Map<string, Uint8Array>, patch: PatchFile[]): Map<string, Uint8Array>

// `sha`: git's blob id.
export type RepositoryEntry = { data: Uint8Array } | { sha: string } | { symlink: string } | { submodule: true }
export type Ref = { branch: string } | { tag: string }
interface Where { repository: string; movedFrom?: string; commit: string; ref?: Ref; directory: string }
export type OwnCode = (Where & { entries: Map<string, RepositoryEntry>; cut?: boolean })
  | (Partial<Where> & { reason: string; entries?: Map<string, RepositoryEntry> })

export interface Lock { from: 'registry' | 'git' | 'elsewhere' | 'local'; integrity?: string; conflict?: true; directories?: string[]; at?: GitAt }
export interface Lockfile {
  path: string
  text: string
  from?: 'repository' | 'local'
  read?: (path: string) => string | Promise<string>
  tree?: (dir: string) => Promise<Map<string, Uint8Array>>
  git?: (at: GitAt) => Promise<Map<string, Uint8Array>>
  patches?: string[]
  root?: string
  at?: string
}
export type GitAt = { github: string; commit: string; path: string }
// By its path, or by its hash alone, in a file of one of `names` in a patches directory (locate).
export type LockedPatch = { hash: string; path: string } | { hash: string; names: string[] }
export interface Locked {
  lockfiles: string[]
  locks(ecosystem: string): boolean
  lock(ecosystem: string, name: string, version: string): Lock | null | undefined
  of(name: string, version: string): LockedPatch | null | undefined
  locate(patch: { hash: string; names?: string[] }): Promise<{ path: string; text: string } | null>
  installed(dir: string): string | null | undefined
  // `directory` from the bundle's root; undefined where no npm lockfile is read.
  locksDirectory(name: string, directory: string): boolean | undefined
  aliased(as: string, named: string): boolean | undefined
  from?: 'repository' | 'local'
  tree?: (dir: string) => Promise<Map<string, Uint8Array>>
  git?: (at: GitAt) => Promise<Map<string, Uint8Array>>
  read(path: string): Promise<string>
  split(pkg: PlanPackage): { pkg: PlanPackage; locked: Locked }[] | undefined
}
export function lockedBy(lockfiles: Lockfile[]): Locked

export interface Problem { path: string; kind: 'differs' | 'unexpected' | 'unverified'; of: string; reason?: string }
// `files` by their paths from `dir`; `dir` and `schema` from the bundle's root.
export interface PrismaClientOutput { dir: string; files: Map<string, string | Uint8Array>; schema: string; generator: string; prisma: string }
// `files`: the bundle's files it generates, from the bundle's root.
export interface GeneratedClient { output: string; schema: string; generator: string; prisma: string; files: string[] }
export interface PackageReport {
  ecosystem: string
  name: string
  version: string
  files: number
  status: 'valid' | 'invalid' | 'unverified'
  reason?: string
  at?: string
  directory?: string
  patch?: { hash?: string; path?: string; from?: 'repository' | 'local' | 'bundle'; error?: string; verified?: boolean; applied?: boolean; recorded?: true }
}
export interface BundleValidation {
  validatedAt: number
  status: 'valid' | 'invalid' | 'incomplete'
  own: (Where & { checked: true; cut?: true }) | { checked: false; reason: string; patches?: number }
  lockfiles: string[] | null
  counts: Record<'files' | 'own' | 'dependencies' | 'matched' | 'eol' | 'generated' | 'differs' | 'unexpected' | 'unverified' | 'skipped' | 'packages' | 'validPackages' | 'lockFailures' | 'misplaced', number>
  problems: Problem[]
  moreProblems: number
  packages: PackageReport[]
  generated: GeneratedClient[]
  generatedError?: string
  // validateRepository's, `strict` false: why no lockfile was held to.
  lockfileError?: ValidateErrorCode
  // The stasis.lock.json the repository commits, which it is held to; `error`: what it contradicts of it.
  stasisLockfile?: { path: string; error?: string }
}

export function validateBundle(plan: ValidationPlan, own: OwnCode | Promise<OwnCode>,
  options?: {
    fetch?: Fetch; locked?: Locked | null; generated?: () => Promise<PrismaClientOutput[]>; deadline?: number; now?: () => number
    // `at`: the commit the repository's tree pins a submodule at, null for none.
    submodules?: { at(dir: string): Promise<string | null>; read(at: GitAt): Promise<Map<string, Uint8Array>> }
    // What an npm:directory package is held to: the repository's files at the commit, and the bundle's root in it.
    directories?: { tree(dir: string): Promise<Map<string, Uint8Array>>; root: string }
  }): Promise<BundleValidation>
export function exitCodeOf(report: BundleValidation, options?: { allowUnverified?: boolean }): 0 | 1 | 2

type Read = 'getRepoTreeId' | 'getRepoTreeTarball' | 'listRepoDir' | 'getRepoFile' | 'getRepoHead' | 'listRepoTags' | 'listRepoBranches' | 'compareCommits'
type Reads = Pick<Client, Read | 'getRepo'>
// Its reads follow the repository where it has moved.
export type Repository = { name(): string } & { [M in Read]: (options: Omit<Parameters<Client[M]>[0], 'repo'>) => ReturnType<Client[M]> }
export function followingMoves(client: Reads, github: string): Repository
export function historyOf(repository: Repository, commit: string, options?: { maxCompared?: number; deadline?: number; now?: () => number }): Promise<Ref | null>

export function repositoryFiles(repository: Repository, where: { github?: string; commit: string; directory?: string }): Promise<Map<string, RepositoryEntry>>
export function repositoryLockfiles(options: { directory?: string; ecosystems: Set<string>; list: (dir: string) => Promise<string[]>; read: (path: string) => Promise<string> })
  : Promise<{ path: string; text: string }[]>
export function configuredLockfiles(options: { directory?: string; list: (dir: string) => Promise<string[]>; read: (path: string) => Promise<string> }): Promise<string[] | undefined>
export function lockedNpmPackages(dir: string): Promise<{ path: string; name: string; packages: { name: string; version: string }[] }[]>

interface Options { own?: boolean; fetch?: Fetch; deadline?: number }
export function validateRepository(plan: ValidationPlan, where: { repository?: Repository | null; commit?: string; directory?: string }, options?: Options & {
  lockfile?: boolean | Lockfile[]
  // A listing of the commit's tree, as upstream's listRepoTree gives it, for these paths.
  listTree?: (paths: string[]) => Promise<{ entries: RepoDirEntry[]; cut?: boolean }>
  strict?: boolean
  generated?: () => Promise<PrismaClientOutput[]>
  // The lockfile of what is validated, held to the stasis.lock.json the repository commits.
  attested?: () => import('@exodus/stasis-core/lockfile').Lockfile
  client?: Reads
}): Promise<BundleValidation>
// `file`: a bundle, a stasis.lock.json, or a tgz of one (its first entry) and exactly the files it attests.
export function validate(file: string, options?: Options & { client?: Reads; github?: string; sha?: string; directory?: string; lockfile?: boolean | string[] }): Promise<BundleValidation>

type Stream = { write(chunk: string): unknown }
export function printValidationReport(report: BundleValidation, options?: { out?: Stream; err?: Stream; showValid?: boolean; colors?: boolean }): void
