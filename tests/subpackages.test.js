import { test } from 'node:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { State } from '@exodus/stasis-core/state'
import { collectComponents } from '../stasis/src/sbom.js'
import { bundleBothWays } from './bundle-both-ways.helper.js'
import { readBundle } from './files.helper.js'
import { withTree } from './tmp.helper.js'

// @hookform/resolvers's subpath entry points each have a package.json of their own (as microbundle lays
// them out), named in the package's namespace for their directory (`@hookform/resolvers/zod` at zod/)
// with a placeholder version (1.0.0). They are the package's: its files, under its identity, and a bundle
// lists those reached as `subpackages` on its record, metadata a lockfile never holds.

const PKG = 'node_modules/@hookform/resolvers'
const STORE = 'node_modules/.pnpm/@hookform+resolvers@5.9.1/node_modules/@hookform/resolvers'
const ZOD = { name: '@hookform/resolvers/zod', version: '1.0.0' }
const EMPTY = 'module.exports = {}\n'

// An app requiring @hookform/resolvers/zod, of its two subpackages, installed at `dir`.
const projectAt = (dir) => ({
  'package.json': { name: 'app', version: '1.0.0' },
  'index.js': "require('@hookform/resolvers/zod')\n",
  [`${dir}/package.json`]: { name: '@hookform/resolvers', version: '5.9.1' },
  [`${dir}/zod/package.json`]: { ...ZOD, private: true, main: 'dist/zod.js' },
  [`${dir}/zod/dist/zod.js`]: EMPTY,
  [`${dir}/arktype/package.json`]: { name: '@hookform/resolvers/arktype', version: '2.0.0', private: true, main: 'dist/arktype.js' },
  [`${dir}/arktype/dist/arktype.js`]: EMPTY,
})

test('stasis bundle takes a subpackage as its package\'s and lists those it reaches, through a State and through the field resolver', withTree(projectAt(PKG), async (t, tmp) => {
  for (const { label, modules, locked } of await bundleBothWays(tmp, ['main'])) {
    t.assert.deepStrictEqual(modules, {
      [PKG]: { name: '@hookform/resolvers', version: '5.9.1', ecosystem: 'npm', subpackages: { zod: ZOD }, files: { 'zod/dist/zod.js': EMPTY } },
    }, label)
    t.assert.equal(locked[PKG].subpackages, undefined, `${label}: lockfile`)
  }
  // The package's own code: no component of its own in an SBOM.
  t.assert.deepStrictEqual(collectComponents([readBundle(join(tmp, 'state.br'))]).map((c) => c.name), ['@hookform/resolvers', 'app'])
}))

test('stasis bundle finds a subpackage past a `{"type":"commonjs"}` marker below its package.json, through a State and through the field resolver', withTree({
  ...projectAt(PKG),
  [`${PKG}/yup/package.json`]: { name: '@hookform/resolvers/yup', version: '1.0.0', private: true, main: 'dist/cjs/yup.js' },
  [`${PKG}/yup/dist/cjs/package.json`]: { type: 'commonjs' },
  [`${PKG}/yup/dist/cjs/yup.js`]: EMPTY,
  'index.js': "require('@hookform/resolvers/zod')\nrequire('@hookform/resolvers/yup')\n",
}, async (t, tmp) => {
  for (const { label, modules } of await bundleBothWays(tmp, ['main'])) {
    t.assert.deepStrictEqual(modules[PKG].subpackages, { yup: { name: '@hookform/resolvers/yup', version: '1.0.0' }, zod: ZOD }, label)
  }
}))

test('a symlinked install finds a subpackage by the file\'s own path, not the real one findPackageJSON resolves', withTree({
  // As pnpm lays one out: the package in its store, linked into node_modules.
  ...projectAt(STORE),
  [PKG]: { symlink: join('..', '.pnpm', '@hookform+resolvers@5.9.1', 'node_modules', '@hookform', 'resolvers') },
}, async (t, tmp) => {
  for (const { label, modules } of await bundleBothWays(tmp, ['main'])) {
    t.assert.deepStrictEqual(Object.values(modules).map((record) => record.subpackages), [{ zod: ZOD }], label)
  }
  // Captured through the link, the package's package.json is under it while findPackageJSON resolves the
  // subpackage's to the store.
  const state = new State(tmp, { scope: 'full', bundle: 'replace', lock: 'replace' })
  state.addFile(pathToFileURL(join(tmp, PKG, 'zod/dist/zod.js')).href, { format: 'commonjs' })
  t.assert.deepStrictEqual({ ...state.modules.get(PKG).subpackages }, { zod: ZOD })
}))
