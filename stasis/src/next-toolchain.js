import { basename, dirname, extname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { diskHost } from '@exodus/stasis-core/host'
import { classifyFormat, isForbiddenFile, isPathWithin, JS_EXTENSIONS, memoized, splitNodeModulesPath, toPosix } from '@exodus/stasis-core/util'
import { babelNamedModules, parseModule, readLists, requireFrom, standardizeBabelName } from './cmd/bundle.js'
import { isNextConfig } from './next-entries.js'
import { isFile, locatePackage, parseJsonc, readManifest, tsconfigFiles } from './resolve-typescript.js'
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

// next.config's typescript.tsconfigPath, where it sets one: a string, else refused.
function tsconfigPathOf(label, configFile, host) {
  let path = 'tsconfig.json'
  walkAst(parseModule(configFile, host), (node) => {
    if (node.type !== 'Property' || node.computed || (node.key.name ?? node.key.value) !== 'tsconfigPath') return
    const value = literalSpec(node.value)
    if (value === null) throw new Error(`${label} sets typescript.tsconfigPath other than as a string (at offset ${node.value.start})`)
    path = value
  })
  return path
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
// they are.
export function nextToolchain(name, apps, { host = diskHost, root, shown = (path) => path } = {}) {
  const packages = new Set()
  const roots = new Set()
  const files = new Set()
  const carry = (file) => (isScript(file) ? roots : files).add(file)
  for (const { configFile, entries } of apps) {
    const dir = dirname(configFile)
    const label = `${name}: ${shown(configFile)}`
    const next = installedDir(host, dir, 'next')
    if (next === null) throw new Error(`${label}: --next takes the next package that builds the app, and none is installed for it`)
    // With its dependencies, which Turbopack resolves Next's own files into by conditions and fields Node's don't take
    // (@swc/helpers' `module`, for one).
    packages.add(next)
    for (const dependency of Object.keys(readManifest(join(next, 'package.json'), host)?.dependencies ?? {})) {
      const pkgDir = installedDir(host, next, dependency)
      if (pkgDir !== null) packages.add(pkgDir)
    }
    for (const file of existing(host, dir, [...BABEL_CONFIGS, ...TAILWIND_CONFIGS, 'jsconfig.json'])) carry(file)
    for (const file of [...nearest(host, dir, root, BROWSERSLIST_CONFIGS), ...upTo(dir, root).flatMap((at) => existing(host, at, ROOT_FILES))]) files.add(file)
    const plugins = []
    for (const file of nearest(host, dir, root, POSTCSS_CONFIGS)) {
      carry(file)
      for (const plugin of postcssPlugins(label, file, host)) plugins.push([plugin, file])
    }
    const manifest = join(dir, 'package.json')
    if (isFile(manifest, host)) for (const plugin of namedIn(readManifest(manifest, host)?.postcss ?? null, 'plugins')) plugins.push([plugin, manifest])
    for (const file of existing(host, dir, BABEL_CONFIGS)) for (const named of babelNames(label, file, host)) plugins.push([named, file])
    for (const [plugin, from] of plugins) {
      const file = requireFrom(dirname(from), plugin, host)
      if (file === undefined) console.warn(`[stasis] ${shown(from)} names ${plugin}, which isn't installed for it; --next carries nothing of it`)
      else roots.add(file)
    }
    const tsconfig = join(dir, tsconfigPathOf(label, configFile, host))
    if (isFile(tsconfig, host)) for (const file of tsconfigFiles(tsconfig, host)) files.add(file)
    // Next sets TypeScript up for an app with a tsconfig, or TypeScript among its files.
    if (isFile(tsconfig, host) || entries.some((entry) => TS_FILE.test(entry) && !DECLARATION.test(entry))) {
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
  return { packages, roots, files }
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

// Traced by Node's resolution, a config's imports as the app's files resolve (`typescript`, `typescriptPaths`: a
// TypeScript config's loader resolves its imports as TypeScript does); with what's carried whole, closed over the
// per-platform packages of every package reached, the app's (`reached`) too. `present` drops what excludeModules
// excludes.
export function traceNextToolchain(name, entries, { host = diskHost, root, reached = [], excludes = null, typescript = false, typescriptPaths = null, memo = null, shown } = {}) {
  const apps = entries.filter(isNextConfig).map((configFile) => ({ configFile, entries: entries.filter((entry) => isPathWithin(dirname(configFile), entry)) }))
  const { packages, roots, files } = nextToolchain(name, apps, { host, root, shown })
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
  }
}
