import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { sha512integrity } from '@exodus/stasis-core/state-util'
import { bundleFromLockfile } from '../stasis/src/cmd/build.js'
import { buildFails, builds, prints, succeeds, writeBundle } from './build.helper.js'
import { fixturePath, readJson, readLockfile, writeBundleJson, writeTree } from './files.helper.js'
import { CONCURRENCY, runCli } from './spawn.helper.js'
import { tgzOfDir } from './stasis-tgz.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

const fullFixture = fixturePath('esbuild-full')
const withFull = (fn) => withCopy(fullFixture, fn)

// An entry printing `hello, world`, its imports, and the file of a greeting it imports.
const greeting = (entry) => ({
  files: {
    [entry]: "import { greet } from './greet.js'\nconsole.log(greet('world'))\n",
    'src/greet.js': 'export const greet = (n) => `hello, ${n}`\n',
  },
  imports: { [entry]: { './greet.js': 'src/greet.js' } },
})

describe('stasis build (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  // As a `browser` field maps one, which --mainFields has the build look up; for Node alone, none is recorded.
  test("a built-in's edge is followed as a bundler's (--mainFields), and never as Node's", withTmp(async (t, tmp) => {
    writeBundle(tmp, {
      'src/entry.js': "import * as fs from 'fs'\nconsole.log(fs.shim ?? typeof fs.readFileSync)\n",
      'src/shim.js': "export const shim = 'shim'\n",
    }, { imports: { 'src/entry.js': { fs: 'src/shim.js' } } })
    t.assert.equal((await builds(t, tmp, ['app.code.br'], 'node.mjs')).printed, 'function')
    t.assert.equal((await builds(t, tmp, ['--mainFields=browser,main', 'app.code.br'], 'browser.mjs')).printed, 'shim')
  }))

  // app.code.br, `stasis bundle` of the fixture's entry.
  let bundled
  before(async () => {
    bundled = mkdtempSync(join(tmpdir(), 'stasis-test-'))
    await succeeds({ assert }, fullFixture, ['bundle', `--output=${join(bundled, 'app.code.br')}`, 'src/entry.js'])
  })
  after(() => rmSync(bundled, { recursive: true, force: true }))
  // A test body in a directory that holds that bundle alone.
  const withBundle = (fn) => withTmp((t, tmp) => {
    copyFileSync(join(bundled, 'app.code.br'), join(tmp, 'app.code.br'))
    return fn(t, tmp)
  })

  // ----- the artifact -------------------------------------------------------------------

  test('build from a bundle is self-contained: in a dir with no sources or package.json, it builds the sole entry', withBundle(async (t, tmp) => {
    const { stderr, printed } = await builds(t, tmp, ['app.code.br'])
    t.assert.match(stderr, /Built src\/entry\.js/)
    t.assert.equal(printed, 'hello, world')
  }))

  test('build follows the bundle\'s recorded bytes, not whatever is on disk', withBundle(async (t, tmp) => {
    writeTree(tmp, {
      'package.json': { name: 'x', version: '0.0.0', private: true, type: 'module' },
      'src/hello.js': 'export const greet = (n) => `DISK-VERSION ${n}`\n',
      'src/entry.js': "import { greet } from './hello.js'\nconsole.log(greet('world'))\n",
    })
    t.assert.equal((await builds(t, tmp, ['app.code.br'])).printed, 'hello, world')
    t.assert.doesNotMatch(readFileSync(join(tmp, 'out.js'), 'utf8'), /DISK-VERSION/)
  }))

  test('build ignores a stray stasis.code.br in the tree (no disk bundle discovery)', withBundle(async (t, tmp) => {
    // Of another scope, which a State that read it would refuse.
    writeTree(tmp, { 'package.json': { name: 'x', version: '0.0.0', private: true, type: 'module' } })
    writeBundleJson(join(tmp, 'stasis.code.br'), { version: 1, config: { scope: 'node_modules' }, modules: {}, formats: {}, imports: {} })
    t.assert.equal((await builds(t, tmp, ['app.code.br'])).printed, 'hello, world')
  }))

  test('build from a lockfile reads and verifies sources from disk', withFull(async (t, tmp) => {
    const { stderr, printed } = await builds(t, tmp, ['stasis.lock.json'])
    t.assert.match(stderr, /Built src\/entry\.js from lockfile/)
    t.assert.equal(printed, 'hello, world')
  }))

  test('build from a lockfile fails closed when a source was changed on disk', withFull(async (t, tmp) => {
    writeTree(tmp, { 'src/hello.js': 'export const greet = (n) => `pwned, ${n}`\n' })
    await buildFails(t, tmp, ['stasis.lock.json'], /src\/hello\.js does not match the lockfile/)
  }))

  test('build from a .stasis.tgz builds the bundle of its files, held to its stasis.lock.json, none of disk', withTmp(async (t, tmp) => {
    writeTree(tmp, {
      'package.json': { name: 'x', version: '0.0.0', private: true, type: 'module' },
      'app.stasis.tgz': tgzOfDir(fullFixture),
      'tampered.stasis.tgz': tgzOfDir(fullFixture, { 'src/hello.js': 'export const greet = (n) => `pwned, ${n}`\n' }),
    })
    const { stderr, printed } = await builds(t, tmp, ['app.stasis.tgz'])
    t.assert.match(stderr, /Built src\/entry\.js from bundle app\.stasis\.tgz to out\.js/u)
    t.assert.equal(printed, 'hello, world')
    await buildFails(t, tmp, ['tampered.stasis.tgz'], /tampered\.stasis\.tgz: stasis: src\/hello\.js does not match the lockfile/u, 'pwned.js')
  }))

  test('build is artifact-driven: a conflicting project stasis.config.json is ignored', withFull(async (t, tmp) => {
    writeTree(tmp, { 'stasis.config.json': { scope: 'node_modules', lock: 'frozen' } })
    t.assert.equal((await builds(t, tmp, ['stasis.lock.json'])).printed, 'hello, world')
  }))

  test('build rejects a node_modules-scope artifact', withCopy(fixturePath('esbuild-nm'), (t, tmp) =>
    buildFails(t, tmp, ['stasis.lock.json'], /full-scope artifact/)))

  test('build --platform=node takes the edges a file resolves apart under require() and import(), as Node does', withTmp(async (t, tmp) => {
    writeTree(tmp, {
      'package.json': { name: 'split', version: '1.0.0', type: 'module' },
      'node_modules/dual/package.json': { name: 'dual', version: '1.0.0', exports: { require: './c.cjs', import: './m.js' } },
      'node_modules/dual/c.cjs': "module.exports = 'cjs'\n",
      'node_modules/dual/m.js': "export default 'esm'\n",
      'legacy.cjs': "const cjs = require('dual')\nmodule.exports = import('dual').then((esm) => [esm.default, cjs])\n",
      'api.js': "import both from './legacy.cjs'\nconsole.log(...await both)\n",
    })
    await succeeds(t, tmp, ['bundle', 'api.js'])
    t.assert.equal((await builds(t, tmp, ['--platform=node', 'stasis.code.br'], 'out.mjs')).printed, 'esm cjs')
  }))

  // ----- what the built entry reaches must be JavaScript or TypeScript ------------------

  test('build rejects a non-JS (Solidity) bundle', withCopy(fixturePath('solidity-bundle', 'basic'), async (t, tmp) => {
    await succeeds(t, tmp, ['bundle', '--output=s.code.br', 'src/A.sol'])
    await buildFails(t, tmp, ['s.code.br'], /JavaScript\/TypeScript/)
  }))

  test('build a code-only entry from an artifact that also carries another entry\'s asset, a non-JS entry, and a non-JS file no entry reaches', withTmp(async (t, tmp) => {
    const { files, imports } = greeting('src/code.js')
    writeBundle(tmp, {
      ...files,
      'src/app.js': "import logo from './logo.svg'\nconsole.log(logo)\n",
      'src/logo.svg': '<svg></svg>\n',
      'android/app/build.gradle': "apply plugin: 'com.android.application'\n",
      // As `stasis add` attests one.
      'android/build.gradle': 'buildscript {}\n',
    }, {
      entries: ['src/app.js', 'src/code.js', 'android/app/build.gradle'],
      formats: { 'src/logo.svg': 'resource', 'android/app/build.gradle': 'gradle', 'android/build.gradle': 'gradle' },
      imports,
    })
    const { stderr, printed } = await builds(t, tmp, ['app.code.br', 'src/code.js'])
    t.assert.match(stderr, /Built src\/code\.js/)
    t.assert.equal(printed, 'hello, world')
    await buildFails(t, tmp, ['app.code.br', 'android/app/build.gradle'], /JavaScript\/TypeScript/, 'gradle.js')
  }))

  test('build still rejects a non-JS file that IS reachable from the built entry', withTmp(async (t, tmp) => {
    writeBundle(tmp, {
      'src/entry.js': "import './config.gradle'\nconsole.log('hi')\n",
      'src/config.gradle': "apply plugin: 'x'\n",
    }, { imports: { 'src/entry.js': { './config.gradle': 'src/config.gradle' } } })
    await buildFails(t, tmp, ['app.code.br'], /JavaScript\/TypeScript.*config\.gradle/)
  }))

  // ----- the output ---------------------------------------------------------------------

  test('build forwards --format and --minify to esbuild', withFull(async (t, tmp) => {
    const { printed } = await builds(t, tmp, ['--format=cjs', '--minify', 'stasis.lock.json'], 'out.cjs')
    // esbuild's banner of each file's path.
    t.assert.doesNotMatch(readFileSync(join(tmp, 'out.cjs'), 'utf8'), /\/\/ src\//, 'minified output should not carry path-banner comments')
    t.assert.equal(printed, 'hello, world')
  }))

  test('build forwards --sourcemap (emits a .map alongside the output)', withFull(async (t, tmp) => {
    const { printed } = await builds(t, tmp, ['--sourcemap', 'stasis.lock.json'])
    t.assert.ok(existsSync(join(tmp, 'out.js.map')), 'a .map file is written next to out.js')
    t.assert.match(readFileSync(join(tmp, 'out.js'), 'utf8'), /sourceMappingURL=out\.js\.map/)
    t.assert.equal(printed, 'hello, world')
  }))

  test('build writes into a directory --output (esbuild names the file from the entry)', withFull(async (t, tmp) => {
    await succeeds(t, tmp, ['build', '--output=dist', 'stasis.lock.json'])
    t.assert.equal(await prints(t, join(tmp, 'dist', 'entry.js')), 'hello, world')
  }))

  test('build refuses to overwrite a source the artifact records (no data loss)', withFull(async (t, tmp) => {
    // Before it writes anything: esbuild's own check comes once it has overwritten the file.
    const hello = join(tmp, 'src', 'hello.js')
    const original = readFileSync(hello, 'utf8')
    const { status, stderr } = await runCli(['build', '--output=src/hello.js', 'stasis.lock.json'], { cwd: tmp })
    t.assert.notEqual(status, 0)
    t.assert.match(stderr, /refusing to write 'src\/hello\.js' -- it is a source the artifact records/)
    t.assert.equal(readFileSync(hello, 'utf8'), original, 'the recorded source must be untouched')
  }))

  // ----- what the build defines, by flag or by the artifact's stasis.config.json ---------

  // An app.code.br that carries a stasis.config.json, as one of a config setting `extra` does.
  const writeConfigured = (dir, source, config, entry = 'src/entry.js') => writeBundle(dir, { [entry]: source, 'stasis.config.json': JSON.stringify(config) })
  const DEV = "console.log(__DEV__ ? 'DEV' : 'PROD')\n"

  test('build forwards --define to esbuild', withTmp(async (t, tmp) => {
    writeBundle(tmp, { 'src/entry.js': DEV })
    t.assert.equal((await builds(t, tmp, ['--define=__DEV__=false', 'app.code.br'])).printed, 'PROD')
  }))

  test("build takes the artifact's stasis.config.json's own define for every entry, named in its entries or not, under the flags given", withTmp(async (t, tmp) => {
    for (const config of [{ extra: [], define: ['__DEV__=false'] }, { extra: [], define: '__DEV__=false', entries: { 'src/entry.js': { jsx: true } } }, { extra: [], define: '__DEV__=false', entries: { 'src/other.js': {} } }]) {
      writeConfigured(tmp, DEV, config)
      // eslint-disable-next-line no-await-in-loop -- one artifact, rewritten for each config
      const { stderr, printed } = await builds(t, tmp, ['app.code.br'])
      t.assert.match(stderr, /src\/entry\.js: --define=__DEV__=false, as stasis\.config\.json's define sets/u, JSON.stringify(config))
      t.assert.equal(printed, 'PROD', JSON.stringify(config))
    }
    const own = await builds(t, tmp, ['--define=__DEV__=true', 'app.code.br'])
    t.assert.doesNotMatch(own.stderr, /as stasis\.config\.json's define sets/u)
    t.assert.equal(own.printed, 'DEV')
    writeConfigured(tmp, DEV, { define: ['__DEV__=false'], entries: { 'src/other.js': { define: '__DEV__=true' } } })
    await buildFails(t, tmp, ['app.code.br'], /stasis build: the artifact's stasis\.config\.json: define can't be combined with entries "src\/other\.js"'s define/u, 'both.js')
    writeConfigured(tmp, DEV, { define: { __DEV__: false } })
    await buildFails(t, tmp, ['app.code.br'], /stasis build: the artifact's stasis\.config\.json: define must be a string or an array of strings/u, 'bad.js')
  }))

  test("build defines __DEV__ as false and process.env.NODE_ENV as \"production\" where the artifact's stasis.config.json sets production, beneath its define and the flags", withTmp(async (t, tmp) => {
    // One string logged: Node colours a logged number or boolean under FORCE_COLOR (as CI sets it).
    const source = "console.log(`${typeof __DEV__ === 'undefined' ? 'unset' : __DEV__} ${process.env.NODE_ENV}`)\n"
    const built = async (config, flags = []) => {
      writeConfigured(tmp, source, config)
      const { stderr, printed } = await builds(t, tmp, [...flags, 'app.code.br'])
      const taken = /src\/entry\.js: (.*), as stasis\.config\.json's production sets/u.exec(stderr)?.[1] ?? null
      return { printed, taken }
    }
    const both = '--define=__DEV__=false --define=process.env.NODE_ENV="production"'
    for (const [config, flags, expected] of [
      // Named in its entries or not; beside a define of another name.
      [{ extra: [], production: true }, [], { printed: 'false production', taken: both }],
      [{ extra: [], production: true, entries: { 'src/entry.js': { jsx: true } } }, [], { printed: 'false production', taken: both }],
      [{ extra: [], production: true, define: 'LEVEL=2' }, [], { printed: 'false production', taken: both }],
      // Each name replaced alone by the config's define, an entry's, or a flag.
      [{ extra: [], production: true, define: 'process.env.NODE_ENV="staging"' }, [], { printed: 'false staging', taken: '--define=__DEV__=false' }],
      [{ extra: [], production: true, entries: { 'src/entry.js': { define: '__DEV__=true' } } }, [], { printed: 'true production', taken: '--define=process.env.NODE_ENV="production"' }],
      [{ extra: [], production: true }, ['--define=__DEV__=true'], { printed: 'true production', taken: '--define=process.env.NODE_ENV="production"' }],
      [{ extra: [], production: true }, ['--define=__DEV__=true', '--define=process.env.NODE_ENV="staging"'], { printed: 'true staging', taken: null }],
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one artifact, rewritten for each config
      t.assert.deepStrictEqual(await built(config, flags), expected, JSON.stringify([config, flags]))
    }
    // Neither defined where production is false.
    t.assert.equal((await built({ extra: [], production: false })).taken, null)
    t.assert.match(readFileSync(join(tmp, 'out.js'), 'utf8'), /__DEV__[\s\S]*process\.env\.NODE_ENV/u)
    writeConfigured(tmp, source, { production: 'yes' })
    await buildFails(t, tmp, ['app.code.br'], /stasis build: the artifact's stasis\.config\.json: production must be true or false, got "yes"/u, 'bad.js')
  }))

  test("build takes the options of a glob pattern in the artifact's stasis.config.json's entries that matches the entry", withTmp(async (t, tmp) => {
    const APP = 'apps/a/src/index.js'
    const DOTFILE = 'apps/.a/src/index.js'
    const DEPENDENCY = 'node_modules/dep/index.js'
    // [the config's entries, the define taken and the entry it is taken of, the built entry].
    for (const [entries, expected, entry = APP] of [
      [{ './apps/*/src/index.js': { define: 'B=1' } }, ['--define=B=1', '"./apps/*/src/index.js"']],
      [{ 'lib/*.js': { define: 'B=1' }, 'apps/{a,b}/**/*.js': { define: 'B=2' } }, ['--define=B=2', '"apps/{a,b}/**/*.js"']],
      // Its own path first, were a pattern to match it too.
      [{ 'apps/**': { define: 'B=1' }, [APP]: { define: 'B=2' } }, ['--define=B=2', `"${APP}"`]],
      // As `stasis bundle` matches it: no dotfile by a `*`, nothing in a node_modules, its braces whole.
      [{ 'apps/*/lib/*.js': { define: 'B=1' } }, null],
      [{ 'apps/*/src/index.js': { define: 'B=1' } }, null, DOTFILE],
      [{ '**/index.js': { define: 'B=1' } }, null, DEPENDENCY],
      [{ [DEPENDENCY]: { define: 'B=1' } }, ['--define=B=1', `"${DEPENDENCY}"`], DEPENDENCY],
      [{ '{apps/a,lib}/src/*.js': { define: 'B=1' } }, ['--define=B=1', '"{apps/a,lib}/src/*.js"']],
    ]) {
      writeConfigured(tmp, DEV, { extra: [], entries }, entry)
      // eslint-disable-next-line no-await-in-loop -- one artifact, rewritten for each config
      const stderr = await succeeds(t, tmp, ['build', '--define=__DEV__=true', '--define=A=0', '--output=out.js', 'app.code.br'])
      const taken = /: (.+), as stasis\.config\.json's entries (.+) sets/u.exec(stderr)?.slice(1) ?? null
      t.assert.deepStrictEqual(taken, expected, JSON.stringify([entries, entry]))
    }
    // As there, a pattern walking through a `..` is refused.
    writeConfigured(tmp, DEV, { extra: [], entries: { '{apps/a/src,lib}/../src/index.js': { define: 'B=1' } } }, APP)
    await buildFails(t, tmp, ['app.code.br'], /stasis build: the artifact's stasis\.config\.json: entries "\{apps\/a\/src,lib\}\/\.\.\/src\/index\.js": a glob pattern may hold no \. or \.\. segment but a leading \.\//u, 'walking.js')
  }))

  // ----- the other flags ----------------------------------------------------------------

  for (const [name, args, error] of [
    ['a malformed --define', ['--define=NOPE', 'missing.code.br'], /--define must be KEY=VALUE/],
    ['a malformed --loader', ['--loader=jsx', 'missing.code.br'], /--loader must be \.EXT:LOADER/],
    ['an invalid --format', ['--format=umd', 'missing.code.br'], /--format must be esm, cjs, or iife/],
    ['an invalid --platform', ['--platform=v8', 'missing.code.br'], /--platform must be node, browser, neutral, or hermes/],
    ['--flow with --babel, whose config compiles Flow itself', ['--flow', '--babel', 'missing.code.br'], /--flow and --babel don't combine/],
    ['no artifact', [], /Nothing to build/],
    ['more than one entry', ['missing.code.br', 'b.js', 'c.js'], /optional entry point/],
  ]) {
    test(`build rejects ${name}`, withTmp((t, tmp) => buildFails(t, tmp, args, error)))
  }

  test('build externalizes a non-recorded specifier only when --external names it', withTmp(async (t, tmp) => {
    // The artifact doesn't record ext-pkg, as a capture with it external doesn't.
    writeBundle(tmp, {
      'src/entry.js': "import ext from 'ext-pkg'\nimport { greet } from './hello.js'\nconsole.log(greet(typeof ext))\n",
      'src/hello.js': "export const greet = (n) => 'hello, ' + n\n",
    }, { imports: { 'src/entry.js': { './hello.js': 'src/hello.js' } } })
    await buildFails(t, tmp, ['--format=cjs', 'app.code.br'], /Could not resolve "ext-pkg"/, 'out.cjs')

    await succeeds(t, tmp, ['build', '--format=cjs', '--external=ext-pkg', '--output=out.cjs', 'app.code.br'])
    const out = readFileSync(join(tmp, 'out.cjs'), 'utf8')
    t.assert.match(out, /require\(["']ext-pkg["']\)/, 'the external must survive as a runtime require')
    t.assert.match(out, /hello, /, 'the recorded local edge must still be inlined')
  }))

  test('build forwards --loader to enable JSX in a .js file', withTmp(async (t, tmp) => {
    // The React Native convention, which esbuild's .js loader rejects.
    writeBundle(tmp, { 'src/app.js': "/** @jsx h */\nconst h = (t, _p, ...k) => `<${t}>${k.join('')}</${t}>`\nconst App = () => <p>hi</p>\nconsole.log(App())\n" })
    await buildFails(t, tmp, ['--format=cjs', 'app.code.br'], /The JSX syntax extension is not currently enabled/, 'out.cjs')
    t.assert.equal((await builds(t, tmp, ['--format=cjs', '--loader=.js:jsx', 'app.code.br'], 'out.cjs')).printed, '<p>hi</p>')
  }))

  test('build --flow strips Flow types as Metro\'s Babel does: a file marked @flow as Flow, any other where esbuild can\'t parse it', withTmp(async (t, tmp) => {
    writeTree(tmp, {
      'package.json': { name: 'flow-app', version: '0.0.0', private: true, type: 'module' },
      // One string logged: Node colours a logged number or boolean under FORCE_COLOR (as CI sets it).
      'index.js': `import { add } from './math.js'
import { tricky } from './plain.js'
import { amb } from './ambiguous.js'
import { called } from './called.js'
console.log(\`\${add(1, 2)} \${tricky} \${amb(0)} \${called}\`)
`,
      // Its import, which lists types alone, goes whole, as Babel's Flow transform drops it: types.js doesn't run.
      'math.js': "// @flow\nimport { type Unit } from './types.js'\ntype Num = number\nexport function add(a: Num, b: Num): Num { return a + b }\n",
      'types.js': "console.log('types.js ran')\nexport type Unit = 'px'\n",
      // Not marked, and esbuild parses it: left as written, though a Flow parser reads `a < b > (c)` as a call.
      'plain.js': 'const a = 1, b = 2, c = 0\nexport const tricky = a < b > (c)\n',
      // Not marked, and esbuild can't parse it: read by Babel's own Flow parser, as comparisons still.
      'ambiguous.js': 'const a = 1, b = 2\nexport const amb = (c: number): boolean => a < b > (c)\n',
      // Marked, so Flow throughout: a call, though esbuild parses it as comparisons.
      'called.js': '/* @flow */\nconst id = (x) => x\nexport const called = id<number>(5)\n',
    })
    await succeeds(t, tmp, ['bundle', '--flow', '--output=app.code.br', 'index.js'])
    await buildFails(t, tmp, ['--format=cjs', 'app.code.br'], /math\.js/, 'out.cjs')
    t.assert.equal((await builds(t, tmp, ['--format=cjs', '--flow', 'app.code.br'], 'out.cjs')).printed, '3 true true 5')
  }))

  test('build --flow fails on Flow syntax that is code, which stripping leaves (a component declaration)', withTmp(async (t, tmp) => {
    // Which `stasis bundle --flow` refuses too, so by a bundle it didn't write.
    writeBundle(tmp, { 'src/app.js': '// @flow\ncomponent View(label: string) { return label }\nconsole.log(View)\n' })
    await buildFails(t, tmp, ['--flow', 'app.code.br'], /src\/app\.js:2:10: ERROR: Expected ";" but found "View"/)
  }))

  // ----- entry-point selection ----------------------------------------------------------

  test('build accepts an explicit entry for a single-entry artifact', withFull(async (t, tmp) => {
    t.assert.equal((await builds(t, tmp, ['stasis.lock.json', 'src/entry.js'])).printed, 'hello, world')
  }))

  test('build requires one of the artifact\'s entries where it has several, and lists them', withTmp(async (t, tmp) => {
    const { files, imports } = greeting('src/entry.js')
    writeBundle(tmp, files, { entries: Object.keys(files), imports })
    await buildFails(t, tmp, ['app.code.br'], /has 2 entry points.*src\/entry\.js.*src\/greet\.js/s)
    await buildFails(t, tmp, ['app.code.br', 'src/nope.js'], /is not an entry point.*src\/entry\.js/s)
  }))

  // ----- JSX / TSX, CommonJS default-import interop --------------------------------------

  test('build supports JSX/TSX entries', withTmp(async (t, tmp) => {
    writeBundle(tmp, {
      'src/app.tsx': `/** @jsx h */
import { greet } from './greet.jsx'
const h = (tag: string, _props: unknown, ...kids: string[]) => \`<\${tag}>\${kids.join('')}</\${tag}>\`
const who: string = 'world'
console.log(<p>{greet(who)}</p>)
`,
      'src/greet.jsx': 'export const greet = (name) => `hello, ${name}`\n',
    }, { formats: {}, imports: { 'src/app.tsx': { './greet.jsx': 'src/greet.jsx' } } })
    t.assert.equal((await builds(t, tmp, ['app.code.br'])).printed, '<p>hello, world</p>')
  }))

  test('build uses esbuild bundler-convention CJS interop, NOT Node\'s (known limitation)', withTmp(async (t, tmp) => {
    // Pinned so that an esbuild upgrade that changes it is noticed (doc/build.md, "CommonJS default-import interop"). Of
    // a CJS dep marked __esModule, `import d from 'dep'` is its whole module.exports in Node, and module.exports.default
    // as bundlers have it. esbuild follows Node for a file it reads off disk (`__toESM(x, 1)`), but the plugin serves
    // every file by onLoad, which can't tell it a module's type. The esbuild and webpack captures serve so too, so what
    // they bundled is built alike.
    writeBundle(tmp, {
      'src/entry.js': `import d from 'dep'
console.log(d && d.__esModule === true && d.default === 'THE-DEFAULT' ? 'MODULE-EXPORTS' : 'UNWRAPPED:' + JSON.stringify(d))
`,
    }, {
      modules: { 'node_modules/dep': { name: 'dep', version: '1.0.0', files: { 'index.js': "exports.__esModule = true\nexports.default = 'THE-DEFAULT'\n" } } },
      formats: { 'src/entry.js': 'module', 'node_modules/dep/index.js': 'commonjs' },
      imports: { 'src/entry.js': { dep: 'node_modules/dep/index.js' } },
    })
    const { printed } = await builds(t, tmp, ['--format=esm', 'app.code.br'], 'out.mjs')
    const out = readFileSync(join(tmp, 'out.mjs'), 'utf8')
    t.assert.match(out, /__toESM\(require_dep\(\)\)/)
    t.assert.doesNotMatch(out, /__toESM\(require_dep\(\), 1\)/)
    t.assert.equal(printed, 'UNWRAPPED:"THE-DEFAULT"')
  }))

  // ----- bundleFromLockfile (the lockfile -> verified in-memory Bundle step) -------------

  test('bundleFromLockfile reconstructs a Bundle whose sources match disk', (t) => {
    const lockfile = readLockfile(join(fullFixture, 'stasis.lock.json'))
    const bundle = bundleFromLockfile(lockfile, { root: fullFixture })
    t.assert.ok(bundle instanceof Bundle)
    t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
    t.assert.deepStrictEqual([...bundle.entries], ['src/entry.js'])
    for (const file of ['src/entry.js', 'src/hello.js']) t.assert.equal(bundle.sources.get(file), readFileSync(join(fullFixture, file), 'utf8'))
    t.assert.equal(bundle.formats.get('src/entry.js'), 'module')
    t.assert.equal(bundle.imports.get('*').get('src/entry.js').get('./hello.js'), 'src/hello.js')
  })

  test('bundleFromLockfile throws when an attested file is missing on disk', withFull((t, tmp) => {
    rmSync(join(tmp, 'src', 'hello.js'))
    t.assert.throws(() => bundleFromLockfile(readLockfile(join(tmp, 'stasis.lock.json')), { root: tmp }), /missing on disk: src\/hello\.js/)
  }))

  // Lockfile.parse takes both, as a lockfile attests no content: the bundle built of one is held to Bundle.parse's rules.
  for (const [name, file, content, format, error] of [
    ['content for a payload-free stat record', 'src/evil.js', 'process.exit(1)\n', 'stat:file', /'src\/evil\.js' is a payload-free 'stat:file' record, yet carries content/],
    ['a file no bundle may carry', '.pnpmfile.cjs', 'module.exports = {}\n', 'commonjs', /\.pnpmfile\.cjs is a file no bundle may carry/],
  ]) {
    test(`bundleFromLockfile, and build of the lockfile, refuse ${name}`, withFull(async (t, tmp) => {
      const json = readJson(join(tmp, 'stasis.lock.json'))
      json.sources['.'].files[file] = sha512integrity(Buffer.from(content))
      json.formats[file] = format
      const lockfile = Lockfile.parse(JSON.stringify(json))
      writeTree(tmp, { [file]: content })
      t.assert.throws(() => bundleFromLockfile(lockfile, { root: tmp }), error)
      writeFileSync(join(tmp, 'stasis.lock.json'), lockfile.serialize())
      await buildFails(t, tmp, ['stasis.lock.json'], error)
    }))
  }

  test('bundleFromLockfile requires a recorded import graph', (t) => {
    // As one that predates them attests no resolutions.
    const lockfile = new Lockfile({ config: { scope: 'full' } })
    t.assert.equal(lockfile.imports, null)
    t.assert.throws(() => bundleFromLockfile(lockfile, { root: fullFixture }), /no recorded import graph/)
  })
})
