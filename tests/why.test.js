import { test } from 'node:test'
import { join } from 'node:path'

import { collectWhy, reasonMatches } from '../stasis/src/why.js'
import { reasonIndex } from '../stasis/src/audit.js'
import { writeBundleJson, writeJson } from './files.helper.js'
import { withTmp } from './tmp.helper.js'

// A bundle written in `dir` of what `imports` tells: chains (`e -> a -> b`) of nodes, each a package's index.js, or its
// file named after it (`ws/browser.js`). A package nothing imports is a source, src/<it>.js, unless scope is
// 'node_modules', which holds no source; any other is in node_modules, at the version `versions` gives it, else 1.0.0.
// `reason` maps each consumer to the nodes it recorded (`e a b`). -> the bundle's path
const writeGraph = (dir, { imports, reason, scope = 'full', versions = {} }) => {
  const chains = imports.map((chain) => chain.split(' -> '))
  const parse = (node) => {
    const [, name, file = 'index.js'] = node.match(/^((?:@[^/]+\/)?[^/]+)(?:\/(.+))?$/u)
    return { name, file }
  }
  const imported = new Set(chains.flatMap((chain) => chain.slice(1)).map((node) => parse(node).name))
  const files = {}
  const modules = {}
  const fileOf = (node) => {
    const { name, file } = parse(node)
    if (scope === 'full' && !imported.has(name)) {
      files[`src/${name}.js`] = ''
      return `src/${name}.js`
    }
    modules[`node_modules/${name}`] ??= { name, version: versions[name] ?? '1.0.0', files: {} }
    modules[`node_modules/${name}`].files[file] = ''
    return `node_modules/${name}/${file}`
  }
  const edges = {}
  for (const chain of chains) {
    const paths = chain.map(fileOf)
    for (const [i, parent] of paths.slice(0, -1).entries()) (edges[parent] ??= {})[chain[i + 1]] = paths[i + 1]
  }
  const recorded = reason && Object.fromEntries(Object.entries(reason).map(([consumer, nodes]) => [consumer, nodes.split(' ').map(fileOf)]))
  const path = join(dir, 'stasis.code.br')
  writeBundleJson(path, {
    version: 1, config: { scope }, formats: {}, imports: { '*': edges }, modules, reason: recorded,
    ...(scope === 'full' && { entries: Object.keys(files), sources: { '.': { name: 'top', version: '1.0.0', files } } }),
  })
  return path
}

// What collectWhy() tells of `target` (`<name>@<version>`) alone in the bundle `file`.
const whyOf = (file, target, { filter = null, ...options } = {}) => collectWhy([file], new Set([target]), filter, options).get(target)

// A test that collectWhy() tells `lines` of `target` in the bundle of a graph.
const testWhy = (name, { target, lines, filter, deep, full, ...graph }) => test(`collectWhy ${name}`, withTmp((t, tmp) => {
  t.assert.deepStrictEqual(whyOf(writeGraph(tmp, graph), target, { filter, deep, full }), lines)
}))

// --- the reasons chains are told for ---

// deep, as the default would drop `run: a -> b -> c`, whose suffix b -> c is a chain of run's own.
const TWO_ENTRIES = {
  imports: ['runEntry -> a -> b -> c', 'runEntry -> b', 'wpEntry -> b', 'wpEntry -> x -> c'],
  reason: { run: 'runEntry a b c', webpack: 'wpEntry b x c' },
  target: 'c@1.0.0',
  deep: true,
}

testWhy('prefixes each chain with its head\'s top-level importer reasons', {
  ...TWO_ENTRIES,
  lines: ['run: b -> c', 'run: a -> b -> c', 'webpack: b -> c', 'webpack: x -> c'],
})

testWhy('with a reason filter keeps only that consumer\'s chains', {
  ...TWO_ENTRIES,
  filter: 'run',
  lines: ['b -> c', 'a -> b -> c'], // of one consumer, so with no prefix
})

test('collectWhy keeps a namespaced consumer (`bundle:metro`) apart from `bundle`', withTmp((t, tmp) => {
  const file = writeGraph(tmp, {
    imports: ['entry -> a -> c', 'entry -> b -> c'],
    reason: { 'bundle': 'entry a c', 'bundle:metro': 'entry b c' },
  })
  t.assert.deepStrictEqual(whyOf(file, 'c@1.0.0'), ['bundle: a -> c', 'bundle:metro: b -> c'])
  t.assert.deepStrictEqual(whyOf(file, 'c@1.0.0', { filter: 'bundle:metro' }), ['b -> c'])
}))

test('collectWhy with the `build` filter takes `build` and each `*:build`, naming all but `build`', withTmp((t, tmp) => {
  const file = writeGraph(tmp, {
    imports: ['entry -> a -> c', 'entry -> b -> c', 'entry -> d -> c'],
    reason: { 'build': 'entry a c', 'bundle:metro:build': 'entry b c', 'prebuild': 'entry d c' },
  })
  t.assert.deepStrictEqual(whyOf(file, 'c@1.0.0', { filter: 'build' }), ['a -> c', 'bundle:metro:build: b -> c'])
  t.assert.deepStrictEqual(whyOf(file, 'c@1.0.0', { filter: 'bundle:metro:build' }), ['b -> c'])
}))

test('reasonMatches: build, tool and test take themselves and each `*:<it>`; any other, itself', (t) => {
  for (const reason of ['build', 'tool', 'test']) {
    t.assert.deepStrictEqual([reason, `run:${reason}`, `bundle:metro:${reason}`, `${reason}ing`, 'run'].map((c) => reasonMatches(reason, c)), [true, true, true, false, false], reason)
  }
  t.assert.deepStrictEqual(['run', 'run:tool'].map((c) => reasonMatches('run', c)), [true, false])
})

test('collectWhy with a reason filter drops bare (unattributed) chains', withTmp((t, tmp) => {
  const file = writeGraph(tmp, { imports: ['e -> a -> b -> c'] })
  t.assert.equal(collectWhy([file], new Set(['c@1.0.0']), 'run').has('c@1.0.0'), false)
}))

testWhy('renders bare chains when a bundle has no reason map', {
  imports: ['e -> a -> b -> c', 'e -> b', 'e -> x -> b'],
  target: 'c@1.0.0',
  deep: true,
  lines: ['b -> c', 'a -> b -> c', 'x -> b -> c'],
})

testWhy('renders bare chains for a node_modules bundle with no reason map', {
  scope: 'node_modules',
  imports: ['a -> b -> c'],
  target: 'c@1.0.0',
  lines: ['a -> b -> c'],
})

testWhy('includes a chain whose head is not imported by src (top of the tree)', {
  scope: 'node_modules',
  imports: ['a -> b -> c'],
  reason: { run: 'a b c', webpack: 'b c' }, // a -> b is a's file's import, so none of webpack's
  target: 'c@1.0.0',
  lines: ['run: a -> b -> c', 'webpack: b -> c'],
})

testWhy('falls back to the head\'s own reasons when there is no top-level importer', {
  scope: 'node_modules',
  imports: ['a -> b -> c'],
  reason: { run: 'a b c', webpack: 'a b c' },
  target: 'c@1.0.0',
  lines: ['run: a -> b -> c', 'webpack: a -> b -> c'],
})

testWhy('shows a single-node chain for a directly-imported dependency', {
  imports: ['e -> c'],
  reason: { run: 'e c', webpack: 'c' }, // webpack recorded c's file too, though it never imports it
  target: 'c@1.0.0',
  lines: ['run: c', 'webpack: c'],
})

testWhy('surfaces a flagged package for a reason that shipped it but never imports it', {
  imports: ['e -> A -> D'],
  reason: { run: 'e A D', metro: 'D' },
  target: 'D@1.0.0',
  lines: ['metro: D', 'run: A -> D'],
})

test('collectWhy takes node_modules as a path segment: a workspace package named so is no dependency', withTmp((t, tmp) => {
  const path = join(tmp, 'stasis.code.br')
  const tool = 'tools/foo_node_modules/index.js'
  const c = 'node_modules/c/index.js'
  writeBundleJson(path, {
    version: 1,
    config: { scope: 'full' },
    entries: ['src/e.js'],
    sources: { '.': { name: 'top', version: '1.0.0', files: { 'src/e.js': '' } }, 'tools/foo_node_modules': { name: 'tool', version: '1.0.0', files: { 'index.js': '' } } },
    modules: { 'node_modules/c': { name: 'c', version: '1.0.0', files: { 'index.js': '' } } },
    formats: {},
    imports: { '*': { 'src/e.js': { tool }, [tool]: { c } } },
    reason: { run: ['src/e.js', tool, c] },
  })
  const why = collectWhy([path], new Set(['c@1.0.0', 'tool@1.0.0']))
  t.assert.deepStrictEqual(why.get('c@1.0.0'), ['run: c'], 'imported by first-party code')
  t.assert.equal(why.has('tool@1.0.0'), false)
}))

testWhy('attributes a chain per reason at the file-edge level', {
  imports: ['e -> A -> B -> C -> D'],
  reason: { run: 'e A B C D', metro: 'e A C D' }, // without B, whose file imports C
  target: 'D@1.0.0',
  lines: ['metro: C -> D', 'run: A -> B -> C -> D'],
})

testWhy('terminates on cycles and keeps only simple paths', {
  imports: ['e -> a -> b -> c -> a'],
  target: 'c@1.0.0',
  lines: ['a -> b -> c'],
})

test('collectWhy restricts work to the requested target keys', withTmp((t, tmp) => {
  const file = writeGraph(tmp, { imports: ['e -> a -> b'] })
  t.assert.deepStrictEqual([...collectWhy([file], new Set(['b@1.0.0']))], [['b@1.0.0', ['a -> b']]])
}))

test('collectWhy returns nothing for an artifact with an empty imports graph', withTmp((t, tmp) => {
  const path = join(tmp, 'stasis.lock.json')
  writeJson(path, {
    version: 0,
    config: { scope: 'full' },
    entries: ['src/entry.js'],
    sources: { '.': { name: 'top', version: '1.0.0', files: { 'src/entry.js': 'sha512-x' } } },
    modules: { 'node_modules/c': { name: 'c', version: '1.0.0', files: { 'index.js': 'sha512-y' } } },
    imports: {},
    formats: {},
  })
  t.assert.equal(collectWhy([path]).size, 0)
}))

// --- chain dedup / compression: of every chain (deep), most of which the default would drop first ---

testWhy('orders shortest-first, then alphabetically, collapsing the tail the shortest chain shows in full', {
  imports: ['e -> a -> b -> c -> d', 'e -> x -> b', 'e -> b'],
  target: 'd@1.0.0',
  deep: true,
  lines: [
    'b -> c -> d',
    'a -> b -> ... -> d',
    'x -> b -> ... -> d',
  ],
})

testWhy('collapses every importer of a hub to one line per importer', {
  // B's two ways to A are both shown in full, so P and Q have one line each, not two.
  imports: ['s -> B -> C -> A', 'B -> D -> A', 's -> P -> B', 's -> Q -> B'],
  target: 'A@1.0.0',
  deep: true,
  lines: [
    'B -> C -> A',
    'B -> D -> A',
    'P -> B -> ... -> A',
    'Q -> B -> ... -> A',
  ],
})

testWhy('collapses transitively onto an already-collapsed line', {
  imports: ['s -> B -> C -> A', 'B -> D -> A', 's -> E -> B', 's -> F -> E', 's -> G -> E'],
  target: 'A@1.0.0',
  deep: true,
  lines: [
    'B -> C -> A',
    'B -> D -> A',
    'E -> B -> ... -> A',
    'F -> E -> ... -> A', // not `F -> E -> B -> ... -> A`
    'G -> E -> ... -> A',
  ],
})

testWhy('collapses each chain at the first already-shown sub-path', {
  imports: ['e -> P -> E -> D -> C -> B -> A', 'e -> Q -> E', 'e -> G -> F -> E', 'e -> H -> F', 'e -> D'],
  target: 'A@1.0.0',
  deep: true,
  lines: [
    'D -> C -> B -> A',
    'P -> E -> D -> ... -> A',
    'Q -> E -> ... -> A', // E's tail is in P's line
    'G -> F -> E -> ... -> A',
    'H -> F -> ... -> A', // F's tail is in G's line
  ],
})

testWhy('collapses against a standalone sub-family tail, not just the bucket-wide suffix', {
  // All share `B -> A` alone, too short to collapse; E and F also C's line.
  imports: ['e -> C -> B -> A', 'e -> D -> B', 'e -> E -> C', 'e -> F -> C'],
  target: 'A@1.0.0',
  deep: true,
  lines: [
    'C -> B -> A',
    'D -> B -> A',
    'E -> C -> ... -> A',
    'F -> C -> ... -> A',
  ],
})

testWhy('collapses a shared tail that is not itself a standalone line', {
  // C is no head, so `C -> B -> A` is no chain of its own: by default too, neither chain is dropped for the other.
  imports: ['e -> D -> C -> B -> A', 'e -> E -> C'],
  target: 'A@1.0.0',
  lines: [
    'D -> C -> B -> A',
    'E -> C -> ... -> A',
  ],
})

// --- display order: prefix groups stay contiguous, shortest-max group first ---

testWhy('keeps head groups contiguous, shortest-max group first', {
  // K's line, of 4, isn't between A's, of 3 and 5: it is before both, A's longest being longer.
  imports: ['e -> A -> B -> D', 'A -> C -> E -> F -> D', 'e -> K -> L -> M -> D'],
  target: 'D@1.0.0',
  lines: [
    'K -> L -> M -> D',
    'A -> B -> D',
    'A -> C -> E -> F -> D',
  ],
})

testWhy('keeps subpath groups contiguous too, shortest-max first', {
  imports: ['e -> Z -> A -> B -> D', 'A -> C -> E -> F -> D', 'Z -> K -> L -> M -> D'],
  target: 'D@1.0.0',
  lines: [
    'Z -> K -> L -> M -> D',
    'Z -> A -> B -> D',
    'Z -> A -> C -> E -> F -> D',
  ],
})

testWhy('orders sibling subpaths shortest-first', {
  imports: ['e -> Z -> A -> D', 'Z -> B -> C -> D'],
  target: 'D@1.0.0',
  lines: [
    'Z -> A -> D',
    'Z -> B -> C -> D',
  ],
})

// --- default pruning (no --why-deep): drop chains with a recorded full suffix ---

test('collectWhy by default drops a chain whose full suffix is its own chain, which deep renders after it', withTmp((t, tmp) => {
  const file = writeGraph(tmp, { imports: ['e -> A -> B -> C -> D', 'e -> B'] })
  t.assert.deepStrictEqual(whyOf(file, 'D@1.0.0'), ['B -> C -> D'])
  t.assert.deepStrictEqual(whyOf(file, 'D@1.0.0', { deep: true }), ['B -> C -> D', 'A -> B -> ... -> D'])
}))

testWhy('prunes and compresses only within a single reason bucket', {
  // metro's chain has run's whole one as its suffix: neither dropped nor collapsed for it.
  imports: ['metroEntry -> A -> B -> C -> D', 'runEntry -> B'],
  reason: { metro: 'metroEntry A B C D', run: 'runEntry B C D' },
  target: 'D@1.0.0',
  lines: ['metro: A -> B -> C -> D', 'run: B -> C -> D'],
})

test('collectWhy full skips the `...` collapse and spells every chain out', withTmp((t, tmp) => {
  const file = writeGraph(tmp, { imports: ['e -> P -> E -> D -> C -> B -> A', 'e -> Q -> E', 'e -> D'] })
  t.assert.deepStrictEqual(whyOf(file, 'A@1.0.0', { deep: true, full: true }), [
    'D -> C -> B -> A',
    'P -> E -> D -> C -> B -> A',
    'Q -> E -> D -> C -> B -> A',
  ])
  t.assert.deepStrictEqual(whyOf(file, 'A@1.0.0', { full: true }), ['D -> C -> B -> A'], 'full alone still prunes')
}))

test('collectWhy by default shows only the bare line for a src-direct flagged package', withTmp((t, tmp) => {
  const file = writeGraph(tmp, { imports: ['e -> D', 'e -> A -> B -> D'] })
  t.assert.deepStrictEqual(whyOf(file, 'D@1.0.0'), ['D'])
  t.assert.deepStrictEqual(whyOf(file, 'D@1.0.0', { deep: true }), ['D', 'A -> B -> D'])
}))

// --- an edge into another package's package.json, or into a corrected file, is no dependency ---

test('collectWhy ignores react-native edges into another package\'s package.json', withTmp((t, tmp) => {
  // react-native reads its siblings' manifests; foo, imported by nothing else, heads its own chain.
  const file = writeGraph(tmp, { imports: ['entry -> react-native -> foo/package.json', 'react-native -> bar', 'foo'] })
  const why = collectWhy([file])
  t.assert.deepStrictEqual(why.get('foo@1.0.0'), ['foo'])
  t.assert.deepStrictEqual(why.get('bar@1.0.0'), ['react-native -> bar'])
}))

// ws@7.5.9's browser.js is a noop stub, which a imports; b imports its real code.
const WS = { imports: ['wp -> a -> ws/browser.js', 'run -> b -> ws'], versions: { ws: '7.5.9' }, target: 'ws@7.5.9' }

testWhy('drops chains that reach the target through a corrected file', { ...WS, lines: ['b -> ws'] })

test('collectWhy reasons exclude a consumer that recorded only corrected files', withTmp((t, tmp) => {
  const file = writeGraph(tmp, { ...WS, reason: { webpack: 'wp a ws/browser.js ws/package.json', run: 'run b ws' } })
  t.assert.deepStrictEqual(whyOf(file, 'ws@7.5.9'), ['run: b -> ws'])
  t.assert.deepStrictEqual([...reasonIndex([file]).byPkg.get('ws@7.5.9')], ['run'], 'as the plain column tells it')
}))

testWhy('keeps a bare line for a reason whose only paths are corrected edges', {
  imports: ['run -> a -> ws/browser.js'],
  versions: { ws: '7.5.9' },
  reason: { run: 'run a ws/browser.js ws' }, // its real code recorded, though nothing imports it
  target: 'ws@7.5.9',
  lines: ['run: ws'],
})

// --- terminal packages: never walk past @babel/core / react-native / metro ---

testWhy('stops a chain at a terminal package, keeping its reason prefix', {
  imports: ['e -> topdep -> @babel/core -> mid -> victim'],
  reason: { run: 'e topdep @babel/core mid victim', metro: 'mid victim' },
  target: 'victim@1.0.0',
  lines: ['metro: mid -> victim', 'run: @babel/core -> mid -> victim'],
})

test('collectWhy treats metro and react-native as terminal too', withTmp((t, tmp) => {
  const why = collectWhy([writeGraph(tmp, { imports: ['e -> top -> metro -> x', 'e -> react-native -> y'] })])
  t.assert.deepStrictEqual(why.get('x@1.0.0'), ['metro -> x'])
  t.assert.deepStrictEqual(why.get('y@1.0.0'), ['react-native -> y'])
}))

const BABEL_TARGET = { imports: ['runEntry -> a -> b -> @babel/core', 'metroEntry -> c -> d -> @babel/core'], target: '@babel/core@1.0.0' }

testWhy('renders a terminal target bare, once per reason that reaches it', {
  ...BABEL_TARGET,
  reason: { run: 'runEntry a b @babel/core', metro: 'metroEntry c d @babel/core' },
  lines: ['metro: @babel/core', 'run: @babel/core'],
})

testWhy('reports only the reasons the flagged package itself was recorded under', {
  ...BABEL_TARGET,
  reason: { run: 'runEntry a b @babel/core', metro: 'metroEntry c d' }, // metro imports it, but never shipped it (externalized)
  lines: ['run: @babel/core'],
})

testWhy('keeps every reason for a terminal head, even one src-imported under another', {
  imports: ['runEntry -> a -> b -> c -> @babel/core -> victim', 'metroEntry -> @babel/core'],
  reason: { run: 'runEntry a b c @babel/core victim', metro: 'metroEntry @babel/core victim' },
  target: 'victim@1.0.0',
  lines: ['metro: @babel/core -> victim', 'run: @babel/core -> victim'],
})

test('collectWhy --why reason set matches the non-why reasons of the flagged package', withTmp((t, tmp) => {
  const file = writeGraph(tmp, {
    imports: ['runEntry -> a -> b -> c', 'metroEntry -> b'],
    reason: { run: 'runEntry a b c', metro: 'metroEntry b c' },
  })
  const prefixes = new Set(whyOf(file, 'c@1.0.0').map((line) => line.split(':')[0]))
  t.assert.deepStrictEqual([...prefixes].toSorted(), ['metro', 'run'])
  t.assert.deepStrictEqual([...reasonIndex([file]).byPkg.get('c@1.0.0')].toSorted(), ['metro', 'run'])
}))
