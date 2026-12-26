import { describe, test } from 'node:test'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { fixturePath, readBundleJson, readJson, writeTree } from './files.helper.js'
import { probeResolveFromBundle } from './resolve-from-bundle.helper.js'
import { CONCURRENCY, runCli } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

const fixture = fixturePath('cli-run-cjs')

// `files` in `tmp` as a workspace root of its own.
const writeProject = (tmp, files) => writeTree(tmp, { 'package.json': { name: 'cjs-app', version: '1.0.0', private: true }, 'pnpm-workspace.yaml': 'packages: []\n', ...files })

// The package installed at node_modules/`path`, its main index.js, with `files`, and `manifest` in its package.json.
const installed = (path, files, manifest) => Object.fromEntries(
  Object.entries({ 'package.json': { name: path.split('/').at(-1), version: '1.0.0', main: 'index.js', ...manifest }, ...files })
    .map(([rel, content]) => [`node_modules/${path}/${rel}`, content]),
)

// `stasis run` of `entry` in `cwd`, which must exit 0 -> its stdout.
const stasisRun = async (t, cwd, args, entry, env) => {
  const r = await runCli(['run', ...args, entry], { cwd, env })
  t.assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}
// The same capturing into snapshot.br, and running from it with the paths `gone` removed from disk.
const capture = (t, cwd, entry, env) => stasisRun(t, cwd, ['--lock=add', '--bundle=add', '--bundle-file=snapshot.br'], entry, env)
const load = (t, cwd, entry, gone) => {
  for (const path of gone) rmSync(join(cwd, path), { recursive: true })
  return stasisRun(t, cwd, ['--lock=frozen', '--bundle=load', '--bundle-file=snapshot.br'], entry)
}
const bundleOf = (cwd) => readBundleJson(join(cwd, 'snapshot.br'))
const lockOf = (cwd) => readJson(join(cwd, 'stasis.lock.json'))

// The conditions under which `parent`'s `specifier` is recorded as `target`.
const conditionsOf = ({ imports }, parent, specifier, target) => Object.keys(imports).filter((conditions) => imports[conditions][parent]?.[specifier] === target)

// An ESM entry printing, as JSON, what each of `specifiers` exports, or the error of its import: one failing hides no other.
const importing = (specifiers) => `
const got = {}
for (const specifier of ${JSON.stringify(specifiers)}) got[specifier] = await import(specifier).then((m) => m.default, (err) => err.message)
console.log(JSON.stringify(got))
`

const RESOLVES_FROM_BUNDLE = await probeResolveFromBundle()
const skipLoad = (t) => t.diagnostic(`skipping bundle-only require.resolve load on ${process.version} (Node loader limitation)`)

describe('CommonJS handling (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  test('run --lock=add records a CJS entry and its require()d files idempotently', withCopy(fixture, async (t, tmp) => {
    const lockPath = join(tmp, 'stasis.lock.json')
    const before = readFileSync(lockPath, 'utf8')
    t.assert.equal(await stasisRun(t, tmp, ['--lock=add'], 'src/entry.cjs'), 'hello, world\n')
    t.assert.equal(readFileSync(lockPath, 'utf8'), before, 'lock=add against a matching committed lockfile must be a no-op')

    const { entries, sources } = JSON.parse(before)
    t.assert.deepStrictEqual(entries, ['src/entry.cjs'])
    for (const file of ['src/entry.cjs', 'src/hello.cjs']) t.assert.ok(sources['.'].files[file].startsWith('sha512-'), file)
  }))

  test('run --lock=frozen replays a CJS program from the committed lockfile', withCopy(fixture, async (t, tmp) => {
    // In a copy, so also: a lockfile doesn't depend on where the project is.
    t.assert.equal(await stasisRun(t, tmp, ['--lock=frozen'], 'src/entry.cjs'), 'hello, world\n')
  }))

  test('run --bundle=add records commonjs format for CJS files, and --bundle=load runs them with the entry AND its require()d files missing on disk', withCopy(fixture, async (t, tmp) => {
    t.assert.equal(await capture(t, tmp, 'src/entry.cjs'), 'hello, world\n')
    const { formats, sources } = bundleOf(tmp)
    const files = ['src/entry.cjs', 'src/hello.cjs']
    for (const file of files) {
      t.assert.equal(formats[file], 'commonjs', file)
      t.assert.equal(sources['.'].files[file], readFileSync(join(tmp, file), 'utf8'), file)
    }
    // The ESM->CJS translator resolves a require() by Module._resolveFilename, not by the resolve hook.
    t.assert.equal(await load(t, tmp, 'src/entry.cjs', files), 'hello, world\n')
  }))

  // At capture (WARM), a module is require()d first by one importer and then, with it in the module cache, by another: for
  // that one Node skips the resolution, yet the edge must be recorded, as at load only the second require()s it. The
  // recorded target then answers for what Node resolves by the files on disk: the bundle has no package.json.
  test('run --bundle=load serves an ESM->CJS->CJS graph with node_modules removed, by the edges of cache-shared require()s too', withTmp(async (t, tmp) => {
    const both = (first, second) => `module.exports = (process.env.WARM ? ${first} : '') + ${second}\n`
    const program = {
      // As chalk@1 require()s escape-string-regexp.
      ...installed('chain', { 'index.js': "module.exports = 'chain:' + require('chain-dep')\n" }),
      ...installed('chain-dep', { 'index.js': "module.exports = 'dep'\n" }),

      ...installed('siblings', {
        'index.js': both("require('./a')", "require('./b')"),
        'a.js': "module.exports = require('./shared') + 'a'\n",
        'b.js': "module.exports = require('./shared') + 'b'\n",
        'shared.js': "module.exports = 'S'\n",
      }),

      // A directory, by its package.json's main and not its index.js.
      ...installed('main-dir', {
        'index.js': both("require('./a') + require('./sub/index.js')", "require('./b')"),
        'a.js': "module.exports = require('./sub')\n",
        'b.js': "module.exports = require('./sub')\n",
        'sub/package.json': { main: 'real.js' },
        'sub/real.js': "module.exports = 'REAL'\n",
        'sub/index.js': "module.exports = 'INDEX'\n",
      }),

      // A bare specifier, by the nearest of two copies.
      ...installed('versions', {
        'index.js': both("require('./a')", "require('./b')"),
        'a.js': "module.exports = require('dep')\n",
        'b.js': "module.exports = require('dep')\n",
      }),
      ...installed('versions/node_modules/dep', { 'index.js': "module.exports = 'NESTED'\n" }),
      ...installed('versions-top', { 'index.js': "module.exports = require('dep')\n" }),
      ...installed('dep', { 'index.js': "module.exports = 'TOP'\n" }),

      // A subpath import, by the importing package's own `imports`.
      ...Object.assign({}, ...['imports-a', 'imports-b'].map((name) => installed(name, {
        'index.js': both("require('#impl')", "require('./y')"),
        'y.js': "module.exports = require('#impl')\n",
        'impl.js': `module.exports = '${name}'\n`,
      }, { imports: { '#impl': './impl.js' } }))),
      'package.json': { name: 'cjs-app', version: '1.0.0', private: true, imports: { '#local': './impl.cjs' } },
      'main.cjs': both("require('#local')", "require('./y.cjs')"),
      'y.cjs': "module.exports = require('#local')\n",
      'impl.cjs': "module.exports = 'LOCAL'\n",
    }
    const expected = {
      chain: 'chain:dep',
      siblings: 'Sb',
      'main-dir': 'REAL',
      versions: 'NESTED',
      'versions-top': 'TOP',
      'imports-a': 'imports-a',
      'imports-b': 'imports-b',
      './main.cjs': 'LOCAL',
    }
    writeProject(tmp, { ...program, 'index.mjs': importing(Object.keys(expected)) })

    t.assert.deepStrictEqual(JSON.parse(await capture(t, tmp, 'index.mjs', { WARM: '1' })), {
      chain: 'chain:dep',
      siblings: 'SaSb',
      'main-dir': 'REALINDEXREAL',
      versions: 'NESTEDNESTED',
      'versions-top': 'TOP',
      'imports-a': 'imports-aimports-a',
      'imports-b': 'imports-bimports-b',
      './main.cjs': 'LOCALLOCAL',
    })
    for (const sibling of ['a', 'b']) {
      const conditions = conditionsOf(bundleOf(tmp), `node_modules/siblings/${sibling}.js`, './shared', 'node_modules/siblings/shared.js')
      t.assert.notEqual(conditions.length, 0, `${sibling}.js -> ./shared recorded`)
    }

    t.assert.deepStrictEqual(JSON.parse(await load(t, tmp, 'index.mjs', ['node_modules', 'impl.cjs'])), expected)
  }))

  // Where Node resolves a require.resolve() natively (24.x), the resolve hook never sees it: its edge is recorded from
  // Module._resolveFilename when the artifacts are written.
  test('run --bundle=load records and resolves a require.resolve() edge', withTmp(async (t, tmp) => {
    writeProject(tmp, {
      'index.mjs': "import './r.cjs'\n",
      'r.cjs': "const p = require.resolve('dep')\nconsole.log(require('node:path').basename(p), require(p))\n",
      ...installed('dep', { 'index.js': "module.exports = 'DEP'\n" }),
    })
    t.assert.equal(await capture(t, tmp, 'index.mjs'), 'index.js DEP\n')
    t.assert.notEqual(conditionsOf(lockOf(tmp), 'r.cjs', 'dep', 'node_modules/dep/index.js').length, 0, 'require.resolve("dep") edge recorded in the lockfile')

    if (!RESOLVES_FROM_BUNDLE) return skipLoad(t)
    t.assert.equal(await load(t, tmp, 'index.mjs', ['node_modules']), 'index.js DEP\n')
  }))

  test('run --bundle=load keeps a resolve-only require.resolve() edge whose target is not bundled', withTmp(async (t, tmp) => {
    // As worker-farm resolves, when imported, the child it later forks: the parent never loads it, so it isn't bundled, but
    // without its edge the import would throw at load.
    writeProject(tmp, {
      'index.mjs': "import wf from 'wf'\nimport { basename } from 'node:path'\nconsole.log(basename(wf))\n",
      ...installed('wf', { 'index.js': "module.exports = require.resolve('./child')\n", 'child.js': "module.exports = 'never loaded'\n" }),
    })
    t.assert.equal(await capture(t, tmp, 'index.mjs'), 'child.js\n')
    const lock = lockOf(tmp)
    t.assert.notEqual(conditionsOf(lock, 'node_modules/wf/index.js', './child', 'node_modules/wf/child.js').length, 0, 'resolve-only require.resolve("./child") edge recorded')
    t.assert.deepStrictEqual(Object.keys(lock.modules['node_modules/wf'].files), ['index.js'], 'wf/child.js is NOT captured')

    if (!RESOLVES_FROM_BUNDLE) return skipLoad(t)
    t.assert.equal(await load(t, tmp, 'index.mjs', ['node_modules']), 'child.js\n')
  }))

  test('run --lock=add keys require.resolve() edges under require conditions, not "*"', withTmp(async (t, tmp) => {
    // It takes the `require` branch of conditional exports, so under '*' an import could fall back onto its target. Where
    // the hook doesn't see it, the conditions are those observed of a require(): here, of 'a'.
    writeProject(tmp, {
      'index.mjs': "import './r.cjs'\n",
      'r.cjs': "require('a')\nrequire.resolve('b')\nconsole.log('ok')\n",
      ...installed('a', { 'index.js': "module.exports = 'a'\n" }),
      ...installed('b', { 'index.js': "module.exports = 'b'\n" }),
    })
    t.assert.equal(await stasisRun(t, tmp, ['--lock=add'], 'index.mjs'), 'ok\n')
    const recorded = conditionsOf(lockOf(tmp), 'r.cjs', 'b', 'node_modules/b/index.js')
    t.assert.notEqual(recorded.length, 0, 'require.resolve("b") edge recorded')
    for (const conditions of recorded) t.assert.ok(conditions.split(', ').includes('require'), `expected require conditions, got '${conditions}'`)
  }))

  // node:59666: to a CommonJS module whose source a load hook gives, as under bundle=load alone, Node's ESM->CJS translator
  // passes a require() with no .cache or .extensions. The loader prepends their repair to the source, and must put it after
  // the module's directives (else a 'use strict' is demoted), but not take for one a string that begins an expression.
  test('run --bundle=load gives a served CJS module a whole require(), its directives and leading string expressions intact (node:59666)', withTmp(async (t, tmp) => {
    const strictness = "(function () { return this === undefined ? 'strict' : 'sloppy' })()"
    const cases = {
      './require.cjs': [
        "const { Module } = require('node:module')\nmodule.exports = [typeof require.cache, typeof require.extensions, require.cache === Module._cache, require.extensions === Module._extensions]\n",
        ['object', 'object', true, true],
      ],
      './leading-comment.cjs': [`/*! license banner (c) */\n'use strict'\nmodule.exports = ${strictness}\n`, 'strict'],
      './trailing-comment.cjs': [`'use strict'// directive comment, no semicolon\nmodule.exports = ${strictness}\n`, 'strict'],
      // The comment's own line terminator is the only one between the directive and the statement after it.
      './multi-line-comment.cjs': [`'use strict' /* banner\n spanning lines */ module.exports = ${strictness}\n`, 'strict'],
      './string-method.cjs': ["'HELLO'.toLowerCase()\nmodule.exports = 'a' + 'b'\n", 'ab'],
      // No semicolon is inserted before a line that continues the expression.
      './multi-line-expression.cjs': ["'a,b'\n  .split(',')\n  .forEach((w) => { module.exports[w] = true })\n", { a: true, b: true }],
      './in-operator.cjs': ["'length'\nin globalThis\nmodule.exports = 'ok'\n", 'ok'],
    }
    const files = Object.keys(cases)
    const expected = Object.fromEntries(files.map((file) => [file, cases[file][1]]))
    writeProject(tmp, { ...Object.fromEntries(files.map((file) => [file, cases[file][0]])), 'index.mjs': importing(files) })
    t.assert.deepStrictEqual(JSON.parse(await capture(t, tmp, 'index.mjs')), expected)
    t.assert.deepStrictEqual(JSON.parse(await load(t, tmp, 'index.mjs', files)), expected)
  }))

  test('run --bundle=load survives import-fresh-style require.cache busting (node:59666)', withTmp(async (t, tmp) => {
    writeProject(tmp, {
      'counter.cjs': 'globalThis.__n = (globalThis.__n || 0) + 1\nmodule.exports = globalThis.__n\n',
      'index.cjs': `
        const fresh = (id) => { delete require.cache[require.resolve(id)]; return require(id) }
        const plain = [require('./counter.cjs'), require('./counter.cjs')]
        console.log(JSON.stringify([...plain, fresh('./counter.cjs'), fresh('./counter.cjs')]))
      `,
    })
    t.assert.equal(await capture(t, tmp, 'index.cjs'), '[1,1,2,3]\n')

    // Only the entry is served from the bundle alone: counter.cjs, on disk, has its require.resolve() work on any Node. Not
    // asserted is that it's evaluated afresh, as a served module is in the ESM loader's own CJS cache, not Module._cache.
    const counts = JSON.parse(await load(t, tmp, 'index.cjs', ['index.cjs']))
    t.assert.equal(counts.length, 4)
    t.assert.ok(counts.every((n) => typeof n === 'number'), `expected 4 numbers, got ${counts}`)
    t.assert.equal(counts[0], counts[1], 'the two plain require()s return a consistent value')
  }))
})
