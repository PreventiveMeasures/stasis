import { test } from 'node:test'

import { buildBashBundle } from '../stasis/src/cmd/bundle.js'
import { assertGraph, packagesOf } from './bundle-cmd.helper.js'
import { fixturePath, writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'

// What Bash bundles share with the other languages' is in bundle-cmd.test.js.

for (const [what, project, entries, graph] of [
  ['follows a multi-level source chain', 'nested', ['main.sh'], { 'main.sh': { './a.sh': 'a.sh' }, 'a.sh': { './b.sh': 'b.sh' }, 'b.sh': {} }],
  ['deduplicates a file sourced by multiple entries', 'shared', ['a.sh', 'b.sh'], { 'a.sh': { './shared.sh': 'shared.sh' }, 'b.sh': { './shared.sh': 'shared.sh' }, 'shared.sh': {} }],
  ['resolves bash/sh exec references', 'exec', ['main.sh'], { 'main.sh': { './worker.sh': 'worker.sh', 'helper.sh': 'helper.sh' }, 'worker.sh': {}, 'helper.sh': {} }],
  ['resolves direct ./script.sh invocations', 'direct', ['main.sh'], { 'main.sh': { './worker.sh': 'worker.sh' }, 'worker.sh': {} }],
  ['resolves `# Depends on:` comment hints', 'comment', ['main.sh'], { 'main.sh': { 'helper.sh': 'helper.sh' }, 'helper.sh': {} }],
  // `source "${LIB_DIR}/config.sh"` says nothing statically: the directive above it, `source=../lib/config.sh`, does.
  ['resolves a `${VAR}` source via its `# shellcheck source=` directive', 'shellcheck', ['bin/main.sh'], { 'bin/main.sh': { '../lib/config.sh': 'lib/config.sh' }, 'lib/config.sh': {} }],
  ['resolves ../ references across subdirectories', 'subdir', ['bin/main.sh'], { 'bin/main.sh': { '../lib/helper.sh': 'lib/helper.sh' }, 'lib/helper.sh': {} }],
  // Beside ./lib.sh, main.sh sources /opt/legacy/system.sh and runs grep, curl and node: none is a missing script.
  ['bundles local sources but tolerates commands and absolute system paths', 'external', ['main.sh'], { 'main.sh': { './lib.sh': 'lib.sh' }, 'lib.sh': {} }],
  // ../shared/common.sh, which no bundle rooted here can carry.
  ['tolerates a ../ source that escapes the bundle root', 'escaping', ['main.sh'], { 'main.sh': { './lib.sh': 'lib.sh' }, 'lib.sh': {} }],
  ['accepts .bash entries', 'dotbash', ['main.bash'], { 'main.bash': { './lib.sh': 'lib.sh' }, 'lib.sh': {} }],
]) {
  test(`buildBashBundle ${what}`, async (t) => {
    const bundle = await buildBashBundle({ cwd: fixturePath('bash-bundle', project), entries })
    t.assert.deepStrictEqual([...bundle.entries], entries)
    t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
    assertGraph(t, bundle, 'shell', graph)
  })
}

test('buildBashBundle takes the workspace bucket name/version from package.json', async (t) => {
  const bundle = await buildBashBundle({ cwd: fixturePath('bash-bundle', 'with-package-json'), entries: ['main.sh'] })
  t.assert.deepStrictEqual(packagesOf(bundle), { '.': ['my-scripts', '2.1.0', undefined, ['lib.sh', 'main.sh']] })
})

test('buildBashBundle tags only node_modules buckets npm, node_modules a path segment as stasis add has it', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'app', version: '1.0.0' },
    'run.sh': '#!/bin/sh\n. ./tools/foo_node_modules/lib.sh\n. ./node_modules/dep/d.sh\n',
    'tools/foo_node_modules/package.json': { name: 'internal-tool', version: '1.0.0' },
    'tools/foo_node_modules/lib.sh': 'echo hi\n',
    'node_modules/dep/package.json': { name: 'dep', version: '2.0.0' },
    'node_modules/dep/d.sh': 'echo dep\n',
  })
  t.assert.deepStrictEqual(packagesOf(await buildBashBundle({ cwd: tmp, entries: ['run.sh'] })), {
    '.': ['app', '1.0.0', undefined, ['run.sh']],
    'tools/foo_node_modules': ['internal-tool', '1.0.0', undefined, ['lib.sh']],
    'node_modules/dep': ['dep', '2.0.0', 'npm', ['d.sh']],
  })
}))
