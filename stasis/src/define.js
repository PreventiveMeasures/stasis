import { isPlainObject, memoized } from '@exodus/stasis-core/util'

// No test folds that Metro wouldn't fold, so a --metro bundle lacks no file Metro holds.

// What Metro's release build (`dev: false`) inlines and its prelude gives the globals: --metro's default defines.
export const METRO_RELEASE_DEFINE = Object.freeze({ __DEV__: false, 'process.env.NODE_ENV': 'production' })
// stasis.config.json's `production: true`: beneath every other define, which may give either name another value.
export const PRODUCTION_DEFINE = Object.freeze({ __DEV__: false, 'process.env.NODE_ENV': 'production' })

const NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u

const usageError = (name, message, ErrorType = Error) => new ErrorType(name ? `${name}: ${message}` : message)

export function parseDefine(name, define) {
  if (define === undefined) return new Map()
  if (!isPlainObject(define)) throw usageError(name, "define must be an object of each name's value", TypeError)
  for (const [key, value] of Object.entries(define)) {
    if (!NAME.test(key)) throw usageError(name, `--define names an identifier or a dotted path of them, not ${JSON.stringify(key)}`)
    if (!(value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value))) {
      throw usageError(name, `--define's value for ${key} must be a string, number, boolean or null, not ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
    }
  }
  return new Map(Object.entries(define))
}

// VALUE is JSON, as esbuild's --define takes it.
export function parseDefineFlags(name, texts) {
  if (texts.length === 0) throw usageError(name, '--define must give at least one KEY=VALUE')
  const define = {}
  for (const text of texts) {
    const eq = text.indexOf('=')
    if (eq <= 0) throw usageError(name, `--define must be KEY=VALUE, not ${JSON.stringify(text)}`)
    const key = text.slice(0, eq)
    if (Object.hasOwn(define, key)) throw usageError(name, `--define gives ${key} a value twice`)
    try {
      define[key] = JSON.parse(text.slice(eq + 1))
    } catch {
      throw usageError(name, `--define's value for ${key} must be JSON (a quoted string, a number, true, false or null), not ${JSON.stringify(text.slice(eq + 1))}`)
    }
  }
  parseDefine(name, define)
  return define
}

const UNKNOWN = Symbol('unknown')
// Gone by the time Metro folds (Babel keeps no parentheses, and TypeScript's are stripped first).
export const WRAPPERS = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion'])
const EQUALITY = new Set(['===', '!==', '==', '!='])
const SKIP_KEYS = new Set(['type', 'loc', 'range', 'start', 'end', 'typeAnnotation', 'returnType', 'typeParameters', 'typeArguments'])
const BINDS = {
  __proto__: null,
  VariableDeclarator: 'id', ClassDeclaration: 'id', ClassExpression: 'id',
  TSImportEqualsDeclaration: 'id', TSEnumDeclaration: 'id', TSModuleDeclaration: 'id',
  ImportSpecifier: 'local', ImportDefaultSpecifier: 'local', ImportNamespaceSpecifier: 'local',
  CatchClause: 'param', AssignmentExpression: 'left', UpdateExpression: 'argument',
}
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

// Read, plain property accesses alone, as Metro inlines them: not `process.env['NODE_ENV']` or `process.env?.NODE_ENV`.
function memberPath(node, written = false) {
  const parts = []
  while (WRAPPERS.has(node.type) || node.type === 'MemberExpression') {
    if (node.type === 'MemberExpression') {
      if (!written && (node.computed || node.optional)) return null
      const property = node.computed
        ? (node.property.type === 'Literal' && typeof node.property.value === 'string' ? node.property.value : null)
        : node.property.name
      // A computed part cuts the path there: what lies past it, it can't name.
      if (property === null) parts.length = 0
      else parts.unshift(property)
      node = node.object
    } else {
      node = node.expression
    }
  }
  if (node.type !== 'Identifier') return null
  parts.unshift(node.name)
  return parts.join('.')
}

// A declaration of `process` or an assignment to `process.env.NODE_ENV` makes it the file's own, not the define's.
// What is only declared for the type checker (`declare const __DEV__: boolean`) binds nothing.
function ownPaths(program) {
  const paths = new Map()
  const target = (node) => {
    if (!node) return
    if (node.type === 'ObjectPattern') for (const p of node.properties) target(p.type === 'RestElement' ? p.argument : p.value)
    else if (node.type === 'ArrayPattern') for (const e of node.elements) target(e)
    else if (node.type === 'AssignmentPattern') target(node.left)
    else if (node.type === 'RestElement') target(node.argument)
    else if (node.type === 'TSParameterProperty') target(node.parameter)
    else {
      const path = memberPath(node, true)
      if (path !== null) paths.set(path, (paths.get(path) ?? 0) + 1)
    }
  }
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const c of node) visit(c)
      return
    }
    if (typeof node.type !== 'string' || node.declare === true) return
    if (node.type in BINDS) target(node[BINDS[node.type]])
    else if (FUNCTIONS.has(node.type)) for (const p of [node.id, ...node.params]) target(p)
    else if (node.type === 'UnaryExpression' && node.operator === 'delete') target(node.argument)
    else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left.type !== 'VariableDeclaration') target(node.left)
    for (const key of Object.keys(node)) if (!SKIP_KEYS.has(key)) visit(node[key])
  }
  visit(program)
  return paths
}

function owned(own, key) {
  for (let i = key.length; i > 0; i = key.lastIndexOf('.', i - 1)) {
    if (own.has(key.slice(0, i))) return true
  }
  return false
}

function moduleConstants(program, own) {
  const constants = new Map()
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const' || declaration.declare === true) continue
    for (const declarator of declaration.declarations) {
      if (declarator.id.type === 'Identifier' && declarator.init && own.get(declarator.id.name) === 1) constants.set(declarator.id.name, declarator)
    }
  }
  return constants
}

// Null where no define applies. `constants` is only for a file read, not bundled (a next.config.*): the scan folds only
// what it is sure Metro folds. Such a file's literal tests fold too, whether or not a define or const applies.
export function branchFolder(defines, program, { constants = false } = {}) {
  if (defines.size === 0 && !constants) return null
  const own = ownPaths(program)
  const values = new Map([...defines].filter(([key]) => !owned(own, key)))
  const declared = constants ? moduleConstants(program, own) : new Map()
  if (values.size === 0 && !constants) return null

  const folded = memoized((node) => evaluate(node))
  const fold = (node) => (node ? folded(node) : UNKNOWN)
  // What Metro's constant folding evaluates once it has inlined the defines (Babel's path.evaluate()), and less: a
  // value it can't be sure Metro folds is UNKNOWN, as the bundle may never leave out a file Metro's graph holds.
  const evaluate = (node) => {
    if (WRAPPERS.has(node.type)) return fold(node.expression)
    switch (node.type) {
      case 'Literal':
        return node.regex === undefined && node.bigint === undefined ? node.value : UNKNOWN
      case 'TemplateLiteral':
        return node.expressions.length === 0 && typeof node.quasis[0].value.cooked === 'string' ? node.quasis[0].value.cooked : UNKNOWN
      case 'Identifier':
      case 'MemberExpression': {
        const path = memberPath(node)
        if (path !== null && values.has(path)) return values.get(path)
        // Read before its declaration, a const is no value yet; and so no const's value reads itself.
        const declarator = node.type === 'Identifier' ? declared.get(node.name) : undefined
        return declarator !== undefined && declarator.end <= node.start ? fold(declarator.init) : UNKNOWN
      }
      case 'UnaryExpression': {
        // Metro folds a `void` of a literal alone (`void 0`).
        if (node.operator === 'void') return node.argument.type === 'Literal' ? undefined : UNKNOWN
        if (node.operator !== '!') return UNKNOWN // `typeof`: see BinaryExpression
        const value = fold(node.argument)
        return value === UNKNOWN ? UNKNOWN : !value
      }
      case 'BinaryExpression': {
        if (!EQUALITY.has(node.operator)) return UNKNOWN
        const left = operand(node.left, node.right)
        const right = left === UNKNOWN ? UNKNOWN : operand(node.right, node.left)
        if (right === UNKNOWN) return UNKNOWN
        // eslint-disable-next-line eqeqeq -- the source's own loose comparison, of primitives
        const equal = node.operator.length === 3 ? left === right : left == right
        return node.operator.startsWith('=') ? equal : !equal
      }
      case 'LogicalExpression': {
        const left = node.operator === '??' ? UNKNOWN : fold(node.left)
        if (left === UNKNOWN) return UNKNOWN
        return rightRuns(node.operator, left) ? fold(node.right) : left
      }
      case 'ConditionalExpression': {
        const test = fold(node.test)
        if (test === UNKNOWN) return UNKNOWN
        return fold(test ? node.consequent : node.alternate)
      }
      default:
        return UNKNOWN
    }
  }

  // `typeof` only beside a string but 'symbol' or 'object': Babel's typeof-symbol transform makes any other a call.
  const operand = (node, other) => {
    while (WRAPPERS.has(node.type)) node = node.expression
    if (node.type !== 'UnaryExpression' || node.operator !== 'typeof') return fold(node)
    while (WRAPPERS.has(other.type)) other = other.expression
    if (other.type !== 'Literal' || typeof other.value !== 'string' || ['symbol', 'object'].includes(other.value)) return UNKNOWN
    const value = fold(node.argument)
    return value === UNKNOWN ? UNKNOWN : typeof value
  }

  return (node) => {
    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      const test = fold(node.test)
      if (test === UNKNOWN) return undefined
      return [node.test, test ? node.consequent : node.alternate]
    }
    // `??` never folds: Babel's nullish-coalescing transform makes it an assignment, which Metro doesn't fold.
    if (node.type === 'LogicalExpression' && node.operator !== '??') {
      const left = fold(node.left)
      if (left === UNKNOWN || rightRuns(node.operator, left)) return undefined
      return [node.left]
    }
    return undefined
  }
}

const rightRuns = (operator, left) => (operator === '&&' ? Boolean(left) : !left)

// What may not run, unless the defines decide it does. A logical's right side, where they don't decide its left (which
// they would of a `?:`'s test): decided, the right side runs, or the fold already skips it.
const BRANCHES = {
  __proto__: null,
  IfStatement: ['consequent', 'alternate'], ConditionalExpression: ['consequent', 'alternate'], SwitchStatement: ['cases'],
  WhileStatement: ['body'], ForStatement: ['body'], ForInStatement: ['body'], ForOfStatement: ['body'], TryStatement: ['handler'],
}
const mayRun = (node, fold) => {
  if (node.type !== 'LogicalExpression') return BRANCHES[node.type] ?? []
  return node.operator === '??' || fold?.({ type: 'ConditionalExpression', test: node.left }) === undefined ? ['right'] : []
}

// How a statement may end, by the fold and no function looked into: each way out (a `return`, a `throw`, a `break` or
// `continue` by its label) that nothing inside it takes, with the outermost branch the defines don't decide that it lies
// in; and ON where it may run on to the next.
const ON = ''
const LOOPS = new Set(['WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement'])
const merge = (ways, more) => {
  for (const [way, branch] of more) if (!ways.has(way)) ways.set(way, branch)
  return ways
}
// Ways out taken where they lead: it runs on from there.
const takes = (ways, taken) => {
  for (const way of taken) if (ways.delete(way)) ways.set(ON, undefined)
  return ways
}
const sequence = (list, fold, branch) => {
  const ways = new Map()
  for (const statement of list) {
    const each = ends(statement, fold, branch)
    const on = each.delete(ON)
    merge(ways, each)
    if (!on) return ways
  }
  return ways.set(ON, undefined)
}
function ends(node, fold, branch, labels = []) {
  switch (node?.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
      return new Map([[node.type, branch]])
    case 'BreakStatement':
    case 'ContinueStatement':
      return new Map([[`${node.type} ${node.label?.name ?? ''}`, branch]])
    case 'BlockStatement':
      return sequence(node.body, fold, branch)
    case 'WithStatement':
      return ends(node.body, fold, branch)
    case 'IfStatement': {
      const kept = fold?.(node)
      if (kept !== undefined) return ends(kept[1], fold, branch)
      return merge(ends(node.consequent, fold, branch ?? node), ends(node.alternate, fold, branch ?? node))
    }
    case 'LabeledStatement':
      return takes(ends(node.body, fold, branch, [...labels, node.label.name]), [`BreakStatement ${node.label.name}`])
    case 'SwitchStatement': {
      const ways = new Map([[ON, undefined]])
      for (const each of node.cases) merge(ways, sequence(each.consequent, fold, branch ?? node))
      return takes(ways, ['BreakStatement '])
    }
    case 'TryStatement': {
      // Its block may throw before it ends, and the handler run instead.
      const caught = node.handler ? (branch ?? node) : branch
      const ways = ends(node.block, fold, caught)
      if (node.handler) {
        ways.delete('ThrowStatement')
        merge(ways, ends(node.handler.body, fold, caught))
      }
      if (!node.finalizer) return ways
      const last = ends(node.finalizer, fold, branch)
      return last.delete(ON) ? merge(ways, last) : last
    }
    default: {
      if (!LOOPS.has(node?.type)) return new Map([[ON, undefined]])
      // Any loop may run on, as a `switch` may: a `do` too, though its body surely runs.
      const ways = ends(node.body, fold, node.type === 'DoWhileStatement' ? branch : (branch ?? node)).set(ON, undefined)
      return takes(ways, ['BreakStatement ', ...['', ...labels].map((label) => `ContinueStatement ${label}`)])
    }
  }
}

const LISTS = { __proto__: null, Program: 'body', BlockStatement: 'body', StaticBlock: 'body', SwitchCase: 'consequent' }
const hoisted = (statement) => (statement.declaration ?? statement).type === 'FunctionDeclaration'

// A walkAst visitor by `fold` (branchFolder's, or null): what the defines keep from running goes unwalked, and each node
// walked is given to `visit` with the branch the defines don't decide that it lies in, the outermost; undefined where it
// surely runs. A branch they decide within one they don't may not run either; nor what follows, in its list, a statement
// that may end within one. What follows one that surely ends goes unwalked, but a function declared there: hoisted, it
// may be called before.
export function foldedVisitor(fold, visit) {
  const maybe = new WeakMap()
  const unrun = new WeakSet()
  const mark = (child, branch) => {
    if (Array.isArray(child)) for (const each of child) mark(each, branch)
    else if (typeof child?.type === 'string') maybe.set(child, branch)
  }
  const cut = (list) => {
    let after
    let ended = false
    for (const statement of list) {
      if (ended && !hoisted(statement)) unrun.add(statement)
      else if (after !== undefined) maybe.set(statement, after)
      if (ended) continue
      const ways = ends(statement, fold)
      if (!ways.delete(ON)) ended = true
      // A way out in no such branch (a `return` a label's `break` may skip, or one in a `do`): the statement stands for it.
      else if (ways.size > 0) after ??= ways.values().next().value ?? statement
    }
  }
  return (node) => {
    if (unrun.has(node)) return []
    const branch = maybe.get(node)
    const kept = fold?.(node)
    if (kept !== undefined) {
      if (branch !== undefined) mark(kept, branch)
      return kept
    }
    if (branch !== undefined) for (const child of Object.values(node)) mark(child, branch)
    else {
      for (const key of mayRun(node, fold)) mark(node[key], node)
      if (node.type in LISTS) cut(node[LISTS[node.type]])
    }
    visit(node, branch)
  }
}
