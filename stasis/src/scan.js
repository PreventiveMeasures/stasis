import { basename, dirname, extname, join, resolve as resolvePath, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire, isBuiltin } from 'node:module'
import { totalmem } from 'node:os'
import assert from 'node:assert/strict'
import { isUtf8 } from 'node:buffer'
import { packageType, readJson } from '@exodus/stasis-core/bundle-util'
import { excludedText } from '@exodus/stasis-core/policy'
import { classifyExtension, classifyFormat, JS_EXTENSIONS, nestedMap, relativeEscapes, stylesheetFormat, upsert } from '@exodus/stasis-core/util'
import { CSS_KINDS, createCssResolver, cssRequests, cssSpecifiers } from './css.js'
import { resolveConditions } from './resolve-fields.js'
import { inNodeModules, isPathRequest, locatePackage, outsideNodeModules, ownPackage, realpathOr, resolveTypescriptFallback, typescriptAliasTargets, typescriptSource } from './resolve-typescript.js'
import { RELATIVE_REQUEST } from './resolve-node.js'
import { branchFolder, parseDefine } from './define.js'
import { diskHost } from '@exodus/stasis-core/host'
import { hostMemo } from './vfs-bundle/lazy.js'
import { FLOW_EXTS, hasFlowPragma, stripFlow } from './flow.js'

// Static require/import graph walker: parses source, never loads or executes user code.

const RESOLVABLE_EXTS = new Set([...JS_EXTENSIONS, '.json'])
export const isResolvableExt = (ext) => RESOLVABLE_EXTS.has(ext)
// Not .ts: TypeScript's `<T>` generics collide with JSX, so tsc and oxc reserve JSX for .tsx.
const JSX_EXTS = new Set(['.js', '.cjs', '.mjs'])

const TS_EXTS = new Set(['.ts', '.cts', '.mts', '.tsx'])

// Node instantiates `./dep.mjs?a` apart from `./dep.mjs`, which --bundle=load would serve as one instance.
const SUFFIXED_MODULE = 'a query or fragment on a JS or JSON module, which Node loads as a module of its own'

const EXCLUDED_REASON = 'excluded by excludeModules'
// Those of the css-loader resolver resolving a stylesheet's edge.
const CSS_IMPORT_CONDITIONS = new Set(['style'])
const CSS_URL_CONDITIONS = new Set(['asset'])

// Raw transfer reserves 6 GiB: Linux refuses a mapping past RAM and swap, so a smaller machine throws, or under Node 26
// kills a worker past any catch. Vercel's functions (VERCEL_ENV, set in its builds too) are that small machine.
const RAW_TRANSFER_MEMORY = 8 * 2 ** 30
export const rawTransferFits = (memory = Math.min(totalmem(), process.constrainedMemory() || Infinity), env = process.env) =>
  env.VERCEL_ENV === undefined && memory >= RAW_TRANSFER_MEMORY

// Lazy, so non-JS bundlers don't load native oxc. Raw transfer spares parsing an AST's JSON, slower than the source.
let _parser
export function getParser() {
  if (_parser === undefined) {
    const oxc = createRequire(import.meta.url)('oxc-parser')
    _parser = oxc.rawTransferSupported() && rawTransferFits() ? { ...oxc, parseSync: (file, source, options) => oxc.parseSync(file, source, { experimentalRawTransfer: true, ...options }) } : oxc
  }
  return _parser
}

export const syntaxErrors = (parsed) => (parsed.errors ?? []).filter((e) => e.severity !== 'Warning' && e.severity !== 'Advice')

export function literalSpec(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) return node.quasis[0].value.cooked
  return null
}

// The specifier without its query or fragment (`./logo.svg?react`, `./worker.js?worker&url`), as Vite, esbuild and
// webpack resolve one; null where it has none. A leading `#` names an `imports` entry, no fragment.
export function withoutSuffix(spec) {
  const at = spec.slice(1).search(/[?#]/u)
  return at === -1 ? null : spec.slice(0, at + 1)
}

// No path spells it.
const HOLE = '\0'
const NATIVE_EXT = '.node'

function spelledParts(node, parts = []) {
  if (node.type === 'ParenthesizedExpression') return spelledParts(node.expression, parts)
  if (node.type === 'Literal' && typeof node.value === 'string') {
    parts.push(node.value)
  } else if (node.type === 'TemplateLiteral') {
    for (const [i, quasi] of node.quasis.entries()) {
      parts.push(quasi.value.cooked)
      if (i < node.expressions.length) spelledParts(node.expressions[i], parts)
    }
  } else if (node.type === 'BinaryExpression' && node.operator === '+') {
    spelledParts(node.left, parts)
    spelledParts(node.right, parts)
  } else {
    parts.push(null)
  }
  return parts
}

function nativePattern(node) {
  const parts = spelledParts(node)
  if (!parts.includes(null) || parts.some((part) => part?.includes(HOLE))) return null
  const path = parts.map((part) => part ?? HOLE).join('')
  return RELATIVE_REQUEST.test(path) && path.endsWith(NATIVE_EXT) ? path : null
}

const NODE_GYP_BUILD = 'node-gyp-build'

// `require('node-gyp-build')(__dirname)`, as bufferutil and utf-8-validate load their addon.
const loadsPrebuilds = ({ callee, arguments: args }) =>
  callee.type === 'CallExpression' && callee.callee.type === 'Identifier' && callee.callee.name === 'require' &&
  literalSpec(callee.arguments[0]) === NODE_GYP_BUILD && args.length === 1 && args[0].type === 'Identifier' && args[0].name === '__dirname'

// What code names to load or read without importing it: `require.resolve('x')`, its resolution recorded as a require()'s
// is (a run observes it), and `new URL('./x.wasm', import.meta.url)`, the file it names carried whole, as a bundler
// takes it for an asset. Neither one's miss is a load-time failure.
export const RESOLVE_KIND = 'require-resolve'
export const URL_KIND = 'url'
export const REQUIRE_KINDS = new Set(['require', RESOLVE_KIND])

const unwrapped = (node) => {
  while (node?.type === 'ParenthesizedExpression') node = node.expression
  return node
}
const isNamed = (node, name) => node?.type === 'Identifier' && node.name === name
const propertyNamed = (node, name) => node.type === 'MemberExpression' && !node.computed && isNamed(node.property, name)

const isImportMeta = (node, name) => {
  node = unwrapped(node)
  return node?.type === 'MemberExpression' && propertyNamed(node, name) && node.object.type === 'MetaProperty' &&
    isNamed(node.object.meta, 'import') && isNamed(node.object.property, 'meta')
}
const isImportMetaUrl = (node) => isImportMeta(node, 'url')

// Of `createRequire(…)`, `<ns>.createRequire(…)` or `(0, <ns>.createRequire)(…)` as a bundler's output calls it:
// 'own' given the module itself (`import.meta.url`, `import.meta.filename`, `__filename`), which a scan resolves
// from; 'foreign' given any other base, which it can't; else null.
function createdRequire(node) {
  node = unwrapped(node)
  if (node?.type !== 'CallExpression') return null
  let callee = unwrapped(node.callee)
  if (callee.type === 'SequenceExpression') callee = unwrapped(callee.expressions.at(-1))
  if (!isNamed(callee, 'createRequire') && !propertyNamed(callee, 'createRequire')) return null
  const [base] = node.arguments
  return isImportMetaUrl(base) || isImportMeta(base, 'filename') || isNamed(unwrapped(base), '__filename') ? 'own' : 'foreign'
}

// A file beside the module or below its parent directories, never a directory, the root, another host or a scheme's.
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu
const fileUrlSpec = (spec) => spec !== null && spec !== '' && !URL_SCHEME.test(spec) && !/^[/\\]/u.test(spec) &&
  !/(?:^|\/)\.{0,2}(?:[?#].*)?$/u.test(spec)

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
const SCOPE_SKIP_KEYS = new Set(['type', 'loc', 'range', 'start', 'end', 'typeAnnotation', 'returnType', 'typeParameters', 'typeArguments'])

function patternNames(node, names = []) {
  if (!node) return names
  if (node.type === 'Identifier') names.push(node.name)
  else if (node.type === 'ObjectPattern') for (const p of node.properties) patternNames(p.type === 'RestElement' ? p.argument : p.value, names)
  else if (node.type === 'ArrayPattern') for (const e of node.elements) patternNames(e, names)
  else if (node.type === 'AssignmentPattern') patternNames(node.left, names)
  else if (node.type === 'RestElement') patternNames(node.argument, names)
  else if (node.type === 'TSParameterProperty') patternNames(node.parameter, names)
  return names
}

// The calls through a name a createRequire() call of the module's own binds (`const r = createRequire(import.meta.url)`,
// or minified, `let e=F.createRequire(import.meta.url)`): `r('x')` a require()'s, `r.resolve('x')` a
// require.resolve()'s; null for a `require.resolve('x')` through one of another base, which resolves elsewhere. By the
// function declaring the name, its blocks one scope: one declaring it otherwise too binds nothing taken for it.
function createdRequireCalls(program) {
  const scopes = new Map()
  const declare = (scope, name, bound) => {
    const names = upsert(scopes, scope, () => new Map())
    names.set(name, names.has(name) && names.get(name) !== bound ? 'other' : bound)
  }
  const declarations = (node, scope) => {
    if (Array.isArray(node)) {
      for (const child of node) declarations(child, scope)
      return
    }
    if (!node || typeof node !== 'object' || typeof node.type !== 'string' || node.declare === true) return
    if (FUNCTION_TYPES.has(node.type)) {
      if (node.type === 'FunctionDeclaration' && node.id) declare(scope, node.id.name, 'other')
      // A function expression's own name is bound within it.
      if (node.type !== 'FunctionDeclaration' && node.id) declare(node, node.id.name, 'other')
      for (const param of node.params) for (const name of patternNames(param)) declare(node, name, 'other')
      declarations(node.params, node)
      declarations(node.body, node)
      return
    }
    if (node.type === 'VariableDeclarator') {
      const created = node.id.type === 'Identifier' ? createdRequire(node.init) : null
      for (const name of patternNames(node.id)) declare(scope, name, created ?? 'other')
    } else if (node.type === 'ClassDeclaration' && node.id) declare(scope, node.id.name, 'other')
    else if (node.type === 'CatchClause') for (const name of patternNames(node.param)) declare(scope, name, 'other')
    else if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') declare(scope, node.local.name, 'other')
    for (const key of Object.keys(node)) if (!SCOPE_SKIP_KEYS.has(key)) declarations(node[key], scope)
  }
  declarations(program, program)
  const calls = new Map()
  const boundTo = (name, chain) => {
    for (let i = chain.length - 1; i >= 0; i--) {
      const bound = scopes.get(chain[i])?.get(name)
      if (bound !== undefined) return bound
    }
    return undefined
  }
  const visit = (node, chain) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, chain)
      return
    }
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return
    if (FUNCTION_TYPES.has(node.type)) chain = [...chain, node]
    else if (node.type === 'CallExpression') {
      const callee = unwrapped(node.callee)
      const resolves = propertyNamed(callee, 'resolve')
      const through = unwrapped(resolves ? callee.object : callee)
      const bound = through.type === 'Identifier' ? boundTo(through.name, chain) : createdRequire(through)
      if (bound === 'own') calls.set(node, resolves ? RESOLVE_KIND : 'require')
      else if (bound === 'foreign' && resolves && isNamed(through, 'require')) calls.set(node, null)
    }
    for (const key of Object.keys(node)) if (!SCOPE_SKIP_KEYS.has(key)) visit(node[key], chain)
  }
  visit(program, [program])
  return calls
}

const NO_CHILD_KEYS = new Set(['type', 'loc', 'range', 'start', 'end'])

// Where `fn` returns a list, that is walked in place of the node's children.
export function walkAst(node, fn) {
  if (Array.isArray(node)) {
    for (const child of node) walkAst(child, fn)
    return
  }
  if (!node || typeof node !== 'object' || typeof node.type !== 'string') return
  const children = fn(node)
  if (children !== undefined) return walkAst(children, fn)
  for (const key of Object.keys(node)) if (!NO_CHILD_KEYS.has(key)) walkAst(node[key], fn)
}

// Off the AST, as type erasure drops a type-only statement (`import { type A }` still loads); oxc's records can't tell.
// `createsRequire`: whether the source spells `createRequire` at all, or no call can be made through one.
function collectSpecifiers(program, defines = new Map(), typesOnly = () => false, createsRequire = true) {
  const specs = []
  const created = createsRequire ? createdRequireCalls(program) : new Map()
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      if (node.importKind !== 'type' && !typesOnly(node)) specs.push({ kind: 'import', spec: node.source.value })
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.source != null && node.exportKind !== 'type' && !typesOnly(node)) specs.push({ kind: 'export-from', spec: node.source.value })
    } else if (node.type === 'ExportAllDeclaration') {
      if (node.exportKind !== 'type') specs.push({ kind: 'export-from', spec: node.source.value })
    }
  }
  const pushSpec = (kind, node) => {
    const spec = literalSpec(node)
    if (spec != null) return specs.push({ kind, spec })
    const pattern = kind === 'require' ? nativePattern(node) : null
    specs.push({ kind, dynamic: true, ...(pattern === null ? {} : { pattern }) })
  }
  const fold = branchFolder(defines, program)
  walkAst(program, (node) => {
    const live = fold?.(node)
    if (live !== undefined) return live
    if (node.type === 'CallExpression') {
      const { callee, arguments: args } = node
      if (callee.type === 'Identifier' && callee.name === 'require' && args.length >= 1) pushSpec('require', args[0])
      // Beside the edge of its own require(), which the walk reaches inside it.
      else if (loadsPrebuilds(node)) specs.push({ kind: 'require', spec: NODE_GYP_BUILD, prebuilds: true })
      else {
        // A literal alone: what else they name is no edge. A require.resolve() given `paths` looks elsewhere.
        const resolves = propertyNamed(unwrapped(callee), 'resolve') && isNamed(unwrapped(unwrapped(callee).object), 'require')
        const kind = resolves ? (created.get(node) === null ? undefined : RESOLVE_KIND) : created.get(node)
        const spec = literalSpec(args[0])
        if (kind !== undefined && spec !== null && (kind === 'require' || args.length === 1)) specs.push({ kind, spec, ...(!resolves && { created: true }) })
      }
    } else if (node.type === 'NewExpression') {
      const { callee, arguments: args } = node
      const spec = args.length === 2 && isNamed(unwrapped(callee), 'URL') && isImportMetaUrl(args[1]) ? literalSpec(args[0]) : null
      if (fileUrlSpec(spec)) specs.push({ kind: URL_KIND, spec })
    } else if (node.type === 'ImportExpression') {
      pushSpec('dynamic-import', node.source)
    } else if (node.type === 'TSImportEqualsDeclaration') {
      // `import lib = require('./dep.cts')`; the qualified-name form (`import A = B.C`) carries no file edge.
      if (node.moduleReference?.type === 'TSExternalModuleReference') pushSpec('require', node.moduleReference.expression)
    }
  })
  return specs
}

export function impliesTypescript(entries, contexts = [{}]) {
  const host = contexts[0]?.host ?? diskHost
  if (entries.length === 0 || !entries.every((entry) => TS_EXTS.has(extname(entry)) && !inNodeModules(entry, host))) return false
  // Outside the try, as in the scan: a missing oxc-parser is an env error, not an entry's.
  getParser()
  let told = false
  for (const options of contexts) {
    let tell
    try {
      tell = new Scan({ ...options, typescript: false }).typescriptTell(entries)
    } catch {
      return false // the scan reports it
    }
    if (tell === false) return false
    told ||= tell === true
  }
  return told
}

const TYPE_KINDS = new Set(['type', 'typeof'])

// Babel's Flow and TypeScript transforms erase such a statement whole (Node keeps it, as `import {} from`). --flow blanks
// the types in place in `strippedSource`. The Metro plugin's transformer draws the same line.
function listsTypesOnly(node, { source, strippedSource }) {
  const specifiers = node.specifiers ?? []
  if (specifiers.length > 0) return specifiers.every((specifier) => TYPE_KINDS.has(specifier.importKind ?? specifier.exportKind))
  return strippedSource !== null && source.slice(node.start, node.end) !== strippedSource.slice(node.start, node.end)
}

export const scanCounts = { parsed: 0, resolved: 0, replayed: 0 }

export class Scan {
  files = new Map()
  imports = new Map()
  unresolved = []
  parseErrors = []
  entries = new Set()

  // `resolve` answers builtins too. `babel`: Babel (Metro) erases an import listing types alone, unless keepsTypeImports.
  // `suffixes`: an import that misses, by require() and import() too, resolves again without its query or fragment
  // (withoutSuffix), unless onto a module Node would load apart (SUFFIXED_MODULE); Metro never does.
  // `edgeConditions`: a custom resolver's `import` or `require` by the edge's kind, as Turbopack takes it, not by the
  // file's format, as esbuild, webpack and Metro do. `references`: RESOLVE_KIND's and URL_KIND's edges, and a
  // createRequire()d require's, which Metro never takes. `parses`: each file's format, errors and specifiers, shared
  // by the scans of a build that parse alike.
  constructor({ conditions = [], resolve = null, edgeConditions = false, references = true, jsx = false, flow = false, typescript = false, typescriptPaths = null, typescriptResolve = null, resources = new Set(), define, babel = false, keepsTypeImports = null, suffixes = true, host = diskHost, memo = null, parses = null, missTargets = false, excludes = null } = {}) {
    this.extraConditions = [...conditions]
    this.customResolve = resolve
    this.defines = parseDefine('scan', define)
    Object.assign(this, { edgeConditions, references, typescriptResolve, jsx, flow, typescript, typescriptPaths, missTargets, resources, babel, keepsTypeImports, suffixes, host, memo, parses, excludes })
    this.#types = hostMemo(host)
  }

  #types

  #isResource(file) {
    return classifyExtension(file, this.resources) === 'resource'
  }

  // What an edge names to carry whole, whatever `resources` says: a native addon, a URL's file.
  #leaves = new Set()

  #cssResolver

  // An expression of `pattern` spells any run of characters within one name, never a `/`.
  #spelledBy(parentFile, pattern) {
    const from = dirname(parentFile)
    let found = [[]]
    for (const segment of pattern.split('/')) {
      if (!segment.includes(HOLE)) {
        found = found.map((names) => [...names, segment])
        continue
      }
      const spelled = new RegExp(`^${segment.split(HOLE).map(RegExp.escape).join('.*')}$`, 'su')
      found = found.flatMap((names) => this.#namesIn(join(from, ...names)).filter((name) => spelled.test(name)).map((name) => [...names, name]))
    }
    return found.map((names) => names.join('/'))
  }

  // Sorted, as the host lists them.
  #namesIn(dir) {
    try {
      return this.host.readdir(dir).map((entry) => entry.name)
    } catch {
      return []
    }
  }

  walk(entries) {
    const queue = []
    for (const entry of entries) {
      const abs = resolvePath(entry)
      const excluded = this.excludes?.(abs)
      assert.ok(this.host.stat(abs) !== null && excluded === undefined, `entry not found: ${abs}${excluded ? ` (${excludedText(excluded)})` : ''}`)
      const url = pathToFileURL(abs).toString()
      this.entries.add(url)
      queue.push(url)
    }
    // FIFO by an index, not shift(): the queue holds every edge's target, and shift() copies a large one.
    for (let head = 0; head < queue.length; head++) {
      const url = queue[head]
      if (this.files.has(url)) continue
      this.#takeIn(url, this.memo === null ? this.#scanFile(url) : this.#scanKept(url), queue)
    }
    return this
  }

  #takeIn(url, { file, imports, unresolved, parseErrors, queued, loans = [] }, queue) {
    this.files.set(url, file)
    for (const e of file.edges) if ((e.native || e.asset) && e.child) this.#leaves.add(e.child)
    for (const [key, specMap] of imports) nestedMap(this.imports, key).set(url, specMap)
    this.parseErrors.push(...parseErrors)
    // Not push(...): a file may miss more than a call takes arguments.
    for (const miss of unresolved) this.unresolved.push(miss)
    for (const child of queued) queue.push(child)
    for (const loan of loans) upsert(this.#loans, loan.parent, () => []).push(loan)
    for (const parent of new Set([url, ...loans.map((loan) => loan.parent)])) this.#repay(parent, queue)
  }

  // Edges a file's scan finds of another file, by loader URL: node-gyp-build's, given by each caller.
  #loans = new Map()

  // Onto the loader's record once it is scanned, whichever comes first; never the memo's own objects.
  #repay(url, queue) {
    const loans = this.#loans.get(url)
    let file = this.files.get(url)
    if (loans === undefined || file === undefined) return
    this.#loans.delete(url)
    for (const { key, edges } of loans) {
      const fresh = edges.filter((e) => !file.edges.some((had) => had.kind === e.kind && had.spec === e.spec))
      if (fresh.length === 0) continue
      file = { ...file, edges: [...file.edges, ...fresh] }
      const byParent = nestedMap(this.imports, key)
      byParent.set(url, new Map([...byParent.get(url) ?? [], ...fresh.map((e) => [e.spec, e.child])]))
      for (const e of fresh) {
        if (e.native) this.#leaves.add(e.child)
        queue.push(e.child)
      }
    }
    this.files.set(url, file)
  }

  // The file of node-gyp-build that requires the addon, by its absolute path: its node-gyp-build.js from 4.6.0, its
  // main before. None where `node-gyp-build` resolves to no such package (an npm alias of another).
  #prebuildsLoader(file, conditions) {
    const resolved = this.#resolveSpec(file, NODE_GYP_BUILD, conditions)
    if (resolved.path === undefined) return null
    const dir = dirname(resolved.path)
    if (readJson(join(dir, 'package.json'), this.host)?.name !== NODE_GYP_BUILD) return null
    const split = join(dir, 'node-gyp-build.js')
    return this.host.stat(split)?.isFile() ? realpathOr(split, this.host) : resolved.path
  }

  // What node-gyp-build may load of the package at `dir`: each `prebuilds/<platform>-<arch>/*.node`, any platform's.
  #prebuildsIn(dir) {
    const prebuilds = join(dir, 'prebuilds')
    return this.#namesIn(prebuilds).flatMap((tuple) =>
      this.#namesIn(join(prebuilds, tuple)).filter((name) => name.endsWith(NATIVE_EXT)).map((name) => join(prebuilds, tuple, name)))
  }

  // Kept whole where reading it touched no package not unpacked yet (`host.touches()`), else its parse alone.
  #scanKept(url) {
    const kept = this.memo.get(url)
    if (kept?.file !== undefined) {
      scanCounts.replayed++
      for (const args of kept.warnings) console.warn(...args)
      return kept
    }
    const touches = this.host.touches()
    // The scan of a file is synchronous: what console.warn is given meanwhile is the file's.
    const warnings = []
    const warn = console.warn
    console.warn = (...args) => {
      warnings.push(args)
      warn.apply(console, args)
    }
    let scanned
    try {
      scanned = this.#scanFile(url, kept?.parse)
    } finally {
      console.warn = warn
    }
    const { parse, ...whole } = scanned
    if (this.host.touches() === touches) this.memo.set(url, { ...whole, warnings })
    else if (parse !== undefined) this.memo.set(url, { parse })
    return scanned
  }

  // In the runtime resolver's order: the recorded key must equal the runtime hooks' string.
  #nodeConditions(kind) {
    return REQUIRE_KINDS.has(kind)
      ? new Set(['require', 'node', 'node-addons', ...this.extraConditions, 'module-sync'])
      : new Set(['node', 'import', 'module-sync', 'node-addons', ...this.extraConditions])
  }

  // What a custom resolver is given for an edge of `kind` in a file of `format`.
  #bundlerConditions(kind, format) {
    return new Set(resolveConditions(this.edgeConditions ? (REQUIRE_KINDS.has(kind) ? 'commonjs' : 'module') : format, this.extraConditions))
  }

  // Only once Node's resolution missed, so it never rewrites a successful one; realpathed, as every edge is.
  #typescriptResolve(parentFile, spec, conditions) {
    const hit = resolveTypescriptFallback(parentFile, spec, { conditions, paths: this.typescriptPaths, host: this.host })
    return hit == null ? null : realpathOr(hit, this.host, null)
  }

  #specifiersOf(file, result) {
    const typesErased = () => result.strippedSource !== null || !this.keepsTypeImports?.(file)
    return collectSpecifiers(result.parsed.program, this.defines, this.babel ? (node) => listsTypesOnly(node, result) && typesErased() : undefined, result.source?.includes('createRequire') ?? true)
  }

  // True: an import tells --typescript and none refuses it; false: one refuses it or an entry doesn't parse; null: none.
  typescriptTell(entries) {
    let told = null
    for (const given of entries) {
      const entry = realpathOr(given, this.host)
      const result = this.parseFile(entry)
      if (result.crash !== undefined || result.errors.length > 0) return false // the scan reports it
      for (const s of this.#specifiersOf(entry, result)) {
        const tell = s.dynamic || s.prebuilds || s.kind === URL_KIND ? null : this.#importTell(entry, result.format, s)
        if (tell === false) return false
        told ||= tell
      }
    }
    return told
  }

  // False for a path landing nowhere either way, or on a JS output beside its TS source (an in-place tsc build).
  #importTell(file, format, { kind, spec: given }) {
    const conditions = this.customResolve ? this.#bundlerConditions(kind, format) : this.#nodeConditions(kind)
    const { spec, resolved } = this.#resolveEdge(file, given, conditions)
    if (resolved.builtin || resolved.empty || resolved.excluded !== undefined) return null
    const isPath = isPathRequest(spec)
    if (resolved.path !== undefined) {
      if (this.excludes?.(resolved.path) !== undefined) return null
      return isPath && outsideNodeModules(typescriptSource(resolved.path, this.host), this.host) !== null ? false : null
    }
    if (this.#typescriptCandidate(file, spec, conditions, given) !== null) return true
    return isPath ? false : null
  }

  // One of { builtin }, { empty } (a browser/RN `false` redirect), { excluded }, { url, path }, or a miss's { reason, target }.
  #resolveSpec(file, spec, conditions) {
    if (this.customResolve) {
      const r = this.customResolve(file, spec, conditions)
      if (r?.builtin || r?.empty) return r
      if (r?.url) return { url: r.url, path: fileURLToPath(r.url) }
      return { reason: 'MODULE_NOT_FOUND', target: () => this.customResolve.missTargets?.(file, spec, conditions) }
    }
    if (isBuiltin(spec)) return { builtin: true }
    const excluded = this.#excludedPackage(file, spec)
    if (excluded !== undefined) return { excluded }
    try {
      const path = this.host.resolve(file, spec, conditions)
      return { url: pathToFileURL(path).toString(), path }
    } catch (cause) {
      // The edge stays keyed by the original specifier; only the target is the mapped file.
      const path = this.typescript ? this.#typescriptResolve(file, spec, conditions) : null
      return path == null ? { reason: cause.code ?? cause.message, target: () => cause.target } : { url: pathToFileURL(path).toString(), path }
    }
  }

  // `spec` is the one resolved: the given one, or where that misses, the given one without its suffix.
  #resolveEdge(file, given, conditions) {
    const resolved = this.#resolveSpec(file, given, conditions)
    const bare = resolved.reason !== undefined && this.suffixes ? withoutSuffix(given) : null
    if (bare === null) return { spec: given, resolved }
    const retried = this.#resolveSpec(file, bare, conditions)
    // `fs?raw` is no file, so no builtin either.
    if (retried.builtin) return { spec: given, resolved }
    if (retried.path !== undefined && RESOLVABLE_EXTS.has(extname(retried.path))) return { spec: given, resolved: { reason: SUFFIXED_MODULE, target: () => undefined } }
    return { spec: bare, resolved: retried }
  }

  // A hint for the unresolved report only, never an edge. None where `spec` is `given` without its suffix and lands on a
  // module, which --typescript would refuse too (SUFFIXED_MODULE).
  #typescriptCandidate(parentFile, spec, conditions, given = spec) {
    if (this.typescript) return null
    let url = null
    if (this.customResolve) url = this.typescriptResolve?.(parentFile, spec, conditions)?.url ?? null
    else {
      const hit = this.#typescriptResolve(parentFile, spec, conditions)
      if (hit != null) url = pathToFileURL(hit).toString()
    }
    return url !== null && spec !== given && RESOLVABLE_EXTS.has(extname(fileURLToPath(url))) ? null : url
  }

  #missTargets(parentFile, spec, target) {
    const path = isPathRequest(spec) ? [resolvePath(dirname(parentFile), spec)] : []
    const aliased = this.typescript ? typescriptAliasTargets(parentFile, spec, this.typescriptPaths, this.host) : []
    return [...path, ...[].concat(target ?? []), ...aliased].map((at) => this.#realTarget(at))
  }

  // Realpathed: a package reached through node_modules is a link.
  #realTarget(path) {
    const rest = []
    for (let at = path; ; at = dirname(at)) {
      const real = realpathOr(at, this.host, null)
      if (real !== null) return join(real, ...rest)
      if (dirname(at) === at) return path
      rest.unshift(basename(at))
    }
  }

  #excludedPackages = new Map()

  // Before Node reads the package (a lazy tree fetches it); not for a self-reference, which goes through its own exports.
  #excludedPackage(parentFile, spec) {
    if (this.excludes === null || isPathRequest(spec) || spec.startsWith('#')) return undefined
    const name = spec.split('/', spec.startsWith('@') ? 2 : 1).join('/')
    const dir = dirname(parentFile)
    const excluded = upsert(this.#excludedPackages, `${dir}\0${name}`, () => {
      const found = locatePackage(dir, name, this.host)
      return found !== null && this.excludes(join(found.pkgDir, 'package.json'), { installed: true }) !== undefined
    })
    if (!excluded) return undefined
    return ownPackage(parentFile, spec, this.host, readJson) === null ? EXCLUDED_REASON : undefined
  }

  // As Node loads it: under the format its name and package declare, or for a typeless .js/.ts the one Node detects.
  parseFile(file) {
    const ext = extname(file)
    // Only .ts takes `-typescript`: .jsx/.tsx are bundler-transformed, not Node-strippable.
    const tsSuffix = ext === '.ts' ? '-typescript' : ''
    let declared = classifyFormat(file)
    if (declared == null) {
      const type = packageType(file, this.host, this.#types)
      declared = type === null ? null : `${type}${tsSuffix}`
    }
    const src = this.host.readFile(file).toString('utf8')
    // Outside the try: a missing oxc-parser is an env error, not this file's, never a silent zero-edge leaf.
    const parser = getParser()
    const lang = this.jsx && JSX_EXTS.has(ext) ? 'jsx' : undefined
    const parseOptions = (sourceType) => (lang ? { sourceType, lang } : { sourceType })
    const cleanParse = (source, sourceType) => {
      try {
        const retried = parser.parseSync(file, source, parseOptions(sourceType))
        return syntaxErrors(retried).length === 0 ? retried : null
      } catch {
        return null
      }
    }
    // `commonjs`, not `script`: Node runs CJS in its module wrapper, where a top-level `return` or `new.target` is legal.
    const baseSourceType = declared === null ? 'unambiguous' : declared.startsWith('module') ? 'module' : 'commonjs'
    let parsed
    try {
      parsed = parser.parseSync(file, src, parseOptions(baseSourceType))
    } catch (cause) {
      return { declared, crash: cause.message }
    }

    const detectedFormat = (p) => `${p.module.hasModuleSyntax ? 'module' : 'commonjs'}${tsSuffix}`
    let format = declared ?? detectedFormat(parsed)
    let errors = syntaxErrors(parsed)

    // Mirror Node for a typeless script that fails: a clean module parse makes it ESM, else a clean `commonjs` parse
    // (`unambiguous` refuses the CJS wrapper's top-level `return`) keeps it CJS.
    if (errors.length > 0 && declared === null && !format.startsWith('module')) {
      const asModule = cleanParse(src, 'module')
      const clean = asModule ?? cleanParse(src, 'commonjs')
      if (clean !== null) {
        parsed = clean
        if (asModule !== null) format = `module${tsSuffix}`
        errors = []
      }
    }

    // --flow, as Metro's Babel reads the file: one marked `@flow` even where oxc parses it (`f<T>(x)` a comparison
    // there), any other only where oxc's parse failed. A re-parse that still fails keeps the original's errors.
    let source = src
    let strippedSource = null
    if (this.flow && FLOW_EXTS.has(ext) && (errors.length > 0 || hasFlowPragma(src))) {
      const flow = stripFlow(src, file, (text) => cleanParse(text, baseSourceType))
      if (flow.parsed !== null) {
        ({ parsed, source, stripped: strippedSource } = flow)
        format = declared ?? detectedFormat(parsed)
        errors = []
      } else if (flow.error && errors.length > 0) {
        console.warn(`[stasis] --flow: could not strip Flow types from ${file}; leaving it to oxc (${flow.error.message})`)
      }
    }
    return { format, parsed, errors, source, strippedSource }
  }

  #parseStylesheet(file, format) {
    const buf = this.host.readFile(file)
    if (!isUtf8(buf)) return { declared: format, crash: 'not UTF-8 text' }
    return { format, errors: [], specs: cssSpecifiers(buf.toString('utf8')) }
  }

  #scanFile(url, reparse) {
    scanCounts[reparse === undefined ? 'parsed' : 'resolved']++
    // Recorded at the path given, an entry loads from its link's target, as `node` realpaths its main: read and resolved from there.
    const file = this.entries.has(url) ? realpathOr(fileURLToPath(url), this.host) : fileURLToPath(url)
    const ext = extname(file)
    const stylesheet = stylesheetFormat(file)
    const scanned = { imports: new Map(), unresolved: [], parseErrors: [], queued: [], loans: [] }
    const { imports, unresolved, parseErrors, queued, loans } = scanned
    // `resource: true` is what both bundle builders key off; they derive its format from its bytes.
    const leaf = stylesheet !== undefined ? null
      : ext === '.json' ? { format: 'json', edges: [] }
      : this.#isResource(file) || this.#leaves.has(url) ? { format: null, edges: [], resource: true }
      : JS_EXTENSIONS.has(ext) ? null
      : { format: null, edges: [] }
    if (leaf !== null) return { ...scanned, file: leaf }

    const result = reparse ?? this.parses?.get(url) ?? (stylesheet === undefined ? this.parseFile(file) : this.#parseStylesheet(file, stylesheet))
    scanned.parse = result
    const failed = (format, message, recovered) => {
      parseErrors.push({ url, format, message, recovered })
      return { ...scanned, file: { format, edges: [], parseError: message } }
    }
    if (result.crash !== undefined) return failed(result.declared, result.crash, false)
    const { format, errors } = result

    let parseError
    if (errors.length > 0) {
      parseError = errors.map((e) => e.message).join('; ')
      // A partially-parsed module file may be missing link-time edges we can't enumerate.
      if (format.startsWith('module')) return failed(format, parseError, true)
      // A script walks on through oxc's recovered AST, so a scan reports the rest of the graph's errors too.
      parseErrors.push({ url, format, message: parseError, recovered: true })
    }

    let { specs } = result
    if (specs === undefined) {
      const kept = this.memo !== null || this.parses !== null
      const touches = kept ? this.host.touches?.() : undefined
      specs = this.#specifiersOf(file, result)
      if (kept && this.host.touches?.() === touches) scanned.parse = { format, errors, specs }
    }
    if (this.parses !== null && scanned.parse.specs !== undefined) this.parses.set(url, scanned.parse)

    const formatConditions = this.customResolve && !this.edgeConditions ? new Set(resolveConditions(format, this.extraConditions)) : null
    const edges = []
    const addMiss = (s, reason, hints) => {
      edges.push({ ...s, error: reason })
      unresolved.push({ parentURL: url, kind: s.kind, spec: s.spec, reason, ...hints })
    }
    const addChild = (s, conditions, childURL, childPath) => {
      if (this.excludes?.(childPath) !== undefined) {
        addMiss(s, EXCLUDED_REASON)
        return
      }
      edges.push({ ...s, child: childURL })
      nestedMap(imports, [...conditions].join(', ')).set(s.spec, childURL)
      if (s.native || RESOLVABLE_EXTS.has(extname(childPath)) || stylesheetFormat(childPath) !== undefined || this.#isResource(childPath)) queued.push(childURL)
    }
    // Not under a custom resolver: a browser or React Native target loads no native addon.
    const addNatives = (s) => {
      if (s.pattern === undefined || this.customResolve) return false
      const conditions = this.#nodeConditions('require')
      let named = false
      for (const spec of this.#spelledBy(file, s.pattern)) {
        let childPath
        try {
          childPath = this.host.resolve(file, spec, conditions)
        } catch {
          continue // a directory, which names no file
        }
        if (extname(childPath) !== NATIVE_EXT) continue
        addChild({ kind: s.kind, spec, native: true }, conditions, pathToFileURL(childPath).toString(), childPath)
        named = true
      }
      return named
    }
    // node-gyp-build requires each by its absolute path: an edge of its loader, keyed from there as a run keys one
    // (State's #canonicalSpecifier). Its lookup of the caller's package.json too, for a `<NAME>_PREBUILD` override.
    const addPrebuilds = () => {
      if (this.customResolve) return
      const conditions = this.#nodeConditions('require')
      const loader = this.#prebuildsLoader(file, conditions)
      if (loader === null) return
      const dir = realpathOr(dirname(file), this.host)
      const lent = []
      for (const target of [join(dir, 'package.json'), ...this.#prebuildsIn(dir)]) {
        const rel = relative(dirname(loader), target)
        const spec = rel.startsWith('.') ? rel : `./${rel}`
        let childPath
        try {
          childPath = this.host.resolve(loader, spec, conditions)
        } catch {
          continue
        }
        const native = extname(target) === NATIVE_EXT
        // A directory names no addon, whatever Node resolves it to.
        if (extname(childPath) !== extname(target) || this.excludes?.(childPath) !== undefined) continue
        lent.push({ kind: 'require', spec, child: pathToFileURL(childPath).toString(), ...(native ? { native } : {}) })
      }
      if (lent.length > 0) loans.push({ parent: pathToFileURL(loader).toString(), key: [...conditions].join(', '), edges: lent })
    }
    // The file a URL_KIND edge names, by its real path: code scanned as an entry is (a worker's), else carried whole. No
    // miss is reported: a URL no file is at names nothing a load needs.
    const addAsset = (s) => {
      const asked = new URL(s.spec, pathToFileURL(file))
      asked.search = ''
      asked.hash = ''
      let path
      try {
        path = fileURLToPath(asked)
      } catch {
        return // an encoded `/`, which names no file
      }
      if (!this.host.stat(path)?.isFile() || this.excludes?.(path) !== undefined) return
      const real = realpathOr(path, this.host)
      const code = RESOLVABLE_EXTS.has(extname(real)) || stylesheetFormat(real) !== undefined
      const child = pathToFileURL(real).toString()
      edges.push({ ...s, child, ...(code ? {} : { asset: true }) })
      queued.push(child)
    }
    // `spec`: the one that missed, without a suffix where it has one.
    const addUnresolved = (s, spec, { reason, target }, conditions) => {
      const typescriptURL = this.#typescriptCandidate(file, spec, conditions, s.spec)
      const targets = this.missTargets ? this.#missTargets(file, spec, target()) : []
      addMiss(s, reason, { ...(typescriptURL ? { typescriptURL } : {}), ...(targets.length > 0 ? { targets } : {}) })
    }

    for (const s of specs) {
      // As its loader resolves it (css.js), whatever resolves the JS: a miss breaks the build as it breaks the loader's.
      if (CSS_KINDS.has(s.kind)) {
        this.#cssResolver ??= createCssResolver({ host: this.host })
        const hit = this.#cssResolver(file, s.kind, s.spec)
        if (hit !== null) addChild(s, s.kind === 'css-url' ? CSS_URL_CONDITIONS : CSS_IMPORT_CONDITIONS, hit.url, fileURLToPath(hit.url))
        else if (cssRequests(s.spec).length > 0) addMiss(s, 'MODULE_NOT_FOUND')
        continue
      }
      if (s.prebuilds) {
        addPrebuilds()
        continue
      }
      if (!this.references && (s.created || s.kind === RESOLVE_KIND || s.kind === URL_KIND)) continue
      if (s.kind === URL_KIND) {
        addAsset(s)
        continue
      }
      if (s.dynamic) {
        if (addNatives(s)) continue
        edges.push({ kind: s.kind, dynamic: true })
        unresolved.push({ parentURL: url, kind: s.kind, reason: 'dynamic' })
        continue
      }
      // The edge kind picks Node's resolution context, not the parent's format: a createRequire()d require() in ESM
      // resolves under require conditions. A custom resolver keeps the format's: bundlers don't split per edge.
      const conditions = formatConditions ?? (this.customResolve ? this.#bundlerConditions(s.kind) : this.#nodeConditions(s.kind))
      // Keyed by the specifier as written (`./logo.svg?react`) whichever resolved.
      const { spec, resolved } = this.#resolveEdge(file, s.spec, conditions)
      // An `empty` edge is recorded but neither queued nor counted as unresolved.
      if (resolved.builtin) edges.push({ ...s, builtin: true })
      else if (resolved.empty) edges.push({ ...s, empty: true })
      else if (resolved.excluded !== undefined) addMiss(s, resolved.excluded)
      // A require() Node resolves to an addon loads it, a package's whose main is one (napi-rs's `@swc/core-linux-x64-gnu`)
      // as its own path; ESM imports none. Not under a custom resolver, as addNatives.
      else if (resolved.url !== undefined) {
        const native = REQUIRE_KINDS.has(s.kind) && !this.customResolve && extname(resolved.path) === NATIVE_EXT
        addChild(native ? { ...s, native } : s, conditions, resolved.url, resolved.path)
      }
      else addUnresolved(s, spec, resolved, conditions)
    }
    return { ...scanned, file: parseError ? { format, edges, parseError } : { format, edges } }
  }

  toRelative(root) {
    const rel = (url) => {
      const abs = fileURLToPath(url)
      const r = relative(root, abs)
      if (relativeEscapes(r)) throw new Error(`Path outside root: ${abs}`)
      return r
    }
    const relEdge = (e) => (e.child ? { ...e, child: rel(e.child) } : e)
    const remap = (map, entry) => new Map(map.entries().map(entry))
    return {
      entries: new Set([...this.entries].map(rel)),
      files: remap(this.files, ([k, v]) => [rel(k), { ...v, edges: v.edges.map(relEdge) }]),
      imports: remap(this.imports, ([cond, byParent]) => [
        cond,
        remap(byParent, ([p, specs]) => [rel(p), remap(specs, ([spec, child]) => [spec, rel(child)])]),
      ]),
      unresolved: this.unresolved.map(({ parentURL, typescriptURL, targets: _, ...rest }) => ({ parent: rel(parentURL), ...rest, ...(typescriptURL ? { typescript: rel(typescriptURL) } : {}) })),
      parseErrors: this.parseErrors.map(({ url, ...rest }) => ({ file: rel(url), ...rest })),
    }
  }
}

export function scan(entries, options = {}) {
  return new Scan(options).walk(entries)
}
