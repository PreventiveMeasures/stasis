import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { writeTree } from './files.helper.js'

// A test body `fn(t, dir)` run in a fresh temporary directory `dir`, removed once the body settles.
export const withTmp = (fn) => async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stasis-test-'))
  try {
    return await fn(t, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The same, in a copy of the directory `fixture`.
export const withCopy = (fixture, fn) => withTmp((t, dir) => {
  cpSync(fixture, dir, { recursive: true })
  return fn(t, dir)
})

// The same, in a directory of `files`, as writeTree() takes them.
export const withTree = (files, fn) => withTmp((t, dir) => {
  writeTree(dir, files)
  return fn(t, dir)
})
