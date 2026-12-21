import { isUtf8 } from 'node:buffer'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'

import { Bundle, isValidRepoField } from '@exodus/stasis-core/bundle'
import { Config, DEFAULT_LOCK, assertOption } from '@exodus/stasis-core/config'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { assembleBundle, expandExtra, validateFiles } from '@exodus/stasis-core/add'
import { getParser, impliesTypescript, isResolvableExt, literalSpec, nodeConditions, scan, scanCounts, URL_KIND, walkAst } from '../scan.js'
import { METRO_RELEASE_DEFINE, parseDefine } from '../define.js'
import { METRO_ASSET_EXTS, METRO_ASSET_RESOLUTIONS, METRO_SOURCE_EXTS, createFieldResolver, resolveConditions } from '../resolve-fields.js'
import { discoverTsconfig, isDir, isFile, loadTsconfigPaths, packageTsconfigPaths, realpathOr, tryResolve, tsconfigOutputsOf } from '../resolve-typescript.js'
import { ASSET_REGISTRIES, createMetroResolver } from '../metro-resolver.js'
import { isNextConfig, turbopackAliasOf, turbopackResolveOf, withNextEntries } from '../next-entries.js'
import { traceNextToolchain } from '../next-toolchain.js'
import { CSS_KINDS } from '../css.js'
import { createAliases, createBabelAliases, createBabelTypeImportsKept } from '../babel.js'
import { AUTO_INCLUDES, RN_CORE_INCLUDE_FILES, linkedNativePackages, linkedPackages, listing, looksNative, metroAssetFiles, nativeInputs } from '@exodus/stasis-plugins/metro-native'
import { installedRecords, nameAt, pinInstalled } from '../installed.js'
import { State } from '@exodus/stasis-core/state'
import { bundledIntegrity, readFileSyncMaybe } from '@exodus/stasis-core/state-util'
import { checkoutCommit, detectRepo, normalizeEntries, packageLookup, packageJSONStat, packageType, parseGithubRepository, readJson, readModuleManifest, readPackageJson, readRegularFileOrNull, scopeManifestOf, projectIdentity } from '@exodus/stasis-core/bundle-util'
import { attestsAny, BUNDLE_FILE, bundlerKey, bundlerLookupOf, isBundlerKey, keyParts, METRO_MAIN_FIELDS, viteResolutionOf, bundleFileOf, CONFIG_FILE, ROOT_FILES, EMPTY_MODULE_PATH, assertRealPathWithinBase, classifyFormat, dependencyEcosystem, ecosystemFamily, fileInBucket, archiveIntegrity, hasNodeModulesSegment, heldToAccounts, importEdges, inResources, importTargetsEqual, isDotEnvFile, isPathWithin, isPlainObject, JS_EXTENSIONS, LOCK_FILE, mdxFormat, memoized, metroFormat, moduleFileKey, moduleFileKeys, moduleInfo, nestedMap, observeExecutable, parseEntryReason, parseExtraOption, parseLockfilesOption, parseResourcesOption, posixPathEscapes, relativeEscapes, splitNodeModulesPath, stylesheetFormat, toPosix, upsert, withAttestedOf, withMetadataOf, sameGithub, stampedRepo, compareText } from '@exodus/stasis-core/util'
import { diskHost } from '@exodus/stasis-core/host'
import { linksOn, moduleExcluder, parsePolicy, recordedIn } from '@exodus/stasis-core/policy'
import { compressBundleText, parseBundleBytes } from '@exodus/stasis-core/brotli'
import { parseSoldeerLockfile } from '@preventive/lockfile/soldeer.js'
import { isAssetFile } from '@preventive/rn/metro-assets.js'
import { added as addedTo } from '@preventive/rn/src/rn-config.js'
import { globRegExp, isPathGlob, packagesOf, restrictionsOf } from '@preventive/rn/src/restrictions.js'
import { buildSolidityTree, collectSolidityFilesFromDisk, expandSolidityEntries } from '../loaders/solidity.js'
import { SOLIDITY_PACKAGE_MANIFESTS, SOLIDITY_ROOT_MANIFESTS, discoverSolidityConfig } from '../loaders/foundry.js'
import { decodeUtf8, solidityOwnership } from '../loaders/solidity-ownership.js'
import { buildBashTree, collectBashFilesFromDisk } from '../loaders/bash.js'
import { boundaryOf, collectRustBundle, withinRealDir } from '../loaders/rust.js'
import { checkVendorDir, createCargoContext } from '../loaders/cargo.js'
import { hostMemo, inRounds, untouchedMemo, warningsHeld } from '../vfs-bundle/lazy.js'
import { packageReads } from '../package-rules.js'
import { ancestors, utf8Of } from '../loaders/paths.js'
import {
  buildPhpTree,
  collectPhpFilesFromDisk,
  composerClassifier,
  loadComposerAutoload,
  loadComposerPackages,
  loadLaravelProviderFiles,
} from '../loaders/php.js'
import { bundleFormat, stasisTgzOf, summarize, unpackedSummary, writeFile, writeOutput } from './output.js'
import { LANGUAGE_FLAGS, OPTION_FLAGS, checkCombinations, configuredBuilds, nonEmpty, withConfigDefine } from './bundle-options.js'
import { envGithubToken, withNpmToken } from './tokens.js'

export function outermostDir(paths, cwd) {
  if (paths.length === 0) return '.'
  const cwdAbs = posix.resolve(toPosix(cwd))
  const [first, ...rest] = paths.map((p) => posix.dirname(posix.resolve(cwdAbs, p)).split('/'))
  let depth = 0
  while (depth < first.length && rest.every((parts) => parts[depth] === first[depth])) depth++
  return posix.relative(cwdAbs, first.slice(0, depth).join('/') || '/') || '.'
}

// Not `ssh://git@github.com:owner/name` (host `github.com:owner` to git), `git+https://`, nor a bare path.
const GIT_URL = /^(?:[^/]*:(?!\/\/)|(?:https?|git|ssh|git\+ssh|ssh\+git):\/\/(?:[^/@]*@)?[^/:@]*(?::\d*)?\/)/u

// Not npm's `github:owner/name` (the host `github` to git), nor one with a `#`, which git keeps in the path.
const submoduleGithub = (url) => (GIT_URL.test(url) && !/^github:/iu.test(url) && !url.includes('#') ? parseGithubRepository(url.replace(/^ssh\+git:/u, 'ssh:')) : null)

const repoRootAt = (github, commit) => (isValidRepoField('github', github) && isValidRepoField('commit', commit) ? { github, directory: '', commit } : undefined)

function soldeerLocks(baseDir, ownership, host) {
  const { reason, real, outside } = ownership.of('soldeer.lock')
  let lock = null
  try {
    const buf = reason || real === null || outside ? null : readRegularFileOrNull(join(host.realpath(baseDir), real), 'soldeer.lock', host)
    lock = buf === null ? null : parseSoldeerLockfile(decodeUtf8(buf, 'soldeer.lock'))
  } catch { /* unreadable, or not one Soldeer writes: nothing is recorded of it */ }
  return new Map(Object.values(lock?.dependencies ?? {}).map((dep) => [
    `${dep.name}-${dep.version}`,
    dep.type === 'git' ? { repo: repoRootAt(parseGithubRepository(dep.git), dep.rev) } : { integrity: archiveIntegrity('soldeer', dep.checksum) },
  ]))
}

function makeSolidityClassifier(baseDir, ownership, host) {
  const named = ownership.submodules.map(({ path, url, branch }) => [path, { name: url && submoduleGithub(url), branch }])
  const submodules = new Map(named.filter(([, { name }]) => name))
  const versionOf = memoized((sub) => readPackageJson(baseDir, moduleFileKey(sub, 'package.json'), { strict: true, check: ownership.assert, host })?.version)
  const commitOf = memoized((dir) => checkoutCommit(join(baseDir, dir), host))
  let soldeer
  return (path) => {
    const seg = path.startsWith('dependencies/') ? path.slice('dependencies/'.length).split('/')[0] : ''
    if (seg) {
      const [, name = seg, version = '0.0.0'] = /^(.+)-(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/u.exec(seg) ?? []
      const bucketDir = `dependencies/${seg}`
      soldeer ??= soldeerLocks(baseDir, ownership, host)
      const { repo: locked, integrity } = soldeer.get(seg) ?? {}
      const repo = locked !== undefined && commitOf(bucketDir) === locked.commit ? locked : undefined
      return { bucketDir, name, version, ecosystem: 'soldeer', integrity, ...(repo && { repo }) }
    }
    for (const [sub, { name, branch }] of submodules) {
      if (path === sub || path.startsWith(`${sub}/`)) {
        const version = versionOf(sub)
        const repo = repoRootAt(name, commitOf(sub))
        return { bucketDir: sub, name, version: version ?? branch ?? '0.0.0', ecosystem: 'github', ...(repo && { repo }) }
      }
    }
    return null
  }
}

// Only a registry's copy is `cargo`, which `stasis audit` asks OSV about: no other is sent to a public database.
const vendoredEcosystem = (from) => (from === 'registry' ? 'cargo' : from === 'git' ? 'cargo-git' : 'cargo-unknown')

function makeRustClassifier(cargo) {
  return (path) => {
    const pkg = cargo.packageInfo(path)
    if (!pkg) return null
    const ecosystem = cargo.isVendored(path) ? vendoredEcosystem(cargo.vendoredFrom(path)) : undefined
    return { bucketDir: pkg.dir, name: pkg.name, version: pkg.version, ecosystem, ...(ecosystem === 'cargo' && { integrity: cargo.vendoredIntegrity(path) }) }
  }
}

// A FIFO would hang a read; `within` refuses a vendored crate's manifest linked to a project file.
function readFileWithinBase(baseDir, realBase, rel, within, host = diskHost) {
  try {
    assertRealPathWithinBase(realBase, baseDir, rel, host)
    if (!withinRealDir(baseDir, rel, within, { who: 'loader.cargo', host })) return null
    if (!isFile(join(baseDir, rel), host)) return null
    return host.readFile(join(baseDir, rel))
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EISDIR') return null
    throw err
  }
}

function assertEntries(name, entries, kind, noun = KINDS[kind].what) {
  const { what, is } = KINDS[kind]
  if (!nonEmpty(entries)) throw new Error(`${name}: at least one entry ${what} is required`)
  for (const e of entries) if (!is(e)) throw new Error(`${name}: not a ${noun}: ${e}`)
}

function assertSelfContained(lang, noun, entries, sources, missing) {
  const issues = [...entries].filter((entry) => !sources.has(entry)).map((entry) => `Missing entry: ${entry}`)
  for (const { spec, from, reason } of missing) issues.push(`Unresolved ${noun}: ${spec} from ${from}${reason ? ` (refused: ${reason})` : ''}`)
  if (issues.length > 0) throw new Error(`${lang} bundle has unresolved ${noun}s:\n${issues.map((s) => `  ${s}`).join('\n')}`)
}

export function bucketsOf(sources, classify) {
  const modules = new Map()
  for (const [path, content] of sources) {
    const dep = classify(path)
    const bucket = modules.get(dep.bucketDir)
    modules.set(dep.bucketDir, bucket === undefined ? moduleInfo({ ...dep, files: Object.create(null) }) : withMetadataOf(bucket, dep))
    modules.get(dep.bucketDir).files[fileInBucket(dep.bucketDir, path)] = content
  }
  return modules
}

function codeBundle({
  baseDir, entries, sources, resolutions, keyedResolutions = new Map(), workspaceName, workspaceVersion = '0.0.0', format, formats,
  conditionKey = format, classifyDep, host, packageOf = packageLookup(baseDir, { host }), consumer = 'bundle', consumerFiles,
}) {
  const modules = bucketsOf(sources, (path) => {
    const dep = classifyDep?.(path)
    if (dep) return dep
    const meta = packageOf(path)
    if (splitNodeModulesPath(path) !== null && !(meta && hasNodeModulesSegment(meta.pkgDir))) {
      throw new Error(`No package.json with name+version found for ${path}`)
    }
    return meta ? { ...meta, bucketDir: meta.pkgDir } : { bucketDir: '.', name: workspaceName, version: workspaceVersion }
  })
  return new Bundle({
    config: { scope: 'full' },
    entries: new Set(entries),
    modules,
    formats: new Map(sources.keys().map((path) => [path, formats?.get(path) ?? format]).filter(([, fileFormat]) => fileFormat !== undefined)),
    imports: new Map([[conditionKey, new Map(resolutions)], ...keyedResolutions]),
    executable: new Set(sources.keys().filter((path) => observeExecutable(join(baseDir, path), host) === true)),
  }).withReason(consumer, consumerFiles)
}

// Never carried, whatever reads them, however cased: `.env` files, and Hardhat's config, which is code.
const neverCarried = (rel) => isDotEnvFile(rel) || posix.basename(rel).toLowerCase().startsWith('hardhat.config.')

// --manifests: carried as written, secrets too.
function solidityManifests(baseDir, sources, configFiles, { classifyDep, packageOf, ownership, host }) {
  const realBase = host.realpath(baseDir)
  const carry = (rel) => {
    const { reason, real, outside } = ownership.of(rel)
    if (reason) return { why: reason }
    if (real === null) return { why: null }
    if (outside) throw new Error(`Refusing to follow symlink escaping bundle root: ${rel} -> ${resolve(realBase, real)}`)
    const buf = readRegularFileOrNull(join(realBase, real), rel, host)
    return buf === null ? { why: null } : { text: decodeUtf8(buf, rel) }
  }
  const unreproducible = (rel, why) => new Error(`--manifests can't carry ${rel}, which the Solidity resolution read: ${why}`)
  const out = new Map()
  for (const rel of configFiles) {
    // Absolute: the OS couldn't give its real path (see projectRelative).
    if (posix.isAbsolute(rel)) throw unreproducible(rel, "its real path can't be resolved")
    if (posixPathEscapes(rel)) throw unreproducible(rel, 'it lies outside the bundle root')
    if (neverCarried(rel)) throw unreproducible(rel, '.env files and hardhat.config.* are never carried')
    if (sources.has(rel)) continue
    const { text, why } = carry(rel)
    if (text === undefined) throw unreproducible(rel, why ?? 'it is gone')
    out.set(rel, text)
  }
  const optional = new Set(SOLIDITY_ROOT_MANIFESTS)
  for (const path of sources.keys()) {
    const dirs = [classifyDep(path)?.bucketDir, packageOf(path)?.pkgDir].filter((d) => d !== undefined)
    for (const dir of dirs) for (const name of SOLIDITY_PACKAGE_MANIFESTS) optional.add(moduleFileKey(dir, name))
  }
  for (const rel of optional) {
    if (sources.has(rel) || out.has(rel)) continue
    const { text, why } = carry(rel)
    if (why) console.warn(`[stasis] Not carrying ${rel}: ${why}`)
    if (text !== undefined) out.set(rel, text)
  }
  return new Map([...out.keys()].toSorted().map((rel) => [rel, out.get(rel)]))
}

// Or an extensionless path that doesn't exist: a project without `script/` still bundles with `src test script`.
const isDirEntry = (abs, host) => isDir(abs, host) || (extname(abs) === '' && host.stat(abs) === null)

export const isSolidityEntry = (entry, cwd = process.cwd(), host = diskHost) => entry.endsWith('.sol') || isDirEntry(resolve(cwd, entry), host)

export function directoryEntryError(entries, cwd = process.cwd(), host = diskHost, { fetched = true } = {}) {
  const dirs = entries.filter((e) => isDirEntry(resolve(cwd, e), host))
  const absent = fetched ? dirs.filter((e) => host.stat(resolve(cwd, e)) === null) : []
  if (absent.length > 0 && absent.length === entries.length) return `no such file or directory: ${absent[0]}`
  if (dirs.length === 0 || entries.every((e) => e.endsWith('.sol') || dirs.includes(e))) return null
  return absent.length > 0
    ? `no such file or directory: ${absent[0]}`
    : `a directory entry is only supported for Solidity bundles: ${dirs[0]}`
}

// A Next app's Markdown page imports nothing: carried as a resource.
const isMarkdownPage = (entry) => extname(entry) === '.md'

const KINDS = {
  sol: { is: isSolidityEntry, build: buildSolidityBundle },
  php: { what: '.php file', is: (e) => e.endsWith('.php'), build: buildPhpBundle },
  js: { what: '.js/.cjs/.mjs/.ts/.cts/.mts/.jsx/.tsx/.css/.mdx file', is: (e) => JS_EXTENSIONS.has(extname(e)) || stylesheetFormat(e) !== undefined || mdxFormat(e) !== undefined || isMarkdownPage(e) },
  bash: { what: '.sh/.bash file', is: (e) => ['.sh', '.bash'].includes(extname(e)), build: buildBashBundle },
  rust: { what: '.rs file', is: (e) => extname(e) === '.rs', build: buildRustBundle },
  teal: { what: '.teal file', is: (e) => e.endsWith('.teal'), build: buildTealBundle },
}

// Foundry's scripts (`forge script`) and tests (`forge test`), by name: neither is ever deployed, though each imports
// what it deploys or tests.
const SOLIDITY_REASONS = [['.s.sol', 'build'], ['.t.sol', 'test']]
const solidityReasonOf = (file) => SOLIDITY_REASONS.find(([suffix]) => file.endsWith(suffix))?.[1]

// `reason`, an entry's in stasis.config.json, is the whole tree's. Without one, each file is named by its own name and
// by every file that reaches it: what a script reaches is `bundle:build`'s, what a test reaches `bundle:test`'s, and
// what any other file reaches `bundle`'s, a script or test too.
export async function buildSolidityBundle({ cwd = process.cwd(), entries, mappingFile, manifests = false, env = process.env, host = diskHost, reason } = {}) {
  if (!nonEmpty(entries)) throw new Error('buildSolidityBundle: at least one entry .sol file or directory is required')
  const baseDir = resolve(cwd)
  const normalized = normalizeEntries(entries, cwd)
  for (const e of normalized) if (!isSolidityEntry(e, baseDir, host)) throw new Error(`buildSolidityBundle: not a .sol file or directory: ${e}`)
  const expanded = expandSolidityEntries(baseDir, normalized, host)
  const { remappings, libs, ownership, files: configFiles, envUsed } = discoverSolidityConfig(baseDir, { mappingFile, env, host })
  if (envUsed.length > 0) console.warn(`[stasis] Solidity imports resolved with ${envUsed.join(', ')} from the environment`)
  const sources = collectSolidityFilesFromDisk(baseDir, expanded, remappings, { libs, ownership, host })
  const { resolutions, missing } = buildSolidityTree(sources, { remappings, baseDir, libs, ownership, host })
  assertSelfContained('Solidity', 'import', expanded, sources, missing)
  const classifyDep = makeSolidityClassifier(baseDir, ownership, host)
  const packageOf = packageLookup(baseDir, { strict: true, check: ownership.assert, host })
  const bundled = new Map(sources)
  const formats = new Map()
  if (manifests) {
    for (const [path, text] of solidityManifests(baseDir, sources, configFiles, { classifyDep, packageOf, ownership, host })) {
      bundled.set(path, text)
      formats.set(path, posix.basename(path) === 'package.json' ? 'json' : 'resource')
    }
  }
  const bundle = codeBundle({ baseDir, entries: expanded, sources: bundled, resolutions, workspaceName: 'solidity-bundle', format: 'solidity', formats, classifyDep, packageOf, host })
  const byReason = Map.groupBy(sources.keys(), solidityReasonOf)
  if (reason !== undefined || (byReason.size === 1 && byReason.has(undefined))) return bundle
  const reached = (roots) => {
    const seen = new Set(roots)
    for (const file of seen) for (const target of resolutions.get(file)?.values() ?? []) seen.add(target)
    return [...seen]
  }
  // A manifest is each consumer's whose file it scopes.
  const withManifests = (files) => {
    const dirs = new Set(files.values().flatMap((file) => ancestors(posix.dirname(file))))
    return [...files, ...[...formats.keys()].filter((manifest) => dirs.has(posix.dirname(manifest)))]
  }
  return reattributed(bundle, [...byReason].map(([of, roots]) => [of === undefined ? 'bundle' : `bundle:${of}`, withManifests(reached(roots))]))
}

// A consumer named twice (`bundle` renamed beside a `bundle:build`) takes both's files.
function reattributed(bundle, consumers) {
  let out = bundle.with({ reason: undefined })
  for (const [consumer, files] of consumers) if (files.length > 0) out = out.withReason(consumer, files)
  return out
}

export async function buildBashBundle({ cwd = process.cwd(), entries } = {}) {
  assertEntries('buildBashBundle', entries, 'bash')
  const baseDir = resolve(cwd)
  const normalized = normalizeEntries(entries, cwd)
  const sources = await collectBashFilesFromDisk(baseDir, normalized)
  const { resolutions, missing } = buildBashTree(sources)
  assertSelfContained('Bash', 'script', normalized, sources, missing)
  return codeBundle({ baseDir, entries: normalized, sources, resolutions, workspaceName: 'bash-bundle', format: 'shell' })
}

export async function buildTealBundle({ cwd = process.cwd(), entries } = {}) {
  assertEntries('buildTealBundle', entries, 'teal')
  const baseDir = resolve(cwd)
  const realBase = realpathSync(baseDir)
  const normalized = normalizeEntries(entries, cwd)
  const sources = new Map()
  for (const rel of new Set(normalized)) {
    const buf = readFileWithinBase(baseDir, realBase, rel, '.')
    if (buf !== null) sources.set(rel, decodeUtf8(buf, rel))
  }
  assertSelfContained('TEAL', 'program', normalized, sources, [])
  return codeBundle({ baseDir, entries: normalized, sources, workspaceName: 'teal-bundle', format: 'teal' })
}

export async function buildRustBundle({ cwd = process.cwd(), entries, cargo = false, cargoFeatures = [], cargoNoDefaultFeatures = false, cargoAllFeatures = false, cargoTarget = null, cargoManifests = false, cargoWorkspace = false, env = process.env, host = diskHost, fromLockfile = false, os } = {}) {
  assertEntries('buildRustBundle', entries, 'rust')
  const baseDir = resolve(cwd)
  const normalized = normalizeEntries(entries, cwd)
  // One Cargo context for the walk, the edges and the bucketing, so their crate and feature decisions agree.
  const cargoCtx = createCargoContext(baseDir, {
    entries: normalized, cargo, features: cargoFeatures, noDefaultFeatures: cargoNoDefaultFeatures, allFeatures: cargoAllFeatures, target: cargoTarget, files: host, env, fromLockfile, workspace: cargoWorkspace, os,
  })
  const { sources, formats, tree } = await collectRustBundle(baseDir, normalized, { cargo: cargoCtx, buildScripts: cargoManifests, host })
  if (cargoManifests) {
    // Carried as written, credentials too.
    const files = new Set()
    for (const path of sources.keys()) for (const f of cargoCtx.buildFilesFor(path)) files.add(f.path)
    const realBase = host.realpath(baseDir)
    for (const rel of files) {
      if (sources.has(rel)) continue
      const buf = readFileWithinBase(baseDir, realBase, rel, boundaryOf(rel, cargoCtx), host)
      if (buf === null) continue
      cargoCtx.checkVendoredFile(rel, buf)
      sources.set(rel, utf8Of('Rust manifest')(buf, rel))
      formats.set(rel, 'resource')
    }
  }
  const { resolutions, missing, unresolvedCrates } = tree
  assertSelfContained('Rust', 'module', normalized, sources, missing)
  const resolution = cargoCtx.resolution()
  if (resolution.mode === 'replay' && normalized.some((e) => cargoCtx.packageInfo(e) !== null)) {
    console.warn(`[stasis] Rust features from a replay of the manifests, not cargo's resolver: ${resolution.why}`)
  }
  if (debugging()) {
    const mode = { cargo: "cargo's resolver", metadata: 'cargo metadata', replay: 'manifest replay' }[resolution.mode]
    for (const context of ['target', 'host']) {
      const resolved = [...cargoCtx.resolvedFeatures(context)].toSorted(([a], [b]) => (a < b ? -1 : 1))
      console.warn(`[stasis] Rust features (${mode}, ${context}), ${resolved.length} package${resolved.length === 1 ? '' : 's'}:`)
      for (const [dir, set] of resolved) {
        const pkg = cargoCtx.packageInfo(moduleFileKey(dir, 'Cargo.toml'))
        console.warn(`[stasis]   ${pkg?.name ?? '?'}@${pkg?.version ?? '?'} (${dir}): ${[...set].toSorted().join(', ') || '(none)'}`)
      }
    }
  }
  const notLoaded = tree.wantedRoots.filter((r) => !sources.has(r)).map((r) => `${cargoCtx.packageInfo(r)?.name ?? r} (${r})`)
  const bundledPackages = new Set([...sources.keys()].map((p) => cargoCtx.packageInfo(p)?.dir).filter((d) => d !== undefined))
  const lacking = cargoCtx.lackingDependencies(bundledPackages, { buildScripts: cargoManifests })
    .filter((d) => !unresolvedCrates.has(d.key))
    .map((d) => `${d.name} (a dependency of ${d.from})`)
  const names = [...new Set([...unresolvedCrates, ...notLoaded, ...lacking])].toSorted()
  if (names.length > 0) {
    const shown = names.slice(0, 10).join(', ') + (names.length > 10 ? `, ... and ${names.length - 10} more` : '')
    console.warn(`[stasis] ${names.length} crate${names.length === 1 ? '' : 's'} referenced but not in the bundle: ${shown}`)
    if (host.stat(join(baseDir, cargoCtx.vendorDir)) === null) console.warn('[stasis] Registry dependencies are bundled only when vendored in-tree: run `cargo vendor` first.')
  }
  return codeBundle({ baseDir, entries: normalized, sources, resolutions, workspaceName: 'rust-bundle', format: 'rust', formats, classifyDep: makeRustClassifier(cargoCtx), host })
}

// No PHP executed: the require/include graph strictly, Composer's autoload best-effort.
export async function buildPhpBundle({ cwd = process.cwd(), entries } = {}) {
  assertEntries('buildPhpBundle', entries, 'php')
  const baseDir = resolve(cwd)
  const normalized = normalizeEntries(entries, cwd)
  const autoload = loadComposerAutoload(baseDir)
  const packages = loadComposerPackages(baseDir)
  // Laravel auto-discovers service providers: seeded as roots so their config/route/view files come along.
  const providerRoots = loadLaravelProviderFiles(baseDir, autoload, packages)
  const sources = await collectPhpFilesFromDisk(baseDir, [...normalized, ...providerRoots], { autoload })
  const { resolutions, missing } = buildPhpTree(sources, { baseDir, autoload })
  assertSelfContained('PHP', 'import', normalized, sources, missing)
  const classifyDep = composerClassifier(baseDir, { name: 'php-bundle', version: '0.0.0' }, packages)
  return codeBundle({ baseDir, entries: normalized, sources, resolutions, format: 'php', classifyDep })
}

function displayPath(url, baseDir) {
  const abs = fileURLToPath(url)
  const rel = relative(baseDir, abs)
  return rel && !relativeEscapes(rel) ? rel : abs
}

function describeUnresolved(u, show) {
  const typescript = u.typescriptURL ? `; resolves to ${show(u.typescriptURL)} under --typescript` : ''
  return `${u.kind} ${u.spec ?? '<dynamic>'} from ${show(u.parentURL)} (${u.reason}${typescript})`
}

// Static ESM edges (and a stylesheet's, which its loader resolves at build) fail before user code can catch them.
const STATIC_KINDS = new Set(['import', 'export-from', ...CSS_KINDS])

function linkedThrough(scanner, roots, follows) {
  const linked = new Set(roots)
  const walk = [...linked]
  for (let i = 0; i < walk.length; i++) {
    for (const e of scanner.files.get(walk[i])?.edges ?? []) {
      if (e.child && !linked.has(e.child) && follows(e)) {
        linked.add(e.child)
        walk.push(e.child)
      }
    }
  }
  return linked
}

const eagerlyLinked = (scanner) => linkedThrough(scanner, scanner.entries, (e) => STATIC_KINDS.has(e.kind))

// By its URL, the package.json of each directory a scan's request named (`pkg/constants`), with the URLs of the files it
// picked there: the scan's edges record one (Scan#directoryManifest).
function redirectsOf(files, into = new Map()) {
  for (const info of files.values()) for (const e of info.edges ?? []) if (e.manifest && e.child) upsert(into, e.manifest, () => []).push(e.child)
  return into
}

function withinRoot(scanner, within, refuse) {
  const outside = eagerlyLinked(scanner).values().find((url) => scanner.files.has(url) && !within(url))
  if (outside !== undefined) refuse(outside)
  const kept = linkedThrough(scanner, [...scanner.entries].filter((url) => scanner.files.has(url)), (e) => scanner.files.has(e.child) && within(e.child))
  if (kept.size === scanner.files.size) return { scanner, leftOut: [] }
  const leftOut = []
  const files = new Map()
  for (const url of kept) {
    const info = scanner.files.get(url)
    const edges = info.edges.map((e) => {
      if (!e.child || within(e.child)) return e
      const { child, ...rest } = e
      leftOut.push({ parentURL: url, kind: e.kind, spec: e.spec, outsideURL: child })
      return { ...rest, error: 'outside the project root' }
    })
    files.set(url, { ...info, edges })
  }
  const imports = new Map()
  for (const [key, byParent] of scanner.imports) {
    const parents = new Map()
    for (const [parentURL, specMap] of byParent) {
      if (!files.has(parentURL)) continue
      const specs = new Map([...specMap].filter(([, childURL]) => within(childURL)))
      if (specs.size > 0) parents.set(parentURL, specs)
    }
    if (parents.size > 0) imports.set(key, parents)
  }
  const unresolved = scanner.unresolved.filter((u) => files.has(u.parentURL))
  const parseErrors = scanner.parseErrors.filter((p) => files.has(p.url))
  return { scanner: { entries: scanner.entries, files, imports, unresolved, parseErrors }, leftOut }
}

const listed = (items, line = (s) => s) => {
  const more = items.length > 10 ? `\n  ... and ${items.length - 10} more` : ''
  return items.slice(0, 10).map((x) => `  ${line(x)}`).join('\n') + more
}

// `carried`: whether the bundle carries a file, the scan's own by default. A miss the `policies`' allowMissingImports
// allows is said nothing of, but not one --typescript resolves, on whose failure github-bundle builds with it.
function reportScanIssues(scanner, leftOut, { baseDir, generated, policies = [], label = '', root, carried = (url) => scanner.files.has(url) }) {
  const where = label ? ` (${label})` : ''
  const show = (url) => displayPath(url, baseDir)
  const staticReachable = eagerlyLinked(scanner)
  const fatal = []
  const tolerated = []
  let typescript = false
  for (const u of scanner.unresolved) {
    if (u.typescriptURL === undefined && policies.some((policy) => policy?.allowsMissing(u.spec))) continue
    const why = generated?.(u)
    if (why === undefined && !(STATIC_KINDS.has(u.kind) && staticReachable.has(u.parentURL))) tolerated.push(u)
    else {
      fatal.push(`unresolved ${describeUnresolved(u, show)}${why === undefined ? '' : `: ${why}`}`)
      typescript ||= u.typescriptURL !== undefined
    }
  }
  for (const p of scanner.parseErrors) fatal.push(`parse error in ${show(p.url)}: ${p.message}`)
  for (const [, parentURL, spec, childURL] of importEdges(scanner.imports)) {
    if (!carried(childURL)) fatal.push(`${spec} from ${show(parentURL)} resolves to ${show(childURL)}, which a source bundle can't carry`)
  }
  if (fatal.length > 0) {
    throw Object.assign(new Error(`JS bundle would be broken at load time${where}:\n${listed(fatal)}`), { resolvesUnderTypescript: typescript })
  }
  if (tolerated.length > 0) {
    const summary = listed(tolerated, (u) => describeUnresolved(u, show))
    console.warn(`[stasis] Bundle has ${tolerated.length} unresolved import(s)${where}; they will fall through at load time:\n${summary}`)
  }
  if (leftOut.length > 0) {
    const summary = listed(leftOut, (u) => `${u.kind} ${u.spec} from ${show(u.parentURL)} (at ${relative(baseDir, fileURLToPath(u.outsideURL))})`)
    console.warn(`[stasis] Bundle leaves out ${leftOut.length} import(s) of files outside the project root${root}${where}; they will fall through at load time:\n${summary}`)
  }
}

const cleanConditions = (conditions) => conditions.map((c) => (typeof c === 'string' ? c.trim() : c)).filter(Boolean)

// Without --typescript the `paths` only hint a miss, so a tsconfig that doesn't load is none.
function typescriptPathsFor(typescript, baseDir, tsconfig, host, env) {
  if (typescript && tsconfig !== undefined) {
    const matcher = loadTsconfigPaths(discoverTsconfig(baseDir, tsconfig, host), host)
    return { matchPaths: (spec) => matcher?.matchPaths(spec) ?? [], outputs: tsconfigOutputsOf({ host }) }
  }
  return packageTsconfigPaths(baseDir, { host, lenient: !typescript, projectCwd: env.PROJECT_CWD })
}

function typescriptOf(typescript, entries, contextsOf, { baseDir, tsconfig, host, env }) {
  const pathsOf = (ts) => typescriptPathsFor(ts, baseDir, tsconfig, host, env)
  if (typescript) return { typescript, typescriptPaths: pathsOf(true) }
  const hintPaths = pathsOf(false)
  if (contextsOf && impliesTypescript(entries, contextsOf(hintPaths))) return { typescript: true, typescriptPaths: pathsOf(true) }
  return { typescript: false, typescriptPaths: hintPaths }
}

// Scanned statically: no user code runs.
export async function buildJsBundle({ cwd = process.cwd(), env = process.env, entries, scope, conditions = [], jsx = false, flow = false, typescript = false, tsconfig, resources, define, packageJSON = false, next = false, host = diskHost, innermostRoot = false, extra = false, outputsAt = () => [], memo, generated, policy = null } = {}) {
  assertEntries('buildJsBundle', entries, 'js', 'JS/TS/CSS/MDX file')
  const baseDir = resolve(cwd)
  const absEntries = entries.map((e) => resolve(baseDir, e))
  const scanConditions = cleanConditions(conditions)
  const given = resources === undefined ? undefined : parseResourcesOption('buildJsBundle', resources)
  // bundle:'replace' reads no stasis.code.br on disk; lock:'ignore' leaves the lockfile to heldToLockfile;
  // never written, the State claims nothing, and assertPolicies checks the bundle. Before the scan, for excludeModules.
  const stateOptions = { bundle: 'replace', lock: 'ignore', ownLock: true, ...(scope && { scope }), host, claim: false, checkPolicy: false }
  let state = new State(baseDir, { ...stateOptions, env })
  // --resources replaces the allowlist of the stasis.config.json at the root, as stasis run reads it. A State
  // re-rooted below holds none: it roots only where this one found no stasis file.
  const resourceSet = given ?? state.config.resources
  const policies = [state.config.policy, policy]
  const excludes = moduleExcluder(policies, state.root, host)
  const scanOptions = { conditions: scanConditions, jsx, flow, define, host, excludes }
  const typescriptOptions = typescriptOf(typescript, absEntries, (typescriptPaths) => [{ ...scanOptions, typescriptPaths }], { baseDir, tsconfig, host, env })
  // --next's Turbopack scans parse each file as this one does.
  const parses = next ? new Map() : null
  const jsScanOptions = { ...scanOptions, ...typescriptOptions, resources: resourceSet }
  const page = absEntries.find((file) => isMarkdownPage(file) && !inResources(file, resourceSet))
  if (page !== undefined) throw new Error(`buildJsBundle: ${relative(baseDir, page)} is a Markdown page, carried as a resource: add md to --resources`)
  const scanned = scan(absEntries, { ...jsScanOptions, memo: memo ? nestedMap(memo, 'js') : null, parses, missTargets: generated !== undefined })
  assertUnpacked(memo, host)
  // Next's package, whose files --next carries, holds the root as the app's dependencies do.
  const nextPackages = next ? absEntries.filter(isNextConfig).map((file) => requireFrom(dirname(file), 'next/package.json', host)).filter((file) => file !== undefined) : []
  // A root holding a stasis file is the project's own choice, whose config the build takes.
  if (innermostRoot && !ROOT_FILES.some((file) => host.stat(join(state.root, file)) !== null)) {
    const root = innermostRootOf(baseDir, [...[...scanned.files.keys()].map((url) => host.realpath(fileURLToPath(url))), ...nextPackages], state.root, host)
    // The State's walk up from cwd stops at PROJECT_CWD, as it does where yarn sets it.
    if (root !== state.root) state = new State(baseDir, { ...stateOptions, env: { ...env, PROJECT_CWD: root } })
  }
  const root = ` at ${relative(baseDir, state.root) || '.'}${rootedBy(state.root, host, ', which can be removed if stale')}`
  // By real path too: an entry through a link out (`pages/ext -> /elsewhere`) passes a lexical check.
  const realRoot = realpathOr(state.root, host)
  const within = memoized((url) => {
    const path = fileURLToPath(url)
    return isPathWithin(state.root, path) && isPathWithin(realRoot, realpathOr(path, host))
  })
  const { scanner, leftOut } = withinRoot(scanned, within, outsideRoot(baseDir, root))
  if (next && !state.config.full) throw new Error(`buildJsBundle: --next can't build a ${state.config.scope}-scope bundle`)
  // What `next build` compiles of the app, as Turbopack resolves it.
  const compiled = next ? turbopackScans(absEntries.filter((file) => !isNextConfig(file)), { configs: absEntries.filter(isNextConfig), scanOptions: jsScanOptions, parses, memo, baseDir, root, within }) : { files: new Map(), contexts: [], redirects: new Map(), aliased: () => false }
  const reached = new Set([...scanner.files.keys(), ...compiled.files.keys()])
  // Its toolchain's graph beside the app's, which takes a file of both, and its edges. Once it's traced, what the app
  // reaches of a package it carries whole is carried, though no resource of the app's (WASM or data a package of it reads).
  // Its misses there are the toolchain's to quiet.
  const traced = next ? nextToolchainOf(state, { scanner, reached, baseDir, root, within, host, define, excludes, policies, typescriptOptions, memo }) : { scanned: [], files: [], carried: () => false, quiet: () => false }
  const carried = (url) => reached.has(url) || traced.carried(url)
  // An import Turbopack resolves by the config's resolveAlias is no miss, though Node's misses it.
  const quiet = (u) => traced.quiet(u) || compiled.aliased(u)
  reportScanIssues(...heardOf(scanner, leftOut, quiet), { baseDir, generated, policies, root, carried })
  // A context's misses and parse errors are Node's scan's to report; a resolution the bundle can't carry breaks `next build`.
  for (const { label, imports } of compiled.contexts) reportScanIssues({ entries: new Set(), files: new Map(), imports, unresolved: [], parseErrors: [] }, [], { baseDir, label, root, carried })
  const reads = packageReads([...reached].map((url) => fileURLToPath(url)), { host, baseDir, within: (path) => isPathWithin(state.root, path), excludes })
  assertUnpacked(memo, host)
  const scans = [...traced.scanned, { scanner, leftOut, reasonOf: () => 'bundle' }]
  for (const { scanner: { files }, reasonOf } of scans) {
    for (const [url, info] of files) {
      const reason = reasonOf(url)
      state.addFile(url, info.resource ? { resource: true, reason } : { format: info.format, isEntry: scanner.entries.has(url), reason })
    }
  }
  for (const { file, kind, reason } of traced.files) state.addFile(pathToFileURL(file).toString(), { ...kind, reason })
  // Files alone: no run of Node resolves an edge as Turbopack does.
  for (const [url, info] of compiled.files) {
    if (!scanner.files.has(url) && !traced.carried(url)) state.addFile(url, info.resource ? { resource: true, reason: 'bundle' } : { format: info.format, reason: 'bundle' })
  }
  for (const { file, ...kind } of reads) state.addFile(pathToFileURL(file).toString(), { ...kind, reason: 'bundle' })
  // Keyed '*' only where every context resolves alike and none misses, so no context is served another's file.
  const missed = new Set(scans.flatMap((one) => [...one.scanner.unresolved, ...one.leftOut]).filter((u) => u.spec !== undefined).map((u) => `${u.parentURL}\0${u.spec}`))
  const byParent = new Map()
  for (const { scanner: { imports } } of scans) {
    for (const [key, parentURL, spec, childURL] of importEdges(imports)) nestedMap(nestedMap(byParent, parentURL), spec).set(key, childURL)
  }
  for (const [parentURL, bySpec] of byParent) {
    for (const [spec, byKey] of bySpec) {
      const targets = new Set(byKey.values())
      if (targets.size === 1 && !missed.has(`${parentURL}\0${spec}`)) {
        state.addImport(parentURL, spec, [...targets][0], { conditions: '*' })
      } else {
        for (const [key, childURL] of byKey) state.addImport(parentURL, spec, childURL, { conditions: key.split(', ') })
      }
    }
  }
  if (extra) state.includeExtra({ outputs: outputsAt(state.root), resources: resourceSet })
  // Turbopack and Node resolve each package by its manifest, and a directory a request names by its own.
  if (packageJSON || next || state.config.packageJSON) state.includePackageJson(scans.reduce((into, { scanner: { files } }) => redirectsOf(files, into), compiled.redirects))
  return state
}

// --next: what `next build` and `next start` read besides the app's imports, traced as Node runs it. What a deployment
// runs is the app's as its imports are (`bundle`); what only the build reads, NEXT_BUILD's.
const NEXT_BUILD = 'bundle:next:build'

function nextToolchainOf(state, { scanner, reached, baseDir, root, within, host, define, excludes, policies, typescriptOptions, memo }) {
  const label = "Next's toolchain"
  const traced = traceNextToolchain('buildJsBundle', [...scanner.entries].map((url) => fileURLToPath(url)), {
    host, root: state.root, define, reached: [...reached], excludes, ...typescriptOptions, memo: memo ? nestedMap(memo, label) : null, shown: (path) => toPosix(relative(baseDir, path)),
  })
  assertUnpacked(memo, host)
  const outside = outsideRoot(baseDir, root, label)
  const { scanner: toolchain, leftOut } = withinRoot(traced.scanner, within, outside)
  reportScanIssues(...heardOf(toolchain, leftOut, traced.quiet), { baseDir, policies, label, root })
  const urls = traced.files.map((file) => pathToFileURL(file).toString())
  const astray = urls.find((url) => !within(url))
  if (astray !== undefined) outside(astray)
  const reasonOf = (file) => (traced.deployed(file) ? 'bundle' : NEXT_BUILD)
  const files = traced.files.filter((_, i) => !scanner.files.has(urls[i])).map((file) => ({ file, kind: traced.kindOf(file), reason: reasonOf(file) }))
  const scanned = { scanner: { ...toolchain, files: new Map([...toolchain.files].filter(([url]) => !scanner.files.has(url))) }, leftOut, reasonOf: (url) => reasonOf(fileURLToPath(url)) }
  const carried = new Set([...toolchain.files.keys(), ...urls])
  return { scanned: [scanned], files, carried: (url) => carried.has(url), quiet: traced.quiet }
}

// --next: Next 16's Turbopack resolve contexts (next-core's get_client_, get_server_ and get_edge_resolve_options_context),
// each beside `import` or `require` by the edge, `default`, `module` and the mode.
const TURBOPACK_CONTEXTS = [
  { label: 'client', conditions: ['browser'], mainFields: ['browser', 'module', 'main'] },
  { label: 'server', conditions: ['node'], mainFields: ['module', 'main'] },
  { label: 'server components', conditions: ['node', 'react-server'], mainFields: ['module', 'main'] },
  { label: 'edge', conditions: ['edge-light', 'browser'], mainFields: ['browser', 'module', 'main'] },
  { label: 'edge server components', conditions: ['edge-light', 'browser', 'react-server'], mainFields: ['browser', 'module', 'main'] },
]
const TURBOPACK_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js', 'mjs', 'json']
const TURBOPACK_FOREIGN_EXTENSIONS = ['js', 'json']

// `next build`'s and `vite build`'s, but where the build's NODE_ENV is their dev server's.
const developing = (define) => define?.['process.env.NODE_ENV'] === 'development'
const nextMode = (define) => (developing(define) ? 'development' : 'production')

// next.config's turbopack.resolveAlias over a context's resolver: a request it maps resolves to the first target that
// does, `false` to an empty module, each as the config's directory imports it.
function turbopackAliased(resolver, aliases, config, client) {
  if (aliases === null) return resolver
  const targetsOf = (spec) => turbopackAliasOf(aliases, spec, client)
  const each = (targets, resolveTarget) => {
    for (const target of targets) {
      const hit = target === false ? { empty: true } : resolveTarget(target)
      if (hit) return hit
    }
    return null
  }
  return Object.assign((file, spec, conds) => {
    const targets = targetsOf(spec)
    return targets === undefined ? resolver(file, spec, conds) : each(targets, (target) => resolver(config, target, conds))
  }, {
    missTargets: (file, spec, conds) => {
      const targets = targetsOf(spec)
      return targets === undefined ? resolver.missTargets(file, spec, conds) : targets.filter((target) => target !== false).flatMap((target) => resolver.missTargets(config, target, conds))
    },
  })
}

// The files the contexts reach, each one's imports of a file it doesn't carry itself, the directories' manifests their
// requests resolved through, and whether a context resolves an import by a resolveAlias (to an empty module too). Each
// app's files by its config's turbopack resolution: the innermost config directory holding them.
function turbopackScans(entries, { configs, scanOptions, parses, memo, baseDir, root, within }) {
  const { define, typescript, typescriptPaths } = scanOptions
  // Each context stats, realpaths and reads what the others do.
  const host = { ...scanOptions.host }
  for (const method of ['stat', 'realpath', 'readFile']) {
    const kept = hostMemo(scanOptions.host)
    host[method] = (path) => kept(path, () => scanOptions.host[method](path))
  }
  const mode = nextMode(define)
  const files = new Map()
  const contexts = []
  const redirects = new Map()
  const aliasing = []
  const configOf = (file) => configs.filter((config) => isPathWithin(dirname(config), file)).reduce((inner, config) => (inner === undefined || isPathWithin(dirname(inner), dirname(config)) ? config : inner), undefined)
  for (const [config, appEntries] of Map.groupBy(entries, configOf)) {
    const { aliases, extensions } = config === undefined ? { aliases: null, extensions: null } : turbopackResolveOf('buildJsBundle', config, { host, define, shown: (path) => relative(baseDir, path) })
    const app = config === undefined || (aliases === null && extensions === null) ? '' : ` ${relative(baseDir, config)}`
    for (const { label, conditions, mainFields } of TURBOPACK_CONTEXTS) {
      const what = `Turbopack's ${label} resolution`
      const client = label === 'client'
      const { extras, resolver } = fieldResolverFor(null, {
        mainFields, conditions: [...conditions, mode], sourceExts: extensions ?? TURBOPACK_EXTENSIONS, nodeModulesSourceExts: TURBOPACK_FOREIGN_EXTENSIONS,
        typescript, typescriptPaths, host, kept: memo ? nestedMap(memo, `${what}s${app}`) : undefined,
      })
      const scanned = scan(appEntries, { ...scanOptions, host, conditions: extras, resolve: turbopackAliased(resolver, aliases, config, client), edgeConditions: true, parses, memo: memo ? nestedMap(memo, `${what}${app}`) : null })
      assertUnpacked(memo, host)
      const { scanner } = withinRoot(scanned, within, outsideRoot(baseDir, root, what))
      for (const [url, info] of scanner.files) if (!files.has(url)) files.set(url, info)
      redirectsOf(scanner.files, redirects)
      const imports = new Map()
      for (const [key, parentURL, spec, child] of importEdges(scanner.imports)) if (!scanner.files.has(child)) nestedMap(nestedMap(imports, key), parentURL).set(spec, child)
      contexts.push({ label: what, imports })
      if (aliases !== null) aliasing.push({ aliases, client, reached: scanner.files, missed: new Set(scanner.unresolved.map((u) => `${u.parentURL}\0${u.spec}`)) })
    }
  }
  const aliased = (u) => aliasing.some(({ aliases, client, reached, missed }) => reached.has(u.parentURL) && !missed.has(`${u.parentURL}\0${u.spec}`) && turbopackAliasOf(aliases, u.spec, client) !== undefined)
  return { files, contexts, redirects, aliased }
}

// A lazy tree's round reads only the packages unpacked so far.
function assertUnpacked(memo, host) {
  if (memo && host.touches() > 0) throw new Error('buildJsBundle: this round reads a package not unpacked yet')
}

// The error of a file outside the project root, of the graph `of` names, or the app's.
const outsideRoot = (baseDir, root, of) => (url) => {
  throw new Error(`buildJsBundle: ${relative(baseDir, fileURLToPath(url))}${of === undefined ? '' : `, of ${of},`} is outside the project root${root}`)
}

// A scan's misses, but those `quiet` takes for no miss.
const heardOf = (scanner, leftOut, quiet) => [
  { ...scanner, unresolved: scanner.unresolved.filter((u) => !quiet(u)), parseErrors: scanner.parseErrors.filter((p) => !quiet({ parentURL: p.url })) },
  leftOut.filter((u) => !quiet(u)),
]

function rootedBy(dir, host = diskHost, hint = '') {
  const markers = ROOT_FILES.filter((name) => host.stat(join(dir, name)) !== null)
  return markers.length === 0 ? '' : ` (rooted there by its ${markers.join(' and ')}${hint})`
}

// A package.json with no name (a `{"type":"module"}` marker) roots no State.
function innermostRootOf(baseDir, files, root, host) {
  for (let dir = baseDir; dir !== root && dirname(dir) !== dir; dir = dirname(dir)) {
    if (files.every((file) => isPathWithin(dir, file)) && readPackageJson(dir, 'package.json', { host })?.name !== undefined) return dir
  }
  return root
}

// Loaded by a React Native app's build though nothing the app imports reaches them.
const METRO_CONFIG_FILE = 'metro.config.js'
const METRO_CONFIG_FILES = [METRO_CONFIG_FILE, 'react-native.config.js']
const RN_CONFIG_FILE = 'rn.config.json'
const BABEL_CONFIG_FILE = 'babel.config.js'
// Found as React Native's CLI runs Metro: through `via` in turn (else fewer of them), `file` in it, else its entry.
const METRO_VIA = ['react-native', '@react-native/community-cli-plugin', 'metro']
const METRO_TOOLCHAIN = [
  { name: 'react-native', file: 'cli.js', via: [] },
  { name: 'metro', via: METRO_VIA.slice(0, -1) },
  // Loaded by a path: Metro's worker, its transform worker, jest-worker's child process and the Haste worker.
  { name: 'metro', file: 'src/DeltaBundler/Worker.js', via: METRO_VIA.slice(0, -1) },
  { name: 'metro-transform-worker', via: METRO_VIA },
  { name: 'jest-worker', file: 'build/workers/processChild.js', via: METRO_VIA },
  { name: 'metro-file-map', file: 'src/plugins/haste/worker.js', via: METRO_VIA },
  // metro-config's default `minifierPath`, which the transform worker requires.
  { name: 'metro-minify-terser', via: [...METRO_VIA, 'metro-transform-worker'] },
]
// With --babel(-aliases), the `babelTransformerPath` React Native's Metro config names.
const BABEL_TOOLCHAIN = [{ name: '@react-native/metro-babel-transformer', via: ['@react-native/metro-config'] }]
// Beside stasis's Metro plugin (src/metro.js), run by Metro's workers under withStasis().
const STASIS_METRO_TRANSFORMERS = ['metro-transformer.js', 'metro-babel-transformer.js']
const NODE_REQUIRE_CONDITIONS = new Set(['require', 'node', 'node-addons', 'module-sync'])
const REQUIRE_KEY = [...NODE_REQUIRE_CONDITIONS].join(', ')
export function fieldResolverFor(platform, { mainFields, metro, conditions = [], ...options }) {
  const extras = metro ? ['react-native', ...(platform === 'web' ? ['browser'] : [])] : bundlerLookupOf({ conditions }).conditions
  const fields = metro ? METRO_MAIN_FIELDS : mainFields
  const resolver = createFieldResolver({ ...options, mainFields: fields, platform, preferNative: platform !== null && platform !== 'web', conditions: resolveConditions('commonjs', extras), metro })
  return { extras, mainFields: fields, resolver }
}

function parseJson(text, message) {
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new Error(message, { cause })
  }
}

export function readConfigFile(name, cwd, host = diskHost) {
  const text = readFileSyncMaybe(resolve(cwd), CONFIG_FILE, 'utf8', host)
  return text === null ? null : parseJson(text, `${name === undefined ? '' : `${name}: `}${CONFIG_FILE} is not valid JSON`)
}

function assertPolicies(name, { builds = [], builts = [], bundle, root, host = diskHost, files = host, label = CONFIG_FILE }) {
  const links = linksOn(root, files)
  for (const [i, build] of builds.entries()) build.policy?.assertArtifact(builts[i].bundle, { links })
  parsePolicy(label, readConfigFile(name, root, host))?.assertArtifact(bundle, { links })
}

function flagOf(config, key, fallback) {
  const value = config?.[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`${CONFIG_FILE}: ${key} must be true or false, got ${JSON.stringify(value)}`)
  return value
}

const configFlag = (key, name, cwd, host) => flagOf(readConfigFile(name, cwd, host), key, true)

export const isProduction = (config) => flagOf(config, 'production', false)

// `production: true` lays out a production install, unless installDevDependencies is set true.
export function installsDevDependencies(name, cwd, host) {
  const config = readConfigFile(name, cwd, host)
  return flagOf(config, 'installDevDependencies', !isProduction(config))
}

export const configuredLockfiles = (name, cwd, host) => parseLockfilesOption(`${name}: ${CONFIG_FILE}`, readConfigFile(name, cwd, host)?.lockfiles)

function readAliasesFile(baseDir, file, host) {
  const rel = relative(baseDir, resolve(baseDir, file))
  if (relativeEscapes(rel)) throw new Error(`stasis bundle: --babel-aliases must name a file in the project: ${file}`)
  const text = readFileSyncMaybe(baseDir, toPosix(rel), 'utf8', host)
  if (text === null) throw new Error(`stasis bundle: --babel-aliases file not found: ${file}`)
  assertRealPathWithinBase(host.realpath(baseDir), baseDir, toPosix(rel), host)
  const alias = parseJson(text, `stasis bundle: --babel-aliases file ${file} is not valid JSON`)
  if (!isPlainObject(alias) || !Object.values(alias).every((value) => typeof value === 'string')) {
    throw new Error(`stasis bundle: --babel-aliases file ${file} must be an object mapping each alias to a string`)
  }
  for (const key of Object.keys(alias)) {
    if (!key.startsWith('^') && !key.endsWith('$')) continue
    try {
      RegExp(key) // compiled to check it, as createAliases compiles it
    } catch (cause) {
      throw new Error(`stasis bundle: --babel-aliases file ${file}: ${JSON.stringify(key)} is not a valid regular expression`, { cause })
    }
  }
  return alias
}

// A --mainFields/--metro build is full-scope alone, so a narrower scope is refused rather than silently ignored.
function fieldBuildOptions(name, { cwd, scope, resources, packageJSON = false, vite = false, host }) {
  const resourcesGiven = resources !== undefined
  const config = scope === undefined || !resourcesGiven || !packageJSON ? readConfigFile(name, cwd, host) : null
  if (scope !== undefined && scope !== 'full') {
    throw new Error(`${name}: --scope=${scope} is not supported with --mainFields or --metro`)
  }
  if (scope === undefined && config?.scope !== undefined && config.scope !== 'full') {
    throw new Error(`${name}: ${CONFIG_FILE} sets scope ${JSON.stringify(config.scope)}, which ${vite ? "--vite doesn't" : "--mainFields and --metro don't"} support; pass --scope=full`)
  }
  if (config?.packageJSON !== undefined && typeof config.packageJSON !== 'boolean') {
    throw new Error(`${name}: ${CONFIG_FILE} sets packageJSON ${JSON.stringify(config.packageJSON)}, which must be true or false`)
  }
  return {
    resources: resourcesGiven ? parseResourcesOption(name, resources) : parseResourcesOption(CONFIG_FILE, config?.resources),
    packageJSON: packageJSON || config?.packageJSON === true,
  }
}

// Metro's default resolver.emptyModulePath, which it resolves a disabled import to.
const METRO_EMPTY_MODULE = 'node_modules/metro-runtime/src/modules/empty-module.js'
const EMPTY_MODULE_SOURCE = /^(?:(["'])use strict\1;?)?$/u

function metroEmptyModule(baseDir, host) {
  const abs = join(baseDir, METRO_EMPTY_MODULE)
  if (!isFile(abs, host)) return null
  const real = host.realpath(abs)
  if (!isPathWithin(host.realpath(baseDir), real)) return null
  const buf = host.readFile(real)
  return isUtf8(buf) && EMPTY_MODULE_SOURCE.test(buf.toString('utf8').trim()) ? real : null
}

// Through each of `steps` in turn, for an install (pnpm) that links a package only beside the one depending on it.
function packageDirAlong(dir, steps, host) {
  let from = dir
  for (const step of steps) {
    let d = from
    while (!isFile(join(d, 'node_modules', step, 'package.json'), host)) {
      if (dirname(d) === d) return undefined
      d = dirname(d)
    }
    from = host.realpath(join(d, 'node_modules', step))
  }
  return from
}

export function requireFrom(dir, spec, host) {
  return dir === undefined ? undefined : tryResolve(join(dir, 'package.json'), spec, host, NODE_REQUIRE_CONDITIONS)
}

export const parseModule = (file, host, source = host.readFile(file).toString('utf8')) => getParser().parseSync(file, source, { sourceType: 'unambiguous' }).program

function memberCall(node, object) {
  if (node?.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return undefined
  if (object !== undefined && (node.callee.object.type !== 'Identifier' || node.callee.object.name !== object)) return undefined
  return node.callee.property.name
}

// Read off its source, never run.
function requireResolutions(file, host) {
  const resolved = []
  const source = host.readFile(file).toString('utf8')
  // Parsed only where both words occur, however the call spaces them (`require\n  .resolve(`).
  if (!source.includes('require') || !source.includes('resolve')) return resolved
  walkAst(parseModule(file, host, source), (node) => {
    const spec = memberCall(node, 'require') === 'resolve' ? literalSpec(node.arguments[0]) : null
    const path = spec === null ? null : babelPathCall(node, file, host)
    if (path !== null) resolved.push([spec, path])
  })
  return resolved
}

// The name Babel requires a plugin or preset by, as @babel/core's standardizeName has it.
const BABEL_PREFIX = { plugin: /^(?!@|module:|[^/]+\/|babel-plugin-)/u, preset: /^(?!@|module:|[^/]+\/|babel-preset-)/u }
const BABEL_ORG = { plugin: /^(@babel\/)(?!plugin-|[^/]+\/)/u, preset: /^(@babel\/)(?!preset-|[^/]+\/)/u }
const OTHER_ORG = { plugin: /^(@(?!babel\/)[^/]+\/)(?![^/]*babel-plugin(?:-|\/|$)|[^/]+\/)/u, preset: /^(@(?!babel\/)[^/]+\/)(?![^/]*babel-preset(?:-|\/|$)|[^/]+\/)/u }
const OTHER_ORG_DEFAULT = /^(@(?!babel$)[^/]+)$/u
export const standardizeBabelName = (type, name) => (isAbsolute(name) ? name : name
  .replace(BABEL_PREFIX[type], `babel-${type}-`)
  .replace(BABEL_ORG[type], `$1${type}-`)
  .replace(OTHER_ORG[type], `$1babel-${type}-`)
  .replace(OTHER_ORG_DEFAULT, `$1/babel-${type}`)
  .replace(/^module:/u, ''))

const BABEL_MODULE_STRING = /^module:|babel[-/](?:plugin|preset)/u
const BABEL_CONFIG_NAME = /babel.*config|config.*babel/iu
const isBabelConfigModule = (rel) => BABEL_CONFIG_NAME.test(posix.basename(rel)) || BABEL_CONFIG_NAME.test(splitNodeModulesPath(rel)?.name ?? '')

const BABEL_LISTS = new Map([['plugins', 'plugin'], ['presets', 'preset']])
const METRO_ASSET_LISTS = new Map([['assetExts', 'asset']])
const LIST_METHODS = new Set(['concat', 'filter', 'flat', 'slice'])
const MAX_LIST_DEPTH = 8
function flatDepth(arg) {
  if (arg === undefined) return 1
  if (arg.type === 'Identifier' && arg.name === 'Infinity') return MAX_LIST_DEPTH
  return arg.type === 'Literal' && typeof arg.value === 'number' ? arg.value : 1
}

function staticPath(node, file) {
  if (node?.type === 'Identifier' && node.name === '__dirname') return dirname(file)
  const string = literalSpec(node)
  if (string !== null || node?.type !== 'CallExpression' || memberCall(node, 'require') !== undefined) return string
  const name = node.callee.type === 'Identifier' ? node.callee.name : memberCall(node)
  if (name !== 'resolve' && name !== 'join') return null
  const parts = node.arguments.map((arg) => staticPath(arg, file))
  if (parts.length === 0 || parts.includes(null)) return null
  return name === 'resolve' && parts.some((part) => isAbsolute(part)) ? resolve(...parts) : join(...parts)
}

// As Babel takes a plugin named by path.
function babelPathCall(node, file, host) {
  if (memberCall(node, 'require') !== 'resolve') {
    const path = node?.type === 'CallExpression' ? staticPath(node, file) : null
    return path === null || isAbsolute(path) || path.startsWith('.') ? path : `./${path}`
  }
  const spec = literalSpec(node.arguments[0])
  const option = node.arguments[1]
  const paths = option?.type === 'ObjectExpression'
    ? option.properties.find((property) => property.type === 'Property' && !property.computed && (property.key.name ?? property.key.value) === 'paths')
    : undefined
  const dirs = paths === undefined ? [dirname(file)] : paths.value.type === 'ArrayExpression' ? paths.value.elements.map((element) => staticPath(element, file)) : [null]
  // One only the run knows, or one relative to its cwd: no telling where Node looks.
  if (spec === null || dirs.some((dir) => dir === null || !isAbsolute(dir))) return null
  return dirs.values().map((dir) => tryResolve(join(dir, 'index.js'), spec, host, NODE_REQUIRE_CONDITIONS)).find((found) => found !== undefined) ?? null
}

export function readLists(program, lists, entry) {
  const declarators = []
  walkAst(program, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) declarators.push(node)
  })
  const inits = Map.groupBy(declarators, (node) => node.id.name)
  const seen = new Map()
  // `depth`: array levels above an entry (2: one `.flat()` flattens); one below them is a `[name, options]` pair.
  const read = (node, type, depth) => {
    if (!node || depth > MAX_LIST_DEPTH) return
    const key = `${type}${depth}`
    const keys = upsert(seen, node, () => new Set())
    if (keys.has(key)) return
    keys.add(key)
    if (node.type === 'ArrayExpression') {
      if (depth === 0) return read(node.elements[0], type, 0)
      for (const element of node.elements) {
        if (element?.type === 'SpreadElement') read(element.argument, type, depth)
        else read(element, type, depth - 1)
      }
    } else if (node.type === 'Identifier') {
      for (const { init } of inits.get(node.name) ?? []) read(init, type, depth)
    } else if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
      for (const side of node.type === 'LogicalExpression' ? [node.left, node.right] : [node.consequent, node.alternate]) read(side, type, depth)
    } else if (depth > 0 && LIST_METHODS.has(memberCall(node))) {
      const method = memberCall(node)
      const levels = method === 'flat' ? flatDepth(node.arguments[0]) : 0
      read(node.callee.object, type, Math.min(depth + levels, MAX_LIST_DEPTH))
      if (method === 'concat') for (const arg of node.arguments) read(arg.argument ?? arg, type, arg.type === 'SpreadElement' ? depth + 1 : depth)
    } else {
      entry(type, node)
    }
  }
  const listName = (node) => (node.type === 'Identifier' ? node.name : node.type === 'MemberExpression' && !node.computed ? node.property.name : undefined)
  walkAst(program, (node) => {
    const [name, value] = node.type === 'Property' && !node.computed ? [node.key.name ?? node.key.value, node.value]
      : node.type === 'VariableDeclarator' ? [listName(node.id), node.init]
      : node.type === 'AssignmentExpression' ? [listName(node.left), node.right]
      : []
    if (lists.has(name)) read(value, lists.get(name), 1)
    const method = memberCall(node)
    const type = method && lists.get(listName(node.callee.object))
    if (!type) return
    if (method === 'concat') read(node, type, 1)
    else if (method === 'push' || method === 'unshift') for (const arg of node.arguments) read(arg.argument ?? arg, type, arg.type === 'SpreadElement' ? 1 : 0)
  })
}

export function babelNamedModules(file, host, { anyString = false } = {}) {
  const program = parseModule(file, host)
  const named = new Set()
  readLists(program, BABEL_LISTS, (type, node) => {
    const name = literalSpec(node)
    const path = name ? null : babelPathCall(node, file, host)
    if (name) named.add(standardizeBabelName(type, name))
    else if (path) named.add(path)
  })
  if (anyString) {
    walkAst(program, (node) => {
      const string = literalSpec(node)
      if (string && BABEL_MODULE_STRING.test(string)) named.add(string.replace(/^module:/u, ''))
    })
  }
  return named
}

// Read off the Metro config's source, one it filters out too.
function metroAssetExts(baseDir, host, file) {
  const exts = new Set(METRO_ASSET_EXTS)
  const config = resolve(baseDir, file)
  if (!isFile(config, host)) return exts
  readLists(parseModule(config, host), METRO_ASSET_LISTS, (_, node) => {
    const ext = literalSpec(node)
    if (ext) exts.add(ext)
  })
  return exts
}

// rn.config.json's options, as @preventive/rn's rn-config.js checks them.
const listOf = (valid) => (value) => Array.isArray(value) && value.every(valid)
const EXTENSIONS = [listOf((value) => typeof value === 'string' && /^[^./\\][^/\\]*$/u.test(value)), 'a list of extensions, each without its dot ("riv")']
const isScale = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0) || (typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value) && Number(value) > 0)
const RN_CONFIG_LISTS = {
  metroConfig: [(value) => typeof value === 'boolean' || (typeof value === 'string' && value !== ''), 'true, false or the path of a Metro config'],
  assetExts: EXTENSIONS,
  sourceExts: EXTENSIONS,
  assetResolutions: [listOf(isScale), 'a list of scales ("0.75", or 0.75)'],
}
const PATH_GLOBS = [listOf((value) => typeof value === 'string' && isPathGlob(value)), 'a list of globs of paths from the project root, each a directory\'s files too ("src", "src/**/*.js", "node_modules")']
const isPackageGlob = (value) => typeof value === 'string' && /^(?:@[^/]+\/[^/]+|[^@/.][^/]*)$/u.test(value) && !value.includes('\\') && globRegExp(value) !== null
const PACKAGE_GLOBS = [listOf(isPackageGlob), 'a list of globs of packages\' names ("react-native", "@react-native/*")']
const RESTRICTIONS = { allowedPaths: PATH_GLOBS, disallowedPaths: PATH_GLOBS, allowedModules: PACKAGE_GLOBS, disallowedModules: PACKAGE_GLOBS }
const RN_CONFIG_RESTRICTIONS = { ...RESTRICTIONS, development: RESTRICTIONS, production: RESTRICTIONS }

// Throws where it isn't a JSON object, as rn-bundle refuses to build.
function readRnConfig(baseDir, host) {
  const text = readFileSyncMaybe(baseDir, RN_CONFIG_FILE, 'utf8', host)
  if (text === null) return null
  const config = parseJson(text, `${RN_CONFIG_FILE} is not valid JSON`)
  if (!isPlainObject(config)) throw new Error(`${RN_CONFIG_FILE} is not an object of options`)
  return config
}

function rnOptions(config, options, prefix = '') {
  const taken = {}
  for (const [key, option] of Object.entries(options)) {
    const value = config[key]
    if (value === undefined) continue
    const [valid, what] = Array.isArray(option) ? option : [isPlainObject, 'an object of options']
    if (!valid(value)) throw new Error(`${RN_CONFIG_FILE}: ${prefix}${key} is ${what}, not ${JSON.stringify(value)}`)
    taken[key] = Array.isArray(option) ? value : rnOptions(value, option, `${prefix}${key}.`)
  }
  return taken
}

function metroLists(baseDir, host, config) {
  const rn = config === null ? {} : rnOptions(config, RN_CONFIG_LISTS)
  const metroFile = rn.assetExts !== undefined || rn.metroConfig === false ? null : typeof rn.metroConfig === 'string' ? rn.metroConfig : METRO_CONFIG_FILE
  const assetExts = metroFile === null ? new Set(addedTo(METRO_ASSET_EXTS, rn.assetExts ?? [])) : metroAssetExts(baseDir, host, metroFile)
  const sourceExts = addedTo(METRO_SOURCE_EXTS, rn.sourceExts ?? [])
  // Metro takes a file of an extension in both for an asset, and rn.config.json removes none.
  const both = rn.sourceExts?.find((ext) => assetExts.has(ext)) ?? rn.assetExts?.find((ext) => sourceExts.includes(ext))
  if (both !== undefined) throw new Error(`${RN_CONFIG_FILE}: ${both} is in both assetExts and sourceExts, which Metro takes a file of as an asset`)
  return {
    assetExts,
    sourceExts: sourceExts.filter((ext) => isResolvableExt(`.${ext}`)),
    assetResolutions: addedTo(METRO_ASSET_RESOLUTIONS, (rn.assetResolutions ?? []).map(String)),
    configs: [join(baseDir, RN_CONFIG_FILE), ...(metroFile === null ? [] : [resolve(baseDir, metroFile)])],
  }
}

function refuseRestricted(files, restrict, host) {
  const packageOf = packagesOf({ isFile: (path) => isFile(path, host), readFile: (path) => host.readFile(path) })
  const errors = [...new Set([...files].map((file) => host.realpath(file)).flatMap((file) => restrict(file, packageOf(file))))].toSorted()
  if (errors.length > 0) throw new Error(`stasis bundle: the --metro build takes what ${RN_CONFIG_FILE} forbids:\n${listed(errors)}`)
}

const JSX_FILE_EXTS = new Set(['.jsx', '.tsx'])
// metro-config's default `asyncRequireModulePath`, which Metro adds to a build with an `import()`, and its module system.
const ASYNC_REQUIRE = 'metro-runtime/src/modules/asyncRequire.js'
const MODULE_SYSTEM = 'metro-runtime/src/polyfills/require.js'
// What requires metro-runtime's (metro-config) and lists React Native's polyfills (its Metro config), through what
// brings each in: pnpm links them beside those alone.
const METRO_RUNTIME_VIA = [['metro'], ['@react-native/metro-config', 'metro-config'], ['react-native', '@react-native/community-cli-plugin', 'metro-config']]
const JS_POLYFILLS_VIA = [['@react-native/metro-config'], ['react-native']]

// As Metro requires it: from the project, else from the first package of `vias` installed.
function metroRequire(baseDir, spec, host, vias) {
  for (const via of [[], ...vias]) {
    const file = requireFrom(packageDirAlong(baseDir, via, host), spec, host)
    if (file !== undefined) return file
  }
  return undefined
}

// Kept across a lazy tree's rounds only where `read()` read no package not unpacked yet.
const keptAcross = (label, host, memo) => untouchedMemo(host.touches, memo ? { across: nestedMap(memo, label) } : { cache: false })

// Its reads only probe what files packages hold, reading none of their code; a lazy tree's `host` tells them apart.
const probing = (host, fn) => (host.probing === undefined ? fn() : host.probing(fn))

function metroInsertedFiles(files, { assets, baseDir, babelled, dynamicImports, jsx, resolver, platformResolver, conditions: conds, host, kept }) {
  // Once a directory: it resolves alike from every file of one. Of several specifiers, the first that resolves.
  const resolvedFrom = (list, specs, by = resolver) => {
    const found = new Set()
    for (const from of new Map(list.map((file) => [dirname(file), file])).values()) {
      const url = [specs].flat().values()
        .map((spec) => kept(`${by === resolver ? '' : 'platform\0'}${dirname(from)}\0${spec}`, () => by(from, spec, conds)?.url))
        .find((resolved) => resolved !== undefined)
      if (url !== undefined) found.add(fileURLToPath(url))
    }
    return found
  }
  const inserted = new Set()
  if (babelled) {
    // Every helper of each @babel/runtime a file finds: which ones Babel adds hangs on the syntax.
    const helpersDirs = new Set([...resolvedFrom(files, '@babel/runtime/helpers/interopRequireDefault')].map((probe) => dirname(probe)))
    for (const dir of helpersDirs) {
      for (const ent of host.readdir(dir)) if (ent.isFile() && ent.name.endsWith('.js')) inserted.add(join(dir, ent.name))
    }
    const moduleSystem = metroRequire(baseDir, MODULE_SYSTEM, host, METRO_RUNTIME_VIA)
    if (moduleSystem !== undefined) inserted.add(moduleSystem)
    const polyfills = metroRequire(baseDir, '@react-native/js-polyfills', host, JS_POLYFILLS_VIA)
    if (polyfills !== undefined) for (const [, file] of requireResolutions(polyfills, host)) inserted.add(file)
  }
  if (dynamicImports) {
    const file = metroRequire(baseDir, ASYNC_REQUIRE, host, METRO_RUNTIME_VIA)
    if (file !== undefined) inserted.add(file)
  }
  for (const runtime of resolvedFrom(jsx ? files : files.filter((file) => JSX_FILE_EXTS.has(extname(file))), 'react/jsx-runtime')) inserted.add(runtime)
  // Metro's module of an asset requires it past Babel, so with no alias of its: react-native 0.87's where it resolves.
  for (const registry of resolvedFrom(assets, ASSET_REGISTRIES, platformResolver)) inserted.add(registry)
  return inserted
}

async function buildResolvedJsBundle({ cwd = process.cwd(), env = process.env, entries, mainFields, platforms, conditions = [], metro, metroResolver, babel, babelAliases: aliasesFile, jsx = false, flow = false, typescript: typescriptGiven = false, tsconfig, scope, resources, define, packageJSON = false, host = diskHost, memo, generated, policy = null }) {
  const baseDir = resolve(cwd)
  const absEntries = entries.map((e) => resolve(baseDir, e))
  const normalized = normalizeEntries(entries, cwd)

  // An entry comes as spelled, a resolved file by its real path; realpathed lazily, so a missing cwd is the scan's.
  let realRoot
  const fromRoot = memo ? nestedMap(memo, 'paths from the root') : new Map()
  const relWithin = (abs) => upsert(fromRoot, abs, () => {
    let rel = toPosix(relative(baseDir, abs))
    if (relativeEscapes(rel)) {
      realRoot ??= host.realpath(baseDir)
      rel = toPosix(relative(realRoot, abs))
    }
    return relativeEscapes(rel) ? null : rel
  })
  const pathsOf = memo ? nestedMap(memo, 'file paths') : new Map()
  const pathOf = (url) => upsert(pathsOf, url, () => fileURLToPath(url))
  const toRel = (abs) => {
    const rel = relWithin(abs)
    if (rel === null) throw new Error(`Bundle would reach a file outside the project root: ${abs}`)
    return rel
  }

  const scanConditions = cleanConditions(conditions)
  const { resources: resourceSet, packageJSON: withManifests } = fieldBuildOptions('buildResolvedJsBundle', { cwd, scope, resources, packageJSON, host })
  const policies = [parsePolicy(CONFIG_FILE, readConfigFile('buildResolvedJsBundle', baseDir, host)), policy]
  const excludes = moduleExcluder(policies, baseDir, host)

  const reached = new Set()
  const resourceRels = new Set()
  const formatsByRel = new Map()
  const reach = (abs, resource, format) => {
    const rel = toRel(abs)
    reached.add(abs)
    if (resource) resourceRels.add(rel)
    else formatsByRel.set(rel, format)
    return rel
  }
  const edges = new Map()
  const redirects = new Map()
  let usesEmpty = false
  // What an excluded dependency holds is missing here too, as where it isn't installed.
  const present = (file) => excludes?.(file) === undefined
  const metroEmpty = metro && present(join(baseDir, METRO_EMPTY_MODULE)) ? metroEmptyModule(baseDir, host) : null
  const emptyTarget = metroEmpty === null ? EMPTY_MODULE_PATH : toRel(metroEmpty)

  const fileAliases = aliasesFile === undefined ? null : createAliases(readAliasesFile(baseDir, aliasesFile, host), baseDir)
  // Metro runs the build through Babel, which adds its helpers to each file.
  const babelled = babel || fileAliases !== null
  const leftOutEdges = []
  const rnConfig = metro ? readRnConfig(baseDir, host) : null
  const { assetExts, sourceExts, assetResolutions, configs: listConfigs } = metro ? metroLists(baseDir, host, rnConfig) : {}
  // A --metro bundle builds as a release build does, so production's restrictions apply, not development's.
  const restrict = rnConfig === null ? null : restrictionsOf(rnOptions(rnConfig, RN_CONFIG_RESTRICTIONS), host.realpath(baseDir), false)
  const metroTaken = new Set()
  // --babel: resolved as babel-plugin-module-resolver rewrites it, as Metro does; keyed as the source spells it.
  const aliasesOf = memoized((platform) => (babel ? createBabelAliases({ projectDir: baseDir, platform }) : fileAliases))
  const keepsTypeImportsOf = memoized((platform) => (babel ? createBabelTypeImportsKept({ projectDir: baseDir, platform }) : null))
  const aliasedFor = (platform, resolveFn) => {
    const aliases = aliasesOf(platform)
    if (!aliases || !resolveFn) return resolveFn
    const spelled = (file, spec) => aliases(file, spec) ?? spec
    return Object.assign((file, spec, conds) => resolveFn(file, spelled(file, spec), conds), resolveFn.missTargets && { missTargets: (file, spec, conds) => resolveFn.missTargets(file, spelled(file, spec), conds) })
  }
  const fieldFor = (platform, ts, paths, label) => fieldResolverFor(platform, { mainFields, metro, assetExts, sourceExts, assetResolutions, conditions: scanConditions, typescript: ts, typescriptPaths: paths, host, kept: memo && label ? nestedMap(memo, `${label} ${platform ?? '*'}`) : undefined })
  // --metro: built through Babel, which erases an import listing types alone (Scan's `babel`); Metro drops no suffix.
  const scanOptionsOf = (platform, extras, resolver, typescriptResolve) => ({ conditions: extras, resolve: aliasedFor(platform, resolver), typescriptResolve: aliasedFor(platform, typescriptResolve), references: !metro, jsx, flow, define, babel: metro, keepsTypeImports: keepsTypeImportsOf(platform), suffixes: !metro, host })
  // Not under --metro-resolver, which has no tsc mapping.
  const { typescript, typescriptPaths } = typescriptOf(typescriptGiven, absEntries, !metroResolver && ((paths) => platforms.map((platform) => {
    const { extras, resolver } = fieldFor(platform, false, paths)
    return { ...scanOptionsOf(platform, extras, resolver, fieldFor(platform, true, paths).resolver), excludes }
  })), { baseDir, tsconfig, host, env })
  // A non-asset resource reaches Metro only as a transform's input (`require('./messages.po')`): no edge, nor registry.
  const isTransformInput = (abs, info) => metro && info?.resource === true && !isAssetFile(abs, assetExts)
  // A round that asked for a package already is void: it reads on, but reports and refuses nothing.
  const voided = () => Boolean(memo) && host.touches() > 0
  const scanWithin = (roots, options, label) => {
    const scanned = scan(roots, { ...options, excludes, memo: memo ? nestedMap(memo, label) : null })
    const { scanner, leftOut } = withinRoot(scanned, (url) => relWithin(pathOf(url)) !== null, (url) => toRel(pathOf(url)))
    if (!voided()) reportScanIssues(scanner, leftOut, { baseDir, generated, policies, label, root: ' at .' })
    return { scanner, leftOut }
  }
  for (const platform of platforms) {
    const field = fieldFor(platform, typescript, typescriptPaths, 'resolutions')
    const { extras } = field
    // The project's own metro-resolver derives every condition but the extra `react-native` itself.
    const resolver = metroResolver
      ? createMetroResolver({ projectDir: baseDir, platform, sourceExts, mainFields, conditionNames: ['react-native'], assetExts, assetResolutions, host })
      : field.resolver
    // Without --typescript, the file a miss would land on under it: a hint in the unresolved report, never an edge.
    const typescriptResolve = typescript || metroResolver ? null : fieldFor(platform, true, typescriptPaths, 'typescript resolutions').resolver
    const scanOptions = { ...scanOptionsOf(platform, extras, resolver, typescriptResolve), resources: resourceSet, missTargets: generated !== undefined }
    // '*' is a private placeholder for the single mainFields pass; it never unflattens.
    const platformKey = platform ?? '*'
    const absorb = (roots) => {
      const { scanner, leftOut } = scanWithin(roots, scanOptions, platform ?? 'mainFields')
      leftOutEdges.push(...leftOut)
      redirectsOf(scanner.files, redirects)
      for (const [url, info] of scanner.files) {
        const abs = pathOf(url)
        // Under --metro a code file has the format Metro builds it in, as the Metro plugin records it.
        const rel = reach(abs, info.resource, metro ? metroFormat(abs) ?? info.format : info.format)
        if (restrict !== null && !isTransformInput(abs, info)) metroTaken.add(abs)
        for (const e of info.edges) {
          // A URL's file is carried, but no import resolves to it.
          if (e.builtin || e.dynamic || e.kind === URL_KIND) continue
          let target
          if (e.empty) { usesEmpty = true; target = emptyTarget }
          else if (e.child) target = toRel(pathOf(e.child))
          else continue // unresolved: reportScanIssues warned or threw
          // A transform's input is no dependency of Metro's: the import is gone before Metro sees it.
          if (e.child && isTransformInput(pathOf(e.child), scanner.files.get(e.child))) continue
          nestedMap(nestedMap(edges, rel), e.spec).set(platformKey, target)
        }
      }
      return scanner
    }
    const scanner = staged('scan', () => absorb(absEntries))
    // One above the root passed over, as the Metro plugin does.
    if (metro) {
      const metroAt = performance.now()
      const code = [...scanner.files].filter(([, info]) => !info.resource && info.format !== 'css' && info.format !== 'mdx').map(([url]) => pathOf(url))
      const assets = [...scanner.files].filter(([url, info]) => info.resource && !isTransformInput(pathOf(url), info)).map(([url]) => pathOf(url))
      // As a require(): Babel's CommonJS transform makes one of each it adds, as Metro writes its own.
      const required = new Set(['require', 'default', ...extras])
      // Each asset's other scales (`logo@2x.png`), which Metro reads to build its module: no import names one.
      const scales = assets.flatMap((file) => metroAssetFiles(file, platform, host)).filter((file) => relWithin(host.realpath(file)) !== null)
      const dynamicImports = scanner.files.values().some((info) => !info.resource && info.edges.some((e) => e.kind === 'dynamic-import'))
      const kept = keptAcross(`Metro's additions ${platformKey}`, host, memo)
      const added = [...new Set([...metroInsertedFiles(code, { assets, baseDir, babelled, dynamicImports, jsx, resolver: aliasedFor(platform, resolver), platformResolver: resolver, conditions: required, host, kept }), ...scales])]
        .filter((file) => !scanner.files.has(pathToFileURL(file).toString()) && relWithin(file) !== null && present(file))
      stageTimes.metro += performance.now() - metroAt
      if (added.length > 0) staged('scan', () => absorb(added))
    }
  }

  // Collapsed, an edge one platform resolves in the root and another leaves out would serve the one the other's file.
  const [split] = voided() ? [] : leftOutEdges.filter((e) => edges.get(toRel(pathOf(e.parentURL)))?.has(e.spec))
  if (split !== undefined) {
    throw new Error(
      `${split.spec} from ${displayPath(split.parentURL, baseDir)} resolves within the project root in one context and outside it, ` +
      `at ${relative(baseDir, fileURLToPath(split.outsideURL))}, in another`
    )
  }
  if (restrict !== null && !voided()) refuseRestricted(usesEmpty && metroEmpty !== null ? [...metroTaken, metroEmpty] : metroTaken, restrict, host)
  if (!voided()) for (const { file, resource, format } of packageReads([...reached], { host, baseDir, within: (path) => relWithin(path) !== null, excludes })) reach(file, resource, format)

  // Node's configs and toolchain: edges keyed by Node's conditions, as the Metro plugin's run records them.
  const keyedResolutions = new Map()
  const keyedFrom = (key, parent) => nestedMap(nestedMap(keyedResolutions, key), parent)
  // What Node scans of them: where it resolves an import of one apart from Metro, or misses it, Metro's is kept apart.
  const configScanned = new Set()
  const configReached = new Set()
  const configOnly = new Set()
  const configsAt = performance.now()
  if (metro) {
    const rootConfigs = [...METRO_CONFIG_FILES, ...(babelled ? [BABEL_CONFIG_FILE] : [])].map((rel) => join(baseDir, rel))
    const configs = [...new Set([...rootConfigs, ...listConfigs.filter((abs) => relWithin(abs) !== null)])].filter((abs) => isFile(abs, host))
    const toolchainFile = ({ name, file, via }) => {
      for (let i = 0; i <= via.length; i++) {
        const chain = via.slice(i)
        if (file !== undefined) {
          const dir = packageDirAlong(baseDir, [...chain, name], host)
          if (dir !== undefined && isFile(join(dir, file), host)) return join(dir, file)
          continue
        }
        const found = requireFrom(packageDirAlong(baseDir, chain, host), name, host)
        if (found !== undefined) return found
      }
      return undefined
    }
    for (const entry of [...METRO_TOOLCHAIN, ...(babelled ? BABEL_TOOLCHAIN : [])]) {
      const file = toolchainFile(entry)
      if (file !== undefined && relWithin(file) !== null) configs.push(file)
    }
    // React Native's CLI requires each package's react-native.config.js.
    for (const dir of probing(host, () => linkedPackages(baseDir, host))) {
      const file = join(dir, 'react-native.config.js')
      if (!probing(host, () => isFile(file, host))) continue
      const real = host.realpath(file)
      if (relWithin(real) !== null) configs.push(real)
    }
    const traceNode = (roots) => {
      // Nor `require.resolve()` here: the toolchain names files Metro bundles by it (InitializeCore, the polyfills), Flow
      // Node can't load. What it names Node loads, the toolchain lists and the Babel walk below take.
      const { scanner } = scanWithin(roots, { resources: resourceSet, host, references: false }, 'configs and toolchain')
      redirectsOf(scanner.files, redirects)
      for (const [url, info] of scanner.files) {
        const abs = pathOf(url)
        if (!reached.has(abs)) configOnly.add(toRel(abs))
        configReached.add(reach(abs, info.resource, info.format))
        if (!info.resource) configScanned.add(toRel(abs))
      }
      for (const [key, byParent] of scanner.imports) {
        for (const [parentURL, specs] of byParent) {
          const keyed = keyedFrom(key, toRel(pathOf(parentURL)))
          for (const [spec, childURL] of specs) keyed.set(spec, toRel(pathOf(childURL)))
        }
      }
      return scanner
    }
    const roots = configs.filter(present)
    const traced = roots.length > 0 ? traceNode(roots) : null
    const transformers = [...(traced?.files.keys() ?? [])].map((url) => pathOf(url))
      .filter((file) => basename(file) === 'metro.js' && basename(dirname(file)) === 'src' &&
        readJson(join(dirname(dirname(file)), 'package.json'), host)?.name === '@exodus/stasis-plugins')
      .flatMap((file) => STASIS_METRO_TRANSFORMERS.map((name) => join(dirname(file), name)))
      .filter((file) => isFile(file, host) && relWithin(file) !== null && !traced.files.has(pathToFileURL(file).toString()))
    if (transformers.length > 0) traceNode(transformers)
    // What Babel loads: the plugins and presets the config's modules name, and what `require.resolve('x')` names.
    const babelConfig = pathToFileURL(join(baseDir, BABEL_CONFIG_FILE)).toString()
    const resolutionsOf = keptAcross('require.resolve', host, memo)
    const namedOf = keptAcross('babel names', host, memo)
    if (traced?.files.has(babelConfig)) {
      const files = new Map(traced.files)
      const visited = new Set()
      const resolveNamed = (name, from) => {
        const pathLike = name.startsWith('.') || isAbsolute(name) || name.startsWith('node_modules/')
        for (const dir of [baseDir, dirname(from)]) {
          const file = requireFrom(dir, pathLike ? resolve(dir, name) : name, host)
          if (file !== undefined) return file
        }
        return undefined
      }
      for (let frontier = [babelConfig]; frontier.length > 0;) {
        const named = new Set()
        for (let i = 0; i < frontier.length; i++) {
          const url = frontier[i]
          const info = files.get(url)
          if (visited.has(url) || info === undefined) continue
          visited.add(url)
          for (const e of info.edges) if (e.child) frontier.push(e.child)
          const file = pathOf(url)
          const rel = toRel(file)
          if (info.resource || !JS_EXTENSIONS.has(extname(file))) continue
          for (const [spec, target] of resolutionsOf(file, () => requireResolutions(file, host))) {
            if (!JS_EXTENSIONS.has(extname(target)) || relWithin(target) === null || !present(target)) continue
            named.add(target)
            // A specifier keeps the first edge recorded, as a run records a resolution only where no edge is.
            const keyed = keyedFrom(REQUIRE_KEY, rel)
            if (!keyed.has(spec)) keyed.set(spec, toRel(target))
          }
          const configModule = isBabelConfigModule(rel)
          if (!configModule && splitNodeModulesPath(rel)) continue
          for (const name of namedOf(`${configModule}\0${file}`, () => babelNamedModules(file, host, { anyString: configModule }))) {
            const found = resolveNamed(name, file)
            if (found !== undefined && JS_EXTENSIONS.has(extname(found)) && relWithin(found) !== null && present(found)) named.add(found)
          }
        }
        const fresh = [...named].filter((file) => !files.has(pathToFileURL(file).toString()))
        if (fresh.length > 0) for (const [url, info] of traceNode(fresh).files) files.set(url, info)
        frontier = [...named].map((file) => pathToFileURL(file).toString())
      }
    }
    // As the Metro plugin carries and tags them for every build.
    for (const specifier of AUTO_INCLUDES) {
      const file = requireFrom(baseDir, specifier, host)
      if (file === undefined || reached.has(file) || relWithin(file) === null || !present(file)) continue
      const format = classifyFormat(file, { content: host.readFile(file) })
      const rel = reach(file, format === undefined, format ?? undefined)
      configReached.add(rel)
      configOnly.add(rel)
    }
  }

  stageTimes.configs += performance.now() - configsAt
  if (voided()) throw new Error('buildResolvedJsBundle: this round reads a package not unpacked yet')
  const carryingAt = performance.now()

  const sources = new Map()
  const put = (rel, content, format) => {
    sources.set(rel, content)
    formatsByRel.set(rel, format)
  }
  const putResource = (rel, buf) => (isUtf8(buf) ? put(rel, buf.toString('utf8'), 'resource') : put(rel, buf.toString('base64'), 'resource:base64'))
  const putCode = (rel, buf, format, what = 'JS bundle source') => put(rel, utf8Of(what)(buf, rel), format)
  const realBase = host.realpath(baseDir)
  if (usesEmpty && metroEmpty !== null) {
    reached.add(metroEmpty)
    if (formatsByRel.get(toRel(metroEmpty)) === undefined) formatsByRel.set(toRel(metroEmpty), metroFormat(metroEmpty))
  }
  for (const abs of reached) {
    const rel = toRel(abs)
    // Security: an entry is taken as spelled (and --metro-resolver keeps a path it can't realpath), so a
    // symlink escaping the root would slip past toRel's textual check: realpath and fail closed.
    assertRealPathWithinBase(realBase, baseDir, rel, host)
    const buf = host.readFile(abs)
    if (resourceRels.has(rel)) putResource(rel, buf)
    else putCode(rel, buf, formatsByRel.get(rel))
  }
  if (usesEmpty && metroEmpty === null) {
    if (formatsByRel.has(EMPTY_MODULE_PATH)) {
      throw new Error(`Bundle needs the reserved empty-module path ${EMPTY_MODULE_PATH}, but the project has a real file there`)
    }
    put(EMPTY_MODULE_PATH, '', metro ? metroFormat(EMPTY_MODULE_PATH) : 'commonjs')
  }

  const packageOf = packageLookup(baseDir, { host })

  // --metro also carries the native build inputs of each native package the app links, as the Metro plugin does.
  if (metro) {
    const pkgDirs = new Map()
    // A package reached only for an asset, or only by the configs Node runs at build time, is no linked native one.
    const isCode = (rel) => !resourceRels.has(rel)
    for (const abs of reached) {
      const rel = toRel(abs)
      const nm = isCode(rel) && !configOnly.has(rel) && splitNodeModulesPath(rel)
      if (nm) pkgDirs.set(nm.dir, nm.name)
    }
    // A workspace package linked into a node_modules its importer looks in is a dependency, reached by its real path.
    const linkedFrom = memoized((dir) => {
      const parent = dirname(dir)
      const links = new Set(parent === dir ? [] : linkedFrom(parent))
      const link = (abs) => {
        try {
          const rel = toRel(host.realpath(abs))
          if (!splitNodeModulesPath(rel)) links.add(rel)
        } catch { /* a dangling link, or one out of the root, whose files the scan pass refused already */ }
      }
      // As locatePackage: a directory named node_modules holds no node_modules of its own to look in.
      if (basename(dir) !== 'node_modules') {
        const nodeModules = join(dir, 'node_modules')
        for (const ent of listing(nodeModules, host)) {
          const abs = join(nodeModules, ent.name)
          if (ent.name.startsWith('@')) {
            // A whole scope may be linked, every package in it reached through the link.
            for (const scoped of listing(abs, host)) if (ent.isSymbolicLink() || scoped.isSymbolicLink()) link(join(abs, scoped.name))
          } else if (ent.isSymbolicLink()) {
            link(abs)
          }
        }
      }
      return links
    })
    for (const [parent, bySpec] of edges) {
      for (const byPlatform of bySpec.values()) {
        for (const target of byPlatform.values()) {
          if (!isCode(target) || splitNodeModulesPath(target)) continue
          const links = linkedFrom(dirname(join(baseDir, parent)))
          // The nearest linked root: the target may lie below a manifest of its own (a named dist/package.json).
          let root = posix.dirname(target)
          while (root !== '.' && !links.has(root)) root = posix.dirname(root)
          if (root === '.' || parent.startsWith(`${root}/`) || pkgDirs.has(root)) continue
          pkgDirs.set(root, readPackageJson(baseDir, `${root}/package.json`, { host })?.name)
        }
      }
    }
    // And those React Native links whether JS imports them or not, but one above the root, as the plugin does.
    for (const dir of probing(host, () => linkedNativePackages(baseDir, host))) {
      const rel = relWithin(host.realpath(dir))
      if (rel !== null && !pkgDirs.has(rel)) pkgDirs.set(rel, readPackageJson(baseDir, `${rel}/package.json`, { host })?.name)
    }
    // A file read only once its real path is held to the root.
    const nativeFs = {
      readdir: (abs) => host.readdir(abs),
      stat: (abs) => host.stat(abs),
      readFile(abs) {
        assertRealPathWithinBase(realBase, baseDir, toRel(abs), host)
        return host.readFile(abs)
      },
    }
    for (const [pkgDir, name] of [...pkgDirs].toSorted(([a], [b]) => compareText(a, b))) {
      const pkgAbs = join(baseDir, pkgDir)
      // react-native core isn't a Pod (config reports it via reactNativePath), but its native source is walked too.
      const isRnCore = name === 'react-native'
      if (!isRnCore && !probing(host, () => looksNative(pkgAbs, nativeFs))) continue
      for (const { file, source, action, format } of nativeInputs(pkgAbs, nativeFs, { resources: resourceSet, skip: (abs) => sources.has(toRel(abs)) })) {
        if (action === 'code') putCode(toRel(file), source, format, 'native source')
        else putResource(toRel(file), source)
      }
      // RN core's `.js` build scripts, never in the graph, which the podspec runs at pod-install.
      if (isRnCore) {
        for (const file of RN_CORE_INCLUDE_FILES) {
          const abs = join(pkgAbs, file)
          if (host.stat(abs) === null || sources.has(toRel(abs))) continue
          putCode(toRel(abs), nativeFs.readFile(abs), packageType(abs, host) === 'module' ? 'module' : 'commonjs', 'native source')
        }
      }
    }
  }

  // And the nearer `{"type":"module"}` marker of a reached file, which Metro's resolver reads, and the manifest of a
  // directory a request names, as the State path does.
  if (withManifests) {
    const exists = memoized((rel) => packageJSONStat(host, join(baseDir, rel))?.isFile() ?? false)
    const manifests = new Map()
    for (const abs of reached) {
      const rel = toRel(abs)
      const pkgDir = packageOf(rel)?.pkgDir ?? (splitNodeModulesPath(rel) ? undefined : '.')
      if (pkgDir === undefined) continue
      for (const manifest of [moduleFileKey(pkgDir, 'package.json'), scopeManifestOf(rel, pkgDir, exists)]) {
        if (manifest !== undefined) upsert(manifests, manifest, () => []).push(rel)
      }
    }
    for (const [url, picked] of redirects) {
      const rel = relWithin(pathOf(url))
      if (rel !== null) upsert(manifests, rel, () => []).push(...picked.map((child) => toRel(pathOf(child))))
    }
    for (const [rel, of] of manifests) {
      if (sources.has(rel)) continue
      const buf = readModuleManifest({ baseDir, realBase, rel, host })
      if (!buf) continue
      put(rel, buf.toString('utf8'), 'json')
      // Attributed as the files it serves are, as State#includePackageJson attributes one.
      if (of.some((file) => configReached.has(file))) configReached.add(rel)
      if (of.every((file) => configOnly.has(file))) configOnly.add(rel)
    }
  }

  const collapsed = (byPlatform) => {
    const distinct = new Set(byPlatform.values())
    return distinct.size === 1 ? [...distinct][0] : new Map([...byPlatform].toSorted((a, b) => (a[0] < b[0] ? -1 : 1)))
  }
  const resolutions = new Map([...edges].map(([parent, bySpec]) => [parent, new Map([...bySpec].map(([spec, to]) => [spec, collapsed(to)]))]))
  // Where Node, for the project's configs, resolves an import Metro resolves for the app apart, or misses it, Metro's
  // goes under its own key: under `*`, Node's lookups would fall back to it.
  if (metro) {
    const { conditions: metroConditions, mainFields: metroFields } = bundlerLookupOf({ metro })
    const metroKey = bundlerKey(metroConditions, metroFields)
    const nodeKeyed = [...keyedResolutions.values()]
    for (const [parent, specs] of resolutions) {
      if (!configScanned.has(parent)) continue
      for (const [spec, target] of specs) {
        const nodes = nodeKeyed.map((byParent) => byParent.get(parent)?.get(spec)).filter((node) => node !== undefined)
        if (nodes.length > 0 && nodes.every((node) => importTargetsEqual(node, target))) continue
        specs.delete(spec)
        keyedFrom(metroKey, parent).set(spec, target)
      }
      if (specs.size === 0) resolutions.delete(parent)
    }
  }

  const project = projectIdentity(baseDir, host)
  const assembled = codeBundle({
    baseDir, entries: normalized, sources, resolutions, keyedResolutions, formats: formatsByRel, workspaceName: project.name,
    workspaceVersion: project.version, conditionKey: '*', host, packageOf, consumer: metro ? 'bundle:metro' : 'bundle',
    consumerFiles: [...sources.keys()].filter((rel) => !configOnly.has(rel)),
  })
  // What the configs reach is the Metro build's, not the app's: `bundle:metro:build`.
  const bundle = configReached.size === 0 ? assembled : assembled.withReason('bundle:metro:build', [...configReached])
  stageTimes.carrying += performance.now() - carryingAt
  return { bundle, lockfile: deferredLockfile(bundle), stateBuilt: false, root: baseDir }
}

function classifyEntries(name, { cwd = process.cwd(), entries, mappingFile, manifests, scope, lockfile, conditions, mainFields, platforms, metro, vite, metroResolver, babel, babelAliases, jsx, flow, typescript, tsconfig, resources, define, packageJSON, next, cargo, cargoFeatures, cargoNoDefaultFeatures, cargoAllFeatures, cargoWorkspace, cargoTarget, cargoManifests, host = diskHost, fetched, partial = false }) {
  if (!nonEmpty(entries)) throw new Error(`${name}: at least one entry file is required`)
  const dirError = directoryEntryError(entries, cwd, host, { fetched })
  if (dirError !== null) throw new Error(`${name}: ${dirError}`)
  const kind = Object.keys(KINDS).find((key) => entries.every((e) => KINDS[key].is(e, cwd, host)))
  if (kind === undefined) {
    throw new Error(`${name}: entries must all be .sol, all be .php, all be .js/.cjs/.mjs/.ts/.cts/.mts/.jsx/.tsx/.css, all be .sh/.bash, all be .rs, or all be .teal (no mixing)`)
  }
  // `define` parsed (checked) whatever the kind.
  const on = {
    mapping: mappingFile, manifests, cargo, 'cargo-features': nonEmpty(cargoFeatures), 'cargo-no-default-features': cargoNoDefaultFeatures,
    'cargo-all-features': cargoAllFeatures, 'cargo-workspace': cargoWorkspace, 'cargo-target': cargoTarget, 'cargo-manifests': cargoManifests, scope: scope !== undefined,
    lockfile: lockfile !== undefined, conditions: nonEmpty(conditions), flow, typescript, mainFields: mainFields !== undefined,
    metro: metro || nonEmpty(platforms), vite, jsx, 'package-json': packageJSON, next, resources: nonEmpty(resources), define: parseDefine(name, define).size > 0,
  }
  for (const [only, what, flags] of LANGUAGE_FLAGS) {
    const flag = only.includes(kind) ? undefined : flags.find((one) => on[one])
    if (flag !== undefined) throw new Error(`${name}: --${flag} is only valid for ${what} bundles`)
  }
  // Checked here too, so a typo surfaces with the command name rather than deep in the scan.
  if (nonEmpty(resources)) parseResourcesOption(name, resources)
  checkCombinations(`${name}: `, { metro, vite, conditions, mainFields, platforms, metroResolver, babel, babelAliases, typescript, tsconfig, next, scope }, partial)
  if (babelAliases !== undefined && (typeof babelAliases !== 'string' || babelAliases === '')) throw new TypeError(`${name}: babelAliases must be a path to a JSON file`)
  // A platform name becomes an edge key, which Bundle/Lockfile parse refuse with a '/', and '*' is reserved.
  for (const p of metro && Array.isArray(platforms) ? platforms : []) {
    if (typeof p !== 'string' || p.length === 0 || p === '*' || p.includes('/')) {
      throw new Error(`${name}: invalid platform '${p}' (a platform name can't be empty, contain '/', or be '*')`)
    }
  }
  // Refused before anything is built (or fetched).
  if (mainFields !== undefined || metro || vite) fieldBuildOptions(name, { cwd, scope, resources, vite, host })
  return kind
}

// --vite as the conditions and mainFields it names, which every step after classifyEntries takes, its record included.
export const viteResolved = ({ vite, ...options }) => {
  if (!vite) return options
  const { conditions, mainFields } = viteResolutionOf(developing(options.define))
  return { ...options, conditions: [...new Set([...conditions, ...options.conditions ?? []])], mainFields }
}

const scannedDefine = ({ metro, define }) => (metro ? { ...METRO_RELEASE_DEFINE, ...define } : define)

// By the legacy-field resolver with `mainFields` or `metro`, whose per-platform edges a State can't hold.
async function buildJs(options) {
  const { metro, mainFields } = options
  if (metro) options = { ...options, mainFields: METRO_MAIN_FIELDS, jsx: true, flow: true, define: scannedDefine(options) }
  if (metro || mainFields !== undefined) return buildResolvedJsBundle({ ...options, platforms: metro ? options.platforms : [null] })
  const state = await buildJsBundle(options)
  const bundle = state.sourceBundle
  // The `bundle` consumer, unless `extra` added files: then the State attributes each, to `bundle` or `extra`.
  return { bundle: bundle.reason === undefined ? bundle.withReason('bundle') : bundle, lockfile: () => state.lockfile, stateBuilt: true, root: state.root }
}

// `bundle`'s lockfile, built on the first call, so a file is hashed only once it is wanted. Its records are
// taken now: one the bundle replaces after (a commit pinned onto a module) is not the lockfile's.
function deferredLockfile(bundle) {
  const { config, entries, entryOptions, imports, formats, executable } = bundle
  const now = { config, entries, entryOptions, modules: new Map(bundle.modules), imports, formats, executable }
  let lockfile
  return () => (lockfile ??= Lockfile.fromBundle(now, (file, content) => bundledIntegrity(content, formats.get(file))))
}

// A Solidity or Rust build's lockfile, of its bundle, where one is asked for. It is written, never held to one there.
const lockedOf = (built, locks) => (locks && built.lockfile === undefined ? { ...built, lockfile: deferredLockfile(built.bundle) } : built)

// For a build without a State; packed as `stasis add` packs them.
function withExtra(built, cwd, { outputs = [], resources, host = diskHost, name = 'bundle' }) {
  const config = readConfigFile(name, cwd, host)
  const patterns = parseExtraOption(CONFIG_FILE, config?.extra)
  if (patterns.length === 0) return built
  // The union of `builds` may be State-built in node_modules scope, which the full-scope files can't join.
  if (built.bundle.config.scope !== 'full') throw new Error(`${name}: ${CONFIG_FILE}'s extra can't be added to a ${built.bundle.config.scope}-scope bundle of its entries`)
  const baseDir = resolve(cwd)
  const written = new Set(outputs.map((file) => toPosix(relative(baseDir, file))))
  const allowlist = resources === undefined ? parseResourcesOption(CONFIG_FILE, config.resources) : parseResourcesOption('--resources', resources)
  const named = expandExtra(baseDir, patterns, written, host, moduleExcluder([parsePolicy(CONFIG_FILE, config)], baseDir, host)).files
  if (named.size === 0) return built
  // Bundle#sources builds its Map afresh on each read.
  const bundled = built.bundle.sources
  const carried = [...named.keys()].filter((rel) => bundled.has(rel))
  const files = new Map([...named].filter(([rel]) => !bundled.has(rel)))
  let { bundle } = built
  let extraLock
  if (files.size > 0) {
    const { codeFiles, resourceFiles } = validateFiles({ baseDir, realBase: host.realpath(baseDir), files, resources: allowlist, label: 'extra', host })
    const project = projectIdentity(baseDir, host)
    const extra = assembleBundle(baseDir, new Map([...codeFiles, ...resourceFiles]), project.name, project.version, undefined, { reason: 'extra', buckets: bundle.modules, host })
    extraLock = deferredLockfile(extra)
    // The files are the build's own, so its `repo`, which a merge with a side lacking one would drop.
    extra.repo = bundle.repo
    bundle = bundle.merge(extra)
  }
  if (carried.length > 0) bundle = bundle.withReason('extra', carried)
  const { lockfile } = built
  return { ...built, bundle, ...(lockfile && extraLock && { lockfile: () => lockfile().merge(extraLock()) }) }
}

// Not yet pinned. `locks`: a lockfile is asked for, which only a JS build has otherwise.
async function buildOfKind(kind, { name, cwd, outputsAt = () => [], extra = true, locks = false, ...options }) {
  const withExtraOf = (built, resources) => (extra ? withExtra(built, cwd, { outputs: outputsAt(resolve(cwd)), resources }) : built)
  if (kind !== 'js') return withExtraOf(lockedOf({ bundle: await KINDS[kind].build({ ...options, cwd }), root: resolve(cwd) }, locks))
  const built = await buildJs({ ...options, cwd, entries: withNextEntries(name, options.entries, cwd, { define: scannedDefine(options), next: options.next }), extra, outputsAt })
  return built.stateBuilt ? built : withExtraOf(built, options.resources)
}

// An entry's `reason` (stasis.config.json's): its graph's consumer, `bundle` or `bundle:metro`, as `bundle:build` or
// `bundle:metro:tool`. What its build pulls in of its own (`bundle:metro:build`, `bundle:next:build`) and `extra` keep
// theirs, so `"reason": "build"` puts a --metro build's all under `bundle:metro:build`. A `metroTool` (React Native's
// CLI beside a `metro: true` entry) is Metro's.
const OWN_CONSUMERS = new Set(['bundle', 'bundle:metro'])
function withEntryReason(built, reason, metroTool = false) {
  const { bundle } = built
  if (reason === undefined || bundle.reason === undefined) return built
  const named = (consumer) => (OWN_CONSUMERS.has(consumer) ? `${metroTool ? 'bundle:metro' : consumer}:${reason}` : consumer)
  return { ...built, bundle: reattributed(bundle, Object.entries(bundle.reason).map(([consumer, files]) => [named(consumer), files])) }
}

function archiveAccounts(modules, root) {
  let soldeer, composer
  const told = {
    soldeer: (dir) => (soldeer ??= soldeerLocks(root, solidityOwnership(root), diskHost)).get(dir.slice('dependencies/'.length)),
    composer: (dir) => (composer ??= loadComposerPackages(root)).find((pkg) => pkg.dir === dir),
    cargo: (dir, sums = readJson(join(root, dir, '.cargo-checksum.json'))) => sums && { integrity: archiveIntegrity('cargo', sums.package) },
  }
  return new Map([...modules].map(([dir, { ecosystem }]) => [dir, Object.hasOwn(told, ecosystem) ? told[ecosystem](dir) : undefined]).filter(([, account]) => account))
}

function pinnedOf(built, root) {
  // Each lockfile, and each copy held to its directory, read once, as accountsOf reads them again.
  const cache = { stores: new Map(), layouts: new Map(), held: new Set() }
  const accounts = pinInstalled(built.bundle, root, diskHost, cache)
  return { ...built, accounts, accountsOf: (modules) => new Map([...archiveAccounts(modules, root), ...installedRecords(modules, root, diskHost, cache)]), ...(built.lockfile && { lockfile: () => withAttested(built.lockfile(), built.bundle) }) }
}

// Where builds resolve an edge apart, the keys each looks its resolution up by: a State-built one's, Node's conditions;
// a bundler's (--mainFields, --metro), its conditions and mainFields. Other builds' edges are never `*`'s.
function apartKeys(build, built) {
  if (built.stateBuilt) return ['require', 'import'].map((kind) => [...nodeConditions(kind, cleanConditions(build.conditions ?? []))].join(', '))
  if (!build.metro && build.mainFields === undefined) return []
  const { conditions, mainFields } = bundlerLookupOf(build)
  return [bundlerKey(conditions, mainFields)]
}
const shownTarget = (target) => (typeof target === 'string' ? target : JSON.stringify(Object.fromEntries(target)))
// An edge by the import attributes its keys carry (`suffix`): `*${suffix}` serves each lookup its exact key misses.
const edgeOf = (suffix, parent, spec) => `${suffix}\0${parent}\0${spec}`
const filesOf = ({ modules, config }) => moduleFileKeys(modules, { scope: config.scope })
const partOf = (build, built) => ({ label: build.entries[0], entries: build.entries, kind: built.stateBuilt ? 'node' : 'bundler', keys: apartKeys(build, built), imports: built.bundle.imports, files: filesOf(built.bundle) })
// A Node build's claim on an edge it doesn't resolve under `*`: resolved under its conditions alone, or missed.
const UNSHARED = Symbol('unshared')

// The edges to key apart: `*` serves every lookup its exact key misses, so it keeps only an edge every build resolves
// alike, not one a bundler resolves that a Node build resolves under its conditions alone or misses, nor one a build
// (or a `held` bundle, --add's) keeps apart already. Builds looked up alike must agree, and nothing tells whose a held
// `*` edge is.
function apartOf(name, parts) {
  const edges = new Set()
  for (const { imports } of parts) {
    for (const [key, byParent] of imports) {
      const [base, suffix] = keyParts(key)
      if (base !== '*' && !isBundlerKey(key)) continue
      for (const [parent, specs] of byParent) for (const spec of specs.keys()) edges.add(edgeOf(suffix, parent, spec))
    }
  }
  const apart = new Set()
  for (const edge of edges) {
    const [suffix, parent, spec] = edge.split('\0')
    const claims = []
    for (const [i, { kind, imports, files }] of parts.entries()) {
      const star = imports.get(`*${suffix}`)?.get(parent)?.get(spec)
      if (star !== undefined) claims.push({ i, kind, target: star })
      const keyed = [...imports].filter(([key]) => key !== `*${suffix}` && keyParts(key)[1] === suffix).map(([key, byParent]) => [key, byParent.get(parent)?.get(spec)]).filter(([, target]) => target !== undefined)
      for (const [key, target] of keyed) if (isBundlerKey(key)) claims.push({ i, kind: 'bundler', key: keyParts(key)[0], target, kept: true })
      const nodeKeyed = keyed.some(([key]) => !isBundlerKey(key))
      if (star === undefined && (nodeKeyed || (kind !== 'bundler' && files.has(parent)))) claims.push({ i, kind: 'node', target: UNSHARED })
    }
    const resolved = claims.filter(({ target }) => typeof target !== 'symbol')
    const differ = resolved.some(({ target }) => !importTargetsEqual(target, resolved[0].target))
    const servesNode = resolved.some(({ kind }) => kind !== 'node') && claims.some(({ target }) => typeof target === 'symbol')
    if (!differ && !servesNode && !claims.some(({ kept }) => kept)) continue
    const held = resolved.find(({ kind }) => kind === 'held')
    if (held !== undefined) {
      const entries = [...new Set(parts.flatMap((part) => part.entries))].toSorted()
      throw new Error(`${name}: ${spec} from ${parent} resolves to ${shownTarget(held.target)} in ${parts[held.i].label}, which records none of its builds as resolving it so, and apart in this one: bundle ${entries.join(', ')} in one run, which keeps each build's resolution`)
    }
    for (const [, alike] of Map.groupBy(resolved, ({ i, key }) => key ?? parts[i].keys.join('\n'))) {
      const [one] = alike
      if (one.key === undefined && parts[one.i].keys.length === 0) throw new Error(`${name}: ${parts[one.i].label} resolves ${spec} from ${parent} under '*', and its build keeps no keys apart`)
      const other = alike.find(({ target }) => !importTargetsEqual(target, one.target))
      if (other === undefined) continue
      throw new Error(`${name}: ${spec} from ${parent} resolves to ${shownTarget(one.target)} for ${parts[one.i].label} and to ${shownTarget(other.target)} for ${parts[other.i].label}, and a bundle holds one resolution for each set of conditions (and a bundler's mainFields): bundle them apart`)
    }
    apart.add(edge)
  }
  return apart
}

// `imports` with each `*` edge (of any import attributes) `keysOf` gives keys moved under them.
function rekeyed(imports, keysOf) {
  const out = new Map([...imports].map(([key, byParent]) => [key, new Map([...byParent].map(([parent, specs]) => [parent, new Map(specs)]))]))
  for (const [star, byParent] of out) {
    const [base, suffix] = keyParts(star)
    if (base !== '*') continue
    for (const [parent, specs] of byParent) {
      for (const [spec, target] of specs) {
        const keys = keysOf(edgeOf(suffix, parent, spec))
        if (keys === undefined) continue
        specs.delete(spec)
        for (const key of keys) nestedMap(nestedMap(out, `${key}${suffix}`), parent).set(spec, target)
      }
      if (specs.size === 0) byParent.delete(parent)
    }
  }
  return out
}

const rekeyedBundle = (bundle, keysOf) => bundle.with({ imports: rekeyed(bundle.imports, keysOf) })
const rekeyedLockfile = (lock, keysOf) => new Lockfile({ ...lock, imports: lock.imports && rekeyed(lock.imports, keysOf), repo: lock.repo })

// Where builds resolve an edge apart, each's resolution goes under the keys it's looked up by, none under `*`: a Node
// build's under Node's conditions, as --metro keys its configs', a bundler's under its conditions and mainFields.
function unionOfBuilds(name, builds, builts) {
  const [{ root }] = builts
  const other = builts.findIndex((built) => built.root !== root)
  if (other !== -1) {
    throw new Error(`${name}: ${builds[0].entries[0]} and ${builds[other].entries[0]} can't be bundled together: their bundles' paths are relative to different roots (${root} and ${builts[other].root})`)
  }
  const parts = builts.map((built, i) => partOf(builds[i], built))
  const apart = apartOf(name, parts)
  const placed = builts.map(({ bundle, lockfile }, i) => {
    if (apart.size === 0) return { bundle, lockfile }
    const keysOf = (edge) => (apart.has(edge) ? parts[i].keys : undefined)
    return { bundle: rekeyedBundle(bundle, keysOf), lockfile: lockfile && (() => rekeyedLockfile(lockfile(), keysOf)) }
  })
  const union = placed.reduce((a, b) => ({ bundle: a.bundle.merge(b.bundle), lockfile: a.lockfile && b.lockfile && (() => a.lockfile().merge(b.lockfile())) }))
  // Only a full-scope artifact names its entries.
  const entryOptions = union.bundle.config.scope === 'full' ? builtEntryOptions(builds, builts) : new Map()
  union.bundle.entryOptions = entryOptions
  return { bundle: union.bundle, lockfile: union.lockfile && (() => Object.assign(union.lockfile(), { entryOptions })) }
}

// What `stasis build` of a build's entries looks their imports up by: none for a plain Node build's, nor a --metro one's,
// which --metro names.
function lookupRecordOf({ conditions = [], mainFields, metro }) {
  if (metro) return undefined
  const named = cleanConditions(conditions)
  const options = { ...named.length > 0 && { conditions: named }, ...mainFields !== undefined && { mainFields: [...mainFields] } }
  return Object.keys(options).length === 0 ? undefined : options
}

// Each entry's, none for one built two ways: `stasis build` couldn't tell which build's imports it takes.
function builtEntryOptions(builds, builts) {
  const byEntry = new Map()
  for (const [i, { bundle }] of builts.entries()) {
    const options = lookupRecordOf(builds[i])
    for (const entry of bundle.entries) {
      byEntry.set(entry, !byEntry.has(entry) || JSON.stringify(byEntry.get(entry)) === JSON.stringify(options) ? options : null)
    }
  }
  return new Map([...byEntry].filter(([, options]) => options))
}

// For --add: where the bundle and lockfile there (`held`) and `builts` resolve an edge apart, the keys their union's `*`
// edge goes under, those of the builds resolving it so.
function addedApart(name, held, builds, builts) {
  const parts = builts.map((built, i) => partOf(builds[i], built))
  const apart = apartOf(name, [...parts, ...held.map(({ label, artifact }) => ({ label, entries: [...artifact.entries ?? []], kind: 'held', keys: [], imports: artifact.imports, files: filesOf(artifact) }))])
  return (edge) => {
    if (!apart.has(edge)) return undefined
    const [suffix, parent, spec] = edge.split('\0')
    const keys = new Set(parts.filter(({ imports }) => imports.get(`*${suffix}`)?.get(parent)?.has(spec)).flatMap((part) => part.keys))
    return keys.size === 0 ? undefined : [...keys]
  }
}

function bundleUnder(bundle, dir) {
  const at = (path) => posix.join(dir, path)
  const target = (to) => (typeof to === 'string' ? at(to) : new Map([...to].map(([platform, file]) => [platform, at(file)])))
  const { version, config, entries, modules, formats, imports, executable, reason, repo, package: pkg } = bundle
  return new Bundle({
    version, config, repo, package: pkg,
    entries: new Set([...entries].map(at)),
    modules: new Map([...modules].map(([bucket, info]) => [at(bucket), info])),
    formats: new Map([...formats].map(([file, format]) => [at(file), format])),
    imports: new Map([...imports].map(([conditions, byParent]) => [conditions, new Map([...byParent].map(([parent, specifiers]) => [at(parent), new Map([...specifiers].map(([specifier, to]) => [specifier, target(to)]))]))])),
    executable: new Set([...executable].map(at)),
    reason: reason && Object.fromEntries(Object.entries(reason).map(([consumer, files]) => [consumer, files.map(at)])),
  })
}

async function builtFrom(builder, build, from, { cwd, ...args }) {
  if (from === cwd) return builder({ ...build, ...args, cwd })
  const fromThere = (path) => posix.relative(from, posix.resolve(cwd, path)) || '.'
  const { entries, mappingFile } = build
  const bundle = await builder({ ...build, ...args, cwd: from, entries: entries.map(fromThere), mappingFile: mappingFile && fromThere(mappingFile) })
  return bundleUnder(bundle, posix.relative(cwd, from))
}

// One bundle for each project root the entries are in.
async function builtByRoot(builder, build, entries, rootOf, args) {
  const out = []
  for (const [from, group] of Map.groupBy(entries, rootOf)) {
    // eslint-disable-next-line no-await-in-loop -- one project at a time, in the order its warnings read
    out.push({ bundle: await builtFrom(builder, { ...build, entries: group }, from, args), root: args.cwd })
  }
  return out
}

const innermost = (dirs, path) => dirs.filter((dir) => isPathWithin(dir, path)).reduce((inner, dir) => (inner === undefined || isPathWithin(inner, dir) ? dir : inner), undefined)

// As `stasis bundle` takes JS, Solidity and Rust entries given together: built apart, then merged.
export function entryParts(entries, cwd, host) {
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string')) return [entries]
  const parts = Map.groupBy(entries, (entry) => ['js', 'rust', 'sol'].find((kind) => KINDS[kind].is(entry, cwd, host)))
  if (parts.size < 2 || parts.has(undefined)) return [entries]
  return [...parts.values()]
}

// The Prisma Clients are the tree's, for its JS builds.
export function checkGenerate(name, generate, kinds) {
  if (generate !== undefined && (!Array.isArray(generate) || generate.some((step) => step !== 'prisma'))) throw new TypeError(`${name}: generate must be an array of 'prisma'`)
  if (generate?.length > 0 && !kinds.includes('js')) throw new Error(`${name}: --generate is only valid for JS bundles`)
}

// Before anything is fetched (`host` an empty tree's, with `fetched: false`).
export function checkVfsOptions(name, options) {
  const kind = classifyEntries(name, options)
  if (options.metroResolver) throw new Error(`${name}: metroResolver is not supported`)
  // The project's Babel config is code, run from the disk.
  if (options.babel) throw new Error(`${name}: babel is not supported`)
  // cargo and rustc run on the disk too.
  if (options.cargo) throw new Error(`${name}: cargo is not supported`)
  if (options.cargoTarget !== undefined && options.cargoTarget !== null) throw new Error(`${name}: cargoTarget is not supported`)
  checkGenerate(name, options.generate, [kind])
  return kind
}

// Nothing read from disk but tarballs and zips, nor from the environment (doc/github-bundle.md).
export async function buildVfsBundle({ lock, ...options } = {}) {
  const { checkVfs, vfsHost } = await import('../vfs-bundle/tree.js')
  checkVfs('buildVfsBundle', options.vfs)
  if (lock !== undefined) assertOption('lock', lock)
  const host = vfsHost(options.vfs)
  const built = await buildFromLockfile('buildVfsBundle', host, options)
  const { bundle, accounts, root } = built
  const at = posix.join(root, LOCK_FILE)
  // A Solidity or Rust build is held to none, as without its lockfile.
  const held = heldOf({ bundle, lockfile: built.writeOnly ? undefined : () => built.lockfile, accounts }, root, { env: { EXODUS_STASIS_LOCK: lock }, host, at, label: posix.relative('/', at) })
  held?.loads(bundle, { at: posix.join(root, BUNDLE_FILE) })
  return built
}

// `entriesOf` is read only where no lockfile, or more than one, installs cwd.
async function treeSpecs(name, project, cwd, { packageManager, packageManagerVersion, os, why, entriesOf }) {
  const { checkVersion, entryTrees, lockfileSpecs, packageManagerFor } = await import('../vfs-bundle/tree.js')
  const lockfiles = configuredLockfiles(name, cwd, project)
  if (lockfiles === undefined) {
    const trees = packageManager === undefined && packageManagerVersion === undefined ? entryTrees(name, project, cwd, entriesOf, { os, why }) : undefined
    return trees ?? [{ packageManager: packageManagerFor(name, project, cwd, { packageManager, packageManagerVersion, os, why, entriesOf }), cwd, packageManagerVersion }]
  }
  if (packageManager !== undefined) throw new Error(`${name}: packageManager is given, and ${CONFIG_FILE}'s lockfiles names the lockfiles to lay out`)
  checkVersion(name, { packageManager, packageManagerVersion })
  return lockfileSpecs(name, project, cwd, lockfiles, os)
}

async function layLazily(name, project, cwd, specs, lazy) {
  const { lazyTaken } = await import('../vfs-bundle/tree.js')
  const lazyDependencies = configFlag('lazyDependencies', name, cwd, project)
  if (lazy && !lazyDependencies) throw new Error(`${name}: lazy is given, and ${CONFIG_FILE}'s lazyDependencies is false`)
  for (const spec of specs) spec.lazy = lazy ?? (lazyDependencies && lazyTaken(project, spec.packageManager, spec.cwd))
}

async function prismaOutputs(tree, project, options) {
  const [{ generatePrismaClients }, { treeHost }] = await Promise.all([import('../vfs-bundle/prisma.js'), import('../vfs-bundle/tree.js')])
  const generating = (reads) => generatePrismaClients({ ...options, host: treeHost(tree, project, reads), root: tree.root })
  return tree.unpack === undefined ? generating() : inRounds(generating, tree.unpack)
}

// As buildVfsBundle generates them under `generate: ['prisma']`, but with devDependencies whatever the config says.
export async function prismaClientsOf({ vfs, cwd = '/', packageManager, client, cache } = {}) {
  const name = 'prismaClientsOf'
  const { layOutTrees, packageManagerOf, plannedTrees, vfsHost } = await import('../vfs-bundle/tree.js')
  const { loadGenerator, schemaProjects } = await import('../vfs-bundle/prisma.js')
  const project = vfsHost(vfs)
  cwd = project.realpath(posix.resolve('/', cwd))
  // The trees the build lays out of the config's entries, which a build given none takes.
  const entriesOf = () => configuredBuilds(name, { cwd, host: project })?.entries
  const specs = (await treeSpecs(name, project, cwd, { packageManager, entriesOf })).filter((spec) => packageManagerOf(name, spec.packageManager).kind === 'js')
  await layLazily(name, project, cwd, specs)
  if (!plannedTrees({ project, specs }).some(({ root, projects }) => schemaProjects(project, root, projects).size > 0)) return []
  loadGenerator()
  const tree = await layOutTrees({ project, specs, client, cache, installDevDependencies: true })
  return (await prismaOutputs(tree, project, { projects: schemaProjects(project, tree.root, tree.projects), strict: false, shared: true })).outputs
}

async function buildFromLockfile(name, project, { vfs, packageManager, cwd = '/', packageManagerVersion, os, cpu, libc, repo, innermostRoot = false, generate, client, cache, lazy, ...options } = {}, { env = {}, plan, outputsAt = () => [], refuseInstalled = false, why } = {}) {
  const { cargoMembers, checkKind, checkLazy, checkTree, layOutTrees, packageManagerOf, pinFromTree, plannedTrees, treeHost, unpackedOf, vfsHost } = await import('../vfs-bundle/tree.js')
  const { packageOf } = await import('../vfs-bundle/cargo.js')
  const { checkGlob } = await import('../vfs-bundle/glob.js')
  checkTree(name, { os, cpu, libc, cache })
  if (lazy !== undefined && typeof lazy !== 'boolean') throw new TypeError(`${name}: lazy must be a boolean`)
  // Checked as the Bundle checks it, before anything is fetched.
  if (repo !== undefined) repo = new Bundle({ repo }).repo
  // A real path, as every file the scan reaches is.
  cwd = project.realpath(posix.resolve('/', cwd))
  const configured = plan === undefined ? configuredBuilds(name, { cwd, host: project, entries: options.entries, options }) : null
  const given = plan === undefined && configured === null ? entryParts(options.entries, cwd, project).map((entries) => withConfigDefine(name, { ...options, entries }, { cwd, host: project })) : undefined
  const { builds: planned, bundleExtra } = plan ?? { builds: configured?.builds ?? given, bundleExtra: configured !== null || given.length > 1 }
  if (planned.length === 0) throw new Error(`${name}: no entries given, and ${CONFIG_FILE}'s entries name none`)
  const specs = await treeSpecs(name, project, cwd, { packageManager, packageManagerVersion, os, why, entriesOf: () => planned.flatMap((build) => build.entries ?? []) })
  const packageManagers = specs.map((spec) => spec.packageManager)
  const pms = packageManagers.map((one) => packageManagerOf(name, one))
  if (lazy) for (const one of packageManagers) checkLazy(name, one)
  // A next.config.* entry with the files of its app, as each is read below: checked, and reached for Prisma.
  let builds = planned.map((build) => ({ ...build, entries: withNextEntries(name, build.entries, cwd, { host: project, define: scannedDefine(build), next: build.next }) }))
  // That the Vfs can be globbed for `extra` is checked before anything is fetched.
  if (parseExtraOption(CONFIG_FILE, readConfigFile(name, cwd, project)?.extra).some((pattern) => !pattern.startsWith('!'))) checkGlob()
  const installDevDependencies = installsDevDependencies(name, cwd, project)
  await layLazily(name, project, cwd, specs, lazy)
  const generatePrisma = configFlag('generatePrisma', name, cwd, project)
  if (generate?.length > 0 && !generatePrisma) throw new Error(`${name}: generate is given, and ${CONFIG_FILE}'s generatePrisma is false`)
  const vfsJs = vfs !== undefined && pms.some((pm) => pm.kind === 'js')
  const prismaGeneration = generate?.includes('prisma') ? 'asked' : !vfsJs ? null : generate === undefined && generatePrisma ? 'detected' : 'off'
  const kinds = builds.map((build) => {
    const kind = checkVfsOptions(name, { ...build, lockfile: options.lockfile, cwd, host: project })
    checkKind(name, kind, packageManagers)
    return kind
  })
  checkGenerate(name, generate, kinds)
  builds = builds.map(viteResolved)
  // Checked before anything is fetched; a Solidity entry that is no .sol file is a directory, skipped where missing.
  const installs = new Set(pms.map((pm) => pm.installs))
  for (const [i, build] of builds.entries()) {
    for (const entry of build.entries) {
      const abs = posix.resolve(cwd, entry)
      if (kinds[i] === 'sol' && !abs.endsWith('.sol')) continue
      if (!posix.relative(cwd, abs).split('/').some((part) => installs.has(part)) && project.stat(abs) === null) throw new Error(`entry not found: ${abs}`)
    }
  }
  const treeOptions = { project, specs, os, cpu, libc, client, cache, installDevDependencies, refuseInstalled }
  const plans = plannedTrees(treeOptions)
  // Each .sol file is built from the innermost Soldeer project the trees lay out below cwd, with its foundry.toml.
  const solRoots = specs.filter((spec, i) => pms[i].kind === 'sol' && spec.cwd !== cwd).map((spec) => spec.cwd)
  const projectOf = (file) => innermost(solRoots, posix.resolve(cwd, file)) ?? cwd
  const solidityBuilt = async (build, args) => {
    if (solRoots.length === 0) return [{ bundle: await buildSolidityBundle({ ...build, ...args }), root: cwd }]
    return builtByRoot(buildSolidityBundle, build, expandSolidityEntries(cwd, normalizeEntries(build.entries, cwd), args.host), projectOf, args)
  }
  // A .rs file builds from its innermost Cargo workspace's root, where vendor/ is; from below it, refused before any fetch.
  const rustRoots = plans.filter(({ pm }) => pm.kind === 'rust').map(({ root }) => root)
  const workspaceOf = (entry) => {
    const root = innermost(rustRoots, posix.resolve(cwd, entry))
    if (root === undefined) throw new Error(`${name}: ${entry} is in no Cargo workspace the trees lay out`)
    if (root !== cwd && !isPathWithin(cwd, root)) throw new Error(`${name}: ${entry} is built from its Cargo workspace's root, ${root}, which holds its vendor/: bundle from there, not ${cwd}`)
    return root
  }
  // The loader reads the configs of an entry's package, a workspace member's too.
  const rustPackages = new Map(builds.filter((_, i) => kinds[i] === 'rust').flatMap((build) => build.entries.map((entry) => [packageOf(project, posix.dirname(posix.resolve(cwd, entry))), workspaceOf(entry)])))
  // cargo refuses a non-member below the root, and the root's Cargo.lock doesn't lock one it excludes.
  const membersOf = memoized((root) => new Set(cargoMembers(project, root, os)))
  for (const [pkg, root] of rustPackages) {
    const at = posix.relative(root, pkg) || '.'
    if (at !== '.' && !membersOf(root).has(at)) throw new Error(`${name}: ${pkg} is none of the members of the Cargo workspace at ${root}`)
    checkVendorDir(root, at, project)
  }
  const rustBuilt = (build, args) => builtByRoot(buildRustBundle, build, build.entries, workspaceOf, { ...args, fromLockfile: true, os })
  const laidOut = specs.length > 1 ? 'Laid out the trees' : specs[0].lazy ? 'Laid out the tree' : 'Installed the tree'
  const tree = await debugTimed(laidOut, () => layOutTrees({ ...treeOptions, plans }))
  // The Prisma Clients generated once before any build, so that each of a lazy tree's rounds reads the same project.
  let outside = project
  let expected = []
  const prisma = prismaGeneration === null ? null : await import('../vfs-bundle/prisma.js')
  if (prisma !== null) {
    // Before any `prisma` is read. Nothing done, nor said, where no project has a schema.
    const withSchema = prisma.schemaProjects(project, tree.root, tree.projects)
    const strict = prismaGeneration === 'asked'
    // By its real path, as the scan reaches it, where the project holds it.
    const entryPath = (entry) => realpathOr(posix.resolve(cwd, entry), project)
    const reached = () => prisma.reachedProjects(project, tree.root, tree.projects, builds.filter((_, i) => kinds[i] === 'js').flatMap((build) => build.entries.map(entryPath)))
    const projects = strict || withSchema.size === 0 ? withSchema : withSchema.intersection(reached())
    if (projects.size > 0) {
      const off = prismaGeneration === 'off' ? `generation is off: ${generate === undefined ? `${CONFIG_FILE}'s generatePrisma is false` : 'generate is [] (--no-generate)'}` : undefined
      const clients = off === undefined ? await debugTimed('Generated the Prisma Clients', () => prismaOutputs(tree, project, { projects, strict })) : { outputs: [] }
      // What their generators would write, read from the project alone: a lazy tree fetches nothing for it.
      expected = prisma.expectedOutputs({ host: project, root: tree.root, projects, ...clients, off })
      if (clients.outputs.length > 0) outside = vfsHost(prisma.withPrismaClients(vfs, clients.outputs))
    }
  }
  const generated = expected.length === 0 ? undefined : prisma.generatedMiss(expected)
  const memos = tree.unpack === undefined ? undefined : builds.map(() => new Map())
  const attempt = async (reads) => {
    const host = treeHost(tree, outside, reads)
    const args = { cwd, host, env }
    // A Vfs holds nothing built, so one broken by a miss --typescript resolves is rebuilt with it, warnings dropped.
    const jsBuilt = async (build, memo) => {
      const js = (typescript, kept = memo) => buildJs({ ...build, ...args, typescript, innermostRoot, extra: !bundleExtra, outputsAt, memo: kept, generated })
      if (vfs === undefined || build.typescript) return js(build.typescript)
      const first = await warningsHeld(() => js(false))
      if (first.error?.resolvesUnderTypescript) return js(true, memo && nestedMap(memo, 'typescript'))
      for (const warning of first.warnings) console.warn(...warning)
      if (first.error) throw first.error
      return first.value
    }
    const builts = []
    // A round that asked for a package already is void, whatever it threw: the later builds run all the same.
    let voided
    const ofBuilds = []
    for (const [i, build] of builds.entries()) {
      let built
      try {
        // eslint-disable-next-line no-await-in-loop -- one build at a time, in the order its warnings read
        built = kinds[i] === 'sol' ? await solidityBuilt(build, args) : kinds[i] === 'rust' ? await rustBuilt(build, args) : [await jsBuilt(build, memos?.[i])]
      } catch (error) {
        if (reads === undefined || reads.asked.size === 0) throw error
        voided ??= { error }
        continue
      }
      for (const one of built.map((each) => lockedOf(withEntryReason(each, build.reason, build.metroTool), options.lockfile !== undefined))) {
        // Rooted at cwd, where `stasis bundle` detects its repo.
        if (repo === undefined && !one.stateBuilt) one.bundle.repo ??= detectRepo(cwd, host)
        builts.push(one)
        ofBuilds.push(build)
      }
    }
    if (voided !== undefined) throw voided.error
    const { root } = builts[0]
    const union = unionOfBuilds(name, ofBuilds, builts)
    return { root, builts, builds: ofBuilds, host, ...bundleExtra || !builts[0].stateBuilt ? withExtra(union, root, { outputs: outputsAt(root), resources: bundleExtra ? undefined : builds[0].resources, host, name }) : union }
  }
  const since = counts()
  const built = tree.unpack === undefined
    ? await debugTimed('Built', () => attempt(), () => builtSince(since))
    : await inRounds(...debugging() ? reportedRounds(attempt, tree.unpack) : [attempt, tree.unpack])
  const { bundle, lockfile, root } = built
  // After the lazy rounds, so only the full tree's build is checked.
  assertPolicies(name, { builds, builts: built.builts, bundle, root, host: project, files: built.host, label: `${name}: ${CONFIG_FILE}` })
  if (prismaGeneration === 'detected') for (const warning of prisma.committedWarnings(expected, bundle, root)) console.warn(warning)
  if (repo !== undefined) bundle.repo = repo
  const realOf = (dir) => posix.relative(root, realpathOr(posix.join(root, dir), built.host))
  const accounts = pinFromTree(bundle, root, tree, realOf)
  const unpacked = unpackedOf(tree)
  // Built when first read: `stasis github-bundle` and `stasis bundle --deptree` read it for --lockfile alone.
  let lock
  return { bundle, get lockfile() { return (lock ??= lockfile && withAttested(lockfile(), bundle)) }, writeOnly: kinds.some((kind) => kind !== 'js'), stats: { ...tree.stats, unpacked }, packageManager: packageManagers.length === 1 ? packageManagers[0] : undefined, packageManagers, root, accounts, accountsOf: (modules) => pinFromTree({ modules }, root, tree, realOf), builds: built.builds, builts: built.builts }
}

// `to` is a Lockfile or a Bundle: a build's lockfile, taken before its bundle was pinned, with the bundle's.
function withAttested(to, from) {
  for (const [dir, info] of to.modules) if (from.modules.has(dir)) to.modules.set(dir, withAttestedOf(info, from.modules.get(dir)))
  return to
}

export const debugging = () => process.env.EXODUS_STASIS_DEBUG === '1' || process.env.EXODUS_STASIS_DEBUG === 'true'

const stageTimes = { scan: 0, metro: 0, configs: 0, carrying: 0 }
const staged = (stage, fn) => {
  const at = performance.now()
  try {
    return fn()
  } finally {
    stageTimes[stage] += performance.now() - at
  }
}
const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`

// Written, not warned: inRounds holds back what a round it sets aside warns.
export async function debugTimed(what, run, detail = () => '') {
  if (!debugging()) return run()
  const at = performance.now()
  try {
    return await run()
  } finally {
    process.stderr.write(`[stasis] ${what} in ${seconds(performance.now() - at)}${detail()}\n`)
  }
}

const counts = () => ({ files: { ...scanCounts }, stages: { ...stageTimes } })
const STAGES = { scan: 'scan', metro: "Metro's additions", configs: 'configs and toolchain', carrying: 'carrying' }

function builtSince(since) {
  const files = Object.keys(scanCounts).map((key) => `${scanCounts[key] - since.files[key]} ${key}`).join(', ')
  const times = Object.keys(STAGES).filter((key) => stageTimes[key] > since.stages[key]).map((key) => `${STAGES[key]} ${seconds(stageTimes[key] - since.stages[key])}`)
  return ` (files ${files}${times.length > 0 ? `; ${times.join(', ')}` : ''})`
}

function reportedRounds(attempt, unpack) {
  let round = 0
  return [
    (reads) => {
      round++
      const since = counts()
      const asked = () => (reads.asked.size === 0 ? ', the build' : `, asked for ${reads.asked.size} package${reads.asked.size === 1 ? '' : 's'}: ${[...reads.asked].slice(0, 5).map(nameAt).join(', ')}${reads.asked.size > 5 ? ', …' : ''}`)
      return debugTimed(`Lazy round ${round}: built`, () => attempt(reads), () => `${builtSince(since)}${asked()}`)
    },
    (asked, read) => debugTimed(`Lazy round ${round}: unpacked`, () => unpack(asked, read)),
  ]
}

const entryOptionsOf = (options) => Object.fromEntries(['entries', ...Object.keys(OPTION_FLAGS)].map((key) => [key, options[key]]))

// Not written; a JS one held to the project's stasis.lock.json as `stasis bundle` holds it.
export async function buildBundle({ cwd = process.cwd(), env = process.env, ...given } = {}) {
  const options = { ...entryOptionsOf(given), cwd, env }
  const built = await buildOfKind(classifyEntries('buildBundle', options), { ...viteResolved(options), name: 'buildBundle' })
  const { root } = built
  assertPolicies('buildBundle', { bundle: built.bundle, root })
  heldOf(pinnedOf(built, root), root, { cwd, env })?.loads(built.bundle)
  return built.bundle
}

// Run `stasis bundle` (doc/bundle.md).
export async function bundleCommand({ cwd = process.cwd(), output, format: asked, lockfile, lockfileOnly = false, brotliQuality, add = false, ...options } = {}) {
  if (add && output === '-') throw new Error('bundleCommand: --add cannot be combined with --output=-')
  // EXODUS_STASIS_FORMAT, as the build's State reads it: stasis.config.json's format, where set, must agree with it.
  const fromEnv = { configured: (options.env ?? process.env).EXODUS_STASIS_FORMAT || undefined, configuredBy: 'EXODUS_STASIS_FORMAT' }
  // The flags' and env's, before the build; then the root's too: its config's format, and which bundle is there.
  bundleFormat('bundleCommand: ', { lockfileOnly, lockfile, output, add, brotliQuality, format: asked, ...fromEnv })
  const formatAt = (root) => {
    const { format: configured, bundleFile } = readConfigFile('bundleCommand', root) ?? {}
    const found = lockfileOnly ? {} : { bundleFile, exists: (name) => existsSync(join(root, name)) }
    return bundleFormat('bundleCommand: ', { format: asked, ...(configured === undefined ? fromEnv : { configured }), output, brotliQuality, ...found })
  }
  const built = await buildOfCommand({ ...options, cwd, output, formatAt, lockfile, lockfileOnly, add })
  const { root } = built
  const format = formatAt(root)
  // At the root, where `stasis run --bundle=load` finds it: below the root it would root the next run there.
  const target = output ?? relative(resolve(cwd), join(root, bundleFileOf(format)))

  let { bundle } = built
  // Only a JS, Solidity or Rust bundle has a lockfile (classifyEntries refuses one for the others).
  const { held } = built
  const mode = held?.lock
  const locks = lockfile !== undefined || lockfileOnly
  const lockTarget = lockfile ?? held?.label
  if (mode === 'replace' && !locks) throw new Error(`bundleCommand: lock = replace rewrites ${held.label}: give --lockfile`)
  if (locks && ['ignore', 'none'].includes(mode)) throw new Error(`bundleCommand: ${lockfile === undefined ? '--lockfile-only' : '--lockfile'}: lock = ${mode} writes no lockfile`)
  // In frozen, the lockfile the build is held to is left as it is.
  let lockData = locks && mode !== 'frozen' ? held.lockfile().serialize() : undefined

  const outAbs = target === '-' ? undefined : resolve(cwd, target)
  const lockAbs = lockData ? (lockfile === undefined ? held.at : resolve(cwd, lockfile)) : undefined
  const existingAt = (what, shown, abs, parse, lenient = false) => {
    let artifact
    try {
      artifact = parse(readFileSync(abs))
    } catch (cause) {
      if (lenient) return undefined
      throw new Error(`bundleCommand: --add failed to read the existing ${what} at ${shown}`, { cause })
    }
    refuseOtherRoot(artifact, `the ${what} at ${shown}`, root, { cwd, at: abs })
    return artifact
  }
  const parseLockfile = (buf) => Lockfile.parse(buf.toString('utf8'))
  let mergedFrom
  if (add && existsSync(outAbs)) {
    // A .stasis.tgz's reader imported for one alone, as its tar's is.
    const { readStasisTgz } = format === 'tgz' ? await import('../parse.js') : {}
    const existing = existingAt('bundle', target, outAbs, format === 'tgz' ? (bytes) => readStasisTgz(bytes, target).artifact : parseBundleBytes)
    // What the bundle and lockfile on disk carry is written again, so held to the config's Policy too.
    const policy = parsePolicy(CONFIG_FILE, readConfigFile('bundleCommand', root))
    const links = linksOn(root)
    policy?.assertArtifact(existing, { hint: recordedIn(target), links })
    mergedFrom = existing.sources.size
    // Held to the lockfile, and to its packages' installs, read anew where the build can't tell; as is the lockfile.
    const heldAsInstalled = (artifact, label) => {
      const unread = new Map([...artifact.modules].filter(([dir, info]) => !built.accounts.has(dir) && attestsAny(info)))
      heldToAccounts(artifact.modules, new Map([...built.accountsOf(unread), ...built.accounts]), `${label}: `)
    }
    held?.hold(deferredLockfile(existing))
    heldAsInstalled(existing, target)
    // The lockfile there merged too; in replace, which reads none, the bundle there recorded anew.
    let existingLock
    if (lockData) {
      if (mode === 'replace') {
        existingLock = deferredLockfile(existing)()
      } else {
        // Their hashes live only in the missing lockfile: refused rather than written under-attesting.
        if (!existsSync(lockAbs)) {
          throw new Error(`bundleCommand: --add can't write a complete lockfile at ${lockTarget}: the bundle at ${target} already carries files, and there's no existing lockfile to merge into`)
        }
        existingLock = existingAt('lockfile', lockTarget, lockAbs, parseLockfile)
        // It may record more than the bundle beside it (a broader run's capture).
        policy?.assertArtifact(existingLock, { hint: recordedIn(lockTarget), links })
        heldAsInstalled(existingLock, lockTarget)
      }
    }
    // An edge the build and what's there resolve apart, as builds bundled together keep it.
    const there = [{ label: target, artifact: existing }, ...existingLock ? [{ label: lockTarget, artifact: existingLock }] : []]
    const keysOf = addedApart('bundleCommand', there, built.builds, built.builts)
    bundle = existing.merge(rekeyedBundle(bundle, keysOf))
    if (existingLock) lockData = existingLock.merge(rekeyedLockfile(Lockfile.parse(lockData), keysOf)).serialize()
  } else if (add && lockData && mode !== 'replace' && existsSync(lockAbs)) {
    // No bundle to add to, but a lockfile: replaced, as one that can't be read is, unless rooted elsewhere.
    existingAt('lockfile', lockTarget, lockAbs, parseLockfile, true)
  }

  // Serialized under --lockfile-only too: never write a lockfile of a bundle that couldn't be written.
  const bytes = bundle.serializedBytes()
  // As a run loads it beside the lockfile: a .stasis.tgz's, by its content, as a stasis.code.br at the root.
  held?.loads(bundle, { bytes, at: format === 'tgz' ? undefined : outAbs })
  const files = [...bundle.sources.keys()]

  const dest = lockfileOnly ? undefined : writeOutput(cwd, target, format === 'tgz' ? await stasisTgzOf(bundle) : compressBundleText(bytes, brotliQuality))
  if (lockData) writeFile(lockAbs, lockData)
  const fromDir = posix.join(toPosix(relative(resolve(cwd), root)), outermostDir(files, root))
  const added = mergedFrom === undefined ? undefined : files.length - mergedFrom
  summarize(files.length, bundle.modules, fromDir, { held: held?.read ? held.label : undefined, dest, added, locked: lockData && lockTarget })
  const shown = (path) => relative(resolve(cwd), path) || '.'
  for (const file of [lockfileOnly ? undefined : outAbs, lockAbs]) {
    const dir = file && dirname(file)
    if (!file || !ROOT_FILES.includes(basename(file)) || dir === root || !isPathWithin(root, dir)) continue
    if (diskHost.stat(join(dir, 'package.json')) === null) continue
    console.warn(`[stasis] ${shown(file)} roots stasis run and stasis bundle in the package at ${shown(dir)}, but its paths are relative to ${shown(root)}: write it at ${shown(join(root, basename(file)))}`)
  }
}

// `writeOnly`: a Solidity or Rust build's lockfile, written only where there is none.
function heldOf({ bundle, lockfile: built, accounts }, root, { cwd, env, lockfile, add, host = diskHost, at, label, writeOnly = false }) {
  if (!built) return undefined
  // The lock mode and EXODUS_STASIS_LOCK_FILE of a run at `root` that writes a bundle, as a build does.
  const config = new Config({ env: { EXODUS_STASIS_LOCK: env.EXODUS_STASIS_LOCK, EXODUS_STASIS_LOCK_FILE: env.EXODUS_STASIS_LOCK_FILE }, bundle: 'replace' })
  const text = readFileSyncMaybe(root, CONFIG_FILE, 'utf-8', host)
  if (text !== null) config.loadConfig(text)
  // A relative lock file of the working directory's, as a run reads it.
  at ??= lockfile ? resolve(cwd, lockfile) : (config.lockFile && resolve(config.lockFile)) ?? join(root, LOCK_FILE)
  const given = Boolean(env.EXODUS_STASIS_LOCK) || config.lock !== DEFAULT_LOCK
  const lock = given || add || host.stat(at) === null ? config.lock : 'frozen'
  label ??= relative(resolve(cwd), at)
  if (writeOnly && host.stat(at) !== null) throw new Error(`bundleCommand: ${label} is there, and no lockfile is read for a Solidity or Rust build: remove it to write it anew`)
  const hold = (other, options) => heldToLockfile(other, at, label, lock, { host, ...options })
  const fresh = hold(built, { bundle, accounts })
  // As `stasis run --lock=frozen --bundle=load` loads it, the config read without the bundle paths and format it names.
  const loads = (written, { bytes, at: bundleAt = join(root, BUNDLE_FILE) } = {}) => {
    if (lock !== 'frozen' || fresh === undefined) return
    // Not EXODUS_STASIS_BROTLI_QUALITY's, which says how a bundle is written.
    const compressed = brotliCompressSync(bytes ?? written.serializedBytes(), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 1 } })
    const readFile = (path) => {
      if (path === bundleAt) return compressed
      const data = host.readFile(path)
      if (basename(path) !== CONFIG_FILE) return data
      const { bundleFile: _bundleFile, resourcesBundleFile: _resourcesBundleFile, format: _format, ...rest } = JSON.parse(data.toString('utf8'))
      return Buffer.from(JSON.stringify(rest))
    }
    const served = { ...host, readFile }
    try {
      // Rooted where the build is, as a run finding the lockfile there is: given explicitly, it roots nothing.
      new State(root, { lock: 'frozen', lockFile: at, bundle: 'load', bundleFile: bundleAt, scope: written.config.scope, host: served, claim: false, env: { PROJECT_CWD: root } }) // eslint-disable-line no-new -- its constructor is the check
    } catch (cause) {
      throw new Error(`${label} (lock = frozen): ${cause.message}`, { cause })
    }
  }
  return { lock, at, label, read: fresh !== undefined, lockfile: () => fresh ?? built(), hold, loads }
}

export function heldToLockfile(built, lockAbs, label, mode, { host = diskHost, bundle, accounts = [], repo } = {}) {
  if (mode !== 'add' && mode !== 'frozen' && mode !== 'none') return undefined
  const text = readFileSyncMaybe(dirname(lockAbs), basename(lockAbs), 'utf-8', host)
  if (text === null && mode !== 'frozen') return undefined
  // A build of none (a Solidity or Rust one) is held to nothing.
  const fresh = built()
  if (fresh === undefined) return undefined
  if (text === null) throw new Error(`${label} isn't there, and lock = frozen holds the build to it`)
  if (mode === 'none') throw new Error(`${label} is there, which lock = none refuses`)
  let lock
  try {
    lock = Lockfile.parse(text)
  } catch (cause) {
    throw new Error(`${label}: not a valid stasis lockfile`, { cause })
  }
  if (repo !== undefined && lock.repo !== undefined && !repoAttested(lock.repo, repo)) {
    throw new Error(`${label} records the repo ${repoLabel(lock.repo)}, and the build is of ${repoLabel(repo)}`)
  }
  const merged = lock.mergeAgreeing(fresh, label, { held: true })
  heldToAccounts(lock.modules, accounts, `${label}: `)
  // What it alone records of a package no account tells the install of is the build's too: kept. So is a private stamp
  // it gives the build's repo, which no build gives one.
  for (const to of bundle ? [fresh, bundle] : [fresh]) {
    withAttested(to, merged)
    const stamped = stampedRepo(to.repo, lock.repo)
    if (stamped) to.repo = stamped
  }
  if (mode === 'frozen') {
    const recorded = moduleFileKeys(lock.modules, { scope: lock.config.scope })
    for (const file of moduleFileKeys(fresh.modules, { scope: fresh.config.scope })) {
      if (!recorded.has(file)) throw new Error(`${label} (lock = frozen) doesn't attest ${file}`)
    }
  }
  return fresh
}

// Each field `recorded` has is `repo`'s, `github` in any case, as GitHub takes it: but a private stamp, no build's.
const repoAttested = (recorded, repo) => Object.entries(recorded).every(([key, value]) => key === 'private' || (key === 'github' ? sameGithub(value, repo.github) : value === repo[key]))
const repoLabel = ({ github = '?', commit = '?', directory }) => `${github}@${commit}${directory ? `/${directory}` : ''}`

// Another root's paths would key its records and the build's apart; one whose root can't be told is added to as ever.
function refuseOtherRoot(artifact, what, root, { cwd, at }) {
  const baseDir = resolve(cwd)
  const named = [...artifact.modules].filter(([, info]) => typeof info.name === 'string')
  const ecosystemOf = ([dir, { ecosystem }]) => dependencyEcosystem(dir, ecosystem)
  const workspace = named.filter((bucket) => ecosystemOf(bucket) === undefined)
  const [packages, entries] = workspace.length > 0 ? [workspace, [...artifact.entries]] : [named.filter((bucket) => ecosystemFamily(ecosystemOf(bucket)) === 'npm'), []]
  if (packages.length === 0) return
  const holds = (dir) => packages.every(([pkg, { name }]) => readPackageJson(dir, moduleFileKey(pkg, 'package.json'))?.name === name) &&
    entries.every((entry) => isFile(join(dir, entry)))
  const theirs = [...new Set([root, ...ancestors(baseDir), ...ancestors(dirname(at))])].find((dir) => holds(dir))
  if (theirs === undefined || theirs === root) return
  const shown = (dir) => relative(baseDir, dir) || '.'
  throw new Error(`bundleCommand: --add can't add to ${what}: its paths are relative to ${shown(theirs)} and this build's to ${shown(root)}${rootedBy(root)}; rebuild it without --add`)
}

// The bundle bundleCommand would write (but for `add`), parsed back as `stasis audit` would read it.
export async function buildCommandBundle(options = {}) {
  const { bundle } = await buildOfCommand(options)
  return Bundle.parse(bundle.serialize())
}

// `extra` never takes in `output` and `lockfile`, where it would write.
async function buildOfCommand({ cwd = process.cwd(), env = process.env, home, output, formatAt, lockfile, lockfileOnly = false, add = false, builds, deptree, client, ...given } = {}) {
  const options = entryOptionsOf(given)
  if (builds !== undefined) {
    if (!nonEmpty(builds)) throw new TypeError('bundleCommand: builds must be a non-empty array')
    const set = Object.entries(options).find(([, value]) => value !== undefined && value !== false && value !== null && !(Array.isArray(value) && value.length === 0))
    if (set) throw new TypeError(`bundleCommand: ${set[0]} can't be combined with builds (each build sets its own)`)
  }
  const asked = (builds ?? [{}]).map((build) => ({ ...entryOptionsOf({ ...options, ...build }), policy: build.policy, reason: parseEntryReason('bundleCommand: builds', build.reason), ...(build.metroTool === true && { metroTool: true }), cwd, env }))
  // --lockfile-only asks for a lockfile as --lockfile does.
  const locked = lockfile ?? (lockfileOnly ? LOCK_FILE : undefined)
  const kinds = asked.map((plan) => classifyEntries('bundleCommand', { ...plan, lockfile: locked }))
  const writeOnly = kinds.some((kind) => kind !== 'js')
  const plans = asked.map(viteResolved)
  const outputsAt = (root) => [output ?? join(root, bundleFileOf(formatAt?.(root))), lockfile].filter((file) => file !== undefined && file !== '-').map((file) => resolve(cwd, file))
  // With `builds`, `extra` is the bundle's, not any build's: added to their union.
  const bundleExtra = builds !== undefined
  let union, root
  if (deptree) {
    // The disk read through the tree, what is fetched cached where setCacheDir says (the CLI's user cache directory).
    const [{ createClient }, { stampPrivateRepos }] = await Promise.all([import('@preventive/upstream/github.js'), import('../vfs-bundle/github.js')])
    client ??= createClient({ token: envGithubToken(env) ?? null })
    const built = await withNpmToken(home, () => buildFromLockfile('bundleCommand', diskHost, {
      cwd: resolve(cwd), lockfile: locked, lazy: false, client,
    }, { env, plan: { builds: plans, bundleExtra }, outputsAt, refuseInstalled: true, why: '--deptree lays out the dependencies from a lockfile' }))
    console.warn(unpackedSummary(built.stats))
    await stampPrivateRepos(client, built.bundle)
    root = built.root
    // A lockfile of JS builds alone, as unionOfBuilds has one, unless one is asked for.
    union = { bundle: built.bundle, lockfile: !writeOnly || locked !== undefined ? () => built.lockfile : undefined, accounts: built.accounts, accountsOf: built.accountsOf, builds: built.builds, builts: built.builts }
  } else {
    const builts = []
    for (const [i, plan] of plans.entries()) {
      // eslint-disable-next-line no-await-in-loop -- one build at a time, in the order its warnings read
      builts.push(withEntryReason(await buildOfKind(kinds[i], { ...plan, name: 'bundleCommand', outputsAt, extra: !bundleExtra, locks: locked !== undefined }), plan.reason, plan.metroTool))
    }
    // A State-built JS bundle's paths are relative to the project's root at or above cwd.
    root = builts[0].root
    // State-built bundles keep the State root's repo (no cwd fallback: their paths are relative to that root).
    for (const built of builts) if (!built.stateBuilt) built.bundle.repo ??= detectRepo(cwd)
    union = { ...unionOfBuilds('bundleCommand', plans, builts), builds: plans, builts }
    // By the allowlist of the stasis.config.json at the root, not any entry's.
    if (bundleExtra) union = withExtra(union, root, { outputs: outputsAt(root) })
    union = pinnedOf(union, root)
    assertPolicies('bundleCommand', { builds: plans, builts, bundle: union.bundle, root })
  }
  return { ...union, root, held: heldOf(union, root, { cwd, env, lockfile, add, writeOnly }) }
}
