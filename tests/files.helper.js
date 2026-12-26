import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'

// The paths of `rel` in this repository, and under tests/fixtures/.
export const repoPath = (...rel) => join(import.meta.dirname, '..', ...rel)
export const fixturePath = (...rel) => join(import.meta.dirname, 'fixtures', ...rel)

// `files` (a path from `dir` -> its text or bytes, `{ symlink }` a link to that target, or any other object as JSON)
// written under `dir`, with their directories. One that is undefined is left out.
export const writeTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    if (content === undefined) continue
    const path = join(dir, rel)
    mkdirSync(dirname(path), { recursive: true })
    if (typeof content === 'string' || ArrayBuffer.isView(content)) writeFileSync(path, content)
    else if (content.symlink === undefined) writeJson(path, content)
    else symlinkSync(content.symlink, path)
  }
}

export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
export const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value))

// A bundle on disk, as a Bundle, or as the JSON it holds; and any JSON as one, which Bundle might refuse to write.
export const readBundle = (file) => Bundle.parse(brotliDecompressSync(readFileSync(file)).toString('utf8'))
export const readBundleJson = (file) => JSON.parse(brotliDecompressSync(readFileSync(file)).toString('utf8'))
export const writeBundleJson = (file, json) => writeFileSync(file, brotliCompressSync(JSON.stringify(json)))

export const readLockfile = (file) => Lockfile.parse(readFileSync(file, 'utf8'))
