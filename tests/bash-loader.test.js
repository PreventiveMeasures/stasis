import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildBashTree,
  collectBashFilesFromDisk,
  extractBashCalls,
  resolveBashCall,
} from '../stasis/src/loaders/bash.js'
import { captureWarnings, captureWarningsAsync } from './warnings.helper.js'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bash-bundle')

test('extractBashCalls finds `source ./file` references', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('#!/usr/bin/env bash\nsource ./lib.sh\n'), ['./lib.sh'])
})

test('extractBashCalls finds `bash`/`sh` exec references', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('bash ./worker.sh\nsh helper.sh\n'), ['./worker.sh', 'helper.sh'])
})

test('extractBashCalls finds direct `./script.sh` invocations', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('#!/usr/bin/env bash\n./worker.sh --flag\n'), ['./worker.sh'])
})

test('extractBashCalls finds `# Depends on:` comment hints (.sh and .bash)', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('# Depends on: helper.sh\n'), ['helper.sh'])
  t.assert.deepStrictEqual(extractBashCalls('# Depends on: helper.bash\n'), ['helper.bash'])
})

test('extractBashCalls reads a `# shellcheck source=` directive (and drops the $VAR source line)', (t) => {
  const src = '# shellcheck source=../lib/config.sh\nsource "${LIB_DIR}/config.sh"\n'
  t.assert.deepStrictEqual(extractBashCalls(src), ['../lib/config.sh'])
})

test('extractBashCalls reads source= alongside other shellcheck directives, ignores /dev/null', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('# shellcheck disable=SC1091 source=lib/x.sh\n'), ['lib/x.sh'])
  t.assert.deepStrictEqual(extractBashCalls('# shellcheck source=/dev/null\nsource "$x"\n'), [])
})

test('extractBashCalls skips variable-expansion and flag references', (t) => {
  // `$DIR/lib.sh` is a dynamic path; `-c` is a flag — neither is a file.
  t.assert.deepStrictEqual(extractBashCalls('source "$DIR/lib.sh"\nbash -c "echo hi"\n'), [])
})

test('extractBashCalls captures a script in a command substitution without the closing delimiter', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('result=$(bash ./worker.sh)\n'), ['./worker.sh'])
  t.assert.deepStrictEqual(extractBashCalls('`source ./config.sh`\n'), ['./config.sh'])
})

test('extractBashCalls finds scripts run via an absolute interpreter path', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('/bin/sh ./run.sh\n'), ['./run.sh'])
  t.assert.deepStrictEqual(extractBashCalls('/usr/bin/bash ./deploy.sh\n'), ['./deploy.sh'])
})

test('extractBashCalls does not treat a trailing bare `.` (current dir) as a source', (t) => {
  // `grep -rn x .` ends in a bare dot that is NOT a `.`-source command.
  t.assert.deepStrictEqual(extractBashCalls('grep -rn "TODO" .\n'), [])
})

test('extractBashCalls finds a command wherever bash starts one, not only after a newline, `;`, `&&` or `||`', (t) => {
  // Regression: after `then`, `do`, `{`, `(`, a case arm's `)`, `|` or `&`, a script ran unbundled.
  const script = [
    'if [ -f ./config.sh ]; then source ./config.sh; fi',
    '{ . ./lib.sh; }',
    '(./sub.sh)',
    'case "$1" in',
    '  build) ./build.sh ;;',
    'esac',
    'while read -r l; do ./each.sh "$l"; done < list',
    'setup() { source ./fn.sh; }',
    'cat x | bash ./pipe.sh',
    'serve & ./bg.sh',
    'if ! ./check.sh; then exit 1; fi',
    '',
  ].join('\n')
  t.assert.deepStrictEqual(extractBashCalls(script).toSorted(),
    ['./bg.sh', './build.sh', './check.sh', './config.sh', './each.sh', './fn.sh', './lib.sh', './pipe.sh', './sub.sh'])
  // A comment line's prose runs nothing, though its two hint forms still name scripts.
  t.assert.deepStrictEqual(extractBashCalls('# (run ./setup.sh first)\n  # then source ./old.sh\n'), [])
})

test('extractBashCalls reads a shellcheck source= SCRIPTDIR as the script\'s directory', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('# shellcheck source=SCRIPTDIR/lib.sh\nsource "$(dirname "$0")/lib.sh"\n'), ['./lib.sh'])
  t.assert.deepStrictEqual(extractBashCalls('# shellcheck source=SCRIPTDIR/../lib/x.sh\n'), ['./../lib/x.sh'])
})

test('resolveBashCall resolves relative paths against the calling file (validation deferred)', (t) => {
  const knownFiles = new Set(['main.sh', 'lib.sh'])
  t.assert.equal(resolveBashCall('./lib.sh', 'main.sh', { knownFiles }), 'lib.sh')
  // Slash-bearing relative paths are computed even when not (yet) in the set.
  t.assert.equal(resolveBashCall('./nope.sh', 'main.sh', { knownFiles }), 'nope.sh')
})

test('resolveBashCall resolves `../` across directories', (t) => {
  const knownFiles = new Set(['bin/main.sh', 'lib/helper.sh'])
  t.assert.equal(resolveBashCall('../lib/helper.sh', 'bin/main.sh', { knownFiles }), 'lib/helper.sh')
})

test('resolveBashCall returns null when relative traversal escapes the root', (t) => {
  t.assert.equal(resolveBashCall('../x.sh', 'main.sh', { knownFiles: new Set() }), null)
  t.assert.equal(resolveBashCall('../../x.sh', 'src/main.sh', { knownFiles: new Set() }), null)
})

test('resolveBashCall matches a bare name by basename in knownFiles mode', (t) => {
  const knownFiles = new Set(['main.sh', 'sub/helper.sh'])
  t.assert.equal(resolveBashCall('helper.sh', 'main.sh', { knownFiles }), 'sub/helper.sh')
})

test('resolveBashCall prefers a sibling over a basename match for bare names', (t) => {
  const knownFiles = new Set(['sub/main.sh', 'sub/helper.sh', 'helper.sh'])
  t.assert.equal(resolveBashCall('helper.sh', 'sub/main.sh', { knownFiles }), 'sub/helper.sh')
})

test('resolveBashCall treats absolute paths as project-relative, only if present', (t) => {
  t.assert.equal(resolveBashCall('/opt/x.sh', 'main.sh', { knownFiles: new Set(['opt/x.sh']) }), 'opt/x.sh')
  t.assert.equal(resolveBashCall('/etc/passwd.sh', 'main.sh', { knownFiles: new Set(['main.sh']) }), null)
})

test('resolveBashCall returns null for bare names with no validation context', (t) => {
  t.assert.equal(resolveBashCall('helper.sh', 'main.sh', {}), null)
})

test('resolveBashCall validates bare names against the filesystem in walk mode', (t) => {
  const baseDir = join(fixtures, 'comment')
  t.assert.equal(resolveBashCall('helper.sh', 'main.sh', { baseDir }), 'helper.sh')
  t.assert.equal(resolveBashCall('grep', 'main.sh', { baseDir }), null)
})

test('collectBashFilesFromDisk walks `source` references from the entry', async (t) => {
  const sources = await collectBashFilesFromDisk(join(fixtures, 'basic'), ['main.sh'])
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['lib.sh', 'main.sh'])
})

test('collectBashFilesFromDisk follows a multi-level source chain', async (t) => {
  const sources = await collectBashFilesFromDisk(join(fixtures, 'nested'), ['main.sh'])
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['a.sh', 'b.sh', 'main.sh'])
})

test('collectBashFilesFromDisk loads a shared file once across entries', async (t) => {
  const sources = await collectBashFilesFromDisk(join(fixtures, 'shared'), ['a.sh', 'b.sh'])
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['a.sh', 'b.sh', 'shared.sh'])
})

test('collectBashFilesFromDisk does not follow PATH commands or non-script refs', async (t) => {
  const sources = await collectBashFilesFromDisk(join(fixtures, 'external'), ['main.sh'])
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['lib.sh', 'main.sh'])
})

test('collectBashFilesFromDisk warns and skips a reference missing on disk', async (t) => {
  const { result: sources, warnings } = await captureWarningsAsync(() =>
    collectBashFilesFromDisk(join(fixtures, 'missing-dep'), ['main.sh']),
  )
  t.assert.deepStrictEqual([...sources.keys()], ['main.sh'])
  t.assert.ok(warnings.some((w) => w.includes('Missing file') && w.includes('gone.sh')))
})

test('collectBashFilesFromDisk skips a reference that resolves to a directory (no EISDIR crash)', async (t) => {
  // `source ./libs` where ./libs is a directory: readFile throws EISDIR, which
  // must be skipped, not propagated out of the walk.
  const { result: sources, warnings } = await captureWarningsAsync(() =>
    collectBashFilesFromDisk(join(fixtures, 'dir-ref'), ['main.sh']),
  )
  t.assert.deepStrictEqual([...sources.keys()], ['main.sh'])
  t.assert.ok(warnings.some((w) => w.includes('directory reference') && w.includes('libs')))
})

test('buildBashTree records resolutions among the collected scripts', async (t) => {
  const sources = await collectBashFilesFromDisk(join(fixtures, 'basic'), ['main.sh'])
  const tree = buildBashTree(sources)
  t.assert.deepStrictEqual(Object.keys(tree).toSorted(), ['missing', 'resolutions', 'sources'])
  t.assert.equal(tree.resolutions.get('main.sh').get('./lib.sh'), 'lib.sh')
  t.assert.equal(tree.resolutions.get('lib.sh').size, 0)
  t.assert.deepStrictEqual(tree.missing, [])
})

test('buildBashTree records an unresolved relative .sh reference as missing', (t) => {
  const { result: tree, warnings } = captureWarnings(() =>
    buildBashTree(new Map([['main.sh', 'source ./gone.sh\n']])),
  )
  t.assert.equal(tree.resolutions.get('main.sh').size, 0)
  t.assert.deepStrictEqual(tree.missing, [{ spec: './gone.sh', from: 'main.sh' }])
  t.assert.ok(warnings.some((w) => w.includes('Missing file') && w.includes('./gone.sh')))
})

test('buildBashTree tolerates an unresolved bare .sh reference (ambiguous: PATH vs runtime cwd)', (t) => {
  const tree = buildBashTree(new Map([['main.sh', 'bash helper.sh\n']]))
  t.assert.deepStrictEqual(tree.missing, [])
})

test('buildBashTree tolerates unresolved absolute, escaping, and extensionless references', (t) => {
  // /etc/x.sh is an external system path; ../outside.sh escapes the root;
  // ./env and `config` aren't .sh files — none is a bundlable local script.
  const tree = buildBashTree(new Map([
    ['main.sh', 'source /etc/x.sh\nsource ../outside.sh\nsource ./env\nsource config\n'],
  ]))
  t.assert.deepStrictEqual(tree.missing, [])
})

test('buildBashTree takes a path absent beside the script from the project root, where bash and shellcheck look', (t) => {
  // Regression: `# shellcheck source=lib/common.sh` in bin/main.sh (shellcheck reads it from the cwd) was refused as
  // a missing bin/lib/common.sh.
  const tree = buildBashTree(new Map([
    ['bin/main.sh', '# shellcheck source=lib/common.sh\nsource "$ROOT/lib/common.sh"\n./bin/helper.sh\n'],
    ['bin/helper.sh', 'true\n'],
    ['lib/common.sh', 'true\n'],
  ]))
  t.assert.deepStrictEqual(tree.missing, [])
  t.assert.deepStrictEqual(Object.fromEntries(tree.resolutions.get('bin/main.sh')), { 'lib/common.sh': 'lib/common.sh', './bin/helper.sh': 'bin/helper.sh' })
  // A file beside the script still wins, and one in neither place is still missing.
  const beside = buildBashTree(new Map([['bin/main.sh', 'source lib/x.sh\nsource lib/gone.sh\n'], ['bin/lib/x.sh', ''], ['lib/x.sh', '']]))
  t.assert.equal(beside.resolutions.get('bin/main.sh').get('lib/x.sh'), 'bin/lib/x.sh')
  t.assert.deepStrictEqual(beside.missing, [{ spec: 'lib/gone.sh', from: 'bin/main.sh' }])
})

test('buildBashTree drops self-references without reporting them missing', (t) => {
  const tree = buildBashTree(new Map([['main.sh', 'source ./main.sh\n']]))
  t.assert.equal(tree.resolutions.get('main.sh').size, 0)
  t.assert.deepStrictEqual(tree.missing, [])
})

test('extractBashCalls finds a ref after a newline or `$(` and stays linear over long newline runs', (t) => {
  t.assert.deepStrictEqual(extractBashCalls('x=$(\n  source ./a.sh)\nfoo;\n\tbash ./b.sh\n'), ['./a.sh', './b.sh'])
  const started = performance.now()
  extractBashCalls(`${'\n'.repeat(200_000)}echo`)
  t.assert.ok(performance.now() - started < 2000, 'each newline must not re-scan the run after it')
})
