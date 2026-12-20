import { test } from 'node:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { bucketsOf } from '../stasis/src/cmd/bundle.js'
import {
  buildPhpTree,
  collectPhpFilesFromDisk,
  composerClassifier,
  extractPhpImportDirs,
  extractPhpImports,
  extractPhpPathRefs,
  loadComposerAutoload,
  loadComposerPackages,
  loadLaravelProviderFiles,
  phpClassDependencies,
  resolveClassFile,
  resolvePhpDir,
  resolvePhpImport,
} from '../stasis/src/loaders/php.js'
import { captureWarnings, captureWarningsAsync } from './warnings.helper.js'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'php-bundle')

test('extractPhpImports normalises a __DIR__-relative require to a ./ specifier', (t) => {
  t.assert.deepStrictEqual(extractPhpImports("require_once __DIR__ . '/B.php';"), ['./B.php'])
  t.assert.deepStrictEqual(extractPhpImports('require_once __DIR__ . "/B.php";'), ['./B.php'])
  // No spaces around the concatenation operator.
  t.assert.deepStrictEqual(extractPhpImports("require __DIR__.'/lib/X.php';"), ['./lib/X.php'])
})

test('extractPhpImports handles the legacy dirname(__FILE__) form', (t) => {
  t.assert.deepStrictEqual(extractPhpImports("include dirname(__FILE__) . '/Bar.php';"), ['./Bar.php'])
  t.assert.deepStrictEqual(extractPhpImports('include dirname( __FILE__ )."/Bar.php";'), ['./Bar.php'])
})

test('extractPhpImports returns bare specifiers verbatim', (t) => {
  t.assert.deepStrictEqual(extractPhpImports("require 'helpers.php';"), ['helpers.php'])
  t.assert.deepStrictEqual(extractPhpImports("include_once 'lib/Util.php';"), ['lib/Util.php'])
})

test('extractPhpImports accepts the parenthesised call form', (t) => {
  t.assert.deepStrictEqual(extractPhpImports("require(__DIR__ . '/B.php');"), ['./B.php'])
  t.assert.deepStrictEqual(extractPhpImports("require('helpers.php');"), ['helpers.php'])
})

test('extractPhpImports finds every include in a file, in source order', (t) => {
  const src = "<?php\nrequire_once __DIR__ . '/A.php';\ninclude 'B.php';\nrequire __DIR__ . '/sub/C.php';\n"
  t.assert.deepStrictEqual(extractPhpImports(src), ['./A.php', 'B.php', './sub/C.php'])
})

test('extractPhpImports ignores method calls and scope resolutions named like the keywords', (t) => {
  // `$loader->require(...)` and `Autoloader::include(...)` are ordinary calls,
  // not language constructs — the leading lookbehind must skip them.
  t.assert.deepStrictEqual(extractPhpImports("$loader->require('x.php');"), [])
  t.assert.deepStrictEqual(extractPhpImports("Autoloader::include('y.php');"), [])
})

test('extractPhpImports does not match a keyword embedded in a longer identifier', (t) => {
  t.assert.deepStrictEqual(extractPhpImports("requireConfig('x.php');"), [])
  t.assert.deepStrictEqual(extractPhpImports("$x = include_once_helper('y.php');"), [])
})

test('extractPhpImports reads __DIR__ includes from a real fixture file', (t) => {
  const src = readFileSync(join(fixtures, 'basic/src/A.php'), 'utf8')
  t.assert.deepStrictEqual(extractPhpImports(src), ['./B.php'])
})

test('extractPhpImports ignores require keywords inside a heredoc', (t) => {
  const src = [
    '<?php',
    '$sql = <<<SQL',
    "require 'not-an-include.php';",
    'SQL;',
    "require __DIR__ . '/real.php';",
  ].join('\n')
  t.assert.deepStrictEqual(extractPhpImports(src), ['./real.php'])
})

test('extractPhpImports reads inline HTML as no code, and a `?>` as ending a line comment', (t) => {
  // Regression: an apostrophe in the HTML around a PHP block ("Don't") opened a string running into the next block,
  // so its require was skipped and the file left out of the bundle without a warning.
  t.assert.deepStrictEqual(extractPhpImports("<p>Don't miss our sale</p>\n<?php require __DIR__ . '/footer.php'; ?>\n"), ['./footer.php'])
  t.assert.deepStrictEqual(extractPhpImports("<?php // note ?> it's html\n<?php require 'a.php'; ?>"), ['a.php'])
  t.assert.deepStrictEqual(extractPhpImports("<?php # note ?> it's html\n<?= include 'b.php' ?><? require 'c.php' ?>"), ['b.php', 'c.php'])
  // A `?>` in a string, a block comment or a heredoc closes nothing; HTML names nothing.
  t.assert.deepStrictEqual(extractPhpImports("<?php $s = '?>'; /* ?> */ require 'd.php'; ?>\n<p>require 'not.php';</p>"), ['d.php'])
  t.assert.deepStrictEqual(extractPhpImports("<?php\necho <<<EOT\n?> require 'in.php'\nEOT;\nrequire 'e.php';\n"), ['e.php'])
  t.assert.deepStrictEqual(extractPhpImports('<?php $o = `echo ?>`; require "f.php";\n'), ['f.php'])
  // A `?>` misread in a nested interpolation hides nothing: the file as is is read too.
  t.assert.deepStrictEqual(extractPhpImports('<?php $s = "{$o->f("?>")}"; require "g.php";\n'), ['g.php'])
})

test('the non-code lexer is linear on adversarial unterminated input (ReDoS guard)', (t) => {
  // A backtracking regex over unterminated heredocs/strings hangs here (O(n^2));
  // the hand-written linear scanner returns immediately. If this ever starts
  // timing out, a catastrophic-backtracking regex has been reintroduced.
  const heredoc = `<?php ${'<<<X\n'.repeat(80000)}` // ~400 KB
  const dquote = `<?php ${'"a\\"'.repeat(80000)}`
  t.assert.deepStrictEqual(extractPhpImports(heredoc), [])
  t.assert.deepStrictEqual(extractPhpImports(dquote), [])
})

test('phpClassDependencies is linear on a token before a long blanked run (ReDoS guard)', (t) => {
  // After stripPhp blanks comments/heredocs/strings to whitespace, a code token
  // followed by a long blank span with no `$var`/`)`/`:` after it used to make
  // the type-hint and catch regexes backtrack cubically. These must return
  // promptly; a timeout means a backtracking-prone regex has come back.
  t.assert.deepStrictEqual([...phpClassDependencies(`<?php foo ${' '.repeat(50000)}`)], [])
  t.assert.deepStrictEqual([...phpClassDependencies(`<?php try {} catch (${' '.repeat(50000)})`)], [])
  t.assert.deepStrictEqual([...phpClassDependencies(`<?php ${'<<<X\n'.repeat(50000)}`)], [])
})

test('extractPhpImports ignores require/include keywords that are string values (method blacklists)', (t) => {
  // Regression: Mockery's MockConfigurationBuilder lists 'require'/'include'
  // etc. as blacklisted method names. The keyword sits inside a string literal
  // and must not be read as an include (it used to capture the `, ` gap to the
  // next array element as a bogus specifier).
  const src = [
    '<?php',
    '$blackListed = array(',
    "    '__construct',",
    "    'require', 'require_once', 'include', 'include_once',",
    ');',
    "require __DIR__ . '/Real.php';",
  ].join('\n')
  t.assert.deepStrictEqual(extractPhpImports(src), ['./Real.php'])
})

test('extractPhpImports ignores include keywords inside comments and strings', (t) => {
  const src = [
    '<?php',
    "// require 'commented.php';",
    '$msg = "you must require \'embedded.php\' first";',
    "/* include 'block.php' */",
    "include 'real.php';",
  ].join('\n')
  t.assert.deepStrictEqual(extractPhpImports(src), ['real.php'])
})

test('extractPhpImports does not extract a file from a dynamic include', (t) => {
  // A path with a variable or `"…$interp…"` is dynamic -> no concrete file
  // (it is offered as a directory instead; see extractPhpImportDirs).
  t.assert.deepStrictEqual(extractPhpImports("<?php require __DIR__ . '/data/' . $lang . '.php';"), [])
  t.assert.deepStrictEqual(extractPhpImports('<?php require __DIR__ . "/views/$view.php";'), [])
  t.assert.deepStrictEqual(extractPhpImports('<?php require $base . "/x.php";'), [])
  t.assert.deepStrictEqual(extractPhpImports('<?php require $path;'), [])
})

test('extractPhpImports concatenates consecutive static string literals', (t) => {
  // A path split across static literals is still fully static and resolvable.
  t.assert.deepStrictEqual(extractPhpImports("<?php require __DIR__ . '/a' . '/b.php';"), ['./a/b.php'])
  t.assert.deepStrictEqual(extractPhpImports("<?php require __DIR__ . '' . '/x.php';"), ['./x.php'])
  t.assert.deepStrictEqual(extractPhpImports("<?php require __DIR__ . '/data/ascii.php';"), ['./data/ascii.php'])
  // Single quotes never interpolate, so a literal `$` stays part of the path.
  t.assert.deepStrictEqual(extractPhpImports("<?php require __DIR__ . '/v/$x.php';"), ['./v/$x.php'])
})

test('extractPhpImportDirs offers the static directory of a dynamic include', (t) => {
  // Laravel: require __DIR__ . "/.../components/$view.php" -> bundle that dir.
  t.assert.deepStrictEqual(
    extractPhpImportDirs('<?php require __DIR__ . "/../../resources/views/components/$view.php";'),
    ['../../resources/views/components'],
  )
  // Interpolation with braces, and concatenation with a variable.
  t.assert.deepStrictEqual(extractPhpImportDirs('<?php require __DIR__ . "/views/{$view}.php";'), ['./views'])
  t.assert.deepStrictEqual(extractPhpImportDirs("<?php require __DIR__ . '/data/' . $lang . '.php';"), ['./data'])
  // No static directory to fall back on (path starts with a variable) -> nothing.
  t.assert.deepStrictEqual(extractPhpImportDirs('<?php require $base . "/views/$v.php";'), [])
  // A fully-static include is a file, not a directory.
  t.assert.deepStrictEqual(extractPhpImportDirs("<?php require __DIR__ . '/data/ascii.php';"), [])
})

test('extractPhpImports resolves dirname(__DIR__) and dirname(__DIR__, N) includes', (t) => {
  t.assert.deepStrictEqual(extractPhpImports("<?php require dirname(__DIR__) . '/bootstrap.php';"), ['../bootstrap.php'])
  t.assert.deepStrictEqual(extractPhpImports("<?php require dirname(__DIR__, 2) . '/config/app.php';"), ['../../config/app.php'])
})

test('extractPhpPathRefs finds dir-anchored .php paths used outside a require', (t) => {
  // Laravel bootstrap/app.php passes route files as arguments; they are real
  // PHP files even though there is no `require` keyword.
  const app = [
    '<?php',
    'return Application::configure(basePath: dirname(__DIR__))',
    "  ->withRouting(",
    "    web: __DIR__ . '/../routes/web.php',",
    "    api: __DIR__ . '/../routes/api.php',",
    "    health: '/up',", // bare string, not a path
    '  );',
  ].join('\n')
  t.assert.deepStrictEqual(extractPhpPathRefs(app), [
    { spec: '../routes/web.php', anchor: 'file' },
    { spec: '../routes/api.php', anchor: 'file' },
  ])
  // A bare (non-dir-anchored) string is not treated as a path reference.
  t.assert.deepStrictEqual(extractPhpPathRefs("<?php $x = 'config/app.php';"), [])
})

test('extractPhpPathRefs resolves Laravel path helpers against the project root', (t) => {
  // Laravel's BroadcastServiceProvider does `require base_path('routes/channels.php')`.
  t.assert.deepStrictEqual(extractPhpPathRefs("<?php require base_path('routes/channels.php');"), [
    { spec: 'routes/channels.php', anchor: 'root' },
  ])
  // Other helpers prepend their fixed subdirectory.
  t.assert.deepStrictEqual(extractPhpPathRefs("<?php $c = config_path('app.php');"), [
    { spec: 'config/app.php', anchor: 'root' },
  ])
  t.assert.deepStrictEqual(extractPhpPathRefs("<?php require app_path('Helpers.php');"), [
    { spec: 'app/Helpers.php', anchor: 'root' },
  ])
  // A dynamic helper argument (concatenation) is not a static path -> skipped.
  t.assert.deepStrictEqual(extractPhpPathRefs("<?php require base_path('routes/' . $f);"), [])
})

test('resolvePhpImport resolves ./ and ../ against the including file', (t) => {
  t.assert.equal(resolvePhpImport('./B.php', 'src/A.php'), 'src/B.php')
  t.assert.equal(resolvePhpImport('../lib/C.php', 'src/sub/A.php'), 'src/lib/C.php')
})

test('resolvePhpImport returns null when relative traversal escapes the root', (t) => {
  t.assert.equal(resolvePhpImport('../X.php', 'A.php'), null)
  t.assert.equal(resolvePhpImport('../../X.php', 'src/A.php'), null)
})

test('resolvePhpImport resolves a bare specifier file-relative when it exists on disk', (t) => {
  const baseDir = join(fixtures, 'basic')
  // `B.php` next to `src/A.php` exists at `src/B.php`.
  t.assert.equal(resolvePhpImport('B.php', 'src/A.php', { baseDir }), 'src/B.php')
})

test('resolvePhpImport falls back to project-relative for a bare specifier', (t) => {
  const baseDir = join(fixtures, 'basic')
  // `src/B.php` is not file-relative to `src/A.php` (would be `src/src/B.php`),
  // so it resolves project-relative instead.
  t.assert.equal(resolvePhpImport('src/B.php', 'src/A.php', { baseDir }), 'src/B.php')
})

test('resolvePhpImport returns null for a bare specifier that exists nowhere', (t) => {
  const baseDir = join(fixtures, 'basic')
  t.assert.equal(resolvePhpImport('nope.php', 'src/A.php', { baseDir }), null)
})

test('resolvePhpImport rejects absolute specifiers', (t) => {
  const baseDir = join(fixtures, 'basic')
  t.assert.equal(resolvePhpImport('/etc/passwd', 'src/A.php', { baseDir }), null)
})

test('resolvePhpImport rejects bare specifiers that escape baseDir via ..', (t) => {
  const baseDir = join(fixtures, 'basic')
  t.assert.equal(resolvePhpImport('foo/../../etc/passwd', 'src/A.php', { baseDir }), null)
})

// <tmp>/secret.php outside the project <tmp>/proj, which holds lib/B.php and src/A.php.
const withEscapeTree = (fn) => async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'stasis-php-'))
  try {
    const baseDir = join(tmp, 'proj')
    mkdirSync(join(baseDir, 'lib'), { recursive: true })
    mkdirSync(join(baseDir, 'src'))
    writeFileSync(join(tmp, 'secret.php'), '<?php\n')
    writeFileSync(join(baseDir, 'lib', 'B.php'), '<?php\n')
    return await fn(t, baseDir)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

test('resolvePhpImport and resolvePhpDir refuse a specifier holding \\, rather than take it for another path', withEscapeTree((t, baseDir) => {
  const refused = { message: /\[loader\.php\] path holds a '\\', which stasis refuses: .* \(from src\/A\.php\)$/u }
  // Not a separator off Windows, and no name stasis bundles holds one: an escape through it, an
  // in-project path through it, and a literal name alike.
  for (const spec of ['a\\..\\..\\secret.php', 'lib\\x\\..\\B.php', '.\\..\\..\\secret.php', '..\\lib\\B.php', 'foo\\bar.php']) {
    t.assert.throws(() => resolvePhpImport(spec, 'src/A.php', { baseDir }), refused, spec)
  }
  for (const spec of ['a\\..\\..', 'lib\\x\\..', '..\\lib']) t.assert.throws(() => resolvePhpDir(spec, 'src/A.php', baseDir), refused, spec)
}))

test('collectPhpFilesFromDisk refuses an include holding \\, even one that names an existing file', withEscapeTree(async (t, baseDir) => {
  writeFileSync(join(baseDir, 'lib', 'B\\C.php'), '<?php\n') // a name with a literal backslash
  const includes = ['"a\\\\..\\\\..\\\\secret.php"', '__DIR__ . "\\\\..\\\\lib\\\\B.php"', "'../lib/B\\C.php'"]
  await Promise.all(includes.map((include, i) => {
    writeFileSync(join(baseDir, 'src', `A${i}.php`), `<?php\nrequire ${include};\n`)
    return t.assert.rejects(() => collectPhpFilesFromDisk(baseDir, [`src/A${i}.php`]), { message: /path holds a '\\'/u }, include)
  }))
}))

test('resolvePhpImport returns null for bare specifiers without baseDir', (t) => {
  // Pure-function callers (no fs context) can only resolve relative specifiers.
  t.assert.equal(resolvePhpImport('B.php', 'src/A.php'), null)
  t.assert.equal(resolvePhpImport('src/B.php', 'src/A.php'), null)
})

test('resolvePhpDir resolves an existing directory and rejects a missing one', (t) => {
  const baseDir = join(fixtures, 'composer')
  t.assert.equal(resolvePhpDir('./src', 'index.php', baseDir), 'src')
  t.assert.equal(resolvePhpDir('./vendor/acme', 'index.php', baseDir), 'vendor/acme')
  t.assert.equal(resolvePhpDir('./Repo', 'src/Service.php', baseDir), 'src/Repo')
  t.assert.equal(resolvePhpDir('./nope', 'index.php', baseDir), null)
  // A file (not a directory) is rejected.
  t.assert.equal(resolvePhpDir('./src/Service.php', 'index.php', baseDir), null)
})

test('collectPhpFilesFromDisk walks __DIR__ includes starting from entries', async (t) => {
  const baseDir = join(fixtures, 'basic')
  const sources = await collectPhpFilesFromDisk(baseDir, ['src/A.php'])
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['src/A.php', 'src/B.php'])
})

test('collectPhpFilesFromDisk follows ../ includes across subdirectories', async (t) => {
  const baseDir = join(fixtures, 'nested')
  const sources = await collectPhpFilesFromDisk(baseDir, ['src/A.php'])
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['src/A.php', 'src/C.php', 'src/sub/B.php'])
})

test('collectPhpFilesFromDisk loads each shared file once', async (t) => {
  const baseDir = join(fixtures, 'shared')
  const sources = await collectPhpFilesFromDisk(baseDir, ['src/A.php', 'src/B.php'])
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['src/A.php', 'src/B.php', 'src/Shared.php'])
})

test('collectPhpFilesFromDisk resolves bare includes file- and project-relative', async (t) => {
  const baseDir = join(fixtures, 'bare')
  const sources = await collectPhpFilesFromDisk(baseDir, ['index.php'])
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['helpers.php', 'index.php', 'lib/Util.php'])
})

test('collectPhpFilesFromDisk skips a directory-valued include without crashing (EISDIR)', async (t) => {
  const baseDir = join(fixtures, 'eisdir')
  const { result: sources, warnings } = await captureWarningsAsync(() =>
    collectPhpFilesFromDisk(baseDir, ['index.php']),
  )
  t.assert.deepStrictEqual([...sources.keys()], ['index.php'])
  t.assert.ok(warnings.some((w) => w.includes('Missing import') && w.includes('lib')))
})

test('collectPhpFilesFromDisk bundles every .php in the static dir of a dynamic include', async (t) => {
  // index.php does `require __DIR__ . '/modules/' . $name . '.php'` -- a dynamic
  // include whose static directory is modules/. All modules/*.php are pulled in
  // (non-.php files are not).
  const baseDir = join(fixtures, 'dynamic-include')
  const sources = await collectPhpFilesFromDisk(baseDir, ['index.php'])
  t.assert.deepStrictEqual(
    [...sources.keys()].toSorted(),
    ['bootstrap.php', 'index.php', 'modules/admin.php', 'modules/default.php'],
  )
})

test('collectPhpFilesFromDisk warns and skips a missing include', async (t) => {
  const baseDir = join(fixtures, 'missing')
  const { result: sources, warnings } = await captureWarningsAsync(() =>
    collectPhpFilesFromDisk(baseDir, ['src/A.php']),
  )
  t.assert.deepStrictEqual([...sources.keys()], ['src/A.php'])
  t.assert.ok(warnings.some((w) => w.includes('Missing import') && w.includes('src/Nope.php')))
})

test('buildPhpTree returns sources, resolutions, and a missing-imports list', async (t) => {
  const baseDir = join(fixtures, 'basic')
  const sources = await collectPhpFilesFromDisk(baseDir, ['src/A.php'])
  const tree = buildPhpTree(sources, { baseDir })
  t.assert.deepStrictEqual(Object.keys(tree).toSorted(), ['missing', 'resolutions', 'sources'])
  t.assert.equal(tree.resolutions.get('src/A.php').get('./B.php'), 'src/B.php')
  t.assert.equal(tree.resolutions.get('src/B.php').size, 0)
  t.assert.deepStrictEqual(tree.missing, [])
})

test('buildPhpTree records unresolved includes in `missing`', async (t) => {
  const baseDir = join(fixtures, 'missing')
  const sources = await captureWarningsAsync(() =>
    collectPhpFilesFromDisk(baseDir, ['src/A.php']),
  ).then((r) => r.result)
  const { result: tree, warnings } = captureWarnings(() => buildPhpTree(sources, { baseDir }))
  t.assert.deepStrictEqual(tree.missing, [{ spec: './Nope.php', from: 'src/A.php' }])
  t.assert.equal(tree.resolutions.get('src/A.php').size, 0)
  t.assert.ok(warnings.some((w) => w.includes('Missing import') && w.includes('./Nope.php')))
})

// --- Composer autoload ---

const composer = join(fixtures, 'composer')

test('loadComposerAutoload returns null for a project with no Composer config', (t) => {
  t.assert.equal(loadComposerAutoload(join(fixtures, 'basic')), null)
})

test('bucketizePhpSources groups vendor packages with name+version from composer.json/installed.json', (t) => {
  const sources = new Map([
    ['index.php', '<?php'],
    ['src/Service.php', '<?php'],
    ['vendor/acme/lib/src/Client.php', '<?php'],
    ['vendor/autoload.php', '<?php'], // no package composer.json -> workspace
  ])
  const modules = bucketsOf(sources, composerClassifier(composer, { name: 'php-bundle', version: '0.0.0' }))

  // Vendor package: own bucket, name from composer.json, version from
  // installed.json, and the `composer` ecosystem marking it as a dependency.
  const lib = modules.get('vendor/acme/lib')
  t.assert.equal(lib.name, 'acme/lib')
  t.assert.equal(lib.version, '1.4.2')
  t.assert.equal(lib.ecosystem, 'composer')
  t.assert.deepStrictEqual(Object.keys(lib.files), ['src/Client.php']) // package-relative

  // Workspace bucket: root composer.json name; carries everything without a
  // nearer package (incl. the autoloader glue), keyed project-relative. No
  // `ecosystem` — it's the top-level code, not a dependency.
  const root = modules.get('.')
  t.assert.equal(root.name, 'acme/app')
  t.assert.equal(root.ecosystem, undefined)
  t.assert.deepStrictEqual(
    Object.keys(root.files).toSorted(),
    ['index.php', 'src/Service.php', 'vendor/autoload.php'],
  )
})

test('bucketizePhpSources falls back to the placeholder identity with no composer.json', (t) => {
  const modules = bucketsOf(new Map([['src/A.php', '<?php']]), composerClassifier(join(fixtures, 'basic'), { name: 'php-bundle', version: '0.0.0' }))
  t.assert.deepStrictEqual([...modules.keys()], ['.'])
  t.assert.equal(modules.get('.').name, 'php-bundle')
  t.assert.equal(modules.get('.').version, '0.0.0')
})

test('loadLaravelProviderFiles discovers vendor (installed.json) and app (bootstrap) providers', (t) => {
  const baseDir = join(fixtures, 'laravel-providers')
  const files = loadLaravelProviderFiles(baseDir, loadComposerAutoload(baseDir)).toSorted()
  t.assert.deepStrictEqual(files, [
    'bootstrap/providers.php', // Laravel 11 app provider list
    'vendor/spatie/laravel-ignition/src/IgnitionServiceProvider.php', // auto-discovered vendor provider
  ])
})

test('loadLaravelProviderFiles returns no provider classes without an autoload config', (t) => {
  // bootstrap/providers.php is still seeded if present, but vendor providers
  // can't be resolved without the autoload maps.
  t.assert.deepStrictEqual(loadLaravelProviderFiles(join(fixtures, 'basic'), null), [])
})

// --- Composer packages: composer.lock, and vendor/composer/installed.json ---

// composer-lock is `composer install` of Composer 2.8 (its path repositories mirrored into vendor,
// then removed; vendor/composer trimmed to installed.json and the autoload maps): a library, a
// Laravel package, a target-dir one, a metapackage, and a package of require-dev.
const composerLock = join(fixtures, 'composer-lock')
const lockedPackages = [
  ['acme/laravel-ext', 'v2.0.1', 'vendor/acme/laravel-ext'],
  ['acme/legacy', '1.0.0', 'vendor/acme/legacy/Acme/Legacy'], // under its target-dir
  ['acme/lib', '1.4.2', 'vendor/acme/lib'],
  ['acme/meta', '1.0.0', null], // a metapackage installs no files
  ['acme/testkit', '0.3.0', 'vendor/acme/testkit'], // of packages-dev
]
const summary = (packages) => packages.map(({ name, version, dir }) => [name, version, dir])

// `fn(dir)` of a copy of the composer-lock fixture that `edit(dir)` has changed; removed after.
function withLockFixture(edit, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'stasis-php-'))
  try {
    cpSync(composerLock, dir, { recursive: true })
    edit(dir)
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const withoutInstalledJson = (dir) => rmSync(join(dir, 'vendor/composer/installed.json'))
const editText = (file, edit) => writeFileSync(file, edit(readFileSync(file, 'utf8')))
// installed.json, as `edit` returns it of what it is.
const editInstalled = (edit) => (dir) => editText(join(dir, 'vendor/composer/installed.json'), (text) => JSON.stringify(edit(JSON.parse(text)), null, 4))
const installedPackage = (json, name) => json.packages.find((p) => p.name === name)

test('loadComposerPackages reads composer.lock, held to the identical installed.json, which says where each package is', (t) => {
  t.assert.deepStrictEqual(summary(loadComposerPackages(composerLock)), lockedPackages)
  const ext = loadComposerPackages(composerLock).find((p) => p.name === 'acme/laravel-ext')
  t.assert.deepStrictEqual(ext.extra.laravel.providers, ['Acme\\LaravelExt\\ExtServiceProvider'])
})

test('loadComposerPackages works from composer.lock alone, each package where Composer installs it', (t) => {
  // The same packages, in the same places, as installed.json says of an install.
  withLockFixture(withoutInstalledJson, (dir) => {
    t.assert.deepStrictEqual(summary(loadComposerPackages(dir)), lockedPackages)
  })
  // Under composer.json's vendor-dir.
  const elsewhere = (dir) => {
    withoutInstalledJson(dir)
    mkdirSync(join(dir, 'lib'))
    renameSync(join(dir, 'vendor'), join(dir, 'lib/vendor'))
    editText(join(dir, 'composer.json'), (text) => text.replace('"autoload": {', '"config": {\n        "vendor-dir": "lib/vendor"\n    },\n    "autoload": {'))
  }
  withLockFixture(elsewhere, (dir) => {
    t.assert.deepStrictEqual(summary(loadComposerPackages(dir)), lockedPackages.map(([name, version, at]) => [name, version, at && `lib/${at}`]))
  })
})

test('loadComposerPackages takes each package where installed.json says, as an installer plugin may put one', (t) => {
  const moved = editInstalled((json) => {
    installedPackage(json, 'acme/lib')['install-path'] = '../../web/lib'
    return json
  })
  withLockFixture(moved, (dir) => {
    t.assert.deepStrictEqual(summary(loadComposerPackages(dir)), lockedPackages.map((p) => (p[0] === 'acme/lib' ? ['acme/lib', '1.4.2', 'web/lib'] : p)))
  })
})

test('loadComposerPackages takes the install of composer.lock without dev, which leaves out packages-dev', (t) => {
  const withoutDev = editInstalled((json) => ({ ...json, packages: json.packages.filter((p) => p.name !== 'acme/testkit'), dev: false, 'dev-package-names': [] }))
  withLockFixture(withoutDev, (dir) => {
    t.assert.deepStrictEqual(summary(loadComposerPackages(dir)), lockedPackages.filter(([name]) => name !== 'acme/testkit'))
  })
})

test('loadComposerPackages refuses an installed.json that is not the install of composer.lock', (t) => {
  const refused = (edit, detail) => withLockFixture(edit, (dir) => t.assert.throws(() => loadComposerPackages(dir), {
    message: `vendor/composer/installed.json is not the install of composer.lock: ${detail}; remove vendor and run \`composer install\``,
  }))
  const lib = (edit) => editInstalled((json) => {
    edit(installedPackage(json, 'acme/lib'))
    return json
  })
  refused(lib((p) => { p.version = '1.4.1' }), 'acme/lib is installed at "1.4.1", and locked at 1.4.2')
  refused(lib((p) => { p.dist.reference = 'f'.repeat(40) }), 'acme/lib\'s "dist" is not as locked')
  // What `composer install` leaves as it is, of a package installed at the version and reference
  // locked: identical is identical all the same.
  refused(lib((p) => { p.description = 'A library, edited' }), 'acme/lib\'s "description" is not as locked')
  refused(lib((p) => { p.license = ['MIT'] }), 'acme/lib\'s "license" is not as locked')
  refused(lib((p) => { delete p.autoload }), 'acme/lib\'s "autoload" is not as locked')
  refused(editInstalled((json) => ({ ...json, packages: json.packages.filter((p) => p.name !== 'acme/lib') })), 'acme/lib is locked, and not installed')
  refused(editInstalled((json) => ({ ...json, packages: [...json.packages, { name: 'acme/other', version: '1.0.0' }] })), '"acme/other" is installed, and not locked')
  refused(editInstalled((json) => ({ ...json, packages: [...json.packages, installedPackage(json, 'acme/lib')] })), 'acme/lib is installed twice')
  refused(editInstalled((json) => ({ ...json, dev: false })), 'acme/testkit is installed, and locked in packages-dev, which an install without dev leaves out')
  refused(editInstalled((json) => ({ ...json, 'dev-package-names': [] })), "its dev-package-names are not the names of the lockfile's packages-dev installed")
  // Composer 1's, a list of packages.
  refused(editInstalled((json) => json.packages), 'it is not as Composer 2 writes one, { packages, dev, dev-package-names }')
  refused(editInstalled((json) => ({ ...json, extra: true })), 'it is not as Composer 2 writes one, { packages, dev, dev-package-names }')

  withLockFixture((dir) => writeFileSync(join(dir, 'vendor/composer/installed.json'), '{ "packages": ['), (dir) => {
    t.assert.throws(() => loadComposerPackages(dir), { message: 'vendor/composer/installed.json: not JSON' })
  })
})

test('loadComposerPackages compares integers as PHP holds them, past 2^53 too', (t) => {
  // 2^53 + 1, which a JavaScript number reads as 2^53.
  const big = (installed) => (dir) => {
    editText(join(dir, 'composer.lock'), (text) => text.replace('"laravel": {', '"n": 9007199254740993,\n                "laravel": {'))
    editText(join(dir, 'vendor/composer/installed.json'), (text) => text.replace('"laravel": {', `"n": ${installed}, "laravel": {`))
  }
  withLockFixture(big('9007199254740993'), (dir) => {
    t.assert.deepStrictEqual(summary(loadComposerPackages(dir)), lockedPackages)
  })
  withLockFixture(big('9007199254740992'), (dir) => {
    t.assert.throws(() => loadComposerPackages(dir), { message: /acme\/laravel-ext's "extra" is not as locked/u })
  })
})

test('loadComposerPackages refuses a composer.lock that @preventive/lockfile refuses, saying so', (t) => {
  const lockSays = (edit, message) => withLockFixture(edit, (dir) => t.assert.throws(() => loadComposerPackages(dir), { name: 'LockfileError', message }))
  // Composer 1's.
  lockSays((dir) => editText(join(dir, 'composer.lock'), (text) => text.replace('"plugin-api-version": "2.6.0"', '"plugin-api-version": "1.1.0"')), /^composer\.lock: plugin-api-version: /u)
  // Not as `composer install` reads it beside composer.json: a requirement it doesn't meet.
  const unmet = (dir) => editText(join(dir, 'composer.json'), (text) => text.replace('"acme/meta": "^1.0"', '"acme/meta": "^1.0",\n        "acme/missing": "^1.0"'))
  lockSays(unmet, /^composer\.lock: composerJson\.require\["acme\/missing"\]: /u)
  // Refused without an installed.json too.
  lockSays((dir) => {
    withoutInstalledJson(dir)
    unmet(dir)
  }, /^composer\.lock: composerJson\.require\["acme\/missing"\]: /u)
})

test('bucketizePhpSources and loadLaravelProviderFiles take the packages from composer.lock alone', (t) => {
  withLockFixture(withoutInstalledJson, (dir) => {
    const sources = new Map([
      ['index.php', '<?php'],
      ['vendor/acme/laravel-ext/src/ExtServiceProvider.php', '<?php'],
      ['vendor/acme/legacy/Acme/Legacy/Thing.php', '<?php'],
    ])
    const modules = bucketsOf(sources, composerClassifier(dir, { name: 'php-bundle', version: '0.0.0' }))
    t.assert.deepStrictEqual(
      [...modules].map(([at, { name, version, ecosystem }]) => [at, name, version, ecosystem]),
      [
        ['.', 'acme/app', '0.0.0', undefined],
        ['vendor/acme/laravel-ext', 'acme/laravel-ext', 'v2.0.1', 'composer'],
        ['vendor/acme/legacy/Acme/Legacy', 'acme/legacy', '1.0.0', 'composer'],
      ],
    )
    t.assert.deepStrictEqual(loadLaravelProviderFiles(dir, loadComposerAutoload(dir)), ['vendor/acme/laravel-ext/src/ExtServiceProvider.php'])
  })
})

test('loadComposerAutoload merges composer.json and generated maps into baseDir-relative paths', (t) => {
  const a = loadComposerAutoload(composer)
  // PSR-4: App\ from composer.json + generated; Vendor\Acme\ from generated only.
  t.assert.ok(a.psr4.get('App\\').includes('src'))
  t.assert.deepStrictEqual(a.psr4.get('Vendor\\Acme\\'), ['vendor/acme/lib/src'])
  // classmap: exact FQCN -> file, with the doubled backslashes unescaped.
  t.assert.equal(a.classmap.get('Legacy\\Thing'), 'src/Legacy/Thing.php')
  t.assert.equal(a.classmap.get('App\\Orphan'), 'src/Orphan.php')
  // files: unconditional autoload entry.
  t.assert.ok(a.files.includes('src/helpers.php'))
  // PSR-4 dir lists are de-duplicated (App\ is in both composer.json and the
  // generated map).
  t.assert.deepStrictEqual(a.psr4.get('App\\'), ['src'])
})

test('loadComposerAutoload drops autoload paths that escape the project root', (t) => {
  // composer.json autoload entries with interior `..` (e.g. `src/../../../etc`)
  // must not let the bundler read files outside the project.
  const a = loadComposerAutoload(join(fixtures, 'escape'))
  t.assert.deepStrictEqual(a.psr4.get('App\\'), ['src'])
  t.assert.deepStrictEqual(a.psr4.get('Bad\\'), []) // escaping dir rejected
  t.assert.ok(a.files.includes('src/helpers.php'))
  t.assert.ok(!a.files.some((f) => f.includes('etc') || f.includes('..'))) // escaping file rejected
})

test('resolveClassFile resolves via PSR-4 (root and vendor prefixes)', (t) => {
  const a = loadComposerAutoload(composer)
  t.assert.equal(resolveClassFile('App\\Repo\\UserRepo', a, composer), 'src/Repo/UserRepo.php')
  t.assert.equal(resolveClassFile('Vendor\\Acme\\Client', a, composer), 'vendor/acme/lib/src/Client.php')
})

test('resolveClassFile resolves via the classmap', (t) => {
  const a = loadComposerAutoload(composer)
  t.assert.equal(resolveClassFile('Legacy\\Thing', a, composer), 'src/Legacy/Thing.php')
})

test('resolveClassFile resolves via PSR-0 (namespace and underscores map to directories)', (t) => {
  // Synthetic PSR-0 prefix pointing at src/: `Legacy_Thing` -> src/Legacy/Thing.php.
  const a = { psr4: new Map(), psr0: new Map([['Legacy_', ['src']]]), classmap: new Map(), files: [] }
  t.assert.equal(resolveClassFile('Legacy_Thing', a, composer), 'src/Legacy/Thing.php')
})

test('resolveClassFile returns null when a PSR-4 prefix matches but the file is absent', (t) => {
  const a = loadComposerAutoload(composer)
  t.assert.equal(resolveClassFile('App\\DoesNotExist', a, composer), null)
})

test('resolveClassFile returns null for a class in no autoload map', (t) => {
  const a = loadComposerAutoload(composer)
  t.assert.equal(resolveClassFile('Totally\\Unknown', a, composer), null)
})

test('resolveClassFile falls back from a longer PSR-4 prefix to a shorter one', (t) => {
  // Composer tries prefixes longest-first but continues to a shorter prefix
  // when the file isn't under the longer one's directories.
  const a = {
    psr4: new Map([['App\\Repo\\', ['nonexistent']], ['App\\', ['src']]]),
    psr0: new Map(),
    classmap: new Map(),
    files: [],
  }
  t.assert.equal(resolveClassFile('App\\Repo\\UserRepo', a, composer), 'src/Repo/UserRepo.php')
})

test('phpClassDependencies captures every member of a union/intersection type', (t) => {
  const t1 = phpClassDependencies('<?php namespace App; class X { function f(Foo|Bar $a) {} }')
  t.assert.ok(t1.has('App\\Foo') && t1.has('App\\Bar'))
  const t2 = phpClassDependencies('<?php namespace App; class X { function f(): R1|R2 { return new R1(); } }')
  t.assert.ok(t2.has('App\\R1') && t2.has('App\\R2'))
  const t3 = phpClassDependencies('<?php namespace App; class X { function f(A&B $a) {} }')
  t.assert.ok(t3.has('App\\A') && t3.has('App\\B'))
  const t4 = phpClassDependencies('<?php namespace App; class X { function f(): ?Foo {} }')
  t.assert.ok(t4.has('App\\Foo')) // nullable marker stripped
})

test('phpClassDependencies captures catch types with and without a variable (PHP 8)', (t) => {
  // Symfony's PropertyAccessor references AccessException only in `catch (AccessException|UnexpectedTypeException)`.
  const deps = phpClassDependencies([
    '<?php',
    'namespace App;',
    'use App\\Exception\\AccessException;',
    'class X {',
    '  function f() {',
    '    try {} catch (AccessException|\\RuntimeException) {}',
    '    try {} catch (One $e) {}',
    '    try {} catch (Two | Three $e) {}',
    '    try {} catch (Four) {}',
    '  }',
    '}',
  ].join('\n'))
  for (const fqcn of ['App\\Exception\\AccessException', 'RuntimeException', 'App\\One', 'App\\Two', 'App\\Three', 'App\\Four']) {
    t.assert.ok(deps.has(fqcn), fqcn)
  }
})

test('phpClassDependencies does not emit bogus refs for keywords before a $var or after new', (t) => {
  const deps = phpClassDependencies('<?php namespace App; class X { function f($xs) { foreach ($xs as $x) {} return new class extends Base {}; } }')
  t.assert.ok(deps.has('App\\Base'))
  t.assert.ok(!deps.has('App\\as'))
  t.assert.ok(!deps.has('App\\class'))
})

test('phpClassDependencies resolves references but not unused `use` imports', (t) => {
  const src = [
    '<?php',
    'namespace App;',
    'use App\\Repo\\UserRepo;',
    'use App\\Unused\\Ghost;', // imported, never referenced below
    'class Service {',
    '  public function run() {',
    '    $r = new UserRepo();',
    '    return Helper::greet();', // same-namespace, no `use`
    '  }',
    '}',
  ].join('\n')
  const deps = phpClassDependencies(src)
  t.assert.ok(deps.has('App\\Repo\\UserRepo'))
  t.assert.ok(deps.has('App\\Helper'))
  t.assert.ok(!deps.has('App\\Unused\\Ghost'), 'an unused `use` import must not be a dependency')
})

test('phpClassDependencies resolves fully-qualified names and skips self/static/parent', (t) => {
  const src = [
    '<?php',
    'namespace App;',
    'function f() {',
    '  $x = new \\Vendor\\Thing();',
    '  $y = new self();',
    '  return static::make();',
    '}',
  ].join('\n')
  const deps = phpClassDependencies(src)
  t.assert.ok(deps.has('Vendor\\Thing'))
  t.assert.ok(!deps.has('self'))
  t.assert.ok(!deps.has('App\\self'))
  t.assert.ok(!deps.has('static'))
})

test('phpClassDependencies treats an in-class trait `use` as a reference', (t) => {
  const src = [
    '<?php',
    'namespace App;',
    'use App\\Concerns\\Sluggable;', // top-level import (alias only)
    'class Post {',
    '  use Sluggable;', // trait use -> reference, resolved via the alias
    '  use \\App\\Concerns\\Timestamped;', // fully-qualified trait use
    '}',
  ].join('\n')
  const deps = phpClassDependencies(src)
  t.assert.ok(deps.has('App\\Concerns\\Sluggable'))
  t.assert.ok(deps.has('App\\Concerns\\Timestamped'))
})

test('phpClassDependencies ignores class-like tokens inside strings, comments and heredocs', (t) => {
  const src = [
    '<?php',
    'namespace App;',
    'class X {',
    '  public function f() {',
    '    $a = "new App\\\\Bar";', // inside a string
    '    // new App\\Baz();', // inside a comment',
    '    $sql = <<<SQL',
    '      new App\\Qux()',
    'SQL;',
    '    return new Real();',
    '  }',
    '}',
  ].join('\n')
  const deps = phpClassDependencies(src)
  t.assert.ok(deps.has('App\\Real'))
  t.assert.ok(!deps.has('App\\Bar'))
  t.assert.ok(!deps.has('App\\Baz'))
  t.assert.ok(!deps.has('App\\Qux'))
})

test('extractPhpImports climbs dirname(__FILE__, N) N - 1 levels from the file\'s dir, and survives any level', (t) => {
  t.assert.deepStrictEqual(extractPhpImports("<?php require dirname(__FILE__, 2) . '/config.php';"), ['../config.php'])
  t.assert.deepStrictEqual(extractPhpImports("<?php require dirname(__DIR__, 0) . '/config.php';"), [])
  const [deep] = extractPhpImports("<?php require dirname(__DIR__, 1000000000) . '/config.php';")
  t.assert.ok(deep.startsWith('../../'), 'a level past any depth escapes, as PHP climbs to the root')
})

test('loadComposerAutoload refuses an autoload.files that is no list of strings', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'stasis-php-shape-'))
  try {
    writeFileSync(join(tmp, 'composer.json'), JSON.stringify({ autoload: { files: 'ab' } }))
    t.assert.throws(() => loadComposerAutoload(tmp), { message: 'composer.json: autoload.files must be a list of strings' })
    writeFileSync(join(tmp, 'composer.json'), JSON.stringify({ config: { 'vendor-dir': ['v'] } }))
    t.assert.throws(() => loadComposerAutoload(tmp), { message: 'composer.json: config.vendor-dir must be a string' })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('loadLaravelProviderFiles takes providers given as a JSON object, as PHP decodes it to an array', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'stasis-php-providers-'))
  try {
    writeFileSync(join(tmp, 'composer.json'), JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } }, extra: { laravel: { providers: { main: 'App\\Providers\\Main' } } } }))
    mkdirSync(join(tmp, 'app', 'Providers'), { recursive: true })
    writeFileSync(join(tmp, 'app', 'Providers', 'Main.php'), '<?php namespace App\\Providers; class Main {}\n')
    t.assert.deepStrictEqual(loadLaravelProviderFiles(tmp, loadComposerAutoload(tmp), []), ['app/Providers/Main.php'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
