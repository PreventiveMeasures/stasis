import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

import { diskHost } from '@exodus/stasis-core/host'
import { State } from '@exodus/stasis-core/state'
import { Vfs, createVfsHost } from '../stasis/src/vfs-bundle.js'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { withTmp } from './tmp.helper.js'

// @phosphor-icons/webcomponents 2.1.5 ships the lit it was built against as its own files, under
// dist/node_modules/.pnpm/<dep>/node_modules/<dep>/, with no package.json there. They are its files: Node
// reads no package.json for them (its walk ends at a node_modules dir), so neither the package's `type`.

const write = (file, text) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const readBundle = (file) => JSON.parse(brotliDecompressSync(readFileSync(file)).toString('utf8'))

const PKG = 'node_modules/@phosphor-icons/webcomponents'
const LIT_ELEMENT = 'dist/node_modules/.pnpm/lit-element@4.0.6/node_modules/lit-element/lit-element.mjs'
const REACTIVE = 'dist/node_modules/.pnpm/@lit_reactive-element@2.0.4/node_modules/@lit/reactive-element/reactive-element.mjs'

function writeProject(dir) {
  write(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', type: 'module' }))
  write(join(dir, 'index.js'), "import '@phosphor-icons/webcomponents'\n")
  write(join(dir, PKG, 'package.json'), JSON.stringify({ name: '@phosphor-icons/webcomponents', version: '2.1.5', type: 'module', exports: { '.': { import: './dist/index.mjs' } } }))
  write(join(dir, PKG, 'dist/index.mjs'), `import './${LIT_ELEMENT.slice('dist/'.length)}'\n`)
  write(join(dir, PKG, LIT_ELEMENT), `import '../../../@lit_reactive-element@2.0.4/node_modules/@lit/reactive-element/reactive-element.mjs'\n`)
  write(join(dir, PKG, REACTIVE), 'export const x = 1\n')
}

test('findPackageJSON answers a file Node reads no package.json for with none, on disk as in a Vfs', withTmp((t, tmp) => {
  writeProject(tmp)
  // node:module's findPackageJSON answers this with the file itself.
  t.assert.equal(diskHost.findPackageJSON(join(tmp, PKG, LIT_ELEMENT)), undefined)
  t.assert.equal(diskHost.findPackageJSON(join(tmp, PKG, 'dist/index.mjs')), join(tmp, PKG, 'package.json'))
  const vfs = new Vfs()
  for (const file of ['package.json', `${PKG}/package.json`, `${PKG}/dist/index.mjs`, `${PKG}/${LIT_ELEMENT}`]) {
    vfs.mkdir(dirname(`/${file}`), { recursive: true })
    vfs.writeFile(`/${file}`, readFileSync(join(tmp, file)))
  }
  const host = createVfsHost(vfs)
  t.assert.equal(host.findPackageJSON(`/${PKG}/${LIT_ELEMENT}`), undefined)
  t.assert.equal(host.findPackageJSON(`/${PKG}/dist/index.mjs`), `/${PKG}/package.json`)
}))

test('stasis bundle holds a package\'s files under a node_modules dir with no package.json as its own, through a State and through the field resolver', withTmp(async (t, tmp) => {
  writeProject(tmp)
  const labels = ['state', 'resolver']
  await Promise.all([{}, { mainFields: ['module'] }].map((options, i) =>
    bundleCommand({ cwd: tmp, entries: ['index.js'], output: `${labels[i]}.br`, lockfile: `${labels[i]}.lock.json`, ...options })))
  for (const label of labels) {
    const { modules } = readBundle(join(tmp, `${label}.br`))
    t.assert.deepStrictEqual(Object.keys(modules), [PKG], label)
    t.assert.equal(modules[PKG].version, '2.1.5', label)
    t.assert.deepStrictEqual(Object.keys(modules[PKG].files).toSorted(), [REACTIVE, LIT_ELEMENT, 'dist/index.mjs'].toSorted(), label)
  }
}))

test('State records a file under a node_modules dir with no package.json as its enclosing package\'s, past that package\'s `type`', withTmp((t, tmp) => {
  writeProject(tmp)
  const cjs = 'dist/node_modules/.pnpm/dep@1.0.0/node_modules/dep/index.js'
  write(join(tmp, PKG, cjs), 'module.exports = 1\n')
  const state = new State(tmp, { scope: 'full', bundle: 'replace', lock: 'replace' })
  state.addFile(pathToFileURL(join(tmp, PKG, LIT_ELEMENT)).href, { format: 'module' })
  // `"type": "module"` above the node_modules dir isn't Node's for it: commonjs, not a format flip.
  state.addFile(pathToFileURL(join(tmp, PKG, cjs)).href, { format: 'commonjs' })
  state.write()
  const { modules } = readBundle(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(Object.keys(modules), [PKG])
  t.assert.deepStrictEqual(Object.keys(modules[PKG].files).toSorted(), [cjs, LIT_ELEMENT])
  t.assert.equal(JSON.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).modules[PKG].version, '2.1.5')
}))

test('State refuses a node_modules file no package around it has a package.json for, never the project\'s', withTmp((t, tmp) => {
  write(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }))
  write(join(tmp, 'node_modules/dep/index.js'), 'module.exports = 1\n')
  // A `type` marker Node reads for it, short of any name: walked past, the file would be the project's.
  write(join(tmp, 'node_modules/dep/sub/package.json'), '{"type":"commonjs"}')
  write(join(tmp, 'node_modules/dep/sub/a.js'), 'module.exports = 1\n')
  const state = new State(tmp, { scope: 'full', bundle: 'replace', lock: 'replace' })
  for (const file of ['node_modules/dep/index.js', 'node_modules/dep/sub/a.js']) {
    t.assert.throws(() => state.addFile(pathToFileURL(join(tmp, file)).href, { format: 'commonjs' }),
      { message: `No package.json for ${file}: neither node_modules/dep nor a node_modules package around it has one` })
  }
}))
