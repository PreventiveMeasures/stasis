import Module, { registerHooks, findPackageJSON, isBuiltin } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import * as fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { tmpdir } from 'node:os'
import { isMainThread } from 'node:worker_threads'
import assert from 'node:assert/strict'

import { State } from './state.js'
import { excludedText } from './policy.js'
import { installFsHooks } from './fs.js'
import { inScope, sha512integrity, sourceBytes } from './state-util.js'
import { GENERIC_FORMATS, MDX_FORMATS, NATIVE_BUILD_FORMATS, NODE_FORMATS, RESOURCE_FORMATS, SOURCE_LANGUAGE_FORMATS, STYLESHEET_FORMATS, WASM_EXT, erasedTypeScriptFormat, isPathWithin, splitSuffix, upsert } from './util.js'

// Snapshot off the namespace so `--fs` can't redirect stasis's own capture/shard reads.
const { mkdtempSync, opendirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = fs

const CJS_FORMATS = new Set(['commonjs', 'commonjs-typescript'])

const WASM = 'wasm'
// Resolved with no format: Node dlopens a `.node` past the hooks, and the load hook serves a `.wasm` itself.
const FORMATLESS_EXTS = new Set(['.node', WASM_EXT])

function assertNodeFormat(format, url) {
  if (NODE_FORMATS.has(format)) return
  if (SOURCE_LANGUAGE_FORMATS.has(format)) {
    throw new Error(`[stasis] cannot execute a '${format}' bundle (${url})`)
  }
  if (NATIVE_BUILD_FORMATS.has(format)) {
    throw new Error(`[stasis] cannot execute a '${format}' file: a native build input (${url})`)
  }
  if (STYLESHEET_FORMATS.has(format)) {
    throw new Error(`[stasis] cannot import a stylesheet ('${format}') (${url})`)
  }
  if (MDX_FORMATS.has(format)) {
    throw new Error(`[stasis] cannot import an MDX document ('${format}'): a bundler's MDX loader compiles it (${url})`)
  }
  if (RESOURCE_FORMATS.has(format)) {
    throw new Error(`[stasis] cannot import a resource file ('${format}'): read it with fs (${url})`)
  }
  if (format === 'patch') {
    throw new Error(`[stasis] cannot execute a 'patch' file (${url})`)
  }
  if (format === 'directory') {
    throw new Error(`[stasis] cannot import a directory listing ('directory'): read it with fs.readdirSync (${url})`)
  }
  if (format === undefined || GENERIC_FORMATS.has(format)) {
    const carried = format === undefined ? 'with no format' : `as '${format}'`
    throw new Error(`[stasis] cannot execute '${url}': the bundle carries it ${carried}, for Metro`)
  }
  throw new Error(`[stasis] cannot execute '${url}': attested format '${format}' is not a Node loader format`)
}

// node:59666: restores require.cache/require.extensions the ESM->CJS translator's require omits.
const CJS_REQUIRE_REPAIR =
  "try{if(typeof require==='function'&&!require.cache){" +
  "const __stasis_m=require('node:module');" +
  'if(__stasis_m&&__stasis_m.Module){' +
  'require.cache=__stasis_m.Module._cache;' +
  'if(!require.extensions)require.extensions=__stasis_m.Module._extensions;}}}catch{}'

const SHEBANG = /(?:#![^\n]*\n?)?/uy
const WS_COMMENTS = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/uy
const STRING_LITERAL = /(['"])(?:[^\\]|\\.)*?\1/uy
// Matches only single-line block comments: a newline-spanning one counts as a line boundary for ASI.
const TRAILING_SAME_LINE = /(?:[ \t]|\/\*(?:[^*\n\r\u2028\u2029]|\*(?!\/))*\*\/)*/uy
const SAME_LINE_END = /$|[;}]|\/\//uy
const LINE_BREAK = /[\n\r\u2028\u2029]|\/\*/uy
// A directive string followed by one of these heads a multi-line expression, not a directive (ASI gotcha).
const CONTINUATION = /[.[(`+\-*/%,?:=<>&|^]|(?:instanceof|in)\b/uy
function matchEnd(re, source, i) {
  re.lastIndex = i
  return re.test(source) ? re.lastIndex : -1
}
function endsDirective(source, pos) {
  if (matchEnd(SAME_LINE_END, source, pos) !== -1) return true
  if (matchEnd(LINE_BREAK, source, pos) === -1) return false
  return matchEnd(CONTINUATION, source, matchEnd(WS_COMMENTS, source, pos)) === -1
}

// AFTER the Directive Prologue, with a leading ';': a `'use strict'` stays strict, a leading string EXPRESSION whole.
function repairCjsRequire(source) {
  if (typeof source !== 'string') return source
  let i = matchEnd(SHEBANG, source, 0)
  for (;;) {
    const afterStr = matchEnd(STRING_LITERAL, source, matchEnd(WS_COMMENTS, source, i))
    if (afterStr === -1 || !endsDirective(source, matchEnd(TRAILING_SAME_LINE, source, afterStr))) break
    i = afterStr
  }
  return `${source.slice(0, i)};${CJS_REQUIRE_REPAIR}${source.slice(i)}`
}

let state
// The root merges/removes ONLY a shard dir it minted and accepts ONLY shards signed under its own key.
let shardChannel
// Latched once artifacts are written, so a late first load can't ship unattested.
let saved = false
let lastShardWritten
// Why the capture was given up, once it was, and whether that was said yet.
let aborted
let abortReported = false
let loadingModule = 0
let entryUnseen = true
// Preloads (`--import tsx`) resolve from a DIRECTORY parent: neither captured (it'd misfile the entry) nor gated.
let entryUnresolved = true
const infra = new Map()
// So the CJS shim detects an attested file a transplanted require.extensions handler (tsx's) ran from DISK.
const servedFromBundle = new Set()

// A child (pid mismatch) must not write the artifacts: the root owns them, and a 2nd writer races. Nor a worker
// thread: it shares the root's pid but keeps its own state.
const OWN_PID = String(process.pid)
process.env.EXODUS_STASIS_PID ||= OWN_PID
const isChild = process.env.EXODUS_STASIS_PID !== OWN_PID || !isMainThread
const forkedChild = isChild && (process.channel !== undefined || !isMainThread)

// stasis-core's own package root, so State's backfill captures edges loaded before our hooks registered.
const PRELOAD_ROOT = (() => {
  try { return dirname(findPackageJSON(import.meta.url)) } catch { return undefined }
})()

// A capture step whose rejection must never be written, even if user code swallows the throw.
function recording(fn) {
  try {
    return fn()
  } catch (err) {
    abort(err)
    throw err
  }
}

function loadCounted(nextLoad, url, context) {
  loadingModule++
  try {
    return nextLoad(url, context)
  } finally {
    loadingModule--
  }
}

// Node's CJS loader may return source=null and read the file from disk itself.
const sourceOrDisk = (source, url) => source ?? readFileSync(fileURLToPath(url))

// --child-process: trust rests on a shard's signature under a key the root minted; shards carry NO bytes.
function shardForwardingEnabled() {
  return state.config.childProcess && writesArtifacts()
}

const SHARD_EXT = '.json'
// Of a child's refusal, which the root is to give the capture up for.
const REFUSAL_EXT = '.refusal'

// Whether the root is there to read it.
function sendToRoot(text, ext) {
  const dir = process.env.EXODUS_STASIS_SHARD_DIR
  const keyB64 = process.env.EXODUS_STASIS_SHARD_KEY
  if (!shardForwardingEnabled() || !dir || !keyB64) return false
  try {
    // Sign the exact string, never a re-stringify; temp + rename so the merge never reads half a shard.
    const privateKey = createPrivateKey({ key: Buffer.from(keyB64, 'base64'), format: 'der', type: 'pkcs8' })
    const pubId = createPublicKey(privateKey).export({ format: 'jwk' }).x
    const signature = sign(null, Buffer.from(text), privateKey).toString('base64url')
    const unique = `${OWN_PID}-${randomBytes(6).toString('hex')}`
    const tmpPath = join(dir, `.${pubId}-${unique}.tmp`)
    writeFileSync(tmpPath, JSON.stringify({ shard: text, signature }))
    renameSync(tmpPath, join(dir, `${pubId}-${unique}${ext}`))
    return true
  } catch {
    return false
  }
}

function writeChildShard() {
  if (!shardForwardingEnabled() || aborted) return
  try {
    const shard = state.shardSnapshot()
    if (shard !== lastShardWritten && sendToRoot(shard, SHARD_EXT)) lastShardWritten = shard
  } catch { /* best-effort: a child that can't snapshot just doesn't contribute */ }
}

// So a hostile/runaway shard set can't OOM the root.
const MAX_SHARDS = 4096
const MAX_SHARD_BYTES = 64 * 1024 * 1024

// Verified against our own PUBLIC key, not one from the filename; opendir keeps memory bounded.
function mergeChildShards({ dir, publicKey, pubId }) {
  let handle
  try { handle = opendirSync(dir) } catch { return }
  const prefix = `${pubId}-`
  let count = 0
  try {
    for (let dirent = handle.readSync(); dirent !== null; dirent = handle.readSync()) {
      const { name } = dirent
      const isRefusal = name.endsWith(REFUSAL_EXT)
      if (!name.startsWith(prefix) || !(isRefusal || name.endsWith(SHARD_EXT))) continue
      // No break: a refusal past the cap still counts.
      if (!isRefusal && ++count > MAX_SHARDS) continue
      const path = join(dir, name)
      try {
        if (statSync(path).size > MAX_SHARD_BYTES) continue
        const { shard, signature } = JSON.parse(readFileSync(path, 'utf-8'))
        if (typeof shard !== 'string' || typeof signature !== 'string') continue
        if (!verify(null, Buffer.from(shard), publicKey, Buffer.from(signature, 'base64url'))) continue
        if (!isRefusal) {
          state.mergeShard(shard)
          continue
        }
        const { root, message } = JSON.parse(shard)
        // A child rooted in another project refused a file of that one's, which this run wouldn't record.
        if (!isPathWithin(state.root, root) && !isPathWithin(root, state.root)) continue
        abort(`in a child process or worker: ${message}`)
        return
      } catch { /* a malformed/partial shard is skipped */ }
    }
  } finally {
    try { handle.closeSync() } catch { /* best-effort */ }
  }
}

const writesArtifacts = () => state.config.writeLockfile || state.config.writeBundle

const messageOf = (cause) => cause?.message ?? cause

// Gives the capture up.
function abort(cause, label = '') {
  if (aborted) return
  aborted = { cause, label }
  // At once, not at exit: a worker may be terminated, and a child killed, before its own.
  if (isChild) aborted.told = sendToRoot(JSON.stringify({ root: state.root, message: String(messageOf(cause)) }), REFUSAL_EXT)
  if (isChild || !writesArtifacts()) return
  failAfterExitHandlers()
  // Again, around what has wrapped it since, as signal-exit does to run its handlers last.
  process.once('beforeExit', failAfterExitHandlers)
  // A handler's process.exit() leaves `exit` at once, by this.
  const { reallyExit } = process
  process.reallyExit = function (code) {
    failAborted()
    return Reflect.apply(reallyExit, this, [Number(code) || process.exitCode])
  }
  if (!saved) return
  // In an exit handler that runs after writeArtifacts(). Said whatever the exit code: what was written is there.
  reportAborted()
  failAborted()
}

function abortOutcome() {
  if (saved) return 'capture aborted after the bundle/lockfile was written, which is incomplete'
  if (!isChild || aborted.told) return 'capture aborted, no bundle/lockfile will be written'
  if (shardForwardingEnabled()) return 'capture aborted, but the run could not be told: its bundle/lockfile may be incomplete'
  return 'not recorded, as nothing a child process or worker loads or reads is without --child-process'
}

function reportAborted() {
  if (abortReported) return
  abortReported = true
  console.warn(`[stasis] ${aborted.label}${abortOutcome()} -- ${messageOf(aborted.cause)}`)
}

// Else a run asked for an artifact it didn't write would pass. A failure of the program's own keeps its exit code, read
// off process, as a preload's handler (--mock's) may have changed the one `exit` was emitted with.
function failAborted() {
  if (!writesArtifacts() || Number(process.exitCode)) return
  reportAborted()
  process.exitCode = 1
}

// The program's own `exit` handlers run after writeArtifacts(), and may reset the exit code: node looks `emit` up on
// process, so the run still fails after the last of them.
function failAfterExitHandlers() {
  const { emit } = process
  process.emit = function (...args) {
    try {
      return Reflect.apply(emit, this, args)
    } finally {
      if (args[0] === 'exit') failAborted()
    }
  }
}

function writeArtifacts() {
  try {
    if (!aborted && shardChannel) mergeChildShards(shardChannel)
    if (aborted) return failAborted()
    // In every mode: write() also VERIFIES in read-only frozen modes.
    state.write()
    // A read-only run persists nothing, so a later first load (another exit handler's) is still attested.
    if (writesArtifacts()) saved = true
  } finally {
    if (shardChannel) {
      try { rmSync(shardChannel.dir, { recursive: true, force: true }) } catch { /* best-effort */ }
    }
  }
}

function initState(root) {
  // The main script, whose entry in the config may give the run's reason (`run:build`).
  state = new State(root, { preload: true, preloadRoot: PRELOAD_ROOT, main: process.argv[1] })

  // AFTER stasis's own fs snapshots, so they never redirect its own reads.
  if (state.config.fs) {
    installFsHooks({
      async: state.config.fs === 'async',
      getState: () => state,
      isLoadingModule: () => loadingModule > 0,
      // Warned at once, as the read itself succeeds.
      markAborted: (err) => {
        abort(err, '--fs: ')
        reportAborted()
      },
    })
  }

  // First: descendants must never fall back to an inherited/attacker-set channel we didn't mint.
  if (!isChild) {
    delete process.env.EXODUS_STASIS_SHARD_DIR
    delete process.env.EXODUS_STASIS_SHARD_KEY
  }
  if (!isChild && shardForwardingEnabled()) {
    try {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519')
      const pubId = publicKey.export({ format: 'jwk' }).x
      const key = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
      // Last, so no later throw leaves the dir behind.
      const dir = mkdtempSync(join(tmpdir(), 'stasis-shard-'))
      shardChannel = { dir, publicKey, pubId }
      process.env.EXODUS_STASIS_SHARD_DIR = dir
      // Rides process.env so every transitive descendant inherits; do NOT scrub it downstream.
      process.env.EXODUS_STASIS_SHARD_KEY = key
    } catch { /* no channel: a child forwards nothing */ }
  }

  // `exit` runs after every beforeExit handler, so it sees strictly more; NOT gated on exit code; fully synchronous.
  process.on('exit', isChild ? writeChildShard : writeArtifacts)

  // jest-worker's forceExit bypasses `exit`. Snapshotted now: a `once` that already ran is invisible to listenerCount.
  // A worker thread gets no signal events, and its process.kill would take down the whole process.
  if (isChild && isMainThread && shardForwardingEnabled() && state.config.shardSignalFlush) {
    const userOwnedSigterm = process.listenerCount('SIGTERM') > 0
    process.once('SIGTERM', () => {
      try {
        writeChildShard()
      } finally {
        if (!userOwnedSigterm && process.listenerCount('SIGTERM') === 0) process.kill(process.pid, 'SIGTERM')
      }
    })
  }

  // Unlike a preload's modules, its addons are in the process whatever the app requires: each is held now.
  for (const [url, loaded] of unheldAddons) holdNativeAddon(url, loaded)
  unheldAddons.clear()
}

const entryURL = (specifier) => (specifier.startsWith('file:') ? specifier : pathToFileURL(resolvePath(specifier)).toString())

function initStateFromPackage(url) {
  const pkg = findPackageJSON(url)
  assert.equal(basename(pkg), 'package.json')
  initState(dirname(pkg))
}

function load(url, context, nextLoad) {
  assert.equal(typeof url, 'string')

  if (url.startsWith('node:')) {
    const result = nextLoad(url, context)
    assert.equal(result.format, 'builtin')
    return result
  }

  // Stashed so a later app edge can promote the module with the exact bytes that executed.
  if (entryUnresolved || infra.has(url)) {
    const reached = upsert(infra, url, () => ({ edges: new Map() }))
    const result = loadCounted(nextLoad, url, context)
    reached.loaded ??= { source: result.source, format: result.format }
    return result
  }

  if (state?.config.loadBundle) {
    if (!inScope(state, url)) return nextLoad(url, context)
    const { source, format } = state.getFile(url)
    // Served as Node's WASM module; a require() of it fails as it does without stasis.
    if (RESOURCE_FORMATS.has(format) && extname(splitSuffix(url)[0]) === WASM_EXT) {
      servedFromBundle.add(url)
      return { source: Buffer.from(source), format: WASM, shortCircuit: true }
    }
    // A transforming preload (`--import tsx`) asks for a '-typescript' file as its post-erasure family.
    if (context.format != null && context.format !== erasedTypeScriptFormat(format)) assert.equal(format, context.format)
    assertNodeFormat(format, url)
    servedFromBundle.add(url)
    return { source: CJS_FORMATS.has(format) ? repairCjsRequire(source) : source, format: context.format ?? format, shortCircuit: true }
  }

  const result = loadCounted(nextLoad, url, context)
  const { format } = result
  assert.notEqual(format, 'builtin')
  const source = format === 'commonjs' ? sourceOrDisk(result.source, url) : result.source

  const isEntry = entryUnseen
  entryUnseen = false
  if (!state) initStateFromPackage(url)

  recording(() => assert.equal(saved, false, `can't record '${url}': the bundle/lockfile is already written`))
  addLoaded(url, source, format, isEntry)

  return result
}

// Node's 'wasm' is no bundle format: the module is recorded as a resource, its bytes, and its edges name none.
const edgeFormat = (format) => (format === WASM ? undefined : format)
const addLoaded = (url, source, format, isEntry) =>
  recording(() => state.addFile(url, format === WASM ? { source: Buffer.from(source), resource: true } : { source, format, isEntry }))

// A preload-executed module's load hook can't re-fire: else a dangling edge ships.
function promoteInfraUrl(url, resolvedAsEntry = false) {
  const { loaded, edges } = infra.get(url) ?? {}
  infra.delete(url)
  if (loaded === undefined) return
  if (!state) initStateFromPackage(url)
  const isEntry = resolvedAsEntry && entryUnseen
  if (isEntry) entryUnseen = false
  addLoaded(url, sourceOrDisk(loaded.source, url), loaded.format ?? undefined, isEntry)
  for (const [specifier, edge] of edges) {
    recording(() => state.addImport(url, specifier, edge.url, edge.context))
    promoteInfraUrl(edge.url)
  }
}

// A preload's CACHED disk-loaded instance shadows what the hooks would serve: allowed only for identical bytes.
function assertInfraMatchesBundle(url) {
  const loaded = infra.get(url)?.loaded
  if (loaded === undefined) { infra.delete(url); return }
  const executed = Buffer.from(sourceOrDisk(loaded.source, url))
  if (!executed.equals(sourceBytes(state.getFile(url).source))) {
    throw new Error(`[stasis] cannot serve '${url}' from the bundle: a preload already executed it from disk, with other bytes`)
  }
}

// Saving attributes isn't supported yet: only `type: 'json'`, of a JSON module.
function assertImportAttributes(importAttributes, url) {
  if (importAttributes === undefined) return
  const expectedAttrs = Object.create(null)
  if (importAttributes.type && extname(new URL(url).pathname) === '.json') expectedAttrs.type = 'json'
  assert.deepStrictEqual(importAttributes, expectedAttrs)
}

const EXCLUDED = Symbol('excludeModules')

// Not `recording`: the program may catch the miss.
function missIfExcluded(specifier, parentURL, url, conditions) {
  const hit = state.excludedModule(url)
  if (hit === undefined) return
  const parent = parentURL.startsWith('file:') ? fileURLToPath(parentURL) : parentURL
  throw Object.assign(new Error(`Cannot find module '${specifier}' imported from ${parent} (${excludedText(hit)})`), { code: conditions.includes('require') ? 'MODULE_NOT_FOUND' : 'ERR_MODULE_NOT_FOUND', [EXCLUDED]: true })
}

function resolve(specifier, context, nextResolve) {
  const { parentURL, conditions, importAttributes } = context
  const infraParent = infra.get(parentURL)
  // A DIRECTORY parent can't shadow an app parent; any other pre-entry parent ([eval]'s import) fails closed below.
  if (infraParent !== undefined || (entryUnresolved && parentURL?.endsWith('/'))) {
    const res = nextResolve(specifier)
    if (!res.url.startsWith('node:')) {
      upsert(infra, res.url, () => ({ edges: new Map() }))
      // Last-write-wins: only the final target can be the one a cached instance pins.
      infraParent?.edges.set(specifier, { url: res.url, context: { conditions, format: edgeFormat(res.format), importAttributes } })
    }
    return res
  }
  if (!parentURL) entryUnresolved = false

  if (isBuiltin(specifier)) {
    const res = nextResolve(specifier)
    assert.equal(res.url, specifier.startsWith('node:') ? specifier : `node:${specifier}`)
    return res
  }

  // Full-scope load serves the entry from the bundle, so state must exist before nextResolve. Found from the entry,
  // as a capture finds it, so a run from another cwd loads the root it recorded to.
  if (!state && !parentURL && process.env.EXODUS_STASIS_BUNDLE === 'load'
      && process.env.EXODUS_STASIS_SCOPE !== 'node_modules') initState(dirname(fileURLToPath(entryURL(specifier))))

  const loadMode = state?.config.loadBundle
  // inScope's inNodeModules(), not a raw substring: a symlinked workspace source is read from disk.
  if (loadMode && (parentURL ? inScope(state, parentURL) : state.config.full)) {
    let url
    let format
    if (parentURL && !specifier.startsWith('file:')) {
      ({ url, format } = state.getImport(parentURL, specifier, { conditions, importAttributes }))
    } else {
      url = entryURL(specifier)
      // A forked child's or a worker's main module isn't a declared CLI entry (getFile still fails closed).
      if (!parentURL && !forkedChild) state.assertEntry(url)
      format = state.getFormat(url)
    }
    assertImportAttributes(importAttributes, url)
    // Friendlier error here; the load gate is the load-bearing one. Metro's code is never served.
    const formatless = GENERIC_FORMATS.has(format) || (RESOURCE_FORMATS.has(format) && FORMATLESS_EXTS.has(extname(splitSuffix(url)[0])))
    if (format != null && !formatless) assertNodeFormat(format, url)
    assertInfraMatchesBundle(url)
    return { url, format: formatless ? undefined : format, importAttributes: undefined, shortCircuit: true }
  }

  const res = nextResolve(specifier)
  const { url, format } = res

  assertImportAttributes(importAttributes, url)
  if (!loadMode) assert.equal(res.importAttributes, undefined)
  if (parentURL) assert.ok(state)
  if (parentURL) missIfExcluded(specifier, parentURL, url, conditions)
  if (loadMode) return res
  // Before promoteInfraUrl, so a URL addImport refuses is never recorded.
  if (parentURL) recording(() => state.addImport(parentURL, specifier, url, { conditions, format: edgeFormat(format), importAttributes }))
  promoteInfraUrl(url, !parentURL)
  return res
}

let installed = false

export function isLoaderInstalled() {
  return installed
}

export function ensureStateForLoader() {
  if (!state) initState(process.cwd())
}

export function install() {
  if (installed) return
  installed = true
  registerHooks({ load, resolve })
  patchCjsResolution()
  patchDlopen()
  // The --fs patches wait for initState: their mode may come from stasis.config.json.
}

// Hashed at load: the process keeps that one loaded, whoever takes it next.
const unheldAddons = new Map()

function holdNativeAddon(url, loaded) {
  if (inScope(state, url)) recording(() => state.assertNativeAddon(url, loaded))
}

// Node loads a native addon from disk past both hooks: require()'s `.node` handler comes down to process.dlopen.
function patchDlopen() {
  const original = process.dlopen
  process.dlopen = function dlopen(module, filename, ...rest) {
    // A bare name is one the system searches for, and no file of the project's.
    if (typeof filename === 'string' && basename(filename) !== filename) {
      const path = resolvePath(filename)
      const url = pathToFileURL(path).toString()
      if (state) {
        holdNativeAddon(url)
      } else if (!unheldAddons.has(url)) {
        try {
          unheldAddons.set(url, sha512integrity(readFileSync(path)))
        } catch { /* the load itself fails on it */ }
      }
    }
    return original.call(this, module, filename, ...rest)
  }
}

// registerHooks doesn't intercept the require() the ESM->CJS translator builds, which resolves against disk.
function patchCjsResolution() {
  const original = Module._resolveFilename
  Module._resolveFilename = function (request, parent, ...rest) {
    const loadMode = state?.config.loadBundle
    const watched = typeof request === 'string' && !isBuiltin(request)
    const parentURL = watched && typeof parent?.filename === 'string' ? pathToFileURL(parent.filename).toString() : undefined
    if (loadMode && watched) {
      if (parentURL !== undefined) {
        if (inScope(state, parentURL)) {
          const resolved = state.resolveBundled(parentURL, request, { conditions: ['require'] })
          if (resolved !== undefined) {
            assertInfraMatchesBundle(pathToFileURL(resolved).toString())
            return resolved
          }
        }
      } else if (isAbsolute(request)) {
        // Node's ESM<->CJS interop re-enters the CJS loader with hooks SKIPPED (commonjs-sync evals, 24.14-24.17).
        const url = pathToFileURL(request).toString()
        if (inScope(state, url) && state.hasFsFileContent(url)) {
          assertInfraMatchesBundle(url)
          return resolvePath(request)
        }
      }
    }
    const resolved = original.call(this, request, parent, ...rest)
    if (state && parentURL !== undefined && (!loadMode || state.config.policy?.excludesModules)) {
      const url = pathToFileURL(resolved).toString()
      // Not a preload's own require()s.
      if (isAbsolute(resolved) && !entryUnresolved && !infra.has(parentURL)) missIfExcluded(request, parentURL, url, ['require'])
      // Capture: require.resolve() and some CJS require()s never fire the resolve hook.
      if (!loadMode) state.observeResolution(parentURL, request, url)
    }
    return resolved
  }

  // The cache fast path can skip _resolveFilename; only _load sees tsx's transplanted require.extensions runs.
  const originalLoad = Module._load
  Module._load = function (request, parent, ...rest) {
    let resolvedUrl
    if (state && typeof request === 'string' && !isBuiltin(request) && typeof parent?.filename === 'string') {
      let resolved
      try {
        resolved = Module._resolveFilename(request, parent, ...rest)
      } catch (error) {
        // Else the cache fast path below can serve what a preload loaded. Any other: original _load raises it.
        if (error?.[EXCLUDED]) throw error
      }
      if (typeof resolved === 'string' && isAbsolute(resolved)) resolvedUrl = pathToFileURL(resolved).toString()
    }
    if (resolvedUrl !== undefined && !state.config.loadBundle) {
      state.observeExecution(resolvedUrl)
      promoteInfraUrl(resolvedUrl)
    }
    const result = originalLoad.call(this, request, parent, ...rest)
    // An attested source the load hook never served ran from DISK: fail closed, before anything trusts the run.
    if (resolvedUrl !== undefined && state.config.loadBundle
        && !servedFromBundle.has(resolvedUrl) && state.isBundledSource(resolvedUrl)) {
      throw new Error(`[stasis] '${resolvedUrl}' executed from disk, bypassing the attested bundle (a preload's require() pipeline)`)
    }
    return result
  }
}
