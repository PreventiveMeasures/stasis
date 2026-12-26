import { test } from 'node:test'
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

import { diskHost } from '@exodus/stasis-core/host'
import {
  applyRemappings,
  buildSolidityTree,
  collectSolidityFilesFromDisk,
  expandSolidityEntries,
  extractSolImports,
  resolveSolImport,
} from '../stasis/src/loaders/solidity.js'
import { discoverSolidityConfig, findRemappingsWithContext, foundryProject, foundryTomlRemappings, parseRemappingLines } from '../stasis/src/loaders/foundry.js'
import { readGitmodules, solidityOwnership } from '../stasis/src/loaders/solidity-ownership.js'
import { fixturePath, writeTree } from './files.helper.js'
import { withTmp } from './tmp.helper.js'
import { withTree } from './tree.helper.js'
import { captureWarnings } from './warnings.helper.js'

// The Solidity loader's own functions. What a bundle makes of them, buildSolidityBundle(): bundle-solidity.test.js.

const fixtures = fixturePath('solidity-bundle')

// --- The imports of a file --------------------------------------------------------------------

test('extractSolImports skips imports inside // and /* */ comments', (t) => {
  const src = [
    '// import "./Old.sol";',
    '/* import "./Gone.sol";',
    '   import "./AlsoGone.sol"; */',
    '/// @dev see import "./Doc.sol"',
    'import "./Real.sol"; // import "./Trailing.sol";',
  ].join('\n')
  t.assert.deepStrictEqual(extractSolImports(src), ['./Real.sol'])
})

test('extractSolImports ignores the word import and paths inside string literals', (t) => {
  const src = [
    'contract C {',
    '  string s = "import x"; string t = "./Str.sol";',
    "  string u = 'import \\'y\\''; bytes h = hex\"00\"; string w = unicode\"import 🙂\";",
    '  function f() public { revert("cannot import"); require(true, "./A.sol"); }',
    '  uint importer = 0x1f; uint _import = 1e18;',
    '}',
  ].join('\n')
  t.assert.deepStrictEqual(extractSolImports(src), [])
})

test('extractSolImports reads every import form, over several lines', (t) => {
  const src = [
    'import "./A.sol";',
    "import './B.sol' as B;",
    'import * as C from "./C.sol";',
    'import {',
    '  D,',
    '  E as F',
    '} from "@scope/pkg/D.sol";',
    'import {G} from "lib/\\x47.sol";',
  ].join('\n')
  t.assert.deepStrictEqual(extractSolImports(src), ['./A.sol', './B.sol', './C.sol', '@scope/pkg/D.sol', 'lib/G.sol'])
})

test('extractSolImports ends a // comment at \r and reads escapes as UTF-8 bytes, as solc does', (t) => {
  // solc-js 0.8.30: the import after a CR-only line break is live; `\xc3\xa9` is `é`.
  t.assert.deepStrictEqual(extractSolImports('// comment\rimport "./A.sol";'), ['./A.sol'])
  t.assert.deepStrictEqual(extractSolImports('import "./\\xc3\\xa9.sol";\nimport "./\\u00e9x.sol";'), ['./é.sol', './éx.sol'])
  // An unterminated literal (solc rejects the file) ends the import instead of taking a later string.
  t.assert.deepStrictEqual(extractSolImports('import "./a\rb.sol"; string s = "x";'), [])
})

// --- Resolving one ----------------------------------------------------------------------------

test('applyRemappings: longest context wins, then longest prefix, then the one listed last', (t) => {
  const r = (context, prefix, target) => ({ context, prefix, target })
  const remappings = [
    r(null, '@oz/', 'lib/oz/'),
    r(null, '@oz/contracts/', 'lib/ozc/'),
    r('lib/dep/', '@oz/', 'lib/dep/lib/oz/'),
    r(null, 'dup/', 'lib/first/'),
    r(null, 'dup/', 'lib/last/'),
  ]
  for (const [name, from, expected] of [
    ['@oz/contracts/A.sol', 'src/X.sol', 'lib/ozc/A.sol'],
    ['@oz/other.sol', 'src/X.sol', 'lib/oz/other.sol'],
    // A matching context beats a longer global prefix.
    ['@oz/contracts/A.sol', 'lib/dep/src/Y.sol', 'lib/dep/lib/oz/contracts/A.sol'],
    ['dup/A.sol', 'src/X.sol', 'lib/last/A.sol'],
    ['other/A.sol', 'src/X.sol', null],
  ]) t.assert.equal(applyRemappings(name, from, remappings), expected, `${name} from ${from}`)
})

// Each of `cases`, an import from a file, resolved with `options` and its own: to a path, or null for none.
const resolves = (t, options, cases) => {
  for (const [spec, from, expected, own] of cases) t.assert.equal(resolveSolImport(spec, from, { ...options, ...own }), expected, `${spec} from ${from}`)
}

test('resolveSolImport resolves relative imports against the source file, and none to above the root', (t) => {
  resolves(t, {}, [
    ['./B.sol', 'src/A.sol', 'src/B.sol'],
    ['../lib/C.sol', 'src/sub/A.sol', 'src/lib/C.sol'],
    // Not clamped to the root: that is another file altogether.
    ['../X.sol', 'A.sol', null],
    ['../../X.sol', 'src/A.sol', null],
  ])
})

test('resolveSolImport applies remappings to a relative import after resolving it, as solc does', (t) => {
  const remapping = (prefix, target) => ({ remappings: [{ context: null, prefix, target }] })
  resolves(t, {}, [
    ['./B.sol', 'lib/old/A.sol', 'lib/new/B.sol', remapping('lib/old/', 'lib/new/')],
    // `.hidden/` is a directory name, not a relative import.
    ['.hidden/X.sol', 'src/A.sol', 'lib/h/X.sol', remapping('.hidden/', 'lib/h/')],
  ])
})

test('resolveSolImport returns null for non-relative, non-remapped imports without baseDir, as nothing is looked up', (t) => {
  resolves(t, {}, [
    ['@unknown/Foo.sol', 'src/A.sol', null],
    ['foo/X.sol', 'src/A.sol', null],
    ['src/A.sol', 'src/B.sol', null],
  ])
})

test('resolveSolImport falls back to a file by its path in the project, Foundry-style', (t) => {
  resolves(t, { baseDir: join(fixtures, 'non-relative-entry') }, [
    ['src/A.sol', 'src/B.sol', 'src/A.sol'],
    ['src/DoesNotExist.sol', 'src/B.sol', null],
    // Out of the project, whether or not there is a file.
    ['foo/../../missing/src/A.sol', 'src/B.sol', null],
    ['foo/../../etc/passwd', 'src/B.sol', null],
    ['/etc/passwd', 'src/B.sol', null],
    // A directory.
    ['src', 'src/B.sol', null],
  ])
})

test('resolveSolImport finds unscoped and scoped packages in node_modules by file path, ignoring `exports`', withTree({
  'contracts/A.sol': '',
  'node_modules/hardhat/console.sol': '',
  'node_modules/hardhat/package.json': { name: 'hardhat', version: '2.22.0' },
  'node_modules/solmate/src/tokens/ERC20.sol': '',
  'node_modules/@scope/pkg/package.json': { name: '@scope/pkg', version: '1.0.0', exports: { '.': './index.js' } },
  'node_modules/@scope/pkg/contracts/X.sol': '',
}, (t, baseDir) => {
  resolves(t, { baseDir }, [
    ['hardhat/console.sol', 'contracts/A.sol', 'node_modules/hardhat/console.sol'],
    ['solmate/src/tokens/ERC20.sol', 'contracts/A.sol', 'node_modules/solmate/src/tokens/ERC20.sol'],
    ['@scope/pkg/contracts/X.sol', 'contracts/A.sol', 'node_modules/@scope/pkg/contracts/X.sol'],
    // A remapping comes first.
    ['@scope/pkg/contracts/X.sol', 'contracts/A.sol', 'lib/scope/pkg/contracts/X.sol', { remappings: [{ prefix: '@scope/', target: 'lib/scope/' }] }],
    // Not installed.
    ['absent/X.sol', 'contracts/A.sol', null],
    ['@absent/nope/X.sol', 'contracts/A.sol', null],
    // No file of a package.
    ['X.sol', 'contracts/A.sol', null],
    ['solmate', 'contracts/A.sol', null],
    ['@scope/pkg', 'contracts/A.sol', null],
    // A `..`, even one that stays in the package.
    ['solmate/../../etc/passwd', 'contracts/A.sol', null],
    ['@scope/pkg/../../etc/passwd', 'contracts/A.sol', null],
    ['@scope/pkg/contracts/../contracts/X.sol', 'contracts/A.sol', null],
  ])
}))

test('resolveSolImport resolves an absolute import inside a Foundry library against that library', withTree({
  'lib/dep/src/A.sol': '',
  'lib/dep/src/B.sol': '',
  'lib/dep/src/utils/C.sol': '',
  // Beside the importer, where foundry-compilers' `resolve_absolute_library` never looks: it starts at the parent.
  'lib/dep/src/utils/src/B.sol': '',
  'src/Own.sol': '',
}, (t, baseDir) => {
  resolves(t, { baseDir, libs: ['lib'] }, [
    ['src/B.sol', 'lib/dep/src/utils/C.sol', 'lib/dep/src/B.sol'],
    // The project root (solc's base path) comes first.
    ['src/Own.sol', 'lib/dep/src/A.sol', 'src/Own.sol'],
    // Only with forge's libs known.
    ['src/B.sol', 'lib/dep/src/utils/C.sol', null, { libs: undefined }],
  ])
}))

test('resolveSolImport refuses a non-.sol target, one outside the root, and a dependency reaching the project', withTree({
  '.env': 'K=1\n',
  'secret.sol': 'contract S {}\n',
  'lib/dep/src/A.sol': '',
  'lib/other/src/B.sol': '',
  'node_modules/pkg/C.sol': '',
}, (t, baseDir) => {
  resolves(t, { baseDir }, [
    ['../../.env', 'lib/dep/src/A.sol', null],
    ['x/Y.sol', 'src/A.sol', null, { remappings: [{ context: null, prefix: 'x/', target: '/abs/' }] }],
  ])
  resolves(t, { baseDir, libs: ['lib'], ownership: solidityOwnership(baseDir, { dirs: ['lib'] }) }, [
    ['secret.sol', 'lib/dep/src/A.sol', null],
    ['secret.sol', 'src/Main.sol', 'secret.sol'],
    ['../../other/src/B.sol', 'lib/dep/src/A.sol', 'lib/other/src/B.sol'],
    ['../../../node_modules/pkg/C.sol', 'lib/dep/src/A.sol', 'node_modules/pkg/C.sol'],
  ])
}))

// --- Walking them -----------------------------------------------------------------------------

test('collectSolidityFilesFromDisk warns of an import that resolves to nothing, or to a file that isn\'t there, and skips it', (t) => {
  for (const [fixture, missing] of [['missing', '@missing/Nope.sol'], ['missing-on-disk', 'lib/oz/X.sol']]) {
    const baseDir = join(fixtures, fixture)
    const { remappings } = discoverSolidityConfig(baseDir)
    const { result: sources, warnings } = captureWarnings(() => collectSolidityFilesFromDisk(baseDir, ['src/A.sol'], remappings))
    t.assert.deepStrictEqual([...sources.keys()], ['src/A.sol'], fixture)
    t.assert.ok(warnings.some((w) => w.includes('Missing import') && w.includes(missing)), warnings.join('\n'))
  }
})

test('buildSolidityTree returns sources, resolutions, and a list of the imports missing, warning of each', (t) => {
  const sources = new Map([['src/A.sol', 'import "./B.sol";\nimport "@missing/Nope.sol";\n'], ['src/B.sol', '']])
  const { result: tree, warnings } = captureWarnings(() => buildSolidityTree(sources, { remappings: [] }))
  t.assert.deepStrictEqual(tree, {
    sources,
    resolutions: new Map([['src/A.sol', new Map([['./B.sol', 'src/B.sol']])], ['src/B.sol', new Map()]]),
    missing: [{ spec: '@missing/Nope.sol', from: 'src/A.sol' }],
  })
  t.assert.deepStrictEqual(warnings, ['[loader.solidity] Missing import: @missing/Nope.sol from src/A.sol'])
})

test('expandSolidityEntries replaces a directory with the .sol files under it', withTree({
  'src/A.sol': '',
  'src/nested/B.sol': '',
  'src/notes.md': '',
  'test/A.t.sol': '',
}, (t, dir) => {
  mkdirSync(join(dir, 'docs'))
  symlinkSync(join(dir, 'src'), join(dir, 'test/linked'))
  t.assert.deepStrictEqual(expandSolidityEntries(dir, ['src', 'test', 'src/A.sol']), [
    'src/A.sol', 'src/nested/B.sol', 'test/A.t.sol', 'test/linked/A.sol', 'test/linked/nested/B.sol',
  ])
  t.assert.throws(() => expandSolidityEntries(dir, ['docs']), /No \.sol files under docs\//u)
}))

test('expandSolidityEntries follows symlinks the way walkdir does', withTree({
  'src/A.sol': '',
  'src/sub/B.sol': '',
  'shared/S.sol': '',
  'lib/x/X.sol': '',
}, (t, dir) => {
  symlinkSync(join(dir, 'src'), join(dir, 'src/sub/back')) // to the walk root: a loop, skipped
  symlinkSync(join(dir, 'shared'), join(dir, 'src/l1'))
  symlinkSync(join(dir, 'shared'), join(dir, 'src/l2')) // two links to one dir: both walked
  symlinkSync(dir, join(dir, 'src/up')) // above the walk: walked, up to its link back into src
  t.assert.deepStrictEqual(expandSolidityEntries(dir, ['src']), [
    'src/A.sol', 'src/l1/S.sol', 'src/l2/S.sol', 'src/sub/B.sol',
    'src/up/lib/x/X.sol', 'src/up/shared/S.sol', 'src/up/src/A.sol', 'src/up/src/l1/S.sol', 'src/up/src/l2/S.sol', 'src/up/src/sub/B.sol',
  ])
}))

// --- Remappings, written or found by forge ----------------------------------------------------

// A remapping as forge writes it, as read (`name`, `path`) or for solc (`prefix`, `target`).
const show = ({ context, name, path, prefix = name, target = path }) => `${context === null ? '' : `${context}:`}${prefix}=${target}`
const forgeRemappings = (dir, env = {}) => foundryProject(dir, { env }).remappings.map(show)

test('a remappings.txt is one remapping per line; an invalid line is refused, naming it', (t) => {
  const parse = (text) => parseRemappingLines(text, { emptyPath: true })
  t.assert.deepStrictEqual(parse('@a/=lib/a/\n  @b/=lib/b/\r\n\n'), [
    { context: null, name: '@a/', path: 'lib/a/' },
    { context: null, name: '@b/', path: 'lib/b/' },
  ])
  for (const text of ['@a/=lib/a/\ngarbage line\n', '\n=empty-prefix\n']) {
    t.assert.throws(() => parse(text), { message: 'remappings:2: invalid remapping, expected [context:]prefix=target' }, text)
  }
  // Lines are trimmed as Rust trims them: a byte-order mark isn't whitespace, and stays.
  t.assert.deepStrictEqual(parse('\uFEFFx/=a/\n'), [{ context: null, name: '\uFEFFx/', path: 'a/' }])
  // A `context:` may come before the prefix.
  t.assert.deepStrictEqual(parse('lib/a/:ds-test/=lib/a/lib/ds-test/src/\n:@b/=lib/b/\n'), [
    { context: 'lib/a/', name: 'ds-test/', path: 'lib/a/lib/ds-test/src/' },
    { context: null, name: '@b/', path: 'lib/b/' },
  ])
})

test('a remappings.txt taken as written (solc) may map a prefix to nothing', (t) => {
  const remappings = parseRemappingLines('x/=\nctx:y/=\n', { emptyPath: true }).map(({ context, name, path }) => ({ context, prefix: name, target: path }))
  t.assert.deepStrictEqual(remappings, [{ context: null, prefix: 'x/', target: '' }, { context: 'ctx', prefix: 'y/', target: '' }])
  t.assert.equal(resolveSolImport('x/A.sol', 'src/B.sol', { remappings }), 'A.sol')
})

test('foundry.toml remappings come from [profile.default], overlaid by the selected profile', (t) => {
  const toml = '[profile.ci]\nremappings = ["@x/=lib/ci/"]\n\n[profile.default]\nremappings = [\n  # comment\n  "@x/=lib/default/", # trailing\n]\n'
  for (const [text, profile, expected] of [
    // Not the first `remappings` in the file.
    [toml, undefined, ['@x/=lib/default/']],
    // The selected profile's keys overlay the default's.
    [toml, 'ci', ['@x/=lib/ci/']],
    ['[profile.default]\nremappings = ["@x/=lib/d/"]\n[profile.ci]\nsrc = "s"\n', 'ci', ['@x/=lib/d/']],
    ['[profile.default]\nsrc = "src"\n', undefined, []],
    // `[default]` is still read (forge warns), and `[profile.<name>]` wins key by key.
    ['[default]\nremappings = ["@legacy/=lib/legacy/"]\n', undefined, ['@legacy/=lib/legacy/']],
    ['[default]\nremappings = ["@old/=a/"]\n[profile.default]\nremappings = ["@new/=b/"]\n', undefined, ['@new/=b/']],
    // Names in any case, and quoted where dotted.
    ['[profile.CI]\nremappings = ["@ci/=lib/ci/"]\n', 'ci', ['@ci/=lib/ci/']],
    ['[profile."ci.fast"]\nremappings = ["@f/=lib/\\u0066/"]\n', 'ci.fast', ['@f/=lib/f/']],
    // Standalone sections are not profiles; a top-level `remappings` is a mapping file's fallback.
    ['[fmt]\nremappings = ["@x/=x/"]\n', undefined, []],
    ['remappings = ["@top/=lib/top/"]\n', undefined, ['@top/=lib/top/']],
  ]) t.assert.deepStrictEqual(foundryTomlRemappings(text, profile).map(show), expected, text)
})

test('foundryTomlRemappings names the line of a foundry.toml that isn\'t TOML', (t) => {
  t.assert.throws(() => foundryTomlRemappings('[profile.default]\nremappings = ["a/=b/"\n'), { name: 'TomlError', message: 'expected "," or "]", found the end of the text at line 3' })
})

test('an invalid remapping in a foundry.toml or remappings variable is an error, naming where it is', withTmp((t, dir) => {
  const invalid = 'invalid remapping, expected [context:]prefix=target'
  for (const [setting, message, env = {}] of [
    ['remappings = ["a/=b/", "nope"]', `foundry.toml: \`remappings\` entry 2: ${invalid}`],
    ['remappings = "a/=b/"', 'foundry.toml: `remappings` is not an array of strings'],
    ['remappings = [1]', 'foundry.toml: `remappings` entry 1 is not a string'],
    ['', `FOUNDRY_REMAPPINGS:2: ${invalid}`, { FOUNDRY_REMAPPINGS: 'x/=y/\nbad' }],
  ]) {
    writeTree(dir, { 'foundry.toml': `[profile.default]\n${setting}\n` })
    t.assert.throws(() => foundryProject(dir, { env }), { message }, setting)
  }
  t.assert.throws(() => foundryTomlRemappings('[profile.default]\nremappings = ["=x/"]\n'), { message: `\`remappings\` entry 1: ${invalid}` })
}))

// Layouts from foundry-compilers' own remapping tests (artifacts/solc/src/remappings/find.rs), with the remappings forge
// derives for them.
test('findRemappingsWithContext matches forge on its geb/recursive/hardhat layouts', withTree(Object.fromEntries([
  'geb/lib/ds-token/src/test/Contract.sol',
  'geb/lib/ds-token/lib/ds-test/src/Contract.sol',
  'geb/lib/ds-token/lib/ds-test/aux/Contract.sol',
  'geb/lib/ds-token/lib/ds-stop/lib/ds-test/src/Contract.sol',
  'geb/lib/ds-token/lib/ds-stop/lib/ds-note/src/Contract.sol',
  'geb/lib/ds-token/lib/ds-math/src/Contract.sol',
  'geb/lib/ds-token/lib/ds-stop/src/Contract.sol',
  'geb/lib/ds-token/src/Contract.sol',
  'geb/lib/ds-token/lib/erc20/src/Contract.sol',
  'geb/lib/ds-token/lib/ds-stop/lib/ds-auth/src/Contract.sol',
  'rec/lib/repo1/src/contract.sol',
  'rec/lib/repo1/lib/ds-test/src/test.sol',
  'rec/lib/repo1/lib/solmate/src/auth/contract.sol',
  'rec/lib/repo1/lib/solmate/src/tokens/contract.sol',
  'rec/lib/repo1/lib/solmate/lib/ds-test/demo/demo.sol',
  'rec/lib/repo1/lib/openzeppelin-contracts/contracts/access/AccessControl.sol',
  'rec/lib/repo1/lib/ds-token/lib/ds-stop/lib/ds-note/src/contract.sol',
  'hh/node_modules/@aave/aave-token/contracts/token/AaveToken.sol',
  'hh/node_modules/@aave/governance-v2/contracts/governance/Executor.sol',
  'hh/node_modules/@openzeppelin/contracts/tokens/contract.sol',
  'hh/node_modules/@openzeppelin/contracts/access/contract.sol',
  'hh/node_modules/prettier-plugin-solidity/tests/format/Modifier.sol',
  'hh/node_modules/eth-gas-reporter/mock/contracts/ConvertLib.sol',
].map((path) => [path, ''])), (t, dir) => {
  const global = (lib) => findRemappingsWithContext(join(dir, lib)).global.map((r) => `${r.name}=${r.path.slice(dir.length + 1)}`).toSorted()
  t.assert.deepStrictEqual(global('geb/lib'), [
    'ds-auth/=geb/lib/ds-token/lib/ds-stop/lib/ds-auth/src/',
    'ds-math/=geb/lib/ds-token/lib/ds-math/src/',
    'ds-note/=geb/lib/ds-token/lib/ds-stop/lib/ds-note/src/',
    'ds-stop/=geb/lib/ds-token/lib/ds-stop/src/',
    'ds-test/=geb/lib/ds-token/lib/ds-test/src/',
    'ds-token/=geb/lib/ds-token/src/',
    'erc20/=geb/lib/ds-token/lib/erc20/src/',
  ])
  t.assert.deepStrictEqual(global('rec/lib'), [
    'ds-note/=rec/lib/repo1/lib/ds-token/lib/ds-stop/lib/ds-note/src/',
    'ds-test/=rec/lib/repo1/lib/ds-test/src/',
    'openzeppelin-contracts/=rec/lib/repo1/lib/openzeppelin-contracts/contracts/',
    'repo1/=rec/lib/repo1/src/',
    'solmate/=rec/lib/repo1/lib/solmate/src/',
  ])
  t.assert.deepStrictEqual(global('hh/node_modules'), [
    '@aave/=hh/node_modules/@aave/',
    '@openzeppelin/=hh/node_modules/@openzeppelin/',
    'eth-gas-reporter/=hh/node_modules/eth-gas-reporter/',
  ])
}))

test('foundryProject auto-detects lib/ remappings with no remappings.txt, and a dependency\'s own config', withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': '',
  'lib/forge-std/src/Test.sol': '',
  'lib/forge-std/lib/ds-test/src/test.sol': '',
  'lib/openzeppelin-contracts/contracts/token/ERC20.sol': '',
  'lib/openzeppelin-contracts/foundry.toml': '[profile.default]\nsrc = "contracts"\n',
  'lib/openzeppelin-contracts/remappings.txt': '@openzeppelin/contracts/=contracts/\n',
  'lib/openzeppelin-contracts/lib/forge-std/src/Test.sol': '',
}, (t, dir) => {
  const { remappings, files } = foundryProject(dir, { env: {} })
  // Also what `forge remappings` prints for this tree (foundry v1.8.3): the dependency's remappings.txt, relativised onto
  // it, and its own forge-std copy scoped to it.
  t.assert.deepStrictEqual(remappings.map(show), [
    'lib/openzeppelin-contracts/:forge-std/=lib/openzeppelin-contracts/lib/forge-std/src/',
    '@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/',
    'ds-test/=lib/forge-std/lib/ds-test/src/',
    'forge-std/=lib/forge-std/src/',
    'openzeppelin-contracts/=lib/openzeppelin-contracts/contracts/',
  ])
  t.assert.deepStrictEqual(files.toSorted(), ['foundry.toml', 'lib/openzeppelin-contracts/foundry.toml', 'lib/openzeppelin-contracts/remappings.txt'])
}))

test('foundryProject orders user remappings like forge and drops aliases of src/test/script', withTree({
  'foundry.toml': '[profile.ci]\nremappings = ["@ci/=lib/ci/"]\n\n[profile.default]\nremappings = ["src/=lib/other/src/", "@oz/=lib/oz/", "x=lib/x"]\n',
  'remappings.txt': '@a/=lib/a/\n@a/b/=lib/ab/\n',
  'lib/forge-std/src/Test.sol': '',
}, (t, dir) => {
  // `@a/b/` is shadowed by the `@a/` listed before it; unslashed ones get their `/`.
  t.assert.deepStrictEqual(forgeRemappings(dir), ['@a/=lib/a/', '@oz/=lib/oz/', 'x/=lib/x/', 'forge-std/=lib/forge-std/src/'])
  t.assert.deepStrictEqual(forgeRemappings(dir, { FOUNDRY_PROFILE: 'ci' }), ['@a/=lib/a/', '@ci/=lib/ci/', 'forge-std/=lib/forge-std/src/'])
  t.assert.deepStrictEqual(forgeRemappings(dir, { FOUNDRY_REMAPPINGS: '@env/=lib/env/' }), ['@env/=lib/env/', '@a/=lib/a/', '@oz/=lib/oz/', 'x/=lib/x/', 'forge-std/=lib/forge-std/src/'])
}))

test('foundryProject honours auto_detect_remappings = false and `extends`', withTree({
  'foundry.toml': '[profile.default]\nextends = "base.toml"\nauto-detect-remappings = false\nremappings = ["@local/=lib/local/"]\n',
  'base.toml': '[profile.default]\nremappings = ["@base/=lib/base/"]\n',
  'lib/forge-std/src/Test.sol': '',
}, (t, dir) => {
  const { remappings, files } = foundryProject(dir, { env: {} })
  t.assert.deepStrictEqual(remappings.map(show), ['@base/=lib/base/', '@local/=lib/local/'])
  t.assert.deepStrictEqual(files.toSorted(), ['base.toml', 'foundry.toml'])
}))

test('a legacy [default] table\'s `extends` is ignored, as forge ignores it', withTree({
  'foundry.toml': '[default]\nextends = "base.toml"\n',
  'base.toml': '[profile.default]\nremappings = ["x/=lib/elsewhere/"]\n',
}, (t, dir) => {
  const { remappings, files } = foundryProject(dir, { env: {} })
  t.assert.deepStrictEqual(files, ['foundry.toml'])
  t.assert.deepStrictEqual(remappings, [])
}))

test('foundryProject reads a profile\'s sub-tables however they are spelled: `extends` as a table, a `no-collision` over `fuzz`', withTree({
  'foundry.toml': '[profile.default]\nremappings = ["@local/=lib/local/"]\n\n[profile.default.extends]\npath = "base.toml"\nstrategy = "no-collision"\n\n[profile.default.fuzz]\nruns = 1\n',
  'base.toml': '[profile.default]\nfuzz = { runs = 2 }\n',
  'lib/forge-std/src/Test.sol': '',
}, (t, dir) => {
  // forge compares the profile's keys, sub-tables included: `fuzz` is set on both sides.
  t.assert.throws(() => foundryProject(dir, { env: {} }), { message: /key collision in profile 'default' when extending base\.toml: fuzz$/u })
}))

test('discoverSolidityConfig: --mapping takes exactly that file\'s remappings; no foundry.toml falls back to remappings.txt', withTree({
  'foundry.toml': '[profile.default]\n',
  'mapping.txt': '@m/=lib/m/\nforge-std=lib/forge-std/src\nconsole.sol=lib/forge-std/src/console.sol\n',
  'lib/forge-std/src/Test.sol': '',
  'plain/remappings.txt': '@p/=lib/p/\n',
}, (t, dir) => {
  const pinned = discoverSolidityConfig(dir, { mappingFile: 'mapping.txt', env: {} })
  // Slash-terminated as forge reads a remappings file.
  t.assert.deepStrictEqual(pinned.remappings.map(show), ['@m/=lib/m/', 'forge-std/=lib/forge-std/src/', 'console.sol=lib/forge-std/src/console.sol'])
  // ...and the root foundry.toml, read for its lib dirs.
  t.assert.deepStrictEqual(pinned.files, ['mapping.txt', 'foundry.toml'])
  t.assert.deepStrictEqual(discoverSolidityConfig(dir, { env: {} }).remappings.map(show), ['forge-std/=lib/forge-std/src/'])
  const plain = discoverSolidityConfig(join(dir, 'plain'), { env: {} })
  t.assert.deepStrictEqual(plain.remappings.map(show), ['@p/=lib/p/'])
  t.assert.deepStrictEqual(plain.libs, [])
}))

test('discoverSolidityConfig with a mapping file: a foundry.toml forge rejects still gives lib dirs, and FOUNDRY_PROFILE is reported when it picks them', withTree({
  'foundry.toml': '[profile.default]\nextends = "missing.toml"\n',
  'remappings.txt': 'x/=lib/x/\n',
  'ci/foundry.toml': '[profile.default]\n[profile.ci]\nlibs = ["deps"]\n',
  'ci/remappings.txt': 'x/=deps/x/\n',
}, (t, dir) => {
  const discover = (sub, env) => {
    const { result: { remappings, libs, envUsed }, warnings } = captureWarnings(() => discoverSolidityConfig(join(dir, sub), { mappingFile: 'remappings.txt', env }))
    return { found: [remappings.map(show), libs, envUsed], warnings }
  }
  const root = discover('.', {})
  t.assert.deepStrictEqual(root.found, [['x/=lib/x/'], ['lib'], []])
  t.assert.ok(root.warnings.some((l) => l.includes('Using the default lib dirs') && l.includes('missing.toml')))
  t.assert.deepStrictEqual(discover('ci', { FOUNDRY_PROFILE: 'ci' }), { found: [['x/=deps/x/'], ['deps'], ['FOUNDRY_PROFILE=ci']], warnings: [] })
  // A profile foundry.toml doesn't have picks nothing: said, and not reported as shaping the result.
  t.assert.deepStrictEqual(discover('ci', { FOUNDRY_PROFILE: 'nope' }), {
    found: [['x/=deps/x/'], ['lib'], []],
    warnings: ['[loader.solidity] FOUNDRY_PROFILE=nope is not a profile in foundry.toml; using [profile.default]'],
  })
}))

// --- Whose a file is --------------------------------------------------------------------------

test('solidityOwnership decides a path\'s owner from where it really is, and catches a dependency\'s link out of itself', withTree({
  '.env': 'K=1\n',
  'secrets/Keys.sol': '',
  'lib/dep/src/A.sol': '',
  'lib/dep/src/Evil.sol': { symlink: '../../../.env' }, // planted by the dependency: out of it
  'lib/dep/src/fs': { symlink: '../../forge-std/src' }, // into another dependency: fine
  'lib/dep/node_modules/x': { symlink: '../../../secrets' }, // a package slot inside the dependency is still its own
  'lib/forge-std/src/Test.sol': '',
  'src/vendor': { symlink: '../lib/dep/src' }, // the project's link into the dependency
  'vendor/linked/src/L.sol': '',
  'lib/linked': { symlink: '../vendor/linked' }, // a linked lib entry: the dependency is where it points
  'packages/ws/W.sol': '',
  'node_modules/@org/ws': { symlink: '../../packages/ws' }, // a workspace package: the project's own
  'node_modules/.pnpm/foo@1/node_modules/foo/F.sol': '',
  'node_modules/.pnpm/bar@1/node_modules/bar/B.sol': '',
  'node_modules/foo': { symlink: '.pnpm/foo@1/node_modules/foo' },
  'node_modules/.pnpm/foo@1/node_modules/bar': { symlink: '../../bar@1/node_modules/bar' },
}, (t, dir) => {
  const { of } = solidityOwnership(dir, { dirs: ['lib'] })
  const owner = (path) => {
    const { escape, dependency } = of(path)
    return escape ? `escape ${escape.link} (${escape.root})` : dependency ? 'dependency' : 'project'
  }
  const owners = {
    'lib/dep/src/A.sol': 'dependency',
    'lib/dep/src/Evil.sol': 'escape lib/dep/src/Evil.sol (lib/dep)',
    'lib/dep/src/fs/Test.sol': 'dependency',
    'lib/dep/node_modules/x/Keys.sol': 'escape lib/dep/node_modules/x (lib/dep)',
    'src/vendor/A.sol': 'dependency',
    // Reached through the project's own link, the dependency's link out is still caught.
    'src/vendor/Evil.sol': 'escape lib/dep/src/Evil.sol (lib/dep)',
    'lib/linked/src/L.sol': 'dependency',
    'vendor/linked/src/L.sol': 'dependency',
    'node_modules/@org/ws/W.sol': 'project',
    'node_modules/foo/F.sol': 'dependency',
    'node_modules/.pnpm/foo@1/node_modules/bar/B.sol': 'dependency',
    'secrets/Keys.sol': 'project',
  }
  t.assert.deepStrictEqual(Object.fromEntries(Object.keys(owners).map((path) => [path, owner(path)])), owners)
  t.assert.deepStrictEqual(of('lib/dep/src/Nope.sol'), { real: null, outside: false, dependency: false, escape: null, reason: null })
}))

test('solidityOwnership: a link from outside the root back into it is untrusted, unless the root was named through it', withTree({
  'proj/.env': 'K=1\n',
  'proj/Own.sol': '',
  'proj/lib/evil': { symlink: '../../shared/evil' }, // the project's link to a dependency elsewhere
  'shared/evil/src/Evil.sol': { symlink: '../../../proj/.env' }, // ...which links back in
}, (t, dir) => {
  const tmp = realpathSync(dir)
  const proj = join(tmp, 'proj')
  t.assert.deepStrictEqual(solidityOwnership(proj, { dirs: ['lib'] }).of('lib/evil/src/Evil.sol').escape, { link: '../shared/evil/src/Evil.sol', root: null })
  // Named through a link (a symlinked checkout), an absolute link through that name is fine.
  symlinkSync(proj, join(tmp, 'named'))
  symlinkSync(join(tmp, 'named/Own.sol'), join(proj, 'Abs.sol'))
  t.assert.deepStrictEqual(solidityOwnership(join(tmp, 'named')).of('Abs.sol'), { real: 'Own.sol', outside: false, dependency: false, escape: null, reason: null })
}))

test('solidityOwnership judges the path as the filesystem spells it (a case-insensitive one)', withTree({
  '.env': 'K=1\n',
  'lib/evil/src/test.sol': { symlink: '../../../.env' },
}, (t, dir) => {
  // Emulate a case-insensitive filesystem under `tmp`, whose names are lowercase on disk: a host that reads every path
  // there lowercased, and whose realpath gives the filesystem's spelling.
  const tmp = realpathSync(dir)
  const lower = (p) => (p.startsWith(tmp) ? tmp + p.slice(tmp.length).toLowerCase() : p)
  const host = { ...diskHost, realpath: (p) => realpathSync.native(lower(p)) }
  for (const name of ['stat', 'readFile', 'readdir', 'readlink']) host[name] = (p) => diskHost[name](lower(p))
  const { of } = solidityOwnership(tmp, { dirs: ['lib'], host })
  // A dependency's remapping to `../../LIB/evil/src/` names the same link.
  for (const p of ['lib/evil/src/test.sol', 'LIB/evil/src/Test.sol', 'Lib/Evil/SRC/TEST.sol']) t.assert.equal(of(p).escape?.root, 'lib/evil', p)
}))

// --- .gitmodules ------------------------------------------------------------------------------

test('readGitmodules reads .gitmodules as git does: quotes, escapes, comments, key case, continuations', withTree({
  '.gitmodules': [
    '[submodule "a"]',
    '\tpath = "vendor/a" ; a comment',
    '\tURL = https://github.com/o/a',
    '\tbranch = "v1"',
    '[submodule "b"]',
    '\tpath = lib/b\\',
    'x',
    '\turl = "git@github.com:o/b.git" # comment',
    // A key may follow its section header on the line.
    '[submodule "d"] path = vendor/d',
    '\turl = https://github.com/o/d',
    // A url relative to the superproject's remote, and none: git reads both, and so does stasis.
    '[submodule "e"]',
    '\tpath = lib/e',
    '\turl = ../e.git',
    '[submodule "f"]',
    '\tpath = lib/f',
    '',
  ].join('\n'),
}, (t, dir) => {
  t.assert.deepStrictEqual(readGitmodules(dir), [
    { path: 'vendor/a', url: 'https://github.com/o/a', branch: 'v1' },
    { path: 'lib/bx', url: 'git@github.com:o/b.git', branch: undefined },
    { path: 'vendor/d', url: 'https://github.com/o/d', branch: undefined },
    { path: 'lib/e', url: '../e.git', branch: undefined },
    { path: 'lib/f', url: undefined, branch: undefined },
  ])
  t.assert.deepStrictEqual(readGitmodules(join(dir, 'none')), [])
}))

// readGitmodules() of `text`, and what it warned.
const readGitmodulesText = (dir, text) => {
  writeTree(dir, { '.gitmodules': text })
  const { result: submodules, warnings } = captureWarnings(() => readGitmodules(dir))
  return { submodules, warnings: warnings.map((line) => line.replace('[loader.solidity] .gitmodules: ', '')) }
}

test('readGitmodules reads what the library refuses submodule by submodule, warning what it drops', withTmp((t, dir) => {
  const x = '[submodule "x"]\n\tpath = lib/x\n\turl = https://github.com/o/x\n'
  const X = { path: 'lib/x', url: 'https://github.com/o/x', branch: undefined }
  const unnamed = (path) => ({ path, url: undefined, branch: undefined })
  const lenient = 'reading it submodule by submodule'
  const twice = (key) => `x.${key}: twice, of which git's submodule commands read the first and git config the last, at line 4; ${lenient}`
  for (const [text, submodules, warnings] of [
    // What git reads but the library doesn't check: kept, bar the keys stasis doesn't use.
    [`${x}\tupdate = none\n\tactive = true\n`, [X], [`x: unsupported field "active"; ${lenient}`]],
    [`[core]\n\tbare = false\n[include]\n\tpath = more\n${x}`, [X], [`a section of [core] where .gitmodules has [submodule "name"] alone, at line 1; ${lenient}`]],
    // What git reads two ways: the last, as git reads the checkout's .gitmodules, but for a url starting with "-", which
    // it ignores. Every path given is a dependency: git reads the first of two from a commit.
    [`${x}\turl = https://github.com/o/y\n[submodule "x"]\n\tbranch = main\n`, [{ path: 'lib/x', url: 'https://github.com/o/y', branch: 'main' }], [twice('url')]],
    [`${x}\turl = -oProxy=y\n`, [X], [twice('url')]],
    [`${x}\tpath = vendor/x\n`, [{ ...X, path: 'vendor/x' }, unnamed('lib/x')], [twice('path'), '[submodule "x"]: path lib/x too; taking it as an unnamed dependency']],
    [`${x}[submodule "x"]\n\tpath = ./vendor/x/\n`, [unnamed('vendor/x'), unnamed('lib/x')], [
      `x: a second section, at line 4, where git writes one; ${lenient}`,
      'x.path: "./vendor/x/" is not a relative path in normal form; still taking vendor/x as a dependency, unnamed',
      '[submodule "x"]: path lib/x too; taking it as an unnamed dependency',
    ]],
    // A branch or url that doesn't read is dropped. A path that doesn't fails closed: its directory, inside the
    // repository, is still a dependency (unnamed); one outside it, the submodule is dropped.
    [`${x}\tbranch = "v1 x"\n`, [X], ['x.branch: "v1 x" is not a branch or tag name git takes; ignoring its branch']],
    ['[submodule "x"]\n\tpath = lib/x\n\turl = -oProxy=x\n', [unnamed('lib/x')], ['x.url: "-oProxy=x" starts with "-", which git ignores the url for; ignoring its url']],
    [`[submodule "y"]\n\tpath = "./lib/y/" # vendored\n${x}`, [unnamed('lib/y'), X], ['y.path: "./lib/y/" is not a relative path in normal form; still taking lib/y as a dependency, unnamed']],
    [`[submodule "y"]\n\tpath = ../y\n${x}`, [X], ['y.path: "../y" is outside the repository, where git writes no submodule; skipping the submodule']],
    // A [submodule.Y] is read as git reads it: [submodule "y"].
    [`[submodule.Y]\n\tpath = lib/y\n${x}`, [unnamed('lib/y'), X], [
      `a section of the form [submodule.name], whose name git lowercases, where .gitmodules has [submodule "name"] alone, at line 1; ${lenient}`,
      '[submodule.Y], a section git reads as [submodule "y"]; reading it as that',
    ]],
  ]) t.assert.deepStrictEqual(readGitmodulesText(dir, text), { submodules, warnings }, text)
  // Sections of one name however it's escaped, merged, and a comment's `\` running nothing on.
  const { submodules } = readGitmodulesText(dir, '[submodule "a\\x"]\n\tpath = lib/x # a comment \\\n[submodule "ax"]\n\turl = https://github.com/o/x\n\tupdate = none\n')
  t.assert.deepStrictEqual(submodules, [X])
}))

test('readGitmodules refuses a .gitmodules git refuses, rather than read past what git can\'t', withTmp((t, dir) => {
  const x = '\n\tpath = lib/x\n'
  for (const [text, what, line] of [
    // A header git doesn't read: past it, a submodule's keys would be lost, or taken for another's.
    [`[submodule.lib/x]${x}`, "a character git doesn't take in a section name", 1],
    [`[submodule "x"${x}`, 'a subsection with no "]" right after it', 1],
    [`[submodule "x" ]${x}`, 'a subsection with no "]" right after it', 1],
    [`[submodule x]${x}`, 'a section name and then no quoted subsection', 1],
    [`[submodule "y"]\n\tpath = lib/y\n\tupdate = none\n[submodule x]${x}`, 'a section name and then no quoted subsection', 4],
    [`[submodule\n"x"]${x}`, 'a section header that runs past its line', 1],
    [`[submodule "x${x}`, 'a subsection with no closing quote', 1],
    ['[]\n\tpath = lib/x\n', 'a section with no name', 1],
    ['[submodule', 'a section header with no closing "]"', 1],
    // A key, value or line git doesn't read.
    ['[submodule "x"]\n\tpath # lib/x\n', 'a key and then neither "=" nor the end of its line', 2],
    ['[submodule "x"]\n\tpath = "lib/x\n\turl = https://github.com/o/x\n', 'a value with no closing quote', 2],
    ['[submodule "x"]\n\tpath = lib\\x\n', "an escape git doesn't read", 2],
    ['[submodule "x"]\n\t./path = lib/x\n', 'text where git reads a key, a section or a comment', 2],
  ]) {
    writeTree(dir, { '.gitmodules': text })
    t.assert.throws(() => readGitmodules(dir), { message: `.gitmodules: ${what} at line ${line}; git refuses such a file` }, text)
  }
}))
