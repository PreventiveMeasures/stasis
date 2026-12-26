import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, posix } from 'node:path'
import { compileFunction } from 'node:vm'

import { NO_ENTRY, readJson } from '@exodus/stasis-core/bundle-util'
import { CODE_EXTENSIONS, hasNodeModulesSegment, isPathWithin, isPlainObject, memoized, pathExt } from '@exodus/stasis-core/util'
import { createVfs } from '@preventive/vfs'
import { ancestors } from '../loaders/paths.js'
import { isDir, isFile, loadTsconfigCompilerOptions } from '../resolve-typescript.js'
import { getParser, literalSpec, syntaxErrors } from '../scan.js'
import { projectView } from '../project-view.js'
import { holding, nearest } from './tree.js'

// Runs nothing of the repo. GENERATOR builds 7.10.0's client in memory; an older version's is that rewritten (DOWN).
// Pothos's types are written from the same schema engine's DMMF, as the release installed writes them (pothosTypes).

const GENERATOR = '@prisma/client-generator-ts'
const GENERATOR_VERSION = '7.10.0'
const PROVIDER = 'prisma-client'
const require = createRequire(import.meta.url)

// Newest first.
const ENGINES = {
  '7.10.0': '0edf323efd1d98336f3f0a68684b56f689b900d3',
  '7.9.1': 'e922089b7d7502aff4249d5da3420f6fa55fc6ad',
  '7.9.0': 'e922089b7d7502aff4249d5da3420f6fa55fc6ad',
  '7.8.0': '3c6e192761c0362d496ed980de936e2f3cebcd3a',
  '7.7.0': '75cbdc1eb7150937890ad5465d861175c6624711',
  '7.6.0': '75cbdc1eb7150937890ad5465d861175c6624711',
  '7.5.0': '280c870be64f457428992c43c1f6d557fab6e29e',
  '7.4.2': '94a226be1cf2967af2541cca5529f0f7ba866919',
  '7.4.1': '55ae170b1ced7fc6ed07a15f110549408c501bb3',
  '7.4.0': 'ab56fe763f921d033a6c195e7ddeb3e255bdbb57',
}
export const PRISMA_VERSIONS = Object.keys(ENGINES)
const newerThan = (version, than) => PRISMA_VERSIONS.indexOf(version) < PRISMA_VERSIONS.indexOf(than)

const readQueryCompiler = (at) => (name) => {
  const file = posix.join(at.prismaDir, 'build', name)
  if (!isFile(file, at.host)) throw new Error(`prisma: ${file}, which a ${at.target} client carries, is not in the tree`)
  return Buffer.from(at.host.readFile(file))
}

const packageFormat = ({ host, version }) => (dir) => {
  if (!newerThan(version, '7.9.1')) return 'esm'
  const file = nearestFile(host, dir, 'package.json')
  try { return file !== null && JSON.parse(host.readFile(file).toString('utf8')).type === 'module' ? 'esm' : 'cjs' } catch { return 'cjs' }
}

function compiled(main, roots, parameters, given) {
  const source = readFileSync(main, 'utf8')
  const { body } = getParser().parseSync(main, source, { sourceType: 'script' }).program
  const declaring = new Map(body.flatMap((node) => (node.declarations ?? [node]).flatMap(({ id }) => (id?.name ? [[id.name, node]] : []))))
  const kept = new Set()
  const keep = (name) => {
    const node = declaring.get(name)
    if (node === undefined || parameters.includes(name) || kept.has(node)) return
    kept.add(node)
    for (const [word] of source.slice(node.start, node.end).matchAll(/[\w$]+/gu)) keep(word)
  }
  roots.forEach(keep)
  const reached = body.filter((node) => node.directive || kept.has(node)).map((node) => source.slice(node.start, node.end)).join('\n')
  const denied = [...reached.matchAll(/\brequire\b(?:\("([^"]*)"\))?/gu)].filter(([, id]) => !Object.hasOwn(given, id)).map(([call]) => call)
  if (denied.length > 0) throw new Error(`--generate=prisma: ${main}, stripped, holds ${[...new Set(denied)].join(', ')}, beyond what stasis lets it require`)
  return compileFunction(`${reached}\nreturn { ${roots.join(', ')} }`, ['require', ...parameters], { filename: main }).bind(null, (id) => given[id])
}

function commonjs(main, given, globals = {}) {
  const modules = new Map()
  const load = (file) => {
    if (modules.has(file)) return modules.get(file).exports
    const module = { exports: {} }
    modules.set(file, module)
    const requiring = (id) => {
      if (id.startsWith('.')) return load(createRequire(file).resolve(id))
      if (!Object.hasOwn(given, id)) throw new Error(`--generate=prisma: ${file} requires ${id}, which stasis doesn't let it`)
      return given[id]
    }
    const parameters = ['exports', 'require', 'module', '__filename', '__dirname', ...Object.keys(globals)]
    compileFunction(readFileSync(file, 'utf8'), parameters, { filename: file })(module.exports, requiring, module, file, dirname(file), ...Object.values(globals))
    return module.exports
  }
  return load(main)
}

const engineMessage = (message) => { try { return JSON.parse(message).message ?? message } catch { return message } }

// One engine per schema, its panic hook its own: a panic leaves an instance in a state none was built for. The module
// it instantiates is compiled once, as an engine's state is its instance's alone.
function schemaEngines(near) {
  const glue = near.resolve('@prisma/prisma-schema-wasm')
  const fs = { readFileSync: memoized((file) => readFileSync(file)) }
  const wasmModule = memoized((bytes) => new WebAssembly.Module(bytes))
  const webAssembly = Object.create(WebAssembly, { Module: { value: function Module(bytes) { return wasmModule(bytes) } } })
  const dmmf = near.resolve('@prisma/get-dmmf')
  const besideDmmf = createRequire(dmmf)
  const dmmfGiven = Object.fromEntries(['@prisma/debug', '@streamparser/json', 'pluralize'].map((id) => [id, besideDmmf(id)]))
  const getDmmf = (engine) => commonjs(dmmf, { ...dmmfGiven, '@prisma/prisma-schema-wasm': engine })
  const schemaEngine = () => {
    let panic
    const engine = commonjs(glue, { fs }, { global: { PRISMA_WASM_PANIC_REGISTRY: { set_message: (message) => { panic = message } } }, WebAssembly: webAssembly })
    const { getDMMF } = getDmmf(engine)
    const calling = (run) => (files) => {
      try {
        return run(files)
      } catch (error) {
        throw panic === undefined ? error : new Error(`the schema engine panicked: ${panic}`, { cause: error })
      }
    }
    return {
      // Without resolving binaryTargets, which the generator never reads.
      getConfig: calling((files) => {
        const { config, errors } = JSON.parse(engine.get_config(JSON.stringify({ prismaSchema: files })))
        if (errors.length > 0) throw new Error(errors.map((error) => error.message).join('\n'))
        return config
      }),
      getDMMF: calling((files) => {
        const result = getDMMF({ datamodel: files })
        if ('error' in result) throw new Error(engineMessage(result.error.message), { cause: result.error })
        return result
      }),
      mergeSchemas: calling((files) => engine.merge_schemas(JSON.stringify({ schema: files }))),
    }
  }
  return { schemaEngine, externalToInternalDmmf: getDmmf({}).externalToInternalDmmf }
}

// buildTypedSql is left undefined: stasis passes no typedSql.
const EXPORTS = ['buildClient', 'validateDmmfAgainstDenylists', 'parseRuntimeTargetFromUnknown', 'parseGeneratedFileExtension', 'parseImportFileExtension', 'inferImportFileExtension', 'parseModuleFormatFromUnknown', 'inferModuleFormat', 'parseCompilerBuildFromUnknown']
const PARAMETERS = ['readSourceFile', 'inferModuleFormatFromNearestPackageJson', 'debug', 'buildTypedSql']
const REQUIRES = ['@prisma/client-common', '@prisma/dmmf', '@prisma/param-graph-builder', 'indent-string', 'klona', 'pluralize', 'ts-pattern']

// The peer exports none of EXPORTS, so its bundle is compiled to return them (stripping is cleanup, not a sandbox).
// @prisma/internals is never loaded (it reads the host's npm and yarn config, and patches fs and process.cwd).
export const loadGenerator = memoized(() => {
  let main
  try { main = require.resolve(GENERATOR) } catch (cause) { throw new Error(`--generate=prisma needs the optional '${GENERATOR}' ${GENERATOR_VERSION} dependency; install it`, { cause }) }
  const own = createRequire(main)
  const { version } = own('../package.json')
  if (version !== GENERATOR_VERSION) throw new Error(`--generate=prisma needs ${GENERATOR} ${GENERATOR_VERSION}, not ${version}`)
  const near = createRequire(own.resolve('@prisma/internals'))
  const { schemaEngine, externalToInternalDmmf } = schemaEngines(near)
  const internals = {
    externalToInternalDmmf,
    hasOwnProperty: Object.hasOwn,
    assertNever: (value, message) => { throw new Error(message) },
    isValidJsIdentifier: commonjs(own.resolve('@prisma/internals/dist/utils/isValidJsIdentifier.js'), {}).isValidJsIdentifier,
  }
  const given = { ...Object.fromEntries(REQUIRES.map((id) => [id, own(id)])), '@prisma/internals': internals, '@prisma/ts-builders': commonjs(own.resolve('@prisma/ts-builders'), { '@prisma/internals': internals }) }
  const run = compiled(main, EXPORTS, PARAMETERS, given)
  const { loadSchemaFiles } = compiled(near.resolve('@prisma/schema-files-loader'), ['loadSchemaFiles'], ['realFsResolver'], { 'node:path': posix })()
  return { peer: (at) => run(readQueryCompiler(at), packageFormat(at), () => {}), schemaEngine, loadSchemaFiles }
})

const nearestFile = (host, dir, name) => {
  const at = nearest(dir, holding(host, name))
  return at === null ? null : posix.join(at, name)
}

const installedPackage = (host, from, name) => {
  const file = nearestFile(host, from, `node_modules/${name}/package.json`)
  return file === null ? null : { file, version: readJson(file, host)?.version }
}

// Where the `prisma` Node resolves is unsupported (Prisma 8, say), the one `@prisma/prisma7` runs as `prisma7`.
function installedPrisma(host, dir) {
  const installed = (from) => installedPackage(host, from, 'prisma')
  const prisma = installed(dir)
  const prisma7 = PRISMA_VERSIONS.includes(prisma?.version) ? null : nearestFile(host, dir, 'node_modules/@prisma/prisma7/package.json')
  const beside = prisma7 && installed(host.realpath(posix.dirname(prisma7)))
  return PRISMA_VERSIONS.includes(beside?.version) ? beside : prisma
}

// @prisma/config's search order; only 7.10.0 reads the first two.
const CONFIG_BASES = ['prisma7.config', '.config/prisma7', ...['prisma.config', '.config/prisma', '.config/prisma.config'].flatMap((base) => [base, `${base}/index`])]
const configFiles = (bases) => bases.flatMap((base) => ['.js', '.ts', '.mjs', '.cjs', '.mts', '.cts'].map((ext) => `${base}${ext}`))
const DEFAULT_SCHEMAS = ['schema.prisma', 'prisma/schema.prisma']

const MODULES = { path: 'path', 'node:path': 'path', 'prisma/config': 'config', '@prisma/config': 'config' }

// Read from the syntax tree: the config is never run, nor anything built from it.
function configSchema(file, text) {
  const parsed = getParser().parseSync(file, text, { sourceType: 'unambiguous' })
  const [error] = syntaxErrors(parsed)
  if (error) throw new Error(`${file}: ${error.message}`)
  const refuse = (what) => { throw new Error(`${file}: ${what}, which stasis reads without running the config`) }
  const consts = new Map()
  const bound = new Map()
  const bind = (from, name, local) => bound.set(local, `${MODULES[from]}.${name}`)
  let config
  for (const node of parsed.program.body) {
    if (node.type === 'ExportDefaultDeclaration') config = node.declaration
    else if (node.type === 'ImportDeclaration') {
      for (const { type, imported, local } of node.specifiers) bind(node.source.value, type === 'ImportSpecifier' ? imported.name ?? imported.value : '*', local.name)
    } else if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const { id, init } of node.declarations) {
        const from = init?.type === 'CallExpression' && init.callee.name === 'require' && init.arguments.length === 1 ? literalSpec(init.arguments[0]) : null
        if (id.type === 'Identifier' && init) consts.set(id.name, init)
        if (from !== null && id.type === 'Identifier') bind(from, '*', id.name)
        if (from !== null && id.type === 'ObjectPattern') for (const { type, computed, key, value } of id.properties) if (type === 'Property' && !computed && value.type === 'Identifier') bind(from, key.name, value.name)
      }
    } else if (node.type === 'ExpressionStatement' && node.expression.type === 'AssignmentExpression') {
      const { left, right } = node.expression
      if (left.type === 'MemberExpression' && left.object.name === 'module' && left.property.name === 'exports') config = right
    }
  }
  if (config === undefined) refuse('no default export')
  const peel = (node, seen = new Set()) => {
    if (['TSAsExpression', 'TSSatisfiesExpression', 'ParenthesizedExpression'].includes(node.type)) return peel(node.expression, seen)
    return node.type === 'Identifier' && consts.has(node.name) && !seen.has(node.name) ? peel(consts.get(node.name), seen.add(node.name)) : node
  }
  const called = ({ type, callee }) => type === 'CallExpression' && (callee.type === 'MemberExpression' && !callee.computed && bound.get(callee.object.name) === 'path.*' ? `path.${callee.property.name}` : bound.get(callee.name))
  config = peel(config)
  if (called(config) === 'config.defineConfig' && config.arguments.length === 1) config = peel(config.arguments[0])
  if (config.type !== 'ObjectExpression') refuse('its default export is no object literal')
  const spelled = (node) => {
    node = peel(node)
    return literalSpec(node) ?? (called(node) === 'path.join' ? posix.join(...node.arguments.map(spelled)) : refuse('its `schema` is no string literal, nor path.join of them'))
  }
  let schema
  for (const property of config.properties) {
    // A spread or a computed key may name a schema stasis can't see.
    if (property.type !== 'Property' || property.computed) refuse('its config spreads or computes a key')
    if ((property.key.name ?? property.key.value) === 'schema') schema = spelled(property.value)
  }
  return schema
}

function schemaFilesAt(host, path) {
  if (isFile(path, host)) return schemaTexts(host, path)
  const view = projectView(host, '/')
  return loadGenerator().loadSchemaFiles(path, {
    listDirContents: async (dir) => view.readdir(dir),
    getEntryType: async (at) => ({ kind: view.lstat(at).type, realPath: host.realpath(at) }),
    getFileContents: async (file) => host.readFile(file).toString('utf8'),
  })
}

function projectSchema(host, dir, version) {
  const first = (names) => names.map((name) => posix.join(dir, name)).find((file) => isFile(file, host))
  const config = first(configFiles(CONFIG_BASES.slice(newerThan(version, '7.9.1') ? 0 : 2)))
  const named = config && configSchema(config, host.readFile(config).toString('utf8'))
  const path = named === undefined ? first(DEFAULT_SCHEMAS) : posix.resolve(posix.dirname(config), named)
  if (path === undefined) return null
  if (!isFile(path, host) && !isDir(path, host)) throw new Error(`${config}: its schema ${named} is no file or directory`)
  return path
}

// As its generate() infers them, from the nearest tsconfig.json as get-tsconfig 4.10 gives it, defaults included.
const ES_TARGETS = new Set(['es6', 'es2015', 'es2016', 'es2017', 'es2018', 'es2019', 'es2020', 'es2021', 'es2022', 'es2023', 'es2024', 'esnext'])
function generatorOptions(peer, host, config, outputDir) {
  const file = nearestFile(host, outputDir, 'tsconfig.json')
  const o = file === null ? undefined : loadTsconfigCompilerOptions(file, host)
  if (o?.target && ES_TARGETS.has(o.target.toLowerCase())) o.module ??= 'es6'
  else if (o?.module && o.module.toLowerCase() === 'preserve') o.moduleResolution ??= 'bundler'
  const tsconfig = o && { compilerOptions: o }
  const target = config.runtime === undefined ? 'nodejs' : peer.parseRuntimeTargetFromUnknown(config.runtime)
  const generatedFileExtension = config.generatedFileExtension === undefined ? 'ts' : peer.parseGeneratedFileExtension(config.generatedFileExtension)
  const importFileExtension = config.importFileExtension === undefined ? peer.inferImportFileExtension({ tsconfig, generatedFileExtension, target }) : peer.parseImportFileExtension(config.importFileExtension)
  const moduleFormat = config.moduleFormat === undefined ? peer.inferModuleFormat({ tsconfig, generatedFileExtension, importFileExtension, outputDir }) : peer.parseModuleFormatFromUnknown(config.moduleFormat)
  const compilerBuild = peer.parseCompilerBuildFromUnknown(config.compilerBuild, target)
  return { target, generatedFileExtension, importFileExtension, moduleFormat, compilerBuild }
}

function swap(text, from, to, { path, all, optional }) {
  if (typeof from === 'string' ? text.includes(from) : from.test(text)) return all ? text.replaceAll(from, () => to) : text.replace(from, () => to)
  if (optional) return null
  throw new Error(`prisma: ${path} of the ${GENERATOR_VERSION} client holds no ${JSON.stringify(String(from).slice(0, 80))}`)
}

const CLASS = 'internal/class'
const NAMESPACE = 'internal/prismaNamespace'
const MODELS = 'models/*'

// 7.10.0 adds the `schema` of each model to the runtime data model.
function dropModelSchemas(text, path) {
  const match = /^config\.runtimeDataModel = JSON\.parse\((".*")\)$/mu.exec(text)
  if (match === null) throw new Error(`prisma: ${path} of the ${GENERATOR_VERSION} client holds no runtimeDataModel`)
  const model = JSON.parse(JSON.parse(match[1]))
  if (JSON.stringify(JSON.stringify(model)) !== match[1]) throw new Error(`prisma: ${path}: the runtimeDataModel does not serialize back as written`)
  for (const each of Object.values(model.models)) delete each.schema
  return text.replace(match[0], () => `config.runtimeDataModel = JSON.parse(${JSON.stringify(JSON.stringify(model))})`)
}

const UNION_OPTIONS = `export type PrismaClientOptions = ({
  /**
   * Instance of a Driver Adapter, e.g., like one provided by \`@prisma/adapter-pg\`.
   */
  adapter: runtime.SqlDriverAdapterFactory
  accelerateUrl?: never
} | {
  /**
   * Prisma Accelerate URL allowing the client to connect through Accelerate instead of a direct database.
   */
  accelerateUrl: string
  adapter?: never
}) & {`

// The constructor example in the docs: with an adapter from 7.4.2, without before.
const example = (indent) => [`${indent}* const prisma = new PrismaClient({\n${indent}*   adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL })\n${indent}* })\n`, `${indent}* const prisma = new PrismaClient()\n`]
const DOWN = {
  '7.9.1': { [CLASS]: dropModelSchemas },
  '7.8.0': {
    [CLASS]: (text, path) => {
      text = swap(text, '>(options: Prisma.PrismaClientConstructorArgs<Options>): PrismaClient<', '>(options: Prisma.Subset<Options, Prisma.PrismaClientOptions> ): PrismaClient<', { path })
      return swap(text, "  in out OmitOpts extends Prisma.PrismaClientOptions['omit'] = Prisma.PrismaClientOptions['omit'],", "  in out OmitOpts extends Prisma.PrismaClientOptions['omit'] = undefined,", { path })
    },
    // 7.9.0's constructor argument type, its PrismaClientOptions split into interfaces, and its XOR.
    [NAMESPACE]: (text, path) => {
      text = swap(text, /\/\*\*\n \* Resolved type of the argument passed to the `PrismaClient` constructor\.\n[^]*?, PrismaClientOptions>;\n\n/u, '', { path })
      text = swap(text, '    ((Without<T, U> & U) | (Without<U, T> & T)) & object\n', '    (Without<T, U> & U) | (Without<U, T> & T)\n', { path })
      text = swap(text, /\/\*\*\n \* Options common to all variants of `PrismaClientOptions`[^]*?\nexport interface PrismaClientBaseOptions \{/u, UNION_OPTIONS, { path })
      return swap(text, /\n\n\/\*\*\n \* `PrismaClient` options for connecting [^]*?\nexport type PrismaClientOptions = PrismaClientOptionsWithAccelerateUrl \| PrismaClientOptionsWithAdapter/u, '', { path })
    },
  },
  '7.7.0': {
    // MongoDB's transactions take no isolation level.
    [CLASS]: (text, path) => swap(text, '[...P], options?: { maxWait?: number, timeout?: number, ', '[...P], options?: { ', { path, optional: true })
      ?? swap(text, '[...P], options?: { maxWait?: number, timeout?: number })', '[...P])', { path }),
    [NAMESPACE]: (text, path) => swap(text, /  \/\*\*\n   \* Optional maximum size for the query plan cache\.[^]*?\n  queryPlanCacheMaxSize\?: number\n/u, '', { path }),
  },
  '7.5.0': { [MODELS]: (text) => text.replace(/^export (type Get(\w+)GroupByPayload<T extends \2GroupByArgs> = )/mu, '$1') },
  '7.4.2': {
    // 7.5.0's distinct doc on each model's FindManyArgs, which 7.4.2 has on FindFirst(OrThrow)Args alone.
    [MODELS]: (text) => text.replace(/^(export type \w+FindManyArgs<.* = \{\n(?:(?!\}\n).*\n)*?)  \/\*\*\n   \* \{@link https:\/\/www\.prisma\.io\/docs\/concepts\/components\/prisma-client\/distinct Distinct Docs\}\n   \* \n   \* Filter by unique combinations of .*\n   \*\/\n(?=  distinct\?: )/gmu, '$1'),
    // From 7.5.0, MongoDB's interactive transactions take no nested $transaction.
    [CLASS]: (text) => text.replace('ITXClientDenyList | "$transaction">', 'ITXClientDenyList>'), [NAMESPACE]: (text) => text.replace("ITXClientDenyList | '$transaction'>", 'ITXClientDenyList>'),
  },
  '7.4.1': { client: (text, path) => swap(text, ...example(' '), { path, all: true }), [CLASS]: (text, path) => swap(swap(text, ...example(' '), { path, all: true }), ...example('   '), { path, all: true }) },
  '7.4.0': { [CLASS]: (text, path) => swap(text, 'https://www.prisma.io/docs/orm/prisma-client/queries/transactions', 'https://www.prisma.io/docs/concepts/components/prisma-client/transactions', { path }) },
}

const STAMPS = [
  [CLASS, (version) => `"clientVersion": "${version}",\n  "engineVersion": "${ENGINES[version]}",`],
  [NAMESPACE, (version) => ` * Prisma Client JS version: ${version}\n * Query Engine version: ${ENGINES[version]}\n`],
  [NAMESPACE, (version) => `  client: "${version}",\n  engine: "${ENGINES[version]}"\n`],
]

function asVersion(text, path, version, extension) {
  if (typeof text !== 'string') return text
  const key = path.startsWith('models/') ? MODELS : path.slice(0, -extension.length - 1)
  for (const each of PRISMA_VERSIONS.slice(1, PRISMA_VERSIONS.indexOf(version) + 1)) text = DOWN[each]?.[key]?.(text, path) ?? text
  for (const [where, stamp] of STAMPS) if (key === where) text = swap(text, stamp(GENERATOR_VERSION), stamp(version), { path })
  return text
}

const flatFiles = (map, at = '') => Object.entries(map).flatMap(([name, content]) => (typeof content === 'string' || Buffer.isBuffer(content) ? [[at + name, content]] : flatFiles(content, `${at}${name}/`)))

const readingSchema = (path, what) => Promise.try(what).catch((cause) => { throw new Error(`prisma: ${path}: ${cause.message}`, { cause }) })

const outputOf = (generator, path) => posix.resolve(posix.dirname(generator.sourceFilePath ?? path), generator.output.value)
const envOutput = (generator) => `env("${generator.output.fromEnvVar}"), which stasis doesn't read`

// The bundle takes what it reaches there as committed, however stale.
function committedOutput(host, generator, path) {
  if (generator.output === null || generator.output.fromEnvVar !== null) return undefined
  const output = outputOf(generator, path)
  return !hasNodeModulesSegment(output) && (isFile(output, host) || isDir(output, host)) ? output : undefined
}

// The types of Pothos's Prisma plugin, as each release its project installs writes them: those that import a
// `prisma-client` generator's client.js, newest first.
const POTHOS = 'prisma-pothos-types'
const POTHOS_PACKAGE = '@pothos/plugin-prisma'
export const POTHOS_VERSIONS = ['4.17.4', '4.17.3', '4.17.2', '4.17.1', '4.17.0', '4.16.0', '4.15.0', '4.14.3', '4.14.2', '4.14.1', '4.14.0', '4.13.0', '4.12.0', '4.11.0', '4.10.0', '4.9.1']
const pothosSince = (version, since) => POTHOS_VERSIONS.indexOf(version) <= POTHOS_VERSIONS.indexOf(since)
// Before 4.15.0, Pothos's generator writes with the printer of the `typescript` it requires, a peer npm installs
// at its latest. These print alike, newest first: 7.0.2 has no printer, and before 4.8.2 it fails at getDatamodel().
export const pothosPrints = (version) => !pothosSince(version, '4.15.0')
export const TYPESCRIPT_VERSIONS = [
  '6.0.3', '6.0.2', '5.9.3', '5.9.2', '5.8.3', '5.8.2', '5.7.3', '5.7.2', '5.6.3', '5.6.2', '5.5.4', '5.5.3', '5.5.2', '5.4.5', '5.4.4', '5.4.3',
  '5.4.2', '5.3.3', '5.3.2', '5.2.2', '5.1.6', '5.1.5', '5.1.3', '5.0.4', '5.0.3', '5.0.2', '4.9.5', '4.9.4', '4.9.3', '4.8.4', '4.8.3', '4.8.2',
]

const ours = (generator) => [PROVIDER, POTHOS].includes(generator.provider.value) && generator.provider.fromEnvVar === null
const SKIPPED = `stasis generates the ${JSON.stringify(PROVIDER)} and ${JSON.stringify(POTHOS)} providers' alone`
const notGenerating = (writer, why, committed) => `not generating ${writer}: ${why}${committed === undefined ? '' : `, and takes its output, ${committed}, as committed`}`

// Not warned of but with `generateDatamodel = "true"`: types alone, which nothing bundled reads.
const IN_PACKAGE = `with no output, it writes into ${POTHOS_PACKAGE}, which stasis leaves as installed`

const DEFAULT_OUTPUTS = { __proto__: null, 'prisma-client-js': '.prisma/client', [POTHOS]: `${POTHOS_PACKAGE}/generated` }

// Where the types import the client from: `clientOutput` as given, else the first `prisma-client` generator's
// output (or else `prisma-client-js`'s), resolved as `prisma generate` hands it over, an absolute path.
function pothosClient(generator, generators, path) {
  const others = generators.filter((other) => other !== generator)
  const of = (provider) => others.find((other) => other.provider.value === provider)
  let location = generator.config.clientOutput
  if (location === undefined) {
    const client = of(PROVIDER) ?? of('prisma-client-js')
    if (client === undefined) throw new Error(`prisma: ${path}: generator ${generator.name} names no clientOutput, and no "prisma-client" or "prisma-client-js" generator beside it has a client to import`)
    if (client.output === null) return { why: `it imports generator ${client.name}'s client, whose default output stasis doesn't resolve` }
    if (client.output.fromEnvVar !== null) return { why: `it imports generator ${client.name}'s client, whose output is ${envOutput(client)}` }
    location = outputOf(client, path)
  }
  if (typeof location !== 'string') throw new Error(`prisma: ${path}: generator ${generator.name}'s clientOutput is no string`)
  if (location.startsWith('@') || ['.js', '.ts', '.cjs', '.mjs', '.cts', '.mts'].some((ext) => location.endsWith(ext))) return { location }
  const joined = posix.join(location, of(PROVIDER) === undefined ? 'index.js' : 'client.js')
  return { location: location.startsWith('./') ? `./${joined}` : joined }
}

// Pothos's earlier output, however reformatted since.
const isPothosTypes = (text) => /^\uFEFF?\/\* eslint-disable \*\//u.test(text) && /^export default interface PrismaTypes \{/mu.test(text)

// A link on the way to `output`, which `prisma generate` writes through but stasis would replace. A file above it
// fails, as it does there.
function linkOnTheWay(host, output) {
  for (const at of [...ancestors(output)].toReversed().slice(1)) {
    let link
    try {
      link = host.readlink(at)
    } catch (error) {
      if (NO_ENTRY.has(error.code)) return undefined
      throw error
    }
    if (link !== null) return `its output ${output} runs through the link ${at}, which stasis doesn't write through`
    if (at !== output && isFile(at, host)) throw new Error(`prisma: ${output} runs through the file ${at}`)
  }
  return undefined
}

// Why writing at `output` would replace the repo's own: a link on the way, or a file there other than Pothos's
// types or an empty one.
function replacing(host, output) {
  const linked = linkOnTheWay(host, output)
  if (linked !== undefined) return linked
  if (!isFile(output, host)) return undefined
  const text = host.readFile(output).toString('utf8')
  return text.trim() === '' || isPothosTypes(text) ? undefined : `its output ${output} holds a file that isn't Pothos's types, which stasis doesn't write over`
}

// Prisma's mark of an earlier client, and the files it heads as generated (prisma-client-js's header unclosed).
const CLIENT_FILES = ['client.ts', 'client.mts', 'client.cts', 'client.d.ts']
const HEADED_FILES = ['client.ts', 'client.mts', 'client.cts', 'client.js']
const isPrismaGenerated = (text) => /^\uFEFF?\s*\/\* !!! This is code generated by Prisma\. Do not edit directly\. !!!/u.test(text)

// Why a client at `output` would replace the repo's own: a link on the way, or a client.* Prisma didn't write. A file
// there, or a folder Prisma wouldn't take for a client, fails as in `prisma generate`.
function clientReplacing(host, output) {
  const linked = linkOnTheWay(host, output)
  if (linked !== undefined) return linked
  if (isFile(output, host)) throw new Error(`prisma: ${output} is a file, where Prisma's generator writes a directory`)
  const names = isDir(output, host) ? host.readdir(output).map((entry) => entry.name) : []
  if (names.length === 0) return undefined
  if (!CLIENT_FILES.some((name) => names.includes(name))) throw new Error(`prisma: ${output} exists and is not empty but doesn't look like a generated Prisma Client`)
  const generated = (name) => names.includes(name) && isFile(posix.join(output, name), host) && isPrismaGenerated(host.readFile(posix.join(output, name)).toString('utf8'))
  return HEADED_FILES.some(generated) ? undefined : `its output ${output} holds a client Prisma didn't generate, which stasis doesn't write over`
}

// TypeScript's printer's string literal, Pothos's before 4.15.0: as JSON's, but for control characters, and with
// each UTF-16 unit beyond ASCII escaped.
const PRINTED_ESCAPES = { '\t': '\\t', '\v': '\\v', '\f': '\\f', '\b': '\\b', '\r': '\\r', '\n': '\\n', '\\': '\\\\', '"': '\\"' }
const unitEscapes = (text) => Array.from({ length: text.length }, (_, i) => `\\u${text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`).join('')
const printedString = (text) => {
  // eslint-disable-next-line no-control-regex -- those are what the printer escapes
  const escaped = text.replaceAll(/[\\"\0-\x1f]/gu, (char, at) => PRINTED_ESCAPES[char] ?? (char !== '\0' ? unitEscapes(char) : /\d/u.test(text[at + 1] ?? '') ? '\\x00' : '\\0'))
  return `"${escaped.replaceAll(/\P{ASCII}+/gu, unitEscapes)}"`
}

function pothosTypes({ version, dmmf, config, location, output }) {
  const string = pothosPrints(version) ? printedString : JSON.stringify
  const { models } = dmmf.datamodel
  const inputs = dmmf.schema.inputObjectTypes.prisma
  const has = (name) => inputs?.some((input) => input.name === name)
  const orderBy = (model) => {
    const names = [`${model}OrderByWithRelationInput`, `${model}OrderByWithRelationAndSearchRelevanceInput`]
    return inputs?.find((input) => names.includes(input.name))?.name ?? names[0]
  }
  const union = (fields) => (fields.length > 0 ? fields.map((field) => string(field.name)).join(' | ') : 'never')
  const utils = config.prismaUtils === 'true'
  const types = models.map(({ name, fields }) => {
    const relations = fields.filter((field) => !!field.relationName)
    const shapes = relations.map((field) => [
      `            ${field.name}: {`,
      `                Shape: ${field.isList ? `${field.type}[]` : field.isRequired ? field.type : `${field.type} | null`};`,
      `                Name: ${string(field.type)};`,
      `                Nullable: ${!field.isRequired};`,
      '            };',
    ].join('\n'))
    return [
      `    ${name}: {`,
      `        Name: ${string(name)};`,
      `        Shape: ${name};`,
      `        Include: ${relations.length > 0 ? `Prisma.${name}Include` : 'never'};`,
      `        Select: Prisma.${name}Select;`,
      `        OrderBy: Prisma.${orderBy(name)};`,
      `        WhereUnique: Prisma.${name}WhereUniqueInput;`,
      `        Where: Prisma.${name}WhereInput;`,
      `        Create: ${utils && has(`${name}CreateInput`) ? `Prisma.${name}CreateInput` : '{}'};`,
      // A view has no update input: from 4.14.0, none is named.
      `        Update: ${utils && (has(`${name}UpdateInput`) || !pothosSince(version, '4.14.0')) ? `Prisma.${name}UpdateInput` : '{}'};`,
      `        RelationName: ${union(relations)};`,
      `        ListRelations: ${union(relations.filter((field) => field.isList))};`,
      shapes.length > 0 ? `        Relations: {\n${shapes.join('\n')}\n        };` : '        Relations: {};',
      '    };',
    ].join('\n')
  })
  const documented = config.documentation === 'true'
  const datamodel = { datamodel: { models: Object.fromEntries(models.map((model) => [model.name, {
    fields: model.fields.map((field) => ({
      type: field.type, kind: field.kind, name: field.name, isRequired: field.isRequired, isList: field.isList, hasDefaultValue: field.hasDefaultValue, isUnique: field.isUnique,
      isId: field.isId, relationName: field.relationName, relationFromFields: field.relationFromFields, isUpdatedAt: field.isUpdatedAt, documentation: documented ? field.documentation : undefined,
    })),
    primaryKey: model.primaryKey ? { name: model.primaryKey.name, fields: model.primaryKey.fields } : null,
    uniqueIndexes: model.uniqueIndexes.map((index) => ({ name: index.name, fields: index.fields })),
    documentation: documented ? model.documentation : undefined,
  }])) } }
  const statements = [
    `import type { ${['Prisma', ...models.map((model) => model.name)].join(', ')} } from ${string(location)};`,
    `import type { PothosPrismaDatamodel } from ${string(config.pluginPath ?? POTHOS_PACKAGE)};`,
    ['export default interface PrismaTypes {', ...types, '}'].join('\n'),
    `export function getDatamodel(): PothosPrismaDatamodel${output.endsWith('.d.ts') ? ';' : ` { return JSON.parse(${string(JSON.stringify(datamodel))}); }`}`,
  ]
  // Before 4.12.0, getDatamodel() only where asked for.
  const withDatamodel = pothosSince(version, '4.12.0') ? config.generateDatamodel !== 'false' : config.generateDatamodel === 'true'
  return `/* eslint-disable */\n${(withDatamodel ? statements : [statements[0], statements[2]]).join('\n')}`
}

// A directory of .prisma files is walked as Prisma's loader walks it: through links, by real path.
function schemaTexts(host, path) {
  if (isFile(path, host)) return [[path, host.readFile(path).toString('utf8')]]
  const seen = new Set()
  const walk = (dir) => {
    const real = host.realpath(dir)
    if (seen.has(real)) return []
    seen.add(real)
    return host.readdir(real).map((entry) => entry.name).toSorted().flatMap((name) => {
      const at = posix.join(real, name)
      if (isDir(at, host)) return walk(at)
      return at.endsWith('.prisma') && isFile(at, host) ? [[host.realpath(at), host.readFile(at).toString('utf8')]] : []
    })
  }
  return walk(path)
}

// Read without Prisma's parser, which another Prisma's schema needn't satisfy and which needs the optional peer.
function generatorBlocks(host, path) {
  let files
  try { files = schemaTexts(host, path) } catch { return [] }
  return files.flatMap(([file, text]) => [...text.replaceAll(/\/\/.*$/gmu, '').matchAll(/^\s*generator\s+(\w+)\s*\{([^}]*)\}/gmu)].map(([, name, body]) => {
    const field = (key) => {
      const found = body.match(new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|env\\(\\s*"([^"]*)"\\s*\\))`, 'mu'))
      return found === null ? null : { value: found[1] ?? null, fromEnvVar: found[2] ?? null }
    }
    return { name, provider: field('provider') ?? { value: null, fromEnvVar: null }, output: field('output'), sourceFilePath: file }
  }))
}

// Looked for before any `prisma` is read, which a lazy tree fetches once read.
const hasSchema = (host) => holding(host, ...configFiles(CONFIG_BASES), ...DEFAULT_SCHEMAS)
export const schemaProjects = (host, root, projects) => new Set([...projects].filter((project) => hasSchema(host)(posix.join(root, project))))

/* eslint-disable no-await-in-loop -- one project at a time, in the order its warnings read */
export async function generatePrismaClients({ host, root, projects, strict = true, shared = false }) {
  const outputs = []
  const reasons = new Map()
  const schemas = new Map()
  const say = strict ? (message) => { console.warn(`[stasis] prisma: ${message}`) } : undefined
  const skip = (what, why, committed) => say?.(notGenerating(what, why, committed))
  for (const project of [...projects].toSorted()) {
    const dir = posix.join(root, project)
    const prisma = installedPrisma(host, dir)
    const supported = PRISMA_VERSIONS.includes(prisma?.version)
    const path = await Promise.try(projectSchema, host, dir, supported ? prisma.version : GENERATOR_VERSION).catch((error) => skip(`for ${dir}`, error.message))
    schemas.set(project, path || null)
    if (!path) continue
    // Checked before parsing: another Prisma's schema needn't satisfy 7.10.0.
    if (!supported) {
      reasons.set(path, `stasis generates as Prisma ${PRISMA_VERSIONS.at(-1)} to ${PRISMA_VERSIONS[0]} do, and ${prisma === null ? 'none is installed' : `${prisma.file} is ${prisma.version}`}`)
      skip(`for ${path}`, reasons.get(path))
      continue
    }
    try {
      outputs.push(...await generateSchema({ host, dir, path, prisma, say, skip, reasons }))
    } catch (error) {
      if (strict) throw error
      reasons.set(path, error.message.replace(/^prisma: /u, ''))
    }
  }
  const dirs = outputs.map(({ dir }) => dir)
  const twice = dirs.find((dir, i) => dirs.indexOf(dir) !== i)
  if (twice !== undefined && !shared) throw new Error(`prisma: ${twice} is the output of more than one generator`)
  return { outputs, reasons, schemas }
}
/* eslint-enable no-await-in-loop */

// The types Pothos would write at `output`, else `why` stasis doesn't generate them.
function pothosOutput({ host, dir, path, generator, generators, dmmf, output }) {
  if (hasNodeModulesSegment(output)) return { why: `its output ${output} is in node_modules, which stasis leaves as installed` }
  // As `prisma generate` finds its bin, beside the project's `prisma`.
  const pothos = installedPackage(host, dir, POTHOS_PACKAGE)
  if (!POTHOS_VERSIONS.includes(pothos?.version)) return { why: `stasis generates as Pothos ${POTHOS_VERSIONS.at(-1)} to ${POTHOS_VERSIONS[0]} do, and ${pothos === null ? 'none is installed' : `${pothos.file} is ${pothos.version}`}` }
  // As its generator requires it, from where the package really is.
  const typescript = pothosPrints(pothos.version) ? installedPackage(host, host.realpath(posix.dirname(pothos.file)), 'typescript') : undefined
  if (typescript !== undefined && !TYPESCRIPT_VERSIONS.includes(typescript?.version)) {
    const range = `TypeScript ${TYPESCRIPT_VERSIONS.at(-1)} to ${TYPESCRIPT_VERSIONS[0]}`
    return { why: `Pothos ${pothos.version} writes with TypeScript's printer, stasis as ${range} print, and ${typescript === null ? 'none is installed' : `${typescript.file} is ${typescript.version}`}` }
  }
  const { why, location } = pothosClient(generator, generators, path)
  if (why !== undefined) return { why }
  // Another value Pothos writes as JSON from 4.15.0, and before fails to print.
  if (!['undefined', 'string'].includes(typeof generator.config.pluginPath)) throw new Error(`prisma: ${path}: generator ${generator.name}'s pluginPath is no string`)
  const replaced = replacing(host, output)
  if (replaced !== undefined) return { why: replaced }
  return { version: pothos.version, types: pothosTypes({ version: pothos.version, dmmf, config: generator.config, location, output }) }
}

// Each client, then each Pothos's types, so that `outputs` lists them; why one isn't generated in `reasons` by its output.
async function generateSchema({ host, dir, path, prisma, say, skip, reasons }) {
  const files = await readingSchema(path, () => schemaFilesAt(host, path))
  const engine = loadGenerator().schemaEngine()
  const config = await readingSchema(path, () => engine.getConfig(files))
  const generators = config.generators.filter(ours)
  for (const other of config.generators.filter((generator) => !ours(generator))) say?.(notGenerating(`${path}'s generator ${other.name}`, SKIPPED, committedOutput(host, other, path)))
  if (generators.length === 0) return []
  for (const warning of config.warnings) say?.(warning)
  if (config.datasources.length === 0) throw new Error(`prisma: ${path} defines no datasource`)
  const dmmf = await readingSchema(path, () => engine.getDMMF(files))
  const clients = generators.filter((generator) => generator.provider.value === PROVIDER)
  const datamodel = clients.length === 0 ? undefined : await readingSchema(path, () => engine.mergeSchemas(files))
  const { datasources } = config
  const outputs = []
  for (const generator of clients) {
    if (generator.output === null) throw new Error(`prisma: ${path}: generator ${generator.name} names no output`)
    if (generator.output.fromEnvVar !== null) {
      skip(`${path}'s generator ${generator.name}`, `its output is ${envOutput(generator)}`)
      continue
    }
    const outputDir = outputOf(generator, path)
    if (hasNodeModulesSegment(outputDir)) throw new Error(`prisma: ${path}: generator ${generator.name}'s output ${outputDir} is in node_modules`)
    const replaced = clientReplacing(host, outputDir)
    if (replaced !== undefined) {
      reasons.set(outputDir, replaced)
      skip(`${path}'s generator ${generator.name}`, replaced, committedOutput(host, generator, path))
      continue
    }
    const client = { host, version: prisma.version, prismaDir: posix.dirname(prisma.file) }
    const peer = loadGenerator().peer(client)
    const options = generatorOptions(peer, host, generator.config, outputDir)
    client.target = options.target
    const built = peer.buildClient({
      datamodel, schemaPath: path, runtimeBase: '@prisma/client/runtime', outputDir, generator, dmmf, datasources, binaryPaths: {},
      engineVersion: ENGINES[GENERATOR_VERSION], clientVersion: GENERATOR_VERSION, activeProvider: datasources[0]?.activeProvider, tsNoCheckPreamble: true, ...options,
    })
    const denied = peer.validateDmmfAgainstDenylists(built.prismaClientDmmf)
    if (denied) throw new Error(`prisma: ${path} contains reserved keywords, to rename: ${denied.map((error) => error.message).join(', ')}`)
    const generated = new Map(flatFiles(built.fileMap).map(([file, content]) => [file, asVersion(content, file, prisma.version, options.generatedFileExtension)]))
    outputs.push({ dir: outputDir, files: generated, schema: path, generator: generator.name, prisma: prisma.version })
  }
  for (const generator of generators.filter((each) => each.provider.value === POTHOS)) {
    const writer = `${path}'s generator ${generator.name}`
    if (generator.output === null) {
      if (generator.config.generateDatamodel === 'true') skip(writer, IN_PACKAGE)
      continue
    }
    if (generator.output.fromEnvVar !== null) {
      skip(writer, `its output is ${envOutput(generator)}`)
      continue
    }
    const output = outputOf(generator, path)
    const { why, version, types } = pothosOutput({ host, dir, path, generator, generators: config.generators, dmmf, output })
    if (why !== undefined) {
      reasons.set(output, why)
      skip(writer, why, committedOutput(host, generator, path))
      continue
    }
    // One file, at its output.
    outputs.push({ dir: output, files: new Map([['', types]]), schema: path, generator: generator.name, prisma: prisma.version, pothos: version })
  }
  return outputs
}

export function expectedOutputs({ host, root, projects, outputs = [], reasons = new Map(), schemas, off }) {
  const generated = new Set(outputs.map(({ dir }) => dir))
  const taken = (dir, version) => {
    try {
      return projectSchema(host, dir, version)
    } catch {
      return null
    }
  }
  return [...projects].toSorted().flatMap((project) => {
    const dir = posix.join(root, project)
    const paths = schemas?.has(project) ? [schemas.get(project)] : new Set([GENERATOR_VERSION, PRISMA_VERSIONS.at(-1)].map((version) => taken(dir, version)))
    return [...paths].filter(Boolean).flatMap((path) => generatorBlocks(host, path).flatMap((generator) => {
      const writer = `${path}'s generator ${generator.name}`
      if (generator.output === null) {
        const specifier = generator.provider.fromEnvVar === null ? DEFAULT_OUTPUTS[generator.provider.value] : undefined
        return specifier === undefined ? [] : [{ specifier, writer, why: off ?? (ours(generator) ? IN_PACKAGE : SKIPPED) }]
      }
      if (generator.output.fromEnvVar !== null) return []
      const output = outputOf(generator, path)
      if (generated.has(output)) return []
      return [{ path: output, writer, why: off ?? (!ours(generator) ? SKIPPED : reasons.get(path) ?? reasons.get(output) ?? "stasis didn't generate it") }]
    }))
  })
}

function withoutExtension(path) {
  const stripped = path.replace(/\.d\.[mc]?ts$/iu, '')
  const ext = pathExt(stripped)
  return CODE_EXTENSIONS.has(ext) ? stripped.slice(0, -ext.length - 1) : stripped
}

export function generatedMiss(expected) {
  const outputs = expected.filter(({ path }) => path !== undefined).map((each) => ({ ...each, bare: withoutExtension(each.path) }))
  const defaults = expected.filter(({ specifier }) => specifier !== undefined)
  return (u) => {
    const hit = outputs.find(({ path, bare }) => u.targets?.some((target) => isPathWithin(path, target) || withoutExtension(target) === bare || posix.join(target, 'index') === bare)) ??
      defaults.find(({ specifier }) => u.spec === specifier || u.spec?.startsWith(`${specifier}/`))
    return hit && `${hit.writer} would write it, but ${hit.why}`
  }
}

export function committedWarnings(expected, bundle, root) {
  const skipped = expected.filter(({ path, why }) => path !== undefined && why === SKIPPED && !hasNodeModulesSegment(path))
  const files = [...bundle.sources.keys()]
  return skipped.filter(({ path }) => {
    const rel = posix.relative(root, path)
    return bundle.sources.has(rel) || files.some((file) => file.startsWith(`${rel}/`))
  }).map(({ writer, path }) => `[stasis] prisma: ${notGenerating(writer, SKIPPED, path)}`)
}

export function reachedProjects(host, root, projects, paths) {
  const manifests = new Map([...projects].map((dir) => {
    const json = readJson(posix.join(root, dir, 'package.json'), host)
    return [dir, isPlainObject(json) ? json : {}]
  }))
  const byName = new Map([...manifests].map(([dir, { name }]) => [name, dir]))
  const projectOf = (dir) => posix.relative(root, dir) || '.'
  const reached = new Set(paths.map((path) => nearest(path, (dir) => manifests.has(projectOf(dir)))).filter((dir) => dir !== null).map(projectOf))
  for (const dir of reached) {
    const json = manifests.get(dir)
    const names = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((field) => (isPlainObject(json[field]) ? Object.keys(json[field]) : []))
    for (const name of names) if (byName.has(name)) reached.add(byName.get(name))
  }
  return reached
}

// What deleteOutputDir clears before writing (its globs skip dot paths).
const isStale = (path) => /(?:\.(?:js|ts|mts|cts|wasm|prisma)$|^package\.json$|^[^/]*\.node$|^(?:query|schema)-engine-[^/]*$)/u.test(path) && !path.split('/').some((name) => name.startsWith('.'))

export function withPrismaClients(vfs, outputs) {
  const out = createVfs()
  out.mount(vfs, '/')
  for (const { dir, files, pothos } of outputs) {
    if (pothos !== undefined && out.isDirectory(dir)) throw new Error(`prisma: ${dir} is a directory, where Pothos's generator writes a file`)
    if (pothos === undefined && out.isDirectory(dir)) for (const { type, path } of out.walk(dir).toArray()) if (type === 'file' && isStale(posix.relative(dir, path))) out.unlink(path)
    out.mount(createVfs(Object.fromEntries([...files].map(([path, text]) => [posix.join(dir, path), text]))), '/', { clash: 'replace' })
  }
  return out
}
