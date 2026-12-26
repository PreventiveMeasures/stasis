// What --fs does with a file of a bundler plugin's sidecar, through the genuine fs hooks (fs.test.js has the State methods
// behind it):
//   - CAPTURE: a read of a file a write-mode sidecar attests (the bundler's module graph) isn't recorded into main again;
//   - LOAD: a file main doesn't carry is served from a load-mode sidecar's bundle, not from disk, to the existence and
//     realpath probes as to the reads: @babel/core checks for its config before it require()s it.
import { test } from 'node:test'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { hooks, withHooks } from './fs-hooks.helper.js'
import { capturing, fileURL, loading } from './fs-state.helper.js'

const LIB = 'export const x = 1\n'
const HELPER = 'export const y = 2\n'
const { F_OK } = fs.constants

for (const [form, read] of [
  ['readFileSync', (path) => fs.readFileSync(path)],
  ['promises.readFile', (path) => fs.promises.readFile(path)],
  ['callback readFile', (path) => promisify(fs.readFile)(path)],
]) {
  test(`capture: --fs skips recording sidecar-attested reads into main, records others (${form})`, withHooks({ 'src/lib.js': LIB, 'src/helper.js': HELPER }, async (t, dir) => {
    const main = capturing(dir, { bundleFile: 'main.br' })
    const sidecar = capturing(dir, { parent: main, bundleFile: 'sidecar.br' })
    sidecar.addFile(fileURL(dir, 'src/lib.js'), { source: LIB, isEntry: true })

    hooks.state = main
    t.assert.deepStrictEqual(await read(join(dir, 'src/lib.js')), Buffer.from(LIB))
    t.assert.deepStrictEqual(await read(join(dir, 'src/helper.js')), Buffer.from(HELPER))
    t.assert.equal(main.getFsStat(fileURL(dir, 'src/lib.js')), undefined, 'sidecar-attested read must not be recorded into main')
    t.assert.equal(main.getFsStat(fileURL(dir, 'src/helper.js')), 'file', 'a non-graph read must be recorded into main')
    t.assert.equal(hooks.aborted, null, 'no capture conflict should be raised')
  }))
}

test('load: --fs serves a load-mode sidecar\'s graph file through the real fs hooks (#readSidecars)', withHooks({ 'src/lib.js': LIB, 'src/helper.js': HELPER }, async (t, dir) => {
  const lib = join(dir, 'src/lib.js')
  const parent = capturing(dir, { bundleFile: 'main.br' })
  const sidecar = capturing(dir, { parent, bundleFile: 'sidecar.br' })
  sidecar.addFile(fileURL(dir, 'src/lib.js'), { source: LIB, isEntry: true })
  parent.addFsFile(fileURL(dir, 'src/helper.js'), Buffer.from(HELPER)) // for main to have code
  sidecar.write()
  parent.write()
  fs.rmSync(lib) // so only the sidecar's bundle can answer for it: from disk, each of these would be ENOENT

  const loadParent = loading(dir, { bundleFile: 'main.br' })
  const loadSidecar = loading(dir, { parent: loadParent, bundleFile: 'sidecar.br' })
  t.assert.deepStrictEqual(loadSidecar.getFsFile(fileURL(dir, 'src/lib.js')), Buffer.from(LIB))

  hooks.state = loadParent
  t.assert.deepStrictEqual(fs.readFileSync(lib), Buffer.from(LIB))
  t.assert.deepStrictEqual(await fs.promises.readFile(lib), Buffer.from(LIB))
  t.assert.equal(fs.existsSync(lib), true)
  t.assert.equal(fs.realpathSync(lib), lib)
  t.assert.equal(await fs.promises.realpath(lib), lib)
  t.assert.equal(await promisify(fs.realpath)(lib), lib)
  t.assert.doesNotThrow(() => fs.accessSync(lib, F_OK))
  await t.assert.doesNotReject(fs.promises.access(lib, F_OK))
  await t.assert.doesNotReject(promisify(fs.access)(lib, F_OK))
  t.assert.equal(hooks.aborted, null, 'serving must not raise')
}))
