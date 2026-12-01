export const OWN_REASONS: Readonly<Record<string, string>>
export const PACKAGE_REASONS: Readonly<Record<string, string>>
export const PATCH_ERRORS: Readonly<Record<string, string>>
export const FILE_REASONS: Readonly<Record<string, string>>
export const LOCKFILE_ERRORS: Readonly<Record<string, string>>
export function generatedBy(client: { schema: string; generator: string; prisma: string }): string

// As much of a PackageReport as its note reads.
export interface NotedPackage {
  reason?: string
  at?: string
  directory?: string
  patch?: { path?: string; from?: string; error?: string; verified?: boolean; applied?: boolean; recorded?: true }
}
export type NotePart = string | { path: string }
export function noteOf(pkg: NotedPackage): NotePart[]
export function noteText(pkg: NotedPackage): string
