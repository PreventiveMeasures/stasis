import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { withTmp } from './tmp.helper.js'

// `next: true` (--next): a Next app's bundle carries what `next build` and `next start` read besides the app's
// imports. Next whole, with its dependencies; each reached package's per-platform builds; the configs Next and its
// loaders find by name, with the plugins they name; and what Next's TypeScript setup checks for.

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'stasis', 'bin', 'stasis.js')

const json = (value) => `${JSON.stringify(value)}\n`

const writeTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    if (content === undefined) continue
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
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

const pkg = (name, fields = {}) => json({ name, version: '1.0.0', ...fields })
const LINUX_X64 = { os: ['linux'], cpu: ['x64'] }

// The app and what it builds with, installed as npm lays a tree out.
const app = {
  'package.json': pkg('web', { private: true }),
  '.browserslistrc': 'defaults\n',
  'next.config.mjs': 'export default { typescript: { ignoreBuildErrors: true } }\n',
  'tsconfig.json': '{\n  // As create-next-app writes it, comments and all.\n  "extends": "./tsconfig.base.json",\n  "compilerOptions": { "paths": { "@/*": ["./*"] } },\n}\n',
  'tsconfig.base.json': json({ compilerOptions: { strict: true } }),
  'postcss.config.mjs': "export default { plugins: { 'css-plugin': {}, 'disabled-plugin': false } }\n",
  'app/page.tsx': "import Image from 'next/image'\nexport default function Page() { return <Image src='/a.png' alt='' /> }\n",
  'app/layout.tsx': "import './globals.css'\nexport default function Layout({ children }: { children: unknown }) { return <body>{children}</body> }\n",
  'app/globals.css': 'body { margin: 0 }\n',
  // Next, which Turbopack and its server read by paths no import spells.
  'node_modules/next/package.json': pkg('next', {
    dependencies: { '@swc/helpers': '1.0.0', 'styled-jsx': '1.0.0' },
    optionalDependencies: { '@next/swc-linux-x64-gnu': '1.0.0', '@next/swc-darwin-arm64': '1.0.0', sharp: '1.0.0' },
  }),
  'node_modules/next/image.js': "module.exports = require('./dist/client/image.js')\n",
  'node_modules/next/dist/bin/next': "#!/usr/bin/env node\nrequire('../cli/next-build.js')\n",
  'node_modules/next/dist/cli/next-build.js': "require('../build/swc.js')\n",
  'node_modules/next/dist/build/swc.js': "for (const triple of ['linux-x64-gnu', 'darwin-arm64']) { try { require(`@next/swc-${triple}`) } catch {} }\ntry { require('@next/swc-darwin-arm64') } catch {}\n",
  'node_modules/next/dist/client/image.js': "const helper = require('@swc/helpers/_/_interop_require_default')\nmodule.exports = helper\n",
  'node_modules/next/dist/server/image-optimizer.js': "module.exports = () => require('sharp')\n",
  'node_modules/next/dist/compiled/turbopack-only.js': "require('next/dist/compiled/unaliased')\n",
  'node_modules/next/dist/client/image.js.map': '{}\n',
  'node_modules/next/font/google/target.css': '/* read by path */\n',
  'node_modules/next/node_modules/nested/package.json': pkg('nested'),
  'node_modules/next/dist/.env.example': 'KEY=\n',
  // Its dependencies, which Turbopack resolves into by fields Node's resolution doesn't take.
  'node_modules/@swc/helpers/package.json': pkg('@swc/helpers'),
  'node_modules/@swc/helpers/_/_interop_require_default/package.json': json({ main: '../../cjs/_interop_require_default.cjs', module: '../../esm/_interop_require_default.js' }),
  'node_modules/@swc/helpers/cjs/_interop_require_default.cjs': 'module.exports = (x) => x\n',
  'node_modules/@swc/helpers/esm/_interop_require_default.js': 'export default (x) => x\n',
  'node_modules/styled-jsx/package.json': pkg('styled-jsx'),
  'node_modules/styled-jsx/index.js': 'module.exports = {}\n',
  // Turbopack, built per platform; this install's alone is there.
  'node_modules/@next/swc-linux-x64-gnu/package.json': pkg('@next/swc-linux-x64-gnu', { ...LINUX_X64, main: 'next-swc.linux-x64-gnu.node' }),
  'node_modules/@next/swc-linux-x64-gnu/next-swc.linux-x64-gnu.node': 'ELF',
  // sharp finds its build, and that build libvips, by names it computes.
  'node_modules/sharp/package.json': pkg('sharp', { main: 'lib/index.js', optionalDependencies: { '@img/sharp-linux-x64': '1.0.0', '@img/sharp-win32-x64': '1.0.0' } }),
  'node_modules/sharp/lib/index.js': "try { require('@img/sharp-win32-x64/sharp.node') } catch {}\nmodule.exports = require(`@img/sharp-${process.platform}-${process.arch}/sharp.node`)\n",
  'node_modules/@img/sharp-linux-x64/package.json': pkg('@img/sharp-linux-x64', { ...LINUX_X64, optionalDependencies: { '@img/sharp-libvips-linux-x64': '1.0.0' } }),
  'node_modules/@img/sharp-linux-x64/lib/sharp-linux-x64.node': 'ELF',
  'node_modules/@img/sharp-libvips-linux-x64/package.json': pkg('@img/sharp-libvips-linux-x64', LINUX_X64),
  'node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.42': 'ELF',
  'node_modules/@img/sharp-libvips-linux-x64/lib/index.js': "module.exports = __dirname\n",
  // The PostCSS plugin the config names, with its own per-platform build and a bundled dependency.
  'node_modules/css-plugin/package.json': pkg('css-plugin', { main: 'index.js', bundledDependencies: ['inner'], optionalDependencies: { 'css-native-linux-x64': '1.0.0' } }),
  'node_modules/css-plugin/index.js': "try { require('inner') } catch {}\nmodule.exports = require(`css-native-${process.platform}-${process.arch}`)\n",
  'node_modules/css-plugin/node_modules/inner/package.json': pkg('inner'),
  'node_modules/css-plugin/node_modules/inner/index.js': 'module.exports = 1\n',
  'node_modules/css-native-linux-x64/package.json': pkg('css-native-linux-x64', { ...LINUX_X64, main: 'binding.node' }),
  'node_modules/css-native-linux-x64/binding.node': 'ELF',
  'node_modules/disabled-plugin/package.json': pkg('disabled-plugin'),
  'node_modules/disabled-plugin/index.js': 'module.exports = {}\n',
  // What Next's TypeScript setup checks for, and the CLI it runs by default.
  'node_modules/typescript/package.json': pkg('typescript', { bin: { tsc: './bin/tsc', tsserver: './bin/tsserver' } }),
  'node_modules/typescript/bin/tsc': "#!/usr/bin/env node\nrequire('../lib/tsc.js')\n",
  'node_modules/typescript/bin/tsserver': "#!/usr/bin/env node\nrequire('../lib/tsserver.js')\n",
  'node_modules/typescript/lib/tsc.js': "module.exports = require('./_tsc.js')\n",
  'node_modules/typescript/lib/_tsc.js': 'module.exports = {}\n',
  'node_modules/typescript/lib/tsserver.js': 'module.exports = {}\n',
  'node_modules/typescript/lib/typescript.js': 'module.exports = {}\n',
  'node_modules/typescript/lib/lib.dom.d.ts': 'declare var x: number\n',
  'node_modules/@types/react/package.json': pkg('@types/react'),
  'node_modules/@types/react/index.d.ts': 'export {}\n',
  'node_modules/@types/react/global.d.ts': 'export {}\n',
  'node_modules/@types/node/package.json': pkg('@types/node'),
  'node_modules/@types/node/index.d.ts': 'export {}\n',
}

// The app's own build: its entries, what they import, and its package.json.
const APP_FILES = ['app/globals.css', 'app/layout.tsx', 'app/page.tsx', 'next.config.mjs', 'package.json']

test('next: true carries what next build and next start read besides the app\'s imports', withTmp(async (t, tmp) => {
  writeTree(tmp, app)
  const plain = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true })
  const plainFiles = [...plain.sources.keys()]
  t.assert.deepStrictEqual(plainFiles.filter((file) => !file.startsWith('node_modules/')).toSorted(), APP_FILES.filter((file) => file !== 'package.json'))
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')))
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  const files = new Set(bundle.sources.keys())
  const carried = (list) => list.filter((file) => !files.has(file))
  // The configs Next and its loaders find by name, the tsconfig's chain, and the files Next finds the root by.
  t.assert.deepStrictEqual(carried([...APP_FILES, '.browserslistrc', 'postcss.config.mjs', 'tsconfig.json', 'tsconfig.base.json']), [])
  // Next whole, its maps and its own node_modules aside, and its dependencies whole.
  t.assert.deepStrictEqual(carried([
    'node_modules/next/package.json', 'node_modules/next/dist/bin/next', 'node_modules/next/dist/cli/next-build.js', 'node_modules/next/dist/build/swc.js',
    'node_modules/next/dist/compiled/turbopack-only.js', 'node_modules/next/font/google/target.css', 'node_modules/next/dist/server/image-optimizer.js',
    'node_modules/@swc/helpers/esm/_interop_require_default.js', 'node_modules/@swc/helpers/cjs/_interop_require_default.cjs',
    'node_modules/@swc/helpers/_/_interop_require_default/package.json', 'node_modules/styled-jsx/index.js',
  ]), [])
  t.assert.equal(files.has('node_modules/next/dist/client/image.js.map'), false)
  t.assert.equal(files.has('node_modules/next/node_modules/nested/package.json'), false)
  t.assert.equal(files.has('node_modules/next/dist/.env.example'), false)
  // Each reached package's per-platform builds, theirs too: Turbopack, sharp's, and libvips, which sharp's loads.
  t.assert.deepStrictEqual(carried([
    'node_modules/@next/swc-linux-x64-gnu/next-swc.linux-x64-gnu.node', 'node_modules/@next/swc-linux-x64-gnu/package.json',
    'node_modules/sharp/lib/index.js', 'node_modules/@img/sharp-linux-x64/lib/sharp-linux-x64.node',
    'node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.42', 'node_modules/@img/sharp-libvips-linux-x64/lib/index.js',
  ]), [])
  // The PostCSS plugin the config names, but not one it turns off, and its platform's build; not its bundled dependency.
  t.assert.deepStrictEqual(carried(['node_modules/css-plugin/index.js', 'node_modules/css-native-linux-x64/binding.node']), [])
  t.assert.equal(files.has('node_modules/disabled-plugin/index.js'), false)
  t.assert.equal(files.has('node_modules/css-plugin/node_modules/inner/index.js'), false)
  // What Next's TypeScript setup checks for, and the CLI as it runs: no other declaration, nor tsserver.
  t.assert.deepStrictEqual(carried([
    'node_modules/typescript/package.json', 'node_modules/typescript/lib/typescript.js', 'node_modules/typescript/bin/tsc',
    'node_modules/typescript/lib/tsc.js', 'node_modules/typescript/lib/_tsc.js',
    'node_modules/@types/react/package.json', 'node_modules/@types/react/index.d.ts', 'node_modules/@types/node/index.d.ts',
  ]), [])
  for (const file of ['node_modules/typescript/lib/lib.dom.d.ts', 'node_modules/typescript/bin/tsserver', 'node_modules/typescript/lib/tsserver.js', 'node_modules/@types/react/global.d.ts']) {
    t.assert.equal(files.has(file), false, file)
  }
  // The app's entries are its own; the toolchain's files are no entries.
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), [...plain.entries].toSorted())
  // Other platforms' builds and bundled dependencies, which this install hasn't, are no misses.
  t.assert.deepStrictEqual(warnings, [])
}))

// What a deployment runs, besides the app's own graph: Next's server and what `next start` runs, the code `next build`
// compiles into routes and the client, with what their code reaches; the rest is the build's.
const deployment = {
  // Next 16, which `next build` runs with Turbopack.
  'package.json': pkg('web', { private: true, scripts: { build: 'next build', start: 'next start' } }),
  'node_modules/next/package.json': json({ ...JSON.parse(app['node_modules/next/package.json']), version: '16.0.0' }),
  'node_modules/next/dist/bin/next': "#!/usr/bin/env node\nrequire('../lib/picocolors.js')\nrequire('../cli/next-build.js')\n",
  'node_modules/next/dist/lib/picocolors.js': 'module.exports = {}\n',
  'node_modules/next/dist/server/next-server.js': "require('react-dom/server')\nmodule.exports = require('./image-optimizer.js')\n",
  'node_modules/next/dist/server/next.js': "module.exports = (dev) => dev ? require('./dev/next-dev-server.js') : require('./next-server.js')\n",
  'node_modules/next/dist/server/dev/next-dev-server.js': "require('../../build/swc.js')\n",
  'node_modules/next/dist/build/templates/app-page.js': "require('../../server/app-render/entry-base.js')\n",
  'node_modules/next/dist/server/app-render/entry-base.js': 'module.exports = {}\n',
  'node_modules/next/dist/esm/client/image.js': 'export default 1\n',
  'node_modules/next/dist/esm/build/swc.js': 'export default 1\n',
  // What Next vendors: React, which Turbopack compiles the app's React from, and the build's webpack.
  'node_modules/next/dist/compiled/react/package.json': json({ name: 'react-builtin' }),
  'node_modules/next/dist/compiled/react/LICENSE': 'MIT\n',
  'node_modules/next/dist/compiled/react/index.js': "module.exports = process.env.NODE_ENV === 'production' ? require('./cjs/react.production.js') : require('./cjs/react.development.js')\n",
  'node_modules/next/dist/compiled/react/cjs/react.production.js': 'module.exports = {}\n',
  'node_modules/next/dist/compiled/react/cjs/react.development.js': 'module.exports = {}\n',
  'node_modules/next/dist/compiled/webpack/package.json': json({ name: 'webpack' }),
  'node_modules/next/dist/compiled/webpack/bundle5.js': 'module.exports = {}\n',
  'node_modules/next/dist/compiled/mini-css-extract-plugin/index.js': 'module.exports = {}\n',
  'node_modules/next/dist/compiled/babel/package.json': json({ name: 'babel' }),
  'node_modules/next/dist/compiled/babel/bundle.js': 'module.exports = {}\n',
  'node_modules/next/dist/compiled/next-server/app-page.runtime.dev.js': 'module.exports = {}\n',
  // What `next build` compiles into the app's output by its own aliases and loaders, which Node's resolution doesn't
  // take: a client's `.browser` variant, a builtin's polyfill, what its loaders import, the default pages.
  'node_modules/next/dist/client/components/unstable-rethrow.browser.js': 'module.exports = {}\n',
  'node_modules/next/dist/build/polyfills/process.js': "module.exports = require('next/dist/compiled/process')\n",
  'node_modules/next/dist/compiled/process/package.json': json({ name: 'process' }),
  'node_modules/next/dist/compiled/process/browser.js': 'module.exports = {}\n',
  'node_modules/next/dist/build/webpack/loaders/next-flight-loader/index.js': 'module.exports = function loader() {}\n',
  'node_modules/next/dist/build/webpack/loaders/next-flight-loader/server-reference.js': 'module.exports = {}\n',
  'node_modules/next/dist/pages/_document.js': "module.exports = require('../build/output/log.js')\n",
  'node_modules/next/dist/build/output/log.js': 'module.exports = {}\n',
  'node_modules/next/dist/esm/build/output/log.js': 'export default {}\n',
  'node_modules/react/package.json': pkg('react', { main: 'index.js' }),
  'node_modules/react/index.js': "module.exports = require('./cjs/react.production.js')\n",
  'node_modules/react/cjs/react.production.js': 'module.exports = {}\n',
  'node_modules/react-dom/package.json': pkg('react-dom'),
  'node_modules/react-dom/server.js': "module.exports = process.env.NODE_ENV === 'production' ? require('./cjs/server.production.js') : require('./cjs/server.development.js')\n",
  'node_modules/react-dom/cjs/server.production.js': 'module.exports = {}\n',
  'node_modules/react-dom/cjs/server.development.js': 'module.exports = {}\n',
  'app/page.tsx': "import React from 'react'\nimport Image from 'next/image'\nexport default function Page() { return <Image src='/a.png' alt='' /> }\n",
}

const reasonsOf = (bundle) => {
  const reasons = new Map()
  for (const [consumer, files] of Object.entries(bundle.reason ?? {})) for (const file of files) reasons.set(file, [...(reasons.get(file) ?? []), consumer].toSorted())
  return (file) => reasons.get(file)?.join(' ')
}

test('next: true tells what a deployment runs (bundle) from what only the build reads (bundle:next:build)', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, ...deployment })
  const reason = reasonsOf(await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true }))
  const deployed = [
    // The app's graph, and the package.json `next start` reads.
    'app/page.tsx', 'next.config.mjs', 'package.json', 'node_modules/next/dist/client/image.js', 'node_modules/react/index.js',
    // Next's server and what it reaches, sharp's builds whole by the names it computes; what `next start` runs, the
    // commands bin/next runs aside; a route template; the ESM build of what's deployed; Next's other files.
    'node_modules/next/dist/server/next-server.js', 'node_modules/next/dist/server/image-optimizer.js', 'node_modules/sharp/lib/index.js',
    'node_modules/@img/sharp-linux-x64/lib/sharp-linux-x64.node', 'node_modules/@img/sharp-libvips-linux-x64/lib/index.js',
    'node_modules/next/dist/server/next.js', 'node_modules/next/dist/bin/next', 'node_modules/next/dist/lib/picocolors.js',
    'node_modules/next/dist/build/templates/app-page.js', 'node_modules/next/dist/server/app-render/entry-base.js', 'node_modules/next/dist/esm/client/image.js',
    'node_modules/next/font/google/target.css', 'node_modules/next/package.json', 'node_modules/next/dist/compiled/react/cjs/react.production.js',
    'node_modules/next/dist/compiled/react/LICENSE', 'node_modules/next/dist/compiled/react/package.json',
    // What Next's bundlers compile into the output by their own aliases, what reaches its build's from there; the rest
    // of Next but its build's, which a bundler may resolve by an alias too; Turbopack's runtime, from Next's SWC.
    'node_modules/next/dist/client/components/unstable-rethrow.browser.js', 'node_modules/next/dist/build/polyfills/process.js',
    'node_modules/next/dist/compiled/process/browser.js', 'node_modules/next/dist/compiled/process/package.json',
    'node_modules/next/dist/build/webpack/loaders/next-flight-loader/server-reference.js', 'node_modules/next/dist/pages/_document.js',
    'node_modules/next/dist/build/output/log.js', 'node_modules/next/dist/esm/build/output/log.js', 'node_modules/next/dist/compiled/turbopack-only.js', 'node_modules/@next/swc-linux-x64-gnu/next-swc.linux-x64-gnu.node',
    // Every file of a package deployed code reaches, as a bundler resolves it; the require hook's styled-jsx.
    'node_modules/@swc/helpers/esm/_interop_require_default.js', 'node_modules/styled-jsx/index.js', 'node_modules/react/cjs/react.production.js',
    'node_modules/react-dom/cjs/server.production.js',
  ]
  const webpackRuntime = ['node_modules/next/dist/compiled/webpack/bundle5.js', 'node_modules/next/dist/compiled/webpack/package.json', 'node_modules/next/dist/compiled/mini-css-extract-plugin/index.js']
  const build = [
    // Next's build, its CLI's other commands, its dev server and dev runtimes; the configs, the PostCSS plugin and its
    // build, TypeScript's setup.
    'node_modules/next/dist/cli/next-build.js', 'node_modules/next/dist/build/swc.js', 'node_modules/next/dist/esm/build/swc.js',
    'node_modules/next/dist/build/webpack/loaders/next-flight-loader/index.js', 'node_modules/next/dist/server/dev/next-dev-server.js',
    'node_modules/next/dist/compiled/next-server/app-page.runtime.dev.js',
    '.browserslistrc', 'postcss.config.mjs', 'tsconfig.json', 'tsconfig.base.json',
    'node_modules/css-plugin/index.js', 'node_modules/css-native-linux-x64/binding.node', 'node_modules/typescript/bin/tsc', 'node_modules/@types/react/index.d.ts',
    // What Next vendors for its build alone, all of it; webpack's runtime, to a Turbopack build.
    'node_modules/next/dist/compiled/babel/bundle.js', 'node_modules/next/dist/compiled/babel/package.json', ...webpackRuntime,
    // React's development builds, installed or vendored.
    'node_modules/react-dom/cjs/server.development.js', 'node_modules/next/dist/compiled/react/cjs/react.development.js',
  ]
  const reasons = (files, of = reason) => Object.fromEntries(files.map((file) => [file, of(file)]))
  const all = (files, consumer) => Object.fromEntries(files.map((file) => [file, consumer]))
  t.assert.deepStrictEqual(reasons(deployed), all(deployed, 'bundle'))
  t.assert.deepStrictEqual(reasons(build), all(build, 'bundle:next:build'))
  // A package.json is each consumer's whose file it scopes.
  t.assert.equal(reason('node_modules/react-dom/package.json'), 'bundle bundle:next:build')
  // A webpack build writes webpack's runtime into the output, and none of Turbopack's: by the scripts that run `next
  // build`, else both.
  const swc = 'node_modules/@next/swc-linux-x64-gnu/next-swc.linux-x64-gnu.node'
  const scripted = async (scripts, version = '16.0.0') => {
    writeTree(tmp, { 'package.json': pkg('web', { private: true, scripts }), 'node_modules/next/package.json': json({ ...JSON.parse(app['node_modules/next/package.json']), version }) })
    return reasonsOf(await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true }))
  }
  const webpack = await scripted({ build: 'next build --webpack' })
  t.assert.deepStrictEqual(reasons([...webpackRuntime, swc], webpack), { ...all(webpackRuntime, 'bundle'), [swc]: 'bundle:next:build' })
  t.assert.deepStrictEqual(reasons([...webpackRuntime, swc], await scripted({ build: 'next build' }, '15.5.0')), reasons([...webpackRuntime, swc], webpack))
  t.assert.deepStrictEqual(reasons([...webpackRuntime, swc], await scripted({ build: 'next build --turbopack' }, '15.5.0')), { ...all(webpackRuntime, 'bundle:next:build'), [swc]: 'bundle' })
  t.assert.deepStrictEqual(reasons([...webpackRuntime, swc], await scripted({ start: 'next start' })), all([...webpackRuntime, swc], 'bundle'))
  // `next start` compiles a next.config.ts with Next's SWC, reading the tsconfig as it does.
  await scripted({ build: 'next build --webpack' })
  rmSync(join(tmp, 'next.config.mjs'))
  writeTree(tmp, { 'next.config.ts': 'export default {}\n' })
  const ts = reasonsOf(await buildBundle({ cwd: tmp, entries: ['next.config.ts'], typescript: true, next: true }))
  t.assert.deepStrictEqual(reasons([swc, 'tsconfig.json', 'tsconfig.base.json'], ts), all([swc, 'tsconfig.json', 'tsconfig.base.json'], 'bundle'))
  t.assert.equal(ts('postcss.config.mjs'), 'bundle:next:build')
  // An entry's reason names what a deployment runs; what only the build reads keeps its own.
  await bundleCommand({ cwd: tmp, output: 'tool.br', builds: [{ entries: ['next.config.ts'], typescript: true, next: true, reason: 'tool' }] })
  const tool = reasonsOf(readBundle(join(tmp, 'tool.br')))
  t.assert.deepStrictEqual(reasons([swc, 'postcss.config.mjs', 'node_modules/react-dom/package.json'], tool), { [swc]: 'bundle:tool', 'postcss.config.mjs': 'bundle:next:build', 'node_modules/react-dom/package.json': 'bundle:next:build bundle:tool' })
}))

// An app's `next/og` reaches sharp's native addon, by a require() that a build carries with or without --next.
test('next: true carries what the app reaches of the packages it carries whole, a native addon too', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    ...app,
    'app/og/route.ts': "export { default as GET } from 'next/dist/server/og.js'\n",
    'node_modules/next/dist/server/og.js': "module.exports = require('sharp')\n",
    'node_modules/sharp/lib/index.js': "try { require('@img/sharp-win32-x64/sharp.node') } catch {}\nmodule.exports = require('@img/sharp-linux-x64/lib/index.cjs')\n",
    'node_modules/@img/sharp-linux-x64/lib/index.cjs': "module.exports = require('./sharp-linux-x64.node')\n",
  })
  const addon = 'node_modules/@img/sharp-linux-x64/lib/sharp-linux-x64.node'
  t.assert.equal(reasonsOf(await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true }))(addon), 'bundle')
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')))
  const reason = reasonsOf(await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true }))
  t.assert.equal(reason(addon), 'bundle')
  // What it misses there is as quiet as the toolchain's misses are.
  t.assert.deepStrictEqual(warnings, [])
}))

test('next: true takes an app\'s tsconfigPath, and the PostCSS plugins its package.json names', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    ...app,
    'package.json': pkg('web', { private: true, postcss: { plugins: { 'css-plugin': {} } } }),
    'postcss.config.mjs': undefined,
    'next.config.mjs': "export default { typescript: { tsconfigPath: 'tsconfig.build.json' } }\n",
    'tsconfig.build.json': json({ extends: './tsconfig.json' }),
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  const files = new Set(bundle.sources.keys())
  for (const file of ['tsconfig.build.json', 'tsconfig.json', 'tsconfig.base.json', 'node_modules/css-plugin/index.js']) t.assert.ok(files.has(file), file)
}))

test('next: true takes the tsconfigPath the build\'s defines decide, else each one alike', withTmp(async (t, tmp) => {
  const vercel = "export default { typescript: { tsconfigPath: process.env.VERCEL === '1' ? 'tsconfig.build.json' : 'tsconfig.json' } }\n"
  const aliased = (paths) => json({ compilerOptions: { paths: Object.fromEntries(paths) } })
  // Aliasing alike without extending tsconfig.json, which is then carried only as a variant.
  writeTree(tmp, { ...app, 'next.config.mjs': vercel, 'tsconfig.build.json': json({ extends: './tsconfig.base.json', compilerOptions: { paths: { '@/*': ['./*'] } } }) })
  const carried = async (define, file = 'tsconfig.build.json') => {
    const files = new Set((await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true, define })).sources.keys())
    return [files.has(file), files.has('tsconfig.json')]
  }
  const VERCEL = { 'process.env.VERCEL': '1' }
  t.assert.deepStrictEqual(await carried(VERCEL), [true, false])
  t.assert.deepStrictEqual(await carried({ 'process.env.VERCEL': '0' }), [false, true])
  t.assert.deepStrictEqual(await carried(undefined), [true, true])
  // Set only where an undecided test holds, Next's default too.
  writeTree(tmp, { 'next.config.mjs': "const vercel = process.env.VERCEL === '1'\nconst config = { typescript: {} }\nif (vercel) config.typescript.tsconfigPath = 'tsconfig.build.json'\nexport default config\n" })
  t.assert.deepStrictEqual(await carried(undefined), [true, true])
  t.assert.deepStrictEqual(await carried(VERCEL), [true, false])
  // Past an early exit, too; past one the defines take, nothing is read.
  const early = (guard, exit = '{}') => `export default (phase) => {\n  if (${guard}) return ${exit}\n  return { typescript: { tsconfigPath: 'tsconfig.build.json' } }\n}\n`
  writeTree(tmp, { 'next.config.mjs': early("phase !== 'phase-production-build'") })
  t.assert.deepStrictEqual(await carried(undefined), [true, true])
  writeTree(tmp, { 'next.config.mjs': early('process.env.SKIP') })
  t.assert.deepStrictEqual(await carried({ 'process.env.SKIP': '' }), [true, false])
  t.assert.deepStrictEqual(await carried({ 'process.env.SKIP': '1' }), [false, true])
  // One set where it surely runs leaves Next's default out.
  writeTree(tmp, { 'next.config.mjs': `const config = { typescript: { tsconfigPath: 'tsconfig.build.json' } }\n${early("phase !== 'phase-production-build'", 'config')}` })
  t.assert.deepStrictEqual(await carried(undefined), [true, false])
  writeTree(tmp, { 'next.config.mjs': vercel })
  for (const [tsconfig, build] of [
    [[['@/*', ['./*']]], [['@/*', ['./src/*']]]],
    [[['@/*', ['./lib']]], [['@/*', ['./*/../lib']]]],
    // Of one prefix, the first listed takes a spec both match.
    [[['@/*', ['./*']], ['@/*.css', ['./styles/*.css']]], [['@/*.css', ['./styles/*.css']], ['@/*', ['./*']]]],
  ]) {
    writeTree(tmp, { 'tsconfig.json': aliased(tsconfig), 'tsconfig.build.json': aliased(build) })
    // eslint-disable-next-line no-await-in-loop -- each build reads the tsconfigs just written
    await t.assert.rejects(carried(undefined), /next\.config\.mjs may set typescript\.tsconfigPath to tsconfig\.build\.json or tsconfig\.json, whose baseUrl or paths alias imports differently: define what decides which, or set it once/u)
  }
  t.assert.deepStrictEqual(await carried(VERCEL), [true, false])
  const one = ['@one', ['./one.ts']]
  const all = ['@/*', ['./*']]
  const hash = ['#/*', ['./src/*']]
  writeTree(tmp, { 'tsconfig.json': aliased([one, all, hash]), 'tsconfig.build.json': aliased([hash, all, one]) })
  t.assert.deepStrictEqual(await carried(undefined), [true, true])
  writeTree(tmp, { 'tsconfig.build.json': json({ extends: './tsconfig.json', compilerOptions: { baseUrl: '.' } }) })
  await t.assert.rejects(carried(undefined), /alias imports differently/u)
  writeTree(tmp, { 'next.config.mjs': vercel.replace('tsconfig.build.json', 'tsconfig.vercel.json') })
  t.assert.deepStrictEqual(await carried(undefined, 'tsconfig.vercel.json'), [false, true])
  writeTree(tmp, { 'next.config.mjs': "export default { typescript: { tsconfigPath: process.env.VERCEL ? process.env.TSCONFIG : 'tsconfig.json' } }\n" })
  await t.assert.rejects(carried(undefined), /sets typescript\.tsconfigPath other than as a string/u)
  t.assert.deepStrictEqual(await carried({ 'process.env.VERCEL': '' }), [false, true])
}))

test('next: true warns of a plugin a config names that isn\'t installed, and refuses what it can\'t read', withTmp(async (t, tmp) => {
  writeTree(tmp, app)
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')))
  writeTree(tmp, { 'postcss.config.mjs': "export default { plugins: ['css-plugin', 'not-installed'] }\n" })
  await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  t.assert.deepStrictEqual(warnings, ["[stasis] postcss.config.mjs names not-installed, which isn't installed for it; --next carries nothing of it"])
  const build = (files) => {
    writeTree(tmp, { ...app, ...files })
    return buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  }
  await t.assert.rejects(build({ 'next.config.mjs': 'const path = process.env.TSCONFIG\nexport default { typescript: { tsconfigPath: path } }\n' }), /sets typescript\.tsconfigPath other than as a string/u)
  await t.assert.rejects(build({ '.postcssrc.yaml': 'plugins:\n  css-plugin: {}\n' }), /is YAML, whose plugins aren't read/u)
}))

test('next: true leaves out a per-platform build excludeModules excludes', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, 'stasis.config.json': json({ excludeModules: ['@next/swc-linux-x64-gnu', '@img/sharp-libvips-linux-x64'] }) })
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  const files = new Set(bundle.sources.keys())
  for (const file of ['node_modules/@next/swc-linux-x64-gnu/package.json', 'node_modules/@img/sharp-libvips-linux-x64/lib/index.js']) t.assert.equal(files.has(file), false, file)
  t.assert.ok(files.has('node_modules/@img/sharp-linux-x64/lib/sharp-linux-x64.node'))
}))

// A config Next loads through a TypeScript-aware loader (jiti, Turbopack) resolves as the app's own files do.
test('next: true resolves a TypeScript config\'s imports as the app\'s files resolve', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, 'tailwind.config.ts': "import theme from './theme'\nexport default { theme }\n", 'theme.ts': 'export default {}\n' })
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  for (const file of ['tailwind.config.ts', 'theme.ts']) t.assert.ok(bundle.sources.has(file), file)
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], next: true }), (error) => /theme from tailwind\.config\.ts .*resolves to theme\.ts under --typescript/u.test(error.message))
}))

test('next: true takes a next.config.* entry, a full-scope build, and Next installed for the app', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, 'lib/cli.ts': 'export {}\n' })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['lib/cli.ts'], next: true }), /--next takes a next\.config\.\* entry, which none of the entries is/u)
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], next: true, scope: 'node_modules' }), /--next can't be combined with --scope=node_modules/u)
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], next: true, mainFields: ['main'] }), /--next can't be combined with --mainFields/u)
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], next: true, metro: true, platforms: ['ios'] }), /--next can't be combined with --metro/u)
  rmSync(join(tmp, 'node_modules/next'), { recursive: true })
  writeTree(tmp, { 'app/page.tsx': 'export default function Page() { return null }\n' })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true }), /next\.config\.mjs: --next takes the next package that builds the app, and none is installed for it/u)
}))

test('stasis bundle takes --next, and next from stasis.config.json\'s entries', withTmp(async (t, tmp) => {
  writeTree(tmp, app)
  const flag = await runCli(['bundle', '--next', '--typescript', '--output=flag.br', 'next.config.mjs'], tmp)
  t.assert.equal(flag.status, 0, flag.stderr)
  t.assert.ok(readBundle(join(tmp, 'flag.br')).sources.has('node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.42'))
  writeTree(tmp, { 'stasis.config.json': json({ entries: { 'next.config.mjs': { typescript: true, next: true } } }) })
  const r = await runCli(['bundle', '--output=web.br'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.ok(readBundle(join(tmp, 'web.br')).sources.has('node_modules/next/dist/bin/next'))
}))

// Packages of the app's that Turbopack resolves apart from Node, each context by its own conditions and fields.
const turbopackResolved = {
  'app/page.tsx': `${['tslib', 'detect-node-es', 'react-remove-scroll-bar/constants', '@solana/kit', 'server-only', 'edge-lib', 'mode-lib', 'wasm-lib'].map((name) => `import '${name}'`).join('\n')}\nexport default function Page() { return null }\n`,
  'node_modules/tslib/package.json': pkg('tslib', { exports: { module: './tslib.es6.mjs', default: './tslib.js' } }),
  'node_modules/tslib/tslib.js': '',
  'node_modules/tslib/tslib.es6.mjs': '',
  'node_modules/detect-node-es/package.json': pkg('detect-node-es', { main: 'es5/node.js', browser: 'es5/browser.js' }),
  'node_modules/detect-node-es/es5/node.js': '',
  'node_modules/detect-node-es/es5/browser.js': "require('browser-codec')\n",
  // Reached by the client's resolution alone, with its own per-platform build.
  'node_modules/browser-codec/package.json': pkg('browser-codec', { optionalDependencies: { 'browser-codec-linux-x64': '1.0.0' } }),
  'node_modules/browser-codec/index.js': '',
  'node_modules/browser-codec-linux-x64/package.json': pkg('browser-codec-linux-x64', { ...LINUX_X64, main: 'codec.node' }),
  'node_modules/browser-codec-linux-x64/codec.node': 'ELF',
  'node_modules/react-remove-scroll-bar/package.json': pkg('react-remove-scroll-bar'),
  'node_modules/react-remove-scroll-bar/constants/package.json': json({ main: '../dist/es5/constants.js', module: '../dist/es2015/constants.js' }),
  'node_modules/react-remove-scroll-bar/dist/es5/constants.js': '',
  'node_modules/react-remove-scroll-bar/dist/es2015/constants.js': '',
  'node_modules/@solana/kit/package.json': pkg('@solana/kit', { exports: { browser: './dist/index.browser.mjs', node: './dist/index.node.mjs' } }),
  'node_modules/@solana/kit/dist/index.node.mjs': '',
  'node_modules/@solana/kit/dist/index.browser.mjs': '',
  'node_modules/server-only/package.json': pkg('server-only', { exports: { 'react-server': './empty.js', default: './index.js' } }),
  'node_modules/server-only/index.js': '',
  'node_modules/server-only/empty.js': '',
  'node_modules/edge-lib/package.json': pkg('edge-lib', { exports: { 'edge-light': './edge.mjs', node: './node.mjs', default: './default.mjs' } }),
  'node_modules/edge-lib/edge.mjs': '',
  'node_modules/edge-lib/node.mjs': '',
  'node_modules/edge-lib/default.mjs': '',
  'node_modules/mode-lib/package.json': pkg('mode-lib', { exports: { development: './dev.mjs', production: './prod.mjs', default: './index.mjs' } }),
  'node_modules/mode-lib/dev.mjs': '',
  'node_modules/mode-lib/prod.mjs': '',
  'node_modules/mode-lib/index.mjs': '',
  'node_modules/wasm-lib/package.json': pkg('wasm-lib', { type: 'module', main: 'index.js' }),
  'node_modules/wasm-lib/index.js': "fetch(new URL('./wasm_lib_bg.wasm', import.meta.url))\n",
  'node_modules/wasm-lib/wasm_lib_bg.wasm': '\0asm',
}

test('next: true carries what Turbopack resolves of the app\'s dependencies, as its client, server and edge contexts do', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, ...turbopackResolved })
  const nodeOnly = new Set((await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true })).sources.keys())
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  const reason = reasonsOf(bundle)
  // `module`; the client's `browser` field, and what it reaches with its per-platform build; a directory's `module`
  // field; `browser`; `react-server`; `edge-light`, and the client's `default`; `next build`'s mode.
  const turbopack = [
    'tslib/tslib.es6.mjs', 'detect-node-es/es5/browser.js', 'browser-codec/index.js', 'browser-codec-linux-x64/codec.node',
    'react-remove-scroll-bar/dist/es2015/constants.js', '@solana/kit/dist/index.browser.mjs', 'server-only/empty.js',
    'edge-lib/edge.mjs', 'edge-lib/default.mjs', 'mode-lib/prod.mjs',
  ].map((file) => `node_modules/${file}`)
  for (const file of turbopack) {
    t.assert.ok(!nodeOnly.has(file), `${file} is Node's`)
    t.assert.equal(reason(file), 'bundle', file)
  }
  // Node's own too, and the file a URL names, without --resources; not what neither resolves.
  for (const file of ['tslib/tslib.js', 'edge-lib/node.mjs', 'mode-lib/index.mjs', 'wasm-lib/wasm_lib_bg.wasm']) t.assert.ok(bundle.sources.has(`node_modules/${file}`), file)
  t.assert.ok(!bundle.sources.has('node_modules/mode-lib/dev.mjs'))
  // The manifest the directory's `module` field is read from, as `next build` reads it.
  t.assert.ok(bundle.sources.has('node_modules/react-remove-scroll-bar/constants/package.json'))
  // Files alone: a run of Node resolves none of Turbopack's picks.
  const targets = new Set([...bundle.imports.values()].flatMap((byParent) => [...byParent.values()].flatMap((specs) => [...specs.values()])))
  for (const file of turbopack) t.assert.ok(!targets.has(file), `${file} is an import's`)
}))

test('next: true takes the mode from stasis.config.json\'s define, at its root or an entry\'s', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, ...turbopackResolved })
  const modeOf = (bundle) => ['dev', 'prod'].filter((name) => bundle.sources.has(`node_modules/mode-lib/${name}.mjs`))
  const entry = { typescript: true, next: true }
  const development = 'process.env.NODE_ENV="development"'
  for (const [name, config, mode] of [
    ['root', { define: [development], entries: { 'next.config.mjs': entry } }, 'dev'],
    ['leaf', { entries: { 'next.config.mjs': { ...entry, define: development } } }, 'dev'],
    ['production', { entries: { 'next.config.mjs': entry } }, 'prod'],
  ]) {
    writeTree(tmp, { 'stasis.config.json': json(config) })
    // eslint-disable-next-line no-await-in-loop -- one stasis.config.json at a time
    const run = await runCli(['bundle', `--output=${name}.br`], tmp)
    t.assert.equal(run.status, 0, run.stderr)
    t.assert.deepStrictEqual(modeOf(readBundle(join(tmp, `${name}.br`))), [mode], name)
  }
}))

test('next: true carries the module a config\'s plugin resolves by require.resolve() to register', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    ...app,
    'postcss.config.mjs': "export default { plugins: { '@tailwindcss/postcss': {} } }\n",
    'node_modules/@tailwindcss/postcss/package.json': pkg('@tailwindcss/postcss', { main: 'dist/index.js' }),
    'node_modules/@tailwindcss/postcss/dist/index.js': "module.exports = require('@tailwindcss/node')\n",
    'node_modules/@tailwindcss/node/package.json': pkg('@tailwindcss/node', { exports: { '.': './dist/index.js', './esm-cache-loader': { default: './dist/esm-cache.loader.mjs' } } }),
    'node_modules/@tailwindcss/node/dist/index.js': 'var se=require("node:module"),Bt=require("node:url");se.register?.((0,Bt.pathToFileURL)(require.resolve("@tailwindcss/node/esm-cache-loader")))\n',
    'node_modules/@tailwindcss/node/dist/esm-cache.loader.mjs': 'export async function resolve(specifier, context, next) { return next(specifier, context) }\n',
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  t.assert.ok(bundle.sources.has('node_modules/@tailwindcss/node/dist/esm-cache.loader.mjs'))
}))

test('next: true carries nextra whole where the config applies it: its loader and page map are read by path', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    ...app,
    'next.config.mjs': "import nextra from 'nextra'\nexport default nextra({})({ typescript: { ignoreBuildErrors: true } })\n",
    'node_modules/nextra/package.json': pkg('nextra', { type: 'module', exports: './index.js' }),
    'node_modules/nextra/index.js': 'export default () => (config) => config\n',
    'node_modules/nextra/loader.cjs': '',
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  t.assert.ok(bundle.sources.has('node_modules/nextra/loader.cjs'))
  writeTree(tmp, { 'next.config.mjs': app['next.config.mjs'] })
  const plain = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  t.assert.equal(plain.sources.has('node_modules/nextra/loader.cjs'), false)
}))

// An app resolving by its config's turbopack.resolveAlias and resolveExtensions, as Next 16.5's Turbopack builds it.
const turbopackConfig = (resolve) => `export default { typescript: { ignoreBuildErrors: true }, turbopack: ${resolve} }\n`
const turbopackConfigured = {
  'next.config.mjs': turbopackConfig(`{
  resolveAlias: {
    aliased: 'target-pkg',
    'rel-alias': './src/stub.js',
    cond: { node: './src/never.js', 'react-server': './src/never.js', browser: './src/cond-browser.js', default: './src/cond-default.js' },
    '@lib/*': './src/lib/*',
    '@lib/deep/*': './src/deep/*',
    '@lib/special': './src/special.js',
    subpkg: 'target-pkg',
    fallback: ['./src/missing.js', './src/fallback.js'],
    canvas: false,
  },
  resolveExtensions: ['.web.js', '.tsx', '.ts', '.js', '.json'],
}`),
  'app/page.tsx': `${['aliased', 'rel-alias', 'cond', '@lib/one', '@lib/deep/two', '@lib/special', 'subpkg/extra', 'fallback', 'canvas', 'dep', '../src/thing', '../src/only'].map((name) => `import '${name}'`).join('\n')}\nexport default function Page() { return null }\n`,
  'src/stub.js': '',
  'src/cond-browser.js': '',
  'src/cond-default.js': '',
  'src/never.js': '',
  'src/lib/one.ts': '',
  'src/lib/deep/two.js': '',
  'src/deep/two.js': '',
  'src/special.js': '',
  'src/fallback.js': '',
  'src/thing.web.js': '',
  'src/thing.js': '',
  'src/only.mjs': '',
  'src/only.json': '{}\n',
  'node_modules/target-pkg/package.json': pkg('target-pkg', { main: 'index.js' }),
  'node_modules/target-pkg/index.js': '',
  'node_modules/target-pkg/extra.js': '',
  'node_modules/subpkg/package.json': pkg('subpkg'),
  'node_modules/subpkg/extra.js': '',
  // Aliased in node_modules too, from the app's directory; its own files by Turbopack's extensions for them.
  'node_modules/dep/package.json': pkg('dep', { main: 'index.js' }),
  'node_modules/dep/index.js': "require('aliased')\nrequire('./thing')\n",
  'node_modules/dep/thing.web.js': '',
  'node_modules/dep/thing.js': '',
  'node_modules/dep/node_modules/target-pkg/package.json': pkg('target-pkg', { main: 'index.js' }),
  'node_modules/dep/node_modules/target-pkg/index.js': '',
}

test('next: true resolves the app as its config\'s turbopack.resolveAlias and resolveExtensions do', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, ...turbopackConfigured })
  const bundle = await buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true })
  const reason = reasonsOf(bundle)
  // A bare target from the app's directory, a relative one, a key by condition (the client's `browser`, else `default`),
  // by `*` (an exact key first, then the longest prefix), an exact key, the first of a list that resolves, and the first
  // of resolveExtensions in the app alone.
  for (const file of [
    'node_modules/target-pkg/index.js', 'src/stub.js', 'src/cond-browser.js', 'src/cond-default.js', 'src/lib/one.ts',
    'src/deep/two.js', 'src/special.js', 'node_modules/subpkg/extra.js', 'src/fallback.js', 'src/thing.web.js', 'src/only.json', 'node_modules/dep/thing.js',
  ]) t.assert.equal(reason(file), 'bundle', file)
  for (const file of ['node_modules/dep/node_modules/target-pkg/index.js', 'src/never.js', 'src/lib/deep/two.js', 'node_modules/target-pkg/extra.js', 'node_modules/dep/thing.web.js']) {
    t.assert.equal(bundle.sources.has(file), false, file)
  }
  // Without the config's turbopack, Node's misses of what it aliases (`canvas` to an empty module too) fail the build.
  writeTree(tmp, { 'next.config.mjs': app['next.config.mjs'] })
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true }), (error) => {
    for (const spec of ['aliased', 'rel-alias', 'cond', '@lib/one', 'fallback', 'canvas']) t.assert.match(error.message, new RegExp(`unresolved import ${RegExp.escape(spec)} from app/page\\.tsx`, 'u'), spec)
    return true
  })
}))

test('next: true reads turbopack\'s resolution as the build\'s defines decide, and refuses what it can\'t read', withTmp(async (t, tmp) => {
  writeTree(tmp, { ...app, ...turbopackConfigured, 'app/page.tsx': "import 'staged'\nexport default function Page() { return null }\n", 'src/beta.js': '', 'src/stable.js': '' })
  const build = (define) => buildBundle({ cwd: tmp, entries: ['next.config.mjs'], typescript: true, next: true, define })
  const config = (resolve) => writeTree(tmp, { 'next.config.mjs': turbopackConfig(resolve) })
  config("process.env.STAGE === 'beta' ? { resolveAlias: { staged: './src/beta.js' } } : { resolveAlias: { staged: './src/stable.js' } }")
  for (const [stage, file] of [['beta', 'src/beta.js'], ['stable', 'src/stable.js']]) {
    // eslint-disable-next-line no-await-in-loop -- one config at a time
    const bundle = await build({ 'process.env.STAGE': stage })
    t.assert.deepStrictEqual(['src/beta.js', 'src/stable.js'].filter((one) => bundle.sources.has(one)), [file], stage)
  }
  await t.assert.rejects(build(), /next\.config\.mjs sets turbopack\.resolveAlias by a test the build's defines don't decide \(at offset \d+\): define what it tests$/u)
  for (const [resolve, message] of [
    ['base', /next\.config\.mjs sets turbopack other than as an object literal without spreads \(at offset \d+\), so its resolveAlias can't be read without running it$/u],
    ['{ ...base }', /next\.config\.mjs sets turbopack other than as an object literal without spreads/u],
    ["{ resolveAlias: { staged: path.join('src', 'beta.js') } }", /next\.config\.mjs sets turbopack\.resolveAlias other than as string literals, `false`, a list of them or an object of them by condition \(at offset \d+\)$/u],
    ["{ resolveExtensions: ['tsx', 'js'] }", /next\.config\.mjs sets turbopack\.resolveExtensions other than as a list of extensions, each with its dot \(at offset \d+\)$/u],
  ]) {
    config(resolve)
    // eslint-disable-next-line no-await-in-loop -- one config at a time
    await t.assert.rejects(build({ 'process.env.STAGE': 'beta' }), message, resolve)
  }
}))
