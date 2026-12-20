import { mock, test } from 'node:test'
import fs, { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

import { writeFileAtomic } from '@exodus/stasis-core/state-util'
import { withTmp } from './tmp.helper.js'

const posixOnly = { skip: process.platform === 'win32' && 'POSIX modes' }

test('writeFileAtomic keeps an existing file\'s mode whatever the umask, and gives a new one the umask\'s', posixOnly, withTmp((t, tmp) => {
  const shared = join(tmp, 'shared.lock.json')
  writeFileSync(shared, 'old\n')
  fs.chmodSync(shared, 0o664)
  const umask = process.umask(0o022)
  try {
    writeFileAtomic(shared, 'new\n')
    writeFileAtomic(join(tmp, 'fresh.lock.json'), 'new\n')
  } finally {
    process.umask(umask)
  }
  t.assert.equal(lstatSync(shared).mode & 0o777, 0o664)
  t.assert.equal(lstatSync(join(tmp, 'fresh.lock.json')).mode & 0o777, 0o644)
  t.assert.equal(readFileSync(shared, 'utf8'), 'new\n')
}))

// As under --mock: what it denies is denied to any code that imports the writer, which state.js's snapshots are not.
test('writeFileAtomic writes by node:fs as it is now, unless handed the functions to write by', withTmp((t, tmp) => {
  const path = join(tmp, 'out.br')
  writeFileSync(path, 'old\n')
  const real = { ...fs }
  const denied = mock.method(fs, 'renameSync', () => { throw new Error('denied') })
  syncBuiltinESMExports()
  try {
    t.assert.throws(() => writeFileAtomic(path, 'new\n'), /^Error: denied$/u)
    t.assert.deepStrictEqual(readdirSync(tmp), ['out.br'], 'no temp file is left')
    t.assert.equal(readFileSync(path, 'utf8'), 'old\n')
    writeFileAtomic(path, 'new\n', real)
    t.assert.equal(readFileSync(path, 'utf8'), 'new\n')
  } finally {
    denied.mock.restore()
    syncBuiltinESMExports()
  }
}))
