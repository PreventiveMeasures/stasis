import { join, posix, relative, resolve } from 'node:path'

import { dependencyEcosystem, hasNodeModulesSegment, moduleFileKeys, posixPathEscapes, sortedByPath, splitNodeModulesPath } from './artifact-util.js'
import { readPackageJson } from './bundle-util.js'
import { diskHost } from './host.js'
import { memoized, relativeEscapes, toPosix } from './util.js'

// Each rule is checked on its own, and an artifact meets every Policy that applies: none overrides another.
// allowMissingImports is no rule of the artifact's, but of the build's scan, as excludeModules is too.
export const POLICY_KEYS = ['allowedPaths', 'disallowedPaths', 'allowedModules', 'disallowedModules', 'excludeModules', 'allowMissingImports']
const PATH_KEYS = new Set(['allowedPaths', 'disallowedPaths'])
const ALLOWING = new Set(['allowedPaths', 'allowedModules'])
const EXCLUDE = 'excludeModules'
const ALLOW_MISSING = 'allowMissingImports'

const MAX_ALTERNATIVES = 256
const MAX_LISTED = 20

// What every glob reads alike; anything else is refused, as Node's glob (`extra`'s) may read it otherwise.
const NAME_CHARS = String.raw`\p{L}\p{N}_.@+\-/*?`
// A specifier's own (`cloudflare:workers`, `#internal`, `~/x`, `$lib/x`), which no glob reads otherwise either.
const SPECIFIER_CHARS = String.raw`${NAME_CHARS}:#~$`
const simple = (chars) => new RegExp(String.raw`^(?:[${chars}]|\{[${chars}]*,[${chars},]*\})*$`, 'u')
const SIMPLE = simple(NAME_CHARS)
const SIMPLE_SPECIFIER = simple(SPECIFIER_CHARS)
const isSimple = (pattern, chars) => chars.test(pattern) && !/[^/]\*\*|\*\*[^/]/u.test(pattern)

// As a shell expands brace lists, but for an empty alternative, which Node's glob drops (`{src,}` is `src` alone).
function alternativesOf(label, pattern, { chars = SIMPLE, shown = '`_.@+-`' } = {}) {
  if (!isSimple(pattern, chars)) {
    throw new Error(`${label}: ${JSON.stringify(pattern)} is not supported: use letters, digits, ${shown}, \`*\`, \`?\`, \`**\` and unnested \`{a,b}\``)
  }
  let out = ['']
  for (const [, text, list] of pattern.matchAll(/([^{]*)(?:\{([^}]*)\})?/gu)) {
    out = out.flatMap((head) => (list === undefined ? [head + text] : list.split(',').map((item) => head + text + item)))
    if (out.length > MAX_ALTERNATIVES) throw new Error(`${label}: ${JSON.stringify(pattern)} expands to more than ${MAX_ALTERNATIVES} patterns`)
  }
  out = out.filter((alternative) => alternative !== '')
  if (out.length === 0) throw new Error(`${label}: ${JSON.stringify(pattern)} expands to no pattern`)
  return out
}

const escapeRegExp = (text) => text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, '\\$&')

// `*` and `?` match a dotfile's characters too, so `.env` doesn't slip past `**`.
const segmentSource = (segment) => segment.replaceAll(/[*?]|[^*?]+/gu, (part) => (part === '*' ? '[^/]*' : part === '?' ? '[^/]' : escapeRegExp(part)))

function patternSource(pattern) {
  const segments = pattern.split('/').filter((segment, i, all) => !(segment === '**' && all[i - 1] === '**'))
  let out = ''
  for (const [i, segment] of segments.entries()) {
    const first = i === 0
    const last = i === segments.length - 1
    if (segment === '**') {
      out += first && last ? '.*' : first ? '(?:.*/)?' : last ? '(?:/.*)?' : '/(?:.*/)?'
    } else {
      if (!first && segments[i - 1] !== '**') out += '/'
      out += segmentSource(segment)
    }
  }
  return out
}

// `s`: a name may hold a line break, which `.*` (`**`, a directory's paths) must match too.
const compile = (alternatives, suffix = '') => new RegExp(`^(?:${alternatives.map(patternSource).join('|')})${suffix}$`, 'su')

function pathPattern(label, pattern) {
  const alternatives = alternativesOf(label, pattern).map((alternative) => posix.normalize(alternative).replace(/(?<=.)\/+$/u, ''))
  if (alternatives.some(posixPathEscapes)) {
    throw new Error(`${label}: ${JSON.stringify(pattern)} must be a path or pattern within the directory of stasis.config.json`)
  }
  if (alternatives.includes('.')) return { pattern, test: () => true }
  const regex = compile(alternatives, '(?:/.*)?')
  const matchesRoot = alternatives.some((alternative) => alternative.split('/').every((segment) => segment === '**'))
  return { pattern, test: (path) => (path === '.' ? matchesRoot : regex.test(path)) }
}

// A path such as node_modules/left-pad would match no name, and so silently refuse nothing.
function modulePattern(label, pattern) {
  const alternatives = alternativesOf(label, pattern)
  const named = (alternative) => {
    const segments = alternative.split('/')
    return segments.length <= 2 && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..' && segment !== 'node_modules')
  }
  if (!alternatives.every(named)) throw new Error(`${label}: ${JSON.stringify(pattern)} is no package name or pattern of names`)
  const regex = compile(alternatives)
  return { pattern, test: (name) => name === pattern || regex.test(name) }
}

// An import's specifier as the source spells it, a relative one's too: `**/generated/**` takes `./generated/a.js`.
function specifierPattern(label, pattern) {
  const regex = compile(alternativesOf(label, pattern, { chars: SIMPLE_SPECIFIER, shown: '`_.@+-:#~$`' }))
  return { pattern, test: (spec) => spec === pattern || regex.test(spec) }
}

const listed = (items) => {
  const shown = items.slice(0, MAX_LISTED).join(', ')
  return items.length > MAX_LISTED ? `${shown}, and ${items.length - MAX_LISTED} more` : shown
}

const installedName = (dir) => splitNodeModulesPath(`${dir}/package.json`)?.name
const manifestName = (manifest) => (typeof manifest?.name === 'string' && manifest.name !== '' ? manifest.name : undefined)

const onePerDir = (packages) => [...Map.groupBy(packages, ({ dir }) => dir).values()].map(([first]) => first)

// By directory alone, so a dependency no record names (a --fs stat's) counts too.
const installedIn = (paths, links) => [...new Set(paths.values().map((path) => splitNodeModulesPath(links.get(path) ?? path)?.dir))]
  .filter((dir) => dir !== undefined).map((dir) => ({ dir, name: installedName(dir) }))

const packageText = ({ dir, name, version, via }) => {
  const installed = installedName(dir)
  return `${name}${version === undefined ? '' : `@${version}`} at ${dir}` +
    `${installed === undefined || installed === name ? '' : ` (installed as ${installed})`}${via === undefined ? '' : ` (linked from ${via})`}`
}

export const recordedIn = (path) => ` -- recorded in ${path} already`

const realpathOf = (host, path) => {
  try {
    return host.realpath(path)
  } catch {
    return undefined
  }
}

export function linksOn(root, host = diskHost) {
  const realRoot = realpathOf(host, root)
  if (realRoot === undefined) return () => undefined
  const manifestOf = memoized((dir) => {
    const manifest = readPackageJson(realRoot, `${dir}/package.json`, { host })
    const name = manifestName(manifest) ?? installedName(dir)
    return { dir, name, version: typeof manifest?.version === 'string' ? manifest.version : undefined }
  })
  return memoized((path) => {
    const absolute = resolve(root, path)
    const real = realpathOf(host, absolute)
    if (real === undefined || real === absolute) return undefined
    const rel = toPosix(relative(realRoot, real)) || '.'
    if (rel === path || relativeEscapes(rel)) return undefined
    const dir = splitNodeModulesPath(rel)?.dir
    return { real: rel, pkg: dir === undefined ? undefined : { ...manifestOf(dir), via: path } }
  })
}

class Policy {
  #rules = new Map()
  #allowMissing = null
  #given = {}

  constructor(label, config) {
    this.label = label
    for (const key of POLICY_KEYS) {
      const patterns = config[key]
      if (patterns === undefined) continue
      if (!Array.isArray(patterns) || patterns.some((pattern) => typeof pattern !== 'string' || pattern === '')) {
        throw new TypeError(`${label}: ${key} must be an array of non-empty strings`)
      }
      const compileOne = PATH_KEYS.has(key) ? pathPattern : key === ALLOW_MISSING ? specifierPattern : modulePattern
      const compiled = patterns.map((pattern) => compileOne(`${label}: ${key}`, pattern))
      if (key === ALLOW_MISSING) this.#allowMissing = compiled
      else this.#rules.set(key, compiled)
      this.#given[key] = [...new Set(patterns)].toSorted()
    }
  }

  get key() {
    return JSON.stringify(this.#given)
  }

  withLabel(label) {
    return new Policy(label, this.#given)
  }

  get excludesModules() {
    return this.#rules.has(EXCLUDE)
  }

  excludedBy(name) {
    return name === undefined ? undefined : this.#rules.get(EXCLUDE)?.find(({ test }) => test(name))?.pattern
  }

  get allowsMissingImports() {
    return this.#allowMissing !== null
  }

  // The pattern of allowMissingImports an import's specifier matches, if any.
  missingAllowedBy(spec) {
    return spec === undefined ? undefined : this.#allowMissing?.find(({ test }) => test(spec))?.pattern
  }

  // Refused if a disallowing rule matches either name (or link target), allowed only if allowing rules match both.
  assert({ paths, packages, links = new Map() }, hint = '') {
    const problems = []
    const deps = onePerDir(packages)
    for (const [key, patterns] of this.#rules) {
      const allowing = ALLOWING.has(key)
      const isPath = PATH_KEYS.has(key)
      const offenders = []
      for (const item of isPath ? paths : key === EXCLUDE ? onePerDir([...deps, ...installedIn(paths, links)]) : deps) {
        const names = isPath ? [item, links.get(item)] : [item.name, installedName(item.dir)]
        const matches = names.filter((name) => name !== undefined).map((name) => patterns.find(({ test }) => test(name)))
        const match = matches.find((found) => found !== undefined)
        if (allowing ? matches.includes(undefined) : match !== undefined) offenders.push({ item, by: allowing ? '' : ` (${JSON.stringify(match.pattern)})` })
      }
      if (offenders.length === 0) continue
      const texts = isPath
        ? sortedByPath(offenders, ({ item }) => item).map(({ item, by }) => `${item}${links.has(item) ? ` (a link to ${links.get(item)})` : ''}${by}`)
        : offenders.map(({ item, by }) => `${packageText(item)}${by}`)
      const many = `${texts.length} ${isPath ? 'paths' : 'packages'}: ${listed(texts)}`
      if (allowing) problems.push(texts.length === 1 ? `${key} does not allow ${texts[0]}` : `${key} allows none of ${many}`)
      else problems.push(`${key} ${key === EXCLUDE ? 'excludes' : 'refuses'} ${texts.length === 1 ? texts[0] : many}`)
    }
    if (problems.length > 0) throw new Error(`${this.label}: ${problems.join('; ')}${hint}`)
  }

  assertArtifact({ modules, formats, config }, { hint, links: linkOf }) {
    // allowMissingImports alone holds the artifact to nothing: no link of it is looked up.
    if (this.#rules.size === 0) return
    const scope = config?.scope ?? 'full'
    const inScope = (path) => scope === 'full' || hasNodeModulesSegment(path)
    const paths = moduleFileKeys(modules, { scope })
    for (const file of formats?.keys() ?? []) if (inScope(file)) paths.add(file)
    const isPackage = ([dir, info]) => Object.keys(info.files).length > 0 && inScope(dir) && dependencyEcosystem(dir, info.ecosystem) !== undefined
    const packages = [...modules].filter(isPackage).map(([dir, { name, version }]) => ({ dir, name, version: version ?? undefined }))
    const links = new Map()
    for (const path of paths) {
      const link = linkOf(path)
      if (link === undefined) continue
      links.set(path, link.real)
      if (link.pkg !== undefined) packages.push(link.pkg)
    }
    this.assert({ paths, packages, links }, hint)
  }

  assertPath(path, pkg, link) {
    const packages = [pkg, link?.pkg].filter((found) => found !== undefined)
    this.assert({ paths: [path], packages, links: link === undefined ? new Map() : new Map([[path, link.real]]) })
  }
}

export const excludedText = ({ label, dir, pattern }) => `${label}: excludeModules excludes ${dir} (${JSON.stringify(pattern)})`

// null where no policy allows a missing import; else whether one allows an import's specifier to miss.
export function missingAllower(policies) {
  const allowing = policies.filter((policy) => policy?.allowsMissingImports)
  return allowing.length === 0 ? null : (spec) => allowing.some((policy) => policy.missingAllowedBy(spec) !== undefined)
}

// null where no policy excludes modules. A workspace package linked into node_modules is never one (real path).
export function moduleExcluder(policies, root, host = diskHost) {
  const excluding = policies.filter((policy) => policy?.excludesModules)
  if (excluding.length === 0) return null
  const bases = [root, realpathOf(host, root)].filter((base) => base !== undefined)
  const fromRoot = (absolute) => bases.map((base) => toPosix(relative(base, absolute))).find((rel) => !relativeEscapes(rel))
  // `rel` may be the dependency directory itself.
  const dirOf = (rel) => {
    if (rel === undefined) return undefined
    return splitNodeModulesPath(rel)?.dir ?? (splitNodeModulesPath(`${rel}/_`)?.dir === rel ? rel : undefined)
  }
  // A package's own directory, which a lazy tree reads without fetching it.
  const realDir = memoized((dir) => {
    const real = dir && realpathOf(host, join(root, dir))
    const rel = real && fromRoot(real)
    return rel && dirOf(`${rel}/package.json`)
  })
  const nameOf = memoized((dir) => manifestName(readPackageJson(root, `${dir}/package.json`, { host })))
  return (absolute, { installed = false } = {}) => {
    const real = installed ? undefined : realpathOf(host, absolute)
    const dir = real === undefined ? realDir(dirOf(fromRoot(absolute))) : dirOf(fromRoot(real))
    if (dir === undefined) return undefined
    for (const policy of excluding) {
      const pattern = policy.excludedBy(installedName(dir)) ?? (installed ? undefined : policy.excludedBy(nameOf(dir)))
      if (pattern !== undefined) return { dir, pattern, label: policy.label }
    }
    return undefined
  }
}

export const parsePolicy = (label, config) =>
  (config === null || typeof config !== 'object' || !POLICY_KEYS.some((key) => Object.hasOwn(config, key)) ? null : new Policy(label, config))
