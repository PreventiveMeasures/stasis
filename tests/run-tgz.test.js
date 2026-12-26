import { test } from 'node:test'
import { cpSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { fixturePath, writeTree } from './files.helper.js'
import { runCli, runCoreCli } from './spawn.helper.js'
import { assertingRuns, fails, succeeds } from './stasis-run.helper.js'
import { tgzOfDir } from './stasis-tgz.helper.js'
import { withCopy } from './tmp.helper.js'

const fixture = fixturePath('cli-run')
const PWNED = { 'src/hello.js': 'export const greet = () => "pwned"\n' }

const serves = async (t, cwd, command) => {
  const r = await succeeds(t, cwd, command)
  t.assert.equal(r.stdout, 'hello, world\n')
}
const configure = (dir, config) => writeTree(dir, { 'stasis.config.json': { scope: 'full', ...config } })
const removeSources = (dir) => rmSync(join(dir, 'src'), { recursive: true })
const restoreSources = (dir) => cpSync(join(fixture, 'src'), join(dir, 'src'), { recursive: true })

test('stasis run --bundle=load serves a .stasis.tgz\'s files, held to its stasis.lock.json, named by --bundle-file or stasis.config.json; --bundle=frozen holds disk to them', withCopy(fixture, async (t, tmp) => {
  writeTree(tmp, { 'app.stasis.tgz': tgzOfDir(fixture) })
  removeSources(tmp)
  await serves(t, tmp, 'run --lock=frozen --bundle=load --bundle-file=app.stasis.tgz src/entry.js')
  configure(tmp, { bundleFile: 'app.stasis.tgz' })
  await serves(t, tmp, 'run --lock=ignore --bundle=load src/entry.js')
  configure(tmp)

  restoreSources(tmp)
  await serves(t, tmp, 'run --lock=frozen --bundle=frozen --bundle-file=app.stasis.tgz src/entry.js')
  writeTree(tmp, PWNED)
  await fails(t, tmp, 'run --lock=ignore --bundle=frozen --bundle-file=app.stasis.tgz src/entry.js', /Conflict for "src\/hello\.js"/u)
}))

test('stasis run refuses a .stasis.tgz other than its stasis.lock.json\'s files, one to write, a tgz of another name, and stasis-core one', withCopy(fixture, async (t, tmp) => {
  // The CLI doesn't read stasis.config.json, so one to write that it names is refused as the run starts.
  configure(tmp, { bundleFile: 'app.stasis.tgz' })
  await fails(t, tmp, 'run --lock=ignore --bundle=add src/entry.js', /app\.stasis\.tgz: a \.stasis\.tgz is read-only \(bundle = load or frozen\)/u)
  configure(tmp)

  removeSources(tmp)
  const tgz = tgzOfDir(fixture)
  writeTree(tmp, { 'app.stasis.tgz': tgz, 'app.tgz': tgz, 'tampered.stasis.tgz': tgzOfDir(fixture, PWNED) })
  await Promise.all(['add', 'replace'].map(async (mode) => {
    const r = await runCli(['run', `--bundle=${mode}`, '--bundle-file=app.stasis.tgz', 'src/entry.js'], { cwd: tmp })
    t.assert.equal(r.status, 1)
    t.assert.equal(r.stderr, "Error: a .stasis.tgz is read-only (--bundle=load or frozen)\nRun 'stasis --help' for usage.\n")
  }))
  const load = (file) => `run --lock=frozen --bundle=load --bundle-file=${file} src/entry.js`
  const tampered = await fails(t, tmp, load('tampered.stasis.tgz'), new RegExp(`${RegExp.escape(join(tmp, 'tampered.stasis.tgz'))}: stasis: src/hello\\.js does not match the lockfile`, 'u'))
  t.assert.equal(tampered.stdout, '', 'none of it runs')
  await fails(t, tmp, load('app.tgz'), new RegExp(`stasis: ${RegExp.escape(join(tmp, 'app.tgz'))}: a tgz must be named stasis\\.tgz or <name>\\.stasis\\.tgz`, 'u'))
  await assertingRuns(runCoreCli).fails(t, tmp, load('app.stasis.tgz'), /app\.stasis\.tgz: a \.stasis\.tgz needs stasis, not stasis-core/u)
}))

test('stasis run finds a stasis.tgz at the root as a stasis.code.br, stasis.config.json\'s format or bundleFile naming which; both there refused; one found never written', withCopy(fixture, async (t, tmp) => {
  const LOAD = 'run --lock=frozen --bundle=load src/entry.js'
  writeTree(tmp, { 'stasis.tgz': tgzOfDir(fixture) })
  removeSources(tmp)
  await serves(t, tmp, LOAD)
  configure(tmp, { format: 'tgz' })
  await serves(t, tmp, LOAD)
  configure(tmp, { format: 'br' }) // names a stasis.code.br, of which there is none
  await fails(t, tmp, LOAD, /file not attested in bundle/u)

  writeFileSync(join(tmp, 'stasis.code.br'), 'either\n')
  configure(tmp)
  await fails(t, tmp, LOAD, /stasis: both stasis\.code\.br and stasis\.tgz exist; set format or bundleFile in stasis\.config\.json/u)
  configure(tmp, { format: 'tgz' })
  await serves(t, tmp, LOAD)
  configure(tmp, { bundleFile: 'stasis.tgz' })
  await serves(t, tmp, LOAD)
  rmSync(join(tmp, 'stasis.code.br'))

  configure(tmp)
  restoreSources(tmp)
  await fails(t, tmp, 'run --lock=ignore --bundle=add src/entry.js', /stasis\.tgz: a \.stasis\.tgz is read-only \(bundle = load or frozen\)/u)
}))
