import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs'
import { extname, join } from 'node:path'

import { repoPath, writeBundleJson } from './files.helper.js'
import { runCli, spawnNode } from './spawn.helper.js'

// What the tests of `stasis build` share: each builds in a directory of its own, or to an output of its own.

// `stasis ...args` in `dir`, which must succeed: what it logged.
export const succeeds = async (t, dir, args) => {
  const { status, stderr } = await runCli(args, { cwd: dir })
  t.assert.equal(status, 0, stderr)
  return stderr
}

// What the built `file` prints, run by node.
export const prints = async (t, file) => {
  const { status, stdout, stderr } = await spawnNode([file])
  t.assert.equal(status, 0, `running ${file} failed: ${stderr}`)
  return stdout.trim()
}

// `stasis build ...args` in `dir` to its file `out`, run: what the build logged, and what the output prints.
export const builds = async (t, dir, args, out = 'out.js') => {
  const stderr = await succeeds(t, dir, ['build', `--output=${out}`, ...args])
  return { stderr, printed: await prints(t, join(dir, out)) }
}

// The same build, which must fail with `error`, writing nothing.
export const buildFails = async (t, dir, args, error, out = 'out.js') => {
  const { status, stderr } = await runCli(['build', `--output=${out}`, ...args], { cwd: dir })
  t.assert.notEqual(status, 0)
  t.assert.match(stderr, error)
  t.assert.equal(existsSync(join(dir, out)), false, 'no output of a failed build')
}

const FORMATS = { '.js': 'module', '.ts': 'module-typescript', '.json': 'json', '.gradle': 'gradle' }

// app.code.br in `dir`: a full-scope bundle of the workspace's `files`, by default with the first as its entry.
export const writeBundle = (dir, files, {
  entries = [Object.keys(files)[0]],
  modules = {},
  formats = Object.fromEntries(Object.keys(files).map((file) => [file, FORMATS[extname(file)]])),
  imports = {},
} = {}) => writeBundleJson(join(dir, 'app.code.br'), {
  version: 1,
  config: { scope: 'full' },
  entries,
  sources: { '.': { name: 'x', version: '0.0.0', files } },
  modules,
  formats,
  imports: { '*': imports },
})

// The workspace's Babel linked into the project `dir`, which --platform=hermes and --babel resolve it from: each package by
// its real path, from which its own dependencies resolve.
export const linkBabel = (dir, packages = ['core', 'plugin-transform-block-scoping', 'plugin-transform-classes']) => {
  mkdirSync(join(dir, 'node_modules', '@babel'), { recursive: true })
  for (const name of packages) {
    symlinkSync(realpathSync(repoPath('node_modules', '@babel', name)), join(dir, 'node_modules', '@babel', name), 'dir')
  }
}
