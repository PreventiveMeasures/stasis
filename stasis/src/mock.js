// Denies what Node's `--permission` can't, the network above all: EVERY callable of a denied builtin throws, so clients
// bottoming out at it fail closed. Mocked on the mutable CJS exports, as ESM namespaces are frozen.

import { mock } from 'node:test'
import { createRequire, syncBuiltinESMExports } from 'node:module'

const require = createRequire(import.meta.url)

// Read now: process.std{in,out,err} build streams on first read, which syncBuiltinESMExports() would do via our mocks.
for (const name of ['stdin', 'stdout', 'stderr']) void process[name]

const MARKER = '[stasis --mock]'

const blocked = (label) => {
  const err = new Error(`${MARKER} ${label} is blocked while capturing imports`)
  err.code = 'ERR_STASIS_MOCK_BLOCKED'
  err.__stasisMock = true
  return err
}

// Not an arrow, so `new mod.Constructor()` throws our error too rather than "is not a constructor".
const denyFn = (label) => function () { throw blocked(label) }

// Rejecting, so a fire-and-forget caller meets the unhandledRejection trap below rather than a sync crash.
const denyFnAsync = (label) => function () { return Promise.reject(blocked(label)) }

// A class (PascalCase) throws even on a promise surface: `new` would make the Promise of a rejecting one.
const isClassName = (key) => /^[A-Z]/.test(key)
const denyModuleSurface = (prefix, mod, isAsync = prefix.endsWith('/promises')) => {
  for (const key of Object.getOwnPropertyNames(mod)) {
    const value = mod[key]
    if (typeof value === 'function') {
      const label = `${prefix}.${key}()`
      const impl = (isAsync && !isClassName(key)) ? denyFnAsync(label) : denyFn(label)
      try {
        mock.method(mod, key, impl)
      } catch {
        try { mod[key] = impl } catch { /* frozen: leave as-is */ }
      }
    } else if (key === 'promises' && value && typeof value === 'object') {
      denyModuleSurface(`${prefix}.promises`, value, true)
    }
  }
}

const DENY_ALL = [
  // No --allow-net counterpart: this is the only layer.
  'node:http', 'node:https', 'node:http2', 'node:net', 'node:dgram', 'node:tls', 'node:dns', 'node:dns/promises',
  // Already --permission-denied: for attributable errors, and in depth against an --allow-* slip or process.binding.
  'node:child_process', 'node:worker_threads', 'node:cluster', 'node:inspector', 'node:inspector/promises',
  // Nothing else covers these:
  'node:repl',         // repl.start() opens an interactive stdin loop
  'node:sqlite',       // DatabaseSync can open/create SQLite files (Node 22+)
  'node:trace_events', // createTracing() can write trace files
  'node:v8',           // writeHeapSnapshot bypasses node:fs; setFlagsFromString mutates global V8 state
  // Not node:wasi: requiring it emits an ExperimentalWarning, and --permission already denies WASI construction.
]

for (const specifier of DENY_ALL) {
  let mod
  try {
    mod = require(specifier)
  } catch {
    continue
  }
  denyModuleSurface(specifier, mod)
}

// exit and abort are no side effect to hide; setUncaughtExceptionCaptureCallback would disable the exitCode=13 cleanup.
const PROCESS_DENY = [
  'chdir', 'kill', 'umask', 'dlopen', 'binding',
  'setUid', 'setGid', 'setEuid', 'setEgid', 'setgroups', 'initgroups',
  'send', 'disconnect',
  'setSourceMapsEnabled', 'loadEnvFile',
  'setUncaughtExceptionCaptureCallback',
]
for (const name of PROCESS_DENY) {
  if (typeof process[name] === 'function') mock.method(process, name, denyFn(`process.${name}()`))
}

if (typeof process.report?.writeReport === 'function') mock.method(process.report, 'writeReport', denyFn('process.report.writeReport()'))

// --permission blocks these too, but this gives cleaner errors and covers cwd (--allow-fs-write, for the bundle).
const fs = require('node:fs')
const fsPromises = require('node:fs/promises')
const FS_WRITERS = [
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync',
  'unlink', 'unlinkSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync',
  'mkdir', 'mkdirSync', 'rename', 'renameSync',
  'link', 'linkSync', 'symlink', 'symlinkSync',
  'truncate', 'truncateSync', 'ftruncate', 'ftruncateSync',
  'utimes', 'utimesSync', 'lutimes', 'lutimesSync', 'futimes', 'futimesSync',
  'chmod', 'chmodSync', 'lchmod', 'lchmodSync', 'fchmod', 'fchmodSync',
  'chown', 'chownSync', 'lchown', 'lchownSync', 'fchown', 'fchownSync',
  'copyFile', 'copyFileSync', 'cp', 'cpSync',
  'createWriteStream', 'mkdtemp', 'mkdtempSync',
]
for (const name of FS_WRITERS) {
  if (typeof fs[name] === 'function') mock.method(fs, name, denyFn(`node:fs.${name}()`))
  if (typeof fsPromises[name] === 'function') mock.method(fsPromises, name, denyFnAsync(`node:fs/promises.${name}()`))
}

// An fd opened to write (`openSync(f, 'w')`, `new fs.WriteStream(f)`) writes as the writers above do.
const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants
const READ_FLAGS = new Set(['r', 'rs', 'sr'])
const opensToWrite = (flags) => (typeof flags === 'number' ? (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0 : typeof flags === 'string' && !READ_FLAGS.has(flags))
for (const name of ['open', 'openSync']) {
  for (const [mod, label, denier] of [[fs, 'node:fs', denyFn], [fsPromises, 'node:fs/promises', denyFnAsync]]) {
    const real = mod[name]
    if (typeof real !== 'function') continue
    const deny = denier(`${label}.${name}()`)
    // Assigned, not mock.method's, which would keep every call: each import opens its file by these.
    mod[name] = function (...args) {
      return opensToWrite(args[1]) ? deny() : Reflect.apply(real, this, args)
    }
  }
}
// Constructed, they open in a later tick, where a denial is an 'error' event that takes the process down: throw now.
for (const name of ['WriteStream', 'FileWriteStream']) mock.getter(fs, name, () => denyFn(`node:fs.${name}()`))

// ESM imports after this see the mocks; bindings stasis linked before this ran keep their real snapshot.
syncBuiltinESMExports()

// undici's, not node:http's. fetch never settles: an awaiter hangs, and beforeExit still writes the bundle.
if (typeof globalThis.fetch === 'function') globalThis.fetch = () => new Promise(() => {})
for (const name of ['WebSocket', 'EventSource']) {
  if (typeof globalThis[name] === 'function') {
    globalThis[name] = class {
      constructor() { throw blocked(name) }
    }
  }
}

// A fire-and-forget caller's denial would tear the process down before the loader writes the bundle.
process.on('unhandledRejection', (reason) => {
  if (reason?.__stasisMock) return
  throw reason
})

// Node 24+ sets exitCode=13 for a top-level await left unsettled (a denied one, say); the bundle wrote at beforeExit.
process.on('exit', () => {
  if (process.exitCode === 13) process.exitCode = 0
})

// A never-settling promise timer keeps no event loop alive, so the process exits and beforeExit writes the bundle.
const noop = () => undefined
const pending = () => new Promise(() => {})
const TIMERS = ['setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate']
for (const name of TIMERS) globalThis[name] = noop

const timers = require('node:timers')
for (const name of TIMERS) mock.method(timers, name, noop)

const timersPromises = require('node:timers/promises')
for (const name of ['setTimeout', 'setImmediate']) mock.method(timersPromises, name, pending)
mock.method(timersPromises, 'setInterval', () => ({
  [Symbol.asyncIterator]() {
    return { next: pending }
  },
}))
