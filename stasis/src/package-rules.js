import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { readJson } from '@exodus/stasis-core/bundle-util'
import { CONFIG_FILE, JS_EXTENSIONS, classifyFormat, isPathWithin, memoized, toPosix } from '@exodus/stasis-core/util'
import { WRAPPERS } from './define.js'
import { ancestors } from './loaders/paths.js'
import { isFile, realpathOr } from './resolve-typescript.js'
import { getParser, walkAst } from './scan.js'

// Files a package reads at runtime by a path no import spells. Each rule names the package, its modules that read
// them, and how to find the files from the bundled sources.

const FOLDER_KEY = 'migrationsFolder'
const MAX_DEPTH = 8

const isImportMeta = (node, name) => node?.type === 'MemberExpression' && node.object.type === 'MetaProperty' && node.property.name === name
const calleeName = ({ callee }) => (callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' && callee.object.type === 'Identifier' ? callee.property.name : undefined)

// The path `node` spells in `file` run from `cwd`, or null where only the run knows it.
function staticPath(node, file, cwd, consts, depth = 0) {
  if (!node || depth > MAX_DEPTH) return null
  const at = (child) => staticPath(child, file, cwd, consts, depth)
  const urlOf = (url) => {
    const spelled = url?.type === 'NewExpression' && isImportMeta(url.arguments[1], 'url') ? at(url.arguments[0]) : null
    const parsed = spelled === null ? null : URL.parse(spelled, pathToFileURL(file))
    return parsed?.protocol === 'file:' ? parsed : null
  }
  if (WRAPPERS.has(node.type)) return at(node.expression)
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'string' ? node.value : null
    case 'TemplateLiteral': {
      const parts = node.expressions.map(at)
      return parts.includes(null) ? null : node.quasis.map((quasi, i) => quasi.value.cooked + (parts[i] ?? '')).join('')
    }
    case 'BinaryExpression': {
      const [left, right] = [at(node.left), at(node.right)]
      return node.operator === '+' && left !== null && right !== null ? left + right : null
    }
    case 'Identifier':
      return node.name === '__dirname' ? dirname(file) : staticPath(consts.get(node.name), file, cwd, consts, depth + 1)
    case 'MemberExpression':
      if (isImportMeta(node, 'dirname')) return dirname(file)
      // Left percent-encoded, as migrate() passes it to fs.
      return !node.computed && node.property.name === 'pathname' ? urlOf(node.object)?.pathname ?? null : null
    case 'CallExpression': {
      const name = calleeName(node)
      if (name === 'cwd') return node.callee.object?.name === 'process' ? cwd : null
      if (name === 'fileURLToPath') {
        const url = urlOf(node.arguments[0])
        return url === null ? null : fileURLToPath(url)
      }
      if (name !== 'join' && name !== 'resolve') return null
      const parts = node.arguments.map(at)
      if (parts.length === 0 || parts.includes(null)) return null
      return name === 'resolve' ? resolve(cwd, ...parts) : join(...parts)
    }
    default:
      return null
  }
}

const namesIn = (pattern) => {
  switch (pattern?.type) {
    case 'Identifier':
      return [pattern.name]
    case 'ObjectPattern':
      return pattern.properties.flatMap((property) => namesIn(property.type === 'RestElement' ? property.argument : property.value))
    case 'ArrayPattern':
      return pattern.elements.flatMap(namesIn)
    case 'AssignmentPattern':
      return namesIn(pattern.left)
    case 'RestElement':
      return namesIn(pattern.argument)
    case 'TSParameterProperty':
      return namesIn(pattern.parameter)
    default:
      return []
  }
}

function migrationsFolders(file, source, cwd) {
  let program
  try {
    program = getParser().parseSync(file, source, { sourceType: 'unambiguous' }).program
  } catch {
    return [] // the scan reports it
  }
  // No scopes: a name is followed only where the file binds it once, by a `const`.
  const bindings = new Map()
  const inits = new Map()
  const bind = (names) => names.forEach((name) => bindings.set(name, (bindings.get(name) ?? 0) + 1))
  const values = []
  walkAst(program, (node) => {
    if (node.type === 'ObjectPattern') return []
    if (node.type === 'VariableDeclaration') {
      for (const { id, init } of node.declarations) {
        bind(namesIn(id))
        if (node.kind === 'const' && id.type === 'Identifier') inits.set(id.name, init)
      }
    }
    if (node.params) bind(node.params.flatMap(namesIn))
    if (/Function|Class/u.test(node.type) && node.id) bind([node.id.name])
    if (node.type === 'CatchClause') bind(namesIn(node.param))
    if (node.type.startsWith('Import') && node.local) bind([node.local.name])
    if (node.type === 'Property' && !node.computed && (node.key.name ?? node.key.value) === FOLDER_KEY) values.push(node.value)
    return undefined
  })
  const consts = new Map([...inits].filter(([name]) => bindings.get(name) === 1))
  return values.map((value) => {
    const path = staticPath(value, file, cwd, consts)
    return path === null ? null : resolve(cwd, path)
  })
}

// drizzle-orm < 1.0 reads meta/_journal.json and each <tag>.sql it names; 1.0 reads each <name>/migration.sql.
function migrationsIn(folder, host) {
  const journal = join(folder, 'meta', '_journal.json')
  const entries = isFile(journal, host) ? readJson(journal, host)?.entries : undefined
  const journalled = Array.isArray(entries) ? [journal, ...entries.map((entry) => join(folder, `${entry?.tag}.sql`))] : []
  let names = []
  try {
    names = host.readdir(folder).map((entry) => entry.name)
  } catch { /* no folder */ }
  return [...journalled, ...names.map((name) => join(folder, name, 'migration.sql'))].filter((path) => isFile(path, host))
}

// `migrate(db, { migrationsFolder })` reads the folder through drizzle-orm/migrator, which expo-sqlite's, op-sqlite's
// and durable-sqlite's migrators don't import: they take the migrations as imports.
const drizzleOrm = {
  name: 'drizzle-orm',
  readers: ['migrator.js', 'migrator.cjs'],
  reads(files, { host, nameAt, warn, shown }) {
    const folders = new Map()
    let set = false
    for (const file of files) {
      if (!JS_EXTENSIONS.has(extname(file))) continue
      const source = host.readFile(file).toString('utf8')
      if (!source.includes(FOLDER_KEY)) continue
      // A relative path is from the directory of the file's package, where its scripts run.
      const cwd = ancestors(dirname(file)).find((dir) => nameAt(dir) !== undefined) ?? dirname(file)
      for (const folder of migrationsFolders(file, source, cwd)) {
        set = true
        if (folder === null) warn(`${shown(file)} sets its migrationsFolder by an expression stasis can't follow: add the migrations to ${CONFIG_FILE}'s extra`)
        else if (!folders.has(folder)) folders.set(folder, file)
      }
    }
    if (!set) warn(`no bundled file sets the migrationsFolder its migrator reads: add the migrations to ${CONFIG_FILE}'s extra`)
    return [...folders].flatMap(([folder, by]) => {
      const found = migrationsIn(folder, host)
      if (found.length === 0) warn(`${shown(folder)}, the migrationsFolder ${shown(by)} sets, holds no migrations`)
      return found
    })
  },
}

const RULES = [drizzleOrm]

// A .json is carried as JSON, as `stasis run --fs` records a read one; anything else as a resource.
export function packageReads(files, { host, baseDir, within, excludes }) {
  const nameAt = memoized((dir) => readJson(join(dir, 'package.json'), host)?.name)
  const shown = (path) => toPosix(relative(baseDir, path))
  const carried = new Map()
  for (const rule of RULES) {
    const dirOf = (file) => rule.readers.map((reader) => file.endsWith(sep + reader) && file.slice(0, -reader.length - 1)).find((dir) => dir && nameAt(dir) === rule.name)
    const dirs = [...new Set(files.map(dirOf).filter(Boolean))]
    if (dirs.length === 0) continue
    // The package's own files only pass the app's settings on.
    const sources = files.filter((file) => !dirs.some((dir) => isPathWithin(dir, file)))
    const warn = (message) => console.warn(`[stasis] ${rule.name}: ${message}`)
    const outside = []
    for (const path of rule.reads(sources, { host, nameAt, warn, shown })) {
      const real = realpathOr(path, host, null)
      if (real === null || files.includes(real) || excludes?.(real) !== undefined) continue
      if (within(real)) carried.set(real, classifyFormat(real) === 'json' ? { format: 'json' } : { resource: true })
      else outside.push(shown(path))
    }
    if (outside.length > 0) warn(`not carried, outside the project root: ${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ', ...' : ''}`)
  }
  return [...carried].map(([file, kind]) => ({ file, ...kind }))
}
