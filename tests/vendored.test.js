import { test } from 'node:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { Bundle } from '@exodus/stasis-core/bundle'
import { groupModules } from '@exodus/stasis-core/util'
import { State } from '@exodus/stasis-core/state'
import { bundleBothWays } from './bundle-both-ways.helper.js'
import { readBundleJson } from './files.helper.js'
import { withTree } from './tmp.helper.js'

// Next.js compiles ~140 dependencies into dist/compiled/<dir>, each beside a trimmed package.json of its
// own, which names it rather than next. They are next's files, and a bundle lists the vendored packages
// among them it carries a file of: `vendored`, on next's record, metadata its lockfile holds too, unattested.

const NEXT = 'node_modules/next'
const UA = { name: 'ua-parser-js' }
const REACT_IS = { name: 'react-is', version: '19.3.0-canary-278794d7-20261002' }
const UA_ALONE = { 'dist/compiled/ua-parser-js': UA }
const REACT_IS_ALONE = { 'dist/compiled/react-is': REACT_IS }
const BOTH = { ...REACT_IS_ALONE, ...UA_ALONE }

// An app requiring two packages next vendors, of the three there.
const compiled = (pkg) => ({
  [`${NEXT}/dist/compiled/${pkg.name}/package.json`]: { ...pkg, main: 'index.js', license: 'MIT' },
  [`${NEXT}/dist/compiled/${pkg.name}/index.js`]: 'module.exports = {}\n',
})
const PROJECT = {
  'package.json': { name: 'app', version: '1.0.0' },
  'index.js': "require('next/dist/compiled/ua-parser-js')\nrequire('next/dist/compiled/react-is')\n",
  [`${NEXT}/package.json`]: { name: 'next', version: '16.4.0' },
  ...compiled(UA),
  ...compiled(REACT_IS),
  ...compiled({ name: 'unreached', version: '1.0.0' }),
}

test('stasis bundle bundles the packages next vendors that it reaches, listing those, and only those, as vendored, through a State and through the field resolver', withTree(PROJECT, async (t, tmp) => {
  for (const { label, modules, locked } of await bundleBothWays(tmp, ['main'])) {
    // react-is's package.json has a version too: still next's, never a bucket of its own.
    t.assert.deepStrictEqual(Object.keys(modules), [NEXT], label)
    t.assert.ok(modules[NEXT].files['dist/compiled/ua-parser-js/index.js'], label)
    t.assert.deepStrictEqual(modules[NEXT].vendored, BOTH, `${label}: bundle`)
    // So a lockfile alone can be audited for them.
    t.assert.deepStrictEqual(locked[NEXT].vendored, BOTH, `${label}: lockfile`)
  }
}))

test('State keeps the vendored packages a bundle it adds to lists, and adds those it reaches', withTree(PROJECT, (t, tmp) => {
  const capture = (mode, name) => {
    const state = new State(tmp, { scope: 'full', bundle: mode, lock: mode })
    state.addFile(pathToFileURL(join(tmp, 'index.js')).href, { format: 'commonjs', isEntry: true })
    state.addFile(pathToFileURL(join(tmp, NEXT, 'dist/compiled', name, 'index.js')).href, { format: 'commonjs' })
    state.write()
    return readBundleJson(join(tmp, 'stasis.code.br')).modules[NEXT].vendored
  }
  t.assert.deepStrictEqual(capture('replace', 'ua-parser-js'), UA_ALONE)
  t.assert.deepStrictEqual(capture('add', 'react-is'), BOTH)
}))

test('merging bundles takes the union of their vendored packages, the existing side naming a directory both list', (t) => {
  const bundleOf = (vendored) => new Bundle({
    config: { scope: 'node_modules' },
    modules: new Map([[NEXT, {
      name: 'next', version: '16.4.0', ecosystem: 'npm', vendored,
      files: Object.fromEntries(Object.keys(vendored).map((dir) => [`${dir}/index.js`, 'module.exports = {}\n'])),
    }]]),
  })
  const merged = (a, b) => JSON.parse(bundleOf(a).merge(bundleOf(b)).serialize()).modules[NEXT].vendored
  t.assert.deepStrictEqual(merged(UA_ALONE, REACT_IS_ALONE), BOTH)
  t.assert.deepStrictEqual(merged(UA_ALONE, { 'dist/compiled/ua-parser-js': { name: 'other' } }), UA_ALONE, "metadata: the existing side's, no mismatch")
})

test('groupModules writes the metadata fields named, every one by default', (t) => {
  const record = {
    name: 'next', version: '16.4.0', ecosystem: 'npm', repo: { github: 'vercel/next.js' },
    vendored: UA_ALONE, subpackages: { sub: { name: 'next/sub' } },
    files: { 'dist/compiled/ua-parser-js/index.js': '', 'sub/index.js': '' },
  }
  const keys = (metadata) => Object.keys(groupModules(new Map([[NEXT, record]]), { metadata, what: 'test' }).modules[NEXT])
  const all = ['name', 'version', 'ecosystem', 'repo', 'vendored', 'subpackages', 'files']
  t.assert.deepStrictEqual(keys(undefined), all)
  t.assert.deepStrictEqual(keys(['directory', 'integrity', 'patch', 'repo', 'vendored', 'subpackages']), all)
  t.assert.deepStrictEqual(keys([]), ['name', 'version', 'ecosystem', 'files'])
  t.assert.deepStrictEqual(keys(['vendored']), ['name', 'version', 'ecosystem', 'vendored', 'files'], 'as a lockfile writes it')
})
