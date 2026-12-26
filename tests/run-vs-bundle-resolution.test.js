// Where `stasis bundle` resolves otherwise than `stasis run`: scan.js by the CJS algorithm, createRequire(file).resolve
// with the conditions of each edge's kind, and a run by Node's own resolvers, which the hooks observe. The DIVERGENCE
// assertions pin what it does now: when a class is fixed, update them to the converged expectations, as A1's and A2's are.
//
//   A. The wrong file, silently: the static graph attests another file than Node loads, and --bundle=load executes it. Only
//      a run from disk under --lock=frozen or --bundle=frozen catches that. A1, a createRequire()d require() in ESM, and A2,
//      a literal import() in CJS, are FIXED: each edge resolves by its kind, and divergent targets have their real
//      condition keys, not one '*'. A3, percent-encoding, which ESM decodes and CJS takes literally, remains.
//   B. Over-resolution: what only CJS probes for (no extension, a directory's index or nested main) resolves for an ESM
//      import too, so a graph that plain node refuses builds, and runs under --bundle=load.
//   C. Over-inclusion: a shadowed `require` in dead code attests files and edges no run ever resolves.
//   D. Under-inclusion: an aliased require, a require.resolve() and an import.meta.resolve() are edges of a run alone. Not
//      pinned: how --bundle=load takes that varies across the supported Nodes.
//   E. A relative import with a ?query or #fragment: each URL is a module of its own to plain node, and both `stasis run`
//      and `stasis bundle` fail closed (which resolves a static one only onto a file no module is made of, as svgr's
//      `?react`).
import { describe, test } from 'node:test'
import { cpSync, existsSync } from 'node:fs'
import { join } from 'node:path'

import { readJson, writeTree } from './files.helper.js'
import { CONCURRENCY, runCli, spawnNode } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// An app with no `type`, and what the scenarios import.
const APP = {
  'package.json': { name: 'matrix-app', version: '1.0.0' },
  'node_modules/dual/package.json': { name: 'dual', version: '1.0.0', exports: { '.': { import: './esm.mjs', require: './cjs.cjs' } } },
  'node_modules/dual/esm.mjs': 'export const which = "dual:ESM"\n',
  'node_modules/dual/cjs.cjs': 'exports.which = "dual:CJS"\n',
  // Its main is a directory, with a main of its own.
  'node_modules/nested-main/package.json': { name: 'nested-main', version: '1.0.0', main: './lib' },
  'node_modules/nested-main/lib/package.json': { main: './real.js' },
  'node_modules/nested-main/lib/real.js': 'exports.which = "nested-main:REAL"\n',
  'node_modules/nested-main/lib/index.js': 'exports.which = "nested-main:INDEX"\n',
  'node_modules/noexp/package.json': { name: 'noexp', version: '1.0.0', main: './lib/main.js' },
  'node_modules/noexp/lib/main.js': 'exports.main = "noexp:MAIN"\n',
  'node_modules/noexp/lib/util.js': 'export const u = "noexp:UTIL"\n',
  // ESM that Babel made CJS, with the ESM as its `module`, which is a bundler's field and not Node's.
  'node_modules/babel-dep/package.json': { name: 'babel-dep', version: '1.0.0', main: 'lib/index.js', module: 'src/index.mjs' },
  'node_modules/babel-dep/src/index.mjs': 'import dual from "dual"\nexport const report = () => `babel-dep(src!) saw ${dual.which}`\n',
  'node_modules/babel-dep/lib/index.js': `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.report = void 0;
var _dual = _interopRequireWildcard(require("dual"));
function _interopRequireWildcard(e) { return e && e.__esModule ? e : { default: e, ...e }; }
const report = () => \`babel-dep saw \${_dual.which}\`;
exports.report = report;
`,
  // Conditional #imports beside conditional exports, and one of a package with conditional exports itself.
  'node_modules/imports-pkg/package.json': {
    name: 'imports-pkg', version: '1.0.0',
    exports: { '.': { import: './entry.mjs', require: './entry.cjs' } },
    imports: { '#impl': { import: './impl.mjs', require: './impl.cjs' }, '#ext': 'dual' },
  },
  'node_modules/imports-pkg/entry.mjs': 'import { which } from "#impl"\nimport { which as ext } from "#ext"\nexport const via = `esm-entry:${which}:${ext}`\n',
  'node_modules/imports-pkg/entry.cjs': 'const { which } = require("#impl")\nconst { which: ext } = require("#ext")\nexports.via = `cjs-entry:${which}:${ext}`\n',
  'node_modules/imports-pkg/impl.mjs': 'export const which = "impl:ESM"\n',
  'node_modules/imports-pkg/impl.cjs': 'exports.which = "impl:CJS"\n',
  'helpers/util.js': 'export const u = "helpers:UTIL"\n',
  'helpers/index.js': 'exports.h = "helpers:INDEX"\n',
  'enc/a b.mjs': 'export const which = "enc:DECODED"\n',
  'enc/a%20b.mjs': 'export const which = "enc:LITERAL"\n',
  'data.json': { k: 'json:VALUE' },
  'phantom.cjs': 'exports.p = "PHANTOM"\n',
  'q/mod.mjs': 'export const q = "query:MOD"\n',
}

// A lockfile's files, and by `edge(parent, specifier)` its { conditions: target }.
const graphOf = ({ imports, sources, modules }) => ({
  files: new Set(Object.entries({ ...sources, ...modules }).flatMap(([dir, bucket]) => Object.keys(bucket.files ?? {}).map((file) => (dir === '.' ? file : `${dir}/${file}`)))),
  edge: (parent, specifier) => Object.fromEntries(Object.entries(imports ?? {}).filter(([, edges]) => edges[parent]?.[specifier] !== undefined).map(([conditions, edges]) => [conditions, edges[parent][specifier]])),
})
const targetsOf = (graph, parent, specifier) => [...new Set(Object.values(graph.edge(parent, specifier)))].toSorted()

// `source` as the app's `entry`, and each of what can be done with it: those that run it, given the `stdout` they must exit
// 0 with. A run, a static bundle and a frozen run each have a copy of the app, so none sees another's artifacts.
const scenario = (t, tmp, entry, source) => {
  const dirs = { run: join(tmp, 'run'), bundle: join(tmp, 'bundle'), frozen: join(tmp, 'frozen') }
  for (const dir of Object.values(dirs)) writeTree(dir, { ...APP, [entry]: source })
  const assertPrints = (r, stdout) => {
    t.assert.equal(r.status, 0, r.stderr)
    t.assert.equal(r.stdout, stdout)
  }
  const scene = {
    lockfile: join(dirs.run, 'stasis.lock.json'),
    plainNode: () => spawnNode([entry], { cwd: dirs.run }),
    stasisRun: () => runCli(['run', '--lock=add', entry], { cwd: dirs.run }),
    stasisBundle: () => runCli(['bundle', '--lockfile=static.lock.json', '--output=static.code.br', entry], { cwd: dirs.bundle }),
    // Of the app on disk, against the static lockfile.
    frozenRun: () => {
      cpSync(join(dirs.bundle, 'static.lock.json'), join(dirs.frozen, 'stasis.lock.json'))
      return runCli(['run', '--lock=frozen', entry], { cwd: dirs.frozen })
    },
    async plainPrints(stdout) { assertPrints(await scene.plainNode(), stdout) },
    // -> the graph it captured
    async runPrints(stdout) {
      assertPrints(await scene.stasisRun(), stdout)
      return graphOf(readJson(scene.lockfile))
    },
    // -> the graph it scanned
    async builds() {
      const r = await scene.stasisBundle()
      t.assert.equal(r.status, 0, r.stderr)
      return graphOf(readJson(join(dirs.bundle, 'static.lock.json')))
    },
    async loadPrints(stdout) { assertPrints(await runCli(['run', '--lock=none', '--bundle=load', '--bundle-file=static.code.br', entry], { cwd: dirs.bundle }), stdout) },
    async frozenPrints(stdout) { assertPrints(await scene.frozenRun(), stdout) },
    async frozenRefuses(error) {
      const r = await scene.frozenRun()
      t.assert.notEqual(r.status, 0)
      t.assert.match(r.stderr, error)
    },
  }
  return scene
}

// The two edges to `dual` of one file that imports and requires it, keyed as Node's hooks report the conditions (24 and 26).
const BOTH_BRANCHES = {
  'node, import, module-sync, node-addons': 'node_modules/dual/esm.mjs',
  'require, node, node-addons, module-sync': 'node_modules/dual/cjs.cjs',
}

describe('run vs bundle resolution (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  test('FIXED A1: require() via createRequire inside ESM resolves with require conditions', withTmp(async (t, tmp) => {
    const app = scenario(t, tmp, 'main.mjs', `
      import { createRequire } from 'node:module'
      import { which as viaImport } from 'dual'
      const require = createRequire(import.meta.url)
      console.log('import', viaImport)
      console.log('require', require('dual').which)
    `)
    const stdout = 'import dual:ESM\nrequire dual:CJS\n'
    await app.plainPrints(stdout)
    t.assert.deepStrictEqual(targetsOf(await app.runPrints(stdout), 'main.mjs', 'dual'), ['node_modules/dual/cjs.cjs', 'node_modules/dual/esm.mjs'])

    const scanned = await app.builds()
    t.assert.deepStrictEqual(scanned.edge('main.mjs', 'dual'), BOTH_BRANCHES)
    for (const file of Object.values(BOTH_BRANCHES)) t.assert.ok(scanned.files.has(file), file)
    await app.loadPrints(stdout)
    await app.frozenPrints(stdout)
  }))

  test('FIXED A2: literal import() inside CJS resolves with import conditions', withTmp(async (t, tmp) => {
    const app = scenario(t, tmp, 'main.cjs', `
      const viaRequire = require('dual').which
      import('dual').then((m) => {
        console.log('require', viaRequire)
        console.log('import()', m.which)
      })
    `)
    const stdout = 'require dual:CJS\nimport() dual:ESM\n'
    await app.plainPrints(stdout)

    const scanned = await app.builds()
    t.assert.deepStrictEqual(scanned.edge('main.cjs', 'dual'), BOTH_BRANCHES)
    for (const file of Object.values(BOTH_BRANCHES)) t.assert.ok(scanned.files.has(file), file)
    await app.loadPrints(stdout)
    await app.frozenPrints(stdout)
  }))

  test('DIVERGENCE A3: percent-encoded relative import resolves literally in the static scan, decoded by Node', withTmp(async (t, tmp) => {
    // As a URL, './enc/a%20b.mjs' is 'enc/a b.mjs'. With both on disk, neither resolver fails.
    const app = scenario(t, tmp, 'main.mjs', "import { which } from './enc/a%20b.mjs'\nconsole.log(which)\n")
    await app.plainPrints('enc:DECODED\n')
    t.assert.deepStrictEqual(targetsOf(await app.runPrints('enc:DECODED\n'), 'main.mjs', './enc/a%20b.mjs'), ['enc/a b.mjs'])

    const scanned = await app.builds()
    t.assert.deepStrictEqual(targetsOf(scanned, 'main.mjs', './enc/a%20b.mjs'), ['enc/a%20b.mjs'])
    t.assert.ok(!scanned.files.has('enc/a b.mjs'))
    await app.loadPrints('enc:LITERAL\n')
    await app.frozenRefuses(/observed resolution '\.\/enc\/a%20b\.mjs' from main\.mjs .*mismatches the lockfile/)
  }))

  test('CONTROL A3: a CJS parent loads the literal path of a percent-encoded relative require()', withTmp(async (t, tmp) => {
    const app = scenario(t, tmp, 'main.cjs', "console.log(require('./enc/a%20b.mjs').which)\n")
    await app.plainPrints('enc:LITERAL\n')
    await app.builds()
    await app.loadPrints('enc:LITERAL\n')
  }))

  for (const [name, entry, specifier, source, plainError, invented, stdout] of [
    ['extensionless', 'extless.mjs', './helpers/util', "import { u } from './helpers/util'\nconsole.log(u)\n", /ERR_MODULE_NOT_FOUND/u, 'helpers/util.js', 'helpers:UTIL\n'],
    ['directory', 'dir.mjs', './helpers', "import h from './helpers'\nconsole.log(h.h)\n", /ERR_UNSUPPORTED_DIR_IMPORT/u, 'helpers/index.js', 'helpers:INDEX\n'],
    ['extensionless subpath', 'subpath.mjs', 'noexp/lib/util', "import { u } from 'noexp/lib/util'\nconsole.log(u)\n", /ERR_MODULE_NOT_FOUND/u, 'node_modules/noexp/lib/util.js', 'noexp:UTIL\n'],
    ['directory subpath, by its own main,', 'dirsub.mjs', 'nested-main/lib', "import nm from 'nested-main/lib'\nconsole.log(nm.which)\n", /ERR_UNSUPPORTED_DIR_IMPORT/u, 'node_modules/nested-main/lib/real.js', 'nested-main:REAL\n'],
  ]) {
    test(`DIVERGENCE B: static bundles build and load a graph plain node refuses (${name} import)`, withTmp(async (t, tmp) => {
      const app = scenario(t, tmp, entry, source)
      const plain = await app.plainNode()
      t.assert.notEqual(plain.status, 0, 'plain node must refuse')
      t.assert.match(plain.stderr, plainError)

      t.assert.deepStrictEqual(targetsOf(await app.builds(), entry, specifier), [invented])
      await app.loadPrints(stdout)
      await app.frozenRefuses(plainError)
    }))
  }

  test('DIVERGENCE B2: JSON import without attribute -- bundle accepts a graph plain node refuses to load', withTmp(async (t, tmp) => {
    // The resolution agrees: Node refuses at the load, which the scan doesn't see, nor the bundle's loader enforce.
    const app = scenario(t, tmp, 'main.mjs', "import data from './data.json'\nconsole.log(data.k)\n")
    const plain = await app.plainNode()
    t.assert.notEqual(plain.status, 0)
    t.assert.match(plain.stderr, /ERR_IMPORT_ATTRIBUTE_MISSING/u)
    await app.builds()
    await app.loadPrints('json:VALUE\n')
  }))

  test('CONTROL B2: with the attribute, a JSON import agrees end to end', withTmp(async (t, tmp) => {
    const app = scenario(t, tmp, 'main.mjs', "import data from './data.json' with { type: 'json' }\nconsole.log(data.k)\n")
    await app.plainPrints('json:VALUE\n')
    await app.builds()
    await app.loadPrints('json:VALUE\n')
  }))

  test('DIVERGENCE C: a shadowed `require` identifier adds files/edges the runtime never resolves', withTmp(async (t, tmp) => {
    // The scan takes a `require(<literal>)` by the identifier's name.
    const app = scenario(t, tmp, 'main.mjs', "export function f(require) { if (globalThis.__never) require('./phantom.cjs') }\nconsole.log('ok')\n")
    const captured = await app.runPrints('ok\n')
    t.assert.ok(!captured.files.has('phantom.cjs'))
    t.assert.deepStrictEqual(captured.edge('main.mjs', './phantom.cjs'), {})

    const scanned = await app.builds()
    t.assert.deepStrictEqual(targetsOf(scanned, 'main.mjs', './phantom.cjs'), ['phantom.cjs'])
    t.assert.ok(scanned.files.has('phantom.cjs'))
    await app.frozenPrints('ok\n') // which tolerates what's attested and never loaded
  }))

  for (const [name, entry, specifier] of [['?query', 'query.mjs', './q/mod.mjs?v=1'], ['#fragment', 'fragment.mjs', './q/mod.mjs#frag']]) {
    test(`E: a ${name} relative import runs under plain node; stasis run and stasis bundle fail closed alike`, withTmp(async (t, tmp) => {
      const app = scenario(t, tmp, entry, `import { q } from '${specifier}'\nconsole.log(q)\n`)
      await app.plainPrints('query:MOD\n')

      const reason = 'a query or fragment on a JS or JSON module, which Node loads as a module of its own'
      const run = await app.stasisRun()
      t.assert.notEqual(run.status, 0)
      t.assert.ok(run.stderr.includes(`can't record '${specifier}' from ${entry}: ${reason}`), run.stderr)
      t.assert.ok(!existsSync(app.lockfile))

      const build = await app.stasisBundle()
      t.assert.notEqual(build.status, 0)
      t.assert.match(build.stderr, /JS bundle would be broken at load time/u)
      t.assert.ok(build.stderr.includes(reason), build.stderr)
    }))
  }

  // An app that has, by a dual package, by the conditional exports and #imports of another and by a CJS dependency that
  // Babel made, both branches of what is conditional, each to its own importers. And by a package whose main is a directory:
  // both of Node's loaders go to its index.js there, without the package.json in it (which a subpath gets: B).
  for (const [kind, entry, source, stdout, edges] of [
    ['ESM', 'main.mjs', `
      import { report } from 'babel-dep'
      import { which } from 'dual'
      import { via } from 'imports-pkg'
      import nested from 'nested-main'
      console.log([which, report(), via, nested.which].join('\\n'))
    `, 'dual:ESM\nbabel-dep saw dual:CJS\nesm-entry:impl:ESM:dual:ESM\nnested-main:INDEX\n', {
      dual: 'node_modules/dual/esm.mjs',
      'imports-pkg': 'node_modules/imports-pkg/entry.mjs',
      'nested-main': 'node_modules/nested-main/lib/index.js',
    }],
    ['CJS', 'main.cjs', `
      console.log([require('dual').which, require('babel-dep').report(), require('imports-pkg').via, require('nested-main').which].join('\\n'))
    `, 'dual:CJS\nbabel-dep saw dual:CJS\ncjs-entry:impl:CJS:dual:CJS\nnested-main:INDEX\n', {
      dual: 'node_modules/dual/cjs.cjs',
      'imports-pkg': 'node_modules/imports-pkg/entry.cjs',
      'nested-main': 'node_modules/nested-main/lib/index.js',
    }],
  ]) {
    test(`CONTROL: conditional exports, conditional #imports and a directory main agree between run and bundle (${kind} parent)`, withTmp(async (t, tmp) => {
      const app = scenario(t, tmp, entry, source)
      await app.plainPrints(stdout)
      await app.runPrints(stdout)

      const scanned = await app.builds()
      for (const [specifier, target] of Object.entries(edges)) t.assert.deepStrictEqual(targetsOf(scanned, entry, specifier), [target], specifier)
      t.assert.deepStrictEqual(targetsOf(scanned, 'node_modules/babel-dep/lib/index.js', 'dual'), ['node_modules/dual/cjs.cjs'])
      t.assert.ok(!scanned.files.has('node_modules/babel-dep/src/index.mjs'), 'the `module` field is not followed')
      await app.loadPrints(stdout)
      await app.frozenPrints(stdout)
    }))
  }
})
