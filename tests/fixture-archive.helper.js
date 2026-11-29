import { isUtf8 } from 'node:buffer'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

// Fixture projects held in one file rather than as files in the tree: brotli-compressed JSON of
// project name -> project-relative path -> the file's text, or `{ base64 }` for one that isn't
// UTF-8. tests/rust-fixtures.helper.js and tests/npm-fixtures.helper.js each keep one, and say
// where its projects are written out and how to edit them.

export const readArchive = (archive) => JSON.parse(brotliDecompressSync(readFileSync(archive)).toString('utf8'))

// `projects` (as readArchive returns them) -> `archive`.
export const writeArchive = (archive, projects) => {
  writeFileSync(archive, brotliCompressSync(`${JSON.stringify(projects, null, 1)}\n`, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT } }))
}

// An archived file's content: its text, or its bytes for one that isn't UTF-8.
export const fileContent = (entry) => (typeof entry === 'string' ? entry : Buffer.from(entry.base64, 'base64'))

// One project's files -> under `dir`, with their directories.
export const writeProject = (dir, files) => {
  for (const [rel, entry] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), fileContent(entry))
  }
}

// The project at `dir` -> its files, in sorted order, without the top-level entries `skip` names.
export const readProject = (dir, skip = []) => {
  const files = {}
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(at, entry.name)
      if (at === dir && skip.includes(entry.name)) continue
      if (entry.isDirectory()) walk(path)
      else {
        const buf = readFileSync(path)
        files[relative(dir, path).split('\\').join('/')] = isUtf8(buf) ? buf.toString('utf8') : { base64: buf.toString('base64') }
      }
    }
  }
  walk(dir)
  return files
}
