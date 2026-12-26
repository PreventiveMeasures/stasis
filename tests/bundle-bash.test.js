import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildBashBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { fixturePath, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

const bashFixtures = fixturePath('bash-bundle')

test('buildBashBundle tags only node_modules buckets npm, node_modules a path segment as stasis add has it', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': '{ "name": "app", "version": "1.0.0" }\n',
    'run.sh': '#!/bin/sh\n. ./tools/foo_node_modules/lib.sh\n. ./node_modules/dep/d.sh\n',
    'tools/foo_node_modules/package.json': '{ "name": "internal-tool", "version": "1.0.0" }\n',
    'tools/foo_node_modules/lib.sh': 'echo hi\n',
    'node_modules/dep/package.json': '{ "name": "dep", "version": "2.0.0" }\n',
    'node_modules/dep/d.sh': 'echo dep\n',
  })
  const { modules } = await buildBashBundle({ cwd: tmp, entries: ['run.sh'] })
  t.assert.deepStrictEqual(Object.fromEntries([...modules].map(([dir, m]) => [dir, m.ecosystem])), { '.': undefined, 'tools/foo_node_modules': undefined, 'node_modules/dep': 'npm' })
}))

// --- Bash bundles ---

test('buildBashBundle produces a Bundle with sources, formats, imports, entries', async (t) => {
  const cwd = join(bashFixtures, 'basic')
  const bundle = await buildBashBundle({ cwd, entries: ['main.sh'] })

  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
  t.assert.deepStrictEqual([...bundle.entries], ['main.sh'])

  // No package.json → fallback "." bucket with placeholder identity.
  t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'bash-bundle')
  t.assert.equal(workspace.version, '0.0.0')
  t.assert.deepStrictEqual(Object.keys(workspace.files).toSorted(), ['lib.sh', 'main.sh'])
  t.assert.equal(workspace.files['main.sh'], readFileSync(join(cwd, 'main.sh'), 'utf8'))

  // Every loaded file gets a 'shell' format tag.
  t.assert.equal(bundle.formats.get('main.sh'), 'shell')
  t.assert.equal(bundle.formats.get('lib.sh'), 'shell')

  // Imports live under the "shell" condition key.
  t.assert.deepStrictEqual([...bundle.imports.keys()], ['shell'])
  t.assert.equal(bundle.imports.get('shell').get('main.sh').get('./lib.sh'), 'lib.sh')
})

test('buildBashBundle takes the workspace bucket name/version from package.json', async (t) => {
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'with-package-json'), entries: ['main.sh'] })
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'my-scripts')
  t.assert.equal(workspace.version, '2.1.0')
})

test('buildBashBundle follows a multi-level source chain', async (t) => {
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'nested'), entries: ['main.sh'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['a.sh', 'b.sh', 'main.sh'])
  t.assert.equal(bundle.imports.get('shell').get('main.sh').get('./a.sh'), 'a.sh')
  t.assert.equal(bundle.imports.get('shell').get('a.sh').get('./b.sh'), 'b.sh')
})

test('buildBashBundle deduplicates a file sourced by multiple entries', async (t) => {
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'shared'), entries: ['a.sh', 'b.sh'] })
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['a.sh', 'b.sh'])
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['a.sh', 'b.sh', 'shared.sh'])
})

test('buildBashBundle resolves bash/sh exec references', async (t) => {
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'exec'), entries: ['main.sh'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['helper.sh', 'main.sh', 'worker.sh'])
  const edges = bundle.imports.get('shell').get('main.sh')
  t.assert.equal(edges.get('./worker.sh'), 'worker.sh')
  t.assert.equal(edges.get('helper.sh'), 'helper.sh')
})

test('buildBashBundle resolves direct ./script.sh invocations', async (t) => {
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'direct'), entries: ['main.sh'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['main.sh', 'worker.sh'])
  t.assert.equal(bundle.imports.get('shell').get('main.sh').get('./worker.sh'), 'worker.sh')
})

test('buildBashBundle resolves `# Depends on:` comment hints', async (t) => {
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'comment'), entries: ['main.sh'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['helper.sh', 'main.sh'])
  t.assert.equal(bundle.imports.get('shell').get('main.sh').get('helper.sh'), 'helper.sh')
})

test('buildBashBundle resolves a `${VAR}` source via its `# shellcheck source=` directive', async (t) => {
  // `source "${LIB_DIR}/config.sh"` can't be resolved statically; the
  // `# shellcheck source=../lib/config.sh` directive pins the real location.
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'shellcheck'), entries: ['bin/main.sh'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['bin/main.sh', 'lib/config.sh'])
  t.assert.equal(bundle.imports.get('shell').get('bin/main.sh').get('../lib/config.sh'), 'lib/config.sh')
})

test('buildBashBundle resolves ../ references across subdirectories', async (t) => {
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'subdir'), entries: ['bin/main.sh'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['bin/main.sh', 'lib/helper.sh'])
  t.assert.equal(bundle.imports.get('shell').get('bin/main.sh').get('../lib/helper.sh'), 'lib/helper.sh')
})

test('buildBashBundle bundles local sources but tolerates commands and absolute system paths', async (t) => {
  // main.sh sources ./lib.sh (bundled) plus an absolute /opt/legacy/system.sh and
  // grep/curl/node — none of those is bundled, and none is treated as a missing script.
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'external'), entries: ['main.sh'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['lib.sh', 'main.sh'])
})

test('buildBashBundle tolerates a ../ source that escapes the bundle root', async (t) => {
  // main.sh sources ./lib.sh (bundled) and ../shared/common.sh (escapes cwd →
  // unbundlable → tolerated as external, not a fatal missing script).
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'escaping'), entries: ['main.sh'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['lib.sh', 'main.sh'])
})

test('buildBashBundle accepts .bash entries', async (t) => {
  const bundle = await buildBashBundle({ cwd: join(bashFixtures, 'dotbash'), entries: ['main.bash'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['lib.sh', 'main.bash'])
  t.assert.equal(bundle.formats.get('main.bash'), 'shell')
})

test('buildBashBundle refuses a script that isn\'t UTF-8, rather than bundle it with U+FFFD in it', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'main.sh'), '. ./lib.sh\n')
  writeFileSync(join(tmp, 'lib.sh'), Buffer.from('echo caf\xe9\n', 'latin1'))
  await t.assert.rejects(() => buildBashBundle({ cwd: tmp, entries: ['main.sh'] }), { message: 'Shell script is not valid UTF-8: lib.sh' })
  // A byte-order mark is UTF-8: kept, as written.
  writeFileSync(join(tmp, 'lib.sh'), '\uFEFFecho lib\n')
  const bundle = await buildBashBundle({ cwd: tmp, entries: ['main.sh'] })
  t.assert.equal(bundle.sources.get('lib.sh'), '\uFEFFecho lib\n')
}))

test('buildBashBundle rejects an empty entry list', async (t) => {
  await t.assert.rejects(() => buildBashBundle({ cwd: join(bashFixtures, 'basic'), entries: [] }), /at least one entry/)
})

test('buildBashBundle rejects non-.sh/.bash entries', async (t) => {
  await t.assert.rejects(
    () => buildBashBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.js'] }),
    /not a \.sh\/\.bash file/,
  )
})

test('buildBashBundle rejects entries that escape baseDir', async (t) => {
  await t.assert.rejects(
    () => buildBashBundle({ cwd: join(bashFixtures, 'basic'), entries: ['../nested/main.sh'] }),
    /Entry escapes baseDir/,
  )
})

test('buildBashBundle throws when an entry is missing on disk', async (t) => {
  await t.assert.rejects(
    () => buildBashBundle({ cwd: join(bashFixtures, 'basic'), entries: ['nope.sh'] }),
    /Bash bundle has unresolved scripts[\s\S]*nope\.sh/u,
  )
})

test('buildBashBundle throws on an unresolved relative .sh reference (dangling source)', async (t) => {
  await t.assert.rejects(
    () => buildBashBundle({ cwd: join(bashFixtures, 'missing-dep'), entries: ['main.sh'] }),
    /Bash bundle has unresolved scripts[\s\S]*Unresolved script: \.\/gone\.sh from main\.sh/u,
  )
})

cliTest('CLI: bundle (bash) exits non-zero and writes no output on an unresolved script', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'main.sh'], { cwd: join(bashFixtures, 'missing-dep') })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Bash bundle has unresolved scripts/)
  t.assert.match(r.stderr, /gone\.sh/)
  t.assert.ok(!existsSync(outPath), 'output must not be written when bundling fails')
}))

test('bundleCommand writes a bash Bundle that round-trips through Bundle.parse', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'], output: outPath })
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['main.sh'])
  t.assert.deepStrictEqual(Object.keys(parsed.modules.get('.').files).toSorted(), ['lib.sh', 'main.sh'])
  t.assert.equal(parsed.formats.get('main.sh'), 'shell')
  t.assert.equal(parsed.imports.get('shell').get('main.sh').get('./lib.sh'), 'lib.sh')
}))

cliTest('CLI: bundle writes a brotli-compressed Bundle for a .sh entry', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'main.sh'], { cwd: join(bashFixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const buf = readFileSync(outPath)
  t.assert.notEqual(buf[0], 0x7b)
  const parsed = Bundle.parse(brotliDecompressSync(buf).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['main.sh'])
  t.assert.equal(parsed.imports.get('shell').get('main.sh').get('./lib.sh'), 'lib.sh')
}))

cliTest('CLI: bundle rejects mixing .sh and .js entries', async (t) => {
  const r = await runCli(['bundle', 'a.sh', 'b.js'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /bundle entries must all be \.sol/)
})

cliTest('CLI: bundle rejects --scope for a .sh bundle', async (t) => {
  const r = await runCli(['bundle', '--scope=full', 'main.sh'], { cwd: join(bashFixtures, 'basic') })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--scope is only valid for JS bundles/)
})

// --- Symlink containment (security) ---
// A symlink whose name stays in-tree but whose real target escapes the bundle
// root must be refused, not silently followed and embedded under the in-tree key.

test('buildBashBundle refuses a symlink whose target escapes the bundle root', withTmp(async (t, tmp) => {
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'secret.sh'), 'echo secret\n')
    writeFileSync(join(tmp, 'main.sh'), 'source ./link.sh\n')
    symlinkSync(join(outside, 'secret.sh'), join(tmp, 'link.sh'))
    await t.assert.rejects(
      () => buildBashBundle({ cwd: tmp, entries: ['main.sh'] }),
      /symlink escaping bundle root/,
    )
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

runCliTests()
