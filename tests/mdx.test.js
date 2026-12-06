import { test } from 'node:test'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { classifyExtension, classifyFormat } from '@exodus/stasis-core/util'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { parseMdx } from '../stasis/src/mdx.js'
import { json } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'

// An MDX document is code, format `mdx`, and its ESM imports are followed, as its compiler reads them.

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'stasis', 'bin', 'stasis.js')
const oxc = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'stasis', 'package.json'))('oxc-parser')

const writeTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
}

const runCli = async (args, cwd) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EXODUS_STASIS_')))
  const child = spawn(process.execPath, [cli, ...args], { cwd, env })
  child.stdin.end()
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  const [status] = await once(child, 'close')
  return { status, stderr }
}

const parse = (source) => {
  const parsed = oxc.parseSync('doc.mdx', source, { sourceType: 'module', lang: 'jsx' })
  return { parsed, errors: parsed.errors.filter((e) => e.severity === 'Error') }
}
const mdxOf = (lines) => parseMdx(lines.join('\n'), parse)
// The modules the document's ESM names, statically.
const importsOf = (lines) => {
  const { parsed, errors } = mdxOf(lines)
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join('; '))
  return parsed.program.body.filter((node) => node.source).map((node) => node.source.value)
}

test('parseMdx takes an import or export at a line\'s start, out of frontmatter, code and expressions', (t) => {
  t.assert.deepStrictEqual(importsOf([
    '---',
    "title: import x from './frontmatter.js'",
    '---',
    '',
    "import { A } from './a.js'",
    "export { B } from './b.js'",
    '',
    '# A heading closes on its line',
    "export * from './c.js'",
    '',
    '```js',
    "import x from './fenced.js'",
    '````',
    '',
    '~~~',
    "import y from './tilde.js'",
    '~~~',
    '',
    '{/*',
    '',
    "import z from './commented.js'",
    '',
    '*/}',
    '',
    '<Callout>',
    "export { default as D } from './d.js'",
    '',
    '</Callout>',
  ]), ['./a.js', './b.js', './c.js', './d.js'])
  // Not in a paragraph it would interrupt, nor indented, nor but `import ` or `export `.
  t.assert.deepStrictEqual(importsOf([
    'Some prose,',
    "import x from './continues-the-paragraph.js'",
    '',
    "  import y from './indented.js'",
    '',
    "export\t{ z } from './tab.js'",
    '',
    '<b>inline</b> text',
    "import w from './still-the-paragraph.js'",
  ]), [])
  // A fence's info string with a backtick is no fence: the paragraph it is goes on.
  t.assert.deepStrictEqual(importsOf(['``` a`b', "import x from './x.js'", '', "import y from './y.js'"]), ['./y.js'])
  // An unclosed fence runs to the end.
  t.assert.deepStrictEqual(importsOf(['```', '', "import x from './x.js'"]), [])
})

test('parseMdx runs a block to a blank line, or past one while the code would parse with more', (t) => {
  const lines = [
    "import { a } from './a.js'",
    'export const meta = {',
    '  title: "x",',
    '',
    "  more: (await import('./lazy.js')).default,",
    '}',
    '',
    "export default function Layout({ children }) { return <main>{children}</main> }",
    '',
    'Text.',
  ]
  t.assert.deepStrictEqual(importsOf(lines), ['./a.js'])
  const { parsed, source } = mdxOf(lines)
  // Blanked in place: its offsets are the document's.
  t.assert.equal(source.length, lines.join('\n').length)
  t.assert.equal(source.split('\n').at(-1), '     ')
  t.assert.deepStrictEqual(parsed.program.body.map((node) => node.type), ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration'])
  // CRLF and a byte order mark, as micromark reads them.
  t.assert.deepStrictEqual(parseMdx(`﻿import a from './a.js'\r\n\r\n# x\r\nimport b from './b.js'\r\n`, parse).parsed.program.body.map((node) => node.source.value), ['./a.js', './b.js'])
})

test('parseMdx errs where the compiler would: ESM that doesn\'t parse, or that is no import or export', (t) => {
  t.assert.match(mdxOf(['Intro.', '', 'import the package to get started.']).errors[0].message, /./u)
  t.assert.match(mdxOf(["import x from './x.js'", 'console.log(x)']).errors[0].message, /^Unexpected `ExpressionStatement` in code \(at offset 23\): only import\/exports are supported$/u)
  t.assert.match(mdxOf(['export const a = {']).errors[0].message, /./u)
})

test('an MDX document is code: format mdx, whatever resources says to a bundler\'s plugin', (t) => {
  t.assert.equal(classifyFormat('content/index.mdx'), 'mdx')
  t.assert.equal(classifyFormat('README.md'), undefined)
  // The bundlers' plugins hand it to the build's MDX loader, as before.
  t.assert.equal(classifyExtension('a.mdx', new Set(['mdx'])), 'resource')
  t.assert.equal(classifyExtension('a.mdx', new Set()), 'unknown')
})

const app = {
  'package.json': json({ name: 'app', version: '1.0.0', type: 'module' }),
  'src/entry.js': "import Post from './post.mdx'\nexport default Post\n",
  'src/post.mdx': "import { Chart } from './chart.js'\nimport kit from 'kit'\n\n# Post\n\n<Chart data={kit} />\n",
  'src/chart.js': 'export const Chart = () => null\n',
  'node_modules/kit/package.json': json({ name: 'kit', version: '1.0.0', exports: { import: './index.mjs', require: './index.cjs' } }),
  'node_modules/kit/index.mjs': 'export default 1\n',
  'node_modules/kit/index.cjs': 'module.exports = 1\n',
}

test('stasis bundle follows an MDX document\'s imports, as an ES module\'s, mdx in resources or not', withTmp(async (t, tmp) => {
  writeTree(tmp, app)
  const bundles = await Promise.all([undefined, ['mdx']].map((resources) => buildBundle({ cwd: tmp, entries: ['src/entry.js'], resources })))
  for (const bundle of bundles) {
    // Its package resolved as an ES module imports it.
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['node_modules/kit/index.mjs', 'src/chart.js', 'src/entry.js', 'src/post.mdx'])
    t.assert.equal(bundle.formats.get('src/post.mdx'), 'mdx')
  }
  // An entry itself.
  const direct = await buildBundle({ cwd: tmp, entries: ['src/post.mdx'] })
  t.assert.deepStrictEqual([...direct.entries], ['src/post.mdx'])
  t.assert.ok(direct.sources.has('src/chart.js'))
}))

test('an MDX document whose ESM doesn\'t parse, or that is no UTF-8 text, fails as one that doesn\'t parse', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, 'src/post.mdx': "Intro.\n\nimport the chart to draw it.\n" })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['src/entry.js'] }), /parse error in src\/post\.mdx: /u)
  writeFileSync(join(tmp, 'src/post.mdx'), Buffer.from([0x23, 0x20, 0xFF, 0xFE]))
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['src/entry.js'] }), /parse error in src\/post\.mdx: not UTF-8 text/u)
}))

test('an MDX document `extra` carries is code too, with no resources entry, and Node refuses to import it', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': json({ name: 'app', version: '1.0.0', type: 'module' }),
    'entry.js': "await import('./post.mdx')\n",
    'post.mdx': '# Post\n',
    'stasis.config.json': json({ extra: ['post.mdx'] }),
  })
  const r = await runCli(['bundle', '--output=out.br', 'entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
  t.assert.equal(bundle.formats.get('post.mdx'), 'mdx')
  const run = await runCli(['run', '--bundle=load', '--bundle-file=out.br', 'entry.js'], tmp)
  t.assert.notEqual(run.status, 0)
  t.assert.match(run.stderr, /cannot import an MDX document \('mdx'\): a bundler's MDX loader compiles it/u)
}))
