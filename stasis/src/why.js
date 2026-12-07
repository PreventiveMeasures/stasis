import { entryDirOf, hasNodeModulesSegment, moduleFileKey, nestedMap, upsert } from '@exodus/stasis-core/util'
import { isEvidenceFile } from './audit-corrections.js'
import { parseFile } from './parse.js'

// A host keeps all its files, a vendored copy's too.
export function* packageRecords(modules) {
  for (const [dir, record] of modules) {
    yield [dir, record]
    if (record.vendored === undefined) continue
    const held = new Map()
    for (const rel of Object.keys(record.files)) {
      const sub = entryDirOf(record.vendored, rel)
      if (sub === undefined) continue
      // A descriptor, so a contents-free bundle's locked values stay unread.
      Object.defineProperty(upsert(held, sub, () => Object.create(null)), rel.slice(sub.length + 1), Object.getOwnPropertyDescriptor(record.files, rel))
    }
    for (const [sub, files] of held) {
      const { name, version } = record.vendored[sub]
      yield [moduleFileKey(dir, sub), { name, version, ecosystem: record.ecosystem, vendoredIn: dir, files }]
    }
  }
}

// `--reason=build` takes every build's deps: `build` and each `*:build` (`bundle:metro:build`); `--reason=tool` and
// `--reason=test` alike (`run:tool`, `bundle:test`). Any other, itself.
const SUFFIXED_REASONS = new Set(['build', 'tool', 'test'])
export const reasonMatches = (filter, consumer) => consumer === filter || (SUFFIXED_REASONS.has(filter) && consumer.endsWith(`:${filter}`))

// Diamond dependencies compound into a combinatorial number of simple paths; a cut is marked, not silently dropped.
const PATH_CAP = 2000

// Build/runtime hubs everything imports: a chain stops at one, its head.
const TERMINAL_PACKAGES = new Set(['@babel/core', 'react-native', 'metro'])

const EMPTY_GRAPH = { adjRev: new Map(), srcImporters: new Map() }

// Evidence as reasonIndex counts it. A vendored copy is a module of its own, so a chain can end at it.
function moduleIndex(artifact) {
  const fileToDir = new Map()
  const dirInfo = new Map()
  for (const [dir, { name, version, files }] of packageRecords(artifact.modules)) {
    const evidence = new Set()
    for (const rel of Object.keys(files)) {
      const f = moduleFileKey(dir, rel)
      fileToDir.set(f, dir)
      if (isEvidenceFile(name ?? null, version ?? null, rel)) evidence.add(f)
    }
    dirInfo.set(dir, { name: name ?? null, version: version ?? null, dep: hasNodeModulesSegment(dir), evidence })
  }
  return { fileToDir, dirInfo }
}

function* fileEdges(imports) {
  for (const [, byParent] of imports) {
    for (const [parent, specifiers] of byParent) {
      for (const [, target] of specifiers) {
        for (const t of target instanceof Map ? target.values() : [target]) yield [parent, t]
      }
    }
  }
}

function bucketGraphs(edges, fileToDir, dirInfo, fileReasons) {
  const graphs = new Map()
  for (const [pf, tf] of edges) {
    const pd = fileToDir.get(pf)
    const td = fileToDir.get(tf)
    if (pd === undefined || td === undefined || pd === td) continue
    const tdi = dirInfo.get(td)
    if (!tdi.dep) continue
    // A manifest read (react-native scans its siblings' for Haste) or a corrected file is no dependency on the module.
    if (!isEvidenceFile(tdi.name, tdi.version, tf.slice(td.length + 1))) continue
    const buckets = fileReasons === null ? [''] : (fileReasons.get(pf) ?? [])
    const dep = dirInfo.get(pd).dep
    for (const bucket of buckets) {
      const graph = upsert(graphs, bucket, () => ({ adjRev: new Map(), srcImporters: new Map() }))
      upsert(dep ? graph.adjRev : graph.srcImporters, td, () => new Set()).add(dep ? pd : pf)
    }
  }
  return graphs
}

// null without a reason map (a single-consumer bundle, a lockfile): chains render bare.
export function invertReason(reason, name = (consumer) => consumer) {
  if (!reason) return null
  const byFile = new Map()
  for (const [consumer, list] of Object.entries(reason)) {
    if (!Array.isArray(list)) continue
    for (const f of list) upsert(byFile, f, () => new Set()).add(name(consumer))
  }
  return byFile
}

function pathsTo(adjRev, isHead, isTerminal, targetDir) {
  const results = []
  let truncated = false
  const inPath = new Set([targetDir])
  const walk = (node, suffix) => {
    if (results.length >= PATH_CAP) {
      truncated = true
      return
    }
    const terminal = isTerminal(node)
    if (isHead(node) || terminal) results.push(suffix)
    if (terminal) return
    for (const pred of adjRev.get(node) ?? []) {
      if (inPath.has(pred)) continue
      inPath.add(pred)
      walk(pred, [pred, ...suffix])
      inPath.delete(pred)
    }
  }
  walk(targetDir, [targetDir])
  return { results, truncated }
}

const chainKey = (c, i = 0) => c.slice(i).join('\0')
const renderChain = (c) => c.join(' -> ')

function orderChains(chains) {
  if (chains.length <= 1) return chains

  const arrange = (list, depth) => {
    if (list.length <= 1) return list
    return [...Map.groupBy(list, (c) => c[depth])]
      .map(([node, g]) => ({ node, g, max: Math.max(...g.map((c) => c.length)) }))
      .toSorted((a, b) => a.max - b.max || a.node.localeCompare(b.node))
      .flatMap(({ g }) => arrange(g, depth + 1))
  }

  const byHead = Map.groupBy(chains, (c) => c[0])

  const keys = new Set(chains.map((c) => chainKey(c)))
  const after = new Map([...byHead.keys()].map((h) => [h, new Set()]))
  for (const c of chains) {
    for (let i = 1; i < c.length; i++) if (c[i] !== c[0] && keys.has(chainKey(c, i))) after.get(c[0]).add(c[i])
  }

  const maxLen = new Map([...byHead].map(([h, g]) => [h, Math.max(...g.map((c) => c.length))]))
  const prefer = (a, b) => maxLen.get(a) - maxLen.get(b) || a.localeCompare(b)
  const remaining = new Set(byHead.keys())
  const out = []
  while (remaining.size > 0) {
    const free = [...remaining].filter((h) => after.get(h).isDisjointFrom(remaining))
    const head = (free.length > 0 ? free : [...remaining]).toSorted(prefer)[0]
    remaining.delete(head)
    out.push(...arrange(byHead.get(head), 1))
  }
  return out
}

function compressChains(chains) {
  const uniq = [...new Map(chains.map((c) => [renderChain(c), c])).values()]
  if (uniq.length <= 1) return uniq.map(renderChain)
  const sorted = orderChains(uniq)
  const target = sorted[0].at(-1)

  const revealed = new Set()
  const out = new Set()
  for (const c of sorted) {
    // >= 3 nodes, so `...` hides at least one.
    const at = c.keys().drop(1).find((i) => c.length - i >= 3 && revealed.has(chainKey(c, i)))
    out.add(at === undefined ? renderChain(c) : `${renderChain(c.slice(0, at + 1))} -> ... -> ${target}`)
    for (let i = 0; i <= (at ?? c.length - 1); i++) revealed.add(chainKey(c, i))
  }
  return [...out]
}

// The suffix's line already explains the pull-in; chains merely sharing a tail both stay, for compressChains.
function dropSuffixed(chains) {
  const keys = new Set(chains.map((c) => chainKey(c)))
  return chains.filter((c) => !c.keys().drop(1).some((i) => keys.has(chainKey(c, i))))
}

export function collectWhy(files, targetKeys, reasonFilter = null, { deep = false, full = false, consumerName } = {}) {
  const acc = new Map()
  const truncatedKeys = new Set()
  const addChain = (key, bucket, nodes) => nestedMap(nestedMap(acc, key), bucket).set(chainKey(nodes), nodes)

  for (const file of files) {
    const artifact = parseFile(file)
    if (!artifact.imports || artifact.imports.size === 0) continue

    const { fileToDir, dirInfo } = moduleIndex(artifact)
    const fileReasons = invertReason(artifact.reason, consumerName)
    const graphs = bucketGraphs(fileEdges(artifact.imports), fileToDir, dirInfo, fileReasons)
    const isTerminal = (node) => TERMINAL_PACKAGES.has(dirInfo.get(node)?.name)

    const dirsByKey = new Map()
    for (const [dir, info] of dirInfo) {
      if (!info.dep || !info.name || !info.version) continue
      const key = `${info.name}@${info.version}`
      if (targetKeys && !targetKeys.has(key)) continue
      upsert(dirsByKey, key, () => []).push(dir)
    }

    for (const [key, dirs] of dirsByKey) {
      for (const targetDir of dirs) {
        // As reasonIndex: a consumer importing it that recorded none of its evidence files is none.
        const own = fileReasons === null ? [''] : new Set(dirInfo.get(targetDir).evidence.values().flatMap((f) => fileReasons.get(f) ?? []))
        for (const bucket of own) {
          if (reasonFilter !== null && !reasonMatches(reasonFilter, bucket)) continue
          const { adjRev, srcImporters } = graphs.get(bucket) ?? EMPTY_GRAPH
          const isHead = (node) => srcImporters.has(node) || !adjRev.has(node)
          const { results, truncated } = pathsTo(adjRev, isHead, isTerminal, targetDir)
          if (truncated) truncatedKeys.add(key)
          // Bare where the filter names the one consumer; `build`'s keep theirs.
          for (const p of results) addChain(key, bucket === reasonFilter ? '' : bucket, p.map((d) => dirInfo.get(d)?.name ?? d))
        }
      }
    }
  }

  const byPkg = new Map()
  for (const [key, buckets] of acc) {
    const lines = [...buckets].toSorted(([a], [b]) => a.localeCompare(b)).flatMap(([bucket, found]) => {
      const chains = deep ? [...found.values()] : dropSuffixed([...found.values()])
      const rendered = full ? orderChains(chains).map(renderChain) : compressChains(chains)
      return bucket ? rendered.map((line) => `${bucket}: ${line}`) : rendered
    })
    byPkg.set(key, truncatedKeys.has(key) ? [...lines, `… (${PATH_CAP}+ paths, truncated)`] : lines)
  }
  return byPkg
}
