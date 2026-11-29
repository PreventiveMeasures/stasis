import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { fileContent, readArchive, readProject, writeArchive, writeProject } from './fixture-archive.helper.js'

// The fixture projects installed from the npm registry, held in one file,
// tests/fixtures/npm-installs.json.br (as tests/fixture-archive.helper.js lays it out). Their
// lockfiles pin real packages, some at versions with published advisories: as files in the tree,
// whatever scans a checkout for lockfiles (GitHub's dependency graph, and the Dependabot alerts
// on it) would take them for this repository's own dependencies.
//
// - `pnpm-bundle`, `yarn1-bundle`, `npm-bundle`: one package set, under pnpm's isolated layout and
//   yarn 1's and npm's hoisted ones (vfs-bundle.test.js, bundle-deptree.test.js).
// - `popular-npm-modules`: the same set, hoisted by pnpm (popular-npm-modules.test.js).
// - `cli-run-import-tsx`: tsx (run-import-passthrough.test.js).
//
// Each is written out to tests/fixtures/<project>/ (gitignored) and installed there, by CI ahead
// of the tests or by a test's own before() hook, so the install carries from one run to the next.
// To edit one, change its files there, then `node tests/npm-fixtures.helper.js pack`;
// `node tests/npm-fixtures.helper.js unpack` writes every project afresh, over anything there,
// installs included.

const fixtures = fileURLToPath(new URL('fixtures/', import.meta.url))
const archive = join(fixtures, 'npm-installs.json.br')

let projects = null
const project = (name) => {
  projects ??= readArchive(archive)
  if (!Object.hasOwn(projects, name)) throw new Error(`No npm fixture project ${name} in ${archive}`)
  return projects[name]
}

// Fixture project `name`'s files: project-relative path -> its text.
export const npmFixtureFiles = (name) => Object.fromEntries(Object.entries(project(name)).map(([rel, entry]) => [rel, fileContent(entry)]))

// tests/fixtures/<name>/, holding fixture project `name`: the files it lacks written there, and
// refused where a file there is not the archive's (changed there, or from an older archive).
export function npmFixture(name) {
  const dir = join(fixtures, name)
  const missing = {}
  for (const [rel, entry] of Object.entries(project(name))) {
    const path = join(dir, rel)
    if (!existsSync(path)) missing[rel] = entry
    else if (!readFileSync(path).equals(Buffer.from(fileContent(entry)))) {
      throw new Error(`${path} is not the file ${archive} holds: \`node tests/npm-fixtures.helper.js pack\` keeps it, \`node tests/npm-fixtures.helper.js unpack\` writes the archive's over it`)
    }
  }
  writeProject(dir, missing)
  return dir
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...named] = process.argv.slice(2)
  if (command === 'pack') {
    // Each project the archive holds, and each one named, from tests/fixtures/<project>/ without
    // what is installed there; one not written out there is kept as it is.
    const held = existsSync(archive) ? readArchive(archive) : {}
    const names = [...new Set([...Object.keys(held), ...named])].toSorted()
    writeArchive(archive, Object.fromEntries(names.map((name) => {
      const dir = join(fixtures, name)
      if (existsSync(dir)) return [name, readProject(dir, ['node_modules'])]
      if (Object.hasOwn(held, name)) return [name, held[name]]
      throw new Error(`No ${dir} to pack`)
    })))
  } else if (command === 'unpack' && named.length === 0) {
    for (const [name, files] of Object.entries(readArchive(archive))) {
      rmSync(join(fixtures, name), { recursive: true, force: true })
      writeProject(join(fixtures, name), files)
    }
  } else {
    console.error('usage: node tests/npm-fixtures.helper.js (unpack | pack [<new project>…])')
    process.exitCode = 1
  }
}
