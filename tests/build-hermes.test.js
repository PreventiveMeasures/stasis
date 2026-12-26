import { test, describe } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildFails, builds, linkBabel, succeeds, writeBundle } from './build.helper.js'
import { fixturePath, writeTree } from './files.helper.js'
import { CONCURRENCY, spawnNode } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

const withFull = (fn) => withCopy(fixturePath('esbuild-full'), fn)

describe('stasis build --platform=hermes / --babel (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  test('hermes build downlevels classes/let/const/arrows/async generators and still runs', withTmp(async (t, tmp) => {
    // What each pass must lower: a TS class with a private and a static field (esbuild's pre-transform, then Babel's
    // transform-classes), let and const with a closure per iteration (its transform-block-scoping), arrows and an async
    // generator with for-await (esbuild's final pass); and a json import, which bypasses them.
    writeBundle(tmp, {
      'src/entry.js': `import { Greeter } from './greeter.ts'
import data from './data.json'
async function* gen() { yield 'x'; yield 'y' }
const main = async () => {
  const fns = []
  for (let i = 0; i < 3; i++) fns.push(() => i)
  let acc = ''
  for await (const v of gen()) acc += v
  console.log(new Greeter(data.name).greet(), fns.map((f) => f()).join(''), acc)
}
main()
`,
      'src/greeter.ts': `export class Greeter {
  #name: string
  static punctuation = '!'
  constructor(name: string) { this.#name = name }
  greet(): string { return \`hello, \${this.#name}\${Greeter.punctuation}\` }
}
`,
      'src/data.json': '{ "name": "world" }\n',
    }, { imports: { 'src/entry.js': { './greeter.ts': 'src/greeter.ts', './data.json': 'src/data.json' } } })
    linkBabel(tmp)

    const { printed } = await builds(t, tmp, ['--platform=hermes', 'app.code.br'])
    const out = readFileSync(join(tmp, 'out.js'), 'utf8')
    // --format defaults to iife under hermes, and with arrows unsupported the wrapper is a plain function.
    t.assert.match(out, /^\(function\(\)/)
    t.assert.doesNotMatch(out, /=>/, 'no arrow functions may survive (source or esbuild helpers)')
    t.assert.doesNotMatch(out, /\b(?:let|const)\b/, 'no let/const may survive (source or esbuild helpers)')
    // `class` survives only inside Babel's classCallCheck error string, never as syntax.
    t.assert.doesNotMatch(out.replaceAll('Cannot call a class as a function', ''), /\bclass\b/)
    t.assert.equal(printed, 'hello, world! 012 xy')
  }))

  test('hermes --flow strips Flow types before the hermes downlevel, which can\'t parse them', withTmp(async (t, tmp) => {
    writeBundle(tmp, {
      'src/entry.js': `// @flow
type Name = string
class Greeter {
  name: Name
  constructor(name: Name) { this.name = name }
  greet(): string { const mark: string = '!'; return \`hello, \${this.name}\${mark}\` }
}
console.log(new Greeter('flow').greet())
`,
    })
    linkBabel(tmp)

    await buildFails(t, tmp, ['--platform=hermes', 'app.code.br'], /src\/entry\.js:2:5: ERROR: Expected ";" but found "Name"/)
    const { printed } = await builds(t, tmp, ['--platform=hermes', '--flow', 'app.code.br'])
    t.assert.doesNotMatch(readFileSync(join(tmp, 'out.js'), 'utf8'), /\b(?:let|const)\b/)
    t.assert.equal(printed, 'hello, flow!')
  }))

  test('hermes build works from a lockfile fixture', withFull(async (t, tmp) => {
    linkBabel(tmp)
    const { stderr, printed } = await builds(t, tmp, ['--platform=hermes', 'stasis.lock.json'])
    t.assert.match(stderr, /Built src\/entry\.js from lockfile/)
    t.assert.equal(printed, 'hello, world')
  }))

  test('hermes rejects --format=esm (Hermes has no import/export), and allows an explicit --format=cjs', withFull(async (t, tmp) => {
    await buildFails(t, tmp, ['--platform=hermes', '--format=esm', 'stasis.lock.json'], /--platform=hermes cannot emit ESM/)
    linkBabel(tmp)
    t.assert.equal((await builds(t, tmp, ['--platform=hermes', '--format=cjs', 'stasis.lock.json'], 'out.cjs')).printed, 'hello, world')
  }))

  test('hermes and --babel fail with install instructions when Babel is not in the project', withFull(async (t, tmp) => {
    // Though stasis's own install, this workspace, has it.
    await buildFails(t, tmp, ['--platform=hermes', 'stasis.lock.json'], /--platform=hermes needs @babel\/core, @babel\/plugin-transform-block-scoping, @babel\/plugin-transform-classes installed in the project/)
    writeTree(tmp, { 'babel.config.cjs': 'module.exports = {}\n' })
    await buildFails(t, tmp, ['--babel', 'stasis.lock.json'], /--babel needs @babel\/core installed in the project/)
  }))

  // ----- --babel (the project's own babel.config.*) --------------------------------------

  test('--babel transforms every file with the project babel.config.cjs', withTmp(async (t, tmp) => {
    // Its plugin, resolved from the project, rewrites the bare identifier __ANSWER__ to 42.
    writeBundle(tmp, { 'src/entry.js': "console.log('answer:', __ANSWER__)\n" })
    writeTree(tmp, {
      'answer-plugin.cjs': `module.exports = () => ({
  visitor: {
    Identifier(path) {
      if (path.node.name === '__ANSWER__') path.replaceWith({ type: 'NumericLiteral', value: 42 })
    },
  },
})
`,
      'babel.config.cjs': "module.exports = { plugins: ['./answer-plugin.cjs'] }\n",
    })
    linkBabel(tmp, ['core'])

    await succeeds(t, tmp, ['build', '--format=cjs', '--output=plain.cjs', 'app.code.br'])
    const plain = await spawnNode([join(tmp, 'plain.cjs')])
    t.assert.notEqual(plain.status, 0)
    t.assert.match(plain.stderr, /ReferenceError: __ANSWER__ is not defined/)

    t.assert.equal((await builds(t, tmp, ['--babel', '--format=cjs', 'app.code.br'], 'out.cjs')).printed, 'answer: 42')
  }))

  test('--babel skips the esbuild pre-transform: Babel sees the original source', withTmp(async (t, tmp) => {
    // The hermes pre-transform would lower the class field, and append an inline sourcemap.
    const source = 'class A { x = 42 }\nconsole.log(new A().x)\n'
    writeBundle(tmp, { 'src/app.js': source })
    writeTree(tmp, {
      'record-plugin.cjs': `const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
module.exports = () => ({
  visitor: {
    Program(path, state) {
      writeFileSync(join(__dirname, 'seen-source.txt'), state.file.code)
    },
  },
})
`,
      'babel.config.cjs': "module.exports = { plugins: ['./record-plugin.cjs'] }\n",
    })
    linkBabel(tmp, ['core'])

    const { printed } = await builds(t, tmp, ['--babel', '--format=cjs', 'app.code.br'], 'out.cjs')
    t.assert.equal(readFileSync(join(tmp, 'seen-source.txt'), 'utf8'), source, 'Babel must receive the attested source verbatim')
    t.assert.equal(printed, '42')
  }))

  test('--babel fails actionably without a babel.config.*', withFull(async (t, tmp) => {
    linkBabel(tmp, ['core'])
    await buildFails(t, tmp, ['--babel', 'stasis.lock.json'], /--babel found no babel\.config\.\(js\|cjs\|mjs\|json\)/)
  }))

  test('--babel composes with --platform=hermes (project config replaces the built-in downlevel)', withFull(async (t, tmp) => {
    // esbuild's final pass still holds the output to what Hermes has, which the config's plugins lower.
    writeTree(tmp, { 'babel.config.cjs': "module.exports = { plugins: ['@babel/plugin-transform-block-scoping', '@babel/plugin-transform-classes'] }\n" })
    linkBabel(tmp)
    const { printed } = await builds(t, tmp, ['--babel', '--platform=hermes', 'stasis.lock.json'])
    t.assert.doesNotMatch(readFileSync(join(tmp, 'out.js'), 'utf8'), /=>|\b(?:let|const)\b/)
    t.assert.equal(printed, 'hello, world')
  }))
})
