import { Stats, existsSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PluginState, fileURL, resolvePluginState } from './plugins.js'
import { realReadFileSync, servedByBundle, sourceBytes } from '@exodus/stasis-core/state-util'
import { isPathWithin, upsert } from '@exodus/stasis-core/util'

const require = createRequire(import.meta.url)

const subpathOriginals = new Map()
const edgeKey = (importerAbsolute, request) => `${importerAbsolute}\u0000${request}`

const PATCHED = Symbol('stasis.modresolver.patched')

// webpack's resolver needs only existence and size; fs.Stats derives is*() from `mode` and dates from the *Ms fields.
function bundleStat(size, isDir = false) {
  return Object.assign(Object.create(Stats.prototype), {
    mode: isDir ? 0o040755 : 0o100644,
    size,
    atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0,
    uid: 0, gid: 0, ino: 0, nlink: 1, rdev: 0, blksize: 4096, blocks: 0, dev: 0,
  })
}

export class StasisWebpack {
  #stasis
  // The compilers this instance drives, final by the first `done`: N for a MultiCompiler, whose write is deferred.
  #captureApplyCount = 0
  #deferredWriteArmed = false
  #deferredWriteDirty = false

  constructor(options = {}) {
    this.#stasis = new PluginState('StasisWebpack', 'webpack', resolvePluginState('StasisWebpack', options, process.cwd()).state)
  }

  apply(compiler) {
    const { state } = this.#stasis
    if (!state) return
    if (state.config.loadBundle) this.#applyLoadMode(compiler)
    else this.#applyCaptureMode(compiler)
  }

  // KNOWN LIMITATION: a package.json the resolver reads that no family bundle carries fails closed, as does, in full
  // scope, a loader in the project's root.
  #applyLoadMode(compiler) {
    const { state } = this.#stasis
    const orig = compiler.inputFileSystem
    const served = (p) => typeof p === 'string' && p !== '' && servedByBundle(state, p)
    const family = state.parent ? [state, state.parent] : [state]
    const ownerOf = (url) => family.find((s) => s.getFsStat(url) !== undefined)
    // getFile's throw on a miss is the fail-closed gate.
    const fromBundle = (p, callback, answer) => {
      const url = fileURL(p)
      try {
        return callback(null, answer((ownerOf(url) ?? state).getFile(url).source))
      } catch (err) {
        return callback(err)
      }
    }

    const wrappedReadFile = (p, options, callback) => {
      if (typeof options === 'function') { callback = options; options = undefined }
      if (served(p)) return fromBundle(p, callback, sourceBytes)
      // CachedInputFileSystem.readFile is (path, callback): an undefined middle arg would land in the callback slot.
      return options === undefined ? orig.readFile(p, callback) : orig.readFile(p, options, callback)
    }
    const wrappedStat = (p, callback) => {
      if (!served(p)) return orig.stat(p, callback)
      // The resolver stat()s the dirs it walks, which have no bundle content but an existence record.
      const url = fileURL(p)
      if (ownerOf(url)?.getFsStat(url) === 'directory') return callback(null, bundleStat(0, true))
      return fromBundle(p, callback, (src) => bundleStat(Buffer.byteLength(src)))
    }
    // A Proxy, not Object.assign: CachedInputFileSystem keeps its state on `this`, so forwarded calls keep orig.
    compiler.inputFileSystem = new Proxy(orig, {
      get(target, prop) {
        if (prop === 'readFile') return wrappedReadFile
        if (prop === 'stat') return wrappedStat
        const v = Reflect.get(target, prop, target)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })

    compiler.hooks.normalModuleFactory.tap('Stasis', (nmf) => {
      // Last, by its stage: a sibling's hook (NormalModuleReplacementPlugin, IgnorePlugin) matches the request as
      // written, and at capture the edge was recorded by what it left.
      nmf.hooks.beforeResolve.tap({ name: 'Stasis', stage: 100 }, (data) => {
        if (!data) return // ignored: webpack 4's IgnorePlugin hands on null
        const { request } = data
        const issuer = data.contextInfo?.issuer
        if (!issuer || !path.isAbsolute(issuer) || !isPathWithin(state.root, issuer)) return
        // SECURITY: never consult getImport for a builtin, so a tampered bundle can't redirect `fs`.
        if (isBuiltin(request)) return
        const resolved = this.#stasis.attestedImport(issuer, request)
        if (resolved === undefined) return
        const target = fileURLToPath(resolved.url)
        // node_modules scope: the project's own files, and what they import of each other, are the disk's, but a package
        // they import is the bundle's, and need not be on disk.
        if (!served(issuer) && !served(target)) return
        // The stat wrapper then reports it exists. The edge leads to the file alone: the request's inline loaders and
        // query apply to it as they did at capture.
        const start = request.lastIndexOf('!') + 1
        const query = request.indexOf('?', start)
        data.request = `${request.slice(0, start)}${target}${query === -1 ? '' : request.slice(query)}`
      })
    })
  }

  // webpack 4's enhanced-resolve has no imports field, so babel-plugin-module-resolver rewrites '#app/abc.js' before
  // the parser and afterResolve sees only the rewrite; the edge must be keyed by the portable original.
  #patchModuleResolver() {
    const paths = [this.#stasis.state.root, process.cwd()]
    for (const [sub, prop] of [['babel-plugin-module-resolver/lib/mapPath', 'default'], ['babel-plugin-module-resolver/lib/utils', 'mapPathString']]) {
      let mod
      try {
        mod = require(require.resolve(sub, { paths }))
      } catch {
        continue // absent, or a major without this submodule
      }
      const original = mod?.[prop]
      if (typeof original !== 'function' || original[PATCHED]) continue
      const wrapped = function stasisModuleResolverHook(nodePath, state) {
        const before = nodePath?.node?.value
        const result = original.apply(this, arguments)
        try {
          const after = nodePath?.node?.value
          const importer = state?.file?.opts?.filename
          if (typeof before === 'string' && before.startsWith('#') &&
              typeof after === 'string' && after !== before && typeof importer === 'string') {
            upsert(subpathOriginals, edgeKey(path.resolve(importer), after), () => new Set()).add(before)
          }
        } catch {
          // A recorder fault must never break the build: the rewrite already ran.
        }
        return result
      }
      wrapped[PATCHED] = true
      mod[prop] = wrapped
    }
  }

  #applyCaptureMode(compiler) {
    const stasis = this.#stasis
    this.#captureApplyCount += 1
    // apply() runs at webpack() construction, before compiler.run(), so before any afterResolve.
    this.#patchModuleResolver()
    compiler.hooks.normalModuleFactory.tap('Stasis', (nmf) => {
      // webpack 4 reuses rrd.context.issuer across factory calls, so by afterResolve it can hold an earlier
      // resolution's; beforeResolve's is fresh, by dep[0].
      const issuerByDep = new WeakMap()
      nmf.hooks.beforeResolve.tap('Stasis', (data) => {
        const dep = data?.dependencies?.[0]
        const issuer = data?.contextInfo?.issuer
        if (dep && issuer) issuerByDep.set(dep, issuer)
      })

      nmf.hooks.afterResolve.tap('Stasis', (data) => {
        // webpack 5 nests rawRequest/resourceResolveData under createData.
        const cd = data.createData ?? data
        // No on-disk file to hash: data: URIs, null-loader stubs.
        const filePath = cd.resourceResolveData?.path
        if (!filePath || !path.isAbsolute(filePath) || !existsSync(filePath)) return
        const kind = stasis.classify(filePath)
        // rrd.context.issuer is webpack 4's alone, removed in enhanced-resolve 5.
        const dep = data.dependencies?.[0]
        const issuer = (dep && issuerByDep.get(dep)) ?? data.contextInfo?.issuer ?? cd.resourceResolveData?.context?.issuer
        const isEntry = !issuer
        const rawRequest = cd.rawRequest ?? data.rawRequest
        if (kind === 'code' && !isEntry) {
          const importer = path.resolve(issuer)
          for (const specifier of subpathOriginals.get(edgeKey(importer, rawRequest)) ?? [rawRequest]) {
            stasis.addImport(importer, specifier, filePath)
          }
        }
        if (stasis.claim(filePath)) stasis.addFile(filePath, realReadFileSync(filePath), kind, isEntry)
      })
    })

    // watchRun fires only under compiler.watch(), before the first build, so this refuses the whole session.
    compiler.hooks.watchRun.tap('Stasis', () => {
      throw new Error(
        'StasisWebpack: watch mode is not supported for capture -- run a one-shot build'
      )
    })

    if (stasis.ownsWrite) {
      compiler.hooks.done.tap('Stasis', (stats) => {
        if (stats.hasErrors()) return
        // `done` fires per child of a MultiCompiler: one write, not N brotli passes over a growing bundle.
        if (this.#captureApplyCount === 1) stasis.state.write()
        else this.#deferWrite()
      })
    }
  }

  // exit is the sync backstop for process.exit(). KNOWN LIMITATION: a signal death bypasses both, as the preload's.
  #deferWrite() {
    this.#deferredWriteDirty = true
    if (this.#deferredWriteArmed) return
    this.#deferredWriteArmed = true
    const flush = () => {
      if (!this.#deferredWriteDirty) return
      this.#stasis.state.write() // on a throw, dirty stays set so exit retries
      this.#deferredWriteDirty = false
    }
    process.on('beforeExit', flush)
    process.on('exit', flush)
  }
}
