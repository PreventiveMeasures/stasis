import { basename, dirname, extname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { diskHost } from '@exodus/stasis-core/host'
import { classifyFormat, isForbiddenFile, isPathWithin, JS_EXTENSIONS, memoized, splitNodeModulesPath, toPosix } from '@exodus/stasis-core/util'
import { babelNamedModules, parseModule, readLists, requireFrom, standardizeBabelName } from './cmd/bundle.js'
import { WRAPPERS, branchFolder, parseDefine, walkFolded } from './define.js'
import { isNextConfig, mdxPluginsOf, NEXTRA, setsOf } from './next-entries.js'
import { isFile, loadTsconfigCompilerOptions, locatePackage, parseJsonc, readManifest, tsconfigFiles } from './resolve-typescript.js'
import { getParser, literalSpec, Scan, walkAst } from './scan.js'

// Under `next` (doc/bundle.md#nextjs-toolchain---next): what `next build` and `next start` read of a Next.js app
// besides the files it imports. Next itself, whose files Turbopack and the server load by paths no import spells;
// each package's per-platform binaries; and the configs Next and its loaders find by name, with what they name.

const SCRIPT_EXTENSIONS = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts']
// As Turbopack finds a PostCSS config (a superset of Next's webpack build's), in the nearest directory holding one.
const POSTCSS_CONFIGS = [
  ...['.postcssrc', '.config/postcssrc'].flatMap((name) => ['', '.json', '.yaml', '.yml', ...SCRIPT_EXTENSIONS.map((ext) => `.${ext}`)].map((ext) => `${name}${ext}`)),
  ...[...SCRIPT_EXTENSIONS, 'json'].map((ext) => `postcss.config.${ext}`),
]
// Next's BABEL_CONFIG_FILES, in the app's directory.
const BABEL_CONFIGS = ['.babelrc', '.babelrc.json', '.babelrc.js', '.babelrc.mjs', '.babelrc.cjs', 'babel.config.js', 'babel.config.json', 'babel.config.mjs', 'babel.config.cjs']
// Tailwind CSS 3's, which its PostCSS plugin loads from the app's directory.
const TAILWIND_CONFIGS = SCRIPT_EXTENSIONS.map((ext) => `tailwind.config.${ext}`)
// Browserslist's, in the nearest directory holding one (its package.json key travels with the package.json).
const BROWSERSLIST_CONFIGS = ['.browserslistrc', 'browserslist']
// What Next's find-root.js looks for, from the app's directory up: a workspace marker, else a lockfile.
const ROOT_FILES = ['package.json', 'pnpm-workspace.yaml', 'lerna.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb']
// What Next's TypeScript setup checks for (verify-typescript-setup.js), even with type checking off.
const TYPESCRIPT_SETUP = [['typescript', ['package.json', 'lib/typescript.js']], ['@types/react', ['package.json', 'index.d.ts']], ['@types/node', ['package.json', 'index.d.ts']]]
const TS_FILE = /\.(?:[cm]?ts|tsx)$/u
const DECLARATION = /\.d\.[cm]?ts$/u

// What a deployment of the app runs (doc/bundle.md#deployed-and-build-only-code), by Next's own trace of its server
// (collect-build-traces.js), relative to Next's directory. Its roots: Next's server, as a standalone one starts too, and
// the runtimes it loads; what `next start` runs (with what NEXT_BIN requires but the commands it runs); what `next build`
// compiles into each route and the client from its own build's directory (the route templates, polyfills, the modules
// its loaders and SWC import into the app's code), the client entries, the default pages and the React Next vendors,
// which it compiles the app's React from, either channel; and the externals a compiled route requires.
const NEXT_BIN = 'dist/bin/next'
const NEXT_COMMANDS = 'dist/cli'
const DEPLOYED_ROOTS = [
  /^dist\/server\/(?:next-server|next|require-hook|lib\/start-server)\.js$/u,
  /^dist\/cli\/next-start\.js$/u,
  /^dist\/compiled\/next-server\/[^/]+\.runtime\.prod\.js$/u,
  /^dist\/server\/route-modules\/(?:app-page|pages)\/(?:module\.compiled|vendored\/contexts\/[^/]+)\.js$/u,
  /^dist\/build\/(?:templates|polyfills)\/.+\.js$/u,
  /^dist\/build\/swc\/helpers\.js$/u,
  /^dist\/build\/webpack\/loaders\/(?:next-flight-loader\/(?!index\.js$)[^/]+|[^/]+-stub|.+\/runtime\/[^/]+)\.js$/u,
  /^dist\/client\/(?:app-)?next(?:-turbopack)?\.js$/u,
  /^dist\/pages\/[^/]+\.js$/u,
  /^dist\/compiled\/(?:react|react-dom|react-server-dom-turbopack|react-server-dom-webpack|scheduler)(?:-experimental)?\/[^/]+\.js$/u,
  /^dist\/(?!esm\/).+\.external\.js$/u,
]
// Where it stops for every server (but the CLI's upgrade workflows, which `next start` sets up), and Next's dev server,
// which `next dev` alone starts.
const NOT_DEPLOYED = [
  /^dist\/compiled\/next-server\/[^/]+\.dev\.js$/u,
  /^dist\/compiled\/webpack\/[^/]+$/u,
  /^dist\/server\/lib\/route-resolver/u,
  /^dist\/server\/lib\/native-route[^/]*\.js$/u,
  /^dist\/compiled\/@mswjs\/interceptors\/ClientRequest\/(?:LICENSE$|llhttp\/)/u,
  /^dist\/server\/dev\/next-dev-server\.js$/u,
  /^dist\/server\/lib\/router-utils\/setup-dev-bundler\.js$/u,
]
// The packages Next vendors for its build, its dev server and its tooling alone: its bundlers' loaders and plugins,
// Babel, its CSS tooling and minifiers, its font loaders, tracer and test mode.
const BUILD_ONLY_VENDORED = [
  '@modelcontextprotocol/sdk', '@mswjs/interceptors', '@next/font', '@next/react-refresh-utils', '@vercel/blob', '@vercel/nft', '@vercel/routing-utils',
  'acorn', 'anser', 'babel', 'babel-packages', 'cssnano-simple', 'data-uri-to-buffer', 'devalue', 'glob', 'http-proxy-agent', 'https-proxy-agent',
  'icss-utils', 'ignore-loader', 'json5', 'loader-runner', 'loader-utils2', 'loader-utils3', 'lodash.curry', 'lru-cache', 'neo-async', 'postcss-[^/]+',
  'react-refresh', 'sass-loader', 'schema-utils2', 'schema-utils3', 'serve-handler', 'shell-quote', 'source-map08', 'terser', 'unistore',
  'webpack-sources1', 'webpack-sources3',
]
// What only the build, `next dev` or Next's tooling runs of Next (relative to its directory, its ESM build's as its
// CommonJS one's), of what DEPLOYED_ROOTS don't reach. The rest of Next is a deployment's: Turbopack and webpack compile
// the app's output from it by aliases Node's resolution doesn't take (a `.browser` variant, a polyfill of a builtin).
const BUILD_ONLY = [
  /^(?:babel|jest)\.js$/u,
  /^(?:dist\/)?experimental\/test(?:ing|mode)\//u,
  /^dist\/(?:build|cli|export|telemetry|bundle-analyzer|diagnostics|next-devtools)\//u,
  /^dist\/(?:server|client)\/dev\//u,
  /^dist\/server\/lib\/(?:route-resolver|native-route[^/]*\.js$|router-utils\/setup-dev-bundler\.js$)/u,
  /^dist\/compiled\/next-server\/[^/]+\.dev\.js$/u,
  new RegExp(`^dist/compiled/(?:${BUILD_ONLY_VENDORED.map((name) => name.replaceAll('.', String.raw`\.`)).join('|')})/`, 'u'),
]
// What webpack writes into the app's output, from its own runtime and mini-css-extract-plugin's: build-only to a Turbopack build.
const WEBPACK_RUNTIME = /^dist\/compiled\/(?:webpack|mini-css-extract-plugin)\//u
const ESM_BUILD = 'dist/esm/'
// React's development builds, installed or vendored by Next.
const REACT_DEVELOPMENT = /\/(?:node_modules|dist\/compiled)\/(?:react|react-dom|react-dom-server-turbopack|react-server-dom-turbopack|react-server-dom-webpack|scheduler)(?:-experimental)?\/(?:.+\/)?[^/]+\.development\.js$/u
// What Next's require hook resolves for the app's code, from Next.
const REQUIRE_HOOK_OVERRIDES = ['styled-jsx', 'styled-jsx/style']

// Every reached file that isn't code is carried as a resource: the toolchain's native addons, WASM and data.
const ANY_RESOURCE = { has: () => true }

const BUNDLED = { label: '--next', dir: 'a bundled dependency', pattern: 'bundledDependencies' }

const isRelative = (spec) => spec.startsWith('.') || spec.startsWith('/')
const packageName = (spec) => spec.split('/', spec.startsWith('@') ? 2 : 1).join('/')
const isScript = (file) => SCRIPT_EXTENSIONS.includes(extname(file).slice(1))
const isTraced = (file) => JS_EXTENSIONS.has(extname(file)) && !DECLARATION.test(file)

// The directories from `dir` up to `root`, both included.
function* upTo(dir, root) {
  for (let at = dir; isPathWithin(root, at); at = dirname(at)) {
    yield at
    if (at === root || dirname(at) === at) return
  }
}

const existing = (host, dir, names) => names.map((name) => join(dir, name)).filter((file) => isFile(file, host))
const nearest = (host, dir, root, names) => upTo(dir, root).map((at) => existing(host, at, names)).find((found) => found.length > 0) ?? []

function installedDir(host, from, name) {
  const found = locatePackage(from, name, host)
  return found === null || !isFile(join(found.pkgDir, 'package.json'), host) ? null : host.realpath(found.pkgDir)
}

// Which bundlers `next build` runs the app with, by the scripts of its package.json that run it: Turbopack from Next 16
// but with `--webpack`, webpack before it but with `--turbopack`. Either, where none runs it.
const NEXT_BUILD_RUN = /\bnext\s+build\b([^&|;]*)/gu
function bundlersOf(dir, next, host) {
  const major = Number.parseInt(readManifest(join(next, 'package.json'), host)?.version, 10)
  const scripts = Object.values(readManifest(join(dir, 'package.json'), host)?.scripts ?? {}).filter((script) => typeof script === 'string')
  const runs = scripts.flatMap((script) => [...script.matchAll(NEXT_BUILD_RUN)].map(([, args]) => new Set(args.split(/\s+/u))))
  if (runs.length === 0 || !Number.isInteger(major)) return { turbopack: true, webpack: true }
  const turbopack = new Set(runs.map((args) => (args.has('--webpack') ? false : args.has('--turbopack') || args.has('--turbo') ? true : major >= 16)))
  return { turbopack: turbopack.has(true), webpack: turbopack.has(false) }
}

// A list of strings named by a property, a JSON config's or a JS one's.
function namedIn(value, key) {
  const names = []
  const take = (list) => {
    if (Array.isArray(list)) for (const item of list) take(Array.isArray(item) ? item[0] : item)
    else if (typeof list === 'string') names.push(list)
    else if (list !== null && typeof list === 'object') for (const [name, options] of Object.entries(list)) if (options !== false) names.push(name)
  }
  const walk = (node) => {
    if (Array.isArray(node)) for (const item of node) walk(item)
    else if (node !== null && typeof node === 'object') {
      for (const [name, child] of Object.entries(node)) {
        if (name === key) take(child)
        else walk(child)
      }
    }
  }
  walk(value)
  return names
}

function readJsonConfig(label, file, host) {
  try {
    return parseJsonc(host.readFile(file).toString('utf8'))
  } catch (cause) {
    throw new Error(`${label}: ${file} is not JSON`, { cause })
  }
}

// The plugins a PostCSS config names by string; one it imports or requires is the scan's to follow.
function postcssPlugins(label, file, host) {
  const name = basename(file)
  if (/\.ya?ml$/u.test(name)) throw new Error(`${label}: ${file} is YAML, whose plugins aren't read: write the PostCSS config as postcss.config.mjs or JSON`)
  if (!isScript(file)) return namedIn(readJsonConfig(label, file, host), 'plugins')
  const names = []
  readLists(parseModule(file, host), new Map([['plugins', 'plugin']]), (_, node) => {
    const spec = literalSpec(node)
    if (spec !== null) names.push(spec)
    else if (node.type === 'ObjectExpression') {
      for (const property of node.properties) {
        if (property.type !== 'Property' || (property.value.type === 'Literal' && property.value.value === false)) continue
        const key = property.computed ? literalSpec(property.key) : property.key.type === 'Identifier' ? property.key.name : literalSpec(property.key)
        if (key !== null) names.push(key)
      }
    }
  })
  return names
}

function babelNames(label, file, host) {
  if (isScript(file)) return [...babelNamedModules(file, host)]
  const config = readJsonConfig(label, file, host)
  return [...namedIn(config, 'plugins').map((name) => standardizeBabelName('plugin', name)), ...namedIn(config, 'presets').map((name) => standardizeBabelName('preset', name))]
}

// How a tsconfig aliases imports. Order counts only among patterns of one prefix, where the first listed wins.
const aliasRank = ([key]) => (key.includes('*') ? `${key.split('*')[0]}*` : key)
function aliasesOf(file, host) {
  const { paths, pathsBasePath, baseUrl } = loadTsconfigCompilerOptions(file, host)
  const ranked = Object.entries(paths ?? {}).toSorted((a, b) => (aliasRank(a) < aliasRank(b) ? -1 : aliasRank(a) > aliasRank(b) ? 1 : 0))
  return JSON.stringify([baseUrl, baseUrl ?? pathsBasePath, ranked]).replaceAll('${configDir}', dirname(file))
}

// Each tsconfig next.config's typescript.tsconfigPath may name, read as pageExtensions is, with Next's default where no
// set surely runs. They must alias alike: Next resolves the app's imports by one of them.
function tsconfigsOf(label, configFile, { host, defines, shown }) {
  const program = parseModule(configFile, host)
  const fold = branchFolder(defines, program, { constants: true })
  const paths = new Set()
  const take = (value) => {
    while (WRAPPERS.has(value.type)) value = value.expression
    if (value.type === 'ConditionalExpression') {
      for (const side of fold?.(value)?.slice(1) ?? [value.consequent, value.alternate]) take(side)
      return
    }
    const path = literalSpec(value)
    if (path === null) throw new Error(`${label} sets typescript.tsconfigPath other than as a string (at offset ${value.start})`)
    paths.add(path)
  }
  const surely = walkFolded(fold, program, (node) => {
    const values = setsOf(node, 'tsconfigPath')
    for (const value of values) take(value)
    return values.length > 0
  })
  if (!surely) paths.add('tsconfig.json')
  const tsconfigs = [...paths].map((path) => join(dirname(configFile), path)).filter((file) => isFile(file, host))
  if (new Set(tsconfigs.map((file) => aliasesOf(file, host))).size > 1) {
    throw new Error(`${label} may set typescript.tsconfigPath to ${tsconfigs.map(shown).join(' or ')}, whose baseUrl or paths alias imports differently: define what decides which, or set it once`)
  }
  return tsconfigs
}

// What an extensionless bin script, which the scan takes for a leaf, requires by a literal.
function binRequires(file, host) {
  const required = []
  walkAst(getParser().parseSync(`${file}.cjs`, host.readFile(file).toString('utf8')).program, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'require' || node.arguments.length !== 1) return
    const spec = literalSpec(node.arguments[0])
    const found = spec === null ? undefined : requireFrom(dirname(file), spec, host)
    if (found !== undefined) required.push(found)
  })
  return required
}

// What a Next app needs read besides its imports: `packages` carried whole, `roots` traced as Node code, `files` as
// they are. `nexts`, each app's Next, whether `next start` compiles its next.config (a next.config.ts) with Next's SWC,
// and which bundlers `next build` may run (`turbopack`, `webpack`); `started`, the files of `files` `next start` reads.
export function nextToolchain(name, apps, { host = diskHost, root, define, shown = (path) => path } = {}) {
  const defines = parseDefine(name, define)
  const packages = new Set()
  const roots = new Set()
  const files = new Set()
  const nexts = []
  const started = new Set()
  const carry = (file) => (isScript(file) ? roots : files).add(file)
  for (const { configFile, entries } of apps) {
    const dir = dirname(configFile)
    const label = `${name}: ${shown(configFile)}`
    const next = installedDir(host, dir, 'next')
    if (next === null) throw new Error(`${label}: --next takes the next package that builds the app, and none is installed for it`)
    // With its dependencies, which Turbopack resolves Next's own files into by conditions and fields Node's don't take
    // (@swc/helpers' `module`, for one).
    packages.add(next)
    const compiles = basename(configFile) === 'next.config.ts'
    nexts.push({ dir: next, compiles, ...bundlersOf(dir, next, host) })
    for (const dependency of Object.keys(readManifest(join(next, 'package.json'), host)?.dependencies ?? {})) {
      const pkgDir = installedDir(host, next, dependency)
      if (pkgDir !== null) packages.add(pkgDir)
    }
    // Nextra, which the config applies, whole: its loader, and the page map it writes into a file of its own, are read
    // by paths no import spells. One not installed is the scan's miss, of the config's import.
    if (mdxPluginsOf(parseModule(configFile, host)).has(NEXTRA)) {
      const nextra = installedDir(host, dir, NEXTRA)
      if (nextra !== null) packages.add(nextra)
    }
    for (const file of existing(host, dir, [...BABEL_CONFIGS, ...TAILWIND_CONFIGS, 'jsconfig.json'])) carry(file)
    for (const file of [...nearest(host, dir, root, BROWSERSLIST_CONFIGS), ...upTo(dir, root).flatMap((at) => existing(host, at, ROOT_FILES))]) files.add(file)
    const plugins = []
    for (const file of nearest(host, dir, root, POSTCSS_CONFIGS)) {
      carry(file)
      for (const plugin of postcssPlugins(label, file, host)) plugins.push([plugin, file])
    }
    const manifest = join(dir, 'package.json')
    if (isFile(manifest, host)) {
      started.add(manifest)
      for (const plugin of namedIn(readManifest(manifest, host)?.postcss ?? null, 'plugins')) plugins.push([plugin, manifest])
    }
    for (const file of existing(host, dir, BABEL_CONFIGS)) for (const named of babelNames(label, file, host)) plugins.push([named, file])
    for (const [plugin, from] of plugins) {
      const file = requireFrom(dirname(from), plugin, host)
      if (file === undefined) console.warn(`[stasis] ${shown(from)} names ${plugin}, which isn't installed for it; --next carries nothing of it`)
      else roots.add(file)
    }
    const tsconfigs = tsconfigsOf(label, configFile, { host, defines, shown })
    for (const tsconfig of tsconfigs) for (const file of tsconfigFiles(tsconfig, host)) files.add(file)
    // Which it compiles next.config.ts by, whatever tsconfigPath says.
    if (compiles && isFile(join(dir, 'tsconfig.json'), host)) {
      for (const file of tsconfigFiles(join(dir, 'tsconfig.json'), host)) {
        files.add(file)
        started.add(file)
      }
    }
    // Next sets TypeScript up for an app with a tsconfig, or TypeScript among its files.
    if (tsconfigs.length > 0 || entries.some((entry) => TS_FILE.test(entry) && !DECLARATION.test(entry))) {
      for (const [pkg, names] of TYPESCRIPT_SETUP) {
        const pkgDir = installedDir(host, dir, pkg)
        if (pkgDir !== null) for (const file of existing(host, pkgDir, names)) files.add(file)
      }
      // The CLI Next runs by default (experimental.useTypeScriptCli), as typescript's bin names it, with what it requires.
      const typescript = installedDir(host, dir, 'typescript')
      const { bin } = typescript === null ? {} : (readManifest(join(typescript, 'package.json'), host) ?? {})
      const tsc = typeof bin === 'string' ? bin : typeof bin?.tsc === 'string' ? bin.tsc : null
      if (tsc !== null && isFile(join(typescript, tsc), host)) {
        files.add(join(typescript, tsc))
        for (const file of binRequires(join(typescript, tsc), host)) roots.add(file)
      }
    }
  }
  return { packages, roots, files, nexts, started }
}

// Its files, `.map`s and the packages in its own node_modules aside; no link is followed.
function packageFiles(dir, host) {
  const files = []
  const walk = (at) => {
    for (const dirent of host.readdir(at)) {
      const path = join(at, dirent.name)
      if (dirent.isDirectory() && dirent.name !== 'node_modules') walk(path)
      else if (dirent.isFile() && !dirent.name.endsWith('.map')) files.push(path)
    }
  }
  walk(dir)
  return files
}

// The installed optional dependencies a package's manifest gives an `os`, `cpu` or `libc`: its per-platform builds.
function platformPackages(dir, host) {
  const optional = readManifest(join(dir, 'package.json'), host)?.optionalDependencies
  if (optional === null || typeof optional !== 'object') return []
  return Object.keys(optional).flatMap((name) => {
    const pkgDir = installedDir(host, dir, name)
    const pkg = pkgDir === null ? null : readManifest(join(pkgDir, 'package.json'), host)
    return pkg !== null && ['os', 'cpu', 'libc'].some((field) => Array.isArray(pkg[field])) ? [pkgDir] : []
  })
}

// What a deployment of the app runs, of what the scan reaches and `files`. Next's own code, but what BUILD_ONLY names
// (webpack's runtime too, to a Turbopack build) and React's development builds; there, what reaches it from
// DEPLOYED_ROOTS past none of NOT_DEPLOYED (its ESM build as its CommonJS one). Anything else of Next by the package it
// ships in, its own or one it vendors, with code of that package deployed. Every other package whole, React's
// development builds aside, where that code or the app's (`reached`) reaches it, as a bundler resolves it by fields
// Node's resolution doesn't take; with it its per-platform builds, which Node loads by names it computes. Next's own
// where `next start` compiles the config with them, or Turbopack builds the app, whose runtime they write into it.
// And `started`.
function deployedOf(scanner, { nexts, started, reached, host, packageDir, platformsOf }) {
  const code = new Set()
  const queue = []
  const nextOf = (path) => nexts.find(({ dir }) => isPathWithin(dir, path))
  // A root, the app's own reaches included, is past the dead ends.
  const visit = (url, root = false) => {
    if (code.has(url) || !scanner.files.has(url)) return
    const path = fileURLToPath(url)
    const next = nextOf(path)?.dir
    if (!root && (REACT_DEVELOPMENT.test(toPosix(path)) || (next !== undefined && NOT_DEPLOYED.some((re) => re.test(toPosix(relative(next, path))))))) return
    code.add(url)
    queue.push(url)
  }
  for (const url of reached) visit(url, true)
  for (const url of scanner.files.keys()) {
    const path = fileURLToPath(url)
    const next = nextOf(path)?.dir
    if (next !== undefined && DEPLOYED_ROOTS.some((re) => re.test(toPosix(relative(next, path))))) visit(url, true)
  }
  for (const { dir } of nexts) {
    for (const spec of REQUIRE_HOOK_OVERRIDES) {
      const file = requireFrom(dir, spec, host)
      if (file !== undefined) visit(pathToFileURL(file).toString(), true)
    }
    const bin = join(dir, NEXT_BIN)
    if (isFile(bin, host)) for (const file of binRequires(bin, host)) if (!isPathWithin(join(dir, NEXT_COMMANDS), file)) visit(pathToFileURL(file).toString(), true)
  }
  for (let i = 0; i < queue.length; i++) for (const { child } of scanner.files.get(queue[i]).edges) if (child !== undefined) visit(child)
  const packages = new Set()
  const deploy = (dir, platforms = true) => {
    if (dir === null || packages.has(dir)) return
    packages.add(dir)
    if (platforms) for (const platform of platformsOf(dir)) deploy(platform)
  }
  for (const url of [...code, ...reached]) {
    const dir = packageDir(fileURLToPath(url))
    deploy(dir, !nexts.some((next) => next.dir === dir))
  }
  for (const { dir, compiles, turbopack } of nexts) if (compiles || turbopack) for (const platform of platformsOf(dir)) deploy(platform)
  // Relative to its Next, the CommonJS build's for its ESM build's.
  const nextRelative = (next, file) => {
    const rel = toPosix(relative(next.dir, file))
    return rel.startsWith(ESM_BUILD) ? `dist/${rel.slice(ESM_BUILD.length)}` : rel
  }
  const buildOnly = (next, rel) => BUILD_ONLY.some((re) => re.test(rel)) || (!next.webpack && WEBPACK_RUNTIME.test(rel))
  const nextCode = (next, file) => {
    const rel = nextRelative(next, file)
    return code.has(pathToFileURL(file).toString()) || code.has(pathToFileURL(join(next.dir, rel)).toString()) || (!buildOnly(next, rel) && !REACT_DEVELOPMENT.test(toPosix(file)))
  }
  const scopeOf = memoized((dir) => (nexts.some((next) => next.dir === dir) || isFile(join(dir, 'package.json'), host) ? dir : scopeOf(dirname(dir))))
  const scopes = new Set()
  for (const [url, info] of scanner.files) {
    const path = fileURLToPath(url)
    const next = nextOf(path)
    if (next !== undefined && (info.resource ? code.has(url) : nextCode(next, path))) scopes.add(scopeOf(dirname(path)))
  }
  return (file) => {
    const next = nextOf(file)
    if (next === undefined) return started.has(file) || (packages.has(packageDir(file)) && !REACT_DEVELOPMENT.test(toPosix(file)))
    const info = scanner.files.get(pathToFileURL(file).toString())
    if (info !== undefined && !info.resource) return nextCode(next, file)
    return scopes.has(scopeOf(dirname(file))) && !buildOnly(next, nextRelative(next, file))
  }
}

// Traced by Node's resolution, a config's imports as the app's files resolve (`typescript`, `typescriptPaths`: a
// TypeScript config's loader resolves its imports as TypeScript does); with what's carried whole, closed over the
// per-platform packages of every package reached, the app's (`reached`) too. `present` drops what excludeModules
// excludes.
export function traceNextToolchain(name, entries, { host = diskHost, root, define, reached = [], excludes = null, typescript = false, typescriptPaths = null, memo = null, shown } = {}) {
  const apps = entries.filter(isNextConfig).map((configFile) => ({ configFile, entries: entries.filter((entry) => isPathWithin(dirname(configFile), entry)) }))
  const { packages, roots, files, nexts, started } = nextToolchain(name, apps, { host, root, define, shown })
  const present = (path) => excludes?.(path, { installed: true }) === undefined
  const manifestOf = memoized((dir) => readManifest(join(dir, 'package.json'), host) ?? {})
  const packageDir = (file) => {
    const split = splitNodeModulesPath(toPosix(relative(root, file)))
    return split === null ? null : join(root, split.dir)
  }
  // Held in their package's own node_modules, where no lockfile locks them: none is carried.
  const bundledOf = memoized((dir) => {
    const { bundledDependencies = manifestOf(dir).bundleDependencies, dependencies } = manifestOf(dir)
    return new Set(bundledDependencies === true ? Object.keys(dependencies ?? {}) : Array.isArray(bundledDependencies) ? bundledDependencies : [])
  })
  const inBundled = (path) => {
    const split = splitNodeModulesPath(toPosix(relative(root, path)))
    const holder = split === null ? '' : split.dir.slice(0, -`/node_modules/${split.name}`.length)
    return holder !== '' && holder !== split.dir && bundledOf(join(root, holder)).has(split.name)
  }
  const scanner = new Scan({ resources: ANY_RESOURCE, typescript, typescriptPaths, host, excludes: (path, options) => excludes?.(path, options) ?? (inBundled(path) ? BUNDLED : undefined), memo })
  const whole = new Set()
  // Each package taken up once, one excludeModules excludes too, which stays reached by its parent's.
  const seen = new Set()
  const platformsOf = memoized((dir) => platformPackages(dir, host))
  let pending = [...packages]
  let walking = [...roots].filter(present)
  for (;;) {
    for (const dir of pending) seen.add(dir)
    for (const dir of pending.filter((at) => present(join(at, 'package.json')))) {
      if (!isPathWithin(root, dir)) throw new Error(`${name}: --next carries ${dir}, which is outside the project root`)
      whole.add(dir)
      // Not a name no bundle may carry, which a package can ship (an `.env.example`).
      for (const file of packageFiles(dir, host).filter((path) => !isForbiddenFile(toPosix(relative(root, path))))) {
        if (isTraced(file)) walking.push(file)
        else files.add(file)
      }
    }
    scanner.walk(walking)
    walking = []
    const dirs = new Set([...whole, ...[...scanner.files.keys(), ...reached].map((url) => packageDir(fileURLToPath(url))).filter((dir) => dir !== null)])
    pending = [...new Set([...dirs].flatMap(platformsOf))].filter((dir) => !seen.has(dir))
    if (pending.length === 0) break
  }
  return {
    scanner,
    // No miss: what Turbopack resolves through its own aliases, or Next loads on a platform this one isn't; what a
    // per-platform package's loader computes or tries for every platform but this install's; another platform's build,
    // which isn't installed; and a bundled dependency.
    quiet: ({ parentURL, spec }) => {
      const dir = packageDir(fileURLToPath(parentURL))
      if (dir === null) return false
      if (whole.has(dir) || platformsOf(dir).length > 0) return true
      if (spec === undefined || isRelative(spec)) return false
      const named = packageName(spec)
      return Object.hasOwn(manifestOf(dir).optionalDependencies ?? {}, named) || bundledOf(dir).has(named)
    },
    files: [...files].filter((file) => present(file) && !scanner.files.has(pathToFileURL(file).toString())).toSorted(),
    // As carried as they are: code by its name, else a resource.
    kindOf: (file) => (classifyFormat(file) === undefined ? { resource: true } : {}),
    deployed: deployedOf(scanner, { nexts, started, reached, host, packageDir, platformsOf }),
  }
}
