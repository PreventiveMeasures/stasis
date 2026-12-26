import { test } from 'node:test'
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
import { fixturePath, readJson, writeJson, writeTree } from './files.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'
import { captureWarnings, captureWarningsAsync } from './warnings.helper.js'

const basic = fixturePath('php-bundle/basic')
const composer = fixturePath('php-bundle/composer')

// --- includes ---

// Each PHP source -> the files it includes.
for (const [behaviour, sources] of Object.entries({
  'normalises a __DIR__-relative require to a ./ specifier': {
    "require_once __DIR__ . '/B.php';": ['./B.php'],
    'require_once __DIR__ . "/B.php";': ['./B.php'],
    "require __DIR__.'/lib/X.php';": ['./lib/X.php'],
  },
  'handles the legacy dirname(__FILE__) form': {
    "include dirname(__FILE__) . '/Bar.php';": ['./Bar.php'],
    'include dirname( __FILE__ )."/Bar.php";': ['./Bar.php'],
  },
  'resolves dirname(__DIR__) and dirname(__DIR__, N) includes': {
    "<?php require dirname(__DIR__) . '/bootstrap.php';": ['../bootstrap.php'],
    "<?php require dirname(__DIR__, 2) . '/config/app.php';": ['../../config/app.php'],
  },
  'returns bare specifiers verbatim': {
    "require 'helpers.php';": ['helpers.php'],
    "include_once 'lib/Util.php';": ['lib/Util.php'],
  },
  'accepts the parenthesised call form': {
    "require(__DIR__ . '/B.php');": ['./B.php'],
    "require('helpers.php');": ['helpers.php'],
  },
  'finds every include in a file, in source order': {
    "<?php\nrequire_once __DIR__ . '/A.php';\ninclude 'B.php';\nrequire __DIR__ . '/sub/C.php';\n": ['./A.php', 'B.php', './sub/C.php'],
  },
  'ignores method calls and scope resolutions named like the keywords': {
    "$loader->require('x.php');": [],
    "Autoloader::include('y.php');": [],
  },
  'does not match a keyword embedded in a longer identifier': {
    "requireConfig('x.php');": [],
    "$x = include_once_helper('y.php');": [],
  },
  'ignores require keywords inside a heredoc': {
    "<?php\n$sql = <<<SQL\nrequire 'not-an-include.php';\nSQL;\nrequire __DIR__ . '/real.php';": ['./real.php'],
  },
  'reads inline HTML as no code, and a `?>` as ending a line comment': {
    // The apostrophe opens no string running into the next PHP block.
    "<p>Don't miss our sale</p>\n<?php require __DIR__ . '/footer.php'; ?>\n": ['./footer.php'],
    "<?php // note ?> it's html\n<?php require 'a.php'; ?>": ['a.php'],
    "<?php # note ?> it's html\n<?= include 'b.php' ?><? require 'c.php' ?>": ['b.php', 'c.php'],
    // A `?>` in a string, a block comment or a heredoc closes nothing; HTML names nothing.
    "<?php $s = '?>'; /* ?> */ require 'd.php'; ?>\n<p>require 'not.php';</p>": ['d.php'],
    "<?php\necho <<<EOT\n?> require 'in.php'\nEOT;\nrequire 'e.php';\n": ['e.php'],
    '<?php $o = `echo ?>`; require "f.php";\n': ['f.php'],
    // A `?>` misread in a nested interpolation hides nothing: the file as is is read too.
    '<?php $s = "{$o->f("?>")}"; require "g.php";\n': ['g.php'],
  },
  'ignores require/include keywords that are string values (method blacklists)': {
    // Mockery's MockConfigurationBuilder: the `, ` after 'require' is no specifier.
    "<?php\n$blackListed = array(\n    '__construct',\n    'require', 'require_once', 'include', 'include_once',\n);\nrequire __DIR__ . '/Real.php';": ['./Real.php'],
  },
  'ignores include keywords inside comments and strings': {
    "<?php\n// require 'commented.php';\n$msg = \"you must require 'embedded.php' first\";\n/* include 'block.php' */\ninclude 'real.php';": ['real.php'],
  },
  // Its static directory is offered instead: extractPhpImportDirs.
  'does not extract a file from a dynamic include': {
    "<?php require __DIR__ . '/data/' . $lang . '.php';": [],
    '<?php require __DIR__ . "/views/$view.php";': [],
    '<?php require $base . "/x.php";': [],
    '<?php require $path;': [],
  },
  'concatenates consecutive static string literals': {
    "<?php require __DIR__ . '/a' . '/b.php';": ['./a/b.php'],
    "<?php require __DIR__ . '' . '/x.php';": ['./x.php'],
    "<?php require __DIR__ . '/data/ascii.php';": ['./data/ascii.php'],
    // Single quotes never interpolate, so the `$` is part of the path.
    "<?php require __DIR__ . '/v/$x.php';": ['./v/$x.php'],
  },
})) {
  test(`extractPhpImports ${behaviour}`, (t) => {
    for (const [source, specs] of Object.entries(sources)) t.assert.deepStrictEqual(extractPhpImports(source), specs, source)
  })
}

test('extractPhpImports climbs dirname(__FILE__, N) N - 1 levels from the file\'s dir, and survives any level', (t) => {
  t.assert.deepStrictEqual(extractPhpImports("<?php require dirname(__FILE__, 2) . '/config.php';"), ['../config.php'])
  t.assert.deepStrictEqual(extractPhpImports("<?php require dirname(__DIR__, 0) . '/config.php';"), [])
  const [deep] = extractPhpImports("<?php require dirname(__DIR__, 1000000000) . '/config.php';")
  t.assert.ok(deep.startsWith('../../'), 'a level past any depth escapes, as PHP climbs to the root')
})

// These hang where a backtracking regex reads the source.
test('the non-code lexer is linear on adversarial unterminated input (ReDoS guard)', (t) => {
  t.assert.deepStrictEqual(extractPhpImports(`<?php ${'<<<X\n'.repeat(80000)}`), [])
  t.assert.deepStrictEqual(extractPhpImports(`<?php ${'"a\\"'.repeat(80000)}`), [])
})

test('phpClassDependencies is linear on a token before a long blanked run (ReDoS guard)', (t) => {
  // Comments, heredocs and strings are blanked before the scan, so a token may stand before a long blank run.
  t.assert.deepStrictEqual([...phpClassDependencies(`<?php foo ${' '.repeat(50000)}`)], [])
  t.assert.deepStrictEqual([...phpClassDependencies(`<?php try {} catch (${' '.repeat(50000)})`)], [])
  t.assert.deepStrictEqual([...phpClassDependencies(`<?php ${'<<<X\n'.repeat(50000)}`)], [])
})

test('extractPhpImportDirs offers the static directory of a dynamic include', (t) => {
  for (const [source, dirs] of Object.entries({
    '<?php require __DIR__ . "/../../resources/views/components/$view.php";': ['../../resources/views/components'], // Laravel's
    '<?php require __DIR__ . "/views/{$view}.php";': ['./views'],
    "<?php require __DIR__ . '/data/' . $lang . '.php';": ['./data'],
    '<?php require $base . "/views/$v.php";': [], // starts with a variable: no static directory
    "<?php require __DIR__ . '/data/ascii.php';": [], // fully static: a file
  })) {
    t.assert.deepStrictEqual(extractPhpImportDirs(source), dirs, source)
  }
})

test('extractPhpPathRefs finds dir-anchored .php paths used outside a require', (t) => {
  // Laravel's bootstrap/app.php passes the route files as arguments.
  const app = `<?php
    return Application::configure(basePath: dirname(__DIR__))
      ->withRouting(
        web: __DIR__ . '/../routes/web.php',
        api: __DIR__ . '/../routes/api.php',
        health: '/up',
      );`
  t.assert.deepStrictEqual(extractPhpPathRefs(app), [
    { spec: '../routes/web.php', anchor: 'file' },
    { spec: '../routes/api.php', anchor: 'file' },
  ])
  t.assert.deepStrictEqual(extractPhpPathRefs("<?php $x = 'config/app.php';"), []) // not dir-anchored
})

test('extractPhpPathRefs resolves Laravel path helpers against the project root', (t) => {
  for (const [source, specs] of Object.entries({
    "<?php require base_path('routes/channels.php');": ['routes/channels.php'],
    "<?php $c = config_path('app.php');": ['config/app.php'], // the other helpers prepend their directory
    "<?php require app_path('Helpers.php');": ['app/Helpers.php'],
    "<?php require base_path('routes/' . $f);": [], // dynamic
  })) {
    t.assert.deepStrictEqual(extractPhpPathRefs(source), specs.map((spec) => ({ spec, anchor: 'root' })), source)
  }
})

// Each specifier, the file including it, and the project on disk, if any -> the file it names.
for (const [behaviour, specs] of Object.entries({
  'resolves ./ and ../ against the including file': [
    ['./B.php', 'src/A.php', undefined, 'src/B.php'],
    ['../lib/C.php', 'src/sub/A.php', undefined, 'src/lib/C.php'],
  ],
  'returns null when relative traversal escapes the root': [
    ['../X.php', 'A.php', undefined, null],
    ['../../X.php', 'src/A.php', undefined, null],
  ],
  'resolves a bare specifier file-relative when it exists on disk': [['B.php', 'src/A.php', { baseDir: basic }, 'src/B.php']],
  'falls back to project-relative for a bare specifier': [['src/B.php', 'src/A.php', { baseDir: basic }, 'src/B.php']],
  'returns null for a bare specifier that exists nowhere': [['nope.php', 'src/A.php', { baseDir: basic }, null]],
  'rejects absolute specifiers': [['/etc/passwd', 'src/A.php', { baseDir: basic }, null]],
  'rejects bare specifiers that escape baseDir via ..': [['foo/../../etc/passwd', 'src/A.php', { baseDir: basic }, null]],
  'returns null for bare specifiers without baseDir': [
    ['B.php', 'src/A.php', undefined, null],
    ['src/B.php', 'src/A.php', undefined, null],
  ],
})) {
  test(`resolvePhpImport ${behaviour}`, (t) => {
    for (const [spec, from, project, file] of specs) t.assert.equal(resolvePhpImport(spec, from, project), file, `${spec} from ${from}`)
  })
}

// secret.php outside the project proj.
const ESCAPE_TREE = { 'secret.php': '<?php\n', 'proj/lib/B.php': '<?php\n', 'proj/src/A.php': '<?php\n' }

test('resolvePhpImport and resolvePhpDir refuse a specifier holding \\, rather than take it for another path', withTmp((t, tmp) => {
  writeTree(tmp, ESCAPE_TREE)
  const baseDir = join(tmp, 'proj')
  const refused = { message: /\[loader\.php\] path holds a '\\', which stasis refuses: .* \(from src\/A\.php\)$/u }
  // Not a separator off Windows, and no name stasis bundles holds one: an escape through it, an
  // in-project path through it, and a literal name alike.
  for (const spec of ['a\\..\\..\\secret.php', 'lib\\x\\..\\B.php', '.\\..\\..\\secret.php', '..\\lib\\B.php', 'foo\\bar.php']) {
    t.assert.throws(() => resolvePhpImport(spec, 'src/A.php', { baseDir }), refused, spec)
  }
  for (const spec of ['a\\..\\..', 'lib\\x\\..', '..\\lib']) t.assert.throws(() => resolvePhpDir(spec, 'src/A.php', baseDir), refused, spec)
}))

test('collectPhpFilesFromDisk refuses an include holding \\, even one that names an existing file', withTmp(async (t, tmp) => {
  const baseDir = join(tmp, 'proj')
  const includes = ['"a\\\\..\\\\..\\\\secret.php"', '__DIR__ . "\\\\..\\\\lib\\\\B.php"', "'../lib/B\\C.php'"]
  writeTree(tmp, { ...ESCAPE_TREE, 'proj/lib/B\\C.php': '<?php\n' }) // a name with a literal backslash
  writeTree(baseDir, Object.fromEntries(includes.map((include, i) => [`src/A${i}.php`, `<?php\nrequire ${include};\n`])))
  await Promise.all(includes.map((include, i) =>
    t.assert.rejects(() => collectPhpFilesFromDisk(baseDir, [`src/A${i}.php`]), { message: /path holds a '\\'/u }, include)))
}))

test('resolvePhpDir resolves an existing directory and rejects a missing one', (t) => {
  for (const [spec, from, dir] of [
    ['./src', 'index.php', 'src'],
    ['./vendor/acme', 'index.php', 'vendor/acme'],
    ['./Repo', 'src/Service.php', 'src/Repo'],
    ['./nope', 'index.php', null],
    ['./src/Service.php', 'index.php', null], // a file
  ]) {
    t.assert.equal(resolvePhpDir(spec, from, composer), dir, `${spec} from ${from}`)
  }
})

// --- the walk, and the tree ---

// Each fixture project and its entries -> the files collected, and what is warned of.
for (const [behaviour, project, entries, files, warned = []] of [
  ['walks __DIR__ includes starting from entries', 'basic', ['src/A.php'], ['src/A.php', 'src/B.php']],
  ['follows ../ includes across subdirectories', 'nested', ['src/A.php'], ['src/A.php', 'src/C.php', 'src/sub/B.php']],
  ['loads each shared file once', 'shared', ['src/A.php', 'src/B.php'], ['src/A.php', 'src/B.php', 'src/Shared.php']],
  ['resolves bare includes file- and project-relative', 'bare', ['index.php'], ['helpers.php', 'index.php', 'lib/Util.php']],
  ['skips a directory-valued include without crashing (EISDIR)', 'eisdir', ['index.php'], ['index.php'], ['[loader.php] Missing import: lib']],
  // modules/ holds a file that is not .php too.
  ['bundles every .php in the static dir of a dynamic include', 'dynamic-include', ['index.php'], ['bootstrap.php', 'index.php', 'modules/admin.php', 'modules/default.php']],
  ['warns and skips a missing include', 'missing', ['src/A.php'], ['src/A.php'], ['[loader.php] Missing import: src/Nope.php']],
]) {
  test(`collectPhpFilesFromDisk ${behaviour}`, async (t) => {
    const { result: sources, warnings } = await captureWarningsAsync(() => collectPhpFilesFromDisk(fixturePath('php-bundle', project), entries))
    t.assert.deepStrictEqual([...sources.keys()].toSorted(), files)
    t.assert.deepStrictEqual(warnings, warned)
  })
}

test('buildPhpTree returns sources, resolutions, and a missing-imports list', async (t) => {
  const sources = await collectPhpFilesFromDisk(basic, ['src/A.php'])
  t.assert.deepStrictEqual(buildPhpTree(sources, { baseDir: basic }), {
    sources,
    resolutions: new Map([['src/A.php', new Map([['./B.php', 'src/B.php']])], ['src/B.php', new Map()]]),
    missing: [],
  })
})

test('buildPhpTree records unresolved includes in `missing`', async (t) => {
  const baseDir = fixturePath('php-bundle/missing')
  const { result: sources } = await captureWarningsAsync(() => collectPhpFilesFromDisk(baseDir, ['src/A.php']))
  const { result: tree, warnings } = captureWarnings(() => buildPhpTree(sources, { baseDir }))
  t.assert.deepStrictEqual(tree.missing, [{ spec: './Nope.php', from: 'src/A.php' }])
  t.assert.equal(tree.resolutions.get('src/A.php').size, 0)
  t.assert.deepStrictEqual(warnings, ['[loader.php] Missing import: ./Nope.php from src/A.php'])
})

// --- Composer packages: composer.lock, and vendor/composer/installed.json ---

// The buckets the files `paths` of `baseDir` go into, each as [directory, name, version, ecosystem, files].
const buckets = (baseDir, paths) => {
  const modules = bucketsOf(new Map(paths.map((path) => [path, '<?php'])), composerClassifier(baseDir, { name: 'php-bundle', version: '0.0.0' }))
  return [...modules].map(([dir, { name, version, ecosystem, files }]) => [dir, name, version, ecosystem, Object.keys(files)])
}

test('bucketizePhpSources groups vendor packages with name+version from composer.json/installed.json', (t) => {
  t.assert.deepStrictEqual(buckets(composer, ['index.php', 'src/Service.php', 'vendor/acme/lib/src/Client.php', 'vendor/autoload.php']), [
    // What no package's composer.json is above, the autoloader included. No `ecosystem`: not a dependency.
    ['.', 'acme/app', '0.0.0', undefined, ['index.php', 'src/Service.php', 'vendor/autoload.php']],
    ['vendor/acme/lib', 'acme/lib', '1.4.2', 'composer', ['src/Client.php']],
  ])
})

test('bucketizePhpSources falls back to the placeholder identity with no composer.json', (t) => {
  t.assert.deepStrictEqual(buckets(basic, ['src/A.php']), [['.', 'php-bundle', '0.0.0', undefined, ['src/A.php']]])
})

// composer-lock is `composer install` of Composer 2.8 (its path repositories mirrored into vendor,
// then removed; vendor/composer trimmed to installed.json and the autoload maps): a library, a
// Laravel package, a target-dir one, a metapackage, and a package of require-dev.
const composerLock = fixturePath('php-bundle/composer-lock')
const lockedPackages = [
  ['acme/laravel-ext', 'v2.0.1', 'vendor/acme/laravel-ext'],
  ['acme/legacy', '1.0.0', 'vendor/acme/legacy/Acme/Legacy'], // under its target-dir
  ['acme/lib', '1.4.2', 'vendor/acme/lib'],
  ['acme/meta', '1.0.0', null], // a metapackage installs no files
  ['acme/testkit', '0.3.0', 'vendor/acme/testkit'], // of packages-dev
]
const packagesOf = (dir) => loadComposerPackages(dir).map(({ name, version, dir: at }) => [name, version, at])

const INSTALLED = 'vendor/composer/installed.json'
// The file `rel` of `dir`, rewritten as `edit` returns it of what it is.
const editText = (dir, rel, edit) => writeFileSync(join(dir, rel), edit(readFileSync(join(dir, rel), 'utf8')))
const packageOf = (json, name) => json.packages.find((p) => p.name === name)
const withoutPackage = (json, name) => ({ ...json, packages: json.packages.filter((p) => p.name !== name) })

test('loadComposerPackages reads composer.lock, held to the identical installed.json, which says where each package is', (t) => {
  t.assert.deepStrictEqual(packagesOf(composerLock), lockedPackages)
  const ext = loadComposerPackages(composerLock).find((p) => p.name === 'acme/laravel-ext')
  t.assert.deepStrictEqual(ext.extra.laravel.providers, ['Acme\\LaravelExt\\ExtServiceProvider'])
})

test('loadComposerPackages works from composer.lock alone, each package where Composer installs it', withCopy(composerLock, (t, dir) => {
  rmSync(join(dir, INSTALLED))
  t.assert.deepStrictEqual(packagesOf(dir), lockedPackages)
  // Under composer.json's vendor-dir.
  mkdirSync(join(dir, 'lib'))
  renameSync(join(dir, 'vendor'), join(dir, 'lib/vendor'))
  editText(dir, 'composer.json', (text) => text.replace('"autoload": {', '"config": {\n        "vendor-dir": "lib/vendor"\n    },\n    "autoload": {'))
  t.assert.deepStrictEqual(packagesOf(dir), lockedPackages.map(([name, version, at]) => [name, version, at && `lib/${at}`]))
}))

test('loadComposerPackages takes each package where installed.json says, as an installer plugin may put one', withCopy(composerLock, (t, dir) => {
  const json = readJson(join(dir, INSTALLED))
  packageOf(json, 'acme/lib')['install-path'] = '../../web/lib'
  writeJson(join(dir, INSTALLED), json)
  t.assert.deepStrictEqual(packagesOf(dir), lockedPackages.map((p) => (p[0] === 'acme/lib' ? ['acme/lib', '1.4.2', 'web/lib'] : p)))
}))

test('loadComposerPackages takes the install of composer.lock without dev, which leaves out packages-dev', withCopy(composerLock, (t, dir) => {
  writeJson(join(dir, INSTALLED), { ...withoutPackage(readJson(join(dir, INSTALLED)), 'acme/testkit'), dev: false, 'dev-package-names': [] })
  t.assert.deepStrictEqual(packagesOf(dir), lockedPackages.filter(([name]) => name !== 'acme/testkit'))
}))

test('loadComposerPackages refuses an installed.json that is not the install of composer.lock', withCopy(composerLock, (t, dir) => {
  const installed = readJson(join(dir, INSTALLED))
  // The installed.json `edit` returns, given the fixture's.
  const refused = (edit, detail) => {
    writeJson(join(dir, INSTALLED), edit(structuredClone(installed)))
    t.assert.throws(() => loadComposerPackages(dir), { message: `${INSTALLED} is not the install of composer.lock: ${detail}; remove vendor and run \`composer install\`` })
  }
  // The fixture's, with its acme/lib as `edit` leaves it.
  const refusedLib = (edit, detail) => refused((json) => {
    edit(packageOf(json, 'acme/lib'))
    return json
  }, detail)
  refusedLib((p) => { p.version = '1.4.1' }, 'acme/lib is installed at "1.4.1", and locked at 1.4.2')
  refusedLib((p) => { p.dist.reference = 'f'.repeat(40) }, 'acme/lib\'s "dist" is not as locked')
  // What `composer install` leaves as it is, of a package installed at the version and reference
  // locked: identical is identical all the same.
  refusedLib((p) => { p.description = 'A library, edited' }, 'acme/lib\'s "description" is not as locked')
  refusedLib((p) => { p.license = ['MIT'] }, 'acme/lib\'s "license" is not as locked')
  refusedLib((p) => { delete p.autoload }, 'acme/lib\'s "autoload" is not as locked')
  refused((json) => withoutPackage(json, 'acme/lib'), 'acme/lib is locked, and not installed')
  refused((json) => ({ ...json, packages: [...json.packages, { name: 'acme/other', version: '1.0.0' }] }), '"acme/other" is installed, and not locked')
  refused((json) => ({ ...json, packages: [...json.packages, packageOf(json, 'acme/lib')] }), 'acme/lib is installed twice')
  refused((json) => ({ ...json, dev: false }), 'acme/testkit is installed, and locked in packages-dev, which an install without dev leaves out')
  refused((json) => ({ ...json, 'dev-package-names': [] }), "its dev-package-names are not the names of the lockfile's packages-dev installed")
  refused((json) => json.packages, 'it is not as Composer 2 writes one, { packages, dev, dev-package-names }') // Composer 1's list
  refused((json) => ({ ...json, extra: true }), 'it is not as Composer 2 writes one, { packages, dev, dev-package-names }')

  writeFileSync(join(dir, INSTALLED), '{ "packages": [')
  t.assert.throws(() => loadComposerPackages(dir), { message: `${INSTALLED}: not JSON` })
}))

test('loadComposerPackages compares integers as PHP holds them, past 2^53 too', withCopy(composerLock, (t, dir) => {
  // 2^53 + 1, which a JavaScript number reads as 2^53.
  editText(dir, 'composer.lock', (text) => text.replace('"laravel": {', '"n": 9007199254740993,\n                "laravel": {'))
  editText(dir, INSTALLED, (text) => text.replace('"laravel": {', '"n": 9007199254740993, "laravel": {'))
  t.assert.deepStrictEqual(packagesOf(dir), lockedPackages)
  editText(dir, INSTALLED, (text) => text.replace('9007199254740993', '9007199254740992'))
  t.assert.throws(() => loadComposerPackages(dir), { message: /acme\/laravel-ext's "extra" is not as locked/u })
}))

test('loadComposerPackages refuses a composer.lock that @preventive/lockfile refuses, saying so', withCopy(composerLock, (t, dir) => {
  const refused = (message) => t.assert.throws(() => loadComposerPackages(dir), { name: 'LockfileError', message })
  // Composer 1's.
  editText(dir, 'composer.lock', (text) => text.replace('"plugin-api-version": "2.6.0"', '"plugin-api-version": "1.1.0"'))
  refused(/^composer\.lock: plugin-api-version: /u)
  // Not as `composer install` reads it beside composer.json: a requirement it doesn't meet.
  cpSync(join(composerLock, 'composer.lock'), join(dir, 'composer.lock'))
  editText(dir, 'composer.json', (text) => text.replace('"acme/meta": "^1.0"', '"acme/meta": "^1.0",\n        "acme/missing": "^1.0"'))
  refused(/^composer\.lock: composerJson\.require\["acme\/missing"\]: /u)
  // Without an installed.json too.
  rmSync(join(dir, INSTALLED))
  refused(/^composer\.lock: composerJson\.require\["acme\/missing"\]: /u)
}))

test('bucketizePhpSources and loadLaravelProviderFiles take the packages from composer.lock alone', withCopy(composerLock, (t, dir) => {
  rmSync(join(dir, INSTALLED))
  t.assert.deepStrictEqual(buckets(dir, ['index.php', 'vendor/acme/laravel-ext/src/ExtServiceProvider.php', 'vendor/acme/legacy/Acme/Legacy/Thing.php']), [
    ['.', 'acme/app', '0.0.0', undefined, ['index.php']],
    ['vendor/acme/laravel-ext', 'acme/laravel-ext', 'v2.0.1', 'composer', ['src/ExtServiceProvider.php']],
    ['vendor/acme/legacy/Acme/Legacy', 'acme/legacy', '1.0.0', 'composer', ['Thing.php']],
  ])
  t.assert.deepStrictEqual(loadLaravelProviderFiles(dir, loadComposerAutoload(dir)), ['vendor/acme/laravel-ext/src/ExtServiceProvider.php'])
}))

// --- Laravel providers ---

test('loadLaravelProviderFiles discovers vendor (installed.json) and app (bootstrap) providers', (t) => {
  const baseDir = fixturePath('php-bundle/laravel-providers')
  t.assert.deepStrictEqual(loadLaravelProviderFiles(baseDir, loadComposerAutoload(baseDir)).toSorted(), [
    'bootstrap/providers.php', // Laravel 11's list of the app's own
    'vendor/spatie/laravel-ignition/src/IgnitionServiceProvider.php',
  ])
})

test('loadLaravelProviderFiles returns no provider classes without an autoload config', (t) => {
  t.assert.deepStrictEqual(loadLaravelProviderFiles(basic, null), [])
})

test('loadLaravelProviderFiles takes providers given as a JSON object, as PHP decodes it to an array', withTmp((t, tmp) => {
  writeTree(tmp, {
    'composer.json': { autoload: { 'psr-4': { 'App\\': 'app/' } }, extra: { laravel: { providers: { main: 'App\\Providers\\Main' } } } },
    'app/Providers/Main.php': '<?php namespace App\\Providers; class Main {}\n',
  })
  t.assert.deepStrictEqual(loadLaravelProviderFiles(tmp, loadComposerAutoload(tmp), []), ['app/Providers/Main.php'])
}))

// --- Composer autoload ---

test('loadComposerAutoload returns null for a project with no Composer config', (t) => {
  t.assert.equal(loadComposerAutoload(basic), null)
})

test('loadComposerAutoload merges composer.json and generated maps into baseDir-relative paths', (t) => {
  t.assert.deepStrictEqual(loadComposerAutoload(composer), {
    psr4: new Map([['App\\', ['src']], ['Vendor\\Acme\\', ['vendor/acme/lib/src']]]), // App\ in both, listed once; Vendor\Acme\ generated only
    psr0: new Map(),
    classmap: new Map([['Legacy\\Thing', 'src/Legacy/Thing.php'], ['App\\Orphan', 'src/Orphan.php']]), // the doubled backslashes unescaped
    files: ['src/helpers.php'],
  })
})

test('loadComposerAutoload drops autoload paths that escape the project root', (t) => {
  // composer.json also names `src/../../../../etc` for Bad\, and `src/../../../../etc/passwd` among the files.
  t.assert.deepStrictEqual(loadComposerAutoload(fixturePath('php-bundle/escape')), {
    psr4: new Map([['App\\', ['src']], ['Bad\\', []]]),
    psr0: new Map(),
    classmap: new Map(),
    files: ['src/helpers.php'],
  })
})

test('loadComposerAutoload refuses an autoload.files that is no list of strings', withTmp((t, tmp) => {
  for (const [json, message] of [
    [{ autoload: { files: 'ab' } }, 'composer.json: autoload.files must be a list of strings'],
    [{ config: { 'vendor-dir': ['v'] } }, 'composer.json: config.vendor-dir must be a string'],
  ]) {
    writeJson(join(tmp, 'composer.json'), json)
    t.assert.throws(() => loadComposerAutoload(tmp), { message })
  }
}))

// Autoload maps of the prefixes given.
const prefixes = ({ psr4 = {}, psr0 = {} }) => ({ psr4: new Map(Object.entries(psr4)), psr0: new Map(Object.entries(psr0)), classmap: new Map(), files: [] })
// Each class -> its file in the project `composer`, by that project's own autoload maps unless others are given.
for (const [behaviour, classes, autoload] of [
  ['resolves via PSR-4 (root and vendor prefixes)', { 'App\\Repo\\UserRepo': 'src/Repo/UserRepo.php', 'Vendor\\Acme\\Client': 'vendor/acme/lib/src/Client.php' }],
  ['resolves via the classmap', { 'Legacy\\Thing': 'src/Legacy/Thing.php' }],
  ['resolves via PSR-0 (namespace and underscores map to directories)', { Legacy_Thing: 'src/Legacy/Thing.php' }, prefixes({ psr0: { Legacy_: ['src'] } })],
  ['returns null when a PSR-4 prefix matches but the file is absent', { 'App\\DoesNotExist': null }],
  ['returns null for a class in no autoload map', { 'Totally\\Unknown': null }],
  // As Composer: the longest prefix first, then on to the shorter ones.
  ['falls back from a longer PSR-4 prefix to a shorter one', { 'App\\Repo\\UserRepo': 'src/Repo/UserRepo.php' }, prefixes({ psr4: { 'App\\Repo\\': ['nonexistent'], 'App\\': ['src'] } })],
]) {
  test(`resolveClassFile ${behaviour}`, (t) => {
    const maps = autoload ?? loadComposerAutoload(composer)
    for (const [fqcn, file] of Object.entries(classes)) t.assert.equal(resolveClassFile(fqcn, maps, composer), file, fqcn)
  })
}

// Each PHP source -> every class it depends on.
for (const [behaviour, sources] of Object.entries({
  'captures every member of a union/intersection type': {
    '<?php namespace App; class X { function f(Foo|Bar $a) {} }': ['App\\Foo', 'App\\Bar'],
    '<?php namespace App; class X { function f(): R1|R2 { return new R1(); } }': ['App\\R1', 'App\\R2'],
    '<?php namespace App; class X { function f(A&B $a) {} }': ['App\\A', 'App\\B'],
    '<?php namespace App; class X { function f(): ?Foo {} }': ['App\\Foo'], // the nullable marker stripped
  },
  // Symfony's PropertyAccessor references AccessException only in `catch (AccessException|UnexpectedTypeException)`.
  'captures catch types with and without a variable (PHP 8)': {
    [`<?php
      namespace App;
      use App\\Exception\\AccessException;
      class X {
        function f() {
          try {} catch (AccessException|\\RuntimeException) {}
          try {} catch (One $e) {}
          try {} catch (Two | Three $e) {}
          try {} catch (Four) {}
        }
      }`]: ['App\\Exception\\AccessException', 'RuntimeException', 'App\\One', 'App\\Two', 'App\\Three', 'App\\Four'],
  },
  'does not emit bogus refs for keywords before a $var or after new': {
    '<?php namespace App; class X { function f($xs) { foreach ($xs as $x) {} return new class extends Base {}; } }': ['App\\Base'],
  },
  'resolves references but not unused `use` imports': {
    [`<?php
      namespace App;
      use App\\Repo\\UserRepo;
      use App\\Unused\\Ghost;
      class Service {
        public function run() {
          $r = new UserRepo();
          return Helper::greet();
        }
      }`]: ['App\\Repo\\UserRepo', 'App\\Helper'], // Helper of the same namespace, without a `use`
  },
  'resolves fully-qualified names and skips self/static/parent': {
    '<?php namespace App; function f() { $x = new \\Vendor\\Thing(); $y = new self(); return static::make(); }': ['Vendor\\Thing'],
  },
  'treats an in-class trait `use` as a reference': {
    // The top-level `use` only aliases; the traits are named by that alias, and in full.
    '<?php namespace App; use App\\Concerns\\Sluggable; class Post { use Sluggable; use \\App\\Concerns\\Timestamped; }': ['App\\Concerns\\Sluggable', 'App\\Concerns\\Timestamped'],
  },
  'ignores class-like tokens inside strings, comments and heredocs': {
    '<?php\nnamespace App;\nclass X {\n  public function f() {\n    $a = "new App\\\\Bar";\n    // new App\\Baz();\n    $sql = <<<SQL\n      new App\\Qux()\nSQL;\n    return new Real();\n  }\n}': ['App\\Real'],
  },
})) {
  test(`phpClassDependencies ${behaviour}`, (t) => {
    for (const [source, classes] of Object.entries(sources)) t.assert.deepStrictEqual(phpClassDependencies(source), new Set(classes), source)
  })
}
