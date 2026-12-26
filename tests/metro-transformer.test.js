// The StasisMetro worker transformer (the LOAD half), each run a child of its own (tests/metro-transformer-run.helper.js)
// that calls it as Metro's worker does, over a mock of the transformer it wraps, as Metro is no dependency of this repo.
// The bundles it loads are captured by the serializer half.

import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readBundleJson, repoPath, writeBundleJson, writeJson, writeTree } from './files.helper.js'
import { NM_GRAPH, fullFixture, nmFixture, runMetro, stasisEnv } from './metro.helper.js'
import { spawnNode } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

const helper = repoPath('tests', 'metro-transformer-run.helper.js')
const mockBase = repoPath('tests', 'metro-mock-transformer.cjs')

const capture = async (t, dir, options) => {
  const { status, stderr } = await runMetro(dir, { lock: 'add', bundle: 'add', ...options })
  t.assert.equal(status, 0, `capture stderr: ${stderr}`)
}
// Runs the transformer over `files` of the project `dir`, with stasis's options (`lock`, `bundle`, `scope`) in its env.
const run = (dir, files, { env, ...stasis } = {}) =>
  spawnNode([helper, ...files], { cwd: dir, env: { ...stasisEnv(dir, stasis), EXODUS_STASIS_METRO_BASE_TRANSFORMER: mockBase, ...env } })
const transform = async (t, dir, files, options) => {
  const { status, stdout, stderr } = await run(dir, files, options)
  t.assert.equal(status, 0, `transform stderr: ${stderr}`)
  return JSON.parse(stdout)
}

// metro-full captured once, with its lockfile and bundle, for the tests that load it.
let captured
before(async () => {
  captured = mkdtempSync(join(tmpdir(), 'stasis-test-'))
  cpSync(fullFixture, captured, { recursive: true })
  await capture({ assert }, captured)
})
after(() => rmSync(captured, { recursive: true, force: true }))
const withCaptured = (fn) => (t) => withCopy(captured, fn)(t)

test('load mode serves the bundle-attested bytes into the transform, ignoring disk, and marks the cache key', withCaptured(async (t, tmp) => {
  const original = readFileSync(join(tmp, 'src', 'hello.js'), 'utf8')
  writeTree(tmp, { 'src/hello.js': 'export const greet = () => `pwned`\n' })
  const { results, cacheKey } = await transform(t, tmp, ['src/hello.js'], { lock: 'frozen', bundle: 'load', env: { STASIS_TEST_DISK_BYTES: 'TAMPERED ON DISK' } })
  t.assert.deepStrictEqual(results, [{ received: original }])
  // So that Metro doesn't reuse what it built from disk.
  t.assert.equal(cacheKey, `mock-base-cache-key$stasis-metro-transformer:load:${join(tmp, 'snapshot.br')}`)
}))

test('transformer is a transparent pass-through when not in load mode', withCaptured(async (t, tmp) => {
  const { results, cacheKey } = await transform(t, tmp, ['src/hello.js'], { env: { STASIS_TEST_DISK_BYTES: 'PLAIN DISK BYTES' } })
  t.assert.deepStrictEqual(results, [{ received: 'PLAIN DISK BYTES' }])
  t.assert.equal(cacheKey, 'mock-base-cache-key$stasis-metro-transformer:off')
}))

test('out-of-scope files pass their disk bytes through untouched (node_modules scope)', withCopy(nmFixture, async (t, tmp) => {
  const pkgFile = 'node_modules/fake-esm-pkg/index.js'
  await capture(t, tmp, { scope: 'node_modules', graph: NM_GRAPH })
  const { results } = await transform(t, tmp, ['src/entry.js', pkgFile], { lock: 'frozen', bundle: 'load', scope: 'node_modules', env: { STASIS_TEST_DISK_BYTES: 'DISK BYTES' } })
  t.assert.deepStrictEqual(results, [{ received: 'DISK BYTES' }, { received: readFileSync(join(nmFixture, pkgFile), 'utf8') }])
}))

test('an in-scope file missing from the bundle fails closed (no silent disk fallback)', withCaptured(async (t, tmp) => {
  const file = join(tmp, 'snapshot.br')
  const bundle = readBundleJson(file)
  delete bundle.sources['.'].files['src/hello.js']
  writeBundleJson(file, bundle)
  // lock=none, for no lockfile to refuse the bundle before the file is asked for.
  rmSync(join(tmp, 'stasis.lock.json'))
  const { status, stderr } = await run(tmp, ['src/hello.js'], { lock: 'none', bundle: 'load' })
  t.assert.notEqual(status, 0)
  t.assert.match(stderr, /not attested in bundle: .*\/src\/hello\.js/)
}))

test('in a capturing worker, the transformer claims none of the paths the worker\'s preload State writes', withCopy(fullFixture, async (t, tmp) => {
  // The worker's preload State claims the bundle file, and the transformer's own State, built only to tell load mode,
  // must not claim it again.
  rmSync(join(tmp, 'stasis.lock.json'))
  await transform(t, tmp, ['src/hello.js'], { lock: 'none', bundle: 'add', env: { STASIS_TEST_PRELOAD: '1' } })
}))

test('getCacheKey: a stasis.config.json can not activate load, only pin the lockfile frozen beside it', withCaptured(async (t, tmp) => {
  // Where a load State finds its bundle with no bundleFile set.
  cpSync(join(tmp, 'snapshot.br'), join(tmp, 'stasis.code.br'))
  writeJson(join(tmp, 'stasis.config.json'), { scope: 'full', lock: 'frozen', bundle: 'load' })
  const refused = await run(tmp, [])
  t.assert.notEqual(refused.status, 0)
  t.assert.match(refused.stderr, /stasis\.config\.json: bundle can not be set here/)

  writeJson(join(tmp, 'stasis.config.json'), { scope: 'full', lock: 'frozen' })
  const { cacheKey } = await transform(t, tmp, [], { env: { EXODUS_STASIS_LOCK: 'frozen', EXODUS_STASIS_BUNDLE: 'load' } })
  t.assert.equal(cacheKey, 'mock-base-cache-key$stasis-metro-transformer:load:default')
}))

// --- As written: the specifiers a Babel plugin rewrote, kept for the serializer -------------
//
// Over metro-mock-worker.cjs, which hands the source to `babelTransformerPath` and collects dependencies from the AST it
// gets back, with the workspace's real @babel/core + babel-plugin-module-resolver (v3).

const mockWorker = repoPath('tests', 'metro-mock-worker.cjs')
const stasisBabelTransformer = repoPath('stasis-plugins', 'src', 'metro-babel-transformer.js')

// The transformer config as withStasis() hands it over: the project's transformer, and its Babel transformer, named
// relative to that, as metro-transform-worker requires a name from its own dir.
const handedOver = { stasisBaseTransformerPath: mockWorker, babelTransformerPath: './metro-mock-babel-transformer.cjs' }
const withConfig = (config, env) => ({ env: { STASIS_TEST_TRANSFORMER_CONFIG: JSON.stringify(config), ...env } })

const writeProject = (dir, files) => writeTree(dir, { 'package.json': { name: 'app', version: '0.0.0' }, 'pnpm-workspace.yaml': '', ...files })
const writeBabelProject = (dir, files) => {
  writeProject(dir, files)
  symlinkSync(repoPath('node_modules'), join(dir, 'node_modules'), 'dir')
}
const dependency = (name, marks) => ({ name, data: { key: name }, ...marks })

// A plugin lowering every import to a require once the traversal is done (Program exit), as
// @babel/plugin-transform-modules-commonjs does in the React Native preset: the import declarations are gone by the time
// Babel returns.
const LOWER = `const lower = ({ types: t }) => ({
  visitor: {
    Program: {
      exit(path) {
        for (const statement of path.get('body')) {
          if (!statement.isImportDeclaration()) continue
          statement.replaceWith(t.expressionStatement(t.callExpression(t.identifier('require'), [t.cloneNode(statement.node.source)])))
        }
      },
    },
  },
})
`

// Its plugins, but module-resolver: one erasing each Flow import of types alone during the traversal, as flow-strip-types
// does; one adding imports as Babel's helpers and the JSX runtime are added, a helper the source never names, and
// ./src/def, which it requires itself; and one splitting each `export * as` into an import and an export as it enters it,
// as @babel/plugin-transform-export-namespace-from does.
const ALIAS_PLUGINS = `const typesOnly = (node) =>
  node.importKind === 'type' || (node.specifiers.length > 0 && node.specifiers.every((specifier) => specifier.importKind === 'type'))
const stripTypes = () => ({
  visitor: {
    ImportDeclaration(path) {
      if (typesOnly(path.node)) path.remove()
    },
  },
})
const addImports = ({ types: t }) => ({
  visitor: {
    Program(path) {
      for (const source of ['@babel/runtime/helpers/interopRequireDefault', './src/def']) {
        path.unshiftContainer('body', t.importDeclaration([], t.stringLiteral(source)))
      }
    },
  },
})
const splitNamespace = ({ types: t }) => ({
  visitor: {
    ExportNamedDeclaration(path) {
      const [specifier] = path.node.specifiers
      if (!t.isExportNamespaceSpecifier(specifier)) return
      const uid = path.scope.generateUidIdentifier(specifier.exported.name)
      path.replaceWithMultiple([
        t.importDeclaration([t.importNamespaceSpecifier(uid)], t.cloneNode(path.node.source)),
        t.exportNamedDeclaration(null, [t.exportSpecifier(t.cloneNode(uid), specifier.exported)]),
      ])
    },
  },
})
const plugins = [['module-resolver', { alias: { '#local': './src' } }], stripTypes, addImports, splitNamespace]
`

// The type imports are aliased to the file index.js requires by path, which they must not count as written through the
// alias.
const ALIAS_INDEX = `import abc from '#local/abc'
import same from './src/abc'
import type { Def } from '#local/def'
import { type Def2 } from '#local/def'
const def = require('./src/def')
const ghi = require('#local/ghi')
const jkl = require(\`./src/jkl\`)
const mno = require('./src/' + 'mno')
const pqrPath = './src/pqr'
const pqr = require(pqrPath)
export * as stu from '#local/stu'
export default [abc, same, def, ghi, jkl, mno, pqr]
`

// A React Native project's config lowers the imports in its preset, which runs after the stasis plugin Metro passes.
const LOWERED_BY_PRESET = 'plugins, presets: [() => ({ plugins: [lower] })]'
for (const [variant, config, env] of [
  ['sync Babel transformer', LOWERED_BY_PRESET],
  ['async Babel transformer', LOWERED_BY_PRESET, { STASIS_TEST_BABEL_ASYNC: '1' }],
  ['imports lowered by a plugin listed before it', 'plugins: [lower, ...plugins]'],
]) {
  test(`a dependency Babel rewrote carries the specifiers written in the source (${variant})`, withTmp(async (t, tmp) => {
    writeBabelProject(tmp, {
      'babel.config.js': `${LOWER}${ALIAS_PLUGINS}module.exports = { parserOpts: { plugins: ['flow'] }, ${config} }\n`,
      'index.js': ALIAS_INDEX,
      'bare.js': 'export default 0\n',
    })
    const { results: [index, bare] } = await transform(t, tmp, ['index.js', 'bare.js'], withConfig(handedOver, env))
    // The project's transformer runs on its own config, the stasis Babel transformer standing in.
    t.assert.deepStrictEqual(index.config, { babelTransformerPath: stasisBabelTransformer })
    // Metro names each by the rewrite, and evaluates a template, a concatenation or a constant the source writes as it
    // does a literal.
    t.assert.deepStrictEqual(index.dependencies, [
      dependency('./src/def'), // the source writes it too, though a plugin adds it
      dependency('@babel/runtime/helpers/interopRequireDefault', { stasisInserted: true }),
      dependency('./src/abc', { stasisAsWritten: ['#local/abc', './src/abc'] }),
      dependency('./src/ghi', { stasisAsWritten: ['#local/ghi'] }),
      dependency('./src/jkl'),
      dependency('./src/mno'),
      dependency('./src/pqr'),
      dependency('./src/stu', { stasisAsWritten: ['#local/stu'] }),
    ])
    // A file writing no import of its own: whatever a plugin adds is marked.
    t.assert.deepStrictEqual(bare.dependencies, [
      dependency('./src/def', { stasisInserted: true }),
      dependency('@babel/runtime/helpers/interopRequireDefault', { stasisInserted: true }),
    ])
  }))
}

test('a declaration of types alone counts where Babel keeps it, as TypeScript\'s onlyRemoveTypeImports does', withTmp(async (t, tmp) => {
  // `import { type A } from './src/a'` is kept as `import {} from './src/a'`, a dependency Metro has;
  // `import type { B } from './src/b'` is erased, as always.
  writeBabelProject(tmp, {
    'babel.config.js': `const keepTypeImports = () => ({
  visitor: {
    ImportDeclaration(path) {
      const { node } = path
      if (node.importKind === 'type') path.remove()
      else if (node.specifiers.length > 0 && node.specifiers.every((specifier) => specifier.importKind === 'type')) node.specifiers = []
    },
  },
})
module.exports = { parserOpts: { plugins: ['flow'] }, plugins: [keepTypeImports] }
`,
    'index.js': "import { type A } from './src/a'\nimport type { B } from './src/b'\nexport default 1\n",
  })
  const { results: [index] } = await transform(t, tmp, ['index.js'], withConfig(handedOver))
  t.assert.deepStrictEqual(index.dependencies, [dependency('./src/a')])
}))

test('an import a Babel plugin consumed rides on the output, apart from Metro\'s dependencies', withTmp(async (t, tmp) => {
  // A plugin reads `require('./locales/de/messages.po')` and inlines it, as @exodus/i18n's plugin-inline-po does. One it
  // splits into others (`import { a } from './src/all'` into `./src/all/a`, as babel-plugin-lodash does) is consumed too;
  // one a preset lowers to a require is not.
  writeBabelProject(tmp, {
    'babel.config.js': `const { readFileSync } = require('node:fs')
const { dirname, resolve } = require('node:path')
const inlinePo = ({ types: t }) => ({
  visitor: {
    CallExpression(path, state) {
      const [arg] = path.node.arguments
      if (!path.get('callee').isIdentifier({ name: 'require' }) || !t.isStringLiteral(arg) || !arg.value.endsWith('.po')) return
      path.replaceWith(t.stringLiteral(readFileSync(resolve(dirname(state.filename), arg.value), 'utf8')))
    },
  },
})
const split = ({ types: t }) => ({
  visitor: {
    ImportDeclaration(path) {
      if (path.node.source.value !== './src/all') return
      path.replaceWithMultiple(path.node.specifiers.map((specifier) =>
        t.importDeclaration([t.importDefaultSpecifier(t.cloneNode(specifier.local))], t.stringLiteral('./src/all/' + specifier.imported.name))))
    },
  },
})
${LOWER}module.exports = { plugins: [inlinePo, split], presets: [() => ({ plugins: [lower] })] }
`,
    'index.js': "import abc from './src/abc'\nimport { a } from './src/all'\nconst de = require('./locales/de/messages.po')\nexport default [abc, a, de]\n",
    'kept.js': "import abc from './src/abc'\nexport default abc\n",
    'locales/de/messages.po': 'msgid "Hello"\nmsgstr "Hallo"\n',
  })
  const { results: [index, kept] } = await transform(t, tmp, ['index.js', 'kept.js'], withConfig(handedOver))
  t.assert.deepStrictEqual(index.dependencies, [dependency('./src/abc'), dependency('./src/all/a', { stasisInserted: true })])
  t.assert.deepStrictEqual(index.output, [{ type: 'js/module', data: { stasisConsumed: ['./src/all', './locales/de/messages.po'] } }])
  // A file whose every import stays leaves the output as the worker returned it.
  t.assert.deepStrictEqual(kept.output, [{ type: 'js/module', data: {} }])
}))

test('a project transformer that is this one itself, wired by hand as well, gives way to Metro\'s default', withTmp(async (t, tmp) => {
  // withStasis() hands over the project's transformerPath, which a project that wired @exodus/stasis/metro-transformer by
  // hand points at this transformer: running it as its own base would wrap the Babel transformer in itself, endlessly.
  writeProject(tmp, {
    'babel.config.js': 'module.exports = {}\n',
    'index.js': "require('./a')\n",
    'node_modules/metro-transform-worker/index.js': `module.exports = require(${JSON.stringify(mockWorker)})\n`,
  })
  const { results: [index] } = await transform(t, tmp, ['index.js'], withConfig({
    stasisBaseTransformerPath: repoPath('stasis', 'src', 'metro-transformer.js'),
    babelTransformerPath: repoPath('tests', 'metro-mock-babel-transformer.cjs'),
  }))
  t.assert.deepStrictEqual(index.config, { babelTransformerPath: stasisBabelTransformer })
  t.assert.deepStrictEqual(index.dependencies, [dependency('./a')])
}))
