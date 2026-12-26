import { test } from 'node:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { diskHost } from '@exodus/stasis-core/host'
import { State } from '@exodus/stasis-core/state'
import { createVfsHost } from '../stasis/src/vfs-bundle.js'
import { bundleBothWays } from './bundle-both-ways.helper.js'
import { readBundleJson, readJson } from './files.helper.js'
import { withTree } from './tmp.helper.js'
import { vfsOf } from './vfs.helper.js'

// @phosphor-icons/webcomponents 2.1.5 ships the lit it was built against as its own files, under
// dist/node_modules/.pnpm/<dep>/node_modules/<dep>/, with no package.json there. They are its files: Node
// reads no package.json for them (its walk ends at a node_modules dir), so neither the package's `type`.

const PKG = 'node_modules/@phosphor-icons/webcomponents'
const LIT_ELEMENT = 'dist/node_modules/.pnpm/lit-element@4.0.6/node_modules/lit-element/lit-element.mjs'
const REACTIVE = 'dist/node_modules/.pnpm/@lit_reactive-element@2.0.4/node_modules/@lit/reactive-element/reactive-element.mjs'

const PROJECT = {
  'package.json': { name: 'app', version: '1.0.0', type: 'module' },
  'index.js': "import '@phosphor-icons/webcomponents'\n",
  [`${PKG}/package.json`]: { name: '@phosphor-icons/webcomponents', version: '2.1.5', type: 'module', exports: { '.': { import: './dist/index.mjs' } } },
  [`${PKG}/dist/index.mjs`]: `import './${LIT_ELEMENT.slice('dist/'.length)}'\n`,
  [`${PKG}/${LIT_ELEMENT}`]: "import '../../../@lit_reactive-element@2.0.4/node_modules/@lit/reactive-element/reactive-element.mjs'\n",
  [`${PKG}/${REACTIVE}`]: 'export const x = 1\n',
}

const newState = (tmp) => new State(tmp, { scope: 'full', bundle: 'replace', lock: 'replace' })
const add = (state, tmp, file, format) => state.addFile(pathToFileURL(join(tmp, file)).href, { format })

test('findPackageJSON answers a file Node reads no package.json for with none, on disk as in a Vfs', withTree(PROJECT, (t, tmp) => {
  for (const [host, root] of [[diskHost, tmp], [createVfsHost(vfsOf(PROJECT)), '/']]) {
    // node:module's findPackageJSON answers this with the file itself.
    t.assert.equal(host.findPackageJSON(join(root, PKG, LIT_ELEMENT)), undefined)
    t.assert.equal(host.findPackageJSON(join(root, PKG, 'dist/index.mjs')), join(root, PKG, 'package.json'))
  }
}))

test('stasis bundle holds a package\'s files under a node_modules dir with no package.json as its own, through a State and through the field resolver', withTree(PROJECT, async (t, tmp) => {
  for (const { label, modules } of await bundleBothWays(tmp, ['module'])) {
    t.assert.deepStrictEqual(Object.keys(modules), [PKG], label)
    t.assert.equal(modules[PKG].version, '2.1.5', label)
    t.assert.deepStrictEqual(Object.keys(modules[PKG].files).toSorted(), [REACTIVE, LIT_ELEMENT, 'dist/index.mjs'].toSorted(), label)
  }
}))

const CJS = 'dist/node_modules/.pnpm/dep@1.0.0/node_modules/dep/index.js'
test('State records a file under a node_modules dir with no package.json as its enclosing package\'s, past that package\'s `type`', withTree({
  ...PROJECT,
  [`${PKG}/${CJS}`]: 'module.exports = 1\n',
}, (t, tmp) => {
  const state = newState(tmp)
  add(state, tmp, `${PKG}/${LIT_ELEMENT}`, 'module')
  // `"type": "module"` above the node_modules dir isn't Node's for it: commonjs, not a format flip.
  add(state, tmp, `${PKG}/${CJS}`, 'commonjs')
  state.write()
  const { modules } = readBundleJson(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(Object.keys(modules), [PKG])
  t.assert.deepStrictEqual(Object.keys(modules[PKG].files).toSorted(), [CJS, LIT_ELEMENT])
  t.assert.equal(readJson(join(tmp, 'stasis.lock.json')).modules[PKG].version, '2.1.5')
}))

test('State refuses a node_modules file no package around it has a package.json for, never the project\'s', withTree({
  'package.json': { name: 'app', version: '1.0.0' },
  'node_modules/dep/index.js': 'module.exports = 1\n',
  // A `type` marker Node reads for it, short of any name: walked past, the file would be the project's.
  'node_modules/dep/sub/package.json': { type: 'commonjs' },
  'node_modules/dep/sub/a.js': 'module.exports = 1\n',
}, (t, tmp) => {
  const state = newState(tmp)
  for (const file of ['node_modules/dep/index.js', 'node_modules/dep/sub/a.js']) {
    t.assert.throws(() => add(state, tmp, file, 'commonjs'),
      { message: `No package.json for ${file}: neither node_modules/dep nor a node_modules package around it has one` })
  }
}))
