import { test } from 'node:test'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { classifyExtension, classifyFormat } from '@exodus/stasis-core/util'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { parseMdx } from '../stasis/src/mdx.js'
import { writeProject } from './fixture-archive.helper.js'
import { json } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'

const stasisDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'stasis')
const oxc = createRequire(join(stasisDir, 'package.json'))('oxc-parser')
const parse = (source) => {
  const parsed = oxc.parseSync('doc.mdx', source, { sourceType: 'module', lang: 'jsx' })
  return { parsed, errors: parsed.errors.filter((e) => e.severity === 'Error') }
}

// Each as @mdx-js/mdx 3.1 with remark-frontmatter and remark-gfm reads it.
const CASES = [
  ["---\ntitle: import x from './no.js'\n---\n\nimport { A } from './a.js'\nexport { B } from './b.js'", ['./a.js', './b.js']],
  ["# Heading\nexport * from './x.js'", ['./x.js']],
  ["```js\nimport x from './no.js'\n````\nimport y from './x.js'", ['./x.js']],
  ["~~~\nimport x from './no.js'\n~~~", []],
  ["```\n\nimport x from './no.js'", []],
  // A backtick in a backtick fence's info string makes it a paragraph.
  ["``` a`b\nimport x from './no.js'\n\nimport y from './x.js'", ['./x.js']],
  ["{/*\n\nimport x from './no.js'\n\n*/}", []],
  ["Some prose,\nimport x from './no.js'", []],
  ["  import x from './no.js'", []],
  ["export\t{ z } from './no.js'", []],
  ['﻿import a from \'./a.js\'\r\n\r\n# x\r\nimport b from \'./b.js\'\r\n', ['./a.js', './b.js']],
  // Containers, and their lazy continuation lines.
  [">\nimport x from './x.js'", ['./x.js']],
  ["> # Heading\nimport x from './x.js'", ['./x.js']],
  ["> Prose\nimport x from './no.js'", []],
  ["> ```\n> code\nimport x from './x.js'", ['./x.js']],
  ["-\nimport x from './x.js'", ['./x.js']],
  ["- Item\n\n  ```\nimport x from './x.js'", ['./x.js']],
  ["-\t```\n\tcode\n\t```\nimport x from './x.js'", ['./x.js']],
  ["-\n\n    ```\n```\n\nimport x from './x.js'", ['./x.js']],
  ["1. <>\n\t1) Nested\n   \t~~~js\n   ~~~\n   </>\n   Text\nimport x from './no.js'", []],
  [">\tProse\n>\n>\t```\nimport x from './x.js'", ['./x.js']],
  ["1. Item\nimport x from './no.js'", []],
  ["- > Prose\nimport x from './no.js'", []],
  [">> {[\n>>   'a',\n>> ].join()}\nimport x from './x.js'", ['./x.js']],
  // JSX tags and expressions alone on their lines.
  ["<Callout>\nexport { default as D } from './x.js'\n\n</Callout>", ['./x.js']],
  ["<Chart\n  data={x}\n/>\nimport x from './x.js'", ['./x.js']],
  ["<A b=\"multi\nline\" c={{\n  d: 1 }} {...props} />\nimport x from './x.js'", ['./x.js']],
  ["<Chart\n  data={x}\n/> text\nimport x from './no.js'", []],
  ["<b>inline</b> text\nimport x from './no.js'", []],
  ["{x} {y}\nimport x from './no.js'", []],
  ["{x} <A />\nimport x from './x.js'", ['./x.js']],
  // GFM tables, and setext headings.
  ["| a | b |\n| - | - |\n| 1 | 2 |\nimport x from './x.js'", ['./x.js']],
  ["| a | b |\n| - |\nimport x from './no.js'", []],
  ["Title\n---\nimport x from './x.js'", ['./x.js']],
  ["1. Item\nlazy\n   | - |\n\nimport x from './x.js'", ['./x.js']],
  // An unclosed frontmatter fence leaves no container recognized after it.
  ["---\n\n> # Heading\nimport x from './no.js'", []],
]

test('parseMdx takes the ESM @mdx-js/mdx takes', (t) => {
  for (const [doc, imports] of CASES) {
    const { parsed, errors } = parseMdx(doc, parse)
    t.assert.deepStrictEqual(errors, [], doc)
    t.assert.deepStrictEqual(parsed.program.body.map((node) => node.source.value), imports, doc)
  }
})

test('parseMdx runs ESM past a blank line while it would parse with more, blanking the rest in place', (t) => {
  const doc = "import { a } from './a.js'\nexport const meta = {\n\n  more: 1,\n}\n\nexport default () => <main />\n\nLaunch 🚀"
  const { parsed, errors, source } = parseMdx(doc, parse)
  t.assert.deepStrictEqual(errors, [])
  t.assert.deepStrictEqual(parsed.program.body.map((node) => node.type), ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration'])
  t.assert.equal(source.length, doc.length)
  t.assert.equal(parseMdx(`${doc}\n\nimport b from './b.js'`, parse).parsed.program.body[3].start, doc.length + 2)
})

test('parseMdx errs where the compiler would: ESM that doesn\'t parse, or that is no import or export', (t) => {
  t.assert.notDeepStrictEqual(parseMdx('Intro.\n\nimport the package to get started.', parse).errors, [])
  t.assert.notDeepStrictEqual(parseMdx('export const a = {', parse).errors, [])
  t.assert.deepStrictEqual(parseMdx("import x from './x.js'\nconsole.log(x)", parse).errors.map((e) => e.message), ['Unexpected `ExpressionStatement` in code (at offset 23): only import/exports are supported'])
})

test('an MDX document is code, format mdx, but a resource to a bundler plugin whose resources name it', (t) => {
  t.assert.equal(classifyFormat('content/index.mdx'), 'mdx')
  t.assert.equal(classifyFormat('README.md'), undefined)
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

test('stasis bundle follows an MDX document\'s imports as an ES module\'s, mdx in resources or not', withTmp(async (t, tmp) => {
  writeProject(tmp, app)
  for (const resources of [undefined, ['mdx']]) {
    // eslint-disable-next-line no-await-in-loop
    const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], resources })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['node_modules/kit/index.mjs', 'src/chart.js', 'src/entry.js', 'src/post.mdx'])
    t.assert.equal(bundle.formats.get('src/post.mdx'), 'mdx')
  }
  const direct = await buildBundle({ cwd: tmp, entries: ['src/post.mdx'] })
  t.assert.ok(direct.sources.has('src/chart.js'))
}))

test('an MDX document fails the build where its ESM doesn\'t parse or resolve, or it is no UTF-8 text', withTmp(async (t, tmp) => {
  writeProject(tmp, { ...app, 'src/post.mdx': "import x from './gone.js'\n" })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['src/entry.js'] }), /unresolved import \.\/gone\.js from src\/post\.mdx/u)
  writeProject(tmp, { 'src/post.mdx': 'Intro.\n\nimport the chart to draw it.\n' })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['src/entry.js'] }), /parse error in src\/post\.mdx: /u)
  writeFileSync(join(tmp, 'src/post.mdx'), Buffer.from([0x23, 0x20, 0xFF, 0xFE]))
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['src/entry.js'] }), /parse error in src\/post\.mdx: not UTF-8 text/u)
}))

const runCli = async (args, cwd) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EXODUS_STASIS_')))
  const child = spawn(process.execPath, [join(stasisDir, 'bin', 'stasis.js'), ...args], { cwd, env })
  child.stdin.end()
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  const [status] = await once(child, 'close')
  return { status, stderr }
}

test('an MDX document `extra` carries is code too, which stasis run refuses to import', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'package.json': json({ name: 'app', version: '1.0.0', type: 'module' }),
    'entry.js': "await import('./post.mdx')\n",
    'post.mdx': '# Post\n',
    'stasis.config.json': json({ extra: ['post.mdx'] }),
  })
  const r = await runCli(['bundle', '--output=out.br', 'entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.equal(Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8')).formats.get('post.mdx'), 'mdx')
  const run = await runCli(['run', '--bundle=load', '--bundle-file=out.br', 'entry.js'], tmp)
  t.assert.match(run.stderr, /cannot import an MDX document \('mdx'\): a bundler's MDX loader compiles it/u)
}))
