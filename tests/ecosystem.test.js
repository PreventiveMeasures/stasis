import { test } from 'node:test'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'

// `ecosystem` records which package ecosystem a dependency came from: `npm` for node_modules packages, whatever the
// bundle's language, and `composer` for Composer's vendor packages. The workspace's own "." bucket never carries one.

for (const [what, Artifact, { dir = 'node_modules/dep', ecosystem = 'npm', section = 'modules', file = 'index.js', content = 'sha512-aaa', format } = {}] of [
  ['a Lockfile', Lockfile],
  // Not under node_modules, so among the sources.
  ['a Lockfile of a Composer vendor package', Lockfile, { dir: 'vendor/acme/lib', ecosystem: 'composer', section: 'sources' }],
  ['a Bundle', Bundle],
  ['a Bundle of resources', Bundle, { file: 'a.bin', content: 'AAA=', format: 'resource:base64' }],
]) {
  test(`${what} writes a dependency's \`ecosystem\` next to its name and version, omits it for the workspace, and round-trips it`, (t) => {
    const text = new Artifact({
      modules: new Map([
        ['.', { name: 'app', version: '1.0.0', files: { [file]: content } }],
        [dir, { name: 'dep', version: '2.0.0', ecosystem, files: { [file]: content } }],
      ]),
      imports: new Map(),
      formats: new Map(format && [[file, format], [`${dir}/${file}`, format]]),
    }).serialize()

    const json = JSON.parse(text)
    t.assert.deepStrictEqual(Object.keys(json[section][dir]), ['name', 'version', 'ecosystem', 'files'])
    t.assert.equal(json[section][dir].ecosystem, ecosystem)
    t.assert.deepStrictEqual(Object.keys(json.sources['.']), ['name', 'version', 'files'])

    const { modules } = Artifact.parse(text)
    t.assert.equal(modules.get(dir).ecosystem, ecosystem)
    t.assert.equal(modules.get('.').ecosystem, undefined)
  })
}

for (const [what, Artifact, version] of [['lockfile', Lockfile, 0], ['bundle', Bundle, 1]]) {
  test(`a ${what} predating \`ecosystem\` parses, and serializes without it; one that is no string is rejected`, (t) => {
    const textOf = (ecosystem) => JSON.stringify({
      version,
      config: { scope: 'node_modules' },
      modules: { 'node_modules/dep': { name: 'dep', version: '1.0.0', ecosystem, files: { 'index.js': 'sha512-x' } } },
      imports: {},
      formats: {},
    })
    const parsed = Artifact.parse(textOf(undefined))
    t.assert.equal(parsed.modules.get('node_modules/dep').ecosystem, undefined)
    t.assert.ok(!parsed.serialize().includes('ecosystem'))
    t.assert.throws(() => Artifact.parse(textOf(123)))
  })
}
