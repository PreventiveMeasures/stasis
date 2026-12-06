import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readArchive, readProject, writeArchive, writeProject } from './fixture-archive.helper.js'

// The Rust fixture projects the loader tests read from disk, held in one file,
// tests/fixtures/rust-bundle.json.br (as tests/fixture-archive.helper.js lays it out).
//
// - `includes`: a crate with every include form, its assets and a build script.
// - `cargo-recorded`: @preventive/lockfile's Cargo workspace fixture with the builds cargo
//   recorded for it (from PreventiveMeasures/libraries#56, MIT).
// - `cargo-bundle`: a workspace's `project/`, its real `cargo vendor` output (`vendor/`), and the
//   .crate files that fetched (`registry/`).
//
// To edit them: `node tests/rust-fixtures.helper.js unpack <dir>`, change the files under
// `<dir>/<project>/`, then `node tests/rust-fixtures.helper.js pack <dir>`.

const archive = fileURLToPath(new URL('fixtures/rust-bundle.json.br', import.meta.url))

// The directory holding fixture project `name`, written out once per process (and removed when it
// exits) for the tests to read; never to be written to.
let projects = null
let root = null
const written = new Map()
export function rustFixture(name) {
  if (!written.has(name)) {
    projects ??= readArchive(archive)
    if (!Object.hasOwn(projects, name)) throw new Error(`No Rust fixture project ${name} in ${archive}`)
    if (root === null) {
      root = mkdtempSync(join(tmpdir(), 'stasis-rust-fixtures-'))
      process.on('exit', () => rmSync(root, { recursive: true, force: true }))
    }
    writeProject(join(root, name), projects[name])
    written.set(name, join(root, name))
  }
  return written.get(name)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, dir] = process.argv.slice(2)
  // `<dir>/<project>/…` -> the archive, every file of every project.
  if (command === 'pack' && dir) writeArchive(archive, Object.fromEntries(readdirSync(dir).toSorted().map((name) => [name, readProject(join(dir, name))])))
  else if (command === 'unpack' && dir) for (const [name, files] of Object.entries(readArchive(archive))) writeProject(join(dir, name), files)
  else {
    console.error('usage: node tests/rust-fixtures.helper.js (pack|unpack) <dir>')
    process.exitCode = 1
  }
}
