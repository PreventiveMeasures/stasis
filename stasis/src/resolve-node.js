import Module, { isBuiltin } from 'node:module'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { invalidPackageConfig, packageJSONStat, packageJSONText } from '@exodus/stasis-core/bundle-util'
import { isPlainObject } from '@exodus/stasis-core/util'
import { hostMemo } from './vfs-bundle/lazy.js'

// Node's `createRequire(parent).resolve` over a `host`, as cjs/loader.js and esm/resolve.js do, error codes included, but
// hermetic (no NODE_PATH, ~/.node_modules), and a miss carries `target`, the file it would have resolved to.

const codedError = (code, message) => Object.assign(new Error(message), { code })

const REQUIRE_CONDITIONS = new Set(['require', 'node', 'node-addons', 'module-sync'])

// Node's invalidSegmentRegEx also matches an empty segment, which it only deprecates: no error here.
const deprecatedInvalidSegmentRegEx = /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/iu
const encodedSepRegEx = /%2F|%5C/iu
const EXPORTS_PATTERN = /^((?:@[^/\\%]+\/)?[^./\\%][^/\\%]*)(\/.*)?$/u
export const RELATIVE_REQUEST = /^\.\.?(?:\/|$)/u
// Resolved as a directory only, skipping LOAD_AS_FILE: '.', '..', a './..'-style tail, a trailing '/'.
export const DIR_ONLY_REQUEST = /\/$|(?:^|\/)\.\.?$/u
const RELATIVE_LOOKUP = /^\.(?:$|[./])/u

const isArrayIndex = (key) => {
  const n = Number(key)
  return `${n}` === key && n >= 0 && n < 0xFF_FF_FF_FF
}

function isConditionalExportsMainSugar(exports, pkgPath) {
  if (typeof exports === 'string' || Array.isArray(exports)) return true
  const keys = Object.keys(exports)
  const isSugar = (key) => key === '' || key[0] !== '.'
  const sugar = keys.length > 0 && isSugar(keys[0])
  if (keys.some((key) => isSugar(key) !== sugar)) {
    throw codedError('ERR_INVALID_PACKAGE_CONFIG', `Invalid package config ${pkgPath}. "exports" cannot contain some keys starting with '.' and some not. The exports object must either be an object of package subpath keys or an object of main entry condition name keys only.`)
  }
  return sugar
}

// The key of one `*` that takes `spec`: the longest prefix's, then with `longest` the longest key (Node's
// PATTERN_KEY_COMPARE). With `empty` the `*` may take nothing, as tsc has it.
export function bestPattern(map, spec, { empty = false, longest = true } = {}) {
  let best = null
  for (const key of Object.keys(map)) {
    const star = key.indexOf('*')
    if (star === -1 || key.indexOf('*', star + 1) !== -1) continue
    const suffix = key.slice(star + 1)
    if (spec.length < key.length - (empty ? 1 : 0) || !spec.startsWith(key.slice(0, star)) || !spec.endsWith(suffix)) continue
    if (best === null || star > best.star || (longest && star === best.star && key.length > best.key.length)) {
      best = { key, star, wildcard: spec.slice(star, spec.length - suffix.length) }
    }
  }
  return best
}

// Up from `dir`, never out of a node_modules.
export function* packageDirs(dir) {
  for (; basename(dir) !== 'node_modules'; dir = dirname(dir)) {
    yield dir
    if (dirname(dir) === dir) return
  }
}

function parsePackageName(specifier, base) {
  const isScoped = specifier[0] === '@'
  const packageName = specifier.split('/', isScoped ? 2 : 1).join('/')
  if ((isScoped && !packageName.includes('/')) || /^\.|%|\\/u.test(packageName)) {
    throw codedError('ERR_INVALID_MODULE_SPECIFIER', `Invalid module "${specifier}" is not a valid package name imported from ${fileURLToPath(base)}`)
  }
  return { packageName, packageSubpath: `.${specifier.slice(packageName.length)}`, isScoped }
}

export function createNodeResolver(host) {
  const parsePackage = (pjsonPath) => {
    let stat
    try {
      stat = packageJSONStat(host, pjsonPath)
    } catch (err) {
      return err
    }
    if (!stat?.isFile()) return { exists: false }
    let data
    try {
      data = JSON.parse(packageJSONText(host.readFile(pjsonPath)))
    } catch (cause) {
      return codedError('ERR_INVALID_PACKAGE_CONFIG', `Invalid package config ${pjsonPath}: ${cause.message}`)
    }
    if (!isPlainObject(data)) return invalidPackageConfig(pjsonPath)
    const string = (value) => (typeof value === 'string' ? value : undefined)
    const map = (value) => (typeof value === 'string' || (typeof value === 'object' && value !== null) ? value : undefined)
    return { exists: true, path: pjsonPath, name: string(data.name), main: string(data.main), exports: map(data.exports), imports: map(data.imports) }
  }
  const packages = hostMemo(host)
  const readPackage = (pjsonPath) => {
    const pkg = packages(pjsonPath, () => parsePackage(pjsonPath))
    if (pkg instanceof Error) throw pkg
    return pkg
  }

  const readPackageScope = (checkPath) => packageDirs(dirname(checkPath)).map((dir) => readPackage(join(dir, 'package.json'))).find((pkg) => pkg.exists) ?? null

  const stat = (p) => {
    const st = host.stat(p)
    return st === null ? -1 : st.isDirectory() ? 1 : 0
  }
  const tryFile = (p) => (stat(p) === 0 ? host.realpath(p) : false)
  const tryExtensions = (base, exts) => {
    for (const ext of exts) {
      const hit = tryFile(base + ext)
      if (hit) return hit
    }
    return false
  }
  const tryPackage = (requestPath, exts, originalPath) => {
    const pkg = readPackage(join(requestPath, 'package.json'))
    const index = () => tryExtensions(resolve(requestPath, 'index'), exts)
    if (!pkg.exists || !pkg.main) return index()
    const filename = resolve(requestPath, pkg.main)
    const actual = tryFile(filename) || tryExtensions(filename, exts) || tryExtensions(resolve(filename, 'index'), exts) || index()
    if (actual) return actual
    throw Object.assign(
      codedError('MODULE_NOT_FOUND', `Cannot find module '${filename}'. Please verify that the package.json has a valid "main" entry`),
      { path: join(requestPath, 'package.json'), requestPath: originalPath, target: filename },
    )
  }

  const fileExists = (url) => stat(fileURLToPath(url)) === 0

  const throwInvalidPackageTarget = (subpath, target, packageJSONUrl, internal) => {
    const rel = fileURLToPath(new URL('.', packageJSONUrl))
    const t = typeof target === 'string' ? target : JSON.stringify(target)
    throw codedError('ERR_INVALID_PACKAGE_TARGET',
      internal
        ? `Invalid "imports" target ${t} defined for '${subpath}' in the package config ${rel}package.json`
        : `Invalid "exports" ${subpath === '.' ? 'main' : 'target'} ${t} defined for '${subpath}' in the package config ${rel}package.json`)
  }

  const resolvePackageTargetString = (target, subpath, match, packageJSONUrl, pattern, internal, conditions) => {
    if (subpath !== '' && !pattern && !target.endsWith('/')) throwInvalidPackageTarget(match, target, packageJSONUrl, internal)
    if (!target.startsWith('./')) {
      if (internal && !target.startsWith('../') && !target.startsWith('/') && !URL.canParse(target)) {
        return packageResolve(pattern ? target.replaceAll('*', () => subpath) : target + subpath, packageJSONUrl, conditions)
      }
      throwInvalidPackageTarget(match, target, packageJSONUrl, internal)
    }
    if (deprecatedInvalidSegmentRegEx.test(target.slice(2))) throwInvalidPackageTarget(match, target, packageJSONUrl, internal)
    const resolved = new URL(target, packageJSONUrl)
    if (!resolved.pathname.startsWith(new URL('.', packageJSONUrl).pathname)) throwInvalidPackageTarget(match, target, packageJSONUrl, internal)
    if (subpath === '') return resolved
    if (deprecatedInvalidSegmentRegEx.test(subpath)) {
      const request = pattern ? match.replace('*', subpath) : match + subpath
      throw codedError('ERR_INVALID_MODULE_SPECIFIER', `Invalid module "${request}" request is not a valid match in pattern "${match}" for the "${internal ? 'imports' : 'exports'}" resolution of ${fileURLToPath(packageJSONUrl)}`)
    }
    if (pattern) return new URL(resolved.href.replaceAll('*', () => subpath))
    return new URL(subpath, resolved)
  }

  const resolvePackageTarget = (packageJSONUrl, target, subpath, packageSubpath, pattern, internal, conditions) => {
    if (typeof target === 'string') {
      return resolvePackageTargetString(target, subpath, packageSubpath, packageJSONUrl, pattern, internal, conditions)
    }
    if (Array.isArray(target)) {
      if (target.length === 0) return null
      let lastException
      for (const item of target) {
        let resolved
        try {
          resolved = resolvePackageTarget(packageJSONUrl, item, subpath, packageSubpath, pattern, internal, conditions)
        } catch (e) {
          lastException = e
          if (e.code === 'ERR_INVALID_PACKAGE_TARGET') continue
          throw e
        }
        if (resolved === undefined) continue
        if (resolved === null) {
          lastException = null
          continue
        }
        return resolved
      }
      if (lastException == null) return lastException
      throw lastException
    }
    if (typeof target === 'object' && target !== null) {
      const keys = Object.keys(target)
      if (keys.some(isArrayIndex)) {
        throw codedError('ERR_INVALID_PACKAGE_CONFIG', `Invalid package config ${fileURLToPath(packageJSONUrl)}. "exports" cannot contain numeric property keys.`)
      }
      for (const key of keys) {
        if (key !== 'default' && !conditions.has(key)) continue
        const resolved = resolvePackageTarget(packageJSONUrl, target[key], subpath, packageSubpath, pattern, internal, conditions)
        if (resolved !== undefined) return resolved
      }
      return undefined
    }
    if (target === null) return null
    throwInvalidPackageTarget(packageSubpath, target, packageJSONUrl, internal)
  }

  // The target of `key` itself, else of the pattern of `map` that takes it.
  const resolveKey = (map, key, packageJSONUrl, internal, conditions) => {
    if (Object.hasOwn(map, key) && !key.includes('*') && !key.endsWith('/')) return resolvePackageTarget(packageJSONUrl, map[key], '', key, false, internal, conditions)
    const match = bestPattern(map, key)
    return match && resolvePackageTarget(packageJSONUrl, map[match.key], match.wildcard, match.key, true, internal, conditions)
  }

  const packageExportsResolve = (packageJSONUrl, packageSubpath, packageConfig, conditions) => {
    let exports = packageConfig.exports
    if (isConditionalExportsMainSugar(exports, fileURLToPath(packageJSONUrl))) exports = { '.': exports }
    const resolved = resolveKey(exports, packageSubpath, packageJSONUrl, false, conditions)
    if (resolved != null) return resolved
    const pkgPath = fileURLToPath(new URL('.', packageJSONUrl))
    throw codedError('ERR_PACKAGE_PATH_NOT_EXPORTED',
      packageSubpath === '.'
        ? `No "exports" main defined in ${pkgPath}package.json`
        : `Package subpath '${packageSubpath}' is not defined by "exports" in ${pkgPath}package.json`)
  }

  const packageImportsResolve = (name, base, conditions) => {
    // `#/x` is merely "not defined" in Node 24, so it is not screened here.
    if (name === '#' || name.endsWith('/')) {
      throw codedError('ERR_INVALID_MODULE_SPECIFIER', `Invalid module "${name}" is not a valid internal imports specifier name imported from ${fileURLToPath(base)}`)
    }
    const packageConfig = readPackageScope(fileURLToPath(base))
    const packageJSONUrl = packageConfig ? pathToFileURL(packageConfig.path) : undefined
    const imports = packageConfig?.imports
    if (imports) {
      const resolved = resolveKey(imports, name, packageJSONUrl, true, conditions)
      if (resolved != null) return resolved
    }
    throw codedError('ERR_PACKAGE_IMPORT_NOT_DEFINED',
      `Package import specifier "${name}" is not defined${packageJSONUrl ? ` in package ${fileURLToPath(packageJSONUrl)}` : ''} imported from ${fileURLToPath(base)}`)
  }

  const legacyMainResolve = (packageJSONUrl, { main }, base) => {
    const mains = main === undefined ? [] : ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node'].map((suffix) => `./${main}${suffix}`)
    const found = [...mains, './index.js', './index.json', './index.node'].values().map((guess) => new URL(guess, packageJSONUrl)).find(fileExists)
    if (found !== undefined) return found
    const target = main === undefined ? {} : { target: fileURLToPath(new URL(`./${main}`, packageJSONUrl)) }
    throw Object.assign(codedError('ERR_MODULE_NOT_FOUND', `Cannot find package '${fileURLToPath(new URL('.', packageJSONUrl))}' imported from ${fileURLToPath(base)}`), target)
  }

  // ESM-style bare resolution, reached only through a bare `imports` target (`"#x": "dep"`).
  const packageResolve = (specifier, base, conditions) => {
    if (isBuiltin(specifier)) return new URL(`node:${specifier}`)
    const { packageName, packageSubpath, isScoped } = parsePackageName(specifier, base)
    const scope = readPackageScope(fileURLToPath(base))
    if (scope && scope.exports != null && scope.name === packageName) {
      return packageExportsResolve(pathToFileURL(scope.path), packageSubpath, scope, conditions)
    }
    let packageJSONUrl = new URL(`./node_modules/${packageName}/package.json`, base)
    let packageJSONPath = fileURLToPath(packageJSONUrl)
    let lastPath
    do {
      if (stat(packageJSONPath.slice(0, -'/package.json'.length)) !== 1) {
        lastPath = packageJSONPath
        packageJSONUrl = new URL(`${isScoped ? '../../../../node_modules/' : '../../../node_modules/'}${packageName}/package.json`, packageJSONUrl)
        packageJSONPath = fileURLToPath(packageJSONUrl)
        continue
      }
      const packageConfig = readPackage(packageJSONPath)
      if (packageConfig.exports != null) return packageExportsResolve(packageJSONUrl, packageSubpath, packageConfig, conditions)
      if (packageSubpath === '.') return legacyMainResolve(packageJSONUrl, packageConfig, base)
      return new URL(packageSubpath, packageJSONUrl)
    } while (packageJSONPath.length !== lastPath.length)
    throw codedError('ERR_MODULE_NOT_FOUND', `Cannot find package '${packageName}' imported from ${fileURLToPath(base)}`)
  }

  const createEsmNotFoundErr = (request, path) => Object.assign(codedError('MODULE_NOT_FOUND', `Cannot find module '${request}'`), path ? { path } : {})

  // finalizeEsmResolution: an ESM "not found" becomes MODULE_NOT_FOUND naming `request`.
  const viaEsm = (resolveUrl, request, errPath, parentPath, pkgDir) => {
    let resolved
    try {
      resolved = resolveUrl()
    } catch (e) {
      if (e.code === 'ERR_MODULE_NOT_FOUND') throw Object.assign(createEsmNotFoundErr(request, errPath), e.target === undefined ? {} : { target: e.target })
      throw e
    }
    if (resolved.protocol === 'node:') throw codedError('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file')
    if (encodedSepRegEx.test(resolved.href)) {
      throw codedError('ERR_INVALID_MODULE_SPECIFIER', `Invalid module "${resolved.href}" must not include encoded "/" or "\\" characters imported from ${parentPath}`)
    }
    const filename = fileURLToPath(resolved)
    const actual = tryFile(filename)
    if (actual) return actual
    throw Object.assign(createEsmNotFoundErr(filename, resolve(pkgDir, 'package.json')), { target: filename })
  }

  const trySelf = (parentPath, request, conditions) => {
    const pkg = readPackageScope(parentPath)
    if (!pkg || pkg.exports == null || pkg.name === undefined || (request !== pkg.name && !request.startsWith(`${pkg.name}/`))) return false
    return viaEsm(() => packageExportsResolve(pathToFileURL(pkg.path), `.${request.slice(pkg.name.length)}`, pkg, conditions), request, pkg.path, parentPath, dirname(pkg.path))
  }

  const resolveExports = (nmPath, request, conditions) => {
    const m = EXPORTS_PATTERN.exec(request)
    if (!m) return false
    const [, name, expansion = ''] = m
    const pkgPath = resolve(nmPath, name)
    const pkg = readPackage(`${pkgPath}/package.json`)
    if (!pkg.exists || pkg.exports == null) return false
    return viaEsm(() => packageExportsResolve(pathToFileURL(pkg.path), `.${expansion}`, pkg, conditions), request, pkg.path, null, pkgPath)
  }

  const findPath = (request, paths, conditions) => {
    const absoluteRequest = isAbsolute(request)
    if (absoluteRequest) paths = ['']
    const trailingSlash = DIR_ONLY_REQUEST.test(request)
    const insidePath = !(RELATIVE_REQUEST.test(request) && normalize(request).startsWith('..'))
    const exts = Object.keys(Module._extensions)
    for (const curPath of paths) {
      if (insidePath && curPath && stat(curPath) < 1) continue
      if (!absoluteRequest) {
        const exportsResolved = resolveExports(curPath, request, conditions)
        if (exportsResolved) return exportsResolved
      }
      const basePath = resolve(curPath, request)
      const rc = stat(basePath)
      let filename = false
      if (!trailingSlash) filename = (rc === 0 && host.realpath(basePath)) || tryExtensions(basePath, exts)
      if (!filename && rc === 1) filename = tryPackage(basePath, exts, request)
      if (filename) return filename
    }
    return false
  }

  const notFound = (request, parentFile) => Object.assign(codedError('MODULE_NOT_FOUND', `Cannot find module '${request}'\nRequire stack:\n- ${parentFile}`), { requireStack: [parentFile] })
  const packageMiss = (request, paths) => {
    const name = !RELATIVE_LOOKUP.test(request) && !isAbsolute(request) && EXPORTS_PATTERN.exec(request)?.[1]
    const at = name ? paths.find((curPath) => stat(resolve(curPath, name)) === 1) : undefined
    return at === undefined ? {} : { target: resolve(at, request) }
  }

  const resolveFilename = (parentFile, request, conditions, builtins) => {
    if (builtins && isBuiltin(request)) return request
    if (request === '') throw notFound(request, parentFile)
    if (request[0] === '#') {
      const pkg = readPackageScope(parentFile)
      if (pkg?.imports != null) return viaEsm(() => packageImportsResolve(request, pathToFileURL(parentFile), conditions), request, undefined, parentFile, dirname(pkg.path))
    }
    const paths = RELATIVE_LOOKUP.test(request) ? [dirname(parentFile)] : Module._nodeModulePaths(dirname(parentFile))
    const hit = trySelf(parentFile, request, conditions) || findPath(request, paths, conditions)
    if (hit) return hit
    throw Object.assign(notFound(request, parentFile), packageMiss(request, paths))
  }

  // As Node's Module._pathCache: the tree is immutable for the build.
  const memo = hostMemo(host)

  return {
    // `builtins: false`, for a target without Node builtins: a bare builtin name is the installed package so named.
    resolve(parentFile, request, conditions = REQUIRE_CONDITIONS, { builtins = true } = {}) {
      parentFile = resolve(parentFile)
      if (!(conditions instanceof Set)) conditions = new Set(conditions)
      const key = `${dirname(parentFile)}\0${request}\0${[...conditions].join(',')}${builtins ? '' : '\0nobuiltins'}`
      return memo(key, () => resolveFilename(parentFile, request, conditions, builtins))
    },
  }
}
