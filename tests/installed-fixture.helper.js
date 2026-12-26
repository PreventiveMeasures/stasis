import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { hardlinkCopy } from './hardlink-copy.helper.js'
import { withTmp } from './tmp.helper.js'

// Installs the packages of `fixture`, a project of npm-fixtures.helper.js, unless its `dependency` is there: by CI, which
// installs them ahead of the tests, or by an earlier run.
export const install = async (fixture, dependency) => {
  if (existsSync(join(fixture, 'node_modules', dependency, 'package.json'))) return
  await promisify(execFile)('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], { cwd: fixture })
}

// A test body `fn(t, dir)` run in a copy of `fixture` as installed, without the artifacts a run may have left there. Its
// files are hardlinks to the fixture's, a real copy taking most of a suite's time: change one by tamper() alone.
export const withInstalled = (fixture, fn) => withTmp(async (t, dir) => {
  await hardlinkCopy(fixture, dir)
  for (const artifact of ['stasis.lock.json', 'stasis.code.br']) rmSync(join(dir, artifact), { force: true })
  return fn(t, dir)
})

// Rewrites the file at `path` as `change` makes of its text. Unlinked first: written through, the hardlink would change
// the fixture's file too.
export const tamper = (path, change) => {
  const text = change(readFileSync(path, 'utf8'))
  rmSync(path)
  writeFileSync(path, text)
}
