import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { stripVTControlCharacters } from 'node:util'

const root = join(import.meta.dirname, '..')

export const stasisCli = join(root, 'stasis', 'bin', 'stasis.js')
export const stasisCoreCli = join(root, 'stasis-core', 'bin', 'stasis-core.js')

// process.env without what an outer stasis run or test harness set, on some of which the CLI would refuse to start.
export const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EXODUS_STASIS_') && !key.startsWith('STASIS_TEST_')))

// util.inspect colorizes what it prints where stderr supports it (FORCE_COLOR, a TTY).
const plain = (output) => (typeof output === 'string' ? stripVTControlCharacters(output) : output)

// `node ...args` -> { status, stdout, stderr }, its output as text without ANSI escapes, or as Buffers with `encoding`
// 'buffer'. `env` is over cleanEnv, an undefined value unsetting its variable; the other options are spawn()'s.
// Asynchronous, as spawnSync() would block the event loop and with it the tests running beside this one.
export const spawnNode = async (args, { env, encoding = 'utf8', ...options } = {}) => {
  const child = spawn(process.execPath, args, { ...options, env: { ...cleanEnv, ...env } })
  child.stdin.end()
  const chunks = { stdout: [], stderr: [] }
  for (const stream of ['stdout', 'stderr']) child[stream].on('data', (chunk) => chunks[stream].push(chunk))
  const [status, signal] = await once(child, 'close')
  const read = (stream) => {
    const bytes = Buffer.concat(chunks[stream])
    return encoding === 'buffer' ? bytes : plain(bytes.toString(encoding))
  }
  return { status, signal, stdout: read('stdout'), stderr: read('stderr') }
}

// The same by spawnSync(), for a file whose tests run one at a time: `input` and the other options are its.
export const spawnNodeSync = (args, { env, ...options } = {}) => {
  const child = spawnSync(process.execPath, args, { encoding: 'utf8', ...options, env: { ...cleanEnv, ...env } })
  return { ...child, stdout: plain(child.stdout), stderr: plain(child.stderr) }
}

// `stasis ...args`, and `stasis-core ...args`, as spawnNode() and spawnNodeSync() run node.
export const runCli = (args, options) => spawnNode([stasisCli, ...args], options)
export const runCliSync = (args, options) => spawnNodeSync([stasisCli, ...args], options)
export const runCoreCli = (args, options) => spawnNode([stasisCoreCli, ...args], options)
export const runCoreCliSync = (args, options) => spawnNodeSync([stasisCoreCli, ...args], options)

// How many of a file's tests that spawn processes run at once. `node --test` runs the files side by side too, so more
// would oversubscribe the cores (CI's runners have 4), and gains nothing.
export const CONCURRENCY = 4

// cliTest() takes what test() does, for a file that has both tests in-process and tests that spawn the CLI. The former
// run one at a time, as some patch process-wide state (process.chdir, console.warn) that a concurrent test would see;
// the latter, each in its own tmp or read-only in a fixture, CONCURRENCY at a time where the file calls
// runCliTests(), at its end.
const cliTests = []
export const cliTest = (...args) => cliTests.push(args)
export const runCliTests = () => describe('CLI (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  for (const args of cliTests.splice(0)) test(...args)
})
