import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { readJson } from '@exodus/stasis-core/bundle-util'
import { CONFIG_FILE, JS_EXTENSIONS, classifyFormat, isPathWithin, memoized } from '@exodus/stasis-core/util'
import { WRAPPERS } from './define.js'
import { ancestors } from './loaders/paths.js'
import { isFile, realpathOr } from './resolve-typescript.js'
import { getParser, literalSpec, walkAst } from './scan.js'

// Files a package reads at runtime by a path no import spells, carried where the graph reaches the module of it that
// reads them, as `stasis bundle`, `stasis github-bundle` and buildVfsBundle build it. Found statically, never run: each
// rule names the package (by its package.json `name`), the `readers` of it (paths from its directory) and `reads`,
// which finds the files from the graph and warns where it can't tell them. They are data, carried as JSON or resources
// with no edge: what a package loads as code is an edge of the graph, as node-gyp-build's addon is (scan.js).

// drizzle-orm: `migrate(db, { migrationsFolder })` reads the migrations drizzle-kit generated, through readMigrationFiles
// (`drizzle-orm/migrator`), which every dialect's migrator but those taking imported migrations (expo-sqlite,
// op-sqlite, durable-sqlite) calls. Before 1.0 it reads `meta/_journal.json`, then each `<tag>.sql` it names; from 1.0
// each `<name>/migration.sql` in the folder, refusing a folder that still holds a journal. Both are carried.
const FOLDER_KEY = 'migrationsFolder'
const JOURNAL = join('meta', '_journal.json')
const MIGRATION = 'migration.sql'

// The functions a path is spelled with, by the module holding them.
const PATH_FUNCTIONS = new Set(['join', 'resolve'])
const URL_FUNCTIONS = new Set(['fileURLToPath'])
const MODULE_FUNCTIONS = new Map([
  ...['path', 'node:path', 'path/posix', 'node:path/posix', 'pathe'].map((name) => [name, PATH_FUNCTIONS]),
  ...['url', 'node:url'].map((name) => [name, URL_FUNCTIONS]),
])
// How many `const`s a path may go through (`const dir = ...; const folder = join(dir, ...)`).
const MAX_DEPTH = 8

const keyName = (node) => (node.computed ? null : node.key.name ?? (typeof node.key.value === 'string' ? node.key.value : null))
const requiredModule = (node) =>
  node?.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' ? literalSpec(node.arguments[0]) : null
const isImportMeta = (node, property) =>
  node?.type === 'MemberExpression' && !node.computed && node.object.type === 'MetaProperty' && node.object.meta.name === 'import' && node.property.name === property
const isProcessCwd = ({ callee, arguments: args }) =>
  callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && callee.object.name === 'process' && callee.property.name === 'cwd' && args.length === 0

// The run's cwd, as a relative path reads from it: the directory of the package holding the file (its nearest
// package.json with a `name`), where its scripts run.
const packageDirOf = (file, nameAt) => ancestors(dirname(file)).find((dir) => nameAt(dir) !== undefined) ?? dirname(file)

// What the file binds of MODULE_FUNCTIONS by local name, an object to its functions and a function to its name; and
// each `const` declared by its name, to its value, null where the name is declared more than once.
function bindingsOf(program) {
  const objects = new Map()
  const functions = new Map()
  const consts = new Map()
  const bind = (module, local, imported) => {
    const held = MODULE_FUNCTIONS.get(module)
    if (held === undefined) return
    if (imported === undefined) objects.set(local, held)
    else if (held.has(imported)) functions.set(local, imported)
  }
  walkAst(program, (node) => {
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      for (const specifier of node.specifiers) bind(node.source.value, specifier.local.name, specifier.type === 'ImportSpecifier' ? specifier.imported.name ?? specifier.imported.value : undefined)
    } else if (node.type === 'VariableDeclaration') {
      for (const { id, init } of node.declarations) {
        const module = requiredModule(init)
        if (module !== null) {
          if (id.type === 'Identifier') bind(module, id.name)
          else if (id.type === 'ObjectPattern') for (const property of id.properties) if (property.type === 'Property' && property.value.type === 'Identifier') bind(module, property.value.name, keyName(property))
        } else if (id.type === 'Identifier' && init && node.kind === 'const') {
          consts.set(id.name, consts.has(id.name) ? null : init)
        }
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
  const called = ({ callee }) => (callee.type === 'Identifier' ? functions.get(callee.name)
    : callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && objects.get(callee.object.name)?.has(callee.property.name) ? callee.property.name : undefined)
  // The file `import.meta.url`, or a `new URL(path, import.meta.url)`, names.
  const fileOfUrl = (expression, depth) => {
    if (isImportMeta(expression, 'url')) return file
    if (expression?.type !== 'NewExpression' || expression.callee.type !== 'Identifier' || expression.callee.name !== 'URL') return null
    if (expression.arguments.length !== 2 || !isImportMeta(expression.arguments[1], 'url')) return null
    const spelled = evaluate(expression.arguments[0], depth)
    try {
      return spelled === null ? null : fileURLToPath(new URL(spelled, pathToFileURL(file)))
    } catch {
      return null // not a file: URL
    }
  }
  const evaluate = (expression, depth) => {
    if (!expression || depth > MAX_DEPTH) return null
    if (WRAPPERS.has(expression.type)) return evaluate(expression.expression, depth)
    switch (expression.type) {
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
      case 'Identifier':
        if (expression.name === '__dirname') return dirname(file)
        if (expression.name === '__filename') return file
        return evaluate(consts.get(expression.name), depth + 1)
      case 'MemberExpression':
        if (isImportMeta(expression, 'dirname')) return dirname(file)
        if (isImportMeta(expression, 'filename')) return file
        return !expression.computed && expression.property.name === 'pathname' ? fileOfUrl(expression.object, depth) : null
      case 'CallExpression': {
        if (isProcessCwd(expression)) return cwd
        const name = called(expression)
        const args = expression.arguments
        if (name === 'fileURLToPath') return args.length === 1 ? fileOfUrl(args[0], depth) : null
        if (name === undefined || args.length === 0) return null
        // A spread, as anything else unspelled, is null.
        const parts = args.map((arg) => evaluate(arg, depth))
        if (parts.includes(null)) return null
        // As Node resolves one from its cwd.
        return name === 'resolve' ? resolve(cwd, ...parts) : join(...parts)
      }
      default:
        return null
    }
  }
  const spelled = evaluate(node, 0)
  return spelled === null ? null : resolve(cwd, spelled)
}

// Each `migrationsFolder` an object of the file sets (not one a pattern destructures), by the path it spells from `cwd`,
// null where only the run knows it.
function migrationsFolders(file, source, cwd) {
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
    if (node.type === 'Property' && node.kind === 'init' && !node.method && keyName(node) === FOLDER_KEY) folders.push(staticPathOf(node.value, file, cwd, bindings))
    return undefined
  })
  return folders
}

const drizzleOrm = {
  name: 'drizzle-orm',
  readers: ['migrator.js', 'migrator.cjs'],
  reads({ files, readers, dirs, host, nameAt, kept, warn, shown }) {
    // None of drizzle-orm's own files sets one for the app.
    const setBy = (file) => {
      if (!JS_EXTENSIONS.has(extname(file)) || dirs.some((dir) => isPathWithin(dir, file))) return []
      const source = host.readFile(file).toString('utf8')
      return source.includes(FOLDER_KEY) ? migrationsFolders(file, source, packageDirOf(file, nameAt)) : []
    }
    const folders = new Map()
    let set = 0
    for (const file of files) {
      for (const folder of kept(file, () => setBy(file))) {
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
      if (isFile(journal, host)) {
        carried.push(journal)
        const entries = readJson(journal, host)?.entries
        if (Array.isArray(entries)) {
          for (const tag of entries.map((entry) => entry?.tag).filter((value) => typeof value === 'string')) {
            const migration = join(folder, `${tag}.sql`)
            if (isFile(migration, host)) carried.push(migration)
            else warn(`${shown(journal)} names ${tag}, but ${shown(migration)} is missing`)
          }
        } else {
          warn(`${shown(journal)} lists no entries: carried alone`)
        }
      }
      let names = []
      try {
        names = host.readdir(folder).map((entry) => entry.name)
      } catch { /* none: told below */ }
      carried.push(...names.map((name) => join(folder, name, MIGRATION)).filter((path) => isFile(path, host)))
      if (carried.length === before) warn(`${shown(folder)}, the migrationsFolder ${shown(by)} sets, holds no migrations (meta/_journal.json, nor any <name>/migration.sql)`)
    }
    return carried
  },
}

const RULES = [drizzleOrm]

// What the packages of `files` (absolute paths the graph reached) read, by the rules, each by its real path: those the
// build can carry (`within` its root, not `excluded`), none it reached already, with how it is carried, a .json as JSON
// as `stasis run --fs` records a read one, any other file as a resource. `shown` is how a warning shows a path; `kept`
// keeps what a rule reads of a file across a lazy tree's rounds, as cmd/bundle.js's keptAcross does.
export function packageReads(files, { host, within, excluded, shown, kept = (key, read) => read() }) {
  const reached = [...files]
  const nameAt = memoized((dir) => readJson(join(dir, 'package.json'), host)?.name)
  const carried = new Map()
  let have
  for (const rule of RULES) {
    // The directory of the package a reader is of.
    const dirOf = (file) => rule.readers.map((reader) => (file.endsWith(sep + reader) ? file.slice(0, -reader.length - 1) : undefined))
      .find((dir) => dir !== undefined && nameAt(dir) === rule.name)
    const readers = reached.filter((file) => dirOf(file) !== undefined)
    if (readers.length === 0) continue
    have ??= new Set(reached)
    const warn = (message) => console.warn(`[stasis] ${rule.name}: ${message}`)
    const dirs = [...new Set(readers.map(dirOf))]
    const outside = []
    for (const path of rule.reads({ files: reached, readers, dirs, host, nameAt, kept: (key, read) => kept(`${rule.name}\0${key}`, read), warn, shown })) {
      const real = realpathOr(path, host, null)
      if (real === null || have.has(real) || carried.has(real) || excluded(real)) continue
      if (within(real)) carried.set(real, classifyFormat(real) === 'json' ? { format: 'json' } : { resource: true })
      else outside.push(path)
    }
    if (outside.length > 0) warn(`not carried, outside the project root: ${outside.slice(0, 3).map(shown).join(', ')}${outside.length > 3 ? `, and ${outside.length - 3} more` : ''}`)
  }
  return [...carried].map(([file, kind]) => ({ file, ...kind }))
}
