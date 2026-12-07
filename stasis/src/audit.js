import { packageRepo } from '@exodus/stasis-core/bundle-util'
import { dependencyEcosystem, moduleFileKey, NPM_DIRECTORY, sameGithub, upsert, withoutBom } from '@exodus/stasis-core/util'
import { advisories } from '@preventive/upstream/advisories.js'
import { compareVersions, valid } from '@preventive/upstream/semver.js'
import { isEvidenceFile } from './audit-corrections.js'
import { DIM, formatTable, painter } from './table.js'
import { parseFile, parseFileWithKind } from './parse.js'
import { logos } from './sixel.js'
import { collectWhy, invertReason, packageRecords, reasonMatches } from './why.js'

// OSV has a GitHub repo's advisories as a GitHub Action's.
const SOURCES = { npm: ['npm'], cargo: ['OSV'], composer: ['OSV', 'Packagist'], soldeer: ['Soldeer', 'GitHub'], github: ['OSV', 'GitHub'] }

// Asked nowhere: a registry's would be another package's, and a private name must not reach a public database.
const UNREGISTERED = {
  'cargo-git': 'a crate vendored from a git repository, not crates.io',
  'cargo-unknown': 'a vendored crate with no .cargo-checksum.json, which may be a git checkout, not crates.io\'s',
  [NPM_DIRECTORY]: 'an npm package installed from a directory, not the registry',
}

// `.gitmodules` branch `.` (the superproject's own) as 0.0.0, stasis's for a repo with none: ranges cover both.
const versionOf = (ecosystem, version) => (ecosystem === 'github' && version === '.' ? '0.0.0' : version)

// Unprefixed for npm, as collectWhy keys its chains; the others prefixed, as their names may be npm's too.
const keyOf = ({ ecosystem, name }, version) => `${ecosystem === 'npm' ? '' : `${ecosystem}:`}${name}@${version}`

const packageKey = (pkg, host) => (pkg.version === undefined ? `${pkg.ecosystem}:${pkg.name} in ${host}` : keyOf(pkg, pkg.version))

// A usage error: its message alone, never a stack.
export class AuditError extends Error {
  name = 'AuditError'
}

const isComposerDev = (version) => /^dev-|-dev$/iu.test(version.replace(/#.*$/su, ''))

function unaudited({ ecosystem, version, vendoredIn }) {
  if (version === undefined) return `a copy vendored in ${vendoredIn.join(', ')} whose package.json gives no version, so no advisory can be matched to it`
  if (Object.hasOwn(UNREGISTERED, ecosystem)) return UNREGISTERED[ecosystem]
  if (!Object.hasOwn(SOURCES, ecosystem)) return `no advisories are looked up for ${ecosystem}`
  if (ecosystem === 'composer' && isComposerDev(version)) return 'a Composer dev version, which no advisory database lists'
  return undefined
}

// Lowercase, as GitHub takes a name in any case. Every record counts, whether or not it carries code or a version.
function stampedRepos(artifact) {
  const stamped = new Set()
  if (artifact.repo?.private === true && artifact.repo.github !== undefined) stamped.add(artifact.repo.github.toLowerCase())
  for (const [dir, { name, ecosystem, repo }] of artifact.modules) {
    if (repo?.private !== true) continue
    stamped.add(repo.github.toLowerCase())
    if (dependencyEcosystem(dir, ecosystem) === 'github' && typeof name === 'string') stamped.add(name.toLowerCase())
  }
  return stamped
}

function packagesOf(file) {
  const { kind, artifact } = parseFileWithKind(file)
  const stamped = stampedRepos(artifact)
  const packages = auditedRecords(artifact.modules).map(({ name, version, ecosystem, repo, files, host }) => {
    if (host !== undefined) return { ecosystem, name, version, vendoredIn: host }
    if (ecosystem === 'github') return { ecosystem, name, version, ...(stamped.has(name.toLowerCase()) && { private: true }) }
    let github = repo?.github
    if (github === undefined && ecosystem === 'npm' && kind === 'bundle') github = manifestRepo(files['package.json'])
    return { ecosystem, name, version, ...(github === undefined ? {} : { github }) }
  }).toArray()
  return { packages, stamped }
}

export const collectPackagesFromFile = (file) => packagesOf(file).packages

// First-party code never reaches a public registry.
function* auditedRecords(modules) {
  for (const [dir, { name, version, ecosystem: tagged, repo, files, vendoredIn }] of packageRecords(modules)) {
    const ecosystem = dependencyEcosystem(dir, tagged)
    if (ecosystem === undefined || !name || (!version && vendoredIn === undefined)) continue
    const evidence = Object.keys(files).filter((rel) => isEvidenceFile(name, version ?? null, rel, ecosystem))
    if (evidence.length === 0) continue
    const host = vendoredIn === undefined ? undefined : modules.get(vendoredIn)
    yield {
      dir, name, ecosystem, repo, files, evidence,
      version: version === undefined ? undefined : versionOf(ecosystem, version),
      host: host === undefined ? undefined : `${host.name}@${host.version}`,
    }
  }
}

// Node reads package.json past a byte order mark, which a bundle keeps in the text.
function manifestRepo(text) {
  if (typeof text !== 'string') return undefined
  try {
    return packageRepo(JSON.parse(withoutBom(text)))?.github
  } catch {
    return undefined
  }
}

const byNumbers = new Intl.Collator('en', { numeric: true }).compare
const byVersion = (a, b) => (valid(a) && valid(b) ? compareVersions(a, b) : byNumbers(a, b))

export function collectPackages(files) {
  const byKey = new Map()
  const repos = new Map()
  const stamped = new Set()
  for (const file of files) {
    const { packages, stamped: ofFile } = packagesOf(file)
    for (const repo of ofFile) stamped.add(repo)
    for (const { github, vendoredIn, private: _private, ...pkg } of packages) {
      const entry = upsert(byKey, packageKey(pkg, vendoredIn), () => ({ pkg, hosts: new Set(), only: true }))
      if (vendoredIn === undefined) entry.only = false
      else entry.hosts.add(vendoredIn)
      if (github === undefined) continue
      const name = `${pkg.ecosystem}:${pkg.name}`
      const known = repos.get(name)
      // The first spelling stands.
      if (known === undefined) repos.set(name, github)
      else if (known !== null && !sameGithub(known, github)) repos.set(name, null)
    }
  }
  return [...byKey.values()]
    .map(({ pkg, hosts, only }) => {
      const github = repos.get(`${pkg.ecosystem}:${pkg.name}`)
      const isPrivate = pkg.ecosystem === 'github' && stamped.has(pkg.name.toLowerCase())
      return { ...pkg, ...(github ? { github } : {}), ...(isPrivate && { private: true }), ...(hosts.size === 0 ? {} : { vendoredIn: [...hosts].toSorted(), vendoredOnly: only }) }
    })
    .toSorted((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name) || byVersion(a.version, b.version))
}

// By evidence files alone: webpack shipping only ws's noop browser.js stub is no reason for ws.
export function reasonIndex(files) {
  const artifacts = files.map((file) => parseFile(file))
  const recorders = new Set(artifacts.flatMap(({ reason }) => Object.keys(reason ?? {}).filter((consumer) => Array.isArray(reason[consumer]))))
  const renamed = recorders.has('bundle:metro') && !recorders.has('metro')
  const name = (consumer) => (renamed && consumer === 'bundle:metro' ? 'metro' : consumer)
  const byPkg = new Map()
  for (const artifact of artifacts) {
    const fileReasons = invertReason(artifact.reason, name)
    if (!fileReasons) continue
    const fileToPkgs = new Map()
    for (const record of auditedRecords(artifact.modules)) {
      for (const rel of record.evidence) upsert(fileToPkgs, moduleFileKey(record.dir, rel), () => []).push(packageKey(record, record.host))
    }
    for (const [f, recorded] of fileReasons) {
      for (const key of fileToPkgs.get(f) ?? []) {
        const set = upsert(byPkg, key, () => new Set())
        for (const consumer of recorded) set.add(consumer)
      }
    }
  }
  return { byPkg, consumers: new Set([...recorders].map(name)), name }
}

const SEVERITY_ORDER = { malware: 0, critical: 1, high: 2, moderate: 3, low: 4, info: 5, none: 6 }

// Bundler plugins (unlisted) first; a run of an entry's reason (`run:build`) as `run`.
const CONSUMER_RANK = { run: 1, add: 2, extra: 3 }
const consumerRank = (c) => CONSUMER_RANK[c] ?? (c.startsWith('run:') ? CONSUMER_RANK.run : 0)
const byConsumerOrder = (a, b) => consumerRank(a) - consumerRank(b) || a.localeCompare(b)

// collectWhy follows npm's import graph alone (filtering by `reasonFilter` itself): other ecosystems keep consumers.
function reasonCell(adv, reasonsByPkg, whyByPkg, reasonFilter) {
  const chains = whyByPkg !== null && adv.ecosystem === 'npm'
  const source = chains ? whyByPkg : reasonsByPkg
  const parts = new Set(adv.versions.flatMap((v) => [...(source.get(keyOf(adv, v)) ?? [])]))
  if (chains) {
    // Grouping re-unites a consumer's lines split across versions; within a group collectWhy's order stands.
    const byConsumer = Map.groupBy(parts, (line) => /^(.*?): /su.exec(line)?.[1] ?? '')
    return [...byConsumer.keys()].toSorted(byConsumerOrder).flatMap((c) => byConsumer.get(c)).join('\n')
  }
  return [...parts].filter((c) => !reasonFilter || reasonMatches(reasonFilter, c)).toSorted(byConsumerOrder).join(', ')
}

function installedCell(adv, version, vendoredByKey) {
  const pkg = vendoredByKey.get(keyOf(adv, version))
  if (pkg?.vendoredIn === undefined) return version
  return `${version} (${pkg.vendoredOnly ? '' : 'also '}vendored in ${pkg.vendoredIn.join(', ')})`
}

const severityRank = (row) => SEVERITY_ORDER[row.severity] ?? 99
const byText = (a, b) => (a === b ? 0 : a < b ? -1 : 1)

export function flattenAdvisories(found, reasonsByPkg = new Map(), whyByPkg = null, reasonFilter = null, vendoredByKey = new Map()) {
  const rows = []
  for (const adv of found) {
    const reason = reasonCell(adv, reasonsByPkg, whyByPkg, reasonFilter)
    if (reasonFilter && reason === '') continue
    rows.push({
      ecosystem: adv.ecosystem,
      package: adv.name,
      installed: adv.versions.map((v) => installedCell(adv, v, vendoredByKey)).join(', '),
      vulnerable: adv.range ?? '',
      severity: adv.malware ? 'malware' : adv.severity ?? '',
      title: adv.title ?? '',
      id: adv.id,
      source: adv.source,
      reason,
    })
  }
  return rows.toSorted((a, b) => severityRank(a) - severityRank(b) || byText(a.package, b.package) || byText(a.ecosystem, b.ecosystem) || (a.title < b.title ? -1 : 1))
}

export async function audit(files, { why = false, whyDeep = false, whyFull = false, reason = null, repoAdvisories = false, github, osv = false, lockfile = null } = {}) {
  files = files.map((file) => parseFile(file))
  why = why || whyDeep || whyFull
  const { byPkg: reasons, consumers, name: consumerName } = reasonIndex(files)
  if (reason) {
    reason = consumerName(reason)
    if (!consumers.values().some((consumer) => reasonMatches(reason, consumer))) {
      const known = [...consumers].toSorted(byConsumerOrder)
      throw new AuditError(`--reason=${reason}: ${known.length === 0
        ? 'the files record no consumers (only a bundle does)'
        : `no file records that consumer; they record ${known.join(', ')}`}`)
    }
  }
  const all = collectPackages(files)
  const packages = reason ? all.filter((pkg) => reasons.get(packageKey(pkg, pkg.vendoredIn?.[0]))?.values().some((consumer) => reasonMatches(reason, consumer))) : all
  const skipped = packages.map((pkg) => ({ ...pkg, because: unaudited(pkg) })).filter((pkg) => pkg.because !== undefined)
  const asked = packages.filter((pkg) => unaudited(pkg) === undefined)
  // Malware is looked for in every npm dependency, whatever `reason`, and in `lockfile`'s too.
  const keyOfPkg = (pkg) => keyOf(pkg, pkg.version)
  const own = new Set(packages)
  const byKey = new Map(all.filter((pkg) => !own.has(pkg) && pkg.ecosystem === 'npm' && unaudited(pkg) === undefined).map((pkg) => [keyOfPkg(pkg), pkg]))
  const askedKeys = new Set(asked.map(keyOfPkg))
  const lockedOnly = new Map()
  for (const one of lockfile === null ? [] : [lockfile].flat()) {
    const named = one.name ?? one.path.split(/[/\\]/u).at(-1)
    for (const { name, version } of one.packages) {
      const pkg = { ecosystem: 'npm', name, version }
      const key = keyOfPkg(pkg)
      if (askedKeys.has(key) || (byKey.has(key) && !lockedOnly.has(key))) continue
      byKey.set(key, pkg)
      upsert(lockedOnly, key, () => new Set()).add(named)
    }
  }
  const others = [...byKey.values()]
  if (asked.length === 0 && others.length === 0) {
    return { packages, skipped, advisories: [], rows: [], npmMalware: [], why, whyDeep, whyFull, reason }
  }
  // `internal` to advisories(): asked of its repository alone, its name never sent to OSV.
  const query = (list) => list.map(({ version, vendoredIn: _in, vendoredOnly: _only, private: isPrivate, ...pkg }) => ({ ...pkg, versions: [version], ...(isPrivate && { internal: true }) }))
  let result, elsewhere
  try {
    ;[result, elsewhere] = await Promise.all([
      // No row shows its aliases: GitHub's record of a GHSA, which tells them from those OSV joins it with, isn't read.
      asked.length > 0 ? advisories(query(asked), { repoAdvisories, github, osv, githubAliases: false }) : [],
      others.length > 0 ? advisories(query(others)) : [],
    ])
  } catch (cause) {
    // Refused input or a malformed answer is an assertion that says so itself.
    if (cause?.code === 'ERR_ASSERTION') throw cause
    const sources = new Set([...asked.flatMap((pkg) => (pkg.private ? ['GitHub'] : SOURCES[pkg.ecosystem])), ...(others.length > 0 ? ['npm'] : []), ...(osv && asked.some((pkg) => pkg.ecosystem === 'npm') ? ['OSV'] : []), ...(repoAdvisories ? ['GitHub'] : [])])
    throw new Error(`${[...sources].join('/')} advisories request failed: ${cause.message}`, { cause })
  }
  const vendoredOf = (list) => new Map(list.filter((pkg) => pkg.vendoredIn !== undefined).map((pkg) => [keyOfPkg(pkg), pkg]))
  // The registry's records, not OSV's.
  const malware = [...result, ...elsewhere].filter((adv) => adv.malware && adv.source === 'registry')
  const npmMalware = malware.length === 0 ? [] : flattenAdvisories(malware, new Map([...reasons, ...lockedOnly]), null, null, vendoredOf([...asked, ...others]))
  // --why's chains REPLACE the consumers of npm's advisories.
  let whyByPkg = null
  if (why) {
    const targetKeys = new Set(result.filter((adv) => adv.ecosystem === 'npm').flatMap((adv) => adv.versions.map((v) => keyOf(adv, v))))
    whyByPkg = collectWhy(files, targetKeys, reason, { deep: whyDeep, full: whyFull, consumerName })
  }
  const rows = flattenAdvisories(result, reasons, whyByPkg, reason, vendoredOf(asked))
  return { packages, skipped, advisories: result, rows, npmMalware, why, whyDeep, whyFull, reason }
}

// An advisory without a severity (RustSec's) is `unrated`.
const SEVERITY_TONES = { malware: ['bold', 'white', 'bgRed'], critical: ['bold', 'magenta'], high: ['bold', 'red'], moderate: 'yellow', low: 'cyan', info: DIM, none: DIM, unrated: DIM }
const severityOf = (row) => row.severity || 'unrated'

const WRAPPED = ['title', 'reason', 'vulnerable', 'installed']

function alertStats(rows, paint) {
  const count = `${rows.length} alert${rows.length === 1 ? '' : 's'}`
  if (rows.length === 0) return paint(['bold', 'green'], count)
  const bySeverity = Map.groupBy(rows, severityOf)
  return `${paint('bold', count)} (${[...bySeverity].map(([severity, list]) => paint(SEVERITY_TONES[severity], badge(paint, severity, `${list.length} ${severity}`))).join(', ')})`
}

const badge = (paint, severity, text = severity) => (severity === 'malware' && paint.colors ? ` ${text} ` : text)

// Packagist's, standing for an advisory only where OSV has none, has no icon.
const SOURCE_LOGOS = { registry: 'npm', repository: 'github', osv: 'osv' }
// Keyed as sixel.js logos()'s are.
export const EMOJI = { npm: '📦', github: '🐙', osv: '🌐' }
// As wide as sixel.js logos() picks icons, and as an emoji is.
const ICON_CELLS = 2
// The cursor saved and put back, as a terminal may leave it below the image, then moved past the icon's cells, as text
// written over them would erase it.
const drawIcon = (icon) => (icon.startsWith('\x1bP') ? `\x1b7${icon}\x1b8\x1b[${ICON_CELLS}C` : icon)
// So a terminal moving the cursor below an image never scrolls, which would put the cursor back a line off.
const ROOM_BELOW = '\n\n\x1b[2A'

export function printAuditReport({ packages, skipped = [], rows, npmMalware = [], why = false, reason = null }, { out = process.stdout, err = process.stderr, colors, width = out.isTTY ? out.columns : undefined, icons: given = false, notes = [] } = {}) {
  const icons = given === true ? logos() : given || null
  const paintOut = painter(out, colors)
  const paintErr = painter(err, colors)
  for (const note of notes) err.write(`${paintErr('yellow', note)}\n`)
  const scanned = `Scanned ${packages.length} package${packages.length === 1 ? '' : 's'}${reason ? ` recorded by ${reason}` : ''}`
  if (packages.length === 0) {
    err.write(`${scanned}\n${paintErr('yellow', reason ? `No dependencies recorded by ${reason}` : 'No dependencies found in the input files')}\n`)
    printMalware(npmMalware, err, paintErr)
    return
  }
  if (rows.length > 0) {
    const columns = ['severity', ...(rows.some((r) => r.ecosystem !== 'npm') ? ['ecosystem'] : []), 'package', 'installed', 'vulnerable', 'title', 'id']
    // Under --reason without --why, every cell would be that consumer, unless it is `build`, which matches several.
    if (rows.some((r) => r.reason) && !(reason && !why && rows.every((r) => r.reason === reason))) columns.splice(columns.indexOf('installed') + 1, 0, 'reason')
    const iconOf = (row) => icons?.[SOURCE_LOGOS[row.source]]
    const paint = (text, column, row) => {
      if (column === 'id' && iconOf(row)) return drawIcon(iconOf(row)) + text.slice(ICON_CELLS)
      if (column === 'severity') return paintOut(SEVERITY_TONES[row.severity.trim()], text)
      if (column === 'package') return paintOut('bold', text)
      if (column === 'reason' && why) return text.replaceAll(/(?<=^| )(?:->|\.\.\.)(?= |$)/gu, (arrow) => paintOut(DIM, arrow))
      return text
    }
    const table = formatTable(rows.map((row) => ({ ...row, severity: badge(paintOut, severityOf(row)), ...(icons && { id: `${' '.repeat(ICON_CELLS)} ${row.id}` }) })), columns, {
      multiline: why ? ['reason'] : [],
      wrap: WRAPPED,
      width,
      paint,
      paintHeader: (text) => paintOut('bold', text),
      paintFrame: (text) => paintOut(DIM, text),
    })
    out.write(`${icons ? table.split('\n').map((line) => (line.includes('\x1bP') ? ROOM_BELOW + line : line)).join('\n') : table}\n`)
  }
  if (skipped.length > 0) {
    const named = (pkg) => `${pkg.ecosystem} ${pkg.name}${pkg.version === undefined ? '' : `@${pkg.version}`}`
    const lines = aligned(skipped.map((pkg) => [named(pkg), paintErr(DIM, pkg.because)]))
    err.write(`${rows.length > 0 ? '\n' : ''}${paintErr('yellow', 'Not audited:')}\n${lines}\n`)
  }
  err.write(`${rows.length > 0 || skipped.length > 0 ? '\n' : ''}${scanned}: ${alertStats(rows, paintErr)}\n`)
  printMalware(npmMalware, err, paintErr)
}

function printMalware(rows, err, paint) {
  if (rows.length === 0) return
  const packages = new Set(rows.map((row) => `${row.package}@${row.installed}`)).size
  const lines = aligned(rows.map((row) => [`${row.package} ${row.installed}`, row.id, row.title, ...(row.reason ? [paint(DIM, row.reason)] : [])]))
  err.write(`\n${paint(SEVERITY_TONES.malware, badge(paint, 'malware'))} in ${packages} dependenc${packages === 1 ? 'y' : 'ies'}:\n${lines}\n`)
}

function aligned(rows) {
  const widths = []
  for (const cells of rows) for (const [i, cell] of cells.entries()) widths[i] = Math.max(widths[i] ?? 0, cell.length)
  return rows.map((cells) => `  ${cells.map((cell, i) => (i < cells.length - 1 ? cell.padEnd(widths[i]) : cell)).join('  ')}`).join('\n')
}
