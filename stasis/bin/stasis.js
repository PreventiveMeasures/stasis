#!/usr/bin/env node

import { fileURLToPath } from 'node:url'
import { basename, dirname, resolve } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import assert from 'node:assert/strict'
import { parseLeadingOptions, valueFlagsOf } from '@exodus/stasis-core/util'
import { addCli, brotliQualityOption, extractCli, parseRunOptions, pruneCli, runProgram, setEnv, setRunEnv } from '@exodus/stasis-core/cli'
import pkg from '../package.json' with { type: 'json' }

const argv = [...process.argv]
assert(['node', 'node.exe'].includes(basename(argv.shift())))
assert(['node', 'node.exe'].includes(basename(process.argv0)))

const jsname = argv.shift()
const pathsEqual = (a, b) => a === b || (existsSync(a) && realpathSync(a) === b)
assert(basename(jsname) === 'stasis' || pathsEqual(jsname, fileURLToPath(import.meta.url)))

const HELP = `Usage:
 stasis run --lock=(add|replace|frozen|ignore) [--bundle=(add|replace|load|frozen|ignore)] [--bundle-file=path/to/(bundle.br|name.stasis.tgz)] [--resources-bundle-file=path/to/resources.br] [--dependencies] [--child-process] [--package-json] [--mock] [--import=module ...] [--fs=(sync|async)] [--resources=ext,ext] [--brotli-quality=0..11] path/to/file.js ...
 stasis bundle [--deptree] [--scope=(node_modules|full)] [--conditions=cond1,cond2] [--mainFields=field1,field2|--vite] [--metro [--metro-resolver] [--babel|--babel-aliases=path/to/aliases.json] --platforms=ios,android] [--jsx] [--flow] [--typescript [--tsconfig=path/to/tsconfig.json]] [--resources=ext,ext] [--define=K=V ...] [--package-json] [--next] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--brotli-quality=0..11] [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.(js|ts|jsx|tsx) ...
 stasis bundle [--deptree] [--mapping=path/to/remappings(.txt|.toml)] [--manifests] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/(file.sol|dir) ...
 stasis bundle [--deptree] [--cargo] [--cargo-features=a,b,pkg/c] [--cargo-no-default-features] [--cargo-all-features] [--cargo-workspace] [--cargo-target=(triple|host)] [--cargo-manifests] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.rs ...
 stasis bundle [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.(php|sh|bash) ...
 stasis bundle [--deptree] [--babel] [--metro-resolver] [--cargo] [--cargo-target=(triple|host)] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--brotli-quality=0..11] [--add] [--format=(br|tgz)] [--output=(path|-)] [entry ...]  (the entries' options from stasis.config.json's entries)
 stasis github-bundle (owner/name[/path]|--github=owner/name [--directory=path]) [--sha=commit [--branch=name]|--tag=name|--branch=name] [--package-manager=(pnpm|yarn1|npm|soldeer|cargo) [--package-manager-version=version]] [--no-lazy] [--generate=prisma|--no-generate] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--format=(br|tgz)] [--output=(path|-)] [stasis bundle's options for the entries] [path/in/repo/to/(file.(js|ts|jsx|tsx)|file.sol|file.rs|dir) ...]
 stasis add [--lockfile-only] path/to/(file|dir) ...
 stasis build --output=(dir|file.js) [--format=(esm|cjs|iife)] [--platform=(node|browser|neutral|hermes)] [--babel|--flow] [--minify] [--sourcemap] [--define=K=V ...] [--external=pkg ...] [--loader=.ext:name ...] [--metro=(ios|android|...) [--assets-dest=dir]] [--conditions=a,b] [--mainFields=a,b] path/to/(stasis.code.br|stasis.lock.json|name.stasis.tgz) [entry]
 stasis extract [--output=path/to/dir] [--lock=(frozen|add|replace|ignore|none)] path/to/(bundle.stasis.code.br|name.stasis.tgz)
 stasis diff --stat [--imports] path/to/(lockfile|bundle|name.stasis.tgz) path/to/(lockfile|bundle|name.stasis.tgz)
 stasis prune [path/to/project]
 stasis audit [--why|--why-deep] [--why-full] [--reason=consumer] [--repo-advisories|--no-repo-advisories] path/to/(lockfile|bundle|name.stasis.tgz) ...
 stasis audit [--why|--why-deep] [--why-full] [--reason=consumer] [--repo-advisories|--no-repo-advisories]  (the bundle stasis bundle builds of stasis.config.json's entries, not written)
 stasis validate [--github=owner/name] [--sha=commit] [--directory=path] [--only-deps] [--lockfile=path | --no-lockfile] [--allow-unverified] [--show-valid] path/to/(bundle|stasis.lock.json|name.stasis.tgz)
 stasis sbom --format=(spdx|cyclonedx) [--output=(path|-)] path/to/(lockfile|bundle|name.stasis.tgz) ...
 stasis --version

Each command's options: https://github.com/PreventiveMeasures/stasis/blob/main/doc/<command>.md
(run, bundle, github-bundle, build, extract, diff, prune, audit, validate, sbom; add is in bundle.md)`

function usage(asked = false) {
  console.error(HELP)
  process.exit(asked ? 0 : 1)
}

function fail(message) {
  console.error(`${message}\nRun 'stasis --help' for usage.`)
  process.exit(1)
}

async function warningsOnFailure(build) {
  const warn = console.warn
  const held = []
  console.warn = (...args) => held.push(args)
  try {
    return await build()
  } catch (error) {
    console.warn = warn
    for (const args of held) console.warn(...args)
    throw error
  } finally {
    console.warn = warn
  }
}

async function cacheDir() {
  const { userCacheDir } = await import('../src/cmd/cache-dir.js')
  try {
    return userCacheDir()
  } catch (cause) {
    fail(`Error: ${cause.message}`)
  }
}

const command = argv.shift()

if (command === '-v' || command === '--version') {
  console.log(`v${pkg.version}`)
  process.exit(0)
} else if (command === '-h' || command === '--help') {
  usage(true)
} else if (command === 'run') {
  const run = parseRunOptions(argv, { options: { 'package-json': { type: 'boolean' }, mock: { type: 'boolean' } }, fail })
  const { values, bundle, bundleFile, resourcesBundleFile } = run
  if (values.mock && bundle === 'load') fail('Error: --mock is for capturing imports while building a bundle; not compatible with --bundle=load')
  // Not a usage error: only preloads that need the denied surfaces (child processes, network) die, and loudly.
  if (values.mock && run.imports.length > 0) {
    console.warn("[stasis] Warning: --import preloads run under --mock's side-effect denials; a preload that spawns helper processes will fail there")
  }
  // Only a bundle being written has anything to fold the manifests into.
  if (values['package-json'] && bundle !== 'add' && bundle !== 'replace') {
    fail('Error: --package-json requires --bundle=(add|replace)')
  }
  const packageJSON = values['package-json'] ? '1' : ''
  setRunEnv('stasis', run, { ...(packageJSON && { packageJSON: true }), ...(values.mock && { mock: true }) })
  setEnv('EXODUS_STASIS_PACKAGE_JSON', packageJSON)
  // --permission denies fs writes, child processes, workers, addons and the inspector; src/mock.js neutralizes network
  // and timers in JS. Reads stay open so node_modules resolution works.
  // Node 24 dropped comma-separated --allow-fs-write; repeat the flag instead.
  const nodeArgs = []
  if (values.mock) {
    const writeAllow = [process.cwd()]
    // --allow-fs-write paths must already exist on disk.
    for (const [flag, file] of [['--bundle-file', bundleFile], ['--resources-bundle-file', resourcesBundleFile]]) {
      if (!file || file.startsWith(`${process.cwd()}/`)) continue
      let p = dirname(file)
      while (!existsSync(p) && dirname(p) !== p) p = dirname(p)
      // Write access to the filesystem root would disable the --permission layer everywhere.
      if (p === dirname(p)) {
        fail(`Error: no existing parent directory for ${flag}=${file}; create one first or choose a path under an existing directory`)
      }
      if (!writeAllow.includes(p)) writeAllow.push(p)
    }
    nodeArgs.push('--permission', '--allow-fs-read=*')
    for (const p of writeAllow) nodeArgs.push(`--allow-fs-write=${p}`)
    // --permission drops the node-addons condition; restore it so the import map matches a non-mock run.
    nodeArgs.push('--conditions=node-addons')
  }
  // Before the loader, whose State reads the install through run-installed.js, a .stasis.tgz through run-archived.js.
  nodeArgs.push('--import', import.meta.resolve('../src/run-installed.js'), '--import', import.meta.resolve('../src/run-archived.js'))
  // loader-mock composes the mock before installing the hooks, so --import preloads run under its denials.
  const loader = import.meta.resolve(values.mock ? '../src/loader-mock.js' : '@exodus/stasis-core/loader')
  await runProgram(argv, { nodeArgs, loader, imports: run.imports })
} else if (command === 'bundle') {
  const { BUNDLE_FLAGS, bundlePlan, configEntries, readConfigEntries } = await import('../src/cmd/bundle-options.js')
  const values = parseLeadingOptions(argv, BUNDLE_FLAGS, { valueFlags: valueFlagsOf(BUNDLE_FLAGS), onError: fail })
  const cwd = process.cwd()
  let plan
  try {
    const config = readConfigEntries(cwd)
    const entries = argv.length > 0 ? argv : configEntries(config)
    if (entries.length === 0) fail('Nothing to bundle: no entry file given')
    plan = bundlePlan({ cwd, entries, values, config })
  } catch (cause) {
    fail(`Error: ${cause.message}`)
  }
  if (plan.deptree) {
    const { setCacheDir } = await import('../src/vfs-bundle.js')
    setCacheDir(await cacheDir())
  }
  const { bundleCommand } = await import('../src/cmd/bundle.js')
  await bundleCommand({ cwd, ...plan })
} else if (command === 'github-bundle') {
  const options = {
    github: { type: 'string' },
    sha: { type: 'string' },
    tag: { type: 'string' },
    branch: { type: 'string' },
    directory: { type: 'string' },
    'package-manager': { type: 'string' },
    'package-manager-version': { type: 'string' },
    'no-lazy': { type: 'boolean' },
    mapping: { type: 'string' },
    manifests: { type: 'boolean' },
    output: { type: 'string', short: 'o' },
    format: { type: 'string' },
    scope: { type: 'string' },
    lockfile: { type: 'string' },
    'lockfile-only': { type: 'boolean' },
    conditions: { type: 'string' },
    mainFields: { type: 'string' },
    metro: { type: 'boolean' },
    vite: { type: 'boolean' },
    platforms: { type: 'string', multiple: true },
    jsx: { type: 'boolean' },
    flow: { type: 'boolean' },
    typescript: { type: 'boolean' },
    tsconfig: { type: 'string' },
    resources: { type: 'string' },
    define: { type: 'string', multiple: true },
    'package-json': { type: 'boolean' },
    next: { type: 'boolean' },
    'brotli-quality': { type: 'string' },
    generate: { type: 'string', multiple: true },
    'no-generate': { type: 'boolean' },
    'cargo-features': { type: 'string', multiple: true },
    'cargo-no-default-features': { type: 'boolean' },
    'cargo-all-features': { type: 'boolean' },
    'cargo-workspace': { type: 'boolean' },
    'cargo-manifests': { type: 'boolean' },
  }
  const parse = (args) => parseLeadingOptions(args, options, { valueFlags: valueFlagsOf(options), onError: fail })
  // `owner/name[/path]` is the first non-option argument where no --github precedes it, with options on either side.
  const rest = [...argv]
  const bare = parse(rest).github === undefined && rest.length > 0 ? argv.splice(argv.length - rest.length, 1)[0] : undefined
  const values = parse(argv)
  let { github } = values
  let path
  if (bare !== undefined) {
    if (github !== undefined || values.directory !== undefined) fail('Error: github-bundle takes owner/name[/path] or --github=owner/name [--directory=path], not both')
    const [owner, name, ...segments] = bare.split('/')
    if (name === undefined) fail(`Error: github-bundle: '${bare}' is not owner/name[/path], the repo to bundle`)
    github = `${owner}/${name}`
    path = segments.join('/') || undefined
  }
  if (github === undefined) fail('Error: github-bundle requires the repo to bundle: owner/name[/path], or --github=owner/name')
  if (values.sha !== undefined && values.tag !== undefined) fail('Error: github-bundle takes --sha or --tag, not both')
  if (values.tag !== undefined && values.branch !== undefined) fail('Error: github-bundle takes --tag or --branch, not both')
  if (values.generate !== undefined && values['no-generate']) fail('Error: github-bundle takes --generate or --no-generate, not both')
  const lockfileOnly = Boolean(values['lockfile-only'])
  // Before anything is fetched.
  const { bundleFormat } = await import('../src/cmd/output.js')
  try {
    bundleFormat('github-bundle: ', { lockfileOnly, lockfile: values.lockfile, output: values.output, brotliQuality: values['brotli-quality'], format: values.format })
  } catch (cause) {
    fail(`Error: ${cause.message}`)
  }
  const list = (value) => [value ?? []].flat().flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean)
  const brotliQuality = brotliQualityOption(values['brotli-quality'], fail)
  let define
  if (values.define !== undefined) {
    const { parseDefineFlags } = await import('../src/define.js')
    try {
      define = parseDefineFlags(null, values.define)
    } catch (cause) {
      fail(`Error: ${cause.message}`)
    }
  }
  let cargoFeatures
  if (values['cargo-features'] !== undefined) {
    const { parseFeatureList } = await import('../src/loaders/cargo.js')
    cargoFeatures = parseFeatureList(values['cargo-features'])
    if (cargoFeatures.length === 0) fail('Error: --cargo-features must list at least one feature')
  }
  const { setCacheDir } = await import('../src/vfs-bundle.js')
  setCacheDir(await cacheDir())
  const { githubBundleCommand } = await import('../src/cmd/github-bundle.js')
  await githubBundleCommand({
    github,
    sha: values.sha,
    tag: values.tag,
    branch: values.branch,
    directory: values.directory,
    path,
    packageManager: values['package-manager'],
    packageManagerVersion: values['package-manager-version'],
    // Lazy where the tree can be, unless stasis.config.json's lazyDependencies says not.
    lazy: values['no-lazy'] ? false : undefined,
    entries: argv.length === 0 ? undefined : argv,
    mappingFile: values.mapping,
    manifests: Boolean(values.manifests),
    output: values.output,
    format: values.format,
    lockfile: values.lockfile,
    lockfileOnly,
    scope: values.scope,
    conditions: list(values.conditions),
    mainFields: values.mainFields === undefined ? undefined : list(values.mainFields),
    metro: Boolean(values.metro),
    vite: Boolean(values.vite),
    platforms: list(values.platforms),
    jsx: Boolean(values.jsx),
    flow: Boolean(values.flow),
    typescript: Boolean(values.typescript),
    tsconfig: values.tsconfig,
    resources: values.resources === undefined ? undefined : list(values.resources),
    define,
    packageJSON: Boolean(values['package-json']),
    next: Boolean(values.next),
    // Detected without either, unless stasis.config.json's generatePrisma says not.
    generate: values['no-generate'] ? [] : values.generate === undefined ? undefined : list(values.generate),
    cargoFeatures,
    cargoNoDefaultFeatures: Boolean(values['cargo-no-default-features']),
    cargoAllFeatures: Boolean(values['cargo-all-features']),
    cargoWorkspace: Boolean(values['cargo-workspace']),
    cargoManifests: Boolean(values['cargo-manifests']),
    brotliQuality,
  })
} else if (command === 'add') {
  await import('../src/run-installed.js')
  await import('../src/run-archived.js')
  await addCli(argv, { label: 'stasis', fail })
} else if (command === 'build') {
  const options = {
    output: { type: 'string', short: 'o' },
    format: { type: 'string' },
    platform: { type: 'string' },
    babel: { type: 'boolean' },
    flow: { type: 'boolean' },
    minify: { type: 'boolean' },
    sourcemap: { type: 'boolean' },
    define: { type: 'string', multiple: true },
    external: { type: 'string', multiple: true },
    loader: { type: 'string', multiple: true },
    metro: { type: 'string' },
    'assets-dest': { type: 'string' },
    conditions: { type: 'string' },
    mainFields: { type: 'string' },
  }
  const values = parseLeadingOptions(argv, options, { valueFlags: valueFlagsOf(options), onError: fail })
  if (argv.length === 0) fail('Nothing to build: no bundle or lockfile given')
  const listOf = (flag) => {
    if (values[flag] === undefined) return undefined
    const list = values[flag].split(',').map((name) => name.trim()).filter(Boolean)
    if (list.length === 0) fail(`Error: --${flag} must list at least one name`)
    return list
  }
  if (values.metro !== undefined && !/^[^/,]+$/u.test(values.metro)) fail(`Error: --metro takes one platform to build for, e.g. --metro=ios (got '${values.metro}')`)
  if (values.flow && values.babel) fail('Error: --flow and --babel don\'t combine: the project\'s Babel config compiles Flow itself')
  if (argv.length > 2) fail('Error: build takes a bundle or lockfile and an optional entry point')
  if (values.format !== undefined && !['esm', 'cjs', 'iife'].includes(values.format)) {
    fail('Error: --format must be esm, cjs, or iife')
  }
  if (values.platform !== undefined && !['node', 'browser', 'neutral', 'hermes'].includes(values.platform)) {
    fail('Error: --platform must be node, browser, neutral, or hermes')
  }
  if (values.platform === 'hermes' && values.format === 'esm') {
    fail('Error: --platform=hermes cannot emit ESM; use --format=iife (the hermes default) or cjs')
  }
  if (!values.output) fail('Error: --output is required (a .js/.cjs/.mjs file, or a directory)')
  // Else --output=- would create a dir literally named `-`.
  if (values.output === '-') fail('Error: stasis build cannot stream to stdout; --output must be a .js/.cjs/.mjs file or a directory')
  // VALUE goes to esbuild verbatim, so must be valid JS (a JSON literal or an identifier).
  const define = {}
  for (const entry of values.define ?? []) {
    const eq = entry.indexOf('=')
    if (eq <= 0) fail(`Error: --define must be KEY=VALUE (got '${entry}')`)
    define[entry.slice(0, eq)] = entry.slice(eq + 1)
  }
  const loader = {}
  for (const entry of values.loader ?? []) {
    const colon = entry.indexOf(':')
    if (colon <= 0 || !entry.startsWith('.')) fail(`Error: --loader must be .EXT:LOADER (got '${entry}')`)
    loader[entry.slice(0, colon)] = entry.slice(colon + 1)
  }
  const { buildCommand } = await import('../src/cmd/build.js')
  await buildCommand({
    cwd: process.cwd(),
    artifact: argv[0],
    entry: argv[1],
    output: values.output,
    format: values.format,
    platform: values.platform,
    babel: Boolean(values.babel),
    flow: Boolean(values.flow),
    minify: values.minify,
    sourcemap: values.sourcemap,
    define,
    external: values.external ?? [],
    loader,
    metro: values.metro,
    assetsDest: values['assets-dest'],
    conditions: listOf('conditions'),
    mainFields: listOf('mainFields'),
  })
} else if (command === 'extract') {
  await import('../src/run-archived.js')
  await extractCli(argv, { label: 'stasis', fail })
} else if (command === 'diff') {
  const options = {
    stat: { type: 'boolean' },
    imports: { type: 'boolean' },
  }
  const values = parseLeadingOptions(argv, options, { onError: fail })
  // Bare `stasis diff` is reserved for a future content-level diff.
  if (!values.stat) fail('Error: stasis diff currently requires --stat')
  if (argv.length !== 2) fail('Error: stasis diff takes exactly two files (lockfile or bundle)')
  const { diffCommand } = await import('../src/cmd/diff.js')
  const { differences } = diffCommand({ cwd: process.cwd(), left: argv[0], right: argv[1], stat: true, imports: values.imports })
  process.exitCode = differences ? 1 : 0
} else if (command === 'prune') {
  await pruneCli(argv, { label: 'stasis', fail })
} else if (command === 'audit') {
  const options = { why: { type: 'boolean' }, 'why-deep': { type: 'boolean' }, 'why-full': { type: 'boolean' }, reason: { type: 'string' }, 'repo-advisories': { type: 'boolean' }, 'no-repo-advisories': { type: 'boolean' } }
  const values = parseLeadingOptions(argv, options, { valueFlags: valueFlagsOf(options), onError: fail })
  if (values['repo-advisories'] && values['no-repo-advisories']) fail('Error: --repo-advisories and --no-repo-advisories: give one')
  // With no file, planned now as a bare `stasis bundle` plans it, but built after the checks below.
  let plan
  if (argv.length === 0) {
    const cwd = process.cwd()
    const { bundlePlan, configEntries, readConfigEntries } = await import('../src/cmd/bundle-options.js')
    try {
      const config = readConfigEntries(cwd)
      const entries = configEntries(config)
      if (entries.length === 0) fail('Nothing to audit: no path to file given, nor entries in stasis.config.json to bundle')
      plan = { cwd, ...bundlePlan({ cwd, entries, values: {}, config }) }
    } catch (cause) {
      fail(`Error: ${cause.message}`)
    }
  }
  // A request a package: GitHub's anonymous rate wouldn't last a project, so without a token none is asked.
  const token = (await import('../src/cmd/tokens.js')).githubToken()
  if (values['repo-advisories'] && !token) fail('Error: --repo-advisories requires a GitHub token in GITHUB_TOKEN')
  const repoAdvisories = !values['no-repo-advisories'] && Boolean(token)
  const tokenless = !values['no-repo-advisories'] && !token
  let files = argv.map((f) => resolve(f))
  if (plan !== undefined) {
    const { buildCommandBundle } = await import('../src/cmd/bundle.js')
    files = [await warningsOnFailure(() => buildCommandBundle(plan))]
  }
  // Soldeer packages' and GitHub repos' advisories are their repository's; the client asks nothing else by itself.
  const github = (await import('@preventive/upstream/github.js')).createClient({ token })
  // Upstream answers from its cache without asking: a per-user directory, never one shared with less trusted jobs.
  const { setCacheDir } = await import('@preventive/upstream/npm.js')
  setCacheDir(await cacheDir())
  const { AuditError, EMOJI, audit, printAuditReport } = await import('../src/audit.js')
  // With no file, the lockfiles' packages the bundle doesn't hold are checked for malware too (npm's registry alone).
  let lockfile = null
  if (plan !== undefined) {
    try {
      lockfile = await (await import('../src/validate.js')).lockedNpmPackages(plan.cwd)
    } catch (cause) {
      console.error(`Lockfile not checked for malware: ${cause.message}`)
    }
  }
  let report
  try {
    // OSV is asked about npm packages too, never a private one (upstream checks each name is public).
    report = await audit(files, { why: Boolean(values.why), whyDeep: Boolean(values['why-deep']), whyFull: Boolean(values['why-full']), reason: values.reason, repoAdvisories, github, osv: true, lockfile })
  } catch (cause) {
    if (cause instanceof AuditError) fail(`Error: ${cause.message}`)
    throw cause
  }
  // The Linux console has no glyphs for emoji.
  const { capabilities, logos } = await import('../src/sixel.js')
  const terminal = await capabilities()
  const emoji = process.stdout.isTTY && process.env.TERM !== 'linux' ? EMOJI : null
  const notes = tokenless ? ['Repository advisories require GITHUB_TOKEN; continuing without them'] : []
  printAuditReport(report, { icons: terminal.sixel ? logos(terminal.cell, terminal.background) : emoji, notes })
  // Malware npm's registry tells of in any dependency fails it too, whatever --reason.
  process.exitCode = report.rows.length === 0 && report.npmMalware.length === 0 ? 0 : 1
} else if (command === 'validate') {
  // Exits 0 where the bundle is valid, 1 where it is invalid, 2 where a file it was to check went
  // unverified (unless --allow-unverified), and 3 where it refused the bundle, or failed.
  const refuse = (message) => {
    console.error(message)
    process.exit(3)
  }
  const misused = (message) => refuse(`${message}\nRun 'stasis --help' for usage.`)
  const values = parseLeadingOptions(argv, {
    github: { type: 'string' },
    sha: { type: 'string' },
    directory: { type: 'string' },
    'only-deps': { type: 'boolean' },
    lockfile: { type: 'string', multiple: true },
    'no-lockfile': { type: 'boolean' },
    'allow-unverified': { type: 'boolean' },
    'show-valid': { type: 'boolean' },
  }, {
    valueFlags: ['--github', '--sha', '--directory', '--lockfile'],
    onError: misused,
  })
  if (argv.length !== 1) misused('Error: stasis validate takes one bundle, stasis.lock.json or .stasis.tgz')
  if (values.lockfile !== undefined && values['no-lockfile']) misused('Error: --lockfile and --no-lockfile: give one')
  // Cached where `stasis audit` caches, each tree and package held to its id or integrity as it is read.
  const { createClient } = await import('@preventive/upstream/github.js')
  const { setCacheDir } = await import('@preventive/upstream/npm.js')
  setCacheDir(await cacheDir())
  const { githubToken, withNpmToken } = await import('../src/cmd/tokens.js')
  const { ValidateError, exitCodeOf, validate, printValidationReport } = await import('../src/validate.js')
  let report
  try {
    // Without --only-deps or --no-lockfile, a bundle with no repository or commit to read its code from is refused.
    report = await withNpmToken(undefined, () => validate(resolve(argv[0]), {
      client: createClient({ token: githubToken() }),
      github: values.github,
      sha: values.sha,
      directory: values.directory,
      own: !values['only-deps'],
      lockfile: values['no-lockfile'] ? false : values.lockfile?.map((path) => resolve(path)) ?? true,
    }))
  } catch (cause) {
    if (cause instanceof ValidateError) misused(`Error: ${cause.message}`)
    refuse(`Error: ${cause.message}`)
  }
  printValidationReport(report, { showValid: values['show-valid'] })
  process.exitCode = exitCodeOf(report, { allowUnverified: values['allow-unverified'] })
} else if (command === 'sbom') {
  const options = {
    format: { type: 'string' },
    output: { type: 'string', short: 'o' },
  }
  const values = parseLeadingOptions(argv, options, { valueFlags: valueFlagsOf(options), onError: fail })
  if (!values.format) fail('Error: stasis sbom requires --format=(spdx|cyclonedx)')
  if (!['spdx', 'cyclonedx'].includes(values.format)) fail('Error: --format must be spdx or cyclonedx')
  if (argv.length === 0) fail('Nothing to export: no lockfile or bundle given')
  const { sbomCommand } = await import('../src/cmd/sbom.js')
  sbomCommand({
    cwd: process.cwd(),
    files: argv,
    format: values.format,
    output: values.output,
  })
} else if (command === undefined) {
  usage()
} else {
  fail(`Error: unknown command '${command}'`)
}
