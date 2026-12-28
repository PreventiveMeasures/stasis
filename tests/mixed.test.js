import { test } from 'node:test'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { fixturePath, readBundleJson, readJson, writeJson, writeTree } from './files.helper.js'
import { fails, succeeds } from './stasis-run.helper.js'
import { withCopy } from './tmp.helper.js'

// An ESM entry that imports both an ESM and a CJS package.
const fixture = fixturePath('cli-run-mixed')
const expectedOut = 'hello from esm, esm\nhello from cjs, cjs\n'

// Points fake-esm-pkg's main at the other package's file. package.json is not attested and that file is, so every byte
// that loads still matches: only the check of what the specifier resolves to can tell.
const redirectDependency = (dir) => {
  const file = join(dir, 'node_modules', 'fake-esm-pkg', 'package.json')
  writeJson(file, { ...readJson(file), main: '../fake-cjs-pkg/index.js' })
}

test('run --lock=add --bundle=add records the ESM and CJS packages side by side, and --bundle=load executes them', withCopy(fixture, async (t, tmp) => {
  const lockPath = join(tmp, 'stasis.lock.json')
  const before = readFileSync(lockPath, 'utf8')
  const save = await succeeds(t, tmp, 'run --lock=add --bundle=add --bundle-file=snapshot.br src/entry.js')
  t.assert.equal(save.stdout, expectedOut)
  t.assert.equal(readFileSync(lockPath, 'utf8'), before)
  const { entries, modules } = JSON.parse(before)
  t.assert.deepStrictEqual(entries, ['src/entry.js'])
  t.assert.deepStrictEqual(Object.keys(modules), ['node_modules/fake-cjs-pkg', 'node_modules/fake-esm-pkg'])
  t.assert.deepStrictEqual(readBundleJson(join(tmp, 'snapshot.br')).formats, {
    'src/entry.js': 'module',
    'node_modules/fake-esm-pkg/index.js': 'module',
    'node_modules/fake-cjs-pkg/index.js': 'commonjs',
  })

  const load = await succeeds(t, tmp, 'run --lock=frozen --bundle=load --bundle-file=snapshot.br src/entry.js')
  t.assert.equal(load.stdout, expectedOut)
}))

test('run --lock=frozen replays the mixed program from the committed lockfile', async (t) => {
  const r = await succeeds(t, fixture, 'run --lock=frozen src/entry.js')
  t.assert.equal(r.stdout, expectedOut)
})

test('run --lock=frozen rejects a dependency resolution redirected on disk to another attested file', withCopy(fixture, async (t, tmp) => {
  redirectDependency(tmp)
  const r = await fails(t, tmp, 'run --lock=frozen src/entry.js', /observed resolution .* mismatches the lockfile/)
  t.assert.equal(r.stdout, '', 'no module code may execute when a resolution is rejected')
}))

test('run --bundle=frozen rejects a dependency resolution redirected on disk to another attested file', withCopy(fixture, async (t, tmp) => {
  rmSync(join(tmp, 'stasis.lock.json'))
  const save = await succeeds(t, tmp, 'run --lock=none --bundle=add --bundle-file=snapshot.br src/entry.js')
  t.assert.equal(save.stdout, expectedOut)
  redirectDependency(tmp)
  const r = await fails(t, tmp, 'run --lock=none --bundle=frozen --bundle-file=snapshot.br src/entry.js', /observed resolution .* mismatches the frozen bundle/)
  t.assert.equal(r.stdout, '', 'no module code may execute when a resolution is rejected')
}))

test('run --lock=add --bundle=frozen persists nothing, and fails, when a swallowed resolution redirect would poison the lockfile', withCopy(fixture, async (t, tmp) => {
  // A later lock=frozen run would trust the redirected edge. cli.test.js has the same of changed bytes.
  rmSync(join(tmp, 'stasis.lock.json'))
  writeTree(tmp, { 'src/entry.js': "try { await import('fake-esm-pkg') } catch {}\nconsole.log('survived')\n" })
  await succeeds(t, tmp, 'run --lock=none --bundle=add --bundle-file=snapshot.br src/entry.js')
  redirectDependency(tmp)
  const r = await fails(t, tmp, 'run --lock=add --bundle=frozen --bundle-file=snapshot.br src/entry.js', /\[stasis\] capture aborted/)
  t.assert.match(r.stdout, /survived/)
  t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')), 'a swallowed resolution-redirect rejection must not persist a poisoned lockfile')
}))
