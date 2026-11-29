import fs from 'node:fs'
import { join } from 'node:path'

// A clone of the tree at `src` under `dst`, for a test to work on a copy of a fixture: each file
// hardlinked to the fixture's (~40ms vs ~780ms for a real cp of popular-npm-modules' 13MB
// node_modules), each symlink made again with the same target.
//
// A hardlink shares its inode with the fixture's file, so a writeFile to a cloned path would also
// rewrite the fixture: a test that changes a cloned file must unlink it first.
//
// Where `dst` is on another filesystem than `src` (a runner whose tmpdir() is not the checkout's
// disk), link() fails with EXDEV, and the file is copied instead.
//
// One entry at a time, with sync calls: issued all at once through fs/promises, popular-npm-modules'
// ~2,600 link()/mkdir()/symlink() calls contend on the threadpool and in the kernel, for 2-4x the
// system CPU in the same wall time -- and its suites copy it once per test, several at a time. The
// copy is still short enough not to hold up a concurrent test's event loop for long.
//
// fs calls go through the module object rather than named imports, so hardlink-copy.test.js can
// stub linkSync().
export const hardlinkCopy = async (src, dst) => copyTree(src, dst)

const copyTree = (src, dst) => {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name)
    const d = join(dst, entry.name)
    if (entry.isDirectory()) copyTree(s, d)
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(s), d)
    else linkOrCopy(s, d)
  }
}

const linkOrCopy = (s, d) => {
  try {
    fs.linkSync(s, d)
  } catch (err) {
    if (err.code !== 'EXDEV') throw err
    fs.copyFileSync(s, d)
  }
}
