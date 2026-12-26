import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { readBundle } from './files.helper.js'
import { runCli } from './spawn.helper.js'

// What the tests of `stasis bundle` on JS projects share: bundle-metro, bundle-resources and bundle-typescript.test.js.

// `stasis bundle ...args` in `cwd`, which succeeds -> the bundle it writes, at `out`, and its stderr.
export const runBundle = async (t, cwd, args, out = join(cwd, 'out.br')) => {
  const { status, stderr } = await runCli(['bundle', `--output=${out}`, ...args], { cwd })
  t.assert.equal(status, 0, `stasis bundle ${args.join(' ')}: ${stderr}`)
  return { bundle: readBundle(out), stderr }
}

// One that fails with each of `messages` on its stderr, and writes no bundle -> its stderr.
export const failBundle = async (t, cwd, args, ...messages) => {
  const out = join(cwd, 'refused.br')
  const { status, stderr } = await runCli(['bundle', `--output=${out}`, ...args], { cwd })
  t.assert.notEqual(status, 0, `stasis bundle ${args.join(' ')}`)
  for (const message of messages) t.assert.match(stderr, message)
  t.assert.ok(!existsSync(out), 'no bundle is written')
  return stderr
}

// `stasis run ...args` in `cwd`, which succeeds -> its stdout.
export const stasisRun = async (t, cwd, args) => {
  const { status, stdout, stderr } = await runCli(['run', ...args], { cwd })
  t.assert.equal(status, 0, `stasis run ${args.join(' ')}: ${stderr}`)
  return stdout
}

// A link at `path` in `dir` to `target`, from there, with the directories above it.
export const writeLink = (dir, path, target) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  symlinkSync(target, join(dir, path))
}

// What `parent` imports, by specifier, under the conditions `key`.
export const edgesOf = (bundle, parent, key = '*') => Object.fromEntries(bundle.imports.get(key).get(parent))
