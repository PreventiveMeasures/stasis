import { test } from 'node:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildPhpBundle } from '../stasis/src/cmd/bundle.js'
import { assertGraph, bundleHere, packagesOf } from './bundle-cmd.helper.js'
import { fixturePath, readJson, writeTree } from './files.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

// What PHP bundles share with the other languages' is in bundle-cmd.test.js.

const php = (project) => fixturePath('php-bundle', project)

for (const [what, project, entries, graph] of [
  ['resolves bare includes file- and project-relative', 'bare', ['index.php'], {
    'index.php': { 'helpers.php': 'helpers.php', 'lib/Util.php': 'lib/Util.php' },
    'helpers.php': {},
    'lib/Util.php': {},
  }],
  ['follows nested ../ includes across subdirectories', 'nested', ['src/A.php'], {
    'src/A.php': { './sub/B.php': 'src/sub/B.php' },
    'src/sub/B.php': { '../C.php': 'src/C.php' },
    'src/C.php': {},
  }],
  ['deduplicates files included by multiple entries', 'shared', ['src/A.php', 'src/B.php'], {
    'src/A.php': { './Shared.php': 'src/Shared.php' },
    'src/B.php': { './Shared.php': 'src/Shared.php' },
    'src/Shared.php': {},
  }],
  // `require __DIR__ . '/modules/' . $name . '.php'`: every modules/*.php may be the one, not modules/notes.txt.
  ['bundles the static directory of a dynamic include', 'dynamic-include', ['index.php'], {
    'index.php': { './bootstrap.php': 'bootstrap.php' },
    'bootstrap.php': {},
    'modules/admin.php': {},
    'modules/default.php': {},
  }],
  // Passed to the framework as `web:`/`api:`, with no `require`; `dirname(__DIR__)` (a directory) and `'/up'` are no such path.
  ['bundles dir-anchored .php paths passed as arguments (Laravel routes)', 'path-refs', ['bootstrap/app.php'], {
    'bootstrap/app.php': { './providers.php': 'bootstrap/providers.php' },
    'bootstrap/providers.php': {},
    'routes/api.php': {},
    'routes/web.php': {},
  }],
  // `require base_path('routes/channels.php')`: from the project's root.
  ['bundles files referenced via Laravel path helpers (base_path, config_path)', 'path-helpers', ['app/Providers/BroadcastServiceProvider.php'], {
    'app/Providers/BroadcastServiceProvider.php': {},
    'config/broadcasting.php': {},
    'routes/channels.php': {},
  }],
]) {
  test(`buildPhpBundle ${what}`, async (t) => {
    const bundle = await buildPhpBundle({ cwd: php(project), entries })
    t.assert.deepStrictEqual([...bundle.entries], entries)
    t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
    assertGraph(t, bundle, 'php', graph)
  })
}

test('buildPhpBundle takes the workspace name+version from the nearest composer.json', async (t) => {
  const bundle = await buildPhpBundle({ cwd: php('with-composer-json'), entries: ['src/A.php'] })
  t.assert.deepStrictEqual(packagesOf(bundle), { '.': ['my-php-app', '2.1.0', undefined, ['src/A.php', 'src/B.php']] })
})

test('buildPhpBundle follows the Composer autoload graph and bundles only referenced classes', async (t) => {
  const bundle = await buildPhpBundle({ cwd: php('composer'), entries: ['index.php'] })
  // Left out, as nothing references them, though the autoload maps resolve them: App\Unused\Ghost, which src/Service.php
  // imports by a `use` alone, and App\Orphan, in the PSR-4 tree and the classmap.
  assertGraph(t, bundle, 'php', {
    'index.php': { 'App\\Service': 'src/Service.php', './vendor/autoload.php': 'vendor/autoload.php' },
    'src/Service.php': {
      'App\\Helper': 'src/Helper.php', // of its own namespace, no `use`
      'App\\Repo\\UserRepo': 'src/Repo/UserRepo.php', // PSR-4 (root)
      'Legacy\\Thing': 'src/Legacy/Thing.php', // the classmap
      'Vendor\\Acme\\Client': 'vendor/acme/lib/src/Client.php', // PSR-4 (vendor)
    },
    'src/Helper.php': {},
    'src/Repo/UserRepo.php': {},
    'src/Legacy/Thing.php': {},
    'src/helpers.php': {}, // `files` autoload (unconditional)
    'vendor/acme/lib/src/Client.php': {},
    'vendor/autoload.php': { './composer/autoload_real.php': 'vendor/composer/autoload_real.php' },
    'vendor/composer/autoload_real.php': {
      './autoload_classmap.php': 'vendor/composer/autoload_classmap.php',
      './autoload_files.php': 'vendor/composer/autoload_files.php',
      './autoload_psr4.php': 'vendor/composer/autoload_psr4.php',
    },
    'vendor/composer/autoload_classmap.php': {},
    'vendor/composer/autoload_files.php': {},
    'vendor/composer/autoload_psr4.php': {},
  })
  const { '.': [workspace], ...dependencies } = packagesOf(bundle)
  t.assert.equal(workspace, 'acme/app')
  // The name of its composer.json, the version of installed.json.
  t.assert.deepStrictEqual(dependencies, { 'vendor/acme/lib': ['acme/lib', '1.4.2', 'composer', ['src/Client.php']] })
})

test('buildPhpBundle follows auto-discovered Laravel providers and the files they reference', async (t) => {
  // public/index.php references no provider: vendor/composer/installed.json (extra.laravel.providers) and
  // bootstrap/providers.php name them, and they the config files, by config_path().
  const bundle = await buildPhpBundle({ cwd: php('laravel-providers'), entries: ['public/index.php'] })
  t.assert.deepStrictEqual([...bundle.entries], ['public/index.php'])
  t.assert.deepStrictEqual(packagesOf(bundle), {
    '.': ['acme/app', '0.0.0', undefined, ['app/Providers/AppServiceProvider.php', 'bootstrap/providers.php', 'config/flare.php', 'config/ignition.php', 'public/index.php', 'vendor/autoload.php']],
    'vendor/spatie/laravel-ignition': ['spatie/laravel-ignition', '2.0.0', 'composer', ['config/flare.php', 'config/ignition.php', 'src/IgnitionServiceProvider.php']],
  })
})

test('buildPhpBundle takes the Composer packages from composer.lock, with its installed.json or without', withCopy(php('composer-lock'), async (t, tmp) => {
  // composer-lock is `composer install` of Composer 2.8: its lockfile alone gives the same packages,
  // a target-dir one's and the Laravel provider's (found by its extra) among them.
  rmSync(join(tmp, 'vendor/composer/installed.json'))
  for (const bundle of await Promise.all([php('composer-lock'), tmp].map((cwd) => buildPhpBundle({ cwd, entries: ['index.php'] })))) {
    t.assert.deepStrictEqual(packagesOf(bundle), {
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

test('buildPhpBundle refuses an installed.json that is not the install of composer.lock', withCopy(php('composer-lock'), async (t, tmp) => {
  const installed = join(tmp, 'vendor/composer/installed.json')
  writeFileSync(installed, readFileSync(installed, 'utf8').replace('"version": "1.4.2"', '"version": "1.4.1"'))
  await t.assert.rejects(() => buildPhpBundle({ cwd: tmp, entries: ['index.php'] }), {
    message: 'vendor/composer/installed.json is not the install of composer.lock: acme/lib is installed at "1.4.1", and locked at 1.4.2; remove vendor and run `composer install`',
  })
}))

test('stasis bundle --lockfile writes a .php bundle\'s lockfile where none is, and refuses one there', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'a.php': "<?php\nrequire 'b.php';\n", 'b.php': '<?php\necho 1;\n' })
  const bundled = () => bundleHere(['--lockfile=stasis.lock.json', '--output=out.br', 'a.php'], tmp)
  await bundled()
  t.assert.deepStrictEqual(Object.keys(readJson(join(tmp, 'stasis.lock.json')).formats).toSorted(), ['a.php', 'b.php'])
  rmSync(join(tmp, 'out.br'))
  await t.assert.rejects(bundled, /stasis\.lock\.json is there, and no lockfile is read for a non-JS build: remove it to write it anew/u)
  t.assert.ok(!existsSync(join(tmp, 'out.br')), 'nothing written')
}))
