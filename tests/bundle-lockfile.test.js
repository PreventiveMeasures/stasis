import { test } from 'node:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeTree } from './files.helper.js'
import { runCliSync, runCoreCliSync } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

// No bundle carries a stasis.lock.json, or a <name>.stasis.lock.json: what refuses it, and why, is in
// bundle-forbidden-names.test.js, and here that every producer does.

// A project whose entries reach `lock`, its stasis.lock.json or a copy of it (src/read.js reads it, src/import.js
// imports it), recorded by a run of src/plain.js. -> its text
const lockReadingProject = (dir, lock) => {
  writeTree(dir, {
    'package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'src/read.js': `import { readFileSync } from 'node:fs'\nreadFileSync(new URL('../${lock}', import.meta.url))\n`,
    'src/import.js': `import lock from '../${lock}' with { type: 'json' }\nexport default lock\n`,
    'src/plain.js': 'export default 1\n',
  })
  const { status, stderr } = runCliSync(['run', '--lock=add', 'src/plain.js'], { cwd: dir })
  if (status !== 0) throw new Error(`fixture lockfile: ${stderr}`)
  const text = readFileSync(join(dir, 'stasis.lock.json'), 'utf8')
  writeFileSync(join(dir, lock), text)
  return text
}

for (const lock of ['stasis.lock.json', 'app.stasis.lock.json']) {
  test(`no producer ships ${lock}: run, bundle and add all refuse, writing nothing`, withTmp((t, tmp) => {
    const lockText = lockReadingProject(tmp, lock)
    const bundle = lock.replace(/lock\.json$/u, 'code.br')
    const refusal = new RegExp(`bundle: ${lock.replaceAll('.', '\\.')} is a file no bundle may carry`)
    const refused = (run, args, env) => {
      const r = run(args, { cwd: tmp, env })
      const what = args.join(' ')
      t.assert.notEqual(r.status, 0, `${what} must fail`)
      t.assert.match(r.stderr, refusal, what)
      for (const file of ['stasis.code.br', bundle, 'resources.br']) t.assert.ok(!existsSync(join(tmp, file)), `${what} must write no ${file}`)
      for (const file of ['stasis.lock.json', lock]) t.assert.equal(readFileSync(join(tmp, file), 'utf8'), lockText, `${what} must leave ${file} alone`)
    }
    refused(runCliSync, ['run', '--lock=ignore', '--bundle=add', '--fs=sync', 'src/read.js'])
    refused(runCliSync, ['run', '--lock=ignore', '--bundle=add', 'src/import.js'])
    // A run writing the lockfile as well serializes the bundle before writing either, so it changes neither.
    refused(runCliSync, ['run', '--lock=add', '--bundle=add', 'src/import.js'])
    refused(runCoreCliSync, ['run', '--lock=add', '--bundle=add', 'src/import.js'])
    refused(runCliSync, ['run', '--lock=add', '--bundle=add', '--resources-bundle-file=resources.br', 'src/import.js'])
    // In add, past the frozen hold a stasis.lock.json there has by default, which attests src/plain.js alone.
    const env = { EXODUS_STASIS_LOCK: 'add' }
    refused(runCliSync, ['bundle', `--output=${bundle}`, 'src/import.js'], env)
    refused(runCliSync, ['bundle', `--lockfile=${lock}`, '--add', `--output=${bundle}`, 'src/import.js'], env)
    // Writing no bundle, it serializes the one the lockfile is of all the same, so is refused where it would be.
    refused(runCliSync, ['bundle', `--lockfile=${lock}`, '--lockfile-only', 'src/import.js'], env)
    writeFileSync(join(tmp, 'stasis.config.json'), '{}\n')
    refused(runCoreCliSync, ['add', lock])
  }))
}
