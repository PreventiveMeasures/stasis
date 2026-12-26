import { mkdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'

// `files` as writeTree() takes them, `{ symlink }` a link to that target, written under `dir`.
export const layTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    if (content?.symlink === undefined) {
      writeTree(dir, { [rel]: content })
      continue
    }
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    symlinkSync(content.symlink, join(dir, rel))
  }
}

// A test body `fn(t, dir)` run in a fresh temporary directory `dir` holding `files`, removed once the body settles.
export const withTree = (files, fn) => withTmp((t, dir) => {
  layTree(dir, files)
  return fn(t, dir)
})
