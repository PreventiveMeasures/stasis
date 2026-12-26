// A name beginning with two dots (`..cache`) is an ordinary in-root path, not a parent-directory
// escape: the `stasis` package's containment checks share stasis-core's segment-aware
// relativeEscapes. Each test below drives one of the package's own checks with such a name next to
// a genuine escape.
import { test } from 'node:test'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'

import { buildBundle } from '@exodus/stasis/cmd/bundle'
import { suggestedEntries } from '@exodus/stasis/vfs-bundle'

import { extractPhpImports, resolvePhpDir, resolvePhpImport } from '../stasis/src/loaders/php.js'
import { withinRealDir } from '../stasis/src/loaders/rust.js'
import { scan } from '../stasis/src/scan.js'
import { writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'
import { vfsOf } from './vfs.helper.js'
import { captureWarnings } from './warnings.helper.js'

const withProject = (files, fn) => withTmp((t, tmp) => {
  const dir = realpathSync(tmp)
  writeTree(dir, files)
  return fn(t, dir)
})

const PKG = { name: 'proj', version: '1.0.0' }

test('withinRealDir (loaders/rust.js) accepts a `..`-prefixed subdirectory of the package', withProject({ 'vendor/..crate/lib.rs': '', 'other/x.rs': '' }, (t, dir) => {
  t.assert.equal(withinRealDir(dir, 'vendor/..crate/lib.rs', 'vendor'), true)
  t.assert.equal(captureWarnings(() => withinRealDir(dir, 'other/x.rs', 'vendor')).result, false, 'a sibling directory is still outside')
}))

test('resolvePhpDir / resolvePhpImport (loaders/php.js) resolve a project-relative `..`-prefixed path', withProject({ '..cache/a.php': '<?php', 'src/A.php': '<?php' }, (t, dir) => {
  // From a subdirectory, so the file-relative probe misses and the project-relative one answers.
  t.assert.equal(resolvePhpDir('..cache', 'src/A.php', dir), '..cache')
  t.assert.equal(resolvePhpImport('..cache/a.php', 'src/A.php', { baseDir: dir }), '..cache/a.php')
  t.assert.equal(resolvePhpImport('../a.php', 'A.php', { baseDir: dir }), null, 'a real escape still resolves to nothing')
  // A `__DIR__`-anchored include keeps its `./` prefix, so it stays dir-relative rather than becoming a bare specifier.
  t.assert.deepStrictEqual(extractPhpImports("require __DIR__ . '/..cache/a.php';"), ['./..cache/a.php'])
  t.assert.equal(resolvePhpImport('./..cache/a.php', 'index.php', { baseDir: dir }), '..cache/a.php')
}))

test('suggestedEntries (vfs-bundle/entries.js) keeps a main under a `..`-prefixed directory', async (t) => {
  const vfs = vfsOf({ 'package.json': { ...PKG, main: '..dist/index.js' }, '..dist/index.js': 'module.exports = 1\n' })
  t.assert.deepStrictEqual(await suggestedEntries({ vfs, packageManager: 'pnpm' }), ['..dist/index.js'])
})

const CJS_CACHE = { 'package.json': PKG, '..cache/index.cjs': "require('./dep.cjs')\n", '..cache/dep.cjs': 'module.exports = 1\n' }

test('scan(...).toRelative (scan.js) keys a file under a `..`-prefixed directory root-relative', withProject(CJS_CACHE, (t, dir) => {
  const result = scan([join(dir, '..cache/index.cjs')])
  t.assert.deepStrictEqual([...result.toRelative(dir).files.keys()].toSorted(), ['..cache/dep.cjs', '..cache/index.cjs'])
  t.assert.throws(() => result.toRelative(join(dir, 'src')), /Path outside root/)
}))

test('buildBundle (cmd/bundle.js) bundles an entry under a `..`-prefixed directory', withProject({ '.git/HEAD': '', ...CJS_CACHE }, async (t, dir) => {
  const bundle = await buildBundle({ cwd: dir, entries: ['..cache/index.cjs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['..cache/dep.cjs', '..cache/index.cjs'])
  t.assert.deepStrictEqual([...bundle.entries], ['..cache/index.cjs'])
}))
