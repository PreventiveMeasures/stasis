import { test } from 'node:test'

import { buildBashTree, collectBashFilesFromDisk, extractBashCalls, resolveBashCall } from '../stasis/src/loaders/bash.js'
import { fixturePath } from './files.helper.js'
import { captureWarnings, captureWarningsAsync } from './warnings.helper.js'

// Each script -> the references found in it.
for (const [behaviour, scripts] of Object.entries({
  'finds `source ./file` references': { '#!/usr/bin/env bash\nsource ./lib.sh\n': ['./lib.sh'] },
  'finds `bash`/`sh` exec references': { 'bash ./worker.sh\nsh helper.sh\n': ['./worker.sh', 'helper.sh'] },
  'finds direct `./script.sh` invocations': { '#!/usr/bin/env bash\n./worker.sh --flag\n': ['./worker.sh'] },
  'finds `# Depends on:` comment hints (.sh and .bash)': {
    '# Depends on: helper.sh\n': ['helper.sh'],
    '# Depends on: helper.bash\n': ['helper.bash'],
  },
  'reads a `# shellcheck source=` directive (and drops the $VAR source line)': {
    '# shellcheck source=../lib/config.sh\nsource "${LIB_DIR}/config.sh"\n': ['../lib/config.sh'],
  },
  'reads source= alongside other shellcheck directives, ignores /dev/null': {
    '# shellcheck disable=SC1091 source=lib/x.sh\n': ['lib/x.sh'],
    '# shellcheck source=/dev/null\nsource "$x"\n': [],
  },
  'reads a shellcheck source= SCRIPTDIR as the script\'s directory': {
    '# shellcheck source=SCRIPTDIR/lib.sh\nsource "$(dirname "$0")/lib.sh"\n': ['./lib.sh'],
    '# shellcheck source=SCRIPTDIR/../lib/x.sh\n': ['./../lib/x.sh'],
  },
  'skips variable-expansion and flag references': { 'source "$DIR/lib.sh"\nbash -c "echo hi"\n': [] },
  'captures a script in a command substitution without the closing delimiter': {
    'result=$(bash ./worker.sh)\n': ['./worker.sh'],
    '`source ./config.sh`\n': ['./config.sh'],
  },
  'finds scripts run via an absolute interpreter path': {
    '/bin/sh ./run.sh\n': ['./run.sh'],
    '/usr/bin/bash ./deploy.sh\n': ['./deploy.sh'],
  },
  'does not treat a trailing bare `.` (current dir) as a source': { 'grep -rn "TODO" .\n': [] },
})) {
  test(`extractBashCalls ${behaviour}`, (t) => {
    for (const [script, refs] of Object.entries(scripts)) t.assert.deepStrictEqual(extractBashCalls(script), refs, script)
  })
}

test('extractBashCalls finds a command after a reserved word such as `then`, `do` or `!`', (t) => {
  const script = [
    'if [ -f ./config.sh ]; then source ./config.sh; fi',
    'while read -r l; do ./each.sh "$l"; done < list',
    'if ! ./check.sh; then exit 1; else bash ./fallback.sh; fi',
    'exec ./serve.sh',
    '',
  ].join('\n')
  t.assert.deepStrictEqual(extractBashCalls(script).toSorted(), ['./check.sh', './config.sh', './each.sh', './fallback.sh', './serve.sh'])
  // Only where a command starts: not as an argument, nor in a comment.
  t.assert.deepStrictEqual(extractBashCalls('echo then ./a.sh do ./b.sh\n# then source ./old.sh\n'), [])
})

test('extractBashCalls finds a ref after a newline or `$(` and stays linear over long newline runs', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('x=$(\n  source ./a.sh)\nfoo;\n\tbash ./b.sh\n'), ['./a.sh', './b.sh'])
  const started = performance.now()
  extractBashCalls(`${'\n'.repeat(200_000)}echo`)
  t.assert.ok(performance.now() - started < 2000, 'each newline must not re-scan the run after it')
})

const known = (...files) => ({ knownFiles: new Set(files) })
const onDisk = { baseDir: fixturePath('bash-bundle/comment') }
// Each reference, the script it is in, and what the project holds -> the file it names.
for (const [behaviour, refs] of Object.entries({
  'resolves relative paths against the calling file (validation deferred)': [
    ['./lib.sh', 'main.sh', known('main.sh', 'lib.sh'), 'lib.sh'],
    ['./nope.sh', 'main.sh', known('main.sh', 'lib.sh'), 'nope.sh'],
  ],
  'resolves `../` across directories': [['../lib/helper.sh', 'bin/main.sh', known('bin/main.sh', 'lib/helper.sh'), 'lib/helper.sh']],
  'returns null when relative traversal escapes the root': [
    ['../x.sh', 'main.sh', known(), null],
    ['../../x.sh', 'src/main.sh', known(), null],
  ],
  'matches a bare name by basename in knownFiles mode': [['helper.sh', 'main.sh', known('main.sh', 'sub/helper.sh'), 'sub/helper.sh']],
  'prefers a sibling over a basename match for bare names': [['helper.sh', 'sub/main.sh', known('sub/main.sh', 'sub/helper.sh', 'helper.sh'), 'sub/helper.sh']],
  'treats absolute paths as project-relative, only if present': [
    ['/opt/x.sh', 'main.sh', known('opt/x.sh'), 'opt/x.sh'],
    ['/etc/passwd.sh', 'main.sh', known('main.sh'), null],
  ],
  'returns null for bare names with no validation context': [['helper.sh', 'main.sh', {}, null]],
  'validates bare names against the filesystem in walk mode': [
    ['helper.sh', 'main.sh', onDisk, 'helper.sh'],
    ['grep', 'main.sh', onDisk, null],
  ],
})) {
  test(`resolveBashCall ${behaviour}`, (t) => {
    for (const [ref, from, project, file] of refs) t.assert.equal(resolveBashCall(ref, from, project), file, `${ref} from ${from}`)
  })
}

// Each fixture project and its entries -> the files collected, and what is warned of.
for (const [behaviour, project, entries, files, warned = []] of [
  ['walks `source` references from the entry', 'basic', ['main.sh'], ['lib.sh', 'main.sh']],
  ['follows a multi-level source chain', 'nested', ['main.sh'], ['a.sh', 'b.sh', 'main.sh']],
  ['loads a shared file once across entries', 'shared', ['a.sh', 'b.sh'], ['a.sh', 'b.sh', 'shared.sh']],
  ['does not follow PATH commands or non-script refs', 'external', ['main.sh'], ['lib.sh', 'main.sh']],
  ['warns and skips a reference missing on disk', 'missing-dep', ['main.sh'], ['main.sh'], ['[loader.bash] Missing file: gone.sh']],
  ['skips a reference that resolves to a directory (no EISDIR crash)', 'dir-ref', ['main.sh'], ['main.sh'], ['[loader.bash] Skipping directory reference: libs']],
]) {
  test(`collectBashFilesFromDisk ${behaviour}`, async (t) => {
    const { result: sources, warnings } = await captureWarningsAsync(() => collectBashFilesFromDisk(fixturePath('bash-bundle', project), entries))
    t.assert.deepStrictEqual([...sources.keys()].toSorted(), files)
    t.assert.deepStrictEqual(warnings, warned)
  })
}

// buildBashTree() of `files` (a path -> its script): the edges out of each, what is missing, and what is warned of.
const treeOf = (files) => {
  const { result: tree, warnings } = captureWarnings(() => buildBashTree(new Map(Object.entries(files))))
  return { edges: Object.fromEntries([...tree.resolutions].map(([file, edges]) => [file, Object.fromEntries(edges)])), missing: tree.missing, warnings }
}

test('buildBashTree records resolutions among the collected scripts', async (t) => {
  const sources = await collectBashFilesFromDisk(fixturePath('bash-bundle/basic'), ['main.sh'])
  t.assert.deepStrictEqual(buildBashTree(sources), {
    sources,
    resolutions: new Map([['main.sh', new Map([['./lib.sh', 'lib.sh']])], ['lib.sh', new Map()]]),
    missing: [],
  })
})

test('buildBashTree records an unresolved relative .sh reference as missing', (t) => {
  t.assert.deepStrictEqual(treeOf({ 'main.sh': 'source ./gone.sh\n' }), {
    edges: { 'main.sh': {} },
    missing: [{ spec: './gone.sh', from: 'main.sh' }],
    warnings: ['[loader.bash] Missing file: ./gone.sh from main.sh'],
  })
})

for (const [behaviour, script] of [
  ['tolerates an unresolved bare .sh reference (ambiguous: PATH vs runtime cwd)', 'bash helper.sh\n'],
  ['tolerates unresolved absolute, escaping, and extensionless references', 'source /etc/x.sh\nsource ../outside.sh\nsource ./env\nsource config\n'],
  ['drops self-references without reporting them missing', 'source ./main.sh\n'],
]) {
  test(`buildBashTree ${behaviour}`, (t) => {
    t.assert.deepStrictEqual(treeOf({ 'main.sh': script }), { edges: { 'main.sh': {} }, missing: [], warnings: [] })
  })
}

test('buildBashTree takes a path absent beside the script from the project root, where bash and shellcheck look', (t) => {
  const fromRoot = treeOf({
    'bin/main.sh': '# shellcheck source=lib/common.sh\nsource "$ROOT/lib/common.sh"\n./bin/helper.sh\n',
    'bin/helper.sh': 'true\n',
    'lib/common.sh': 'true\n',
  })
  t.assert.deepStrictEqual(fromRoot.missing, [])
  t.assert.deepStrictEqual(fromRoot.edges['bin/main.sh'], { 'lib/common.sh': 'lib/common.sh', './bin/helper.sh': 'bin/helper.sh' })
  const beside = treeOf({ 'bin/main.sh': 'source lib/x.sh\nsource lib/gone.sh\n', 'bin/lib/x.sh': '', 'lib/x.sh': '' })
  t.assert.deepStrictEqual(beside.edges['bin/main.sh'], { 'lib/x.sh': 'bin/lib/x.sh' })
  t.assert.deepStrictEqual(beside.missing, [{ spec: 'lib/gone.sh', from: 'bin/main.sh' }])
})
