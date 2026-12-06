import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { nextAppFiles, nextConfigIn, withNextEntries } from '../stasis/src/next-entries.js'
import { buildGitHubBundle, suggestedEntries } from '../stasis/src/vfs-bundle.js'
import { fakeClient, json, lockfile, vfsOf } from './vfs-bundle-github.helper.js'
import { withTmp } from './tmp.helper.js'

// A next.config.* entry stands for the files `next build` takes as the app's entries.

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'stasis', 'bin', 'stasis.js')

const writeTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
}

const filesOf = (dir, files, config = 'next.config.mjs') => {
  writeTree(dir, { [config]: 'export default {}\n', ...files })
  return nextAppFiles('t', join(dir, config))
}

const readBundle = (path) => Bundle.parse(brotliDecompressSync(readFileSync(path)).toString('utf8'))

const runCli = async (args, cwd) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EXODUS_STASIS_')))
  const child = spawn(process.execPath, [cli, ...args], { cwd, env })
  child.stdin.end()
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  const [status] = await once(child, 'close')
  return { status, stderr }
}

test('nextAppFiles takes the App Router files Next builds, as it finds them', withTmp((t, tmp) => {
  const taken = [
    'app/(marketing)/about/page.tsx',
    'app/@modal/(..)photo/[id]/page.tsx',
    'app/@modal/default.tsx',
    'app/api/hello/route.ts',
    'app/blog/[slug]/error.tsx',
    'app/blog/[slug]/forbidden.tsx',
    'app/blog/[slug]/loading.tsx',
    'app/blog/[slug]/not-found.tsx',
    'app/blog/[slug]/opengraph-image.tsx',
    'app/blog/[slug]/page.jsx',
    'app/blog/[slug]/unauthorized.tsx',
    'app/blog/icon2.tsx',
    'app/blog/sitemap.ts',
    'app/blog/template.js',
    'app/global-error.tsx',
    'app/global-not-found.tsx',
    'app/icon.tsx',
    'app/layout.tsx',
    'app/manifest.ts',
    'app/page.tsx',
    'app/robots.ts',
    'app/twitter-image1.tsx',
    'instrumentation-client.ts',
    'instrumentation.ts',
    'proxy.ts',
  ]
  const left = [
    // A private folder is no route, nor anything under it; nor is a file of no convention's name.
    'app/_components/page.tsx',
    'app/blog/_drafts/x/page.tsx',
    'app/components/button.tsx',
    'app/page.test.tsx',
    'app/layout.css',
    // Directly in the app directory only.
    'app/blog/robots.ts',
    'app/blog/manifest.ts',
    'app/blog/global-error.tsx',
    // A static metadata file is no code, and other extensions no page's.
    'app/favicon.ico',
    'app/icon.png',
    'app/sitemap.xml',
    'app/page.mjs',
    'app/blog/icon12.tsx',
    // Not beside the app directory.
    'src/proxy.ts',
    'app/instrumentation.ts',
    'lib/proxy.ts',
  ]
  t.assert.deepStrictEqual(filesOf(tmp, Object.fromEntries([...taken, ...left].map((file) => [file, '']))), taken)
}))

test('nextAppFiles takes every page of the Pages Router, beside the app directory\'s', withTmp((t, tmp) => {
  const files = filesOf(tmp, {
    'pages/_app.tsx': '',
    'pages/_document.tsx': '',
    'pages/index.tsx': '',
    'pages/404.js': '',
    'pages/api/hello.ts': '',
    'pages/blog/[slug].jsx': '',
    'pages/blog/_helper.ts': '',
    // A declaration file is no page, where `ts` is a page extension; nor a file of none.
    'pages/types.d.ts': '',
    'pages/readme.md': '',
    'app/page.tsx': '',
    'middleware.js': '',
  })
  t.assert.deepStrictEqual(files, ['app/page.tsx', 'middleware.js', 'pages/404.js', 'pages/_app.tsx', 'pages/_document.tsx', 'pages/api/hello.ts', 'pages/blog/[slug].jsx', 'pages/blog/_helper.ts', 'pages/index.tsx'])
}))

test('nextAppFiles takes src/app and src/pages where the app has none of its own', withTmp((t, tmp) => {
  // Its proxy and instrumentation beside them, in src/; the client's instrumentation in src/ before the root.
  t.assert.deepStrictEqual(filesOf(join(tmp, 'a'), {
    'src/app/page.tsx': '',
    'src/pages/index.tsx': '',
    'src/proxy.ts': '',
    'src/instrumentation.ts': '',
    'src/instrumentation-client.ts': '',
    'instrumentation-client.ts': '',
    'proxy.ts': '',
  }), ['src/app/page.tsx', 'src/instrumentation-client.ts', 'src/instrumentation.ts', 'src/pages/index.tsx', 'src/proxy.ts'])
  // An app directory of its own is the app's, its src/ one left alone; the client's instrumentation at the root.
  t.assert.deepStrictEqual(filesOf(join(tmp, 'b'), { 'app/page.tsx': '', 'src/app/page.tsx': '', 'instrumentation-client.js': '' }), ['app/page.tsx', 'instrumentation-client.js'])
  t.assert.throws(() => filesOf(join(tmp, 'c'), { 'app/page.tsx': '', 'src/pages/index.tsx': '' }), /^Error: t: .*next\.config\.mjs: its app's pages and app directories are not in the same directory \(.*src\/pages, .*app\)$/u)
  // None at all: no app, the config alone.
  t.assert.deepStrictEqual(filesOf(join(tmp, 'd'), { 'src/index.ts': '', 'pages.ts': '' }), [])
}))

test('nextAppFiles takes the pageExtensions the config lists, and refuses those it can\'t read', withTmp((t, tmp) => {
  const tree = { 'app/page.tsx': '', 'app/page.page.tsx': '', 'app/x/route.page.ts': '', 'pages/index.page.tsx': '', 'pages/util.tsx': '', 'pages/a.page.test.tsx': '' }
  // As a property, quoted or not, or assigned, in a config of any of Next's names.
  const configs = {
    'next.config.mjs': "export default { pageExtensions: ['page.tsx', `page.ts`] }\n",
    'next.config.js': "module.exports = { 'pageExtensions': [\"page.tsx\", 'page.ts'] }\n",
    'next.config.ts': "import type { NextConfig } from 'next'\nconst config: NextConfig = {}\nconfig.pageExtensions = ['page.tsx', 'page.ts']\nexport default config satisfies NextConfig\n",
  }
  for (const [config, source] of Object.entries(configs)) {
    t.assert.deepStrictEqual(filesOf(join(tmp, config), { ...tree, [config]: source }, config), ['app/page.page.tsx', 'app/x/route.page.ts', 'pages/index.page.tsx'], config)
  }
  const refused = {
    variable: "const pageExtensions = ['tsx']\nexport default { pageExtensions }\n",
    spread: "const base = ['tsx']\nexport default { pageExtensions: [...base, 'ts'] }\n",
    template: 'export default { pageExtensions: [`${"t"}sx`] }\n',
    empty: 'export default { pageExtensions: [] }\n',
    path: "export default { pageExtensions: ['a/tsx'] }\n",
    call: "export default { pageExtensions: ['tsx', 'ts'].concat(['mdx']) }\n",
  }
  for (const [what, source] of Object.entries(refused)) {
    t.assert.throws(() => filesOf(join(tmp, what), { 'app/page.tsx': '', 'next.config.mjs': source }), /^Error: t: .*next\.config\.mjs sets pageExtensions other than as a list of extensions \(at offset \d+\): name the app's entries instead$/u, what)
  }
  t.assert.throws(() => filesOf(join(tmp, 'twice'), { 'app/page.tsx': '', 'next.config.mjs': "const a = { pageExtensions: ['tsx'] }\nexport default { ...a, pageExtensions: ['ts'] }\n" }), /sets pageExtensions to different lists: name the app's entries instead/u)
  // An extension that is no JS/TS, MDX or Markdown file is refused where a file has it, only.
  const vue = "export default { pageExtensions: ['tsx', 'vue'] }\n"
  t.assert.deepStrictEqual(filesOf(join(tmp, 'vue'), { 'app/page.tsx': '', 'next.config.mjs': vue }), ['app/page.tsx'])
  t.assert.throws(() => filesOf(join(tmp, 'vue'), { 'app/blog/page.vue': '', 'next.config.mjs': vue }), /^Error: t: .*app\/blog\/page\.vue is one of the app's entries by .*next\.config\.mjs's pageExtensions, and no JS\/TS, MDX or Markdown file the scan can follow: name the app's entries instead$/u)
  const mdx = "export default { pageExtensions: ['tsx', 'mdx', 'md'] }\n"
  t.assert.deepStrictEqual(filesOf(join(tmp, 'mdx'), { 'app/page.tsx': '', 'app/blog/page.mdx': '', 'app/notes/page.md': '', 'next.config.mjs': mdx }), ['app/blog/page.mdx', 'app/notes/page.md', 'app/page.tsx'])
  // One that doesn't parse leaves the default, its error the scan's.
  t.assert.deepStrictEqual(filesOf(join(tmp, 'broken'), { 'app/page.tsx': '', 'app/page.page.tsx': '', 'next.config.mjs': 'export default { pageExtensions: [\n' }), ['app/page.tsx'])
}))

// A nextra app: its config imports nextra, which adds `md` and `mdx` to pageExtensions; its page map takes the content
// directory's Markdown, MDX and `_meta` files, and the app directory's `_meta` files.
const NEXTRA_CONFIG = "import nextra from 'nextra'\nconst withNextra = nextra({})\nexport default withNextra({ pageExtensions: ['tsx'] })\n"
const nextraTree = {
  'app/layout.tsx': '',
  'app/[[...mdxPath]]/page.tsx': '',
  'app/blog/page.mdx': '',
  'app/notes/page.md': '',
  'app/_meta.global.ts': '',
  'app/_meta.ts': '',
  'app/blog/_meta.tsx': '',
  'content/index.mdx': '',
  'content/guide/_meta.js': '',
  'content/guide/setup.md': '',
  'content/guide/deep/intro.mdx': '',
  'mdx-components.tsx': '',
  'src/mdx-components.js': '',
  // Not a page by pageExtensions, nor a `_meta` file the page map lists: in a folder named `[…]` or `_…`, or a global
  // one but directly in the app directory; nor a content file but a Markdown, MDX or `_meta` one, or a dotfile.
  'app/page.js': '',
  'app/[lang]/_meta.ts': '',
  'app/_private/_meta.ts': '',
  'app/blog/_meta.global.ts': '',
  'app/blog/_meta.json': '',
  'content/guide/helper.tsx': '',
  'content/_meta.json': '',
  'content/.drafts/wip.mdx': '',
  'content/guide/.hidden.mdx': '',
}
const NEXTRA_FILES = [
  'app/[[...mdxPath]]/page.tsx', 'app/_meta.global.ts', 'app/_meta.ts', 'app/blog/_meta.tsx', 'app/blog/page.mdx', 'app/layout.tsx', 'app/notes/page.md',
  'content/guide/_meta.js', 'content/guide/deep/intro.mdx', 'content/guide/setup.md', 'content/index.mdx', 'mdx-components.tsx', 'src/mdx-components.js',
]

test('nextAppFiles takes what an MDX plugin compiles: nextra\'s pages, content and _meta files, and mdx-components', withTmp((t, tmp) => {
  t.assert.deepStrictEqual(filesOf(join(tmp, 'nextra'), { ...nextraTree, 'next.config.mjs': NEXTRA_CONFIG }), NEXTRA_FILES)
  // Required too; the content directory in src/.
  const required = "const nextra = require('nextra')\nmodule.exports = nextra({})({ pageExtensions: ['tsx'] })\n"
  const inSrc = Object.fromEntries(Object.entries(nextraTree).map(([file, content]) => [file.replace(/^content\//u, 'src/content/'), content]))
  t.assert.deepStrictEqual(filesOf(join(tmp, 'src'), { ...inSrc, 'next.config.js': required }, 'next.config.js'), NEXTRA_FILES.map((file) => file.replace(/^content\//u, 'src/content/')).toSorted())
  t.assert.throws(() => filesOf(join(tmp, 'both'), { ...nextraTree, 'src/content/index.mdx': '', 'next.config.mjs': NEXTRA_CONFIG }), /^Error: t: .*next\.config\.mjs: its app has both .*content and .*src\/content, of which nextra takes one: keep one$/u)
  // @next/mdx: the pages pageExtensions names, and mdx-components; no content directory, nor `_meta` file.
  const nextMdx = "import createMDX from '@next/mdx'\nexport default createMDX()({ pageExtensions: ['tsx', 'mdx'] })\n"
  t.assert.deepStrictEqual(filesOf(join(tmp, 'next-mdx'), { ...nextraTree, 'next.config.mjs': nextMdx }), ['app/[[...mdxPath]]/page.tsx', 'app/blog/page.mdx', 'app/layout.tsx', 'mdx-components.tsx', 'src/mdx-components.js'])
  // Neither: the pages pageExtensions names alone.
  t.assert.deepStrictEqual(filesOf(join(tmp, 'plain'), { ...nextraTree, 'next.config.mjs': "export default { pageExtensions: ['tsx'] }\n" }), ['app/[[...mdxPath]]/page.tsx', 'app/layout.tsx'])
}))

const PRODUCTION = { 'process.env.NODE_ENV': 'production' }
const DEVELOPMENT = { 'process.env.NODE_ENV': 'development' }
const IS_DEV = "const isDev = process.env.NODE_ENV !== 'production'\n"
const BY_NODE_ENV = `${IS_DEV}\nconst nextConfig = {\n  pageExtensions: isDev\n    ? ['tsx', 'ts', 'jsx', 'js', 'dev.tsx', 'dev.ts']\n    : ['tsx', 'ts', 'jsx', 'js'],\n}\n\nexport default nextConfig\n`

test('nextAppFiles reads pageExtensions by the build\'s defines, through a const the config binds once', withTmp((t, tmp) => {
  const tree = { 'app/page.tsx': '', 'app/debug/page.dev.tsx': '', 'pages/tools.dev.ts': '' }
  const of = (dir, source, define, config = 'next.config.mjs') => {
    writeTree(dir, { ...tree, [config]: source })
    return nextAppFiles('t', join(dir, config), { define })
  }
  // In a pages directory, `tools.dev.ts` is a page by `ts` alone.
  t.assert.deepStrictEqual(of(join(tmp, 'production'), BY_NODE_ENV, PRODUCTION), ['app/page.tsx', 'pages/tools.dev.ts'])
  t.assert.deepStrictEqual(of(join(tmp, 'development'), BY_NODE_ENV, DEVELOPMENT), ['app/debug/page.dev.tsx', 'app/page.tsx', 'pages/tools.dev.ts'])
  const decided = {
    // Tested in place, a side in parentheses.
    inline: "export default { pageExtensions: process.env.NODE_ENV === 'production' ? ['tsx', 'ts'] : (['tsx', 'ts', 'dev.tsx']) }\n",
    // A branch the defines keep from running sets nothing.
    statement: `${IS_DEV}const config = {}\nif (isDev) config.pageExtensions = ['tsx', 'ts', 'dev.tsx']\nelse config.pageExtensions = ['tsx', 'ts']\nexport default config\n`,
    object: `${IS_DEV}export default isDev ? { pageExtensions: ['tsx', 'ts', 'dev.tsx'] } : { pageExtensions: ['tsx', 'ts'] }\n`,
    // A const of a const, exported, typed, and the lists `as const`.
    typed: "export const env: string = process.env.NODE_ENV\nconst isDev = !(env === 'production')\nexport default { pageExtensions: isDev ? ['tsx', 'ts', 'dev.tsx'] as const : ['tsx', 'ts'] as const }\n",
  }
  for (const [what, source] of Object.entries(decided)) {
    const config = what === 'typed' ? 'next.config.ts' : 'next.config.mjs'
    t.assert.deepStrictEqual(of(join(tmp, what, 'p'), source, PRODUCTION, config), ['app/page.tsx', 'pages/tools.dev.ts'], what)
    t.assert.deepStrictEqual(of(join(tmp, what, 'd'), source, DEVELOPMENT, config), ['app/debug/page.dev.tsx', 'app/page.tsx', 'pages/tools.dev.ts'], what)
  }
  // Undecided: without a define of what the test reads, or through a name that is no const the file binds once, at
  // its top, before the test.
  const ternary = "pageExtensions: isDev ? ['tsx', 'dev.tsx'] : ['tsx']"
  const undecided = {
    none: [BY_NODE_ENV, undefined],
    other: [BY_NODE_ENV, { __DEV__: false }],
    let: [`let isDev = process.env.NODE_ENV !== 'production'\nexport default { ${ternary} }\n`, PRODUCTION],
    written: [`${IS_DEV}isDev = true\nexport default { ${ternary} }\n`, PRODUCTION],
    shadowed: [`${IS_DEV}export default (phase, { isDev }) => ({ ${ternary} })\n`, PRODUCTION],
    nested: [`{\n  ${IS_DEV}}\nexport default { ${ternary} }\n`, PRODUCTION],
    before: [`export default { ${ternary} }\n${IS_DEV}`, PRODUCTION],
    // A config that binds `process` reads its own.
    own: [`const process = { env: {} }\n${IS_DEV}export default { ${ternary} }\n`, PRODUCTION],
  }
  for (const [what, [source, define]] of Object.entries(undecided)) {
    t.assert.throws(() => of(join(tmp, what), source, define), /^Error: t: .*next\.config\.mjs sets pageExtensions by a test the build's defines don't decide \(at offset \d+\): define what it tests, or name the app's entries instead$/u, what)
  }
  // The side taken is read as any value is.
  t.assert.throws(() => of(join(tmp, 'call'), `${IS_DEV}export default { pageExtensions: isDev ? ['tsx'] : ['tsx'].concat([]) }\n`, PRODUCTION), /sets pageExtensions other than as a list of extensions/u)
  t.assert.throws(() => of(join(tmp, 'twice'), `${IS_DEV}const a = { pageExtensions: isDev ? ['tsx'] : ['ts'] }\nexport default { ...a, pageExtensions: ['tsx'] }\n`, PRODUCTION), /sets pageExtensions to different lists/u)
}))

test('nextAppFiles refuses pageExtensions set only in a branch the build\'s defines don\'t decide', withTmp((t, tmp) => {
  const tree = { 'app/page.tsx': '', 'app/layout.tsx': '', 'app/page.page.tsx': '' }
  const of = (dir, source, define) => {
    writeTree(dir, { ...tree, 'next.config.mjs': source })
    return nextAppFiles('t', join(dir, 'next.config.mjs'), { define })
  }
  const SET = "['page.tsx']"
  const UNSET = { 'process.env.MDX': '' }
  const SETS = { 'process.env.MDX': '1' }
  const DEFAULT = ['app/layout.tsx', 'app/page.tsx']
  const refused = /^Error: t: .*next\.config\.mjs sets pageExtensions by a test the build's defines don't decide \(at offset \d+\): define what it tests, or name the app's entries instead$/u
  const forms = {
    if: `const config = {}\nif (process.env.MDX) config.pageExtensions = ${SET}\nexport default config\n`,
    ternary: `export default process.env.MDX ? { pageExtensions: ${SET} } : {}\n`,
    spread: `export default { ...(process.env.MDX && { pageExtensions: ${SET} }) }\n`,
    else: `const config = {}\nif (!process.env.MDX) {} else { config.pageExtensions = ${SET} }\nexport default config\n`,
    or: `export default { ...(!process.env.MDX || { pageExtensions: ${SET} }) }\n`,
  }
  for (const [what, source] of Object.entries(forms)) {
    // Undecided, Next may take its default: no define, or none of what the test reads.
    t.assert.throws(() => of(join(tmp, what, 'none'), source), refused, what)
    t.assert.throws(() => of(join(tmp, what, 'other'), source, PRODUCTION), refused, what)
    t.assert.deepStrictEqual(of(join(tmp, what, 'unset'), source, UNSET), DEFAULT, what)
    t.assert.deepStrictEqual(of(join(tmp, what, 'sets'), source, SETS), ['app/page.page.tsx'], what)
  }
  // At the branch the defines don't decide: the `if`.
  t.assert.throws(() => of(join(tmp, 'at'), forms.if), /\(at offset 18\)/u)
  // A literal test is decided, with no define or const as with one.
  for (const [what, define] of Object.entries({ bare: undefined, defined: PRODUCTION })) {
    t.assert.deepStrictEqual(of(join(tmp, 'literal', what, 'true'), `export default true ? { pageExtensions: ${SET} } : {}\n`, define), ['app/page.page.tsx'], what)
    t.assert.deepStrictEqual(of(join(tmp, 'literal', what, 'false'), `export default { ...(0 && { pageExtensions: ${SET} }) }\n`, define), DEFAULT, what)
  }
  const maybe = {
    // Decided within a test that isn't, it may not run either; nor what `??`, which never folds, or a `switch` guards.
    nested: `const config = {}\nif (process.env.NEXT) { if (process.env.MDX) config.pageExtensions = ${SET} }\nexport default config\n`,
    nullish: `export default { ...(process.env.MDX ?? { pageExtensions: ${SET} }) }\n`,
    switch: `const config = {}\nswitch (process.env.MDX) {\n  case '1':\n    config.pageExtensions = ${SET}\n}\nexport default config\n`,
  }
  for (const [what, source] of Object.entries(maybe)) t.assert.throws(() => of(join(tmp, what), source, SETS), refused, what)
  // One that surely runs is the list, whatever may set it again; read as any is.
  const surely = `const config = { pageExtensions: ${SET} }\nif (process.env.MDX) config.pageExtensions = `
  t.assert.deepStrictEqual(of(join(tmp, 'surely'), `${surely}${SET}\nexport default config\n`), ['app/page.page.tsx'])
  t.assert.throws(() => of(join(tmp, 'different'), `${surely}['tsx']\nexport default config\n`), /sets pageExtensions to different lists/u)
}))

test('nextAppFiles refuses pageExtensions set past an early exit in a branch the build\'s defines don\'t decide', withTmp((t, tmp) => {
  const of = (dir, source, define) => {
    writeTree(dir, { 'app/page.tsx': '', 'app/layout.tsx': '', 'app/page.page.tsx': '', 'next.config.mjs': source })
    return nextAppFiles('t', join(dir, 'next.config.mjs'), { define })
  }
  const SET = "['page.tsx']"
  const PAGE = ['app/page.page.tsx']
  const early = (exit, rest = `return { pageExtensions: ${SET} }`) => `export default (phase) => {\n  if (phase !== 'phase-production-build') ${exit}\n  ${rest}\n}\n`
  // At the `if`: no define decides the phase.
  t.assert.throws(() => of(join(tmp, 'phase'), early('return {}')), /sets pageExtensions by a test the build's defines don't decide \(at offset 30\)/u)
  const decided = `export default () => {\n  if (process.env.MDX) return {}\n  return { pageExtensions: ${SET} }\n}\n`
  t.assert.deepStrictEqual(of(join(tmp, 'unset'), decided, { 'process.env.MDX': '' }), PAGE)
  t.assert.deepStrictEqual(of(join(tmp, 'sets'), decided, { 'process.env.MDX': '1' }), ['app/layout.tsx', 'app/page.tsx'])
  const read = {
    surely: `const config = { pageExtensions: ${SET} }\n${early('return config')}`,
    caught: early("try { throw new Error('dev') } catch {}"),
    hoisted: early('return config()', `return config()\n  function config() { return { pageExtensions: ${SET} } }`),
    // A static block's `throw` fails the config's load: no build takes another list.
    static: `process.env.CHECK && class { static { throw new Error('check') } }\nexport default { pageExtensions: ${SET} }\n`,
    field: `class Unused { field = class { static { throw new Error('check') } } }\nexport default { pageExtensions: ${SET} }\n`,
    // A jump exits only past what it targets; a function's `return`, only the function.
    loop: early('for (const key in phase) { if (key) break; continue }'),
    do: early('do break; while (false)'),
    switch: early('switch (phase) { case 1: break }'),
    label: early('dev: break dev'),
    nested: early('[].forEach(() => { return })'),
  }
  for (const [what, source] of Object.entries(read)) t.assert.deepStrictEqual(of(join(tmp, what), source), PAGE, what)
  const refused = {
    throw: early("throw new Error('dev')"),
    break: `export default () => {\n  dev: {\n    for (;;) break dev\n    return { pageExtensions: ${SET} }\n  }\n}\n`,
    continue: `export default (phase) => {\n  do {\n    switch (phase) { case 1: continue }\n    return { pageExtensions: ${SET} }\n  } while (false)\n}\n`,
  }
  for (const [what, source] of Object.entries(refused)) t.assert.throws(() => of(join(tmp, what), source), /sets pageExtensions by a test the build's defines don't decide/u, what)
}))

test('nextAppFiles reads pageExtensions set on each side of a branch the build\'s defines don\'t decide', withTmp((t, tmp) => {
  const of = (dir, source) => {
    writeTree(dir, { 'app/page.tsx': '', 'app/layout.tsx': '', 'app/page.page.tsx': '', 'next.config.mjs': source })
    return nextAppFiles('t', join(dir, 'next.config.mjs'))
  }
  const SET = "config.pageExtensions = ['page.tsx']"
  const config = (code) => `const config = {}\n${code}\nexport default config\n`
  t.assert.deepStrictEqual(of(join(tmp, 'ternary'), "export default process.env.MDX ? { pageExtensions: ['page.tsx'] } : { pageExtensions: ['page.tsx'] }\n"), ['app/page.page.tsx'])
  t.assert.deepStrictEqual(of(join(tmp, 'else'), config(`if (process.env.MDX) ${SET}\nelse ${SET}`)), ['app/page.page.tsx'])
  // A function defined in a branch may never be called.
  t.assert.throws(() => of(join(tmp, 'uncalled'), config(`if (process.env.MDX) { function set() { ${SET} } } else ${SET}`)), /defines don't decide/u)
  // Any call in a `try` block may throw to its `catch` before the set.
  t.assert.throws(() => of(join(tmp, 'try'), config(`try { require(process.env.PLUGIN); ${SET} } catch {}`)), /defines don't decide/u)
  // A pattern sets nothing.
  t.assert.deepStrictEqual(of(join(tmp, 'pattern'), `${config(SET)}const { pageExtensions } = config\n`), ['app/page.page.tsx'])
}))

test('nextAppFiles follows links as Next lists the app directory', withTmp((t, tmp) => {
  writeTree(tmp, { 'shared/routes/page.tsx': '', 'shared/layout.tsx': '' })
  const app = join(tmp, 'web')
  writeTree(app, { 'next.config.mjs': 'export default {}\n', 'app/page.tsx': '' })
  symlinkSync(join(tmp, 'shared', 'routes'), join(app, 'app', 'linked'))
  symlinkSync(join(tmp, 'shared', 'layout.tsx'), join(app, 'app', 'layout.tsx'))
  symlinkSync(join(tmp, 'nowhere'), join(app, 'app', 'broken'))
  // A link back up is walked once, by the path it is first reached at.
  symlinkSync(join(app, 'app'), join(app, 'app', 'loop'))
  t.assert.deepStrictEqual(nextAppFiles('t', join(app, 'next.config.mjs')), ['app/layout.tsx', 'app/linked/page.tsx', 'app/page.tsx'])
}))

test('withNextEntries spells an app\'s files from its next.config.* entry, each once', withTmp((t, tmp) => {
  writeTree(join(tmp, 'apps/web'), { 'next.config.ts': 'export default {}\n', 'app/page.tsx': '', 'app/layout.tsx': '' })
  writeTree(tmp, { 'apps/cli.ts': '', 'apps/none/next.config.js': 'module.exports = {}\n' })
  t.assert.deepStrictEqual(withNextEntries('t', ['apps/cli.ts', './apps/web/app/page.tsx', 'apps/web/next.config.ts', 'apps/web/app/layout.tsx'], tmp), ['apps/cli.ts', './apps/web/app/page.tsx', 'apps/web/next.config.ts', 'apps/web/app/layout.tsx'])
  t.assert.deepStrictEqual(withNextEntries('t', ['apps/web/next.config.ts'], tmp), ['apps/web/next.config.ts', 'apps/web/app/layout.tsx', 'apps/web/app/page.tsx'])
  t.assert.deepStrictEqual(withNextEntries('t', ['next.config.ts'], join(tmp, 'apps/web')), ['next.config.ts', 'app/layout.tsx', 'app/page.tsx'])
  // A config with no app beside it, and one that isn't there (the build's to refuse), are themselves alone.
  t.assert.deepStrictEqual(withNextEntries('t', ['apps/none/next.config.js', 'apps/gone/next.config.js'], tmp), ['apps/none/next.config.js', 'apps/gone/next.config.js'])
  t.assert.deepStrictEqual(withNextEntries('t', ['apps/cli.ts'], tmp), ['apps/cli.ts'])
  // Its config read by the build's define.
  writeTree(join(tmp, 'apps/env'), { 'next.config.mjs': BY_NODE_ENV, 'app/page.tsx': '', 'app/page.dev.tsx': '' })
  t.assert.deepStrictEqual(withNextEntries('t', ['apps/env/next.config.mjs'], tmp, { define: PRODUCTION }), ['apps/env/next.config.mjs', 'apps/env/app/page.tsx'])
  t.assert.deepStrictEqual(withNextEntries('t', ['apps/env/next.config.mjs'], tmp, { define: DEVELOPMENT }), ['apps/env/next.config.mjs', 'apps/env/app/page.dev.tsx', 'apps/env/app/page.tsx'])
  t.assert.equal(nextConfigIn(join(tmp, 'apps/web')), 'next.config.ts')
  t.assert.equal(nextConfigIn(join(tmp, 'apps')), undefined)
}))

// An app whose pages import the code they share by its tsconfig alias, `@/`.
const nextApp = {
  'package.json': json({ name: 'web', version: '1.0.0', private: true }),
  'tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['./*'] } } }),
  'next.config.mjs': "import { headers } from './lib/headers.mjs'\nexport default { headers }\n",
  'lib/headers.mjs': 'export const headers = async () => []\n',
  'lib/title.ts': "export const title: string = 'web'\n",
  'components/nav.tsx': "import { title } from '@/lib/title'\nexport const Nav = () => <nav>{title}</nav>\n",
  'components/unused.tsx': 'export const Unused = () => null\n',
  'app/layout.tsx': "import { Nav } from '@/components/nav'\nexport default function Layout({ children }: { children: unknown }) { return <body><Nav />{children}</body> }\n",
  'app/page.tsx': "import { title } from '../lib/title'\nexport default function Page() { return <h1>{title}</h1> }\n",
  'app/api/hello/route.ts': "export const GET = () => Response.json({ hello: 'world' })\n",
  'proxy.ts': 'export function proxy() {}\n',
}
const NEXT_ENTRIES = ['app/api/hello/route.ts', 'app/layout.tsx', 'app/page.tsx', 'next.config.mjs', 'proxy.ts']
const NEXT_SOURCES = [...NEXT_ENTRIES, 'components/nav.tsx', 'lib/headers.mjs', 'lib/title.ts'].toSorted()

test('stasis bundle builds a next.config.* entry as the app\'s entries, with the entry\'s options', withTmp(async (t, tmp) => {
  writeTree(tmp, nextApp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true })
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), NEXT_ENTRIES)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), NEXT_SOURCES)
  // Named in stasis.config.json's entries, its options are those of every file of the app.
  writeTree(tmp, { 'stasis.config.json': json({ entries: { 'next.config.mjs': { typescript: true } } }) })
  const r = await runCli(['bundle', '--output=web.br'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const configured = readBundle(join(tmp, 'web.br'))
  t.assert.deepStrictEqual([...configured.entries].toSorted(), NEXT_ENTRIES)
  t.assert.deepStrictEqual([...configured.sources.keys()].toSorted(), NEXT_SOURCES)
}))

// The app, its pageExtensions by NODE_ENV, and a page of its dev build's alone.
const nextAppByEnv = { ...nextApp, 'next.config.mjs': BY_NODE_ENV, 'app/debug/page.dev.tsx': 'export default function Debug() { return null }\n' }
const BY_ENV_ENTRIES = ['app/api/hello/route.ts', 'app/layout.tsx', 'app/page.tsx', 'next.config.mjs', 'proxy.ts']
const BY_ENV_DEV_ENTRIES = [...BY_ENV_ENTRIES, 'app/debug/page.dev.tsx'].toSorted()

test('stasis bundle reads a Next app\'s config by the build\'s define, stasis.config.json\'s too', withTmp(async (t, tmp) => {
  writeTree(tmp, nextAppByEnv)
  const dev = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, define: DEVELOPMENT })
  t.assert.deepStrictEqual([...dev.entries].toSorted(), BY_ENV_DEV_ENTRIES)
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true }), /sets pageExtensions by a test the build's defines don't decide/u)
  writeTree(tmp, { 'stasis.config.json': json({ define: 'process.env.NODE_ENV="production"', entries: { 'next.config.mjs': { typescript: true } } }) })
  const r = await runCli(['bundle', '--output=web.br'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'web.br')).entries].toSorted(), BY_ENV_ENTRIES)
}))

test('a pattern among stasis.config.json\'s entries stands for each Next app\'s config it matches', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': json({ name: 'root', version: '1.0.0', private: true }),
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
    'stasis.config.json': json({ entries: { 'apps/*/next.config.mjs': {} } }),
    'apps/web/next.config.mjs': 'export default {}\n',
    'apps/web/app/page.tsx': "export default function Page() { return 'web' }\n",
    'apps/docs/next.config.mjs': 'export default {}\n',
    'apps/docs/pages/index.tsx': "export default function Index() { return 'docs' }\n",
  })
  const r = await runCli(['bundle', '--output=apps.br'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual([...readBundle(join(tmp, 'apps.br')).entries].toSorted(), ['apps/docs/next.config.mjs', 'apps/docs/pages/index.tsx', 'apps/web/app/page.tsx', 'apps/web/next.config.mjs'])
}))

// A nextra docs app: its pages come by a catch-all route, whose nextra require()s each through an alias of its own, so
// the components they import are reached from its content's MDX alone.
const docsApp = {
  'package.json': json({ name: 'docs', version: '1.0.0', private: true }),
  'tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
  'next.config.mjs': "import nextra from 'nextra'\nexport default nextra({})({})\n",
  'node_modules/nextra/package.json': json({ name: 'nextra', version: '4.6.1', type: 'module', exports: { '.': './dist/server/index.js', './pages': './dist/client/pages.js' } }),
  'node_modules/nextra/dist/server/index.js': 'export default () => (config) => config\n',
  'node_modules/nextra/dist/client/pages.js': "export async function importPage(segments = [], lang = '') {\n  return require(`private-next-content-dir/${lang && `${lang}/`}${segments.join('/')}`)\n}\n",
  'src/app/layout.tsx': 'export default function Layout({ children }: { children: unknown }) { return children }\n',
  'src/app/[[...mdxPath]]/page.tsx': "import { importPage } from 'nextra/pages'\nexport default async function Page({ params }: { params: { mdxPath: string[] } }) {\n  const { default: MDX } = await importPage(params.mdxPath)\n  return <MDX />\n}\n",
  'src/mdx-components.tsx': "import { Callout } from '@/components/callout'\nexport const useMDXComponents = (components: object) => ({ Callout, ...components })\n",
  'src/content/index.mdx': "---\ntitle: Home\n---\n\nimport { Hero } from '../components/hero'\n\n# Welcome\n\n<Hero />\n\n```js\nimport { Fenced } from './not-an-import'\n```\n",
  'src/content/docs/_meta.ts': "export default { intro: 'Intro' }\n",
  'src/content/docs/intro.mdx': "import Diagram from '@/components/diagram'\n\n<Diagram />\n",
  'src/content/docs/notes.md': '# Notes\n',
  'src/components/hero.tsx': "import { title } from '@/lib/title'\nexport const Hero = () => <h1>{title}</h1>\n",
  'src/components/diagram.tsx': 'export default function Diagram() { return null }\n',
  'src/components/callout.tsx': 'export const Callout = () => null\n',
  'src/components/unused.tsx': 'export const Unused = () => null\n',
  'src/lib/title.ts': "export const title: string = 'docs'\n",
}
const DOCS_ENTRIES = ['next.config.mjs', 'src/app/[[...mdxPath]]/page.tsx', 'src/app/layout.tsx', 'src/content/docs/_meta.ts', 'src/content/docs/intro.mdx', 'src/content/index.mdx', 'src/mdx-components.tsx']

test('stasis bundle follows a nextra app\'s content, MDX imports and all', withTmp(async (t, tmp) => {
  writeTree(tmp, docsApp)
  // Its Markdown page, which imports nothing, is a resource.
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true }), /^Error: buildJsBundle: src\/content\/docs\/notes\.md is a Markdown page, carried as a resource: add md to --resources$/u)
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')))
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, resources: ['md'] })
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), DOCS_ENTRIES)
  const own = [...bundle.sources.keys()].filter((file) => !file.startsWith('node_modules/')).toSorted()
  t.assert.deepStrictEqual(own, [...DOCS_ENTRIES, 'src/components/callout.tsx', 'src/components/diagram.tsx', 'src/components/hero.tsx', 'src/content/docs/notes.md', 'src/lib/title.ts'].toSorted())
  t.assert.equal(bundle.formats.get('src/content/index.mdx'), 'mdx')
  t.assert.equal(bundle.formats.get('src/content/docs/notes.md'), 'resource')
  const childOf = (parent, spec) => [...bundle.imports.values()].map((byParent) => byParent.get(parent)?.get(spec)).find((child) => child !== undefined)
  t.assert.equal(childOf('src/content/index.mdx', '../components/hero'), 'src/components/hero.tsx')
  t.assert.equal(childOf('src/content/docs/intro.mdx', '@/components/diagram'), 'src/components/diagram.tsx')
  // nextra's require() through its alias is a dynamic one, as before.
  t.assert.match(warnings.join('\n'), /require <dynamic> from node_modules\/nextra\/dist\/client\/pages\.js \(dynamic\)/u)
  // An import of an MDX document that misses breaks the build, as a JS one's does.
  writeTree(tmp, { 'src/content/docs/intro.mdx': "import Diagram from '@/components/gone'\n\n<Diagram />\n" })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, resources: ['md'] }), /unresolved import @\/components\/gone from src\/content\/docs\/intro\.mdx/u)
}))

// A Turborepo-style pnpm workspace, the Next app in apps/web.
const workspace = {
  'package.json': json({ name: 'root', version: '1.0.0', private: true }),
  'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
  'pnpm-lock.yaml': lockfile('.', 'apps/web'),
  ...Object.fromEntries(Object.entries(nextApp).map(([file, content]) => [`apps/web/${file}`, content])),
}

const buildWorkspace = (options) => buildGitHubBundle({ github: 'ExodusOSS/example', sha: 'a'.repeat(40), packageManager: 'pnpm', client: fakeClient(workspace), ...options })

test('buildGitHubBundle takes a Next app\'s next.config.* for its entries, and stands it for its files', async (t) => {
  // From the app's directory, its paths are the app's; from the root, the workspace's.
  const cases = { directory: [{ directory: 'apps/web' }, ''], path: [{ path: 'apps/web/next.config.mjs' }, ''], entry: [{ entries: ['apps/web/next.config.mjs'] }, 'apps/web/'] }
  await Promise.all(Object.entries(cases).map(async ([what, [options, at]]) => {
    const { bundle } = await buildWorkspace({ typescript: true, ...options })
    t.assert.deepStrictEqual([...bundle.entries].toSorted(), NEXT_ENTRIES.map((file) => `${at}${file}`), what)
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), NEXT_SOURCES.map((file) => `${at}${file}`), what)
  }))
  // Without --typescript, which the `@/` alias takes, built with it all the same.
  const { bundle } = await buildWorkspace({ directory: 'apps/web' })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), NEXT_SOURCES)
  // A package.json naming an entry keeps it, its next.config.* left out.
  const named = { ...workspace, 'apps/web/package.json': json({ name: 'web', version: '1.0.0', main: 'lib/headers.mjs' }) }
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: vfsOf(named), cwd: '/apps/web' }), ['lib/headers.mjs'])
  t.assert.deepStrictEqual(await suggestedEntries({ vfs: vfsOf(workspace), cwd: '/apps/web' }), ['next.config.mjs'])
})

test('buildGitHubBundle reads a Next app\'s config by the build\'s define', async (t) => {
  const byEnv = { ...workspace, ...Object.fromEntries(Object.entries(nextAppByEnv).map(([file, content]) => [`apps/web/${file}`, content])) }
  const build = (define) => buildGitHubBundle({ github: 'ExodusOSS/example', sha: 'a'.repeat(40), packageManager: 'pnpm', client: fakeClient(byEnv), directory: 'apps/web', typescript: true, define })
  t.assert.deepStrictEqual([...(await build(PRODUCTION)).bundle.entries].toSorted(), BY_ENV_ENTRIES)
  t.assert.deepStrictEqual([...(await build(DEVELOPMENT)).bundle.entries].toSorted(), BY_ENV_DEV_ENTRIES)
})
