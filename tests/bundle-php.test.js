import { test } from 'node:test'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildPhpBundle, bundleCommand } from '../stasis/src/cmd/bundle.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { fixturePath } from './files.helper.js'

const phpFixtures = fixturePath('php-bundle')

// --- PHP bundles ---

test('buildPhpBundle produces a Bundle with sources, formats, imports, entries', async (t) => {
  const cwd = join(phpFixtures, 'basic')
  const bundle = await buildPhpBundle({ cwd, entries: ['src/A.php'] })

  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
  t.assert.deepStrictEqual([...bundle.entries], ['src/A.php'])

  // No package.json anywhere in the basic fixture → fallback bucket "."
  t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'php-bundle')
  t.assert.equal(workspace.version, '0.0.0')
  t.assert.deepStrictEqual(Object.keys(workspace.files).toSorted(), ['src/A.php', 'src/B.php'])
  t.assert.equal(workspace.files['src/A.php'], readFileSync(join(cwd, 'src/A.php'), 'utf8'))

  // Every loaded file gets a 'php' format tag.
  t.assert.equal(bundle.formats.get('src/A.php'), 'php')
  t.assert.equal(bundle.formats.get('src/B.php'), 'php')

  // Includes live under the "php" condition key (not the JS-bundle "*").
  t.assert.deepStrictEqual([...bundle.imports.keys()], ['php'])
  t.assert.equal(bundle.imports.get('php').get('src/A.php').get('./B.php'), 'src/B.php')
})

test('buildPhpBundle refuses a source that isn\'t UTF-8, rather than bundle it with U+FFFD in it', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'index.php'), "<?php\nrequire __DIR__ . '/lib.php';\n")
  writeFileSync(join(tmp, 'lib.php'), Buffer.from("<?php\necho 'caf\xe9';\n", 'latin1'))
  await t.assert.rejects(() => buildPhpBundle({ cwd: tmp, entries: ['index.php'] }), { message: 'PHP source is not valid UTF-8: lib.php' })
  // A byte-order mark is UTF-8: kept, as written.
  writeFileSync(join(tmp, 'lib.php'), "\uFEFF<?php\necho 'lib';\n")
  const bundle = await buildPhpBundle({ cwd: tmp, entries: ['index.php'] })
  t.assert.equal(bundle.sources.get('lib.php'), "\uFEFF<?php\necho 'lib';\n")
}))

test('buildPhpBundle takes the workspace name+version from the nearest composer.json', async (t) => {
  const cwd = join(phpFixtures, 'with-composer-json')
  const bundle = await buildPhpBundle({ cwd, entries: ['src/A.php'] })
  t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'my-php-app')
  t.assert.equal(workspace.version, '2.1.0')
  t.assert.deepStrictEqual(Object.keys(workspace.files).toSorted(), ['src/A.php', 'src/B.php'])
})

test('buildPhpBundle resolves bare includes file- and project-relative', async (t) => {
  const cwd = join(phpFixtures, 'bare')
  const bundle = await buildPhpBundle({ cwd, entries: ['index.php'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['helpers.php', 'index.php', 'lib/Util.php'],
  )
  const resolutions = bundle.imports.get('php').get('index.php')
  t.assert.equal(resolutions.get('helpers.php'), 'helpers.php')
  t.assert.equal(resolutions.get('lib/Util.php'), 'lib/Util.php')
})

test('buildPhpBundle follows nested ../ includes across subdirectories', async (t) => {
  const cwd = join(phpFixtures, 'nested')
  const bundle = await buildPhpBundle({ cwd, entries: ['src/A.php'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['src/A.php', 'src/C.php', 'src/sub/B.php'],
  )
  t.assert.equal(bundle.imports.get('php').get('src/A.php').get('./sub/B.php'), 'src/sub/B.php')
  t.assert.equal(bundle.imports.get('php').get('src/sub/B.php').get('../C.php'), 'src/C.php')
})

test('buildPhpBundle follows the Composer autoload graph and bundles only referenced classes', async (t) => {
  const cwd = join(phpFixtures, 'composer')
  const bundle = await buildPhpBundle({ cwd, entries: ['index.php'] })
  const files = [...bundle.sources.keys()].toSorted()

  // Explicit includes (vendor/autoload.php + the composer machinery it requires)
  // AND autoloaded classes reachable from index.php's references.
  t.assert.deepStrictEqual(files, [
    'index.php',
    'src/Helper.php', // same-namespace reference, no `use`
    'src/Legacy/Thing.php', // resolved via the classmap
    'src/Repo/UserRepo.php', // PSR-4 (root)
    'src/Service.php', // `use App\Service` + `new Service()`
    'src/helpers.php', // `files` autoload (unconditional)
    'vendor/acme/lib/src/Client.php', // PSR-4 (vendor)
    'vendor/autoload.php',
    'vendor/composer/autoload_classmap.php',
    'vendor/composer/autoload_files.php',
    'vendor/composer/autoload_psr4.php',
    'vendor/composer/autoload_real.php',
  ])

  // Vendor dependencies are grouped into their own per-package bucket with
  // name+version (name from composer.json, version from installed.json), not
  // dumped under "."; the workspace bucket takes the root composer.json's name.
  t.assert.equal(bundle.modules.get('.').name, 'acme/app')
  const lib = bundle.modules.get('vendor/acme/lib')
  t.assert.equal(lib.name, 'acme/lib')
  t.assert.equal(lib.version, '1.4.2')
  t.assert.deepStrictEqual(Object.keys(lib.files), ['src/Client.php'])
  t.assert.ok(!Object.keys(bundle.modules.get('.').files).includes('vendor/acme/lib/src/Client.php'))

  // The two classes that exist + are resolvable via the autoload maps but are
  // never referenced must NOT be bundled: an unused `use` import (Ghost) and a
  // class present in both the PSR-4 tree and the classmap (Orphan).
  t.assert.ok(!files.includes('src/Unused/Ghost.php'), 'unused `use` import must not be bundled')
  t.assert.ok(!files.includes('src/Orphan.php'), 'unreferenced classmap/PSR-4 class must not be bundled')

  // Autoloaded classes are tagged `php` and recorded as edges keyed by FQCN.
  t.assert.equal(bundle.formats.get('vendor/acme/lib/src/Client.php'), 'php')
  const edges = bundle.imports.get('php').get('src/Service.php')
  t.assert.equal(edges.get('Vendor\\Acme\\Client'), 'vendor/acme/lib/src/Client.php')
  t.assert.equal(edges.get('App\\Helper'), 'src/Helper.php')
  t.assert.equal(edges.get('Legacy\\Thing'), 'src/Legacy/Thing.php')
  t.assert.ok(!edges.has('App\\Unused\\Ghost'))
})

test('buildPhpBundle bundles the static directory of a dynamic include', async (t) => {
  // index.php has a static `require __DIR__ . '/bootstrap.php'` and a dynamic
  // `require __DIR__ . '/modules/' . $name . '.php'`. The dynamic target is only
  // known at runtime, so every modules/*.php is bundled as a candidate (the
  // non-.php modules/notes.txt is not), and the bundle succeeds.
  const cwd = join(phpFixtures, 'dynamic-include')
  const bundle = await buildPhpBundle({ cwd, entries: ['index.php'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['bootstrap.php', 'index.php', 'modules/admin.php', 'modules/default.php'],
  )
})

test('buildPhpBundle bundles dir-anchored .php paths passed as arguments (Laravel routes)', async (t) => {
  // bootstrap/app.php passes route files to the framework via `web:`/`api:` args
  // (no `require` keyword). They must still be bundled; the static `require` of
  // providers.php is too, while `dirname(__DIR__)` (a dir) and `'/up'` are not.
  const cwd = join(phpFixtures, 'path-refs')
  const bundle = await buildPhpBundle({ cwd, entries: ['bootstrap/app.php'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['bootstrap/app.php', 'bootstrap/providers.php', 'routes/api.php', 'routes/web.php'],
  )
})

test('buildPhpBundle bundles files referenced via Laravel path helpers (base_path, config_path)', async (t) => {
  // BroadcastServiceProvider does `require base_path('routes/channels.php')` and
  // `require config_path('broadcasting.php')` -- root-relative paths the
  // framework loads. Both must be bundled.
  const cwd = join(phpFixtures, 'path-helpers')
  const bundle = await buildPhpBundle({ cwd, entries: ['app/Providers/BroadcastServiceProvider.php'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['app/Providers/BroadcastServiceProvider.php', 'config/broadcasting.php', 'routes/channels.php'],
  )
})

test('buildPhpBundle follows auto-discovered Laravel providers and the files they reference', async (t) => {
  // The entry (public/index.php) references no providers; they are discovered
  // from vendor/composer/installed.json (extra.laravel.providers) and
  // bootstrap/providers.php. The config files those providers publish via
  // config_path(...) -- which previously went unbundled -- are now included.
  const cwd = join(phpFixtures, 'laravel-providers')
  const bundle = await buildPhpBundle({ cwd, entries: ['public/index.php'] })
  const files = new Set(bundle.sources.keys())
  t.assert.deepStrictEqual([...bundle.entries], ['public/index.php'])
  // Auto-discovered providers (vendor + app) are reached.
  t.assert.ok(files.has('vendor/spatie/laravel-ignition/src/IgnitionServiceProvider.php'))
  t.assert.ok(files.has('app/Providers/AppServiceProvider.php'))
  // The top-level config files referenced via config_path() are bundled.
  t.assert.ok(files.has('config/ignition.php'))
  t.assert.ok(files.has('config/flare.php'))
  // The vendor package is grouped under its own bucket.
  t.assert.equal(bundle.modules.get('vendor/spatie/laravel-ignition').name, 'spatie/laravel-ignition')
})

test('buildPhpBundle takes the Composer packages from composer.lock, with its installed.json or without', withTmp(async (t, tmp) => {
  // composer-lock is `composer install` of Composer 2.8: its lockfile alone gives the same buckets,
  // a target-dir package's and the Laravel provider's (found by its extra) among them.
  cpSync(join(phpFixtures, 'composer-lock'), tmp, { recursive: true })
  rmSync(join(tmp, 'vendor/composer/installed.json'))
  const bundles = await Promise.all([join(phpFixtures, 'composer-lock'), tmp].map((cwd) => buildPhpBundle({ cwd, entries: ['index.php'] })))
  for (const bundle of bundles) {
    const modules = Object.fromEntries([...bundle.modules].map(([dir, m]) => [dir, [m.name, m.version, m.ecosystem, Object.keys(m.files).toSorted()]]))
    t.assert.deepStrictEqual(modules, {
      '.': ['acme/app', '0.0.0', undefined, [
        'index.php',
        'src/Service.php',
        'vendor/autoload.php',
        'vendor/composer/autoload_namespaces.php',
        'vendor/composer/autoload_psr4.php',
        'vendor/composer/autoload_real.php',
      ]],
      'vendor/acme/laravel-ext': ['acme/laravel-ext', 'v2.0.1', 'composer', ['config/ext.php', 'src/ExtServiceProvider.php']],
      'vendor/acme/legacy/Acme/Legacy': ['acme/legacy', '1.0.0', 'composer', ['Thing.php']],
      'vendor/acme/lib': ['acme/lib', '1.4.2', 'composer', ['src/Client.php']],
    })
  }
}))

test('buildPhpBundle refuses an installed.json that is not the install of composer.lock', withTmp(async (t, tmp) => {
  cpSync(join(phpFixtures, 'composer-lock'), tmp, { recursive: true })
  const installed = join(tmp, 'vendor/composer/installed.json')
  writeFileSync(installed, readFileSync(installed, 'utf8').replace('"version": "1.4.2"', '"version": "1.4.1"'))
  await t.assert.rejects(() => buildPhpBundle({ cwd: tmp, entries: ['index.php'] }), {
    message: 'vendor/composer/installed.json is not the install of composer.lock: acme/lib is installed at "1.4.1", and locked at 1.4.2; remove vendor and run `composer install`',
  })
}))

test('buildPhpBundle deduplicates files included by multiple entries', async (t) => {
  const cwd = join(phpFixtures, 'shared')
  const bundle = await buildPhpBundle({ cwd, entries: ['src/A.php', 'src/B.php'] })
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['src/A.php', 'src/B.php'])
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['src/A.php', 'src/B.php', 'src/Shared.php'],
  )
})

test('buildPhpBundle normalises ./src/A.php-style entries', async (t) => {
  const bundle = await buildPhpBundle({ cwd: join(phpFixtures, 'basic'), entries: ['./src/A.php'] })
  t.assert.deepStrictEqual([...bundle.entries], ['src/A.php'])
})

test('buildPhpBundle rejects an empty entry list', async (t) => {
  await t.assert.rejects(() => buildPhpBundle({ cwd: join(phpFixtures, 'basic'), entries: [] }), /at least one entry/)
})

test('buildPhpBundle rejects non-.php entries', async (t) => {
  await t.assert.rejects(
    () => buildPhpBundle({ cwd: join(phpFixtures, 'basic'), entries: ['src/A.txt'] }),
    /not a \.php file/,
  )
})

test('buildPhpBundle rejects entries that escape baseDir', async (t) => {
  await t.assert.rejects(
    () => buildPhpBundle({ cwd: join(phpFixtures, 'basic'), entries: ['../missing/src/A.php'] }),
    /Entry escapes baseDir/,
  )
})

test('buildPhpBundle throws on an unresolved include', async (t) => {
  await t.assert.rejects(
    () => buildPhpBundle({ cwd: join(phpFixtures, 'missing'), entries: ['src/A.php'] }),
    /PHP bundle has unresolved imports[\s\S]*Nope\.php/u,
  )
})

test('buildPhpBundle throws when an entry file is missing on disk', async (t) => {
  await t.assert.rejects(
    () => buildPhpBundle({ cwd: join(phpFixtures, 'basic'), entries: ['src/DoesNotExist.php'] }),
    /Missing entry: src\/DoesNotExist\.php/,
  )
})

test('bundleCommand writes a brotli-compressed PHP Bundle that round-trips through Bundle.parse', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(phpFixtures, 'basic'), entries: ['src/A.php'], output: outPath })
  const buf = readFileSync(outPath)
  t.assert.notEqual(buf[0], 0x7b)
  const parsed = Bundle.parse(brotliDecompressSync(buf).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.php'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.php', 'src/B.php'],
  )
  t.assert.equal(parsed.formats.get('src/A.php'), 'php')
  t.assert.equal(parsed.imports.get('php').get('src/A.php').get('./B.php'), 'src/B.php')
}))

// CLI integration (PHP)

cliTest('CLI: bundle accepts .php entries and writes a Bundle', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.php'], { cwd: join(phpFixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.php'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.php', 'src/B.php'],
  )
}))

cliTest('CLI: bundle rejects mixing .php and .js entries', async (t) => {
  const r = await runCli(['bundle', 'a.php', 'b.js'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /bundle entries must all be \.sol/)
})

cliTest('CLI: bundle rejects --mapping when entries are PHP', async (t) => {
  const r = await runCli(['bundle', '--mapping=remappings.txt', 'a.php'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--mapping is only valid for \.sol bundles/)
})

cliTest('CLI: bundle rejects --scope when entries are .php', async (t) => {
  const r = await runCli(['bundle', '--scope=full', 'a.php'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--scope is only valid for JS bundles/)
})

cliTest('CLI: bundle --lockfile writes a .php bundle\'s lockfile where none is, and refuses one there', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'a.php'), "<?php\nrequire 'b.php';\n")
  writeFileSync(join(tmp, 'b.php'), '<?php\necho 1;\n')
  const bundled = () => runCli(['bundle', '--lockfile=stasis.lock.json', '--output=out.br', 'a.php'], { cwd: tmp })
  const r = await bundled()
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual(Object.keys(JSON.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).formats).toSorted(), ['a.php', 'b.php'])
  rmSync(join(tmp, 'out.br'))
  const again = await bundled()
  t.assert.equal(again.status, 1)
  t.assert.match(again.stderr, /stasis\.lock\.json is there, and no lockfile is read for a non-JS build: remove it to write it anew/u)
  t.assert.ok(!existsSync(join(tmp, 'out.br')), 'nothing written')
}))

cliTest('CLI: bundle (php) exits non-zero and writes no output when there are unresolved includes', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.php'], { cwd: join(phpFixtures, 'missing') })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /PHP bundle has unresolved imports/)
  t.assert.match(r.stderr, /Nope\.php/)
  t.assert.ok(!existsSync(outPath), 'output file must not be written when bundling fails')
}))

cliTest('CLI: bundle (php) prints a summary line with the file count, outermost dir, and destination', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.php'], { cwd: join(phpFixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, new RegExp(`\\[stasis\\] Bundled 2 files in 1 package from src to ${outPath.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'))
}))

test('buildPhpBundle refuses a symlink whose target escapes the bundle root', withTmp(async (t, tmp) => {
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'secret.php'), '<?php echo "secret";\n')
    writeFileSync(join(tmp, 'entry.php'), '<?php require __DIR__ . "/link.php";\n')
    symlinkSync(join(outside, 'secret.php'), join(tmp, 'link.php'))
    await t.assert.rejects(
      () => buildPhpBundle({ cwd: tmp, entries: ['entry.php'] }),
      /symlink escaping bundle root/,
    )
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

runCliTests()
