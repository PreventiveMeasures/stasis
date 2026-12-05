import { dirname, extname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { readJson } from '@exodus/stasis-core/bundle-util'
import { CONFIG_FILE, JS_EXTENSIONS, classifyFormat, isPathWithin, memoized } from '@exodus/stasis-core/util'
import { getParser, literalSpec, walkAst } from './scan.js'

// Files a package reads at runtime by a path no import spells, carried where the graph reaches the module of it that
// reads them, as `stasis bundle`, `stasis github-bundle` and buildVfsBundle build it. Found statically, never run: each
// rule names the package (by its package.json `name`), the `readers` of it (paths from its directory) and `reads`,
// which finds the files from the graph and warns where it can't tell them.

// drizzle-orm: `migrate(db, { migrationsFolder })` reads the migrations drizzle-kit generated, through readMigrationFiles
// (`drizzle-orm/migrator`), which every dialect's migrator but those taking imported migrations (expo-sqlite,
// op-sqlite, durable-sqlite) calls. Before 1.0 it reads `meta/_journal.json`, then each `<tag>.sql` it names; from 1.0
// each `<name>/migration.sql` in the folder, refusing a folder that still holds a journal. Both are carried.
const FOLDER_KEY = 'migrationsFolder'
const JOURNAL = join('meta', '_journal.json')
const MIGRATION = 'migration.sql'

const PATH_MODULES = new Set(['path', 'node:path', 'path/posix', 'node:path/posix', 'pathe'])
const PATH_FUNCTIONS = new Set(['join', 'resolve'])
const URL_MODULES = new Set(['url', 'node:url'])
const URL_FUNCTIONS = new Set(['fileURLToPath'])
// How many `const`s a path may go through (`const dir = ...; const folder = join(dir, ...)`).
const MAX_DEPTH = 8

const keyName = (node) => (node.computed ? null : node.key.name ?? (typeof node.key.value === 'string' ? node.key.value : null))
const requiredModule = (node) =>
  node?.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' ? literalSpec(node.arguments[0]) : null
const isImportMeta = (node, property) =>
  node?.type === 'MemberExpression' && !node.computed && node.object.type === 'MetaProperty' && node.object.meta.name === 'import' && node.property.name === property

// What the file binds of node:path (its join and resolve) and node:url (fileURLToPath), and its `const`s, by local name.
function bindingsOf(program) {
  const objects = { path: new Set(), url: new Set() }
  const functions = { path: new Map(), url: new Map() }
  const consts = new Map()
  const bind = (module, local, imported) => {
    const kind = PATH_MODULES.has(module) ? 'path' : URL_MODULES.has(module) ? 'url' : null
    if (kind === null) return
    if (imported === undefined) objects[kind].add(local)
    else if ((kind === 'path' ? PATH_FUNCTIONS : URL_FUNCTIONS).has(imported)) functions[kind].set(local, imported)
  }
  walkAst(program, (node) => {
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      for (const specifier of node.specifiers) {
        const imported = specifier.type === 'ImportSpecifier' ? specifier.imported.name ?? specifier.imported.value : undefined
        bind(node.source.value, specifier.local.name, imported)
      }
    } else if (node.type === 'VariableDeclaration') {
      for (const { id, init } of node.declarations) {
        const module = requiredModule(init)
        if (id.type === 'Identifier' && module !== null) bind(module, id.name)
        else if (id.type === 'ObjectPattern' && module !== null) {
          for (const property of id.properties) if (property.type === 'Property' && property.value.type === 'Identifier') bind(module, property.value.name, keyName(property))
        } else if (id.type === 'Identifier' && init && node.kind === 'const') consts.set(id.name, [...consts.get(id.name) ?? [], init])
      }
    }
  })
  return { objects, functions, consts }
}

// The path an expression spells, as it reads from the file at `file` run from `cwd`, or null where only the run knows
// it: string literals and templates, `+`, __dirname, __filename, import.meta.dirname and .filename, process.cwd(),
// node:path's join() and resolve(), fileURLToPath() of `new URL(path, import.meta.url)` or its `.pathname`, and a
// `const` of these, the one declared by its name in the file.
function staticPathOf(node, file, cwd, { objects, functions, consts }) {
  const calls = (call, kind) => {
    const { callee } = call
    if (callee.type === 'Identifier') return functions[kind].get(callee.name)
    const member = callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && objects[kind].has(callee.object.name)
    return member && (kind === 'path' ? PATH_FUNCTIONS : URL_FUNCTIONS).has(callee.property.name) ? callee.property.name : undefined
  }
  const urlOf = (expression, depth) => {
    if (isImportMeta(expression, 'url')) return pathToFileURL(file)
    if (expression?.type !== 'NewExpression' || expression.callee.type !== 'Identifier' || expression.callee.name !== 'URL') return null
    if (expression.arguments.length !== 2 || !isImportMeta(expression.arguments[1], 'url')) return null
    const spelled = evaluate(expression.arguments[0], depth)
    if (spelled === null) return null
    try {
      return new URL(spelled, pathToFileURL(file))
    } catch {
      return null
    }
  }
  const pathOfUrl = (url) => {
    try {
      return url?.protocol === 'file:' ? fileURLToPath(url) : null
    } catch {
      return null
    }
  }
  const evaluate = (expression, depth) => {
    if (!expression || depth > MAX_DEPTH) return null
    switch (expression.type) {
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
      case 'TSNonNullExpression':
      case 'TSTypeAssertion':
        return evaluate(expression.expression, depth)
      case 'Literal':
        return typeof expression.value === 'string' ? expression.value : null
      case 'TemplateLiteral': {
        let spelled = expression.quasis[0].value.cooked
        for (const [i, part] of expression.expressions.entries()) {
          const value = evaluate(part, depth)
          if (value === null) return null
          spelled += value + expression.quasis[i + 1].value.cooked
        }
        return spelled
      }
      case 'BinaryExpression': {
        if (expression.operator !== '+') return null
        const [left, right] = [evaluate(expression.left, depth), evaluate(expression.right, depth)]
        return left === null || right === null ? null : left + right
      }
      case 'Identifier': {
        if (expression.name === '__dirname') return dirname(file)
        if (expression.name === '__filename') return file
        const inits = consts.get(expression.name)
        return inits?.length === 1 ? evaluate(inits[0], depth + 1) : null
      }
      case 'MemberExpression':
        if (isImportMeta(expression, 'dirname')) return dirname(file)
        if (isImportMeta(expression, 'filename')) return file
        return !expression.computed && expression.property.name === 'pathname' ? pathOfUrl(urlOf(expression.object, depth)) : null
      case 'CallExpression': {
        const { callee, arguments: args } = expression
        if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && callee.object.name === 'process' && callee.property.name === 'cwd' && args.length === 0) return cwd
        if (calls(expression, 'url') === 'fileURLToPath') return args.length === 1 ? pathOfUrl(urlOf(args[0], depth)) : null
        const method = calls(expression, 'path')
        if (method === undefined || args.length === 0) return null
        const parts = args.map((arg) => (arg.type === 'SpreadElement' ? null : evaluate(arg, depth)))
        if (parts.includes(null)) return null
        // As Node resolves one from its cwd.
        return method === 'resolve' ? resolve(cwd, ...parts) : join(...parts)
      }
      default:
        return null
    }
  }
  const spelled = evaluate(node, 0)
  return spelled === null ? null : isAbsolute(spelled) ? normalize(spelled) : resolve(cwd, spelled)
}

// Each `migrationsFolder` an object of the file sets (not one a pattern destructures), by the path it spells, null
// where only the run knows it. A relative one is from the run's cwd, taken to be the directory of the package holding
// the file (its nearest package.json with a `name`), where its scripts run.
function migrationsFolders(file, source, packageDirOf) {
  let program
  try {
    program = getParser().parseSync(file, source, { sourceType: 'unambiguous' }).program
  } catch {
    return [] // the scan reports it
  }
  const bindings = bindingsOf(program)
  const folders = []
  walkAst(program, (node) => {
    if (node.type === 'ObjectPattern') return []
    if (node.type === 'Property' && node.kind === 'init' && !node.method && keyName(node) === FOLDER_KEY) folders.push(staticPathOf(node.value, file, packageDirOf(file), bindings))
    return undefined
  })
  return folders
}

const drizzleOrm = {
  name: 'drizzle-orm',
  readers: ['migrator.js', 'migrator.cjs'],
  reads({ files, readers, host, warn, shown }) {
    const own = readers.map((reader) => dirname(reader))
    const isPackageDir = memoized((dir) => readJson(join(dir, 'package.json'), host)?.name !== undefined)
    const packageDirOf = (file) => {
      for (let dir = dirname(file); ; dir = dirname(dir)) {
        if (isPackageDir(dir)) return dir
        if (dirname(dir) === dir) return dirname(file)
      }
    }
    const isFile = (path) => host.stat(path)?.isFile() === true
    const folders = new Map()
    let set = 0
    for (const file of files) {
      if (!JS_EXTENSIONS.has(extname(file)) || own.some((dir) => isPathWithin(dir, file))) continue
      const source = host.readFile(file).toString('utf8')
      if (!source.includes(FOLDER_KEY)) continue
      for (const folder of migrationsFolders(file, source, packageDirOf)) {
        set++
        if (folder === null) warn(`${shown(file)} sets its migrationsFolder by an expression stasis can't follow: add the migrations to ${CONFIG_FILE}'s extra`)
        else if (!folders.has(folder)) folders.set(folder, file)
      }
    }
    if (set === 0) warn(`${shown(readers[0])} reads the migrations from a migrationsFolder no file of the bundle sets: add them to ${CONFIG_FILE}'s extra`)
    const carried = []
    for (const [folder, by] of folders) {
      const before = carried.length
      const journal = join(folder, JOURNAL)
      if (isFile(journal)) {
        carried.push(journal)
        let entries
        try {
          ({ entries } = JSON.parse(host.readFile(journal).toString('utf8')))
        } catch { /* told below */ }
        if (!Array.isArray(entries)) warn(`${shown(journal)} lists no entries: carried alone`)
        const tags = Array.isArray(entries) ? entries.map((entry) => entry?.tag).filter((named) => typeof named === 'string') : []
        for (const tag of tags) {
          const migration = join(folder, `${tag}.sql`)
          if (isFile(migration)) carried.push(migration)
          else warn(`${shown(journal)} names ${tag}, but ${shown(migration)} is missing`)
        }
      }
      let names = []
      try {
        names = host.readdir(folder).map((entry) => entry.name)
      } catch { /* none: told below */ }
      for (const name of names) if (isFile(join(folder, name, MIGRATION))) carried.push(join(folder, name, MIGRATION))
      if (carried.length === before) warn(`${shown(folder)}, the migrationsFolder ${shown(by)} sets, holds no migrations (meta/_journal.json, nor any <name>/migration.sql)`)
    }
    return carried
  },
}

export const PACKAGE_RULES = [drizzleOrm]

// What the packages of `files` (absolute paths the graph reached) read, by the rules, each by its real path: those the
// build can carry (`within` its root, not `excluded`), none it reached already, with how it is carried, a .json as JSON
// as `stasis run --fs` records it, any other non-code file as a resource. `shown` is how a warning shows a path.
export function packageReads(files, { host, within, excluded = () => false, shown = (path) => path }) {
  const reached = [...files]
  const have = new Set(reached)
  const carried = new Map()
  const nameAt = memoized((dir) => readJson(join(dir, 'package.json'), host)?.name)
  for (const rule of PACKAGE_RULES) {
    const readers = reached.filter((file) => rule.readers.some((reader) => {
      const at = file.length - reader.length
      return at > 0 && file.endsWith(reader) && file[at - 1] === sep && nameAt(file.slice(0, at - 1)) === rule.name
    }))
    if (readers.length === 0) continue
    const warn = (message) => console.warn(`[stasis] ${rule.name}: ${message}`)
    const outside = []
    for (const path of rule.reads({ files: reached, readers, host, warn, shown })) {
      let real
      try {
        real = host.realpath(path)
      } catch {
        continue
      }
      if (have.has(real) || carried.has(real) || excluded(real)) continue
      if (!within(real)) outside.push(path)
      else carried.set(real, classifyFormat(real) === 'json' ? { format: 'json' } : { resource: true })
    }
    if (outside.length > 0) warn(`not carried, outside the project root: ${outside.slice(0, 3).map(shown).join(', ')}${outside.length > 3 ? `, and ${outside.length - 3} more` : ''}`)
  }
  return [...carried].map(([file, kind]) => ({ file, ...kind }))
}
