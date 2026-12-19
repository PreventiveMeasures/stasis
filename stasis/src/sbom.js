import { compareVersions, valid } from '@preventive/upstream/semver.js'
import { dependencyEcosystem } from '@exodus/stasis-core/util'
import pkg from '../package.json' with { type: 'json' }

// Free of disk and brotli: the CLI's glue is src/cmd/sbom.js.

const DEFAULT_TOOL = { name: '@exodus/stasis', version: pkg.version, vendor: 'Exodus Movement, Inc.' }

const newUuid = () => globalThis.crypto.randomUUID()

// `soldeer` has no purl type; `cargo-git`, `cargo-unknown` and `npm:directory` may not be registry packages.
const PURL_TYPES = new Set(['npm', 'composer', 'cargo', 'github'])

// For a pre-`ecosystem` artifact; Composer's vendor packages live outside `node_modules`.
function classifyScope(ecosystem, dir) {
  if (dir === '.') return 'workspace'
  if (ecosystem === 'composer') return 'dependency'
  return dir.split('/').includes('node_modules') ? 'dependency' : 'workspace'
}

function splitName(ecosystem, name) {
  const namespaced = ecosystem === 'composer' || ecosystem === 'github' || ((ecosystem === 'npm' || ecosystem === 'npm:directory') && name.startsWith('@'))
  const slash = name.indexOf('/')
  if (!namespaced || slash === -1) return { group: undefined, name }
  return { group: name.slice(0, slash), name: name.slice(slash + 1) }
}

// Per the purl spec: segments percent-encoded (npm's `@` -> `%40`), Composer and GitHub names lowercased.
export function buildPurl(ecosystem, rawName, version) {
  if (!PURL_TYPES.has(ecosystem)) return null
  const { group, name } = splitName(ecosystem, ecosystem === 'composer' || ecosystem === 'github' ? rawName.toLowerCase() : rawName)
  const namespace = group ? `${encodeURIComponent(group)}/` : ''
  const at = version == null ? '' : `@${encodeURIComponent(version)}`
  return `pkg:${ecosystem}/${namespace}${encodeURIComponent(name)}${at}`
}

function compareComponents(a, b) {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1
  // As '': comparing raw undefined would be order-unstable.
  const [av, bv] = [a.version ?? '', b.version ?? '']
  if (av !== bv) {
    if (valid(av) && valid(bv)) return compareVersions(av, bv)
    return av < bv ? -1 : 1
  }
  return a.ecosystem < b.ecosystem ? -1 : a.ecosystem > b.ecosystem ? 1 : 0
}

// A vendored copy gets a purl only beside a version (Next.js's React copy, `react-builtin`, names no release).
export function collectComponents(artifacts) {
  const seen = new Map()
  for (const artifact of artifacts) {
    // An artifact where no bucket carries `ecosystem` predates the field: classifyScope tells deps apart.
    const tagged = artifact.modules.values().some((m) => m.ecosystem !== undefined)
    const fileEcosystem = artifact.formats?.values?.().some((format) => format === 'php') ? 'composer' : 'npm'
    for (const [dir, { name, version, ecosystem, vendored }] of artifact.modules) {
      if (!name) continue
      // An untagged node_modules bucket is npm's, as core reads it, beside tagged ones too (an older artifact's).
      const known = dependencyEcosystem(dir, ecosystem)
      const eco = known ?? fileEcosystem
      const scope = known !== undefined ? 'dependency' : tagged ? 'workspace' : classifyScope(fileEcosystem, dir)
      if (!version && scope !== 'workspace') continue
      const key = `${eco} ${name} ${version ?? ''}`
      if (!seen.has(key)) seen.set(key, { name, version: version ?? undefined, scope, ecosystem: eco, purl: buildPurl(eco, name, version) })
      const component = seen.get(key)
      if (scope === 'workspace') component.scope = 'workspace'
      for (const [sub, v] of Object.entries(vendored ?? {})) {
        component.vendored ??= new Map()
        if (component.vendored.has(sub)) continue
        component.vendored.set(sub, { dir: sub, name: v.name, version: v.version, ecosystem: eco, purl: v.version === undefined ? null : buildPurl(eco, v.name, v.version) })
      }
    }
  }
  for (const component of seen.values()) {
    if (component.vendored) component.vendored = [...component.vendored.values()].toSorted((a, b) => (a.dir < b.dir ? -1 : 1))
  }
  return [...seen.values()].toSorted(compareComponents)
}

function selectPrimary(components) {
  const workspace = components.filter((c) => c.scope === 'workspace')
  const primary = workspace.length === 1 ? workspace[0] : null
  return { primary, rest: primary ? components.filter((c) => c !== primary) : components, workspace }
}

const isoSeconds = (date) => date.toISOString().replace(/\.\d{3}Z$/u, 'Z')

// Unique by construction: the purl, else the dedup key.
const bomRef = (c) => c.purl ?? `${c.ecosystem}:${c.name}${c.version == null ? '' : `@${c.version}`}`

export function toSpdx(components, { tool = DEFAULT_TOOL, now = new Date(), uuid = newUuid() } = {}) {
  const { primary, rest, workspace } = selectPrimary(components)
  const ordered = primary ? [primary, ...rest] : components
  const ids = new Map(ordered.map((c, i) => [c, `SPDXRef-Package-${i}`]))

  const spdxPackage = (id, c, purpose, extra = {}) => ({
    SPDXID: id,
    name: c.name,
    ...(c.version == null ? {} : { versionInfo: c.version }),
    ...extra,
    downloadLocation: 'NOASSERTION',
    filesAnalyzed: false,
    ...(c.purl && {
      externalRefs: [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: c.purl }],
    }),
    primaryPackagePurpose: purpose,
  })
  const packages = ordered.map((c) => spdxPackage(ids.get(c), c, c.scope === 'workspace' ? 'APPLICATION' : 'LIBRARY'))
  const vendored = ordered.flatMap((c) => (c.vendored ?? []).map((v, i) => ({ host: c, v, id: `${ids.get(c)}-Vendored-${i}` })))
  for (const { v, id } of vendored) packages.push(spdxPackage(id, v, 'LIBRARY', { packageFileName: v.dir }))

  const relationships = []
  const relate = (spdxElementId, relatedSpdxElement, relationshipType) => relationships.push({ spdxElementId, relatedSpdxElement, relationshipType })
  if (primary) {
    relate('SPDXRef-DOCUMENT', ids.get(primary), 'DESCRIBES')
    for (const c of rest) if (c.scope === 'dependency') relate(ids.get(primary), ids.get(c), 'DEPENDS_ON')
  } else {
    for (const c of workspace.length > 0 ? workspace : ordered) relate('SPDXRef-DOCUMENT', ids.get(c), 'DESCRIBES')
  }
  for (const { host, id } of vendored) relate(ids.get(host), id, 'CONTAINS')

  const docName = primary
    ? (primary.version == null ? primary.name : `${primary.name}@${primary.version}`)
    : 'stasis-sbom'
  return {
    spdxVersion: 'SPDX-2.3',
    dataLicense: 'CC0-1.0',
    SPDXID: 'SPDXRef-DOCUMENT',
    name: docName,
    documentNamespace: `https://spdx.org/spdxdocs/${encodeURIComponent(docName)}-${uuid}`,
    creationInfo: {
      created: isoSeconds(now),
      creators: [`Tool: ${tool.name}-${tool.version}`, `Organization: ${tool.vendor}`],
    },
    packages,
    relationships,
  }
}

export function toCyclonedx(components, { tool = DEFAULT_TOOL, now = new Date(), uuid = newUuid() } = {}) {
  const { primary, rest } = selectPrimary(components)
  const component = (c, type, ref, tail) => {
    const { group, name } = splitName(c.ecosystem, c.name)
    return {
      type,
      'bom-ref': ref,
      ...(group && { group }),
      name,
      ...(c.version == null ? {} : { version: c.version }),
      ...(c.purl && { purl: c.purl }),
      ...tail,
    }
  }
  const toComponent = (c) => component(c, c.scope === 'workspace' ? 'application' : 'library', bomRef(c),
    c.vendored && { components: c.vendored.map((v) => toVendoredComponent(c, v)) })
  // The directory as a purl subpath keeps two copies of one package apart (Next.js's loader-utils2 and loader-utils3).
  const toVendoredComponent = (host, v) => component(v, 'library', `${bomRef(host)}#${v.dir}`, { evidence: { occurrences: [{ location: v.dir }] } })

  const doc = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${uuid}`,
    version: 1,
    metadata: {
      timestamp: isoSeconds(now),
      // Not the flat tools array, deprecated in 1.5 and removed in 1.6.
      tools: { components: [{ type: 'application', publisher: tool.vendor, name: tool.name, version: tool.version }] },
      ...(primary && { component: toComponent(primary) }),
    },
    components: rest.map(toComponent),
  }
  if (primary) {
    const dependsOn = rest.filter((c) => c.scope === 'dependency').map(bomRef)
    doc.dependencies = [{ ref: bomRef(primary), dependsOn }]
  }
  return doc
}

export function generateSbom(format, components, options) {
  if (format === 'spdx') return toSpdx(components, options)
  if (format === 'cyclonedx') return toCyclonedx(components, options)
  throw new Error(`sbom: format must be spdx or cyclonedx, got ${format}`)
}

export function sbom(format, artifacts, options) {
  return generateSbom(format, collectComponents(artifacts), options)
}
