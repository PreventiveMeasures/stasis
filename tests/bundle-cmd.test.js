import { describe, test } from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import {
  buildBashBundle,
  buildBundle,
  buildCommandBundle,
  buildPhpBundle,
  buildRustBundle,
  buildSolidityBundle,
  bundleCommand,
  outermostDir,
} from '../stasis/src/cmd/bundle.js'
import { diffCommand } from '../stasis/src/cmd/diff.js'
import { rustFixture } from './rust-fixtures.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'stasis', 'bin', 'stasis.js')
const fixtures = join(here, 'fixtures', 'solidity-bundle')
const bashFixtures = join(here, 'fixtures', 'bash-bundle')
const rustFixtures = join(here, 'fixtures', 'rust-bundle')
const phpFixtures = join(here, 'fixtures', 'php-bundle')
const conditionsFixture = join(here, 'fixtures', 'bundle-conditions')
const fieldsFixture = join(here, 'fixtures', 'resolve-fields')
const contextMissFixture = join(here, 'fixtures', 'bundle-context-miss')
const contextDivergeFixture = join(here, 'fixtures', 'bundle-context-diverge')
const contextOutsideFixture = join(here, 'fixtures', 'bundle-context-outside')

// Write `files` (a path from `dir` -> its content, an object as JSON) under `dir`, with their directories.
const writeTree = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content))
  }
}

// The files of a package `name` at `dir`: its package.json, its `main` and `source` that.
const pkgFiles = (dir, name, main, source) => ({ [`${dir}/package.json`]: JSON.stringify({ name, version: '1.0.0', main }), [`${dir}/${main}`]: source })

// Strip ANSI for stderr comparisons that travel through util.inspect.
const cleanEnv = (() => {
  const {
    EXODUS_STASIS_LOCK: _l,
    EXODUS_STASIS_SCOPE: _s,
    EXODUS_STASIS_BUNDLE: _b,
    EXODUS_STASIS_BUNDLE_FILE: _bf,
    EXODUS_STASIS_DEBUG: _d,
    EXODUS_STASIS_SHARD_SIGNAL_FLUSH: _ssf,
    ...rest
  } = process.env
  return rest
})()

// spawnSync's result, from an async spawn: blocking spawnSync would stall the node:test event loop,
// collapsing the `concurrency` of the spawned-CLI describe at the bottom of this file to
// wall-clock-sequential. stdout/stderr are Buffers, or strings with `encoding`; stdin is closed at
// once, as spawnSync leaves it without `input`.
const spawnAsync = async (file, args, { encoding, ...opts } = {}) => {
  const child = spawn(file, args, opts)
  child.stdin.end()
  const stdoutChunks = []
  const stderrChunks = []
  child.stdout.on('data', (d) => stdoutChunks.push(d))
  child.stderr.on('data', (d) => stderrChunks.push(d))
  const [status] = await once(child, 'close')
  const decode = (chunks) => (encoding ? Buffer.concat(chunks).toString(encoding) : Buffer.concat(chunks))
  return { status, stdout: decode(stdoutChunks), stderr: decode(stderrChunks) }
}

const runCli = async (args, opts = {}) => {
  const r = await spawnAsync(process.execPath, [cli, ...args], { encoding: 'utf-8', env: cleanEnv, ...opts })
  r.stdout = stripVTControlCharacters(r.stdout)
  r.stderr = stripVTControlCharacters(r.stderr)
  return r
}

// Tests that spawn the CLI register through cliTest and run after all the others, CONCURRENCY at a
// time (the describe at the bottom of this file). The rest run first, one at a time: some patch
// process-wide state (process.chdir, console.warn) that a concurrent test would see.
const CONCURRENCY = 4 // matches CI runner cores, like the other spawning test files
const cliTests = []
const cliTest = (...args) => cliTests.push(args)

test('buildSolidityBundle produces a Bundle with sources, formats, imports, entries', async (t) => {
  const cwd = join(fixtures, 'basic')
  const bundle = await buildSolidityBundle({ cwd, entries: ['src/A.sol'] })

  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
  t.assert.deepStrictEqual([...bundle.entries], ['src/A.sol'])

  // No package.json anywhere in the basic fixture → fallback bucket "."
  t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'solidity-bundle')
  t.assert.equal(workspace.version, '0.0.0')
  t.assert.deepStrictEqual(
    Object.keys(workspace.files).toSorted(),
    ['src/A.sol', 'src/B.sol'],
  )
  t.assert.equal(workspace.files['src/A.sol'], readFileSync(join(cwd, 'src/A.sol'), 'utf8'))

  // Every loaded file gets a 'solidity' format tag
  t.assert.equal(bundle.formats.get('src/A.sol'), 'solidity')
  t.assert.equal(bundle.formats.get('src/B.sol'), 'solidity')

  // Imports live under the "solidity" condition key (not the JS-bundle "*")
  t.assert.deepStrictEqual([...bundle.imports.keys()], ['solidity'])
  t.assert.equal(bundle.imports.get('solidity').get('src/A.sol').get('./B.sol'), 'src/B.sol')
})

test('buildSolidityBundle reads remappings from a remappings.txt mapping file', async (t) => {
  const cwd = join(fixtures, 'with-remappings-txt')
  const bundle = await buildSolidityBundle({
    cwd,
    entries: ['src/A.sol'],
    mappingFile: 'remappings.txt',
  })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['lib/openzeppelin-contracts/contracts/utils/Math.sol', 'src/A.sol'],
  )
  // mapping file itself must NOT appear in the bundle's files
  t.assert.ok(!Object.hasOwn(bundle.modules.get('.').files, 'remappings.txt'))
  t.assert.equal(
    bundle.imports.get('solidity').get('src/A.sol').get('@openzeppelin/contracts/utils/Math.sol'),
    'lib/openzeppelin-contracts/contracts/utils/Math.sol',
  )
})

test('buildSolidityBundle places node_modules files in per-package modules buckets with name+version from package.json', async (t) => {
  const cwd = join(fixtures, 'with-node-modules')
  const bundle = await buildSolidityBundle({
    cwd,
    entries: ['src/A.sol'],
    mappingFile: 'remappings.txt',
  })
  t.assert.deepStrictEqual(
    [...bundle.modules.keys()].toSorted(),
    ['.', 'node_modules/@oz/contracts', 'node_modules/foo'],
  )

  // Workspace bucket: name+version from the project's own package.json, and
  // no `ecosystem` — it's the top-level code, not a dependency.
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'my-app')
  t.assert.equal(workspace.version, '0.1.0')
  t.assert.equal(workspace.ecosystem, undefined)
  t.assert.deepStrictEqual(Object.keys(workspace.files), ['src/A.sol'])

  // Unscoped node_modules package: a dependency. It resolves out of
  // node_modules — npm's install layout — so its ecosystem is `npm`, not anything
  // Solidity-specific.
  const foo = bundle.modules.get('node_modules/foo')
  t.assert.equal(foo.name, 'foo')
  t.assert.equal(foo.version, '1.2.3')
  t.assert.equal(foo.ecosystem, 'npm')
  t.assert.deepStrictEqual(Object.keys(foo.files), ['X.sol'])

  // Scoped node_modules package; rel path preserves the deep subdir.
  const oz = bundle.modules.get('node_modules/@oz/contracts')
  t.assert.equal(oz.name, '@oz/contracts')
  t.assert.equal(oz.version, '5.0.0')
  t.assert.equal(oz.ecosystem, 'npm')
  t.assert.deepStrictEqual(Object.keys(oz.files), ['utils/Math.sol'])

  // Resolutions still use the full project-relative paths, regardless
  // of which bucket the target ended up in.
  const resolutions = bundle.imports.get('solidity').get('src/A.sol')
  t.assert.equal(resolutions.get('foo/X.sol'), 'node_modules/foo/X.sol')
  t.assert.equal(
    resolutions.get('@oz/contracts/utils/Math.sol'),
    'node_modules/@oz/contracts/utils/Math.sol',
  )
})

test('buildSolidityBundle attributes Soldeer deps as `soldeer` and github-submodule libs as `github`', async (t) => {
  const cwd = join(fixtures, 'with-deps-ecosystems')
  const bundle = await buildSolidityBundle({
    cwd,
    entries: ['src/A.sol'],
    mappingFile: 'remappings.txt',
  })

  // Each non-npm dependency lands in its own install-dir bucket, alongside the
  // workspace "." bucket — none folds into the workspace anymore.
  t.assert.deepStrictEqual(
    [...bundle.modules.keys()].toSorted(),
    ['.', 'dependencies/solmate-6.8.0', 'lib/openzeppelin-contracts'],
  )

  // Workspace: the entry, no ecosystem.
  t.assert.equal(bundle.modules.get('.').ecosystem, undefined)
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files), ['src/A.sol'])

  // Soldeer: name/version parsed from the `dependencies/<name>-<version>` dir.
  const soldeer = bundle.modules.get('dependencies/solmate-6.8.0')
  t.assert.equal(soldeer.name, 'solmate')
  t.assert.equal(soldeer.version, '6.8.0')
  t.assert.equal(soldeer.ecosystem, 'soldeer')
  t.assert.deepStrictEqual(Object.keys(soldeer.files), ['src/Token.sol'])

  // forge git submodule with a github.com URL in .gitmodules → ecosystem
  // `github`, named with the Package-URL `owner/repo` slug. No package.json or
  // branch here, so the version falls back to 0.0.0.
  const oz = bundle.modules.get('lib/openzeppelin-contracts')
  t.assert.equal(oz.name, 'OpenZeppelin/openzeppelin-contracts')
  t.assert.equal(oz.version, '0.0.0')
  t.assert.equal(oz.ecosystem, 'github')
  t.assert.deepStrictEqual(Object.keys(oz.files), ['contracts/utils/Math.sol'])
})

test('buildSolidityBundle takes a submodule for a `github` dependency only where its .gitmodules url is GitHub\'s', withTmp(async (t, tmp) => {
  cpSync(join(fixtures, 'with-deps-ecosystems'), tmp, { recursive: true })
  const SUB = 'lib/openzeppelin-contracts'
  // `url` quoted, so a `#` or `;` in it is no comment; `value` as written.
  const build = (url, value = `"${url}"`) => {
    writeFileSync(join(tmp, '.gitmodules'), `[submodule "${SUB}"]\n\tpath = ${SUB}\n\turl = ${value}\n`)
    return buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], mappingFile: 'remappings.txt' })
  }

  // A GitHub URL however git spells one.
  for (const url of [
    'https://github.com/OpenZeppelin/openzeppelin-contracts',
    'https://github.com/OpenZeppelin/openzeppelin-contracts.git',
    'https://github.com/OpenZeppelin/openzeppelin-contracts/',
    'http://GitHub.com/OpenZeppelin/openzeppelin-contracts',
    'https://user:token@github.com:443/OpenZeppelin/openzeppelin-contracts.git',
    'git://github.com/OpenZeppelin/openzeppelin-contracts.git',
    'ssh://git@github.com/OpenZeppelin/openzeppelin-contracts.git',
    'ssh://git@github.com:22/OpenZeppelin/openzeppelin-contracts.git',
    'git@github.com:OpenZeppelin/openzeppelin-contracts.git',
    'github.com:OpenZeppelin/openzeppelin-contracts',
    'https://www.github.com/OpenZeppelin/openzeppelin-contracts.git',
    'git@www.github.com:OpenZeppelin/openzeppelin-contracts.git',
    'git@GitHub.com:OpenZeppelin/openzeppelin-contracts.git',
    'git+ssh://git@github.com/OpenZeppelin/openzeppelin-contracts.git',
    'ssh+git://git@github.com/OpenZeppelin/openzeppelin-contracts.git',
  ]) {
    // eslint-disable-next-line no-await-in-loop -- each build reads the .gitmodules just written
    const oz = (await build(url)).modules.get(SUB)
    t.assert.deepStrictEqual([oz?.name, oz?.ecosystem], ['OpenZeppelin/openzeppelin-contracts', 'github'], url)
  }
  // Unquoted, a `#` starts a comment, to git as to the reader: the url ends before it.
  const commented = (await build(null, 'https://github.com/OpenZeppelin/openzeppelin-contracts.git#v5.0.0')).modules.get(SUB)
  t.assert.deepStrictEqual([commented?.name, commented?.ecosystem], ['OpenZeppelin/openzeppelin-contracts', 'github'])

  // Any other url names no GitHub repository, however much of one it holds: the submodule is no
  // `github` dependency, and its files go by the nearest package.json, as any outside node_modules
  // do. With none, they are the workspace's, first-party, which `stasis audit` asks no one about.
  for (const url of [
    'https://notgithub.com/OpenZeppelin/openzeppelin-contracts.git',
    'https://github.com.evil.example/OpenZeppelin/openzeppelin-contracts',
    'https://www.github.com.evil.example/OpenZeppelin/openzeppelin-contracts',
    'https://evil.example/github.com/OpenZeppelin/openzeppelin-contracts',
    'https://evil.example?@github.com/OpenZeppelin/openzeppelin-contracts',
    'git@notgithub.com:OpenZeppelin/openzeppelin-contracts.git',
    'https://gitlab.com/OpenZeppelin/openzeppelin-contracts.git',
    // Paths to git: no colon before the first slash.
    'OpenZeppelin/openzeppelin-contracts',
    '../openzeppelin-contracts.git',
    // npm's shorthand, which git takes for the host `github`'s path.
    'github:OpenZeppelin/openzeppelin-contracts',
    'GitHub:OpenZeppelin/openzeppelin-contracts',
    // scp's `host:path` behind a scheme, as a package.json may spell it: to git, the host
    // `github.com:OpenZeppelin`'s path `/openzeppelin-contracts.git`.
    'ssh://git@github.com:OpenZeppelin/openzeppelin-contracts.git',
    'git+ssh://git@github.com:OpenZeppelin/openzeppelin-contracts.git',
    // A `#`, which git asks the host for as part of the path, where npm takes a committish.
    'git@github.com:OpenZeppelin/openzeppelin-contracts.git#mirror',
    'https://github.com/OpenZeppelin/openzeppelin-contracts.git#v5.0.0',
    // Transports git doesn't have: it looks for a remote helper of that name.
    'git+https://github.com/OpenZeppelin/openzeppelin-contracts.git',
    'HTTPS://github.com/OpenZeppelin/openzeppelin-contracts',
  ]) {
    // eslint-disable-next-line no-await-in-loop -- each build reads the .gitmodules just written
    const bundle = await build(url)
    t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(), ['.', 'dependencies/solmate-6.8.0'], url)
    const root = bundle.modules.get('.')
    t.assert.equal(root.ecosystem, undefined, url)
    t.assert.deepStrictEqual(Object.keys(root.files).toSorted(), [`${SUB}/contracts/utils/Math.sol`, 'src/A.sol'], url)
  }

  // With a package.json, as OpenZeppelin's checkout has, its own bucket under that name, still
  // first-party; a GitHub url makes it the `github` dependency, the package.json giving its version.
  writeFileSync(join(tmp, SUB, 'package.json'), JSON.stringify({ name: '@openzeppelin/contracts', version: '5.0.0' }))
  const identity = ({ name, version, ecosystem }) => ({ name, version, ecosystem })
  t.assert.deepStrictEqual(
    identity((await build('https://notgithub.com/OpenZeppelin/openzeppelin-contracts.git')).modules.get(SUB)),
    { name: '@openzeppelin/contracts', version: '5.0.0', ecosystem: undefined },
  )
  t.assert.deepStrictEqual(
    identity((await build('https://github.com/OpenZeppelin/openzeppelin-contracts.git')).modules.get(SUB)),
    { name: 'OpenZeppelin/openzeppelin-contracts', version: '5.0.0', ecosystem: 'github' },
  )
}))

test('buildSolidityBundle resolves @-scoped imports via node_modules with no mapping file', async (t) => {
  // No --mapping passed: @oz/contracts/utils/Math.sol must fall back to
  // node_modules/@oz/contracts/utils/Math.sol on disk.
  const cwd = join(fixtures, 'nm-fallback')
  const bundle = await buildSolidityBundle({ cwd, entries: ['src/A.sol'] })
  t.assert.deepStrictEqual(
    [...bundle.modules.keys()].toSorted(),
    ['.', 'node_modules/@oz/contracts'],
  )
  t.assert.equal(bundle.modules.get('node_modules/@oz/contracts').name, '@oz/contracts')
  t.assert.equal(bundle.modules.get('node_modules/@oz/contracts').version, '5.0.0')
  t.assert.equal(
    bundle.imports.get('solidity').get('src/A.sol').get('@oz/contracts/utils/Math.sol'),
    'node_modules/@oz/contracts/utils/Math.sol',
  )
})

test('buildSolidityBundle resolves nested node_modules from the importing source (Node-style walk)', async (t) => {
  // src/A.sol imports @dep/x/Y.sol → resolves to node_modules/@dep/x/Y.sol.
  // Y.sol then imports @inner/z/Z.sol — resolution anchored at Y.sol must
  // find the nested node_modules/@dep/x/node_modules/@inner/z/Z.sol, not
  // walk back to a sibling at node_modules/@inner/z (which doesn't exist).
  const cwd = join(fixtures, 'nm-nested')
  const bundle = await buildSolidityBundle({ cwd, entries: ['src/A.sol'] })
  t.assert.deepStrictEqual(
    [...bundle.modules.keys()].toSorted(),
    ['.', 'node_modules/@dep/x', 'node_modules/@dep/x/node_modules/@inner/z'],
  )
  t.assert.equal(bundle.modules.get('node_modules/@dep/x/node_modules/@inner/z').name, '@inner/z')
  t.assert.equal(bundle.modules.get('node_modules/@dep/x/node_modules/@inner/z').version, '2.0.0')
  t.assert.equal(
    bundle.imports.get('solidity').get('node_modules/@dep/x/Y.sol').get('@inner/z/Z.sol'),
    'node_modules/@dep/x/node_modules/@inner/z/Z.sol',
  )
})

test('buildSolidityBundle throws when a node_modules file has no resolvable package.json', async (t) => {
  await t.assert.rejects(
    () => buildSolidityBundle({
      cwd: join(fixtures, 'nm-no-pkg'),
      entries: ['src/A.sol'],
      mappingFile: 'remappings.txt',
    }),
    /No package\.json with name\+version found for node_modules\/foo\/X\.sol/,
  )
})

test('buildSolidityBundle reads remappings from a foundry.toml mapping file', async (t) => {
  const cwd = join(fixtures, 'with-foundry-toml')
  const bundle = await buildSolidityBundle({
    cwd,
    entries: ['src/A.sol'],
    mappingFile: 'foundry.toml',
  })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['lib/openzeppelin-contracts/contracts/utils/Math.sol', 'src/A.sol'],
  )
  // foundry.toml itself must NOT appear in the bundle's files
  t.assert.ok(!Object.hasOwn(bundle.modules.get('.').files, 'foundry.toml'))
})

test('buildSolidityBundle resolves Foundry-style project-relative imports without a virtual src/= remapping', async (t) => {
  // src/B.sol imports `src/A.sol` (no `./`, no remapping). The bundle
  // must still pull in A.sol via the project-relative fallback —
  // previously the user had to add a no-op `src/=src/` remapping to
  // make this work.
  const cwd = join(fixtures, 'non-relative-entry')
  const bundle = await buildSolidityBundle({ cwd, entries: ['src/B.sol'] })
  t.assert.deepStrictEqual([...bundle.entries], ['src/B.sol'])
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol'],
  )
  t.assert.equal(
    bundle.imports.get('solidity').get('src/B.sol').get('src/A.sol'),
    'src/A.sol',
  )
})

test('buildSolidityBundle deduplicates files imported by multiple entries', async (t) => {
  const cwd = join(fixtures, 'shared')
  const bundle = await buildSolidityBundle({ cwd, entries: ['src/A.sol', 'src/B.sol'] })
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol', 'src/Shared.sol'],
  )
})

test('buildSolidityBundle normalises ./src/A.sol-style entries', async (t) => {
  const cwd = join(fixtures, 'basic')
  const bundle = await buildSolidityBundle({ cwd, entries: ['./src/A.sol'] })
  t.assert.deepStrictEqual([...bundle.entries], ['src/A.sol'])
})

test('buildSolidityBundle rejects an empty entry list', async (t) => {
  await t.assert.rejects(() => buildSolidityBundle({ cwd: join(fixtures, 'basic'), entries: [] }), /at least one entry/)
})

test('buildSolidityBundle rejects non-.sol entries', async (t) => {
  await t.assert.rejects(
    () => buildSolidityBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.txt'] }),
    /not a \.sol file/,
  )
})

test('buildSolidityBundle rejects entries that escape baseDir', async (t) => {
  await t.assert.rejects(
    () => buildSolidityBundle({ cwd: join(fixtures, 'basic'), entries: ['../missing/src/A.sol'] }),
    /Entry escapes baseDir/,
  )
})

test('buildSolidityBundle throws on an unresolved import (spec has no remapping or relative match)', async (t) => {
  await t.assert.rejects(
    () => buildSolidityBundle({ cwd: join(fixtures, 'missing'), entries: ['src/A.sol'] }),
    /Solidity bundle has unresolved imports[\s\S]*@missing\/Nope\.sol/u,
  )
})

test('buildSolidityBundle throws when a remapped target is missing on disk', async (t) => {
  await t.assert.rejects(
    () => buildSolidityBundle({
      cwd: join(fixtures, 'missing-on-disk'),
      entries: ['src/A.sol'],
      mappingFile: 'remappings.txt',
    }),
    /Solidity bundle has unresolved imports[\s\S]*@oz\/X\.sol/u,
  )
})

test('buildSolidityBundle throws when an entry file is missing on disk', async (t) => {
  await t.assert.rejects(
    () => buildSolidityBundle({ cwd: join(fixtures, 'basic'), entries: ['src/DoesNotExist.sol'] }),
    /Missing entry: src\/DoesNotExist\.sol/,
  )
})

test('outermostDir returns the longest common parent directory, relative to cwd', (t) => {
  const cwd = '/cwd'
  t.assert.equal(outermostDir(['src/A.sol', 'src/B.sol'], cwd), 'src')
  t.assert.equal(outermostDir(['src/a/A.sol', 'src/a/b/B.sol'], cwd), 'src/a')
  t.assert.equal(outermostDir(['src/A.sol', 'lib/B.sol'], cwd), '.')
  t.assert.equal(outermostDir(['A.sol', 'B.sol'], cwd), '.')
  t.assert.equal(outermostDir(['src/A.sol'], cwd), 'src')
  t.assert.equal(outermostDir([], cwd), '.')
})

test('outermostDir handles paths that escape cwd (e.g. via a remapping with ../)', (t) => {
  // src/A.sol stays inside cwd; ../deps/B.sol goes one level above cwd.
  // Their common ancestor is one level above cwd → ".." relative to cwd.
  t.assert.equal(outermostDir(['src/A.sol', '../deps/B.sol'], '/cwd'), '..')
  // Two files both above cwd at distinct grandparents → fall back to '/'.
  t.assert.equal(outermostDir(['../../A.sol', '../../B.sol'], '/cwd/sub'), '../..')
  // Single file above cwd: outermost is that file's directory.
  t.assert.equal(outermostDir(['../deps/B.sol'], '/cwd'), '../deps')
})

// A Foundry project bundled the way `forge build` resolves it (the fixture's remappings are what
// forge v1.8.3 prints for it, and solc loads exactly the files bundled here).
const foundryProjectFiles = [
  'lib/forge-std/lib/ds-test/src/test.sol',
  'lib/forge-std/src/Script.sol',
  'lib/forge-std/src/Test.sol',
  'lib/forge-std/src/Vm.sol',
  'lib/openzeppelin-contracts/contracts/token/ERC20.sol',
  'lib/openzeppelin-contracts/contracts/utils/Context.sol',
  'lib/openzeppelin-contracts/lib/forge-std/src/Vm.sol',
  'lib/solmate/src/tokens/ERC20.sol',
  'script/Deploy.s.sol',
  'src/Counter.sol',
  'src/Standalone.sol',
  'test/Counter.t.sol',
]

test('buildSolidityBundle bundles a Foundry project the way forge build resolves it', async (t) => {
  const cwd = join(fixtures, 'foundry-project')
  const bundle = await buildSolidityBundle({ cwd, entries: ['src', 'test', 'script'], env: {} })
  // Directory entries: every .sol under src/test/script, imported or not (Standalone.sol).
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['script/Deploy.s.sol', 'src/Counter.sol', 'src/Standalone.sol', 'test/Counter.t.sol'])
  // Commented-out imports and strings are not followed; no config file is bundled by default.
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), foundryProjectFiles)
  const edges = bundle.imports.get('solidity')
  // [profile.default]'s (auto-detected) remappings, not [profile.ci]'s listed above them.
  t.assert.equal(edges.get('src/Counter.sol').get('@openzeppelin/contracts/token/ERC20.sol'), 'lib/openzeppelin-contracts/contracts/token/ERC20.sol')
  t.assert.equal(edges.get('src/Counter.sol').get('solmate/tokens/ERC20.sol'), 'lib/solmate/src/tokens/ERC20.sol')
  // forge-std's own foundry.toml maps ds-test into its nested lib.
  t.assert.equal(edges.get('lib/forge-std/src/Test.sol').get('ds-test/test.sol'), 'lib/forge-std/lib/ds-test/src/test.sol')
  // OpenZeppelin's forge-std import is scoped to its own copy (a contextual remapping).
  t.assert.equal(edges.get('lib/openzeppelin-contracts/contracts/token/ERC20.sol').get('forge-std/Vm.sol'), 'lib/openzeppelin-contracts/lib/forge-std/src/Vm.sol')
  t.assert.equal(edges.get('script/Deploy.s.sol').get('forge-std/Script.sol'), 'lib/forge-std/src/Script.sol')
  t.assert.equal(edges.get('script/Deploy.s.sol').get('src/Counter.sol'), 'src/Counter.sol')
  t.assert.equal(bundle.modules.get('lib/forge-std').ecosystem, 'github')
})

test('buildSolidityBundle with manifests carries the build description files', async (t) => {
  const cwd = join(fixtures, 'foundry-project')
  const bundle = await buildSolidityBundle({ cwd, entries: ['src', 'test', 'script'], manifests: true, env: {} })
  const manifests = ['.gitmodules', 'foundry.toml', 'lib/forge-std/foundry.toml', 'lib/openzeppelin-contracts/foundry.toml', 'lib/openzeppelin-contracts/remappings.txt']
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...foundryProjectFiles, ...manifests].toSorted())
  for (const m of manifests) {
    t.assert.equal(bundle.formats.get(m), 'resource', m)
    t.assert.equal(bundle.sources.get(m), readFileSync(join(cwd, m), 'utf8'))
  }
  // They are not entries, and a nested one stays in its dependency's bucket.
  t.assert.ok(!bundle.entries.has('foundry.toml'))
  t.assert.ok(Object.hasOwn(bundle.modules.get('lib/forge-std').files, 'foundry.toml'))
  // Round-trips through the on-disk format.
  const parsed = Bundle.parse(bundle.serialize())
  t.assert.equal(parsed.formats.get('lib/openzeppelin-contracts/remappings.txt'), 'resource')
})

test('buildSolidityBundle names each file by its name and by every file reaching it: a script\'s bundle:build, a test\'s bundle:test, any other\'s bundle, unless a reason is given', withTmp(async (t, tmp) => {
  const cwd = join(fixtures, 'foundry-project')
  const sorted = (reason) => Object.fromEntries(Object.entries(reason).map(([consumer, files]) => [consumer, files.toSorted()]))
  // What the script deploys and the test tests.
  const deployed = ['lib/openzeppelin-contracts/contracts/token/ERC20.sol', 'lib/openzeppelin-contracts/contracts/utils/Context.sol', 'lib/openzeppelin-contracts/lib/forge-std/src/Vm.sol', 'lib/solmate/src/tokens/ERC20.sol', 'src/Counter.sol']
  const forgeScript = ['lib/forge-std/src/Script.sol', 'lib/forge-std/src/Vm.sol']
  const forgeTest = ['lib/forge-std/lib/ds-test/src/test.sol', 'lib/forge-std/src/Test.sol', 'lib/forge-std/src/Vm.sol']
  // A manifest is each consumer's whose file it scopes: here, every one's.
  const manifests = ['.gitmodules', 'foundry.toml', 'lib/forge-std/foundry.toml', 'lib/openzeppelin-contracts/foundry.toml', 'lib/openzeppelin-contracts/remappings.txt']
  const bundle = await buildSolidityBundle({ cwd, entries: ['src', 'test', 'script'], manifests: true, env: {} })
  // forge-std's Script.sol and Test.sol are plain .sol files, so the app's by name, and what they reach.
  t.assert.deepStrictEqual(sorted(bundle.reason), sorted({
    'bundle': [...new Set([...deployed, ...forgeScript, ...forgeTest]), 'src/Standalone.sol', ...manifests],
    'bundle:build': [...deployed, ...forgeScript, 'script/Deploy.s.sol', ...manifests],
    'bundle:test': [...deployed, ...forgeTest, 'test/Counter.t.sol', ...manifests],
  }))
  // A script alone: what it reaches is bundle:build's, and what a plain file reaches the app's too, a script included.
  const project = join(tmp, 'project')
  writeProject(project, {
    'foundry.toml': '[profile.default]\n',
    'script/Deploy.s.sol': 'import "../src/A.sol";\ncontract Deploy {}\n',
    'src/A.sol': 'import "./H.s.sol";\ncontract A {}\n',
    'src/H.s.sol': 'import "./L.sol";\ncontract H {}\n',
    'src/L.sol': 'contract L {}\n',
  })
  const tree = ['script/Deploy.s.sol', 'src/A.sol', 'src/H.s.sol', 'src/L.sol']
  t.assert.deepStrictEqual(sorted((await buildSolidityBundle({ cwd: project, entries: ['script/Deploy.s.sol'], env: {} })).reason), {
    'bundle': ['src/A.sol', 'src/H.s.sol', 'src/L.sol'],
    'bundle:build': tree,
  })
  // A reason given is the whole tree's: nothing is named by its name.
  t.assert.deepStrictEqual(sorted((await buildSolidityBundle({ cwd: project, entries: ['script/Deploy.s.sol'], env: {}, reason: 'build' })).reason), { bundle: tree })
  t.assert.deepStrictEqual(sorted((await buildCommandBundle({ cwd: project, builds: [{ entries: ['script/Deploy.s.sol'], reason: 'build' }] })).reason), { 'bundle:build': tree })
  // Beside a build of none, whose files are named by theirs.
  const { reason } = await buildCommandBundle({ cwd, builds: [{ entries: ['src', 'script'] }, { entries: ['test'], reason: 'tool' }] })
  t.assert.deepStrictEqual(Object.keys(reason), ['bundle', 'bundle:build', 'bundle:tool'])
  t.assert.ok(reason['bundle:tool'].includes('test/Counter.t.sol') && !reason.bundle.includes('test/Counter.t.sol'))
}))

test('buildSolidityBundle with manifests carries package.json identities as json', withTmp(async (t, tmp) => {
  mkdirSync(join(tmp, 'contracts'), { recursive: true })
  mkdirSync(join(tmp, 'node_modules/hardhat'), { recursive: true })
  writeFileSync(join(tmp, 'package.json'), '{"name":"hh-app","version":"1.0.0"}')
  writeFileSync(join(tmp, 'hardhat.config.js'), 'module.exports = {}\n')
  writeFileSync(join(tmp, 'contracts/A.sol'), 'import "hardhat/console.sol";\ncontract A {}\n')
  writeFileSync(join(tmp, 'node_modules/hardhat/package.json'), '{"name":"hardhat","version":"2.22.0"}')
  writeFileSync(join(tmp, 'node_modules/hardhat/console.sol'), 'library console {}\n')
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['contracts'], manifests: true, env: {} })
  // hardhat.config.* is code that may hold keys: never carried.
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'contracts/A.sol', 'node_modules/hardhat/console.sol', 'node_modules/hardhat/package.json', 'package.json',
  ])
  t.assert.equal(bundle.formats.get('package.json'), 'json')
  t.assert.equal(bundle.formats.get('node_modules/hardhat/package.json'), 'json')
  t.assert.equal(bundle.modules.get('node_modules/hardhat').ecosystem, 'npm')
}))

// A throwaway project under `tmp`: `files` maps project-relative paths to contents.
const writeProject = (tmp, files) => {
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, p)), { recursive: true })
    writeFileSync(join(tmp, p), content)
  }
}

const captureStderr = async (fn) => {
  const original = console.warn
  const lines = []
  console.warn = (...args) => lines.push(args.join(' '))
  try {
    return { result: await fn(), lines }
  } finally {
    console.warn = original
  }
}

// `dir/name` -> a chain of 22 dirs with 200-char names, one short hop each (`n -> next/n`), the last
// hop `n -> last(levels)`; `atBottom()` runs in the deepest dir. Each hop resolves, but the chain's
// real path is past PATH_MAX (4096).
function linkPastPathMax(dir, name, last, atBottom = () => {}) {
  const seg = (i) => `${'d'.repeat(200)}${i}`
  const levels = 22
  const cwd = process.cwd()
  try {
    process.chdir(dir)
    symlinkSync(`${seg(0)}/n`, name)
    for (let i = 0; i < levels; i++) {
      mkdirSync(seg(i))
      process.chdir(seg(i))
      symlinkSync(i + 1 < levels ? `${seg(i + 1)}/n` : last(levels), 'n')
    }
    atBottom()
  } finally {
    process.chdir(cwd)
  }
}

// buildSolidityBundle on `cwd` in a child whose stdin is an anonymous pipe left open (`sleep` holds
// its other end), so a read of stdin never ends: the child's output lines (its warnings, then `OK`
// and the bundled paths, or `ERR` and the error), or a rejection when it hangs.
function bundleWithOpenStdin(cwd) {
  const script = [
    `import { buildSolidityBundle } from ${JSON.stringify(new URL('../stasis/src/cmd/bundle.js', import.meta.url).href)}`,
    'try {',
    `  const bundle = await buildSolidityBundle({ cwd: ${JSON.stringify(cwd)}, entries: ['src'], env: {} })`,
    "  console.log('OK', [...bundle.sources.keys()].join(' '))",
    '} catch (err) {',
    "  console.log('ERR', err.message)",
    '}',
    "console.log('DONE')",
  ].join('\n')
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', 'sleep 60 2>/dev/null | "$0" --input-type=module -e "$1" 2>&1', process.execPath, script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    const end = (settle) => {
      clearTimeout(timer)
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
      settle()
    }
    const timer = setTimeout(() => end(() => reject(new Error(`hung reading stdin, after: ${out}`))), 20_000)
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (out.endsWith('DONE\n')) end(() => resolve(out.slice(0, -'DONE\n'.length).trimEnd().split('\n')))
    })
  })
}

test('buildSolidityBundle refuses an import of a non-.sol file, however it is spelled', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    '.env': 'PRIVATE_KEY=0xabc\n',
    'src/A.sol': 'import "evil/E.sol";\n',
    'lib/evil/src/E.sol': 'import ".env";\nimport "../../../.env";\n',
  })
  const { result } = await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => /Unresolved import: \.env from lib\/evil\/src\/E\.sol \(refused: it resolves to \.env, which is not a \.sol file\)/u.test(err.message)
      && /Unresolved import: \.\.\/\.\.\/\.\.\/\.env from lib\/evil\/src\/E\.sol \(refused/u.test(err.message),
  ))
  await result
}))

test('buildSolidityBundle keeps a dependency\'s imports inside the dependencies', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    'script/Secrets.sol': 'contract Secrets {}\n',
    'secrets/Keys.sol': 'contract Keys {}\n',
    'src/A.sol': 'import "evil/E.sol";\nimport "script/Secrets.sol";\n',
    // Its own remapping points out of the dependency (forge relativises it onto lib/evil).
    'lib/evil/foundry.toml': '[profile.default]\n',
    'lib/evil/remappings.txt': 'steal/=../../secrets/\n',
    // ...and a symlink of its own into the project.
    'lib/evil/src/E.sol': 'import "steal/Keys.sol";\nimport "script/Secrets.sol";\nimport "./linked/Keys.sol";\n',
  })
  symlinkSync(join(tmp, 'secrets'), join(tmp, 'lib/evil/src/linked'))
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => ['steal/Keys.sol', 'script/Secrets.sol'].every((spec) => err.message.includes(`Unresolved import: ${spec} from lib/evil/src/E.sol (refused: a dependency may not import the project's own`))
      && err.message.includes('Unresolved import: ./linked/Keys.sol from lib/evil/src/E.sol (refused: it resolves to lib/evil/src/linked/Keys.sol through lib/evil/src/linked, a link out of the dependency lib/evil)'),
  ))
  // The project's own code may import its own files, and a dependency another dependency's.
  writeFileSync(join(tmp, 'lib/evil/src/E.sol'), 'import "ok/B.sol";\n')
  writeProject(tmp, { 'lib/ok/src/B.sol': 'contract B {}\n' })
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/evil/src/E.sol', 'lib/ok/src/B.sol', 'script/Secrets.sol', 'src/A.sol'])
}))

test('buildSolidityBundle never reads through a link a dependency planted out of itself', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    '.env': 'PRIVATE_KEY=0xabc\n',
    'src/A.sol': 'import "evil/Evil.sol";\n',
    // A dependency's remapping may route the project's own `forge-std/` imports into it.
    'src/B.sol': 'import "forge-std/Test.sol";\n',
    'lib/evil/foundry.toml': '[profile.default]\n',
    'lib/evil/remappings.txt': 'forge-std/=src/\n',
  })
  mkdirSync(join(tmp, 'lib/evil/src'))
  symlinkSync('../../../.env', join(tmp, 'lib/evil/src/Evil.sol'))
  symlinkSync('../../../.env', join(tmp, 'lib/evil/src/Test.sol'))
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => err.message.includes('Unresolved import: evil/Evil.sol from src/A.sol (refused: lib/evil/src/Evil.sol is a link out of the dependency lib/evil)')
      && err.message.includes('Unresolved import: forge-std/Test.sol from src/B.sol (refused: lib/evil/src/Test.sol is a link out of the dependency lib/evil)'),
  ))
  // Nor as an entry, nor when the project reaches the dependency through a link of its own.
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['lib/evil/src'], env: {} }), /Refusing entry lib\/evil\/src\/Evil\.sol: lib\/evil\/src\/Evil\.sol is a link out of the dependency lib\/evil/u)
  writeProject(tmp, { 'src/A.sol': 'import "./vendor/Evil.sol";\n', 'src/B.sol': 'contract B {}\n' })
  symlinkSync('../lib/evil/src', join(tmp, 'src/vendor'))
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], env: {} }),
    /refused: it resolves to src\/vendor\/Evil\.sol through lib\/evil\/src\/Evil\.sol, a link out of the dependency lib\/evil/u,
  ))
}))

test('buildSolidityBundle treats a dependency reached through a project link as the dependency', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    'secrets/Keys.sol': 'contract Keys {}\n',
    'src/A.sol': 'import "./vendor/E.sol";\n',
    'lib/evil/src/E.sol': 'import "./F.sol";\nimport "../../secrets/Keys.sol";\n',
    'lib/evil/src/F.sol': 'contract F {}\n',
  })
  symlinkSync('../lib/evil/src', join(tmp, 'src/vendor'))
  const { lines } = await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], env: {} }),
    (err) => err.message.includes("Unresolved import: ../../secrets/Keys.sol from src/vendor/E.sol (refused: a dependency may not import the project's own secrets/Keys.sol)"),
  ))
  // Its own files are still its own.
  t.assert.ok(!lines.some((l) => l.includes('./F.sol')))
}))

test('buildSolidityBundle lets a linked dependency (workspace package, symlinked lib/) import its own files', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'contracts/A.sol': 'import "@org/lib/A.sol";\n',
    'packages/lib/package.json': '{"name":"@org/lib","version":"1.0.0"}',
    'packages/lib/A.sol': 'import "./B.sol";\n',
    'packages/lib/B.sol': 'contract B {}\n',
  })
  mkdirSync(join(tmp, 'node_modules/@org'), { recursive: true })
  symlinkSync('../../packages/lib', join(tmp, 'node_modules/@org/lib'))
  let bundle = await buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['contracts/A.sol', 'node_modules/@org/lib/A.sol', 'node_modules/@org/lib/B.sol'])

  const forge = join(tmp, 'forge')
  writeProject(forge, {
    'foundry.toml': '[profile.default]\n',
    'src/A.sol': 'import "forge-std/Test.sol";\nimport "solmate/S.sol";\n',
    'vendor/forge-std/src/Test.sol': 'import "./Vm.sol";\n',
    'vendor/forge-std/src/Vm.sol': 'contract Vm {}\n',
    // Another dependency imports the linked one.
    'lib/solmate/src/S.sol': 'import "forge-std/Test.sol";\n',
  })
  symlinkSync('../vendor/forge-std', join(forge, 'lib/forge-std'))
  bundle = await buildSolidityBundle({ cwd: forge, entries: ['src'], env: {} })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/forge-std/src/Test.sol', 'lib/forge-std/src/Vm.sol', 'lib/solmate/src/S.sol', 'src/A.sol'])
}))

test('buildSolidityBundle with manifests carries no dependency config reached through its link out', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    '.env': 'PRIVATE_KEY=0xabc\n',
    '.gitmodules': '[submodule "lib/evil"]\n\tpath = lib/evil\n\turl = https://github.com/e/evil\n',
    'src/A.sol': 'import "evil/E.sol";\nimport "evil2/E.sol";\n',
    'lib/evil/src/E.sol': 'contract E {}\n',
    'lib/evil/foundry.toml': '[profile.default]\n',
    'lib/evil2/src/E.sol': 'contract E {}\n',
  })
  symlinkSync('../../.env', join(tmp, 'lib/evil/remappings.txt'))
  symlinkSync('../../.env', join(tmp, 'lib/evil2/foundry.toml'))
  const { result: bundle, lines } = await captureStderr(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} }))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['.gitmodules', 'foundry.toml', 'lib/evil/foundry.toml', 'lib/evil/src/E.sol', 'lib/evil2/src/E.sol', 'src/A.sol'])
  // Nor are they read as its config.
  t.assert.ok(lines.includes("[loader.solidity] Skipping a dependency's lib/evil/remappings.txt: lib/evil/remappings.txt is a link out of the dependency lib/evil"), lines.join('\n'))
  t.assert.ok(lines.some((l) => l.includes("Skipping a dependency's config") && l.includes('lib/evil2/foundry.toml: refusing to read it')))
  t.assert.ok(lines.some((l) => l === '[stasis] Not carrying lib/evil/remappings.txt: lib/evil/remappings.txt is a link out of the dependency lib/evil'))
}))

test('buildSolidityBundle refuses a package.json a dependency planted as a link, without quoting what it leads to', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    '.env': 'PRIVATE_KEY=0xabc\n',
    '.gitmodules': '[submodule "lib/evil"]\n\tpath = lib/evil\n\turl = https://github.com/e/evil\n',
    'src/A.sol': 'import "evil/E.sol";\n',
    'lib/evil/src/E.sol': 'contract E {}\n',
  })
  symlinkSync('../../.env', join(tmp, 'lib/evil/package.json'))
  await Promise.all([false, true].map((manifests) => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests, env: {} }),
    (err) => err.message === 'Refusing lib/evil/package.json: lib/evil/package.json is a link out of the dependency lib/evil' && !String(err.cause ?? '').includes('0xabc'),
  )))
}))

test('buildSolidityBundle fails on a package.json that doesn\'t parse, rather than giving its files to the parent package', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'contracts/A.sol': 'import "pkg/sub/B.sol";\n',
    'node_modules/pkg/package.json': '{"name":"pkg","version":"1.0.0"}',
    'node_modules/pkg/sub/package.json': '{ "name": SECRET }',
    'node_modules/pkg/sub/B.sol': 'contract B {}\n',
  })
  // The error says where, never what: the parser's own message quotes the text.
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} }), { message: 'node_modules/pkg/sub/package.json is not valid JSON' })
  writeFileSync(join(tmp, 'node_modules/pkg/sub/package.json'), '{\n  "name": "sub",\n}\n')
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} }), { message: 'node_modules/pkg/sub/package.json is not valid JSON (line 3 column 1)' })
}))

test('buildSolidityBundle refuses a dependency config reached through an absolute or /proc lib, and reads it from the root', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'secrets.toml': '# SECRET\n[profile.default]\n',
    'src/A.sol': 'import "dep/D.sol";\n',
    'lib/dep/src/D.sol': 'contract D {}\n',
    // A dependency naming the project's own dir as a lib, through /proc/self/cwd: its "nested"
    // config is the project's file, and may not extend the project's secrets.
    'lib/dep/foundry.toml': '[profile.default]\nlibs = ["/proc/self/cwd/sub"]\n',
    'sub/x/foundry.toml': '[profile.default]\nextends = "../../secrets.toml"\n',
  })
  const root = realpathSync(tmp)
  // A dependency's lib: the "dependency" is the project's dir, and isn't read at all. The root's
  // own absolute lib: its entry is taken as a dependency, which may not extend the project's file.
  for (const [foundry, refused] of [
    ['[profile.default]\n', 'sub/x/foundry.toml: refusing to read it'],
    [`[profile.default]\nlibs = ["lib", "${join(root, 'sub')}"]\n`, 'sub/x/foundry.toml: refusing to extend ../../secrets.toml'],
  ]) {
    writeFileSync(join(tmp, 'foundry.toml'), foundry)
    const cwd = process.cwd()
    process.chdir(tmp)
    try {
      // eslint-disable-next-line no-await-in-loop -- each run rewrites foundry.toml and needs the cwd
      const { result: bundle, lines } = await captureStderr(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} }))
      t.assert.ok(!bundle.sources.has('secrets.toml'))
      t.assert.ok(lines.some((l) => l.includes("Skipping a dependency's config") && l.includes(refused)), lines.join('\n'))
    } finally {
      process.chdir(cwd)
    }
  }
}))

test('buildSolidityBundle with manifests carries the config of a /proc lib by its path in the project', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\nlibs = ["/proc/self/cwd/lib"]\n',
    'src/A.sol': 'contract A {}\n',
    'lib/x/foundry.toml': '[profile.default]\n',
    'lib/x/remappings.txt': 'y/=src/\n',
  })
  const cwd = process.cwd()
  process.chdir(tmp)
  try {
    const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['foundry.toml', 'lib/x/foundry.toml', 'lib/x/remappings.txt', 'src/A.sol'])
  } finally {
    process.chdir(cwd)
  }
}))

test('buildSolidityBundle refuses a path the ownership walk reads differently from the OS', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    '.env': 'PRIVATE_KEY=0xabc\n',
    'src/A.sol': 'import "evil/E.sol";\n',
    // A `\` is part of a name on POSIX: `a\b` is one entry (a link to .env), not the harmless a/b.
    'lib/evil/src/a/b': 'contract Harmless {}\n',
  })
  symlinkSync('../../../.env', join(tmp, 'lib/evil/src/a\\b'))
  symlinkSync('a\\b', join(tmp, 'lib/evil/src/E.sol'))
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    /refused: it resolves to lib\/evil\/src\/E\.sol through lib\/evil\/src\/a\\b, a link out of the dependency lib\/evil/u,
  ))
  // A link target that isn't UTF-8 names a file no string path can: refused, not taken as missing.
  rmSync(join(tmp, 'lib/evil/src/E.sol'))
  symlinkSync(Buffer.from([0xff]), Buffer.from(join(tmp, 'lib/evil/src/E.sol')))
  symlinkSync('../../../.env', Buffer.concat([Buffer.from(`${join(tmp, 'lib/evil/src')}/`), Buffer.from([0xff])]))
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    /refused: lib\/evil\/src\/E\.sol crosses a link stasis can't follow the way the filesystem does/u,
  ))
}))

test('buildSolidityBundle fails on a config that isn\'t UTF-8 or holds a mistyped setting, as forge does', withTmp(async (t, tmp) => {
  writeProject(tmp, { 'foundry.toml': '[profile.default]\n', 'src/A.sol': 'import "x/X.sol";\n', 'lib/x/X.sol': 'contract X {}\n', 'deps/x/X.sol': 'contract Y {}\n' })
  writeFileSync(join(tmp, 'remappings.txt'), Buffer.concat([Buffer.from('x/=lib/x'), Buffer.from([0xff]), Buffer.from('/\n')]))
  await captureStderr(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }), { message: 'remappings.txt: not valid UTF-8' }))
  rmSync(join(tmp, 'remappings.txt'))
  for (const [setting, message] of [
    ['libs = "deps"', '`libs` must be an array of strings'],
    ['src = 1', '`src` must be a string'],
    ['auto_detect_remappings = "no"', '`auto_detect_remappings` must be a boolean'],
    ['extends = { path = "b.toml", strategy = "merge" }', '`extends` must be a path, or a table with a `path` and an optional `strategy` (extend-arrays, replace-arrays, no-collision)'],
  ]) {
    writeFileSync(join(tmp, 'foundry.toml'), `[profile.default]\n${setting}\n`)
    // eslint-disable-next-line no-await-in-loop -- each run rewrites foundry.toml
    await captureStderr(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }), { message: `foundry.toml: ${message}` }))
  }
}))

test('buildSolidityBundle keeps a remappings.txt byte-order mark as forge does, and carries configs whatever they are called', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\nextends = "base.conf"\n',
    'base.conf': '[profile.default]\nsrc = "src"\n',
    // forge's trim keeps U+FEFF, so this remapping's prefix is `﻿x/`: `x/` stays lib/x's.
    'remappings.txt': '﻿x/=lib/other/\n',
    'remaps': 'x/=lib/x/\n',
    'src/A.sol': 'import "x/X.sol";\n',
    'lib/x/X.sol': 'contract X {}\n',
    'lib/other/X.sol': 'contract O {}\n',
  })
  let bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} })
  t.assert.equal(bundle.imports.get('solidity').get('src/A.sol').get('x/X.sol'), 'lib/x/X.sol')
  t.assert.equal(bundle.sources.get('base.conf'), '[profile.default]\nsrc = "src"\n')
  bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, mappingFile: 'remaps', env: {} })
  t.assert.equal(bundle.sources.get('remaps'), 'x/=lib/x/\n')
}))

test('buildSolidityBundle never follows a link from outside the root back into it', withTmp(async (t, tmp) => {
  const proj = join(tmp, 'proj')
  writeProject(proj, { 'foundry.toml': '[profile.default]\n', '.env': 'PRIVATE_KEY=0xabc\n', 'src/A.sol': 'import "evil/Evil.sol";\n' })
  mkdirSync(join(tmp, 'shared/evil/src'), { recursive: true })
  symlinkSync('../../../proj/.env', join(tmp, 'shared/evil/src/Evil.sol'))
  mkdirSync(join(proj, 'lib'))
  symlinkSync('../../shared/evil', join(proj, 'lib/evil'))
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: proj, entries: ['src'], env: {} }),
    /refused: it resolves to lib\/evil\/src\/Evil\.sol through \.\.\/shared\/evil\/src\/Evil\.sol, a link from outside the project root back into it/u,
  ))
}))

test('buildSolidityBundle reads .gitmodules paths as git does, so a quoted submodule is a dependency', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    '.env': 'PRIVATE_KEY=0xabc\n',
    '.gitmodules': '[submodule "evil"]\n\tpath = "vendor/evil"\n\turl = https://github.com/e/evil\n',
    'contracts/A.sol': 'import "../vendor/evil/E.sol";\n',
  })
  mkdirSync(join(tmp, 'vendor/evil'), { recursive: true })
  symlinkSync('../../.env', join(tmp, 'vendor/evil/E.sol'))
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} }),
    /refused: vendor\/evil\/E\.sol is a link out of the dependency vendor\/evil/u,
  ))
}))

test('buildSolidityBundle follows a dependency\'s config linked into another dependency', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    'src/A.sol': 'import "x/X.sol";\n',
    'lib/a/foundry.toml': '[profile.default]\n',
    'lib/shared/remappings.txt': 'x/=../b/src/\n',
    'lib/b/src/X.sol': 'contract X {}\n',
  })
  symlinkSync('../shared/remappings.txt', join(tmp, 'lib/a/remappings.txt'))
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/b/src/X.sol', 'src/A.sol'])
}))

test('buildSolidityBundle fails on a foundry.toml that isn\'t TOML, naming the file and line', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    'src/A.sol': 'import "dep/D.sol";\n',
    'lib/dep/src/D.sol': 'contract D {}\n',
    // forge skips a dependency's config it can't read; here it's an error, not a config left out.
    'lib/dep/foundry.toml': '[profile.default]\nremappings = ["x/=y/"\n',
  })
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    { name: 'TomlError', message: 'lib/dep/foundry.toml: expected "," or "]", found the end of the text at line 3' },
  ))
  // ...and so is its `extends` base.
  writeProject(tmp, { 'lib/dep/foundry.toml': '[profile.default]\nextends = "base.toml"\n', 'lib/dep/base.toml': '[profile.default]\nsrc = "src" junk\n' })
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    { name: 'TomlError', message: 'lib/dep/base.toml: expected the end of the line, found "junk" at line 2' },
  ))
  // With a pinned mapping file, the root foundry.toml is still read for its lib dirs.
  writeProject(tmp, { 'lib/dep/foundry.toml': '[profile.default]\n', 'foundry.toml': '[profile.default]\nlibs = ["lib"\n', 'remappings.txt': 'dep/=lib/dep/src/\n' })
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], mappingFile: 'remappings.txt', env: {} }),
    { name: 'TomlError', message: 'foundry.toml: expected "," or "]", found the end of the text at line 3' },
  ))
}))

test('buildSolidityBundle fails on an invalid remapping, the project\'s or a dependency\'s, naming the file and line but never quoting it', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    'remappings.txt': 'dep/=lib/dep/src/\n# not a remapping\n',
    'src/A.sol': 'import "dep/D.sol";\n',
    'lib/dep/src/D.sol': 'contract D {}\n',
  })
  const fails = (opts, message) => captureStderr(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {}, ...opts }), { message }))
  await fails({}, 'remappings.txt:2: invalid remapping, expected [context:]prefix=target')
  // As written for solc, and as a pinned mapping file, alike.
  await fails({ mappingFile: 'remappings.txt' }, 'remappings.txt:2: invalid remapping, expected [context:]prefix=target')
  // A file named as a mapping by mistake: what it holds isn't echoed, a secret included.
  writeFileSync(join(tmp, 'token.txt'), 'ghp_0123456789abcdefSECRET\n')
  await fails({ mappingFile: 'token.txt' }, 'token.txt:1: invalid remapping, expected [context:]prefix=target')
  await fails({ env: { FOUNDRY_REMAPPINGS: 'sk-live-SECRET' } }, 'FOUNDRY_REMAPPINGS:1: invalid remapping, expected [context:]prefix=target')
  writeFileSync(join(tmp, 'remappings.txt'), 'dep/=lib/dep/src/\n')
  // forge skips a dependency's config holding one; here it's an error, not a config left out.
  writeProject(tmp, { 'lib/dep/foundry.toml': '[profile.default]\nremappings = ["x"]\n' })
  await fails({}, 'lib/dep/foundry.toml: `remappings` entry 1: invalid remapping, expected [context:]prefix=target')
  writeProject(tmp, { 'lib/dep/foundry.toml': '[profile.default]\n', 'lib/dep/remappings.txt': 'y/=src/\n=z\n' })
  await fails({}, 'lib/dep/remappings.txt:2: invalid remapping, expected [context:]prefix=target')
  writeFileSync(join(tmp, 'lib/dep/remappings.txt'), 'y/=src/\n')
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/dep/src/D.sol', 'src/A.sol'])
}))

test('buildSolidityBundle refuses a dependency config whose real path the OS can\'t resolve (past PATH_MAX)', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    '.env': 'PRIVATE_KEY=0xabc\n',
    // Were the .env read as the dependency's remappings.txt, `PRIVATE_KEY/` would map here.
    'src/A.sol': 'import "evil/E.sol";\nimport "PRIVATE_KEY/Y.sol";\n',
    'lib/evil/src/E.sol': 'contract E {}\n',
    'lib/evil/foundry.toml': '[profile.default]\n',
    'lib/evil/0xabc/Y.sol': 'contract Y {}\n',
  })
  // lib/evil/remappings.txt -> a chain ending in a link to the project's .env: readable, but its real
  // path is past PATH_MAX.
  linkPastPathMax(join(tmp, 'lib/evil'), 'remappings.txt', (levels) => `${'../'.repeat(levels + 2)}.env`)
  t.assert.equal(readFileSync(join(tmp, 'lib/evil/remappings.txt'), 'utf8'), 'PRIVATE_KEY=0xabc\n')
  await Promise.all([false, true].map(async (manifests) => {
    const { lines } = await captureStderr(() => t.assert.rejects(
      () => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests, env: {} }),
      (err) => err.message.includes('Unresolved import: PRIVATE_KEY/Y.sol from src/A.sol'),
    ))
    t.assert.ok(lines.some((l) => l.includes("Skipping a dependency's") && l.includes('lib/evil/remappings.txt')), lines.join('\n'))
  }))
}))

test('buildSolidityBundle resolves an `extends` through a symlink as forge does, and carries the file it read', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    // `sub` is a link to real/in: forge reads real/in/../base.toml, i.e. real/base.toml, not base.toml.
    'foundry.toml': '[profile.default]\nextends = "sub/../base.toml"\n',
    'base.toml': '[profile.default]\nremappings = ["x/=lib/textual/"]\n',
    'real/base.toml': '[profile.default]\nremappings = ["x/=lib/physical/"]\n',
    'real/in/.keep': '',
    'src/A.sol': 'import "x/X.sol";\n',
    'lib/textual/X.sol': 'contract T {}\n',
    'lib/physical/X.sol': 'contract P {}\n',
  })
  symlinkSync('real/in', join(tmp, 'sub'))
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} })
  t.assert.equal(bundle.imports.get('solidity').get('src/A.sol').get('x/X.sol'), 'lib/physical/X.sol')
  t.assert.ok(bundle.sources.has('real/base.toml') && !bundle.sources.has('base.toml'))
}))

test('buildSolidityBundle with manifests fails on a config the resolution read but can\'t carry', withTmp(async (t, tmp) => {
  const proj = join(tmp, 'proj')
  writeProject(proj, { 'src/A.sol': 'contract A {}\n' })
  writeFileSync(join(tmp, 'shared-base.toml'), '[profile.default]\nsrc = "src"\n')
  for (const [base, why] of [
    ['base.env', '.env files and hardhat.config.* are never carried'],
    ['.env.toml', '.env files and hardhat.config.* are never carried'],
    ['Base.ENV', '.env files and hardhat.config.* are never carried'],
    ['.env.local', '.env files and hardhat.config.* are never carried'],
    ['HARDHAT.CONFIG.TOML', '.env files and hardhat.config.* are never carried'],
    ['Hardhat.config.toml', '.env files and hardhat.config.* are never carried'],
    ['../shared-base.toml', 'it lies outside the bundle root'],
  ]) {
    if (!base.startsWith('../')) writeFileSync(join(proj, base), '[profile.default]\nsrc = "src"\n')
    writeFileSync(join(proj, 'foundry.toml'), `[profile.default]\nextends = "${base}"\n`)
    // eslint-disable-next-line no-await-in-loop -- each run rewrites foundry.toml
    await t.assert.rejects(() => buildSolidityBundle({ cwd: proj, entries: ['src'], manifests: true, env: {} }), { message: `--manifests can't carry ${base}, which the Solidity resolution read: ${why}` })
    // Without --manifests there's nothing to carry: the resolution is forge's.
    // eslint-disable-next-line no-await-in-loop -- each run rewrites foundry.toml
    const bundle = await buildSolidityBundle({ cwd: proj, entries: ['src'], env: {} })
    t.assert.deepStrictEqual([...bundle.sources.keys()], ['src/A.sol'])
  }
}))

test('buildSolidityBundle with manifests refuses a config whose real path the OS can\'t give (past PATH_MAX), not another file of that name', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    // `L/../base.toml`: L leads to a dir whose real path is past PATH_MAX, and forge reads the base
    // beside that dir. Normalized, the name would be the root's base.toml: another file.
    'foundry.toml': '[profile.default]\nextends = "L/../base.toml"\n',
    'base.toml': '[profile.default]\nremappings = ["x/=lib/textual/"]\n',
    'src/A.sol': 'import "x/X.sol";\n',
    'lib/textual/X.sol': 'contract T {}\n',
    'lib/physical/X.sol': 'contract P {}\n',
  })
  linkPastPathMax(tmp, 'L', () => 'in', () => {
    mkdirSync('in')
    writeFileSync('base.toml', '[profile.default]\nremappings = ["x/=lib/physical/"]\n')
  })
  // However the path is spelled, from the root: as given, through `./`, or with a doubled `/`.
  for (const extendsPath of ['L/../base.toml', `${tmp}/./L/../base.toml`, `${dirname(tmp)}//${basename(tmp)}/L/../base.toml`]) {
    writeFileSync(join(tmp, 'foundry.toml'), `[profile.default]\nextends = "${extendsPath}"\n`)
    // eslint-disable-next-line no-await-in-loop -- each run rewrites foundry.toml
    const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} })
    t.assert.equal(bundle.imports.get('solidity').get('src/A.sol').get('x/X.sol'), 'lib/physical/X.sol')
    // eslint-disable-next-line no-await-in-loop -- each run rewrites foundry.toml
    await t.assert.rejects(
      () => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} }),
      { message: "--manifests can't carry L/../base.toml, which the Solidity resolution read: L/../base.toml crosses a link stasis can't follow the way the filesystem does" },
    )
  }
}))

test('buildSolidityBundle never reads the process\'s stdin as a config, a dependency\'s or the project\'s', { skip: !existsSync('/proc/self/fd/0') }, withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    'src/A.sol': 'contract A {}\n',
    'lib/a/foundry.toml': '[profile.default]\n',
    'lib/b/B.sol': '',
    'lib/c/foundry.toml': '[profile.default]\nextends = "base.toml"\n',
  })
  // A pipe on stdin is a link whose end the OS can't name (`pipe:[N]`): refused, not read.
  symlinkSync('/proc/self/fd/0', join(tmp, 'lib/a/remappings.txt'))
  symlinkSync('/dev/stdin', join(tmp, 'lib/b/foundry.toml'))
  symlinkSync('/proc/self/fd/0', join(tmp, 'lib/c/base.toml'))
  const unresolved = (path) => `${path} crosses a link stasis can't follow the way the filesystem does`
  t.assert.deepStrictEqual(await bundleWithOpenStdin(tmp), [
    `[loader.solidity] Skipping a dependency's lib/a/remappings.txt: ${unresolved('lib/a/remappings.txt')}`,
    `[loader.solidity] Skipping a dependency's config: lib/b/foundry.toml: refusing to read it: ${unresolved('lib/b/foundry.toml')}`,
    `[loader.solidity] Skipping a dependency's config: lib/c/foundry.toml: refusing to extend base.toml: ${unresolved('lib/c/base.toml')}`,
    'OK src/A.sol',
  ])
  // The project's own link to it, or a FIFO, is read only if it's a regular file: it isn't.
  rmSync(join(tmp, 'lib'), { recursive: true })
  symlinkSync('/dev/stdin', join(tmp, 'remappings.txt'))
  t.assert.deepStrictEqual(await bundleWithOpenStdin(tmp), ['ERR remappings.txt: not a regular file'])
  rmSync(join(tmp, 'remappings.txt'))
  spawnSync('mkfifo', [join(tmp, 'remappings.txt')])
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }), { message: 'remappings.txt: not a regular file' })
}))

test('buildSolidityBundle never fails on a .gitmodules the library refuses, and takes a submodule\'s url as written', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    'src/A.sol': 'import "x/X.sol";\nimport "../vendor/evil/E.sol";\n',
    'lib/x/src/X.sol': 'contract X {}\n',
    'secret/K.sol': 'contract K {}\n',
    // git registers vendor/evil (`update = none` makes git submodule update skip it); stasis reads
    // it submodule by submodule, and vendor/evil stays a dependency, its link out refused.
    '.gitmodules': '[core]\n\tbare = false\n[submodule "vendor/evil"]\n\tpath = vendor/evil\n\turl = https://github.com/e/evil\n\tupdate = none\n\tactive = true\n',
  })
  mkdirSync(join(tmp, 'vendor/evil'), { recursive: true })
  symlinkSync('../../secret/K.sol', join(tmp, 'vendor/evil/E.sol'))
  const { lines } = await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => err.message.includes('refused: vendor/evil/E.sol is a link out of the dependency vendor/evil'),
  ))
  t.assert.ok(lines.includes('[loader.solidity] .gitmodules: a section of [core] where .gitmodules has [submodule "name"] alone, at line 1; reading it submodule by submodule'), lines.join('\n'))
  rmSync(join(tmp, 'vendor/evil/E.sol'))
  writeFileSync(join(tmp, 'vendor/evil/E.sol'), 'contract E {}\n')
  const { result: named } = await captureStderr(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }))
  t.assert.equal(named.modules.get('vendor/evil').name, 'e/evil')
  writeFileSync(join(tmp, 'src/A.sol'), 'import "x/X.sol";\n')
  // A url relative to the superproject's remote, or none, still makes lib/x a submodule: a
  // dependency, but not one with a GitHub name to bucket it by.
  for (const url of ['\turl = ../x.git\n', '']) {
    writeFileSync(join(tmp, '.gitmodules'), `[submodule "x"]\n\tpath = lib/x\n${url}`)
    // eslint-disable-next-line no-await-in-loop -- each run rewrites .gitmodules
    const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/x/src/X.sol', 'src/A.sol'])
    t.assert.equal(bundle.modules.get('lib/x'), undefined)
  }
}))

test('buildSolidityBundle keeps a submodule whose .gitmodules path doesn\'t read a dependency, failing closed', withTmp(async (t, tmp) => {
  // deps/x is outside forge's libs: only .gitmodules makes it a dependency, and a planted link in
  // it to the project's .env must stay refused however its path is spelled, and whichever of two
  // paths given it git reads (the last in a checkout, the first from a commit).
  writeProject(tmp, { 'foundry.toml': '[profile.default]\nremappings = ["x/=deps/x/src/"]\n', '.env': 'PRIVATE_KEY=0xabc\n', 'src/A.sol': 'import "x/Evil.sol";\n' })
  mkdirSync(join(tmp, 'deps/x/src'), { recursive: true })
  symlinkSync('../../../.env', join(tmp, 'deps/x/src/Evil.sol'))
  for (const section of [
    '[submodule "x"]\n\tpath = ./deps/x\n',
    '[submodule "x"]\n\tpath = deps/x/\n',
    '[submodule.x]\n\tpath = deps/x\n',
    '[submodule "x"]\n\tpath = lib/none\n\tpath = deps/x\n',
    '[submodule "x"]\n\tpath = deps/x\n\tpath = lib/none\n',
    '[submodule "x"]\n\tpath = lib/none\n[submodule "x"]\n\tpath = deps/x\n',
  ]) {
    writeFileSync(join(tmp, '.gitmodules'), `${section}\turl = https://github.com/e/x\n`)
    // eslint-disable-next-line no-await-in-loop -- each run rewrites .gitmodules
    await captureStderr(() => t.assert.rejects(
      () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
      (err) => err.message.includes('refused: deps/x/src/Evil.sol is a link out of the dependency deps/x'),
      section,
    ))
  }
}))

test('buildSolidityBundle refuses a .gitmodules git refuses, so no submodule section is read past', withTmp(async (t, tmp) => {
  // deps/x is outside forge's libs: only its .gitmodules section makes it a dependency. A header git
  // doesn't read would lose that section, deps/x then the project's own, its link to .env trusted.
  writeProject(tmp, { 'foundry.toml': '[profile.default]\nremappings = ["x/=deps/x/src/"]\n', '.env': 'PRIVATE_KEY=0xabc\n', 'src/A.sol': 'import "x/Evil.sol";\n' })
  mkdirSync(join(tmp, 'deps/x/src'), { recursive: true })
  symlinkSync('../../../.env', join(tmp, 'deps/x/src/Evil.sol'))
  const x = '\n\tpath = deps/x\n\turl = https://github.com/e/x\n'
  for (const [gitmodules, what, line] of [
    [`[submodule.deps/x]${x}`, "a character git doesn't take in a section name", 1],
    [`[submodule "deps/x"${x}`, 'a subsection with no "]" right after it', 1],
    [`[submodule deps/x]${x}`, 'a section name and then no quoted subsection', 1],
    [`[submodule "y"]\n\tpath = lib/y\n\turl = https://github.com/o/y\n[submodule deps/x]${x}`, 'a section name and then no quoted subsection', 4],
  ]) {
    writeFileSync(join(tmp, '.gitmodules'), gitmodules)
    // eslint-disable-next-line no-await-in-loop -- each run rewrites .gitmodules
    await t.assert.rejects(
      () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
      { message: `.gitmodules: ${what} at line ${line}; git refuses such a file` },
      gitmodules,
    )
  }
}))

test('buildSolidityBundle refuses a .sol file that isn\'t UTF-8, rather than bundle it with U+FFFD in it', withTmp(async (t, tmp) => {
  // \xe9 alone is Latin-1's é: solc refuses it, and the bundle must hold the file's own text.
  writeProject(tmp, { 'src/A.sol': 'import "./B.sol";\ncontract A {}\n' })
  writeFileSync(join(tmp, 'src/B.sol'), Buffer.from('// caf\xe9\ncontract B {}\n', 'latin1'))
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], env: {} }), { message: 'src/B.sol: not valid UTF-8' })
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src/B.sol'], env: {} }), { message: 'src/B.sol: not valid UTF-8' })
  // A byte-order mark is UTF-8: kept, as written.
  writeFileSync(join(tmp, 'src/B.sol'), '\uFEFFcontract B {}\n')
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], env: {} })
  t.assert.equal(bundle.sources.get('src/B.sol'), '\uFEFFcontract B {}\n')
}))

test('buildSolidityBundle fails on a package.json or config that is there but can\'t be read; one that leads nowhere is none, as Node reads it', withTmp(async (t, tmp) => {
  writeProject(tmp, { 'foundry.toml': '[profile.default]\n', 'package.json': '{"name":"proj","version":"1.0.0"}', 'src/A.sol': 'import "dep/D.sol";\n', 'lib/dep/src/D.sol': 'contract D {}\n' })
  const build = () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} })
  // A dependency's package.json that loops: walked past, the dependency's files would be bucketed
  // as the project's.
  symlinkSync('package.json', join(tmp, 'lib/dep/package.json'))
  await t.assert.rejects(build, { message: "lib/dep/package.json: can't be read (ELOOP)" })
  // A link to nothing is no package.json, as to Node.
  rmSync(join(tmp, 'lib/dep/package.json'))
  symlinkSync('gone.json', join(tmp, 'lib/dep/package.json'))
  t.assert.deepStrictEqual([...(await build()).sources.keys()].toSorted(), ['lib/dep/src/D.sol', 'src/A.sol'])
  // The project's own config that loops: named from the root.
  symlinkSync('remappings.txt', join(tmp, 'remappings.txt'))
  await t.assert.rejects(build, { message: "remappings.txt: can't be read (ELOOP)" })
}))

test('buildBundle refuses a package.json it can\'t read on the walk up to a bucket\'s name, as it refuses a malformed one', withTmp(async (t, tmp) => {
  // pkg/sub/package.json marks a type only: the bucket's name is pkg/package.json's.
  writeProject(tmp, { '.git/HEAD': '', 'package.json': '{"name":"proj","version":"1.0.0"}', 'index.cjs': "require('./pkg/sub/a.js')\n", 'pkg/sub/package.json': '{"type":"commonjs"}', 'pkg/sub/a.js': '' })
  const build = () => buildBundle({ cwd: tmp, entries: ['index.cjs'] })
  writeFileSync(join(tmp, 'pkg/package.json'), '{ bad')
  await t.assert.rejects(build, { code: 'ERR_INVALID_PACKAGE_CONFIG' })
  rmSync(join(tmp, 'pkg/package.json'))
  symlinkSync('package.json', join(tmp, 'pkg/package.json'))
  await t.assert.rejects(build, { code: 'ERR_INVALID_PACKAGE_CONFIG' })
}))

test('buildBundle --mainFields refuses a root package.json that does not parse rather than recording workspace@0.0.0', withTmp(async (t, tmp) => {
  // Read nowhere else: a pnpm workspace's root (no tsconfig lookup reads it), an .mjs entry (no type lookup).
  writeProject(tmp, { 'pnpm-workspace.yaml': 'packages: []\n', 'package.json': '{"name":"root",}', 'index.mjs': 'export {}\n' })
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.mjs'], mainFields: ['main'] }), /^Error: package\.json is not valid JSON/u)
}))

test('buildSolidityBundle never stalls on a package.json that isn\'t a regular file', withTmp(async (t, tmp) => {
  writeProject(tmp, { 'contracts/A.sol': 'import "pkg/P.sol";\n', 'node_modules/pkg/P.sol': 'contract P {}\n' })
  // A FIFO: read blocking, it would wait for a writer forever.
  spawnSync('mkfifo', [join(tmp, 'node_modules/pkg/package.json')])
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} }), { message: 'node_modules/pkg/package.json: not a regular file' })
}))

test('buildSolidityBundle resolves a dependency\'s `extends` through its own symlink as forge does', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\n',
    'src/A.sol': 'import "y/Y.sol";\n',
    // `sub` is a link to real/in: forge reads real/base.toml; a `..` taken textually would refuse it.
    'lib/dep/foundry.toml': '[profile.default]\nextends = "sub/../base.toml"\n',
    'lib/dep/real/base.toml': '[profile.default]\nremappings = ["y/=src/"]\n',
    'lib/dep/real/in/.keep': '',
    'lib/dep/src/Y.sol': 'contract Y {}\n',
  })
  symlinkSync('real/in', join(tmp, 'lib/dep/sub'))
  const { result: bundle, lines } = await captureStderr(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }))
  t.assert.equal(bundle.imports.get('solidity').get('src/A.sol').get('y/Y.sol'), 'lib/dep/src/Y.sol')
  t.assert.deepStrictEqual(lines, [])
}))

test('buildSolidityBundle with --mapping and manifests carries the root config read for its lib dirs, `extends` base included', withTmp(async (t, tmp) => {
  const proj = join(tmp, 'proj')
  writeProject(proj, {
    'foundry.toml': '[profile.default]\nextends = "base.toml"\n',
    'base.toml': '[profile.default]\nlibs = ["deps"]\n',
    'remappings.txt': 'x/=deps/x/\n',
    'src/A.sol': 'import "x/X.sol";\n',
    'deps/x/X.sol': 'contract X {}\n',
  })
  const opts = { cwd: proj, entries: ['src'], mappingFile: 'remappings.txt', manifests: true, env: {} }
  const bundle = await buildSolidityBundle(opts)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['base.toml', 'deps/x/X.sol', 'foundry.toml', 'remappings.txt', 'src/A.sol'])
  // ...and fails on one it can't carry, as without --mapping.
  writeFileSync(join(tmp, 'shared-base.toml'), '[profile.default]\nlibs = ["deps"]\n')
  writeFileSync(join(proj, 'foundry.toml'), '[profile.default]\nextends = "../shared-base.toml"\n')
  await t.assert.rejects(() => buildSolidityBundle(opts), { message: "--manifests can't carry ../shared-base.toml, which the Solidity resolution read: it lies outside the bundle root" })
}))

test('buildSolidityBundle with manifests tags a package.json `json`, any other config (`--mapping=remaps.json`) `resource`', withTmp(async (t, tmp) => {
  writeProject(tmp, { 'package.json': '{ "name": "proj", "version": "1.0.0" }\n', 'remaps.json': 'x/=lib/x/\n', 'src/A.sol': 'import "x/X.sol";\n', 'lib/x/X.sol': 'contract X {}\n' })
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], mappingFile: 'remaps.json', manifests: true, env: {} })
  t.assert.equal(bundle.formats.get('remaps.json'), 'resource')
  t.assert.equal(bundle.formats.get('package.json'), 'json')
}))

test('buildSolidityBundle reads a package.json with a byte-order mark, as npm does, and carries it as written', withTmp(async (t, tmp) => {
  const pkg = '\uFEFF{ "name": "proj", "version": "1.0.0" }\n'
  writeProject(tmp, { 'package.json': pkg, 'src/A.sol': 'contract A {}\n', 'node_modules/dep/package.json': '\uFEFF{ "name": "dep", "version": "2.0.0" }\n', 'node_modules/dep/D.sol': 'contract D {}\n' })
  writeFileSync(join(tmp, 'src/A.sol'), 'import "dep/D.sol";\n')
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} })
  t.assert.equal(bundle.sources.get('package.json'), pkg)
  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(), ['.', 'node_modules/dep'])
  t.assert.equal(bundle.modules.get('node_modules/dep').version, '2.0.0')
}))

test('buildBashBundle and buildRustBundle walk past a malformed package.json, as they always have', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'run.sh': '#!/bin/sh\n. ./sub/lib.sh\n',
    'sub/lib.sh': 'echo hi\n',
    'sub/package.json': '{ "name": "sub",\n}\n',
    'src/main.rs': 'mod a;\nfn main() {}\n',
    'src/a.rs': '',
    'src/package.json': '{ bad',
  })
  t.assert.deepStrictEqual([...(await buildBashBundle({ cwd: tmp, entries: ['run.sh'] })).sources.keys()].toSorted(), ['run.sh', 'sub/lib.sh'])
  t.assert.deepStrictEqual([...(await buildRustBundle({ cwd: tmp, entries: ['src/main.rs'] })).sources.keys()].toSorted(), ['src/a.rs', 'src/main.rs'])
}))

test('buildBashBundle tags only node_modules buckets npm, node_modules a path segment as stasis add has it', withTmp(async (t, tmp) => {
  writeProject(tmp, {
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

test('buildSolidityBundle with --mapping bundles when forge would reject the root foundry.toml', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\nextends = "missing.toml"\n',
    'remappings.txt': 'x/=lib/x/\n',
    'lib/x/X.sol': 'contract X {}\n',
    'src/A.sol': 'import "x/X.sol";\n',
  })
  const { result: bundle, lines } = await captureStderr(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], mappingFile: 'remappings.txt', env: {} }))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/x/X.sol', 'src/A.sol'])
  t.assert.ok(lines.some((l) => l.includes('Using the default lib dirs')))
}))

test('a missing extensionless entry alone is a mistyped path, not a Solidity directory', withTmp(async (t, tmp) => {
  writeProject(tmp, { 'index.js': '' })
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['indx'] }), /buildBundle: no such file or directory: indx/u)
  await captureStderr(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['indx'] }), /No such file or directory: indx/u))
  const r = await runCli(['bundle', 'indx'], { cwd: tmp })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Error: no such file or directory: indx/u)
}))

test('buildSolidityBundle refuses a remapping target outside the project root', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\nremappings = ["x/=/opt/evil/", "up/=../elsewhere/"]\n',
    'opt/evil/X.sol': 'contract X {}\n',
    'src/A.sol': 'import "x/X.sol";\nimport "up/Y.sol";\n',
  })
  await captureStderr(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => err.message.includes('x/X.sol from src/A.sol (refused: it resolves to /opt/evil/X.sol, outside the project root)')
      && err.message.includes('up/Y.sol from src/A.sol (refused: it resolves to ../elsewhere/Y.sol, outside the project root)'),
  ))
}))

test('buildSolidityBundle with manifests carries configs as written, never `.env`, hardhat.config.* or a dependency\'s outside `extends`', withTmp(async (t, tmp) => {
  const files = {
    'foundry.toml': [
      '[profile.default]',
      'src = "src"',
      'eth_rpc_url = "https://eth-mainnet.g.alchemy.com/v2/KEY1"',
      'etherscan_api_key = "KEY2"',
      '',
      '[rpc_endpoints]',
      'mainnet = "https://mainnet.infura.io/v3/KEY3"',
      '',
      '[etherscan]',
      'mainnet = { key = "KEY4" }',
      '',
      '[fmt]',
      'line_length = 100',
      '',
    ].join('\n'),
    '.gitmodules': '[submodule "lib/dep"]\n\tpath = lib/dep\n\turl = https://user:KEY5@github.com/o/dep.git\n',
    '.env': 'PRIVATE_KEY=KEY6\n',
    'hardhat.config.ts': 'export default { networks: { x: { accounts: ["KEY7"] } } }\n',
    'src/A.sol': 'import "dep/D.sol";\n',
    'lib/dep/src/D.sol': 'contract D {}\n',
    'lib/dep/foundry.toml': '[profile.default]\nextends = "../../.env"\n',
  }
  writeProject(tmp, files)
  const { result: bundle, lines } = await captureStderr(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} }))
  // The configs are carried byte for byte, whatever they hold; stasis doesn't edit them.
  const carried = [...bundle.sources].filter(([p]) => !p.endsWith('.sol'))
  t.assert.deepStrictEqual(carried.map(([p]) => p).toSorted(), ['.gitmodules', 'foundry.toml', 'lib/dep/foundry.toml'])
  for (const [p, text] of carried) t.assert.equal(text, files[p], p)
  // `.env` and hardhat.config.* are never carried, and the submodule's `extends` reaching the
  // project's `.env` is neither read as config nor carried.
  for (const [, text] of bundle.sources) t.assert.doesNotMatch(text, /KEY[67]/u)
  t.assert.ok(lines.includes("[loader.solidity] Skipping a dependency's config: lib/dep/foundry.toml: refusing to extend ../../.env: it resolves to the project's own .env"), lines.join('\n'))
}))

test('buildSolidityBundle says when the environment shaped the resolution; buildBundle passes `env` on', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\nremappings = ["x/=lib/default/"]\n[profile.CI]\nremappings = ["x/=lib/ci/"]\n',
    'lib/default/X.sol': 'contract X {}\n',
    'lib/ci/X.sol': 'contract X {}\n',
    'src/A.sol': 'import "x/X.sol";\n',
  })
  const { result: bundle, lines } = await captureStderr(() => buildBundle({ cwd: tmp, entries: ['src'], env: { FOUNDRY_PROFILE: 'ci' } }))
  // Profile names match case-insensitively, as in forge.
  t.assert.equal(bundle.imports.get('solidity').get('src/A.sol').get('x/X.sol'), 'lib/ci/X.sol')
  t.assert.ok(lines.some((l) => l.includes('Solidity imports resolved with FOUNDRY_PROFILE=ci from the environment')))
  const { lines: quiet } = await captureStderr(() => buildBundle({ cwd: tmp, entries: ['src'], env: {} }))
  t.assert.ok(!quiet.some((l) => l.includes('from the environment')))
}))

test('buildSolidityBundle skips a missing or empty entry directory, as forge skips an absent script/', withTmp(async (t, tmp) => {
  writeProject(tmp, { 'foundry.toml': '[profile.default]\n', 'src/A.sol': 'contract A {}\n', 'test/A.t.sol': 'contract T {}\n' })
  const { result: bundle, lines } = await captureStderr(() => buildSolidityBundle({ cwd: tmp, entries: ['src', 'test', 'script'], env: {} }))
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['src/A.sol', 'test/A.t.sol'])
  t.assert.ok(lines.some((l) => l.includes('Skipping script/: no such directory')))
  mkdirSync(join(tmp, 'script'))
  const { lines: empty } = await captureStderr(() => buildSolidityBundle({ cwd: tmp, entries: ['src', 'test', 'script'], env: {} }))
  t.assert.ok(empty.some((l) => l.includes('Skipping script/: no .sol files under it')))
  await captureStderr(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['script', 'missing'], env: {} }), /No \.sol files under script\/, missing\//u))
  const r = await runCli(['bundle', '-o', join(tmp, 'out.br'), 'src', 'test', 'script', 'nope'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /Skipping nope\/: no such directory/u)
}))

test('buildSolidityBundle with --mapping keeps forge\'s library lookups and the mapping\'s `extends`', withTmp(async (t, tmp) => {
  writeProject(tmp, {
    'foundry.toml': '[profile.default]\nextends = "base.toml"\n',
    'base.toml': '[profile.default]\nremappings = ["dep/=lib/dep/src/"]\n',
    'src/A.sol': 'import "dep/A.sol";\n',
    'lib/dep/src/A.sol': 'import "src/B.sol";\n',
    'lib/dep/src/B.sol': 'contract B {}\n',
    // A stasis-style mapping file: `remappings` outside any table (forge itself rejects that).
    'mapping.toml': 'remappings = ["dep/=lib/dep/src/"]\n',
  })
  const mappings = ['foundry.toml', 'mapping.toml']
  const bundles = await Promise.all(mappings.map((mappingFile) => buildSolidityBundle({ cwd: tmp, entries: ['src'], mappingFile, env: {} })))
  bundles.forEach((bundle, i) => {
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/dep/src/A.sol', 'lib/dep/src/B.sol', 'src/A.sol'], mappings[i])
  })
}))

test('buildSolidityBundle takes a root remappings.txt as written when there is no foundry.toml', withTmp(async (t, tmp) => {
  // solc and Hardhat apply `@oz/=lib/oz` verbatim: `@oz/X.sol` is `lib/ozX.sol`.
  writeProject(tmp, { 'remappings.txt': '@oz/=lib/oz\n', 'lib/ozX.sol': 'contract X {}\n', 'lib/oz/X.sol': 'contract Y {}\n', 'contracts/A.sol': 'import "@oz/X.sol";\n' })
  let bundle = await buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} })
  t.assert.equal(bundle.imports.get('solidity').get('contracts/A.sol').get('@oz/X.sol'), 'lib/ozX.sol')
  // With a foundry.toml, forge reads it slash-terminated.
  writeFileSync(join(tmp, 'foundry.toml'), '[profile.default]\nsrc = "contracts"\n')
  bundle = await buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} })
  t.assert.equal(bundle.imports.get('solidity').get('contracts/A.sol').get('@oz/X.sol'), 'lib/oz/X.sol')
}))

test('buildSolidityBundle resolves unscoped node_modules packages (hardhat/console.sol) with no mapping', withTmp(async (t, tmp) => {
  mkdirSync(join(tmp, 'contracts'), { recursive: true })
  mkdirSync(join(tmp, 'node_modules/hardhat'), { recursive: true })
  mkdirSync(join(tmp, 'node_modules/@scope/pkg/contracts'), { recursive: true })
  writeFileSync(join(tmp, 'contracts/A.sol'), 'import "hardhat/console.sol";\nimport "@scope/pkg/contracts/X.sol";\ncontract A {}\n')
  writeFileSync(join(tmp, 'node_modules/hardhat/package.json'), '{"name":"hardhat","version":"2.22.0"}')
  writeFileSync(join(tmp, 'node_modules/hardhat/console.sol'), 'library console {}\n')
  // An `exports` map without the Solidity paths doesn't hide them.
  writeFileSync(join(tmp, 'node_modules/@scope/pkg/package.json'), '{"name":"@scope/pkg","version":"1.0.0","exports":{".":"./index.js"}}')
  writeFileSync(join(tmp, 'node_modules/@scope/pkg/contracts/X.sol'), 'contract X {}\n')
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['contracts/A.sol'], env: {} })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['contracts/A.sol', 'node_modules/@scope/pkg/contracts/X.sol', 'node_modules/hardhat/console.sol'])
}))

test('buildSolidityBundle rejects a directory entry holding no .sol file', async (t) => {
  await t.assert.rejects(
    () => buildSolidityBundle({ cwd: join(fixtures, 'foundry-project'), entries: ['docs'], env: {} }),
    /No \.sol files under docs\//u,
  )
})

test('buildBundle rejects a directory entry or --manifests outside a Solidity bundle', async (t) => {
  const cwd = join(fixtures, 'foundry-project')
  await t.assert.rejects(() => buildBundle({ cwd, entries: ['src', 'a.js'] }), /directory entry is only supported for Solidity bundles/u)
  await t.assert.rejects(() => buildBundle({ cwd, entries: ['a.js'], manifests: true }), /--manifests is only valid for \.sol bundles/u)
})

cliTest('CLI: bundle takes Solidity directory entries and --manifests, and extract restores the manifests', withTmp(async (t, tmp) => {
  const out = join(tmp, 'sol.stasis.code.br')
  const r = await runCli(['bundle', '--manifests', '-o', out, 'src', 'test', 'script'], { cwd: join(fixtures, 'foundry-project') })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /Bundled 17 files/u)
  const dir = join(tmp, 'extracted')
  t.assert.equal((await runCli(['extract', `--output=${dir}`, out])).status, 0)
  t.assert.equal(readFileSync(join(dir, 'lib/openzeppelin-contracts/remappings.txt'), 'utf8'), '@openzeppelin/contracts/=contracts/\n')
  t.assert.ok(existsSync(join(dir, 'src/Standalone.sol')))
}))

cliTest('CLI: bundle rejects a directory entry mixed with non-Solidity entries, and --manifests for JS', async (t) => {
  const cwd = join(fixtures, 'foundry-project')
  // Beside JS entries, a directory one is of the Solidity ones (see bundle-config.test.js).
  let r = await runCli(['bundle', 'src', 'a.php'], { cwd })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /directory entry is only supported for Solidity bundles/u)
  r = await runCli(['bundle', 'nope', 'a.js'], { cwd })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /no such file or directory: nope/u)
  r = await runCli(['bundle', '--manifests', 'a.js'], { cwd })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--manifests is only valid for \.sol bundles/u)
})

test('bundleCommand writes a brotli-compressed stasis Bundle that round-trips through Bundle.parse', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  const buf = readFileSync(outPath)
  // First byte of plain JSON is '{' (0x7b); brotli output must not start with that.
  t.assert.notEqual(buf[0], 0x7b)
  const text = brotliDecompressSync(buf).toString('utf8')
  const parsed = Bundle.parse(text)
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol'],
  )
  t.assert.equal(parsed.imports.get('solidity').get('src/A.sol').get('./B.sol'), 'src/B.sol')
}))

test('bundleCommand creates intermediate directories for the output path', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'nested', 'deeper', 'out.stasis.code.br')
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  const text = brotliDecompressSync(readFileSync(outPath)).toString('utf8')
  t.assert.ok(text.includes('"src/A.sol"'))
}))

test('bundleCommand does not write the output file when bundling fails on unresolved imports', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await t.assert.rejects(
    () => bundleCommand({ cwd: join(fixtures, 'missing'), entries: ['src/A.sol'], output: outPath }),
    /Solidity bundle has unresolved imports/,
  )
  t.assert.ok(!existsSync(outPath), 'no output should be written when bundling fails')
}))

// CLI integration

cliTest('CLI: bundle with no files prints usage', async (t) => {
  const r = await runCli(['bundle'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Nothing to bundle/)
})

cliTest('CLI: bundle rejects an arg with an unsupported extension', async (t) => {
  const r = await runCli(['bundle', 'foo.txt'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /bundle entries must all be \.sol/)
})

cliTest('CLI: bundle rejects mixing .sol and .php entries', async (t) => {
  const r = await runCli(['bundle', 'a.sol', 'b.php'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /bundle entries must all be \.sol/)
})

cliTest('CLI: bundle rejects --mapping when entries are JS', async (t) => {
  const r = await runCli(['bundle', '--mapping=remappings.txt', 'a.js'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--mapping is only valid for \.sol bundles/)
})

cliTest('CLI: bundle rejects --scope when entries are .sol', async (t) => {
  const r = await runCli(['bundle', '--scope=full', 'a.sol'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--scope is only valid for JS bundles/)
})

cliTest('CLI: bundle exits non-zero and writes no output when there are unresolved imports', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.sol'], { cwd: join(fixtures, 'missing') })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Solidity bundle has unresolved imports/)
  t.assert.match(r.stderr, /@missing\/Nope\.sol/)
  t.assert.ok(!existsSync(outPath), 'output file must not be written when bundling fails')
}))

cliTest('CLI: bundle writes a brotli-compressed Bundle to stasis.code.br by default when no -o is given', withTmp(async (t, tmp) => {
  // Copy the fixture into a temp dir so the default-named artifact lands there
  // (and never pollutes the repo's fixtures).
  cpSync(join(fixtures, 'basic'), tmp, { recursive: true })
  const r = await runCli(['bundle', 'src/A.sol'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const buf = readFileSync(join(tmp, 'stasis.code.br'))
  t.assert.notEqual(buf[0], 0x7b, 'output must be brotli, not JSON')
  const parsed = Bundle.parse(brotliDecompressSync(buf).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol'],
  )
}))

cliTest('CLI: bundle writes a brotli-compressed Bundle to stdout with --output=-', async (t) => {
  // Capture stdout as binary: no `encoding`, so it is a Buffer.
  // --output=- writes nothing to disk, so running in the read-only fixture is safe.
  const r = await spawnAsync(process.execPath, [cli, 'bundle', '--output=-', 'src/A.sol'], {
    cwd: join(fixtures, 'basic'),
    env: cleanEnv,
  })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr.toString('utf8')}`)
  t.assert.notEqual(r.stdout[0], 0x7b, 'stdout must be brotli, not JSON')
  t.assert.ok(!existsSync(join(fixtures, 'basic', 'stasis.code.br')), '--output=- must not write a file')
  const parsed = Bundle.parse(brotliDecompressSync(r.stdout).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol'],
  )
})

cliTest('CLI: bundle -o writes a brotli-compressed Bundle to the given path', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.sol'], { cwd: join(fixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const buf = readFileSync(outPath)
  t.assert.notEqual(buf[0], 0x7b)
  const parsed = Bundle.parse(brotliDecompressSync(buf).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/A.sol'])
}))

cliTest('CLI: bundle --mapping=remappings.txt resolves @-prefixed imports', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(
    ['bundle', '--mapping=remappings.txt', '-o', outPath, 'src/A.sol'],
    { cwd: join(fixtures, 'with-remappings-txt') },
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['lib/openzeppelin-contracts/contracts/utils/Math.sol', 'src/A.sol'],
  )
  t.assert.ok(!Object.hasOwn(parsed.modules.get('.').files, 'remappings.txt'))
}))

cliTest('CLI: bundle --mapping=foundry.toml resolves @-prefixed imports', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(
    ['bundle', '--mapping=foundry.toml', '-o', outPath, 'src/A.sol'],
    { cwd: join(fixtures, 'with-foundry-toml') },
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['lib/openzeppelin-contracts/contracts/utils/Math.sol', 'src/A.sol'],
  )
  t.assert.ok(!Object.hasOwn(parsed.modules.get('.').files, 'foundry.toml'))
}))

cliTest('CLI: bundle prints a summary line to stderr with the file count, outermost dir, and destination', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/A.sol'], { cwd: join(fixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, new RegExp(`\\[stasis\\] Bundled 2 files in 1 package from src to ${outPath.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'))
}))

cliTest('CLI: bundle summary names stasis.code.br as the destination when no -o is given', withTmp(async (t, tmp) => {
  cpSync(join(fixtures, 'basic'), tmp, { recursive: true })
  const r = await runCli(['bundle', 'src/A.sol'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Bundled 2 files in 1 package from src to stasis\.code\.br/)
}))

cliTest('CLI: bundle summary falls back to <stdout> with --output=-', async (t) => {
  const r = await spawnAsync(process.execPath, [cli, 'bundle', '--output=-', 'src/A.sol'], {
    cwd: join(fixtures, 'basic'),
    env: cleanEnv,
  })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr.toString('utf8')}`)
  t.assert.match(r.stderr.toString('utf8'), /\[stasis\] Bundled 2 files in 1 package from src to <stdout>/)
})

cliTest('CLI: bundle summary shows "." as outermost dir when files share no common parent', withTmp(async (t, tmp) => {
  // with-remappings-txt has files under both src/ and lib/, so the common parent is "."
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(
    ['bundle', '--mapping=remappings.txt', '-o', outPath, 'src/A.sol'],
    { cwd: join(fixtures, 'with-remappings-txt') },
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Bundled 2 files in 1 package from \. to /)
}))

cliTest('CLI: bundle summary counts files across workspace AND node_modules buckets', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(
    ['bundle', '--mapping=remappings.txt', '-o', outPath, 'src/A.sol'],
    { cwd: join(fixtures, 'with-node-modules') },
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  // 3 files total: src/A.sol + node_modules/foo/X.sol + node_modules/@oz/contracts/utils/Math.sol
  // Outermost shared parent is the project root ".".
  t.assert.match(r.stderr, /\[stasis\] Bundled 3 files in 3 packages from \. to /)
}))

cliTest('CLI: bundle accepts multiple .sol entries', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(
    ['bundle', '-o', outPath, 'src/A.sol', 'src/B.sol'],
    { cwd: join(fixtures, 'shared') },
  )
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries].toSorted(), ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol', 'src/Shared.sol'],
  )
}))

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

// --- TypeScript entries: *.ts/.cts/.mts behave like JS files ---

const tsFixture = join(here, 'fixtures', 'cli-run-ts')

cliTest('CLI: bundle accepts a .ts entry and records type-stripping formats', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/entry.ts'], { cwd: tsFixture })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /\[stasis\] Bundled 2 files in 1 package from src to /)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/entry.ts'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/entry.ts', 'src/hello.ts'],
  )
  // Sources are stored verbatim (types intact); Node strips them at load time.
  t.assert.equal(
    parsed.modules.get('.').files['src/hello.ts'],
    readFileSync(join(tsFixture, 'src/hello.ts'), 'utf8'),
  )
  t.assert.equal(parsed.formats.get('src/entry.ts'), 'module-typescript')
  t.assert.equal(parsed.formats.get('src/hello.ts'), 'module-typescript')
  t.assert.equal(parsed.imports.get('*').get('src/entry.ts').get('./hello.ts'), 'src/hello.ts')
}))

cliTest('CLI: bundle allows mixing .ts and .js entries (both are JS-family)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-js-mix', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'a.ts'), 'export const a: number = 1\n')
  writeFileSync(join(tmp, 'b.js'), 'export const b = 2\n')
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'a.ts', 'b.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries].toSorted(), ['a.ts', 'b.js'])
  t.assert.equal(parsed.formats.get('a.ts'), 'module-typescript')
  t.assert.equal(parsed.formats.get('b.js'), 'module')
}))

cliTest('CLI: bundle rejects mixing .sh and .ts entries', async (t) => {
  const r = await runCli(['bundle', 'a.sh', 'b.ts'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /must all be \.sol, all be \.php, all be \.js\/\.cjs\/\.mjs\/\.ts\/\.cts\/\.mts/)
})

cliTest('CLI: a bundled .ts entry runs via --bundle=load, serving ESM TS sources from the bundle', withTmp(async (t, tmp) => {
  cpSync(tsFixture, tmp, { recursive: true })
  const bundlePath = join(tmp, 'snap.br')
  const build = await runCli(['bundle', `--output=${bundlePath}`, 'src/entry.ts'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)

  // ESM resolution goes fully through the hooks, so the imported file can be
  // served from the bundle even when it no longer exists on disk.
  rmSync(join(tmp, 'src', 'hello.ts'))
  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.ts'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'hello, world\n')
}))

cliTest('CLI: a .ts entry with ESM syntax in a typeless package bundles with the detected format and runs via --bundle=load', withTmp(async (t, tmp) => {
  // No `type` field: Node decides by module-syntax detection. The bundle must
  // record module-typescript (matching Node), not commonjs-typescript derived
  // from the package default — the CJS-TS translator would throw
  // "Cannot use import statement outside a module" on these sources.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-detect', version: '0.0.0' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  writeFileSync(join(tmp, 'entry.ts'), 'import { greet } from "./hello.ts"\nconsole.log(greet("detected"))\n')
  writeFileSync(join(tmp, 'hello.ts'), 'export const greet = (name: string): string => `hello, ${name}`\n')

  const bundlePath = join(tmp, 'snap.br')
  const build = await runCli(['bundle', `--output=${bundlePath}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf8'))
  t.assert.equal(parsed.formats.get('entry.ts'), 'module-typescript')
  t.assert.equal(parsed.formats.get('hello.ts'), 'module-typescript')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'entry.ts'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'hello, detected\n')
}))

cliTest('CLI: a commonjs-typescript bundle (.ts requiring .cts) runs via --bundle=load', withTmp(async (t, tmp) => {
  // No `type` in package.json → .ts is commonjs-typescript, like .js → commonjs.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-cjs', version: '0.0.0' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  writeFileSync(join(tmp, 'entry.ts'), 'const { greet }: { greet: (n: string) => string } = require("./hello.cts")\nconsole.log(greet("cjs"))\n')
  writeFileSync(join(tmp, 'hello.cts'), 'exports.greet = (name: string): string => `hello, ${name}`\n')

  const bundlePath = join(tmp, 'snap.br')
  const build = await runCli(['bundle', `--output=${bundlePath}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf8'))
  t.assert.equal(parsed.formats.get('entry.ts'), 'commonjs-typescript')
  t.assert.equal(parsed.formats.get('hello.cts'), 'commonjs-typescript')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'entry.ts'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'hello, cjs\n')
}))

// --- Regression: JS bundle correctness fixes ---

const cjsFixture = join(here, 'fixtures', 'cli-run-cjs')

// Regression: `stasis bundle` for JS used to construct State with bundle='add',
// which made the State constructor MERGE any pre-existing stasis.code.br on
// disk. The merged-in formats/imports entries leaked into the new bundle,
// silently attributing the previous build's files and edges to the new one.
// Fix: build with bundle='replace' to skip the on-disk merge entirely.
cliTest('CLI: bundle (JS) does not inherit stale formats/imports from a pre-existing stasis.code.br', withTmp(async (t, tmp) => {
  // Set up a tiny scope=full fixture so we can build two distinct bundles in the
  // same directory and observe the second's contents.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'stale-test', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  const srcDir = join(tmp, 'src')
  mkdtempSync(srcDir + '_') // ensure mkdir helper works
  rmSync(srcDir + '_', { recursive: true, force: true })
  writeFileSync(join(tmp, 'seed.js'), "import './seedlib.js'\n")
  writeFileSync(join(tmp, 'seedlib.js'), 'export const x = 1\n')
  writeFileSync(join(tmp, 'entry.js'), 'export const y = 2\n')

  // First bundle: writes stasis.code.br with seed.js + seedlib.js.
  const bundlePath = join(tmp, 'stasis.code.br')
  const r1 = await runCli(['bundle', `--output=${bundlePath}`, 'seed.js'], { cwd: tmp })
  t.assert.equal(r1.status, 0, `first bundle stderr: ${r1.stderr}`)

  // Second bundle: same dir, different entry (entry.js, no seedlib dependency).
  const r2 = await runCli(['bundle', `--output=${bundlePath}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r2.status, 0, `second bundle stderr: ${r2.stderr}`)

  const decoded = JSON.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf-8'))
  t.assert.deepStrictEqual([...decoded.entries].toSorted(), ['entry.js'],
    'second bundle must not carry the first bundle\'s entries')
  // formats and imports must NOT mention seed.js / seedlib.js
  t.assert.ok(!Object.keys(decoded.formats).includes('seed.js'),
    `stale formats leaked: ${Object.keys(decoded.formats).join(', ')}`)
  t.assert.ok(!Object.keys(decoded.formats).includes('seedlib.js'),
    `stale formats leaked: ${Object.keys(decoded.formats).join(', ')}`)
  for (const byParent of Object.values(decoded.imports)) {
    t.assert.ok(!Object.keys(byParent).includes('seed.js'),
      `stale imports leaked: ${Object.keys(byParent).join(', ')}`)
  }
}))

// Regression: passing `--scope=full` to `stasis bundle` against a project
// whose stasis.config.json said `{"scope":"node_modules"}` used to be SILENTLY
// IGNORED. Config.loadConfig overwrote the constructor option but only
// asserted env-vs-file conflicts. Fix: also assert constructor-option-vs-file
// conflict (symmetric with the env check).
cliTest('CLI: bundle --scope conflicting with stasis.config.json errors instead of silently winning', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'scope-test', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'node_modules' }))
  writeFileSync(join(tmp, 'entry.js'), 'console.log(1)\n')

  const r = await runCli(['bundle', '--scope=full', '--output=snap.br', 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'should error on --scope vs config disagreement')
  t.assert.match(r.stderr, /Flags\/env can not override stasis\.config\.json|node_modules.*full|full.*node_modules/,
    `expected conflict error in stderr, got: ${r.stderr}`)
}))

// stasis.config.json can pin the lockfile frozen, which holds the build to the stasis.lock.json
// there, so one without it is refused; a bundle mode is no config key at all.
test('buildBundle (JS) refuses a stasis.config.json that pins lock = frozen with no lockfile, one that sets another lock, and one that sets bundle', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'pinned', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'entry.js'), 'console.log(1)\n')
  const build = () => buildBundle({ cwd: tmp, env: cleanEnv, entries: ['entry.js'] })
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ lock: 'frozen' }))
  await t.assert.rejects(build, /^Error: stasis\.lock\.json isn't there, and lock = frozen holds the build to it$/u)
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ lock: 'add' }))
  await t.assert.rejects(build, /stasis\.config\.json: lock can only be 'frozen'/)
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ bundle: 'add' }))
  await t.assert.rejects(build, /stasis\.config\.json: bundle can not be set here/)
}))

// --- Conditions-aware JS bundling (`--conditions`) ---
//
// `--conditions` adds resolution conditions on top of the base set Node always
// asserts, so a package whose `exports` gate on them resolves to a different file
// -- and a different file lands in the bundle. The bundle-conditions fixture's
// `rnpkg` exports { react-native, browser, default }; with no extra conditions the
// scan falls through to `default`, matching plain Node. (Conditions alone don't
// honour legacy package mainFields or platform-specific file suffixes.)
const rnpkgFiles = (bundle) => [...bundle.sources.keys()].filter((f) => f.includes('rnpkg'))

test('buildBundle (JS) follows the default exports branch when no conditions are given', async (t) => {
  const bundle = await buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'] })
  t.assert.deepStrictEqual(rnpkgFiles(bundle), ['node_modules/rnpkg/default.js'],
    'no extra conditions -> resolves like plain Node (default branch)')
})

test('buildBundle (JS) follows the react-native exports branch under conditions=[react-native]', async (t) => {
  const bundle = await buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'], conditions: ['react-native'] })
  t.assert.deepStrictEqual(rnpkgFiles(bundle), ['node_modules/rnpkg/rn.js'],
    'the react-native condition selects the react-native export, not default')
})

test('buildBundle (JS) follows the browser exports branch under conditions=[browser]', async (t) => {
  const bundle = await buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'], conditions: ['browser'] })
  t.assert.deepStrictEqual(rnpkgFiles(bundle), ['node_modules/rnpkg/browser.js'])
})

test('buildBundle rejects conditions for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], conditions: ['react-native'] }),
    /--conditions is only valid for JS bundles/,
  )
})

// An app requiring a dev tool behind __DEV__, and a package picking its build by NODE_ENV, as React's does.
const writeDefineProject = (dir) => {
  const files = {
    'package.json': { name: 'app', version: '1.0.0' },
    'index.js': "if (__DEV__) require('devtool')\nmodule.exports = require('lib')\n",
    'node_modules/devtool/package.json': { name: 'devtool', version: '1.0.0' },
    'node_modules/devtool/index.js': "module.exports = require('./inspector.js')\n",
    'node_modules/devtool/inspector.js': 'module.exports = 1\n',
    'node_modules/lib/package.json': { name: 'lib', version: '2.0.0' },
    'node_modules/lib/index.js': "if (process.env.NODE_ENV === 'production') module.exports = require('./lib.production.js')\nelse module.exports = require('./lib.development.js')\n",
    'node_modules/lib/lib.production.js': 'module.exports = 1\n',
    'node_modules/lib/lib.development.js': 'module.exports = 2\n',
  }
  writeTree(dir, files)
}

test('buildBundle (JS) define leaves out what only the branches it keeps from running import, under Node and --metro, which defines the release build\'s by default', withTmp(async (t, tmp) => {
  writeDefineProject(tmp)
  const files = async (options) => [...(await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys()].toSorted()
  const release = { __DEV__: false, 'process.env.NODE_ENV': 'production' }
  const releaseFiles = ['index.js', 'node_modules/lib/index.js', 'node_modules/lib/lib.production.js']
  t.assert.deepStrictEqual(await files({ define: release }), releaseFiles)
  t.assert.deepStrictEqual(await files({ define: release, metro: true, platforms: ['ios', 'android'] }), releaseFiles)
  // --metro defines both as Metro's release build does; a name given takes its own value, the other the default.
  t.assert.deepStrictEqual(await files({ metro: true, platforms: ['ios', 'android'] }), releaseFiles)
  t.assert.deepStrictEqual(await files({ metro: true, platforms: ['ios'], define: { __DEV__: true } }),
    ['index.js', 'node_modules/devtool/index.js', 'node_modules/devtool/inspector.js', 'node_modules/lib/index.js', 'node_modules/lib/lib.production.js'])
  t.assert.deepStrictEqual(await files({ metro: true, platforms: ['ios'], define: { 'process.env.NODE_ENV': 'development' } }),
    ['index.js', 'node_modules/lib/index.js', 'node_modules/lib/lib.development.js'])
  t.assert.deepStrictEqual(await files({ define: release, mainFields: ['browser', 'main'] }), releaseFiles)
  t.assert.deepStrictEqual(await files({ define: { __DEV__: true, 'process.env.NODE_ENV': 'development' } }),
    ['index.js', 'node_modules/devtool/index.js', 'node_modules/devtool/inspector.js', 'node_modules/lib/index.js', 'node_modules/lib/lib.development.js'])
  // Without a define, every branch's imports are bundled.
  t.assert.equal((await files({})).length, 6)
}))

test('buildBundle rejects define for non-JS entries, and a define it can\'t fold', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], define: { __DEV__: false } }),
    /^Error: buildBundle: --define is only valid for JS bundles$/,
  )
  await t.assert.rejects(
    () => buildBundle({ cwd: conditionsFixture, entries: ['src/entry.js'], define: { __DEV__: [false] } }),
    /^Error: buildBundle: --define's value for __DEV__ must be a string, number, boolean or null, not \[false\]$/,
  )
})

cliTest('CLI: bundle --conditions selects the matching exports branch', withTmp(async (t, tmp) => {
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', '--conditions=react-native,browser', `--output=${out}`, 'src/entry.js'], { cwd: conditionsFixture })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  const files = [...parsed.sources.keys()].filter((f) => f.includes('rnpkg'))
  // react-native is listed before browser in rnpkg's exports, so it wins.
  t.assert.deepStrictEqual(files, ['node_modules/rnpkg/rn.js'])
}))

cliTest('CLI: bundle without --conditions resolves like plain Node (default branch)', withTmp(async (t, tmp) => {
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', `--output=${out}`, 'src/entry.js'], { cwd: conditionsFixture })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  const files = [...parsed.sources.keys()].filter((f) => f.includes('rnpkg'))
  t.assert.deepStrictEqual(files, ['node_modules/rnpkg/default.js'])
}))

cliTest('CLI: bundle rejects --conditions for .sol entries', async (t) => {
  const r = await runCli(['bundle', '--conditions=react-native', 'a.sol'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--conditions is only valid for JS bundles/)
})

cliTest('CLI: bundle rejects an empty --conditions value', async (t) => {
  const r = await runCli(['bundle', '--conditions=', 'src/entry.js'], { cwd: conditionsFixture })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--conditions must list at least one condition name/)
})

cliTest('CLI: a --conditions bundle round-trips through --bundle=load with the selected file', withTmp(async (t, tmp) => {
  // Build under react-native, then delete the branches it did NOT select; the bundle
  // must still load and run from its own bytes. This is exactly the wildcard-`*` keying
  // guarantee -- plain node at load never passes the react-native condition, so load
  // depends on getImport's `*` fallback resolving to the conditions-selected file.
  cpSync(conditionsFixture, tmp, { recursive: true })
  const bundlePath = join(tmp, 'stasis.code.br')
  const build = await runCli(['bundle', '--conditions=react-native', `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  rmSync(join(tmp, 'node_modules', 'rnpkg', 'default.js'))
  rmSync(join(tmp, 'node_modules', 'rnpkg', 'browser.js'))
  const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'RN\n')
}))

cliTest('CLI: bundle --conditions --lockfile attests the conditions-selected resolution', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'snap.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--conditions=react-native', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: conditionsFixture })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  // The companion lockfile records the react-native target, not the default branch.
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  t.assert.equal(lock.imports['*']['src/entry.js'].rnpkg, 'node_modules/rnpkg/rn.js')
}))

cliTest('CLI: a specifier one context resolves and the other fails misses there under --bundle=load, bundled or captured', withTmp(async (t, tmp) => {
  // An `exports` map with a `require` branch alone (or an `import` branch alone): Node serves the
  // one context and fails the other. The edge is kept under the resolving context's conditions,
  // which --bundle=load serves no lookup of the other context, so the miss replays.
  const node = async (entry) => spawnAsync(process.execPath, [entry], { cwd: contextMissFixture, encoding: 'utf-8', env: cleanEnv })
  t.assert.equal((await node('src/reqonly.js')).stdout, 'cjs\nimport failed ERR_PACKAGE_PATH_NOT_EXPORTED\n')
  t.assert.equal((await node('src/imponly.js')).stdout, 'require failed ERR_PACKAGE_PATH_NOT_EXPORTED\nimport ok esm\n')

  // Built in place (--output in tmp), loaded where the fixture's node_modules isn't, so nothing
  // comes from disk.
  const app = join(tmp, 'app')
  cpSync(contextMissFixture, app, { recursive: true, filter: (src) => basename(src) !== 'node_modules' })
  const load = async (entry, bundleFile) => runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${bundleFile}`, entry], { cwd: app })
  const bundled = async (name, key, target) => {
    const out = join(tmp, `${name}.br`)
    const build = await runCli(['bundle', `--output=${out}`, `src/${name}.js`], { cwd: contextMissFixture })
    t.assert.equal(build.status, 0, build.stderr)
    t.assert.ok(build.stderr.includes(`${name} from src/${name}.js (ERR_PACKAGE_PATH_NOT_EXPORTED)`), build.stderr)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
    t.assert.deepStrictEqual([...bundle.imports.keys()], [key])
    t.assert.equal(bundle.imports.get(key).get(`src/${name}.js`).get(name), target)
    return load(`src/${name}.js`, out)
  }
  const req = await bundled('reqonly', 'require, node, node-addons, module-sync', 'node_modules/reqonly/cjs.js')
  t.assert.equal(req.status, 0, req.stderr)
  t.assert.equal(req.stdout, 'cjs\nimport failed ERR_MODULE_NOT_FOUND\n')
  const imp = await bundled('imponly', 'node, import, module-sync, node-addons', 'node_modules/imponly/esm.mjs')
  t.assert.equal(imp.status, 0, imp.stderr)
  // The CJS shim defers the miss to Node's resolver (MODULE_NOT_FOUND), or, where the resolve hook
  // sees the require() first (Node 24.22), getImport fails it (ERR_MODULE_NOT_FOUND).
  t.assert.match(imp.stdout, /^require failed (ERR_)?MODULE_NOT_FOUND\nimport ok esm\n$/)

  // A `stasis run` capture records the require() alone, under its conditions, and replays the miss too.
  const full = join(tmp, 'full')
  cpSync(contextMissFixture, full, { recursive: true })
  const captured = join(tmp, 'captured.br')
  const capture = await runCli(['run', '--lock=none', '--bundle=add', `--bundle-file=${captured}`, 'src/reqonly.js'], { cwd: full })
  t.assert.equal(capture.status, 0, capture.stderr)
  const replay = await load('src/reqonly.js', captured)
  t.assert.equal(replay.status, 0, replay.stderr)
  t.assert.equal(replay.stdout, 'cjs\nimport failed ERR_MODULE_NOT_FOUND\n')
}))

cliTest('CLI: --bundle=load serves each context its own target of a divergent edge, from the bundle alone', withTmp(async (t, tmp) => {
  // dual's `exports` has a require() and an import target (and a `custom` pair), each keyed under
  // its context's conditions. A lookup missing those keys -- the CJS shim's, which names none, or
  // plain node's against a --conditions build -- takes the one of its own context.
  // Loaded where the fixture's node_modules isn't, so nothing comes from disk.
  const app = join(tmp, 'app')
  cpSync(contextDivergeFixture, app, { recursive: true, filter: (src) => basename(src) !== 'node_modules' })
  const roundTrip = async (name, conditions, expected) => {
    const node = await spawnAsync(process.execPath, [...conditions, 'src/entry.js'], { cwd: contextDivergeFixture, encoding: 'utf-8', env: cleanEnv })
    t.assert.equal(node.stdout, expected)
    const out = join(tmp, `${name}.br`)
    const build = await runCli(['bundle', ...conditions, `--output=${out}`, 'src/entry.js'], { cwd: contextDivergeFixture })
    t.assert.equal(build.status, 0, build.stderr)
    const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${out}`, 'src/entry.js'], { cwd: app })
    t.assert.equal(load.status, 0, load.stderr)
    t.assert.equal(load.stdout, expected)
  }
  await roundTrip('plain', [], 'require cjs\nimport esm\n')
  await roundTrip('custom', ['--conditions=custom'], 'require custom cjs\nimport custom esm\n')
}))

// --- Flow-stripping JS bundling (`--flow`) ---
//
// oxc parses JS/TS but not Flow, so a Flow-annotated source fails to parse and its import edges
// vanish from the graph. `--flow` runs stasis's own flow-remove-types over each JS-family
// source *before* oxc, blanking Flow syntax to whitespace so the real graph resolves. Only the
// parse input is rewritten -- the bundle stores the pristine on-disk source.
const writeFlowProject = (dir) => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'flow-app', version: '1.2.3', type: 'module' }))
  writeFileSync(join(dir, 'entry.js'),
    '// @flow\n' +
    'import type { T } from "./types.js"\n' +
    'import { dep } from "./dep.js"\n' +
    'function f(x: number): string { return String(x) }\n' +
    'export const v: string = f(dep)\n')
  writeFileSync(join(dir, 'dep.js'), 'export const dep = 1\n')
  writeFileSync(join(dir, 'types.js'), 'export const T = 1\n')
}

test('buildBundle (JS) --flow resolves the Flow import graph and stores the pristine source', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.js'], flow: true })
  // The value import is walked; the type-only import is erased (never loaded at runtime).
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.js', 'entry.js'])
  t.assert.ok(!bundle.sources.has('types.js'), 'the Flow type-only import must not be bundled')
  t.assert.equal(bundle.imports.get('*').get('entry.js').get('./dep.js'), 'dep.js')
  // Attestation covers the real bytes: the stored source keeps its Flow annotations verbatim.
  t.assert.equal(bundle.sources.get('entry.js'), readFileSync(join(tmp, 'entry.js'), 'utf8'))
  t.assert.match(bundle.sources.get('entry.js'), /export const v: string = f\(dep\)/)
}))

test('buildBundle (JS) without --flow fails closed on an unparseable Flow entry', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['entry.js'] }),
    /would be broken at load time|parse error/,
  )
}))

test('buildBundle rejects --flow for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], flow: true }),
    /--flow is only valid for JS bundles/,
  )
})

cliTest('CLI: bundle --flow strips Flow types so a Flow-typed entry bundles', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', '--flow', `--output=${out}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['dep.js', 'entry.js'])
  // Stored source is the original Flow bytes, not the whitespace-blanked parse input.
  t.assert.equal(parsed.sources.get('entry.js'), readFileSync(join(tmp, 'entry.js'), 'utf8'))
}))

cliTest('CLI: bundle without --flow reports the Flow entry as broken at load time', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', `--output=${out}`, 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /broken at load time/)
}))

cliTest('CLI: bundle --flow combines with --lockfile, attesting the Flow import graph', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const out = join(tmp, 'snap.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--flow', `--lockfile=${lockPath}`, `--output=${out}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  t.assert.equal(lock.imports['*']['entry.js']['./dep.js'], 'dep.js')
  // The Flow type-only import is erased, so it never becomes an attested edge.
  t.assert.ok(!('./types.js' in lock.imports['*']['entry.js']), 'the type-only import is not attested')
}))

cliTest('CLI: bundle rejects --flow for .sol entries', async (t) => {
  const r = await runCli(['bundle', '--flow', 'a.sol'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--flow is only valid for JS bundles/)
})

test('buildBundle --flow threads through the legacy-field resolver (--mainFields path)', withTmp(async (t, tmp) => {
  writeFlowProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.js'], mainFields: ['browser', 'main'], flow: true })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.js', 'entry.js'])
  t.assert.equal(bundle.sources.get('entry.js'), readFileSync(join(tmp, 'entry.js'), 'utf8'))
}))

cliTest('CLI: bundle --flow --jsx bundles React-Native-style Flow+JSX source', withTmp(async (t, tmp) => {
  // The motivating case: RN source is both Flow-typed and uses JSX-in-.js. flow-remove-types
  // strips the Flow annotations while leaving the JSX intact, then oxc parses it under --jsx.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.js'),
    '// @flow\n' +
    'import { Dep } from "./dep.js"\n' +
    'type Props = { n: number }\n' +
    'export function App(props: Props): React$Node { return <Dep count={props.n}><span>{props.n}</span></Dep> }\n')
  writeFileSync(join(tmp, 'dep.js'), 'export const Dep = () => null\n')
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', '--flow', '--jsx', `--output=${out}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['dep.js', 'entry.js'])
  // The stored source keeps both the Flow annotation and the JSX verbatim.
  t.assert.match(parsed.sources.get('entry.js'), /React\$Node/)
  t.assert.match(parsed.sources.get('entry.js'), /<Dep count=/)
}))

cliTest('CLI: bundle --flow alone still fails on JSX (JSX needs --jsx too)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.js'),
    '// @flow\nexport function App(): React$Node { return <span>hi</span> }\n')
  const r = await runCli(['bundle', '--flow', `--output=${join(tmp, 'snap.br')}`, 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /broken at load time/)
}))

// --- TypeScript resolution (`--typescript`) ---
//
// tsc never rewrites specifiers, so TS sources import each other by their OUTPUT names
// (`import "./x.js"` for the file on disk as `./x.ts`) -- a mapping Node's resolver refuses.
// `--typescript` retries a failed resolution with tsc's extension substitution (.js -> .ts,
// .mjs -> .mts, .cjs -> .cts) and TS extension/index probing for extensionless specifiers,
// on both the built-in resolver and the legacy-field one. Fallback-only: an on-disk `.js`
// always wins over its `.ts` twin. See tests/scan.test.js and tests/resolve-fields.test.js
// for the per-resolver rules; these cover the command-level threading.
const writeTsProject = (dir) => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  writeFileSync(join(dir, 'entry.ts'),
    'import { dep } from "./dep.js"\n' +
    'export const v: number = dep\n')
  writeFileSync(join(dir, 'dep.ts'), 'export const dep: number = 1\n')
}

test('buildBundle (JS) --typescript resolves .js specifiers to their on-disk .ts sources', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], typescript: true })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.ts', 'entry.ts'])
  // The edge keeps the source's specifier; only the target is the mapped file.
  t.assert.equal(bundle.imports.get('*').get('entry.ts').get('./dep.js'), 'dep.ts')
  t.assert.equal(bundle.formats.get('dep.ts'), 'module-typescript')
}))

test('buildBundle (JS) takes --typescript as given where the TS entries import their TS sources by output name', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.ts', 'entry.ts'])
  t.assert.equal(bundle.imports.get('*').get('entry.ts').get('./dep.js'), 'dep.ts')
}))

test('buildBundle rejects --typescript for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], typescript: true }),
    /--typescript is only valid for JS bundles/,
  )
})

test('buildBundle rejects --typescript with --metro-resolver (it cannot substitute)', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, metroResolver: true, platforms: ['ios'], typescript: true }),
    /--typescript is not supported with --metro-resolver/,
  )
})

// A TS-source package whose `manifest` names the compiled lib/main.js, with only lib/main.ts on
// disk: in packages/ and linked into node_modules, as a monorepo links its workspace packages, or
// with `installed`, in node_modules itself, where --typescript maps nothing.
const writeTsDependency = (tmp, name, manifest, { installed = false } = {}) => {
  const dir = installed ? join(tmp, 'node_modules', name) : join(tmp, 'packages', name)
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '2.0.0', ...manifest }))
  writeFileSync(join(dir, 'lib', 'main.ts'), 'export const m: number = 5\n')
  if (!installed) {
    mkdirSync(join(tmp, 'node_modules'), { recursive: true })
    symlinkSync(join('..', 'packages', name), join(tmp, 'node_modules', name))
  }
}

test('buildBundle --typescript threads through the legacy-field resolver (--mainFields path)', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  // A workspace package whose main names the compiled file that isn't on disk.
  writeTsDependency(tmp, 'tsdep', { main: './lib/main.js' })
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "./dep.js"\nimport { m } from "tsdep"\nexport const v: number = dep + m\n')
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], mainFields: ['main'], typescript: true })
  // Keyed by its real path, where the link into node_modules leads, as Node's resolution keys it.
  t.assert.deepStrictEqual(
    [...bundle.sources.keys()].toSorted(),
    ['dep.ts', 'entry.ts', 'packages/tsdep/lib/main.ts'],
  )
  t.assert.equal(bundle.imports.get('*').get('entry.ts').get('./dep.js'), 'dep.ts')
  t.assert.equal(bundle.imports.get('*').get('entry.ts').get('tsdep'), 'packages/tsdep/lib/main.ts')
}))

test('buildBundle --typescript reads the tsconfig.json of the project PROJECT_CWD roots (--mainFields path)', withTmp(async (t, tmp) => {
  // yarn's PROJECT_CWD bounds the project as the State reads it: the nested app's own aliases apply,
  // not those of the named repository it sits in.
  for (const [name, content] of Object.entries({
    'package.json': { name: 'outer', version: '1.0.0' },
    'tsconfig.json': { compilerOptions: { paths: { '@/*': ['./outer/*'] } } },
    'app/package.json': { type: 'module' },
    'app/tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    'app/src/index.ts': 'import { x } from "@/x"\nexport const v: number = x\n',
    'app/src/x.ts': 'export const x: number = 1\n',
  })) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  const app = join(tmp, 'app')
  const bundle = await buildBundle({ cwd: app, env: { ...process.env, PROJECT_CWD: app }, entries: ['src/index.ts'], mainFields: ['main'], typescript: true })
  t.assert.equal(bundle.imports.get('*').get('src/index.ts').get('@/x'), 'src/x.ts')
}))

test('buildBundle --typescript maps nothing into a package installed in node_modules (--mainFields path)', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  writeTsDependency(tmp, 'tsdep', { main: './lib/main.js' }, { installed: true })
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "./dep.js"\nimport { m } from "tsdep"\nexport const v: number = dep + m\n')
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['entry.ts'], mainFields: ['main'], typescript: true }),
    /unresolved import tsdep from entry\.ts \(MODULE_NOT_FOUND\)/u,
  )
}))

test('buildBundle --typescript resolves per platform under --metro', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.ts'], metro: true, platforms: ['ios', 'android'], typescript: true })
  // Both platforms substitute identically, so the edge stays flat.
  t.assert.equal(importTarget(bundle, 'entry.ts', './dep.js'), 'dep.ts')
}))

cliTest('CLI: bundle --typescript bundles a nodenext-style TS project and the bundle loads', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "./dep.js"\nconsole.log("ts-loaded", (dep as number) + 1)\n')
  const r = await runCli(['bundle', '--typescript', '--output=stasis.code.br', 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['dep.ts', 'entry.ts'])
  // Stored source keeps the .js specifier verbatim; the recorded edge does the mapping at load.
  t.assert.match(parsed.sources.get('entry.ts'), /from "\.\/dep\.js"/)
  // The mapped edge round-trips: --bundle=load resolves ./dep.js -> dep.ts from the import map
  // (plain node would refuse it), and Node strips the types at load.
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'entry.ts'], { cwd: tmp })
  t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
  t.assert.match(run.stdout, /ts-loaded 2/)
}))

cliTest('CLI: a package importing its own name through its exports bundles and loads, to an unbuilt output\'s source and under --mainFields', withTmp(async (t, tmp) => {
  // Its exports name tsc's outputs, which aren't built: --typescript, implied, maps them to sources.
  const ts = join(tmp, 'ts')
  mkdirSync(join(ts, 'src'), { recursive: true })
  writeFileSync(join(ts, 'package.json'), JSON.stringify({ name: '@s/self', version: '1.0.0', type: 'module', exports: { '.': './dist/index.js', './util': './dist/util.js' } }))
  writeFileSync(join(ts, 'tsconfig.json'), JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }))
  writeFileSync(join(ts, 'src', 'index.ts'), "import { u } from '@s/self/util'\nconsole.log('self-loaded', u + 1)\n")
  writeFileSync(join(ts, 'src', 'util.ts'), 'export const u: number = 1\n')
  // A CommonJS package, as a bundler resolving package fields takes it.
  const cjs = join(tmp, 'cjs')
  mkdirSync(cjs)
  writeFileSync(join(cjs, 'package.json'), JSON.stringify({ name: 'selfcjs', version: '1.0.0', exports: { '.': './index.js', './feature': './feature.js' } }))
  writeFileSync(join(cjs, 'index.js'), "console.log('self-loaded', require('selfcjs/feature'))\n")
  writeFileSync(join(cjs, 'feature.js'), "module.exports = 'feature'\n")
  await Promise.all([
    [ts, [], 'src/index.ts', ['src/index.ts', '@s/self/util', 'src/util.ts'], 'self-loaded 2\n'],
    [cjs, ['--mainFields=main'], 'index.js', ['index.js', 'selfcjs/feature', 'feature.js'], 'self-loaded feature\n'],
  ].map(async ([cwd, args, entry, [parent, spec, target], stdout]) => {
    const r = await runCli(['bundle', ...args, '--output=stasis.code.br', entry], { cwd })
    t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
    t.assert.equal(importTarget(Bundle.parse(brotliDecompressSync(readFileSync(join(cwd, 'stasis.code.br'))).toString('utf8')), parent, spec), target)
    const run = await runCli(['run', '--lock=none', '--bundle=load', entry], { cwd })
    t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
    t.assert.equal(run.stdout, stdout)
  }))
}))

// A workspace package a/b importing a sibling: the bundle's paths are the workspace root's.
const writeWorkspaceSubdir = (tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ws-root', private: true }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), 'packages:\n  - a/b\n  - shared\n')
  mkdirSync(join(tmp, 'shared'))
  writeFileSync(join(tmp, 'shared', 'package.json'), JSON.stringify({ name: 'shared', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'shared', 'index.js'), 'export const x = 1\n')
  mkdirSync(join(tmp, 'a', 'b', 'src'), { recursive: true })
  writeFileSync(join(tmp, 'a', 'b', 'package.json'), JSON.stringify({ name: 'b', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'a', 'b', 'src', 'index.ts'), 'import { x } from "../../../shared/index.js"\nconsole.log("ws-loaded", (x as number) + 1)\n')
  return join(tmp, 'a', 'b')
}

cliTest('CLI: bundle from a workspace subdir writes to the workspace root, so it re-bundles and loads there', withTmp(async (t, tmp) => {
  const cwd = writeWorkspaceSubdir(tmp)
  // Twice: one written into a/b would root the second build there, out of shared/.
  for (let i = 0; i < 2; i++) {
    // eslint-disable-next-line no-await-in-loop -- the second build runs over the first's output
    const r = await runCli(['bundle', '--typescript', '--jsx', 'src/index.ts'], { cwd })
    t.assert.equal(r.status, 0, `bundle #${i + 1} stderr: ${r.stderr}`)
    t.assert.match(r.stderr, /\[stasis\] Bundled 2 files in 2 packages from \.\.\/\.\. to \.\.\/\.\.\/stasis\.code\.br/)
  }
  t.assert.ok(!existsSync(join(cwd, 'stasis.code.br')))
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['a/b/src/index.ts'])
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['a/b/src/index.ts', 'shared/index.js'])
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'src/index.ts'], { cwd })
  t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
  t.assert.match(run.stdout, /ws-loaded 2/)
}))

cliTest('CLI: bundle names a stasis file below the root that roots the build out of the files it reaches', withTmp(async (t, tmp) => {
  const cwd = writeWorkspaceSubdir(tmp)
  // As an older stasis left it: a/b/stasis.code.br roots the State at a/b.
  t.assert.equal((await runCli(['bundle', '--typescript', 'src/index.ts'], { cwd })).status, 0)
  cpSync(join(tmp, 'stasis.code.br'), join(cwd, 'stasis.code.br'))
  const r = await runCli(['bundle', '--typescript', 'src/index.ts'], { cwd })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /\.\.\/\.\.\/shared\/index\.js is outside the project root at \. \(rooted there by its stasis\.code\.br, which can be removed if stale\)/)
}))

cliTest('CLI: bundle leaves out, and names, a file a lazy require() reaches above a root a stasis file pins', withTmp(async (t, tmp) => {
  // A package a/b with a stasis file of its own, its dependency lazily requiring an optional peer
  // the package manager hoisted to the workspace root above: as cosmiconfig requires typescript for
  // a .ts config, under @react-native-community/cli.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ws-root', private: true }))
  mkdirSync(join(tmp, 'node_modules', 'peer'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'peer', 'package.json'), JSON.stringify({ name: 'peer', version: '1.0.0' }))
  writeFileSync(join(tmp, 'node_modules', 'peer', 'index.js'), 'module.exports = "peer"\n')
  const cwd = join(tmp, 'a', 'b')
  mkdirSync(join(cwd, 'node_modules', 'lib'), { recursive: true })
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'b', version: '1.0.0' }))
  writeFileSync(join(cwd, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  writeFileSync(join(cwd, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }))
  writeFileSync(join(cwd, 'node_modules', 'lib', 'index.js'), "exports.load = () => require('peer')\n")
  writeFileSync(join(cwd, 'index.js'), "console.log('lib', typeof require('lib').load)\n")
  const r = await runCli(['bundle', 'index.js'], { cwd })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \. \(rooted there by its stasis\.config\.json, which can be removed if stale\); they will fall through at load time:\n {2}require peer from node_modules\/lib\/index\.js \(at \.\.\/\.\.\/node_modules\/peer\/index\.js\)/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(cwd, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'node_modules/lib/index.js'])
  t.assert.equal(bundle.imports.get('*').get('node_modules/lib/index.js'), undefined, 'no edge to the file left out')
  // It loads: nothing calls load(), so the require it would miss never runs.
  const load = await runCli(['run', '--lock=none', '--bundle=load', 'index.js'], { cwd })
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'lib function\n')
}))

cliTest('CLI: a specifier one context resolves outside the root misses there under --bundle=load', withTmp(async (t, tmp) => {
  // require() and import() take different `exports` branches, the import one linked out of the root
  // (app/): that one is left out, the require() one kept under its conditions alone, so load serves
  // import('dual') nothing rather than the require() branch's file.
  const app = join(contextOutsideFixture, 'app')
  const node = await spawnAsync(process.execPath, ['index.js'], { cwd: app, encoding: 'utf-8', env: cleanEnv })
  t.assert.equal(node.stdout, 'require inside\nimport outside\n')
  const out = join(tmp, 'out.br')
  const build = await runCli(['bundle', `--output=${out}`, 'index.js'], { cwd: app })
  t.assert.equal(build.status, 0, build.stderr)
  t.assert.match(build.stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \.; they will fall through at load time:\n {2}dynamic-import dual from index\.js \(at \.\.\/outside\/esm\.mjs\)/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.imports.keys()], ['require, node, node-addons, module-sync'])
  const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${out}`, 'index.js'], { cwd: app })
  t.assert.equal(load.status, 0, load.stderr)
  t.assert.equal(load.stdout, 'require inside\nimport failed ERR_MODULE_NOT_FOUND\n')
}))

test('buildBundle --metro refuses a specifier one platform resolves within the root and another outside it', withTmp(async (t, tmp) => {
  // ./dep is dep.ios.js on iOS, and on Android dep.android.js, linked out of the root: leaving that
  // out alone would have the edge collapse to dep.ios.js, served to Android too.
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'dep.js'), 'module.exports = "outside"\n')
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
    writeFileSync(join(tmp, 'index.js'), "require('./dep')\n")
    writeFileSync(join(tmp, 'dep.ios.js'), 'module.exports = "inside"\n')
    symlinkSync(join(outside, 'dep.js'), join(tmp, 'dep.android.js'))
    const options = { cwd: tmp, entries: ['index.js'], metro: true }
    await t.assert.rejects(
      () => buildBundle({ ...options, platforms: ['ios', 'android'] }),
      /\.\/dep from index\.js resolves within the project root in one context and outside it, at .*dep\.js, in another/,
    )
    // Each alone has nothing to split.
    t.assert.equal(importTarget(await buildBundle({ ...options, platforms: ['ios'] }), 'index.js', './dep'), 'dep.ios.js')
    t.assert.equal((await buildBundle({ ...options, platforms: ['android'] })).imports.get('*')?.get('index.js'), undefined)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

// --typescript is taken as given only where every entry is TypeScript, one of the entries' imports
// misses as the build resolves without it and lands on a source under it (./dep.js or ./dep as
// dep.ts, ./lib as lib/index.ts, a tsconfig paths alias), and none refuses it: a relative one landing
// nowhere either way, or on a JS output beside its TS source (an in-place tsc build). Anything less
// leaves it off -- a project of Node-compatible .ts files importing ./dep.ts must resolve as Node does
// -- and a miss --typescript would resolve names it instead.

cliTest('CLI: bundle takes --typescript as given where the TS entries import their TS sources by output name', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  // Beyond the entries, the whole of --typescript applies: dep.ts's extensionless ./util only
  // resolves under it.
  writeFileSync(join(tmp, 'dep.ts'), 'import { u } from "./util"\nexport const dep: number = u\n')
  writeFileSync(join(tmp, 'util.ts'), 'export const u: number = 1\n')
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', `--output=${out}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.ts', 'entry.ts', 'util.ts'])
  t.assert.equal(bundle.imports.get('*').get('dep.ts').get('./util'), 'util.ts')
}))

// Each imports its TS sources as tsc's bundler or node10 resolution does, or mixes in a JS source.
const typescriptTells = [
  ['an extensionless import', { 'entry.ts': 'import { dep } from "./dep"\nexport const v: number = dep\n' }, './dep', 'dep.ts'],
  ['a directory import', { 'entry.ts': 'import { lib } from "./lib"\nexport const v: number = lib\n', 'lib/index.ts': 'export const lib: number = 1\n' }, './lib', 'lib/index.ts'],
  ['a trailing-slash directory import', { 'entry.ts': 'import { lib } from "./lib/"\nexport const v: number = lib\n', 'lib/index.ts': 'export const lib: number = 1\n' }, './lib/', 'lib/index.ts'],
  ["a directory import through its package.json main", { 'entry.ts': 'import { s } from "./sub"\nexport const v: number = s\n', 'sub/package.json': '{"name":"sub","version":"0.0.1","main":"./lib/main.js"}', 'sub/lib/main.ts': 'export const s: number = 1\n' }, './sub', 'sub/lib/main.ts'],
  ['a JS source beside the TS ones (allowJs)', { 'entry.ts': 'import { dep } from "./dep.js"\nimport { real } from "./real.js"\nexport const v: number = dep + real\n', 'real.js': 'export const real = 1\n' }, './dep.js', 'dep.ts'],
  ['a tsconfig paths alias', { 'entry.ts': 'import { a } from "@/a"\nexport const v: number = a\n', 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'src/a.ts': 'export const a: number = 1\n' }, '@/a', 'src/a.ts'],
]
for (const [label, files, spec, target] of typescriptTells) {
  cliTest(`CLI: bundle takes --typescript as given with ${label}`, withTmp(async (t, tmp) => {
    writeTsProject(tmp)
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(tmp, name)), { recursive: true })
      writeFileSync(join(tmp, name), content)
    }
    const out = join(tmp, 'snap.br')
    const r = await runCli(['bundle', `--output=${out}`, 'entry.ts'], { cwd: tmp })
    t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
    t.assert.equal(bundle.imports.get('*').get('entry.ts').get(spec), target)
  }))
}

cliTest('CLI: bundle --metro takes --typescript as given where the TS entries import their TS sources by output name', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${out}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['dep.ts', 'entry.ts'])
}))

cliTest('CLI: bundle takes --typescript as given for a CommonJS .cts entry with a top-level return', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'cts-app', version: '1.2.3' }))
  writeFileSync(join(tmp, 'entry.cts'), 'const { dep } = require("./dep.cjs")\nif (!dep) return\nmodule.exports = dep\n')
  writeFileSync(join(tmp, 'dep.cts'), 'exports.dep = 1\n')
  const out = join(tmp, 'snap.br')
  const r = await runCli(['bundle', `--output=${out}`, 'entry.cts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /unresolved/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.equal(bundle.imports.get('*').get('entry.cts').get('./dep.cjs'), 'dep.cts')
}))

// Each case leaves one of the three out; the build fails, naming --typescript.
const partialTypescriptTells = [
  ['a JS entry', { 'entry.js': 'import { dep } from "./dep.js"\nexport const v = dep\n' }, 'entry.js', /import \.\/dep\.js from entry\.js \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u],
  ['a JS output beside its TS source', { 'entry.ts': 'import { dep } from "./dep.js"\nimport { real } from "./real.js"\nexport const v: number = dep + real\n', 'real.js': 'export const real = 1\n', 'real.ts': 'export const real: number = 1\n' }, 'entry.ts', /import \.\/dep\.js from entry\.ts \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u],
  ['a directory import landing on an index.js beside its index.ts', { 'entry.ts': 'import { dep } from "./dep"\nimport { lib } from "./lib"\nexport const v: number = dep + lib\n', 'lib/index.js': 'export const lib = 1\n', 'lib/index.ts': 'export const lib: number = 1\n' }, 'entry.ts', /import \.\/dep from entry\.ts \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u],
  ['a relative import neither resolves', { 'entry.ts': 'import { dep } from "./dep"\nimport { m } from "./missing"\nexport const v: number = dep + m\n' }, 'entry.ts', /import \.\/dep from entry\.ts \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u],
]
for (const [label, files, entry, expected] of partialTypescriptTells) {
  cliTest(`CLI: bundle leaves --typescript off with ${label}, naming it on the miss it would resolve`, withTmp(async (t, tmp) => {
    writeTsProject(tmp)
    rmSync(join(tmp, 'entry.ts'))
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(tmp, name)), { recursive: true })
      writeFileSync(join(tmp, name), content)
    }
    const out = join(tmp, 'snap.br')
    const r = await runCli(['bundle', `--output=${out}`, entry], { cwd: tmp })
    t.assert.notEqual(r.status, 0)
    t.assert.match(r.stderr, /broken at load time/)
    t.assert.match(r.stderr, expected)
    t.assert.ok(!existsSync(out))
  }))
}

cliTest('CLI: bundle leaves --typescript off where a relative .js import has no TS source either, with no hint', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  rmSync(join(tmp, 'dep.ts'))
  const r = await runCli(['bundle', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import \.\/dep\.js from entry\.ts \(MODULE_NOT_FOUND\)/u)
}))

cliTest('CLI: bundle resolves Node-compatible .ts imports as Node does, with --typescript off', withTmp(async (t, tmp) => {
  // A TS entry importing ./dep.ts by its own name is Node's type stripping, not tsc: no tell, so
  // dep.ts's extensionless ./util stays a miss (named for --typescript) rather than resolving.
  writeTsProject(tmp)
  writeFileSync(join(tmp, 'entry.ts'), 'import { dep } from "./dep.ts"\nexport const v: number = dep\n')
  writeFileSync(join(tmp, 'dep.ts'), 'import { u } from "./util"\nexport const dep: number = u\n')
  writeFileSync(join(tmp, 'util.ts'), 'export const u: number = 1\n')
  const r = await runCli(['bundle', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import \.\/util from dep\.ts \(MODULE_NOT_FOUND; resolves to util\.ts under --typescript\)/u)

  writeFileSync(join(tmp, 'dep.ts'), 'export const dep: number = 1\n')
  const out = join(tmp, 'snap.br')
  const ok = await runCli(['bundle', `--output=${out}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(ok.status, 0, `stderr: ${ok.stderr}`)
  t.assert.equal(Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8')).imports.get('*').get('entry.ts').get('./dep.ts'), 'dep.ts')
}))

cliTest('CLI: bundle names --typescript on a miss only a tsconfig paths alias resolves', withTmp(async (t, tmp) => {
  // From a file past the Node-compatible entry, which tells nothing.
  writeTsProject(tmp)
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }))
  mkdirSync(join(tmp, 'src'))
  writeFileSync(join(tmp, 'src', 'a.ts'), 'export const a: number = 1\n')
  writeFileSync(join(tmp, 'entry.ts'), 'import { dep } from "./dep.ts"\nexport const v: number = dep\n')
  writeFileSync(join(tmp, 'dep.ts'), 'import { a } from "@/a"\nexport const dep: number = a\n')
  const r = await runCli(['bundle', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import @\/a from dep\.ts \(MODULE_NOT_FOUND; resolves to src\/a\.ts under --typescript\)/u)
}))

cliTest('CLI: bundle --metro takes no extensionless or directory import Metro resolves itself as telling --typescript', withTmp(async (t, tmp) => {
  // Metro lands ./dep on dep.ts and ./lib on lib/index.ts without it, so they tell nothing: util.ts's
  // ./x.js, past the entry, stays a miss named for --typescript.
  writeTsProject(tmp)
  mkdirSync(join(tmp, 'lib'))
  writeFileSync(join(tmp, 'lib', 'index.ts'), 'import { x } from "../x.js"\nexport const lib: number = x\n')
  writeFileSync(join(tmp, 'x.ts'), 'export const x: number = 1\n')
  writeFileSync(join(tmp, 'entry.ts'), 'import { dep } from "./dep"\nimport { lib } from "./lib"\nexport const v: number = dep + lib\n')
  const r = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import \.\.\/x\.js from lib\/index\.ts \(MODULE_NOT_FOUND; resolves to x\.ts under --typescript\)/u)
  // An entry's ./x.js Metro misses does tell it.
  writeFileSync(join(tmp, 'entry.ts'), 'import { dep } from "./dep"\nimport { lib } from "./lib"\nimport { x } from "./x.js"\nexport const v: number = dep + lib + x\n')
  const out = join(tmp, 'snap.br')
  const ok = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${out}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(ok.status, 0, `stderr: ${ok.stderr}`)
  t.assert.equal(Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8')).imports.get('*').get('lib/index.ts').get('../x.js'), 'x.ts')
}))

cliTest('CLI: bundle --metro names --typescript on a miss its --typescript resolver would resolve', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  rmSync(join(tmp, 'entry.ts'))
  writeFileSync(join(tmp, 'entry.js'), 'import { dep } from "./dep.js"\nexport const v = dep\n')
  const r = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${join(tmp, 'snap.br')}`, 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /import \.\/dep\.js from entry\.js \(MODULE_NOT_FOUND; resolves to dep\.ts under --typescript\)/u)
}))

cliTest('CLI: bundle --typescript combines with --lockfile, attesting the mapped edge', withTmp(async (t, tmp) => {
  writeTsProject(tmp)
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--typescript', `--lockfile=${lockPath}`, `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  t.assert.equal(lock.imports['*']['entry.ts']['./dep.js'], 'dep.ts')
  // The mapped TARGET is what gets attested (dep.ts's bytes); no phantom dep.js appears.
  t.assert.match(lock.sources['.'].files['dep.ts'], /^sha512-/)
  t.assert.ok(!('dep.js' in lock.sources['.'].files))
}))

cliTest('CLI: bundle rejects --typescript for .sol entries', async (t) => {
  const r = await runCli(['bundle', '--typescript', 'a.sol'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--typescript is only valid for JS bundles/)
})

cliTest('CLI: bundle rejects --typescript with --metro-resolver', async (t) => {
  const r = await runCli(['bundle', '--typescript', '--metro', '--metro-resolver', '--platforms=ios', 'entry.ts'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--typescript is not supported with --metro-resolver/)
})

// --- tsconfig `compilerOptions.paths` under --typescript ---

cliTest('CLI: bundle --typescript auto-discovers tsconfig paths and the aliased bundle loads', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  // JSONC on purpose (comments + trailing comma), like real tsconfigs.
  writeFileSync(join(tmp, 'tsconfig.json'), `{
  // path aliases
  "compilerOptions": { "paths": { "@/*": ["./src/*"], } },
}`)
  mkdirSync(join(tmp, 'src'))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { dep } from "@/dep.js"\nconsole.log("aliased", (dep as number) + 1)\n')
  writeFileSync(join(tmp, 'src', 'dep.ts'), 'export const dep: number = 1\n')
  const r = await runCli(['bundle', '--typescript', '--output=stasis.code.br', 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['entry.ts', 'src/dep.ts'])
  t.assert.equal(parsed.imports.get('*').get('entry.ts').get('@/dep.js'), 'src/dep.ts')
  // The aliased edge round-trips: --bundle=load resolves it from the import map (plain node cannot).
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'entry.ts'], { cwd: tmp })
  t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
  t.assert.match(run.stdout, /aliased 2/)
}))

cliTest('CLI: bundle --typescript maps `#` specifiers through tsconfig paths and the bundle loads', withTmp(async (t, tmp) => {
  // `#/`, `#a/`, `#b/` with no `imports` entry for them: tsc and Next take them through `paths`.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module', imports: { '#internal': './internal.js' } }))
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '#/*': ['./src/*'], '#a/*': ['./a/*'], '#b/*': ['./b/*'] } } }))
  for (const dir of ['src', 'a', 'b']) mkdirSync(join(tmp, dir))
  writeFileSync(join(tmp, 'entry.ts'),
    'import { x } from "#/x"\nimport { y } from "#a/y.js"\nimport { z } from "#b/z"\nimport { i } from "#internal"\nconsole.log("hashed", x + y + z + i)\n')
  writeFileSync(join(tmp, 'src', 'x.ts'), 'export const x: number = 1\n')
  writeFileSync(join(tmp, 'a', 'y.ts'), 'export const y: number = 2\n')
  writeFileSync(join(tmp, 'b', 'z.ts'), 'export const z: number = 3\n')
  writeFileSync(join(tmp, 'internal.ts'), 'export const i: number = 4\n')
  const r = await runCli(['bundle', '--typescript', '--output=stasis.code.br', 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), ['a/y.ts', 'b/z.ts', 'entry.ts', 'internal.ts', 'src/x.ts'])
  t.assert.deepStrictEqual(parsed.imports.get('*').get('entry.ts'), new Map([['#/x', 'src/x.ts'], ['#a/y.js', 'a/y.ts'], ['#b/z', 'b/z.ts'], ['#internal', 'internal.ts']]))
  const run = await runCli(['run', '--lock=none', '--bundle=load', 'entry.ts'], { cwd: tmp })
  t.assert.equal(run.status, 0, `run stderr: ${run.stderr}`)
  t.assert.match(run.stdout, /hashed 10/)
}))

cliTest('CLI: bundle --typescript --tsconfig=path uses the named config (and must exist)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  writeFileSync(join(tmp, 'tsconfig.build.json'), JSON.stringify({ compilerOptions: { paths: { '~/*': ['./lib/*'] } } }))
  mkdirSync(join(tmp, 'lib'))
  writeFileSync(join(tmp, 'entry.ts'), 'import { d } from "~/d.js"\nexport const v: number = d\n')
  writeFileSync(join(tmp, 'lib', 'd.ts'), 'export const d: number = 1\n')
  const r = await runCli(['bundle', '--typescript', '--tsconfig=tsconfig.build.json', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  // A named config that does not exist fails closed (a typo must not silently drop the aliases).
  const missing = await runCli(['bundle', '--typescript', '--tsconfig=tsconfig.nope.json', `--output=${join(tmp, 'snap2.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(missing.status, 0)
  t.assert.match(missing.stderr, /tsconfig not found/)
}))

cliTest('CLI: bundle --typescript maps an alias to a .tsx target without --jsx', withTmp(async (t, tmp) => {
  // The alias target exists only as .tsx, which --typescript maps to as tsc does; .tsx is parsed
  // by extension, so no --jsx is needed to carry it.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }))
  mkdirSync(join(tmp, 'src', 'x', 'y'), { recursive: true })
  mkdirSync(join(tmp, 'src', 'a'))
  writeFileSync(join(tmp, 'src', 'x', 'y', 'z.ts'), 'import { B } from "@/a/b"\nexport const v: unknown = B\n')
  writeFileSync(join(tmp, 'src', 'a', 'b.tsx'), 'export const B = (): unknown => <b>x</b>\n')
  const outPath = join(tmp, 'out.br')

  const r = await runCli(['bundle', '--typescript', `--output=${outPath}`, 'src/x/y/z.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/a/b.tsx', 'src/x/y/z.ts'])
}))

cliTest('CLI: bundle --typescript takes each workspace package\'s own tsconfig.json paths, wherever it runs from', withTmp(async (t, tmp) => {
  // A pnpm monorepo: app imports lib, which pnpm links into app's node_modules; both alias `@/*`
  // to their own src/ in their own tsconfig.json. lib's files lie in packages/lib by their real
  // path, so they take lib's aliases, not app's, whether stasis runs from the root or from app.
  const files = {
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/app/package.json': { name: '@org/app', version: '1.0.0', type: 'module', dependencies: { '@org/lib': 'workspace:*' } },
    'packages/app/tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    'packages/app/src/index.ts': 'import { x } from "@/x"\nimport { lib } from "@org/lib"\nexport const v: number = x + lib\n',
    'packages/app/src/x.ts': 'export const x: number = 1\n',
    'packages/lib/package.json': { name: '@org/lib', version: '1.0.0', type: 'module', exports: './src/index.ts' },
    'packages/lib/tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    'packages/lib/src/index.ts': 'import { x } from "@/x"\nexport const lib: number = x\n',
    'packages/lib/src/x.ts': 'export const x: number = 2\n',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'packages', 'app', 'node_modules', '@org'), { recursive: true })
  symlinkSync(join('..', '..', '..', 'lib'), join(tmp, 'packages', 'app', 'node_modules', '@org', 'lib'))
  await Promise.all([[tmp, 'packages/app/src/index.ts'], [join(tmp, 'packages', 'app'), 'src/index.ts']].map(async ([cwd, entry], i) => {
    const out = join(tmp, `snap${i}.br`)
    const r = await runCli(['bundle', '--typescript', `--output=${out}`, entry], { cwd })
    t.assert.equal(r.status, 0, `${cwd}: ${r.stderr}`)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
    t.assert.equal(importTarget(bundle, 'packages/app/src/index.ts', '@/x'), 'packages/app/src/x.ts', cwd)
    t.assert.equal(importTarget(bundle, 'packages/app/src/index.ts', '@org/lib'), 'packages/lib/src/index.ts', cwd)
    t.assert.equal(importTarget(bundle, 'packages/lib/src/index.ts', '@/x'), 'packages/lib/src/x.ts', cwd)
  }))
}))

cliTest('CLI: bundle --mainFields --typescript reads a linked workspace package\'s tsconfig.json where it lies', withTmp(async (t, tmp) => {
  // lib is a main-field package reached through its node_modules link; its config, which
  // `extends` ../../tsconfig.base.json, must be read from packages/lib, not through the link.
  const files = {
    'package.json': { name: 'root', private: true },
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'tsconfig.base.json': { compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['packages/lib/src/*'] } } },
    'packages/app/package.json': { name: 'app', version: '1.0.0', type: 'module' },
    'packages/app/src/index.ts': 'import { lib } from "lib"\nexport const v: number = lib\n',
    'packages/lib/package.json': { name: 'lib', version: '1.0.0', type: 'module', main: './src/index.ts' },
    'packages/lib/tsconfig.json': { extends: '../../tsconfig.base.json' },
    'packages/lib/src/index.ts': 'import { x } from "@lib/x"\nexport const lib: number = x\n',
    'packages/lib/src/x.ts': 'export const x: number = 2\n',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'packages', 'app', 'node_modules'))
  symlinkSync(join('..', '..', 'lib'), join(tmp, 'packages', 'app', 'node_modules', 'lib'))
  const r = await runCli(['bundle', '--typescript', '--mainFields=main', `--output=${join(tmp, 'snap.br')}`, 'packages/app/src/index.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.doesNotMatch(r.stderr, /unresolved/u)
}))

cliTest('CLI: bundle rejects --tsconfig without --typescript', async (t) => {
  const r = await runCli(['bundle', '--tsconfig=tsconfig.json', 'entry.ts'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--tsconfig is only valid with --typescript/)
})

cliTest('CLI: bundle --typescript resolves an exports-bearing TS-source dependency', withTmp(async (t, tmp) => {
  // The modern-default package shape: `exports` pointing at compiled output that only exists as
  // TS source (an unbuilt workspace dep). Plain --typescript must handle it like a main-bearing one.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'ts-app', version: '1.2.3', type: 'module' }))
  writeTsDependency(tmp, 'expdep', { exports: './lib/main.js' })
  writeFileSync(join(tmp, 'entry.ts'), 'import { m } from "expdep"\nexport const v: number = m\n')
  const r = await runCli(['bundle', '--typescript', `--output=${join(tmp, 'snap.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'snap.br'))).toString('utf8'))
  t.assert.equal(parsed.imports.get('*').get('entry.ts').get('expdep'), 'packages/expdep/lib/main.ts')

  // Installed in node_modules rather than linked from the workspace, it maps to nothing, hint included.
  rmSync(join(tmp, 'node_modules'), { recursive: true })
  rmSync(join(tmp, 'packages'), { recursive: true })
  writeTsDependency(tmp, 'expdep', { exports: './lib/main.js' }, { installed: true })
  const installed = await runCli(['bundle', '--typescript', `--output=${join(tmp, 'snap2.br')}`, 'entry.ts'], { cwd: tmp })
  t.assert.notEqual(installed.status, 0)
  t.assert.match(installed.stderr, /unresolved import expdep from entry\.ts \(MODULE_NOT_FOUND\)/u)
  t.assert.doesNotMatch(installed.stderr, /under --typescript/u)
}))

// --- Legacy-field / Metro resolution (`--mainFields`, `--metro --platforms`) ---
//
// These drive the legacy-field resolver (tests/resolve-fields.test.js covers it in
// isolation). The relevant fixtures live under tests/fixtures/resolve-fields:
// `entryfields` (mainFields entry), `redir` (browser object map incl. false->empty),
// `exportswins` (exports beats a browser main field), and platform-suffixed Button.*.
// A `--mainFields` edge is always flat; a `--metro` edge unflattens to a
// `{ platform: target }` map where the requested platforms diverge.
const importTarget = (bundle, parent, spec) => {
  const t = bundle.imports.get('*').get(parent).get(spec)
  return t instanceof Map ? Object.fromEntries(t) : t
}

test('buildBundle --mainFields resolves entry fields, browser redirects, and empty stubs (flat edges)', async (t) => {
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] })
  const files = new Set(bundle.sources.keys())
  // entryfields picks its react-native entry; exportswins' exports beats its browser field.
  t.assert.ok(files.has('node_modules/entryfields/rn.js'))
  t.assert.ok(files.has('node_modules/exportswins/def.js'), 'no react-native condition here -> exports default')
  // browser object map: ./node-only.js -> browser-only.js; ./gone.js (relative) and the
  // bare `leftpad` (false) -> the synthetic empty module.
  t.assert.equal(importTarget(bundle, 'node_modules/redir/index.js', './node-only.js'), 'node_modules/redir/browser-only.js')
  t.assert.equal(importTarget(bundle, 'node_modules/redir/index.js', './gone.js'), '.stasis/empty-module.js')
  t.assert.equal(importTarget(bundle, 'node_modules/redir/index.js', 'leftpad'), '.stasis/empty-module.js')
  // The empty module is carried as a real, empty CJS file (attestable bytes).
  t.assert.equal(bundle.sources.get('.stasis/empty-module.js'), '')
  t.assert.equal(bundle.formats.get('.stasis/empty-module.js'), 'commonjs')
})

test('buildBundle asserts Node conditions only resolving as Node: --mainFields/--metro never take a node-first export', async (t) => {
  // nodefirst's `exports` (and its `#target` import, from internal.js) list `node` first, uuid's
  // shape: Node's resolution takes it whatever --conditions adds, as Node itself would.
  const entries = ['src/entry-node-first.js']
  const targets = (bundle) => [importTarget(bundle, 'src/entry-node-first.js', 'nodefirst'), importTarget(bundle, 'node_modules/nodefirst/internal.js', '#target')]
  const node = 'node_modules/nodefirst/node.js'
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries })), [node, node])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, conditions: ['browser'] })), [node, node])
  // A bundler's resolution asserts import/require, default and the extras, as esbuild, webpack and Metro do.
  const nf = (file) => `node_modules/nodefirst/${file}`
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['main'] })), [nf('default.js'), nf('default.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['browser', 'module', 'main'], conditions: ['browser'] })), [nf('browser.js'), nf('default.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, metro: true, platforms: ['ios', 'android'] })), [nf('rn.js'), nf('rn.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, metro: true, platforms: ['ios', 'web'] })), [{ ios: nf('rn.js'), web: nf('browser.js') }, nf('rn.js')])
})

test('buildBundle asserts `module` under --mainFields alone, as esbuild and webpack do', async (t) => {
  // modulecond's `exports` lists the bundler-only `module` condition first: esbuild and webpack
  // take it from an import and a require() alike, Node and Metro never do.
  const entries = ['src/entry-module-cond.js', 'src/entry-module-cond.cjs']
  const targets = (bundle) => entries.map((entry) => importTarget(bundle, entry, 'modulecond'))
  const mc = (file) => `node_modules/modulecond/${file}`
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries })), [mc('import.js'), mc('require.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, conditions: ['browser'] })), [mc('import.js'), mc('require.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['main'] })), [mc('module.js'), mc('module.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['browser', 'module', 'main'], conditions: ['browser'] })), [mc('module.js'), mc('module.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, mainFields: ['main'], conditions: ['module'] })), [mc('module.js'), mc('module.js')])
  t.assert.deepStrictEqual(targets(await buildBundle({ cwd: fieldsFixture, entries, metro: true, platforms: ['ios', 'web'] })), [mc('import.js'), mc('require.js')])
})

test('buildBundle --metro bundles every platform at once: union files, divergent edges unflatten', async (t) => {
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'android'] })
  const files = new Set(bundle.sources.keys())
  // Both platform variants are carried (the file set is the union across platforms).
  t.assert.ok(files.has('src/Button.ios.js') && files.has('src/Button.android.js'))
  // The divergent edge unflattens to a { platform: file } map keyed by the supplied platforms.
  t.assert.deepStrictEqual(importTarget(bundle, 'src/entry.js', './Button'), {
    android: 'src/Button.android.js',
    ios: 'src/Button.ios.js',
  })
  // An edge every platform agrees on stays flat. (--metro asserts react-native, so exports wins -> rn.js.)
  t.assert.equal(importTarget(bundle, 'src/entry.js', 'exportswins'), 'node_modules/exportswins/rn.js')
})

test('buildBundle --metro with a single platform never unflattens (stays flat)', async (t) => {
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios'] })
  t.assert.equal(importTarget(bundle, 'src/entry.js', './Button'), 'src/Button.ios.js')
})

test('buildBundle --metro applies Metro package-entry browser semantics END TO END', async (t) => {
  // Guards the `metro` wiring through bundleCommand -> buildResolvedJsBundle ->
  // createFieldResolver: without it this build resolves streampkg to stream.js and empties
  // entryfalse, so the assertions below discriminate the wiring, not just the unit behavior.
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry-browser-quirks.js'], metro: true, platforms: ['ios', 'android'] })
  const files = new Set(bundle.sources.keys())
  // Bare browser-map key redirects the package entry under --metro (Metro semantics).
  t.assert.equal(importTarget(bundle, 'src/entry-browser-quirks.js', 'streampkg'), 'node_modules/streampkg/vendor/sb.js')
  t.assert.ok(files.has('node_modules/streampkg/vendor/sb.js') && !files.has('node_modules/streampkg/stream.js'))
  // A browser-map false on the entry keeps main under --metro (no empty module involved).
  t.assert.equal(importTarget(bundle, 'src/entry-browser-quirks.js', 'entryfalse'), 'node_modules/entryfalse/fe.js')
  t.assert.ok(files.has('node_modules/entryfalse/fe.js') && !files.has('.stasis/empty-module.js'))
})

test('buildBundle --metro: a base .js can appear when one platform resolves to it', async (t) => {
  // ios resolves Button.ios.js; web has no Button.web.js and excludes .native, so it
  // resolves the base Button.js -- the edge unflattens and the base file is carried.
  const bundle = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'web'] })
  t.assert.deepStrictEqual(importTarget(bundle, 'src/entry.js', './Button'), {
    ios: 'src/Button.ios.js',
    web: 'src/Button.js',
  })
  t.assert.ok([...bundle.sources.keys()].includes('src/Button.js'))
})

cliTest('CLI: bundle --metro --platforms writes a bundle + lockfile that round-trip with the platform map', withTmp(async (t, tmp) => {
  const out = join(tmp, 'metro.br')
  const lock = join(tmp, 'metro.lock.json')
  const r = await runCli(
    ['bundle', '--metro', '--platforms=ios,android', `--lockfile=${lock}`, `--output=${out}`, 'src/entry.js'],
    { cwd: fieldsFixture },
  )
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('src/entry.js').get('./Button')), {
    android: 'src/Button.android.js',
    ios: 'src/Button.ios.js',
  })
  // The companion lockfile attests the same per-platform edge (by integrity).
  const lockfile = Lockfile.parse(readFileSync(lock, 'utf8'))
  const lt = lockfile.imports.get('*').get('src/entry.js').get('./Button')
  t.assert.ok(lt instanceof Map)
  t.assert.deepStrictEqual(Object.fromEntries(lt), { android: 'src/Button.android.js', ios: 'src/Button.ios.js' })
}))

cliTest('CLI: --platforms accepts repeats and comma lists, unioned', withTmp(async (t, tmp) => {
  const out = join(tmp, 'metro.br')
  const r = await runCli(
    ['bundle', '--metro', '--platforms=ios', '--platforms=ios,android', `--output=${out}`, 'src/entry.js'],
    { cwd: fieldsFixture },
  )
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  // Both platforms took effect (the edge unflattened across ios+android).
  t.assert.deepStrictEqual(Object.keys(Object.fromEntries(bundle.imports.get('*').get('src/entry.js').get('./Button'))), ['android', 'ios'])
}))

cliTest('CLI: a --metro bundle fails closed under plain --bundle=load', withTmp(async (t, tmp) => {
  const out = join(tmp, 'metro.br')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${out}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  // Its code carries a generic format, being Metro's to build -> a clear error from Node, not a crash.
  const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${out}`, 'src/entry.js'], { cwd: fieldsFixture })
  t.assert.notEqual(load.status, 0)
  t.assert.match(load.stderr, /cannot execute '.*src\/entry\.js': the bundle carries it as 'generic-javascript', for Metro/)
}))

cliTest('CLI: a --metro bundle verifies clean against its own companion lockfile at load (no ERR_ASSERTION)', withTmp(async (t, tmp) => {
  cpSync(fieldsFixture, tmp, { recursive: true })
  const bundlePath = join(tmp, 'stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })).status, 0)
  // `--lock=frozen` loads the bundle AND verifies it against the companion lockfile, so
  // the constructor cross-checks every edge; a per-platform edge is a Map on BOTH sides
  // and must compare STRUCTURALLY -- not throw ERR_ASSERTION on identical-but-distinct
  // Maps. The verification passes clean, then it fails closed at the entry (Metro's code,
  // which Node doesn't run) with the clean generic-format error -- never an assertion mismatch.
  const load = await runCli(['run', '--bundle=load', '--lock=frozen', `--bundle-file=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.notEqual(load.status, 0)
  t.assert.match(load.stderr, /the bundle carries it as 'generic-javascript'/)
  t.assert.doesNotMatch(load.stderr, /ERR_ASSERTION|mismatches the lockfile/)
}))

// --- Type-declaration entries are never resolution targets ---
//
// Some packages point an entry field at a `.d.ts` (e.g. `"main": "dist/index.d.ts"`). A declaration
// is types-only, erased at runtime, so resolving to it would bundle a file that isn't code. The
// resolvers refuse to land on one and probe the declaration-free stem instead, landing on the real
// sibling. Covers the field resolver (--metro); the Metro-resolver adapter gates the same way.
test('bundle --metro: a dep whose entry points at a .d.ts resolves to the real .js sibling', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0' }))
  mkdirSync(join(tmp, 'src'), { recursive: true })
  writeFileSync(join(tmp, 'src', 'entry.js'), "import 'react-native-typed'\nconsole.log('ok')\n")
  const dep = join(tmp, 'node_modules', 'react-native-typed')
  mkdirSync(join(dep, 'dist'), { recursive: true })
  // BOTH entry fields name the declaration -- the real module is the `.js` beside it.
  writeFileSync(join(dep, 'package.json'), JSON.stringify({
    name: 'react-native-typed', version: '1.0.0', main: 'dist/index.d.ts', 'react-native': 'dist/index.d.ts',
  }))
  writeFileSync(join(dep, 'dist', 'index.d.ts'), 'export declare const x: number\n')
  writeFileSync(join(dep, 'dist', 'index.js'), "module.exports = 'typed'\n")

  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], metro: true, platforms: ['ios'] })
  const files = new Set(Object.keys(bundle.modules.get('node_modules/react-native-typed').files))
  t.assert.ok(files.has('dist/index.js'), 'the real .js sibling is resolved and carried')
  t.assert.ok(!files.has('dist/index.d.ts'), 'the type-only declaration is NOT carried')
  t.assert.ok(bundle.sources.has('node_modules/react-native-typed/dist/index.js'))
  t.assert.ok(!bundle.sources.has('node_modules/react-native-typed/dist/index.d.ts'))
}))

// --- Native modules in a --metro bundle (ios/android sources + podspecs) ---
//
// A bundled React Native dependency's native build-input surface -- its podspec and
// everything under ios/ and android/ -- is consumed by CocoaPods/Xcode and Gradle, never
// by Metro, so no JS graph reaches it. `stasis bundle --metro` carries it for the bundled
// node_modules packages so the artifact can drive (or attest) the native build.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]) // non-UTF-8

// A React Native project: an app entry importing a native dependency (ios/android sources +
// podspec, plus a code file under ios/ and a build-output dir that must NOT be captured) and a
// JS-only dependency (no native surface). `main` fields keep Node/default resolution happy.
const writeRnFixture = (root) => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0' }))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'entry.js'), "import 'rn-native'\nimport 'js-only'\nimport 'react-native'\nconsole.log('ok')\n")

  // React Native core: reached via the JS graph, but its own podspecs live in scattered subdirs
  // (third-party-podspecs/, Libraries/*/) that must be discovered recursively.
  const core = join(root, 'node_modules', 'react-native')
  mkdirSync(join(core, 'third-party-podspecs'), { recursive: true })
  mkdirSync(join(core, 'Libraries', 'FBLazyVector'), { recursive: true })
  mkdirSync(join(core, 'sdks', 'hermes-engine'), { recursive: true })
  mkdirSync(join(core, 'sdks', 'hermesc', 'osx-bin'), { recursive: true })
  mkdirSync(join(core, 'ReactCommon', 'yoga', 'yoga'), { recursive: true })
  mkdirSync(join(core, 'sdks', 'hermes-engine', 'utils'), { recursive: true })
  mkdirSync(join(core, 'scripts'), { recursive: true })
  mkdirSync(join(core, 'React', 'Base'), { recursive: true })
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'react-native', version: '0.76.0', main: 'index.js' }))
  writeFileSync(join(core, 'index.js'), "module.exports = 'react-native'\n")
  writeFileSync(join(core, 'third-party-podspecs', 'DoubleConversion.podspec'), "Pod::Spec.new { |s| s.name = 'DoubleConversion' }\n")
  writeFileSync(join(core, 'Libraries', 'FBLazyVector', 'FBLazyVector.podspec'), "Pod::Spec.new { |s| s.name = 'FBLazyVector' }\n")
  // A podspec that require_relatives a sibling Ruby helper -- both must be captured.
  writeFileSync(join(core, 'sdks', 'hermes-engine', 'hermes-engine.podspec'), 'require_relative "./hermes-utils.rb"\nPod::Spec.new { |s| s.name = "hermes-engine" }\n')
  writeFileSync(join(core, 'sdks', 'hermes-engine', 'hermes-utils.rb'), 'def hermes_tag; "x"; end\n')
  // Core is walked in full like any other native dep: native source anywhere in the tree is captured
  // (Yoga C++/cmake, the ObjC headers/impl under React/); a `.js` build script is force-included;
  // core's app JS and the prebuilt extensionless hermesc binary must stay out.
  writeFileSync(join(core, 'ReactCommon', 'yoga', 'yoga', 'Yoga.cpp'), '// yoga\n')
  writeFileSync(join(core, 'ReactCommon', 'yoga', 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.13)\n')
  writeFileSync(join(core, 'scripts', 'react_native_pods.rb'), 'def use_react_native!; end\n')
  writeFileSync(join(core, 'sdks', '.hermesversion'), 'hermes-2024-01-01\n')
  writeFileSync(join(core, 'React', 'RCTBridge.m'), '@implementation RCTBridge @end\n')
  writeFileSync(join(core, 'React', 'Base', 'RCTBridgeModule.h'), '#import <Foundation/Foundation.h>\n@protocol RCTBridgeModule\n@end\n')
  writeFileSync(join(core, 'sdks', 'hermes-engine', 'utils', 'replace_hermes_version.js'), 'module.exports = () => {}\n')
  writeFileSync(join(core, 'sdks', 'hermesc', 'osx-bin', 'hermesc'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe]))

  const dep = join(root, 'node_modules', 'rn-native')
  mkdirSync(join(dep, 'ios', 'RNThing.xcframework', 'ios-arm64'), { recursive: true }) // prebuilt bundle -> excluded whole
  mkdirSync(join(dep, 'android', 'src', 'main', 'jniLibs', 'arm64-v8a'), { recursive: true })
  mkdirSync(join(dep, 'android', 'build'), { recursive: true }) // build output -> excluded
  writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'rn-native', version: '3.1.0', main: 'index.js' }))
  writeFileSync(join(dep, 'index.js'), "module.exports = 'rn-native'\n") // reached by the graph
  writeFileSync(join(dep, 'RNThing.podspec'), 'Pod::Spec.new { |s| s.name = "RNThing" }\n')
  writeFileSync(join(dep, 'Extra.podspec.json'), JSON.stringify({ name: 'Extra', version: '1.0.0' })) // JSON podspec -> json
  writeFileSync(join(dep, 'ios', 'RNThing.h'), '#import <React/RCTBridgeModule.h>\n')
  writeFileSync(join(dep, 'ios', 'RNThing.mm'), '@implementation RNThing @end\n')
  writeFileSync(join(dep, 'ios', 'RNThing.swift'), 'import Foundation\nclass RNThing {}\n')
  writeFileSync(join(dep, 'ios', 'RNThing-Info.plist'), '<?xml version="1.0"?>\n<plist><dict/></plist>\n')
  writeFileSync(join(dep, 'ios', 'Main.storyboard'), '<?xml version="1.0"?>\n<document/>\n')
  writeFileSync(join(dep, 'ios', 'config.env'), 'API_URL=https://example.com\n')
  writeFileSync(join(dep, 'ios', 'util.c'), 'int rn_util(void) { return 0; }\n')
  writeFileSync(join(dep, 'ios', 'gen_headers.py'), 'print(1)\n')
  writeFileSync(join(dep, 'ios', 'Podfile'), "pod 'RNThing', :path => '.'\n")
  writeFileSync(join(dep, 'ios', 'Podfile.lock'), 'PODS:\n  - RNThing (3.1.0)\n')
  writeFileSync(join(dep, 'ios', 'logo.png'), PNG_BYTES) // a binary asset under ios/
  writeFileSync(join(dep, 'ios', 'helper.js'), 'export default 0\n') // CODE under ios/ -> skipped
  writeFileSync(join(dep, 'android', 'build.gradle'), 'apply plugin: "com.android.library"\n')
  writeFileSync(join(dep, 'android', 'src', 'main', 'AndroidManifest.xml'), '<manifest/>\n')
  writeFileSync(join(dep, 'android', 'build', 'generated.o'), 'BUILD OUTPUT') // excluded
  // Prebuilt/installed binary artifacts -- generated output, never captured:
  writeFileSync(join(dep, 'android', 'src', 'main', 'jniLibs', 'arm64-v8a', 'librnthing.so'), 'ELF\0\xff')
  writeFileSync(join(dep, 'ios', 'RNThing.xcframework', 'Info.plist'), '<plist/>\n') // text, but inside a skipped bundle dir
  writeFileSync(join(dep, 'ios', 'RNThing.xcframework', 'ios-arm64', 'RNThing.a'), '!<arch>\0\xff')
  // Non-build-input noise + an Xcode project bundle under ios/ -> excluded (RNThing-Info.plist is
  // written above as a kept build input; the Apple privacy manifest is kept here too).
  writeFileSync(join(dep, 'ios', 'README.md'), '# doc\n')
  writeFileSync(join(dep, 'ios', 'install.bat'), '@echo off\n')
  writeFileSync(join(dep, 'ios', 'RNThing.js.map'), '{"version":3}\n')
  writeFileSync(join(dep, 'ios', 'documentation.yml'), 'toc:\n  - name: Thing\n') // documentation.js config
  writeFileSync(join(dep, 'ios', 'RNThing.js.flow'), 'declare module.exports: any\n') // Flow declaration sidecar
  // A LOOSE Apple per-arch slice dir (not inside a `*.xcframework`): prebuilt output, pruned whole.
  mkdirSync(join(dep, 'ios', 'ios-arm64_x86_64-simulator'), { recursive: true })
  writeFileSync(join(dep, 'ios', 'ios-arm64_x86_64-simulator', 'Slice.h'), '// prebuilt slice header\n')
  // ...for EVERY Apple platform, not just ios (the older SDK-style names included).
  mkdirSync(join(dep, 'ios', 'tvos-arm64_x86_64-simulator'), { recursive: true })
  writeFileSync(join(dep, 'ios', 'tvos-arm64_x86_64-simulator', 'Slice.h'), '// tvos prebuilt slice\n')
  mkdirSync(join(dep, 'ios', 'appletvsimulator-x86_64'), { recursive: true })
  writeFileSync(join(dep, 'ios', 'appletvsimulator-x86_64', 'Slice.h'), '// legacy-named slice\n')
  // A compiler-emitted `.swiftdoc` sidecar (Xcode Quick Help only, never a build input).
  writeFileSync(join(dep, 'ios', 'RNThing.swiftdoc'), 'SWIFTDOC\0\xff')
  // A BINARY plist (bplist00): non-UTF-8, so it can't ride the `.plist`->xml code path. Opt-in via
  // --resources plist; the assertions below cover both the default (excluded) and opted-in cases.
  writeFileSync(join(dep, 'ios', 'Binary.plist'), Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])]))
  mkdirSync(join(dep, 'ios', 'RNThing.xcodeproj', 'project.xcworkspace'), { recursive: true })
  writeFileSync(join(dep, 'ios', 'RNThing.xcodeproj', 'project.pbxproj'), '// pbxproj\n')
  writeFileSync(join(dep, 'ios', 'RNThing.xcodeproj', 'project.xcworkspace', 'contents.xcworkspacedata'), '<Workspace/>\n')
  writeFileSync(join(dep, 'ios', 'PrivacyInfo.xcprivacy'), '<dict/>\n')

  const js = join(root, 'node_modules', 'js-only')
  mkdirSync(js, { recursive: true })
  writeFileSync(join(js, 'package.json'), JSON.stringify({ name: 'js-only', version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(js, 'index.js'), "module.exports = 'js-only'\n")
}

test('buildBundle --metro carries a bundled native dep\'s ios/android sources + podspec, skipping code + build output', withTmp(async (t, tmp) => {
  writeRnFixture(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'android'] })

  const mod = bundle.modules.get('node_modules/rn-native')
  t.assert.ok(mod, 'the native dep is a bundled module')
  const files = new Set(Object.keys(mod.files))
  // Native build inputs are carried alongside the graph-reached index.js.
  for (const f of ['index.js', 'RNThing.podspec', 'Extra.podspec.json', 'ios/RNThing.h', 'ios/RNThing.mm', 'ios/RNThing.swift', 'ios/RNThing-Info.plist', 'ios/Main.storyboard', 'ios/util.c', 'ios/Podfile', 'ios/Podfile.lock', 'ios/logo.png', 'android/build.gradle', 'android/src/main/AndroidManifest.xml']) {
    t.assert.ok(files.has(f), `expected ${f} in the bundle`)
  }
  t.assert.ok(!files.has('ios/helper.js'), 'a code file under ios/ is not captured as native')
  t.assert.ok(!files.has('ios/config.env'), 'a *.env-extension file is env-family: skipped by automated capture')
  t.assert.ok(!files.has('android/build/generated.o'), 'build output is excluded')
  // Non-build-input noise + Xcode project bundle excluded; podspec-referenced plist/xcprivacy kept.
  for (const f of ['ios/README.md', 'ios/install.bat', 'ios/RNThing.js.map', 'ios/RNThing.xcodeproj/project.pbxproj', 'ios/RNThing.xcodeproj/project.xcworkspace/contents.xcworkspacedata',
    'ios/documentation.yml', // documentation.js config (NOT all YAML -- only this name)
    'ios/RNThing.js.flow', // Flow declaration sidecar
    'ios/ios-arm64_x86_64-simulator/Slice.h', // a LOOSE Apple per-arch slice dir is pruned whole
    'ios/tvos-arm64_x86_64-simulator/Slice.h', // ...on non-ios platforms too
    'ios/appletvsimulator-x86_64/Slice.h', // ...including older SDK-style platform names
    'ios/RNThing.swiftdoc', // compiler-emitted doc sidecar
    'ios/Binary.plist', // a BINARY plist is opt-in via --resources plist; not set here
  ]) {
    t.assert.ok(!files.has(f), `${f} is excluded`)
  }
  t.assert.ok(files.has('ios/PrivacyInfo.xcprivacy'), 'Apple privacy manifest is kept')
  // Prebuilt/installed binary artifacts are excluded: a jniLibs .so, and everything inside an
  // Apple *.xcframework bundle (including its text Info.plist -- the dir is skipped whole).
  t.assert.ok(!files.has('android/src/main/jniLibs/arm64-v8a/librnthing.so'), 'a jniLibs .so is excluded')
  t.assert.ok(!files.has('ios/RNThing.xcframework/ios-arm64/RNThing.a'), 'a lib inside an xcframework is excluded')
  t.assert.ok(!files.has('ios/RNThing.xcframework/Info.plist'), 'the whole *.xcframework bundle dir is skipped')
  // React Native core's scattered podspecs are discovered recursively (config lists none), along
  // with the Ruby helper a podspec requires and the package.json podspecs parse.
  const core = new Set(Object.keys(bundle.modules.get('node_modules/react-native').files))
  t.assert.ok(core.has('third-party-podspecs/DoubleConversion.podspec'), 'core third-party podspec discovered')
  t.assert.ok(core.has('Libraries/FBLazyVector/FBLazyVector.podspec'), 'core Libraries podspec discovered')
  t.assert.ok(core.has('sdks/hermes-engine/hermes-utils.rb'), 'the Ruby helper a podspec requires is discovered')
  t.assert.ok(core.has('package.json'), 'core package.json (parsed by podspecs) is captured')
  t.assert.equal(bundle.formats.get('node_modules/react-native/third-party-podspecs/DoubleConversion.podspec'), 'podspec')
  t.assert.equal(bundle.formats.get('node_modules/react-native/sdks/hermes-engine/hermes-utils.rb'), 'ruby') // a .rb helper is code
  t.assert.equal(bundle.formats.get('node_modules/react-native/package.json'), 'json')
  // Native build inputs across the tree captured; core native source ANYWHERE is now included.
  t.assert.ok(core.has('ReactCommon/yoga/yoga/Yoga.cpp'), 'yoga source captured')
  t.assert.ok(core.has('ReactCommon/yoga/CMakeLists.txt'), 'yoga CMakeLists captured')
  t.assert.ok(core.has('scripts/react_native_pods.rb'), 'CocoaPods script captured')
  t.assert.ok(core.has('sdks/.hermesversion'), '.hermesversion captured')
  t.assert.ok(core.has('React/RCTBridge.m'), 'core ObjC source is captured')
  t.assert.equal(bundle.formats.get('node_modules/react-native/React/RCTBridge.m'), 'objc')
  t.assert.ok(core.has('React/Base/RCTBridgeModule.h'), 'the core header every native module imports is captured')
  t.assert.equal(bundle.formats.get('node_modules/react-native/React/Base/RCTBridgeModule.h'), 'c-header')
  // A `.js` build script the walk skips is force-included as code via RN_CORE_INCLUDE_FILES.
  t.assert.ok(core.has('sdks/hermes-engine/utils/replace_hermes_version.js'), 'the hermes .js build script is force-included')
  t.assert.equal(bundle.formats.get('node_modules/react-native/sdks/hermes-engine/utils/replace_hermes_version.js'), 'commonjs')
  t.assert.ok(!core.has('sdks/hermesc/osx-bin/hermesc'), 'prebuilt extensionless hermesc binary stays out')
  // C++ source, the CocoaPods Ruby script, and CMake files are code.
  t.assert.equal(bundle.formats.get('node_modules/react-native/ReactCommon/yoga/yoga/Yoga.cpp'), 'cpp')
  t.assert.equal(bundle.formats.get('node_modules/react-native/scripts/react_native_pods.rb'), 'ruby')
  t.assert.equal(bundle.formats.get('node_modules/react-native/ReactCommon/yoga/CMakeLists.txt'), 'cmake') // matched by basename
  // Formats: native build-input source is CODE under a per-language source tag; a binary asset is
  // 'resource:base64'; the graph-reached JS keeps its code format.
  t.assert.equal(bundle.formats.get('node_modules/rn-native/RNThing.podspec'), 'podspec')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/Extra.podspec.json'), 'json') // JSON podspec is json code
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing.mm'), 'objcpp')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing.swift'), 'swift')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing.h'), 'c-header')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing-Info.plist'), 'xml') // Apple plist is XML
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/Main.storyboard'), 'xml')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/config.env'), undefined, 'env-family: never auto-captured')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/util.c'), 'c')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/gen_headers.py'), 'python')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/Podfile'), 'podfile') // matched by basename
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/Podfile.lock'), 'podfile-lock')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/android/build.gradle'), 'gradle')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/android/src/main/AndroidManifest.xml'), 'xml')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/logo.png'), 'resource:base64')
  // The JS is Metro's code: generic, as the Metro plugin records it.
  t.assert.equal(bundle.formats.get('node_modules/rn-native/index.js'), 'generic-javascript')
  // The base64 payload decodes back to the exact bytes.
  t.assert.deepStrictEqual(Buffer.from(mod.files['ios/logo.png'], 'base64'), PNG_BYTES)
  // A JS-only bundled dep contributes no native surface (only its reached JS).
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/js-only').files), ['index.js'])
}))

test('buildBundle --metro --resources plist carries a BINARY plist as base64 (opt-in)', withTmp(async (t, tmp) => {
  // A bplist can't ride the `.plist` -> 'xml' code path (its bytes aren't UTF-8) -- that combination
  // used to fail the capture outright. Opting `.plist` into resources carries it as opaque base64.
  writeRnFixture(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], metro: true, platforms: ['ios'], resources: ['plist'] })
  const mod = bundle.modules.get('node_modules/rn-native')
  t.assert.ok(Object.keys(mod.files).includes('ios/Binary.plist'), 'the binary plist is carried when opted in')
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/Binary.plist'), 'resource:base64')
  // The payload decodes back to the exact bplist bytes.
  t.assert.deepStrictEqual(Buffer.from(mod.files['ios/Binary.plist'], 'base64'),
    Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])]))
  // A TEXT plist stays on the code path as 'xml' regardless of the resources opt-in.
  t.assert.equal(bundle.formats.get('node_modules/rn-native/ios/RNThing-Info.plist'), 'xml')
}))

test('buildBundle --mainFields (no --metro) does NOT pull native ios/android sources', withTmp(async (t, tmp) => {
  writeRnFixture(tmp)
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] })
  const files = new Set(Object.keys(bundle.modules.get('node_modules/rn-native').files))
  t.assert.ok(files.has('index.js'), 'the reached JS is still bundled')
  t.assert.ok(!files.has('RNThing.podspec') && !files.has('ios/RNThing.mm'), 'native capture is --metro-only')
}))

// A package at `dir` shipping native code: a podspec and an ios/ source, plus whatever `files` add.
const writeNativePackage = (dir, files = {}) => {
  mkdirSync(join(dir, 'ios'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: basename(dir), version: '1.0.0', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(dir, `${basename(dir)}.podspec`), 'Pod::Spec.new {}\n')
  writeFileSync(join(dir, 'ios', 'Thing.m'), '// objc\n')
  writeTree(dir, files)
}

test('buildBundle --metro carries a native package\'s inputs outside ios/ and android/, as the Metro plugin does', withTmp(async (t, tmp) => {
  // A podspec compiling shared C++ from cpp/ (a JSI module's layout) needs it in the bundle.
  jsProject(tmp, { 'index.js': "require('rn-jsi')\n" }, { name: 'app', version: '0.0.0' })
  writeNativePackage(join(tmp, 'node_modules', 'rn-jsi'), { 'cpp/Jsi.cpp': '// shared\n', 'cpp/CMakeLists.txt': 'add_library(jsi)\n', 'src/index.ts': 'export {}\n' })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/rn-jsi').files).toSorted(),
    ['cpp/CMakeLists.txt', 'cpp/Jsi.cpp', 'index.js', 'ios/Thing.m', 'package.json', 'rn-jsi.podspec'])
  t.assert.equal(bundle.formats.get('node_modules/rn-jsi/cpp/Jsi.cpp'), 'cpp')
}))

test('buildBundle --metro carries the native packages the app\'s package.json lists, imported or not, as React Native links them', withTmp(async (t, tmp) => {
  // `react-native config` links each dependency, peerDependency and devDependency that ships native
  // code, whether JS imports it or not; the static build reads the same list, running nothing.
  const app = join(tmp, 'app')
  mkdirSync(app)
  jsProject(app, { 'index.js': 'module.exports = 0\n' }, {
    name: 'app', version: '0.0.0',
    dependencies: { 'native-dep': '1.0.0', '@scope/native-scoped': '1.0.0', 'js-only': '1.0.0', 'native-hoisted': '1.0.0', '../escape': '1.0.0' },
    peerDependencies: { 'native-peer': '1.0.0' },
    devDependencies: { 'native-dev': '1.0.0' },
  })
  for (const name of ['native-dep', '@scope/native-scoped', 'native-peer', 'native-dev', 'native-unlisted']) writeNativePackage(join(app, 'node_modules', name))
  mkdirSync(join(app, 'node_modules', 'js-only'), { recursive: true })
  writeFileSync(join(app, 'node_modules', 'js-only', 'package.json'), JSON.stringify({ name: 'js-only', version: '1.0.0' }))
  // Hoisted above the root: passed over, as the Metro plugin passes over a dep outside it.
  writeNativePackage(join(tmp, 'node_modules', 'native-hoisted'))
  writeNativePackage(join(tmp, 'escape'))
  const bundle = await buildBundle({ cwd: app, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(),
    ['.', 'node_modules/@scope/native-scoped', 'node_modules/native-dep', 'node_modules/native-dev', 'node_modules/native-peer'])
  // Only its native inputs: no JS imports it.
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('node_modules/native-dep').files).toSorted(), ['ios/Thing.m', 'native-dep.podspec', 'package.json'])
}))

cliTest('CLI: a --metro bundle + companion lockfile attest the native surface (by integrity), round-tripping', withTmp(async (t, tmp) => {
  writeRnFixture(tmp)
  const bundlePath = join(tmp, 'stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)

  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf8'))
  const bfiles = new Set(Object.keys(bundle.modules.get('node_modules/rn-native').files))
  t.assert.ok(bfiles.has('RNThing.podspec') && bfiles.has('ios/RNThing.mm') && bfiles.has('android/build.gradle'))

  // The companion lockfile attests the same native files by sha512 integrity.
  const lockfile = Lockfile.parse(readFileSync(lockPath, 'utf8'))
  const lfiles = lockfile.modules.get('node_modules/rn-native').files
  t.assert.ok(lfiles['ios/RNThing.mm'].startsWith('sha512-'))
  t.assert.ok(lfiles['RNThing.podspec'].startsWith('sha512-'))
  t.assert.equal(lockfile.formats.get('node_modules/rn-native/ios/logo.png'), 'resource:base64')
  t.assert.ok(!('ios/helper.js' in lfiles), 'code under ios/ is not attested as native')
}))

cliTest('CLI: --metro requires --platforms; --platforms requires --metro; --metro forbids --conditions/--mainFields', async (t) => {
  t.assert.match((await runCli(['bundle', '--metro', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /--metro requires --platforms/)
  t.assert.match((await runCli(['bundle', '--platforms=ios', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /--platforms is only valid with --metro/)
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=ios', '--conditions=x', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /--conditions can't be combined with --metro/)
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=ios', '--mainFields=browser', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /--mainFields can't be combined with --metro/)
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=ios', 'a.sol'])).stderr, /--metro is only valid for JS bundles/)
})

cliTest('--platforms rejects a name containing / or * (the parsers would refuse the edge key)', async (t) => {
  // A platform name becomes an edge key; Bundle/Lockfile parse reject '/', and '*' is the
  // reserved placeholder. The writer must reject both rather than emit an unreadable bundle.
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=ios,x/y', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /invalid --platforms value 'x\/y'/)
  t.assert.match((await runCli(['bundle', '--metro', '--platforms=*', 'src/entry.js'], { cwd: fieldsFixture })).stderr, /invalid --platforms value '\*'/)
  await t.assert.rejects(
    () => buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'x/y'] }),
    /invalid platform 'x\/y'/,
  )
})

cliTest('CLI: diff compares per-platform edges platform by platform (detects a divergent target)', withTmp(async (t, tmp) => {
  const iosAndroid = join(tmp, 'ios-android.br')
  const iosWeb = join(tmp, 'ios-web.br')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${iosAndroid}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,web', `--output=${iosWeb}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  // ./Button is a per-platform Map on both sides (ios+android vs ios+web), its targets differing.
  const stub = { write() {} }
  const { diff } = diffCommand({ left: iosAndroid, right: iosWeb, stat: true, imports: true, out: stub })
  const buttonChange = diff.imports.changed.find((c) => c.parent === 'src/entry.js' && c.specifier === './Button')
  t.assert.ok(buttonChange, './Button must be reported as a changed import')
  t.assert.deepStrictEqual(new Set(buttonChange.from), new Set(['src/Button.android.js (android)', 'src/Button.ios.js (ios)']))
  t.assert.deepStrictEqual(new Set(buttonChange.to), new Set(['src/Button.ios.js (ios)', 'src/Button.js (web)']))
  // A --metro bundle still diffs clean against an identical copy (no false positives).
  const copy = join(tmp, 'copy.br')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${copy}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  t.assert.equal(diffCommand({ left: iosAndroid, right: copy, stat: true, imports: true, out: stub }).differences, false)
}))

cliTest('CLI: extract unpacks a --metro multi-platform bundle (both variants + a platform-keyed lockfile)', withTmp(async (t, tmp) => {
  const out = join(tmp, 'metro.br')
  t.assert.equal((await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${out}`, 'src/entry.js'], { cwd: fieldsFixture })).status, 0)
  const dir = join(tmp, 'ex')
  t.assert.equal((await runCli(['extract', '--lock=add', `--output=${dir}`, out])).status, 0)
  t.assert.ok(existsSync(join(dir, 'src', 'Button.ios.js')) && existsSync(join(dir, 'src', 'Button.android.js')))
  const lock = JSON.parse(readFileSync(join(dir, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(lock.imports['*']['src/entry.js']['./Button'], { android: 'src/Button.android.js', ios: 'src/Button.ios.js' })
}))

cliTest('CLI: bundle --mainFields rejects a non-JS bundle and an empty value', async (t) => {
  t.assert.match((await runCli(['bundle', '--mainFields=browser', 'a.sol'])).stderr, /--mainFields is only valid for JS bundles/)
  const empty = await runCli(['bundle', '--mainFields=', 'src/entry.js'], { cwd: fieldsFixture })
  t.assert.notEqual(empty.status, 0)
  t.assert.match(empty.stderr, /--mainFields must list at least one field/)
})

cliTest('--mainFields/--metro take --scope, else the cwd\'s stasis.config.json scope, and refuse all but full (the field resolver builds no other)', withTmp(async (t, tmp) => {
  cpSync(fieldsFixture, tmp, { recursive: true })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--scope=node_modules', '--mainFields=browser', `--output=${outPath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--scope=node_modules is not supported with --mainFields or --metro/)
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['src/entry.js'], mainFields: ['browser'], scope: 'node_modules' }),
    /^Error: buildBundle: --scope=node_modules is not supported with --mainFields or --metro/,
  )

  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'node_modules' }))
  const fromConfig = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.notEqual(fromConfig.status, 0)
  t.assert.match(fromConfig.stderr, /stasis\.config\.json sets scope "node_modules", which --mainFields and --metro don't support; pass --scope=full$/m)
  t.assert.ok(!existsSync(outPath))
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] }),
    /^Error: buildBundle: stasis\.config\.json sets scope "node_modules"/,
  )

  // --scope=full overrides the config's.
  const overridden = await runCli(['bundle', '--scope=full', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(overridden.status, 0, `stderr: ${overridden.stderr}`)
  t.assert.deepStrictEqual(Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8')).config, { scope: 'full' })
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'], scope: 'full' })
  t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
}))

cliTest('CLI: bundle --mainFields --lockfile attests the resolved (incl. empty-stub) edges', withTmp(async (t, tmp) => {
  const bundlePath = join(tmp, 'snap.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  const r = await runCli(['bundle', '--mainFields=react-native,browser,main', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'src/entry.js'], { cwd: fieldsFixture })
  t.assert.equal(r.status, 0, `bundle stderr: ${r.stderr}`)
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  const redir = lock.imports['*']['node_modules/redir/index.js']
  t.assert.equal(redir['./node-only.js'], 'node_modules/redir/browser-only.js')
  t.assert.equal(redir['./gone.js'], '.stasis/empty-module.js')
  t.assert.equal(redir['leftpad'], '.stasis/empty-module.js')
  // The empty module is attested as a real (empty) file in the workspace bucket.
  t.assert.ok(lock.sources['.'].files['.stasis/empty-module.js'], 'empty module carries an integrity')
}))

cliTest('CLI: a --mainFields bundle round-trips through --bundle=load (empty module + redirects from bundle)', withTmp(async (t, tmp) => {
  cpSync(fieldsFixture, tmp, { recursive: true })
  const bundlePath = join(tmp, 'stasis.code.br')
  const build = await runCli(['bundle', '--mainFields=react-native,browser,main', `--output=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)
  // Prove the browser redirect and the synthetic empty module come from the bundle, not
  // disk: drop the redirected-away file (its target browser-only.js stays), and note
  // `leftpad` was never installed -- its `false` redirect can only resolve to the
  // bundle's empty module.
  rmSync(join(tmp, 'node_modules', 'redir', 'node-only.js'))
  const load = await runCli(['run', '--lock=none', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.js'], { cwd: tmp })
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'ok\n')
}))

cliTest('--mainFields never carries a node_modules symlink whose target escapes the project root', withTmp(async (t, tmp) => {
  // A dependency symlinked to a real file OUTSIDE the project root must not pull
  // out-of-tree bytes into the bundle: the resolver records its real path, which the build
  // leaves out, as the State-based JS path does, or refuses where the entries link it eagerly.
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'evil.js'), 'module.exports = "external"\n')
    mkdirSync(join(tmp, 'node_modules', 'extdep'), { recursive: true })
    writeFileSync(join(tmp, 'node_modules', 'extdep', 'package.json'), JSON.stringify({ name: 'extdep', version: '1.0.0', main: './index.js' }))
    symlinkSync(join(outside, 'evil.js'), join(tmp, 'node_modules', 'extdep', 'index.js'))
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
    // Past a require(), it is a miss load can catch, as an unresolved one is: left out, and named.
    writeFileSync(join(tmp, 'app.js'), "require('extdep')\n")
    const r = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'app.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    t.assert.match(r.stderr, /Bundle leaves out 1 import\(s\) of files outside the project root at \. \(mainFields\); they will fall through at load time:\n {2}require extdep from app\.js \(at .*evil\.js\)/)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
    t.assert.deepStrictEqual([...bundle.sources.keys()], ['app.js'])
    t.assert.equal(bundle.imports.get('*')?.get('app.js'), undefined, 'no edge to the file left out')
    rmSync(join(tmp, 'out.br'))
    // Linked eagerly, it is refused.
    writeFileSync(join(tmp, 'app.mjs'), "import 'extdep'\n")
    const eager = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'app.mjs'], { cwd: tmp })
    t.assert.notEqual(eager.status, 0)
    t.assert.match(eager.stderr, /Bundle would reach a file outside the project root: .*evil\.js/)
    t.assert.ok(!existsSync(join(tmp, 'out.br')), 'no bundle is written when a source linked eagerly escapes the root')
    // An entry is taken as spelled, so one linked out of the root passes the textual check and is
    // refused by its real path.
    symlinkSync(join(outside, 'evil.js'), join(tmp, 'linked.js'))
    const entry = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'linked.js'], { cwd: tmp })
    t.assert.notEqual(entry.status, 0)
    t.assert.match(entry.stderr, /Refusing to follow symlink escaping bundle root: linked\.js -> .*evil\.js/)
    t.assert.ok(!existsSync(join(tmp, 'out.br')), 'no bundle is written when an entry escapes the root')
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

test('--mainFields bundles a dependency whose main is a directory or a broken path (no silent hole)', withTmp(async (t, tmp) => {
  // Node's LOAD_AS_DIRECTORY: main "./inner/" -> inner/index.js, and a main pointing at a
  // missing file falls back to the package index. A require() of such a package must be
  // BUNDLED -- not dropped with only a warning, which would ship a silently-incomplete bundle.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
  writeFileSync(join(tmp, 'app.js'), "require('./local')\nrequire('barebad')\n")
  mkdirSync(join(tmp, 'local', 'inner'), { recursive: true })
  writeFileSync(join(tmp, 'local', 'package.json'), JSON.stringify({ main: './inner/' }))
  writeFileSync(join(tmp, 'local', 'inner', 'index.js'), "module.exports = 'local'\n")
  mkdirSync(join(tmp, 'node_modules', 'barebad'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'barebad', 'package.json'), JSON.stringify({ name: 'barebad', version: '1.0.0', main: './build/index.js' }))
  writeFileSync(join(tmp, 'node_modules', 'barebad', 'index.js'), "module.exports = 'barebad'\n")
  const bundle = await buildBundle({ cwd: tmp, entries: ['app.js'], mainFields: ['browser', 'main'] })
  const files = new Set(bundle.sources.keys())
  t.assert.ok(files.has('local/inner/index.js'), 'directory-main dependency is bundled')
  t.assert.ok(files.has('node_modules/barebad/index.js'), 'broken-main dependency falls back to index and is bundled')
}))

// pnpm's isolated layout: a top-level dependency is a link into node_modules/.pnpm/<id>/node_modules/<name>,
// beside links to its own dependencies (dep's sib), which a file of it finds only from where it really lies.
const PNPM_DEP = 'node_modules/.pnpm/dep@1.0.0/node_modules/dep'
const PNPM_SIB = 'node_modules/.pnpm/sib@2.0.0/node_modules/sib'
const writePnpmLayout = (tmp) => {
  const files = {
    'package.json': { name: 'app', version: '1.0.0', dependencies: { dep: '1.0.0' } },
    'src/index.js': "require('dep')\nrequire('dep/platform')\n",
    [`${PNPM_DEP}/package.json`]: {
      name: 'dep',
      version: '1.0.0',
      main: './index.js',
      browser: { './index.js': './browser.js', './platform.ios.js': './platform-ios.js', './common.ios.js': './common-ios.js' },
    },
    [`${PNPM_DEP}/index.js`]: "module.exports = require('./common')\n",
    [`${PNPM_DEP}/browser.js`]: "module.exports = require('./common')\n",
    [`${PNPM_DEP}/common.js`]: "module.exports = require('sib')\n",
    [`${PNPM_DEP}/common-ios.js`]: "module.exports = require('sib')\n",
    [`${PNPM_DEP}/platform.js`]: "module.exports = 'any'\n",
    [`${PNPM_DEP}/platform-ios.js`]: "module.exports = 'ios'\n",
    [`${PNPM_DEP}/ios/Dep.mm`]: '@implementation Dep @end\n',
    [`${PNPM_SIB}/package.json`]: { name: 'sib', version: '2.0.0', main: './index.js' },
    [`${PNPM_SIB}/index.js`]: "module.exports = 'sib'\n",
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  symlinkSync('.pnpm/dep@1.0.0/node_modules/dep', join(tmp, 'node_modules', 'dep'))
  symlinkSync('../../sib@2.0.0/node_modules/sib', join(tmp, 'node_modules', '.pnpm', 'dep@1.0.0', 'node_modules', 'sib'))
}

test('--mainFields and --metro resolve a pnpm-linked dependency by its real path, as Node does', withTmp(async (t, tmp) => {
  const cwd = realpathSync(tmp)
  writePnpmLayout(cwd)
  const entries = ['src/index.js']
  const node = await buildBundle({ cwd, entries })
  const fields = await buildBundle({ cwd, entries, mainFields: ['browser', 'module', 'main'], conditions: ['browser'] })
  const metro = await buildBundle({ cwd, entries, metro: true, platforms: ['ios', 'android'] })
  // Every mode keys the packages where they really lie, so the bundles line up.
  for (const bundle of [node, fields, metro]) {
    t.assert.deepStrictEqual([...bundle.modules.keys()].filter((dir) => dir !== '.').toSorted(), [PNPM_DEP, PNPM_SIB])
  }
  t.assert.equal(importTarget(node, `${PNPM_DEP}/common.js`, 'sib'), `${PNPM_SIB}/index.js`)

  t.assert.equal(importTarget(fields, 'src/index.js', 'dep'), `${PNPM_DEP}/browser.js`)
  t.assert.equal(importTarget(fields, 'src/index.js', 'dep/platform'), `${PNPM_DEP}/platform.js`)
  t.assert.equal(importTarget(fields, `${PNPM_DEP}/browser.js`, './common'), `${PNPM_DEP}/common.js`)
  // dep's own dependency, found beside where dep really lies.
  t.assert.equal(importTarget(fields, `${PNPM_DEP}/common.js`, 'sib'), `${PNPM_SIB}/index.js`)

  // Metro's per-candidate browser redirect reads the package from the path probed: through the
  // top-level link for dep's subpath, from dep's real path for dep's own import.
  t.assert.equal(importTarget(metro, 'src/index.js', 'dep'), `${PNPM_DEP}/browser.js`)
  t.assert.deepStrictEqual(importTarget(metro, 'src/index.js', 'dep/platform'), { android: `${PNPM_DEP}/platform.js`, ios: `${PNPM_DEP}/platform-ios.js` })
  t.assert.deepStrictEqual(importTarget(metro, `${PNPM_DEP}/browser.js`, './common'), { android: `${PNPM_DEP}/common.js`, ios: `${PNPM_DEP}/common-ios.js` })
  for (const file of ['common.js', 'common-ios.js']) t.assert.equal(importTarget(metro, `${PNPM_DEP}/${file}`, 'sib'), `${PNPM_SIB}/index.js`)
  // dep's native surface rides along under the same real path.
  t.assert.equal(metro.formats.get(`${PNPM_DEP}/ios/Dep.mm`), 'objcpp')
  t.assert.ok(![...metro.sources.keys()].some((file) => file.startsWith('node_modules/dep/')), 'nothing by the link\'s path')
}))

test('--mainFields and --metro build from a cwd named through a link', withTmp(async (t, tmp) => {
  // The resolved files arrive by their real path, below the root the link names; the entries as
  // spelled, relative or absolute through the link.
  const real = join(realpathSync(tmp), 'real')
  writePnpmLayout(real)
  writeFileSync(join(real, 'src', 'index.js'), "require('./local')\nrequire('dep')\n")
  writeFileSync(join(real, 'src', 'local.js'), "module.exports = 'local'\n")
  const cwd = join(tmp, 'link')
  symlinkSync(real, cwd)
  const builds = await Promise.all([
    { entries: ['src/index.js'], mainFields: ['browser', 'main'] },
    { entries: [join(cwd, 'src', 'index.js')], mainFields: ['browser', 'main'] },
    { entries: ['src/index.js'], metro: true, platforms: ['ios', 'android'] },
  ].map((options) => buildBundle({ cwd, ...options })))
  for (const bundle of builds) {
    t.assert.deepStrictEqual([...bundle.entries], ['src/index.js'])
    t.assert.equal(importTarget(bundle, 'src/index.js', './local'), 'src/local.js')
    t.assert.equal(importTarget(bundle, 'src/index.js', 'dep'), `${PNPM_DEP}/browser.js`)
    t.assert.ok(bundle.sources.has(`${PNPM_SIB}/index.js`), 'dep\'s sib')
  }
}))

test('--metro carries the native surface of a workspace package linked into node_modules, by its real path', withTmp(async (t, tmp) => {
  // A workspace package linked into node_modules is reached by its real path, out of node_modules,
  // but is a dependency like any installed one, however the import reaches it: rn-lib by its own
  // name, rn-mapped as the name the app's react-native map sends `rn-impl` to (a bare key, which
  // Metro redirects; it takes a relative key's bare target as a path), rn-aliased by the name it's installed under,
  // linked-rel by a relative path, native by a relative path though it's installed under an alias.
  // other is linked nowhere, and the app's own native project is no dependency's.
  const files = {
    'package.json': { name: 'app', version: '1.0.0', 'react-native': { 'rn-impl': 'rn-mapped' } },
    'src/index.js': "require('rn-lib')\nrequire('rn-impl')\nrequire('rn-alias')\nrequire('../packages/linked-rel')\nrequire('../packages/native')\nrequire('../packages/other')\n",
    'ios/App.mm': '@implementation App @end\n',
    'packages/rn-lib/package.json': { name: 'rn-lib', version: '1.0.0', main: './index.js' },
    'packages/rn-lib/index.js': 'module.exports = 1\n',
    'packages/rn-lib/rn-lib.podspec': 'Pod::Spec.new\n',
    'packages/rn-lib/ios/RnLib.mm': '@implementation RnLib @end\n',
    'packages/other/package.json': { name: 'other', version: '1.0.0', main: './index.js' },
    'packages/other/index.js': 'module.exports = 2\n',
    'packages/other/ios/Other.mm': '@implementation Other @end\n',
  }
  for (const [dir, name] of [['rn-mapped', 'rn-mapped'], ['rn-aliased', 'rn-aliased'], ['linked-rel', 'linked-rel'], ['native', 'real-native']]) {
    files[`packages/${dir}/package.json`] = { name, version: '1.0.0', main: './index.js' }
    files[`packages/${dir}/index.js`] = 'module.exports = 3\n'
    files[`packages/${dir}/android/build.gradle`] = '// gradle\n'
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'node_modules'))
  for (const [link, dir] of [['rn-lib', 'rn-lib'], ['rn-mapped', 'rn-mapped'], ['rn-alias', 'rn-aliased'], ['linked-rel', 'linked-rel'], ['native-alias', 'native']]) {
    symlinkSync(join('..', 'packages', dir), join(tmp, 'node_modules', link))
  }
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/index.js'], metro: true, platforms: ['ios', 'android'] })
  t.assert.equal(importTarget(bundle, 'src/index.js', 'rn-lib'), 'packages/rn-lib/index.js')
  t.assert.equal(importTarget(bundle, 'src/index.js', 'rn-impl'), 'packages/rn-mapped/index.js')
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'packages/linked-rel/android/build.gradle',
    'packages/linked-rel/index.js',
    'packages/linked-rel/package.json',
    'packages/native/android/build.gradle',
    'packages/native/index.js',
    'packages/native/package.json',
    'packages/other/index.js',
    'packages/rn-aliased/android/build.gradle',
    'packages/rn-aliased/index.js',
    'packages/rn-aliased/package.json',
    'packages/rn-lib/index.js',
    'packages/rn-lib/ios/RnLib.mm',
    'packages/rn-lib/package.json',
    'packages/rn-lib/rn-lib.podspec',
    'packages/rn-mapped/android/build.gradle',
    'packages/rn-mapped/index.js',
    'packages/rn-mapped/package.json',
    'src/index.js',
  ])
  t.assert.equal(bundle.formats.get('packages/rn-lib/ios/RnLib.mm'), 'objcpp')
}))

test('--metro takes a linked react-native for core by its manifest, and the packages of a linked scope', withTmp(async (t, tmp) => {
  // react-native linked under an alias is core all the same: its whole native tree (React/), not just
  // ios/android. A scope linked whole (node_modules/@acme -> ../packages/acme) holds @acme/native.
  const files = {
    'package.json': { name: 'app', version: '1.0.0' },
    'src/index.js': "require('rn')\nrequire('@acme/native')\n",
    'packages/react-native/package.json': { name: 'react-native', version: '0.80.0', main: './index.js' },
    'packages/react-native/index.js': 'module.exports = 1\n',
    'packages/react-native/React/RCTBridge.h': '@interface RCTBridge @end\n',
    'packages/acme/native/package.json': { name: '@acme/native', version: '1.0.0', main: './index.js' },
    'packages/acme/native/index.js': 'module.exports = 2\n',
    'packages/acme/native/android/build.gradle': '// gradle\n',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'node_modules'))
  symlinkSync(join('..', 'packages', 'react-native'), join(tmp, 'node_modules', 'rn'))
  symlinkSync(join('..', 'packages', 'acme'), join(tmp, 'node_modules', '@acme'))
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/index.js'], metro: true, platforms: ['ios', 'android'] })
  const carried = new Set(bundle.sources.keys())
  t.assert.ok(carried.has('packages/react-native/React/RCTBridge.h'), 'react-native\'s whole native tree')
  t.assert.ok(carried.has('packages/acme/native/android/build.gradle'), '@acme/native\'s native surface')
}))

test('--metro takes a linked package from its linked root, below which its entry has a manifest of its own', withTmp(async (t, tmp) => {
  // rn-dist's main is dist/index.js, beside a named dist/package.json (a package published from its
  // build): the package linked is still rn-dist, whose native surface is at its root.
  const files = {
    'package.json': { name: 'app', version: '1.0.0' },
    'src/index.js': "require('rn-dist')\n",
    'packages/rn-dist/package.json': { name: 'rn-dist', version: '1.0.0', main: './dist/index.js' },
    'packages/rn-dist/dist/package.json': { name: 'rn-dist', version: '1.0.0', main: './index.js' },
    'packages/rn-dist/dist/index.js': 'module.exports = 1\n',
    'packages/rn-dist/android/build.gradle': '// gradle\n',
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name)), { recursive: true })
    writeFileSync(join(tmp, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(tmp, 'node_modules'))
  symlinkSync(join('..', 'packages', 'rn-dist'), join(tmp, 'node_modules', 'rn-dist'))
  const bundle = await buildBundle({ cwd: tmp, entries: ['src/index.js'], metro: true, platforms: ['android'] })
  t.assert.equal(importTarget(bundle, 'src/index.js', 'rn-dist'), 'packages/rn-dist/dist/index.js')
  t.assert.ok(bundle.sources.has('packages/rn-dist/android/build.gradle'), 'rn-dist\'s native surface, at its root')
}))

cliTest('CLI: bundle --mainFields / --metro warns of no unresolved import in a pnpm layout', withTmp(async (t, tmp) => {
  writePnpmLayout(tmp)
  const runs = [['--mainFields=browser,module,main', '--conditions=browser'], ['--metro', '--platforms=ios']]
  await Promise.all(runs.map(async (flags, i) => {
    const r = await runCli(['bundle', ...flags, `--output=out${i}.br`, 'src/index.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, `${flags}: ${r.stderr}`)
    t.assert.doesNotMatch(r.stderr, /unresolved/u, flags.join(' '))
  }))
}))

cliTest('--mainFields fails closed when a real reached file occupies the reserved empty-module path', withTmp(async (t, tmp) => {
  // A `false` browser redirect materialises a synthetic .stasis/empty-module.js; if the
  // project already has a real file there AND it is reached, the bundle must refuse rather
  // than clobber the real bytes with an empty module.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', browser: { leftpad: false } }))
  mkdirSync(join(tmp, '.stasis'), { recursive: true })
  writeFileSync(join(tmp, '.stasis', 'empty-module.js'), "module.exports = 'REAL'\n")
  writeFileSync(join(tmp, 'app.js'), "require('./.stasis/empty-module.js')\nrequire('leftpad')\n")
  const r = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'app.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /reserved empty-module path/)
}))

cliTest('--mainFields fails closed on a malformed package.json (does not resolve past it)', withTmp(async (t, tmp) => {
  // Node throws ERR_INVALID_PACKAGE_CONFIG on a malformed manifest; the field resolver
  // must fail closed too, not silently fall back to index.js (which would resolve where
  // real Node rejects).
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
  writeFileSync(join(tmp, 'app.js'), "require('broken')\n")
  mkdirSync(join(tmp, 'node_modules', 'broken'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'broken', 'package.json'), '{ not valid json')
  writeFileSync(join(tmp, 'node_modules', 'broken', 'index.js'), "module.exports = 'broken'\n")
  const r = await runCli(['bundle', '--mainFields=browser,main', '--output=out.br', 'app.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Invalid package\.json/)
  t.assert.ok(!existsSync(join(tmp, 'out.br')), 'no bundle written on a malformed manifest')
}))

// Regression: state.getImport used to `assert.ok(file)` on a missing edge,
// producing `code: 'ERR_ASSERTION'`. Plain Node throws `ERR_MODULE_NOT_FOUND`
// for the same failure. ESM dynamic-import callers commonly do
//   try { await import(x) } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e }
// and that guard would re-throw on the bundle's ERR_ASSERTION.
cliTest('CLI: bundle load surfaces ERR_MODULE_NOT_FOUND for dynamic import of a missing module', withTmp(async (t, tmp) => {
  cpSync(cjsFixture, tmp, { recursive: true })
  // Replace the entry with one that catches ERR_MODULE_NOT_FOUND specifically.
  const entry = join(tmp, 'src', 'entry.cjs')
  writeFileSync(entry,
    "(async () => {\n" +
    "  try { await import('not-installed') }\n" +
    "  catch (e) { console.log(JSON.stringify({ code: e.code })) }\n" +
    "})()\n",
  )

  const bundlePath = join(tmp, 'snap.br')
  // cjsFixture ships a stasis.lock.json, which attests the entry replaced: lock=ignore, so neither
  // `stasis bundle` nor `stasis run` holds it to it.
  const build = await runCli(['bundle', `--output=${bundlePath}`, 'src/entry.cjs'], { cwd: tmp, env: { ...cleanEnv, EXODUS_STASIS_LOCK: 'ignore' } })
  t.assert.equal(build.status, 0, `bundle stderr: ${build.stderr}`)

  // The fixture's stasis.config.json declares scope=full, which is now the CLI default
  // since ed41d6f flipped --full into the implicit default. No scope flag needed.
  const load = await runCli(
    ['run', '--lock=ignore', '--bundle=load', `--bundle-file=${bundlePath}`, 'src/entry.cjs'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  const printed = JSON.parse(load.stdout.trim())
  t.assert.equal(printed.code, 'ERR_MODULE_NOT_FOUND',
    `expected ERR_MODULE_NOT_FOUND, got ${printed.code} -- the previous ERR_ASSERTION re-threw out of common guards`)
}))

// --- Regression: JS bundle must fail closed on holes in the static ESM graph ---
//
// `stasis bundle file.mjs` where file.mjs is `export * from "@noble/ciphers/_arx.js"`
// and the dep can't be resolved used to warn on stderr but still exit 0 and write
// a bundle containing just file.mjs. A static ESM `import`/`export ... from` edge
// links before any user code runs, so nothing can catch the failure at load time:
// the bundle was guaranteed broken. require()/dynamic import() edges stay
// warn-only -- those failures are catchable at runtime (see the test above).

const jsProject = (tmp, files, pkg = { name: 'fail-closed', version: '0.0.0', type: 'module' }) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify(pkg))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  for (const [name, content] of Object.entries(files)) writeFileSync(join(tmp, name), content)
}

cliTest('CLI: bundle (JS) fails closed when an export-from edge cannot be resolved', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'file.mjs': 'export * from "@noble/ciphers/_arx.js"\n' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'file.mjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'must exit non-zero on an unresolved static export-from')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /unresolved export-from @noble\/ciphers\/_arx\.js from .*file\.mjs \(MODULE_NOT_FOUND\)/)
  t.assert.ok(!existsSync(outPath), 'output file must not be written when bundling fails')
}))

cliTest('CLI: bundle (JS) fails closed when a static import edge cannot be resolved', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'entry.mjs': "import './missing.mjs'\n" })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.mjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'must exit non-zero on an unresolved static import')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /unresolved import \.\/missing\.mjs from .*entry\.mjs/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle (JS) fails closed when a statically-imported module file does not parse', withTmp(async (t, tmp) => {
  // broken.mjs resolves fine (the file exists), but oxc can't parse it -- its
  // static edges are unknown, so the graph may have holes we can't enumerate.
  // oxc recovers from syntax errors instead of throwing, so this used to be
  // COMPLETELY silent (no warning at all, unlike the unresolved-edge case).
  jsProject(tmp, {
    'entry.mjs': "import './broken.mjs'\n",
    'broken.mjs': 'export const x = {\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.mjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'must exit non-zero when a statically-linked module file fails to parse')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /parse error in .*broken\.mjs/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle (JS) fails closed on a CJS file with a parse error oxc recovers from (import.meta in CJS)', withTmp(async (t, tmp) => {
  // oxc reports `import.meta` in CJS as an error and recovers an AST holding the require() calls --
  // a partial graph, never one to record: the bundle fails, naming the file.
  jsProject(tmp, {
    'entry.cjs': "require('./guard.cjs')\n",
    'guard.cjs': "const dir = import.meta.dirname\nmodule.exports = require('./extra.cjs')\n",
    'extra.cjs': 'module.exports = 1\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.cjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /parse error in .*guard\.cjs/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle (JS) fails closed on a parse error in a file reached only lazily (a require in a getter)', withTmp(async (t, tmp) => {
  // As react-native/index.js reaches each component through a getter's require(): the file is linked
  // at no load, but its edges are as unknown as an eager one's, so the bundle fails all the same.
  jsProject(tmp, {
    'index.js': "module.exports = { get View() { return require('./View.js') } }\n",
    'View.js': "import ViewNativeComponent from './ViewNativeComponent.js'\ncomponent View(ref, ...props) { return ViewNativeComponent }\nexport default View\n",
    'ViewNativeComponent.js': 'export default 1\n',
  }, { name: 'lazy', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--flow', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /parse error in View\.js/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle (JS) takes a top-level return in CJS as clean, as Node\'s module wrapper does', withTmp(async (t, tmp) => {
  // oxc parses CJS as `commonjs`, which accepts a top-level `return` (and `new.target`) like
  // Node's wrapper: no parse-error warning, every require() edge walked, and the bundle loads.
  // guard.js sits in a typeless package (re-parsed as `commonjs` after detection); early.cjs is
  // CJS by its extension.
  jsProject(tmp, {
    'entry.js': "require('./guard.js')\nrequire('./early.cjs')\nconsole.log('ok')\n",
    'guard.js': "if (!process.env.NEVER) return\nmodule.exports = require('./extra.js')\n",
    'early.cjs': "if (new.target === undefined) return\nrequire('./extra.js')\n",
    'extra.js': 'module.exports = 1\n',
  }, { name: 'cjs-return', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['early.cjs', 'entry.js', 'extra.js', 'guard.js'])
  t.assert.equal(decoded.formats['guard.js'], 'commonjs')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${outPath}`, 'entry.js'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'ok\n')
}))

cliTest('CLI: bundle (JS) tolerates a missing static import behind a dynamic import() boundary', withTmp(async (t, tmp) => {
  // The optional-adapter pattern: a statically-broken subtree entered via
  // `await import()` surfaces as the dynamic import's rejection -- catchable,
  // and plain node takes the fallback branch. Only static-ESM-only paths from
  // an entry are uncatchable; this one must warn and keep bundling.
  jsProject(tmp, {
    'entry.mjs': "let impl\ntry { impl = await import('./optional.mjs') } catch { impl = { name: 'fallback' } }\nconsole.log(impl.name)\n",
    'optional.mjs': "import 'not-installed-pkg'\nexport const name = 'optional'\n",
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.mjs'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /unresolved import\(s\); they will fall through at load time/)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['entry.mjs', 'optional.mjs'])
}))

cliTest('CLI: bundle (JS) fails closed when an edge resolves to a file a source bundle cannot carry', withTmp(async (t, tmp) => {
  // require('./tool') of an extensionless file works in plain node, but scan
  // records the edge without ever bundling the target (not a RESOLVABLE ext).
  // This used to exit 0 with NO warning at all -- the import map pointed at a
  // file with no source behind it, dead at load via state.getFile's assert.
  jsProject(tmp, {
    'entry.cjs': "require('./tool')\n",
    'tool': 'console.log("tool")\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.cjs'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'must exit non-zero on an edge the bundle cannot carry')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /\.\/tool from .*entry\.cjs resolves to .*tool, which a source bundle can't carry/)
  t.assert.ok(!existsSync(outPath))
}))

// --- JSX in .js source (`--jsx`) ------------------------------------------------------
//
// oxc, like tsc, only auto-enables JSX for .jsx/.tsx by extension, so JSX in a .js file (the
// React Native convention) is an "Unexpected token" parse error -- fatal for an ESM file whose
// static edges can't be enumerated from the partial parse. `--jsx` opts the .js/.cjs/.mjs family
// into JSX parsing so the scanner can walk past the JSX to the import graph.

cliTest('CLI: bundle (JS) fails closed on JSX in a .js file without --jsx', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'entry.js': "import { greet } from './greet.js'\nexport const App = () => <Text>{greet}</Text>\n", 'greet.js': "export const greet = 'hi'\n" })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0, 'JSX in a .js file must fail closed by default (parser rejects it)')
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /parse error in .*entry\.js/)
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle --jsx parses JSX in a .js file and walks its import graph', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'entry.js': "import { greet } from './greet.js'\nexport const App = () => <Text>{greet}</Text>\n", 'greet.js': "export const greet = 'hi'\n" })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--jsx', `--output=${outPath}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  // The JSX file parsed cleanly and the edge behind it was followed.
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['entry.js', 'greet.js'],
    'the import edge past the JSX must be discovered and bundled')
  // JSX source is stored verbatim (untransformed) -- `stasis build --loader=.js:jsx` transforms it later.
  t.assert.match(decoded.sources['.'].files['entry.js'], /<Text>\{greet\}<\/Text>/u)
}))

cliTest('CLI: bundle --metro bundles a React Native JSX-in-.js entry, as --jsx does (the reported scenario)', withTmp(async (t, tmp) => {
  // Modern RN source is ESM with JSX in .js files, a parse error without --jsx ("JS bundle would be
  // broken at load time"). --metro turns --jsx on, as Metro's Babel parses JSX in every file.
  jsProject(tmp, {
    'index.js': "import { Component } from './Component.js'\nexport const App = () => <Component />\n",
    'Component.js': "export const Component = () => <View>hi</View>\n",
  })
  const outPath = join(tmp, 'out.br')
  const noJsx = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noJsx.status, 0, 'without --jsx or --metro, JSX-in-.js must fail closed')
  t.assert.match(noJsx.stderr, /JS bundle would be broken at load time/)

  for (const flags of [[], ['--jsx']]) {
    // eslint-disable-next-line no-await-in-loop -- both write outPath
    const r = await runCli(['bundle', '--metro', '--platforms=ios,android', ...flags, `--output=${outPath}`, 'index.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
    t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['Component.js', 'index.js'],
      'the whole JSX chain must be walked on every platform')
  }
}))

cliTest('CLI: bundle --jsx handles a typeless package (RN convention: no "type"), still detecting ESM', withTmp(async (t, tmp) => {
  // A React Native app's package.json usually has NO "type" field, so its .js files hit oxc's
  // `unambiguous` sourceType (declared === null) -- the primary --jsx path. It must parse the JSX
  // *and* keep detecting the ESM syntax, or the file lands in the wrong module format. (The other
  // --jsx tests all use "type": "module", exercising only the `module` sourceType branch.)
  jsProject(tmp, {
    'index.js': "import { Component } from './Component.js'\nexport const App = () => <Component />\n",
    'Component.js': "export const Component = () => <View>hi</View>\n",
  }, { name: 'rn-typeless', version: '0.0.0' }) // deliberately no "type" -> typeless package
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--jsx', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['Component.js', 'index.js'],
    'the whole JSX chain must be walked in a typeless package')
  // ESM syntax must still be detected under lang:jsx -> module format, not commonjs (a format a
  // --metro bundle doesn't record, so checked here without it).
  t.assert.equal(decoded.formats['index.js'], 'module', 'import/export syntax must resolve to module even with JSX enabled')
}))

cliTest('CLI: bundle --jsx parses JSX in a CommonJS .js file cleanly, which fails without it', withTmp(async (t, tmp) => {
  // JSX in a CJS file is a parse error without --jsx, recovered or not: the bundle fails. With --jsx
  // the file parses cleanly and the graph is walked. (Typeless package so `require`/`module.exports`
  // keeps the file CommonJS.)
  jsProject(tmp, {
    'index.js': "const { Row } = require('./Row.js')\nmodule.exports = () => <Row>hi</Row>\n",
    'Row.js': "exports.Row = () => null\n",
  }, { name: 'rn-cjs', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')

  const noJsx = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noJsx.status, 0, 'without --jsx the CJS JSX is a parse error, which fails the bundle')
  t.assert.match(noJsx.stderr, /parse error in index\.js/)

  const r = await runCli(['bundle', '--jsx', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/, '--jsx must parse the CJS JSX cleanly (no salvaged-parse warning)')
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files).toSorted(), ['Row.js', 'index.js'])
  t.assert.equal(decoded.formats['index.js'], 'commonjs', 'the require/module.exports file stays CommonJS')
}))

cliTest('CLI: bundle --jsx does not enable JSX for .ts files (its <T> generics collide with JSX)', withTmp(async (t, tmp) => {
  // TypeScript reserves JSX for .tsx; a .ts file uses `<T>` for generics, so --jsx deliberately
  // leaves the .ts family JSX-free. A plain generic .ts still parses; JSX in a .ts still fails.
  jsProject(tmp, {
    'ok.ts': 'export function id<T>(x: T): T {\n  return x\n}\nexport const two = id(2)\n',
    'bad.ts': 'export const App = () => <Text>hi</Text>\n',
  })
  const okOut = join(tmp, 'ok.br')
  const ok = await runCli(['bundle', '--jsx', `--output=${okOut}`, 'ok.ts'], { cwd: tmp })
  t.assert.equal(ok.status, 0, `a generic .ts must still parse under --jsx; stderr: ${ok.stderr}`)

  const badOut = join(tmp, 'bad.br')
  const bad = await runCli(['bundle', '--jsx', `--output=${badOut}`, 'bad.ts'], { cwd: tmp })
  t.assert.notEqual(bad.status, 0, 'JSX in a .ts file must still fail closed even with --jsx')
  t.assert.match(bad.stderr, /JS bundle would be broken at load time/)
  t.assert.ok(!existsSync(badOut))
}))

cliTest('CLI: bundle --jsx is rejected for non-JS entries', async (t) => {
  const r = await runCli(['bundle', '--jsx', 'a.sol'])
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /--jsx is only valid for JS bundles/)
})

test('buildBundle threads jsx through to the scanner (programmatic API)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'jsx-prog', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'entry.js'), "import { x } from './x.js'\nexport const App = () => <A>{x}</A>\n")
  writeFileSync(join(tmp, 'x.js'), 'export const x = 1\n')
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['entry.js'] }),
    /JS bundle would be broken at load time/,
    'default (no jsx) must fail closed on JSX-in-.js',
  )
  const bundle = await buildBundle({ cwd: tmp, entries: ['entry.js'], jsx: true })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['entry.js', 'x.js'])
}))

// --- .jsx/.tsx parsed by extension, no --jsx -----------------------------------------------
//
// oxc parses .jsx/.tsx as JSX/TSX from the filename alone, so they need no flag: a .jsx/.tsx entry,
// or a React Native dependency whose entry is a .tsx/.jsx source file (react-native-safe-area-context
// ships src/index.tsx), is scanned, bundled, and (extensionless) probed by the --metro resolver.
// --jsx stays only for the .js family, whose extension can't tell. These use the BUILT-IN field
// resolver (no metro-resolver install needed); metro-resolver.test.js covers the same behaviour
// through the project's real metro-resolver.

const writeTsxDep = (tmp, tsx) => {
  const dep = join(tmp, 'node_modules', 'tsx-dep', 'src')
  mkdirSync(dep, { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'tsx-dep', 'package.json'),
    JSON.stringify({ name: 'tsx-dep', version: '1.0.0', 'react-native': './src/index.tsx', main: './src/index.tsx' }))
  writeFileSync(join(dep, 'index.tsx'), tsx)
}

cliTest('CLI: bundle --metro carries a .tsx dependency without --jsx', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { SafeArea } from 'tsx-dep'\nexport const App = SafeArea\n" })
  writeTsxDep(tmp, "import { inset } from './inset'\nexport const SafeArea = (): unknown => <View>{inset}</View>\n")
  writeFileSync(join(tmp, 'node_modules', 'tsx-dep', 'src', 'inset.ts'), 'export const inset: number = 0\n')
  const outPath = join(tmp, 'out.br')

  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'node_modules/tsx-dep/src/index.tsx', 'node_modules/tsx-dep/src/inset.ts'],
    'the .tsx dependency must be parsed past its JSX and carried')
  // Stored verbatim (untransformed), as code Metro builds: generic.
  t.assert.match(bundle.sources.get('node_modules/tsx-dep/src/index.tsx'), /<View>\{inset\}<\/View>/u)
  t.assert.equal(bundle.formats.get('node_modules/tsx-dep/src/index.tsx'), 'generic-typescript')
}))

cliTest('CLI: bundle --metro names an un-carryable target by project-relative paths', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import addon from './addon.node'\nexport const App = addon\n", 'addon.node': 'binary' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /JS bundle would be broken at load time/)
  t.assert.match(r.stderr, /\.\/addon\.node from index\.js resolves to addon\.node, which a source bundle can't carry/)
  // The absolute project path must not leak into the message (the stack trace names stasis' own
  // source, but the scan-issue paths themselves must be project-relative).
  t.assert.doesNotMatch(r.stderr, new RegExp(tmp.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'), 'scan-issue paths must be project-relative, not absolute')
  t.assert.ok(!existsSync(outPath))
}))

cliTest('CLI: bundle --metro probes .tsx for an extensionless import without --jsx (sourceExts)', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import { W } from './Widget'\nexport const App = W\n",
    'Widget.tsx': 'export const W = (): unknown => <b>x</b>\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['Widget.tsx', 'index.js'],
    'the extensionless import must resolve to Widget.tsx and carry it')
}))

cliTest('CLI: bundle --metro probes in Metro\'s order: .js before .jsx, .jsx before .json', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "import a from './a'\nimport b from './b'\nexport const App = [a, b]\n",
    'a.js': 'export default 1\n',
    'a.jsx': 'export default <i />\n',
    'b.jsx': 'export default <i />\n',
    'b.json': '{}\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['a.js', 'b.jsx', 'index.js'])
}))

cliTest('CLI: bundle (plain, no --metro) carries explicit .tsx AND .jsx imports via the Node resolver without --jsx', withTmp(async (t, tmp) => {
  // Exercises the DEFAULT (Node-resolver) scan branch, not the --metro custom resolver: an explicit
  // `import './x.tsx'` / `import './y.jsx'` resolves to the exact file, parsed past its JSX.
  jsProject(tmp, {
    'index.js': "import { t } from './widget.tsx'\nimport { j } from './legacy.jsx'\nexport const App = [t, j]\n",
    'widget.tsx': "import { a } from './a.js'\nexport const t = (): unknown => <View>{a}</View>\n",
    'legacy.jsx': "import { b } from './b.js'\nexport const j = () => <View>{b}</View>\n",
    'a.js': 'export const a = 1\n',
    'b.js': 'export const b = 2\n',
  })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['a.js', 'b.js', 'index.js', 'legacy.jsx', 'widget.tsx'],
    'both the .tsx and .jsx dependency, and the edges behind their JSX, must be carried')
}))

cliTest('CLI: bundle takes .jsx and .tsx entries without --jsx', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'App.jsx': "import { Row } from './Row.tsx'\nexport const App = () => <Row />\n",
    'Row.tsx': "import { gap } from './gap.ts'\nexport const Row = (): unknown => <View style={{ gap }} />\n",
    'gap.ts': 'export const gap: number = 4\n',
  })
  const outPath = join(tmp, 'out.br')
  for (const [entry, files] of [['App.jsx', ['App.jsx', 'Row.tsx', 'gap.ts']], ['Row.tsx', ['Row.tsx', 'gap.ts']]]) {
    // eslint-disable-next-line no-await-in-loop -- both write outPath
    const r = await runCli(['bundle', `--output=${outPath}`, entry], { cwd: tmp })
    t.assert.equal(r.status, 0, `${entry} stderr: ${r.stderr}`)
    t.assert.doesNotMatch(r.stderr, /parse error/)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), files)
  }
}))

cliTest('CLI: bundle still needs --jsx for JSX in a .js file a .jsx file imports', withTmp(async (t, tmp) => {
  // .jsx parses by extension; that never carries over to the .js it imports, whose name can't tell.
  jsProject(tmp, {
    'App.jsx': "import { Row } from './Row.js'\nexport const App = () => <Row />\n",
    'Row.js': "import { gap } from './gap.js'\nexport const Row = () => <View style={{ gap }} />\n",
    'gap.js': 'export const gap = 4\n',
  })
  const outPath = join(tmp, 'out.br')
  const noJsx = await runCli(['bundle', `--output=${outPath}`, 'App.jsx'], { cwd: tmp })
  t.assert.notEqual(noJsx.status, 0, 'JSX in a .js file must fail closed without --jsx')
  t.assert.match(noJsx.stderr, /JS bundle would be broken at load time/)
  t.assert.match(noJsx.stderr, /parse error in Row\.js/)
  t.assert.doesNotMatch(noJsx.stderr, /parse error in App\.jsx/)
  t.assert.ok(!existsSync(outPath))

  const r = await runCli(['bundle', '--jsx', `--output=${outPath}`, 'App.jsx'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['App.jsx', 'Row.js', 'gap.js'])
}))

cliTest('CLI: bundle --flow strips Flow types from a .jsx dependency and walks its graph', withTmp(async (t, tmp) => {
  // .jsx is JS + JSX and can carry Flow types (like .js); --flow must strip them so the scanner
  // parses past to the import graph, while .tsx (TypeScript) is left to oxc. Without --flow the
  // Flow-typed .jsx fails closed; the on-disk source is stored verbatim (only the parse input is
  // rewritten).
  jsProject(tmp, {
    'index.js': "import { C } from './comp.jsx'\nexport const App = C\n",
    'comp.jsx': "import { dep } from './dep.js'\nexport const C = (x: number): mixed => <View>{dep}{x}</View>\n",
    'dep.js': 'export const dep = 1\n',
  })
  const outPath = join(tmp, 'out.br')

  const noFlow = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noFlow.status, 0, 'a Flow-typed .jsx must fail closed without --flow')
  t.assert.match(noFlow.stderr, /JS bundle would be broken at load time/)

  const r = await runCli(['bundle', '--flow', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['comp.jsx', 'dep.js', 'index.js'],
    'stripping Flow from the .jsx must reveal its edge to dep.js')
  // Stored bytes are pristine: the Flow annotation survives in the bundle (only parsing saw it stripped).
  t.assert.match(bundle.sources.get('comp.jsx'), /x: number/u)
}))

test('buildBundle --metro strips Flow types and parses JSX in .js, with neither flow nor jsx given, in a file marked @flow or not', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': "// @flow\nimport { View } from './view.js'\nimport prompt from './prompt.js'\nexport const App = (x: number): mixed => <View>{x}{prompt}</View>\n",
    'view.js': 'export const View = () => <div />\n',
    // react-native-prompt-android 1.0's index.ios.js: Flow types, no pragma.
    'prompt.js': "import { tag } from './tag.js'\nexport default function prompt(\n    title: ?string,\n    callbackOrButtons?: ?((text: string) => void) | Object,\n): void { tag(title) }\n",
    'tag.js': 'export const tag = (x) => x\n',
  })
  const bundle = await buildBundle({ cwd: tmp, metro: true, platforms: ['ios', 'android'], entries: ['index.js'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'prompt.js', 'tag.js', 'view.js'])
  // Not under --metro: a parse error.
  await t.assert.rejects(() => buildBundle({ cwd: tmp, jsx: true, entries: ['prompt.js'] }), /JS bundle would be broken at load time/u)
}))

// --- --resources: carry reached assets instead of failing "can't carry" ---------------------
//
// Not every import graph is loadable in JS: an RN entry may `import logo from './logo.png'`, and
// Metro consumes such assets. Without --resources a reached non-code file is fatal ("a source
// bundle can't carry"). --resources=<ext|name> carries the allowlisted files as resources
// (resource for UTF-8, resource:base64 for binary) with their edges recorded.

// A binary PNG (0x89 high byte -> not UTF-8) plus a UTF-8 SVG, both imported by the entry.
const writeAssets = (tmp) => {
  writeFileSync(join(tmp, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  writeFileSync(join(tmp, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n')
}

test('buildBundle takes --resources, else stasis.config.json\'s resources, through a State or the field resolver', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nimport icon from './icon.svg'\nexport const assets = [logo, icon]\n" })
  writeAssets(tmp)
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png', 'svg'] }))
  await Promise.all([{}, { mainFields: ['main'] }, { metro: true, platforms: ['ios', 'android'] }].map(async (options) => {
    const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'index.js', 'logo.png'])
    t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
    // --resources overrides the config's allowlist rather than adding to it, an empty one too.
    await t.assert.rejects(
      () => buildBundle({ cwd: tmp, entries: ['index.js'], resources: ['svg'], ...options }),
      /\.\/logo\.png from index\.js resolves to logo\.png, which a source bundle can't carry/,
    )
    await t.assert.rejects(
      () => buildBundle({ cwd: tmp, entries: ['index.js'], resources: [], ...options }),
      /\.\/icon\.svg from index\.js resolves to icon\.svg, which a source bundle can't carry/,
    )
  }))
  // The config's allowlist is checked as --resources is.
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['js'] }))
  for (const options of [{}, { mainFields: ['main'] }]) {
    // eslint-disable-next-line no-await-in-loop -- each reads the same stasis.config.json
    await t.assert.rejects(
      () => buildBundle({ cwd: tmp, entries: ['index.js'], ...options }),
      /^Error: stasis\.config\.json: resources entry 'js' is a code extension/,
      JSON.stringify(options),
    )
  }
  writeFileSync(join(tmp, 'stasis.config.json'), '{"resources":')
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'] }), /^Error: buildBundle: stasis\.config\.json is not valid JSON$/)
}))

test('buildBundle through a State takes the resources of the stasis.config.json at its root, as stasis run does', withTmp(async (t, tmp) => {
  jsProject(tmp, {})
  mkdirSync(join(tmp, 'src'))
  writeFileSync(join(tmp, 'src', 'index.js'), "import logo from './logo.png'\nexport const app = logo\n")
  writeFileSync(join(tmp, 'src', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png'] }))
  const bundle = await buildBundle({ cwd: join(tmp, 'src'), entries: ['index.js'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/index.js', 'src/logo.png'])
  t.assert.equal(bundle.formats.get('src/logo.png'), 'resource:base64')
  // --mainFields reads the cwd's, which has none.
  await t.assert.rejects(() => buildBundle({ cwd: join(tmp, 'src'), entries: ['index.js'], mainFields: ['main'] }), /which a source bundle can't carry/)
}))

// --- --babel: the aliases of the project's babel-plugin-module-resolver ---------------------
//
// A React Native project often aliases imports in its babel.config.js (module-resolver), which
// Metro runs before it resolves: `#local/abc` reaches src/abc.js only through that rewrite.

// The project, with the workspace's @babel/core and babel-plugin-module-resolver (v3) installed
// where --babel resolves them from, src/abc.js and src/ios/abc.js, and `config` as its
// babel.config.js: by default, aliasing `#local` to ./src/ios on iOS and ./src elsewhere (by
// Metro's caller).
const babelAliasProject = (tmp, {
  config = `module.exports = (api) => {
  const platform = api.caller((caller) => caller && caller.platform)
  return { plugins: [['module-resolver', { alias: { '#local': platform === 'ios' ? './src/ios' : './src' } }]] }
}
`,
  index = "import x from '#local/abc'\nexport default x\n",
} = {}) => {
  jsProject(tmp, { 'index.js': index, 'babel.config.js': config }, { name: 'babel-alias', version: '0.0.0' })
  mkdirSync(join(tmp, 'src', 'ios'), { recursive: true })
  writeFileSync(join(tmp, 'src', 'abc.js'), 'export default 1\n')
  writeFileSync(join(tmp, 'src', 'ios', 'abc.js'), 'export default 2\n')
  symlinkSync(join(here, '..', 'node_modules'), join(tmp, 'node_modules'), 'dir')
}

test('buildBundle --metro --babel resolves the Babel config\'s module-resolver aliases per platform, keyed as written', withTmp(async (t, tmp) => {
  babelAliasProject(tmp)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] }
  await t.assert.rejects(() => buildBundle(options), /unresolved import #local\/abc from index\.js/)
  const bundle = await buildBundle({ ...options, babel: true })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['babel.config.js', 'index.js', 'src/abc.js', 'src/ios/abc.js'])
  const edges = [...bundle.imports.values()].map((m) => m.get('index.js')).find(Boolean)
  t.assert.deepStrictEqual(Object.fromEntries(edges.get('#local/abc')), { android: 'src/abc.js', ios: 'src/ios/abc.js' })
}))

test('buildBundle --metro --babel takes every module-resolver instance, in order, one passed as a value too', withTmp(async (t, tmp) => {
  // Both alias `#local`: the first that maps a path wins, as the plugin leaves a path it wrote alone.
  babelAliasProject(tmp, {
    config: `module.exports = {
  plugins: [
    [require('babel-plugin-module-resolver'), { alias: { '#local': './src' } }],
    ['module-resolver', { alias: { '#local': './src/ios', '#other': './src/ios' } }, 'second'],
  ],
}
`,
    index: "import a from '#local/abc'\nimport b from '#other/abc'\nexport default [a, b]\n",
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babel: true })
  const edges = [...bundle.imports.values()].map((m) => m.get('index.js')).find(Boolean)
  t.assert.equal(edges.get('#local/abc'), 'src/abc.js')
  t.assert.equal(edges.get('#other/abc'), 'src/ios/abc.js')
}))

test('buildBundle --babel is only valid with --metro, and needs a babel.config.*', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': 'export default 1\n' })
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], babel: true }), /^Error: buildBundle: --babel is only valid with --metro$/)
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babel: true }),
    /^Error: stasis bundle: --babel found no babel\.config\.\(js\|cjs\|mjs\|json\) in /,
  )
}))

cliTest('CLI: bundle --metro --babel resolves through the Babel config\'s aliases; --babel needs --metro', withTmp(async (t, tmp) => {
  babelAliasProject(tmp)
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--babel', '--platforms=ios', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['babel.config.js', 'index.js', 'src/ios/abc.js'])
  const refused = await runCli(['bundle', '--babel', '--mainFields=main', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(refused.status, 0)
  t.assert.match(refused.stderr, /--babel is only valid with --metro/)
}))

test('buildBundle --metro carries the project\'s Metro and React Native configs, and with --babel(-aliases) its Babel config', withTmp(async (t, tmp) => {
  // The Metro plugin's run loads them (Metro its config, the RN CLI its own, Metro's transformer the
  // Babel one), though nothing the app imports reaches them: --metro carries them too, as Node loads
  // them, attributed to `bundle:metro:build`, as the bundler's, not to `bundle:metro` with the source it bundles.
  jsProject(tmp, {
    'index.js': 'export default 1\n',
    'metro.config.js': 'module.exports = {}\n',
    'react-native.config.js': 'export default {}\n',
    'babel.config.js': "module.exports = { presets: ['module:@react-native/babel-preset'] }\n",
    'aliases.json': '{}',
  }, { name: 'app', version: '0.0.0' })
  // Only those names: not the `.config/metro.*` metro-config also searches, hidden.
  mkdirSync(join(tmp, '.config'))
  writeFileSync(join(tmp, '.config', 'metro.js'), 'module.exports = {}\n')
  const metro = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'] }
  const configs = ['metro.config.js', 'react-native.config.js']

  const bundle = await buildBundle(metro)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...configs, 'index.js'].toSorted(), 'no Babel config without --babel(-aliases)')
  t.assert.equal(bundle.formats.get('metro.config.js'), 'commonjs')
  // A typeless package's .js is what Node detects from its syntax.
  t.assert.equal(bundle.formats.get('react-native.config.js'), 'module')
  t.assert.equal(bundle.formats.get('index.js'), 'generic-javascript', 'the app code Metro builds is generic')
  t.assert.deepStrictEqual({ ...bundle.reason }, { 'bundle:metro:build': configs, 'bundle:metro': ['index.js'] })

  const aliased = await buildBundle({ ...metro, babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...aliased.sources.keys()].toSorted(), [...configs, 'babel.config.js', 'index.js'].toSorted())
  t.assert.equal(aliased.formats.get('babel.config.js'), 'commonjs')
  t.assert.ok(!aliased.sources.has('aliases.json'), 'the aliases file itself is still not carried')

  // A `"type": "module"` project's .js config is an ES module, as Node loads it.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  t.assert.equal((await buildBundle(metro)).formats.get('metro.config.js'), 'module')

  // Not without --metro.
  const plain = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'] })
  t.assert.deepStrictEqual([...plain.sources.keys()], ['index.js'])
}))

test('buildBundle --metro traces its configs as Node runs them, with all they import, as the bundler\'s', withTmp(async (t, tmp) => {
  // Node runs each config (Metro's loader, the RN CLI's, Babel's) and what it imports, as the Metro
  // plugin's run captures it: --metro bundles each as a Node entry, Node's resolution, formats and edges.
  const write = (rel, content) => {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    writeFileSync(join(tmp, rel), typeof content === 'string' ? content : JSON.stringify(content))
  }
  jsProject(tmp, {
    'index.js': "import shared from './shared.js'\nexport default shared\n",
    'shared.js': "module.exports = require('dual')\n",
    'metro.config.js': "const { getDefaultConfig } = require('@react-native/metro-config')\nmodule.exports = { ...getDefaultConfig(__dirname), shared: require('./shared.js') }\n",
    'react-native.config.js': "import project from './rn/project.js'\nexport default { project }\n",
    'babel.config.js': "module.exports = require('./babel/base.json')\n",
    'aliases.json': '{}',
  }, { name: 'app', version: '0.0.0' })
  write('rn/project.js', 'export default {}\n')
  write('babel/base.json', { presets: [] })
  // A package Metro resolves through `react-native`, Node through `node`.
  write('node_modules/dual/package.json', { name: 'dual', version: '1.0.0', exports: { 'react-native': './rn.js', 'node': './node.js', 'default': './rn.js' } })
  write('node_modules/dual/node.js', "module.exports = 'node'\n")
  write('node_modules/dual/rn.js', "module.exports = 'rn'\n")
  // The Metro config's package, with an ios/ dir: Node runs it, Metro bundles none of it, so no native walk.
  write('node_modules/@react-native/metro-config/package.json', { name: '@react-native/metro-config', version: '0.80.0', main: 'dist/index.js' })
  write('node_modules/@react-native/metro-config/dist/index.js', "const path = require('node:path')\nexports.getDefaultConfig = (dir) => ({ projectRoot: path.resolve(dir) })\n")
  write('node_modules/@react-native/metro-config/ios/Tool.m', '// native\n')

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' })
  const bundler = [
    'babel.config.js', 'babel/base.json', 'metro.config.js', 'node_modules/@react-native/metro-config/dist/index.js',
    'node_modules/dual/node.js', 'react-native.config.js', 'rn/project.js', 'shared.js',
  ]
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...bundler, 'index.js', 'node_modules/dual/rn.js'].toSorted())
  // What the configs reach is the bundler's; a file the app imports too is both.
  const reason = Object.fromEntries(Object.entries(bundle.reason).map(([consumer, files]) => [consumer, files.toSorted()]))
  t.assert.deepStrictEqual(reason, { 'bundle:metro:build': bundler, 'bundle:metro': ['index.js', 'node_modules/dual/rn.js', 'shared.js'] })
  // Each file the configs reach in the format Node loads it in, one the app imports too as well.
  t.assert.deepStrictEqual(Object.fromEntries(bundler.map((rel) => [rel, bundle.formats.get(rel)])), {
    'babel.config.js': 'commonjs',
    'babel/base.json': 'json',
    'metro.config.js': 'commonjs',
    'node_modules/@react-native/metro-config/dist/index.js': 'commonjs',
    'node_modules/dual/node.js': 'commonjs',
    'react-native.config.js': 'module',
    'rn/project.js': 'module',
    'shared.js': 'commonjs',
  })
  t.assert.equal(bundle.formats.get('node_modules/dual/rn.js'), 'generic-javascript', 'what only Metro bundles is generic')
  // Node's edges under the conditions Node resolves each with, as the Metro plugin's run records them:
  // a require()'s, an import's. Metro's `dual` from shared.js, which Node resolves apart, under Metro's own key.
  const required = bundle.imports.get('require, node, node-addons, module-sync')
  const imported = bundle.imports.get('node, import, module-sync, node-addons')
  t.assert.deepStrictEqual(Object.fromEntries(required.get('metro.config.js')), { '@react-native/metro-config': 'node_modules/@react-native/metro-config/dist/index.js', './shared.js': 'shared.js' })
  t.assert.deepStrictEqual(Object.fromEntries(imported.get('react-native.config.js')), { './rn/project.js': 'rn/project.js' })
  t.assert.deepStrictEqual(Object.fromEntries(required.get('babel.config.js')), { './babel/base.json': 'babel/base.json' })
  t.assert.deepStrictEqual(Object.fromEntries(required.get('shared.js')), { dual: 'node_modules/dual/node.js' })
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('react-native (mainFields: react-native, browser, main)').get('shared.js')), { dual: 'node_modules/dual/rn.js' })
  t.assert.deepStrictEqual([...bundle.imports.get('*').keys()], ['index.js'], 'none of Node\'s under \'*\', nor what Node resolves apart')
  t.assert.ok(![...bundle.sources.keys()].some((rel) => rel.endsWith('.m')), 'no native walk of a package only a config runs')
}))

test('buildBundle --metro parses no file the toolchain names by require.resolve() as Node code: Metro bundles those, Flow and all', withTmp(async (t, tmp) => {
  // React Native's Metro config require.resolve's InitializeCore for Metro to run first, and js-polyfills its polyfills
  // for Metro to prepend: Flow, which Metro's Babel strips and Node can't parse.
  jsProject(tmp, {
    'index.js': 'export default 1\n',
    'metro.config.js': "const { getDefaultConfig } = require('@react-native/metro-config')\nmodule.exports = getDefaultConfig(__dirname)\n",
    'aliases.json': '{}',
  }, { name: 'app', version: '0.0.0' })
  const INITIALIZE_CORE = 'node_modules/react-native/Libraries/Core/InitializeCore.js'
  const SET_UP_TIMERS = 'node_modules/react-native/Libraries/Core/setUpTimers.js'
  const METRO_CONFIG = 'node_modules/@react-native/metro-config/dist/index.js'
  writeTree(tmp, {
    'node_modules/@react-native/metro-config/package.json': { name: '@react-native/metro-config', version: '0.82.0', main: 'dist/index.js' },
    [METRO_CONFIG]: [
      "const polyfills = require('@react-native/js-polyfills')",
      "exports.getDefaultConfig = () => ({ serializer: { getModulesRunBeforeMainModule: () => [require.resolve('react-native/Libraries/Core/InitializeCore')], getPolyfills: polyfills } })",
      '',
    ].join('\n'),
    'node_modules/@react-native/js-polyfills/package.json': { name: '@react-native/js-polyfills', version: '0.82.0' },
    'node_modules/@react-native/js-polyfills/index.js': "module.exports = () => [require.resolve('./error-guard.js')]\n",
    'node_modules/@react-native/js-polyfills/error-guard.js': '// @flow\nconst guard: {} = {}\nglobal.ErrorUtils = guard\n',
    'node_modules/react-native/package.json': { name: 'react-native', version: '0.82.0' },
    [INITIALIZE_CORE]: "'use strict'\nrequire('./setUpTimers')\n",
    [SET_UP_TIMERS]: '// @flow\nconst timers: Array<mixed> = []\nmodule.exports = timers\n',
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' })
  // Node loads the config and React Native's, not what they name for Metro: none of it scanned or carried as Node's.
  t.assert.equal(bundle.formats.get(METRO_CONFIG), 'commonjs')
  for (const rel of [INITIALIZE_CORE, SET_UP_TIMERS]) t.assert.equal(bundle.sources.has(rel), false, rel)
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('require, node, node-addons, module-sync').get(METRO_CONFIG)), { '@react-native/js-polyfills': 'node_modules/@react-native/js-polyfills/index.js' })
  // The polyfill Metro prepends, as Metro's.
  t.assert.equal(bundle.formats.get('node_modules/@react-native/js-polyfills/error-guard.js'), 'generic-javascript')
}))

test('buildBundle --metro keeps Node\'s edges of a file the configs and the app both reach apart from Metro\'s, as the plugin\'s run records them', withTmp(async (t, tmp) => {
  // The run records the package's edges twice: Metro's under '*', Node's (the config's require of
  // it) under Node's conditions. Folded into Metro's where they agree, Node's would be lost.
  jsProject(tmp, {
    'index.js': "import { a } from 'esm-utils'\nexport default a\n",
    'metro.config.js': "const { a } = require('esm-utils')\nmodule.exports = { a }\n",
  }, { name: 'app', version: '0.0.0' })
  const files = {
    'node_modules/esm-utils/package.json': JSON.stringify({ name: 'esm-utils', version: '1.0.0', type: 'module', main: 'lib/index.js' }),
    'node_modules/esm-utils/lib/index.js': "export * from './array.js'\nexport { b } from './b.js'\n",
    'node_modules/esm-utils/lib/array.js': 'export const a = 1\n',
    'node_modules/esm-utils/lib/b.js': 'export const b = 2\n',
  }
  writeTree(tmp, files)
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] })
  const index = 'node_modules/esm-utils/lib/index.js'
  const edges = { './array.js': 'node_modules/esm-utils/lib/array.js', './b.js': 'node_modules/esm-utils/lib/b.js' }
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get(index)), edges, 'Metro\'s')
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('node, import, module-sync, node-addons').get(index)), edges, 'Node\'s')
  // A file the configs alone reach keys Node's so too, as the run records them.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('require, node, node-addons, module-sync').get('metro.config.js')), { 'esm-utils': index })
  t.assert.ok(!bundle.imports.get('*').has('metro.config.js'))
}))

test('buildBundle --metro traces the toolchain Metro loads by name, its transform worker and with --babel(-aliases) its Babel transformer and the plugins and presets the Babel config names, as the bundler\'s', withTmp(async (t, tmp) => {
  // Metro requires its worker by `transformerPath`, the worker the Babel transformer by
  // `babelTransformerPath` (React Native's Metro config require.resolve's it): names, which no import
  // of the configs reaches, but the plugin's run loads, with @babel/core, the preset and its plugins.
  jsProject(tmp, { 'index.js': 'export default 1\n', 'aliases.json': '{}' }, { name: 'app', version: '0.0.0' })
  const pkg = (name, main, source) => pkgFiles(`node_modules/${name}`, name, main, source)
  const files = {
    ...pkg('metro', 'src/index.js', 'module.exports = {}\n'),
    ...pkg('metro-transform-worker', 'src/index.js', "const babel = require('@babel/core')\nmodule.exports = { babel }\n"),
    ...pkg('@babel/core', 'lib/index.js', "module.exports = require('./config/resolve-targets.js')\n"),
    'node_modules/@babel/core/lib/config/resolve-targets.js': "module.exports = require('@babel/helper-compilation-targets')\n",
    ...pkg('@babel/helper-compilation-targets', 'lib/index.js', 'exports.TargetNames = {}\n'),
    ...pkg('@react-native/metro-config', 'dist/index.js', 'module.exports = {}\n'),
    // The copy React Native's Metro config require.resolve's, not the project's.
    ...pkg('@react-native/metro-config/node_modules/@react-native/metro-babel-transformer', 'src/index.js', "require('@babel/core')\nmodule.exports = require('@react-native/babel-preset')\n"),
    ...pkg('@react-native/metro-babel-transformer', 'src/index.js', 'module.exports = {}\n'),
    ...pkg('@react-native/babel-preset', 'src/index.js', "module.exports = () => [require('@babel/plugin-transform-classes')]\n"),
    ...pkg('@babel/plugin-transform-classes', 'lib/index.js', "require('@babel/helper-compilation-targets')\nmodule.exports = {}\n"),
  }
  writeTree(tmp, files)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'] }
  const worker = [
    'node_modules/@babel/core/lib/config/resolve-targets.js', 'node_modules/@babel/core/lib/index.js', 'node_modules/@babel/helper-compilation-targets/lib/index.js',
    'node_modules/metro-transform-worker/src/index.js', 'node_modules/metro/src/index.js',
  ]
  const transformer = [
    'node_modules/@babel/plugin-transform-classes/lib/index.js',
    'node_modules/@react-native/babel-preset/src/index.js',
    'node_modules/@react-native/metro-config/node_modules/@react-native/metro-babel-transformer/src/index.js',
  ]

  // Metro and the worker it always runs, as the bundler's, in Node's format.
  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...worker, 'index.js'].toSorted())
  t.assert.deepStrictEqual([...bundle.reason['bundle:metro:build']].toSorted(), worker)
  t.assert.ok(worker.every((rel) => bundle.formats.get(rel) === 'commonjs'))

  // The Babel transformer, the copy @react-native/metro-config resolves, with what it runs.
  const babelled = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...babelled.sources.keys()].toSorted(), [...worker, ...transformer, 'index.js'].toSorted())
  t.assert.deepStrictEqual([...babelled.reason['bundle:metro:build']].toSorted(), [...worker, ...transformer].toSorted())

  // And the plugins and presets the Babel config names, by the names Babel requires them by, as the
  // project's own modules the config reaches name them.
  const named = {
    'babel.config.js': "module.exports = require('./create-babel-config.js')()\n",
    'create-babel-config.js': "module.exports = () => ({\n  presets: ['module:@react-native/babel-preset', '@acme'],\n" +
      "  plugins: [['module-resolver', { alias: {} }]],\n  env: { production: { plugins: ['@acme/strip', '@babel/x'] } },\n})\n",
    ...pkg('babel-plugin-module-resolver', 'lib/index.js', "module.exports = require('find-babel-config')\n"),
    ...pkg('find-babel-config', 'lib/index.js', 'module.exports = {}\n'),
    ...pkg('@acme/babel-preset', 'index.js', 'module.exports = {}\n'),
    ...pkg('@acme/babel-plugin-strip', 'index.js', 'module.exports = {}\n'),
    ...pkg('@babel/plugin-x', 'lib/index.js', 'module.exports = {}\n'),
    // Named by none: carried only as named.
    ...pkg('module-resolver', 'index.js', 'module.exports = {}\n'),
  }
  writeTree(tmp, named)
  const configured = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  const babel = [
    'babel.config.js', 'create-babel-config.js', 'node_modules/@acme/babel-plugin-strip/index.js', 'node_modules/@acme/babel-preset/index.js',
    'node_modules/@babel/plugin-x/lib/index.js', 'node_modules/babel-plugin-module-resolver/lib/index.js', 'node_modules/find-babel-config/lib/index.js',
  ]
  t.assert.deepStrictEqual([...configured.reason['bundle:metro:build']].toSorted(), [...worker, ...transformer, ...babel].toSorted())
  t.assert.ok(!configured.sources.has('node_modules/module-resolver/index.js'))
}))

test('buildBundle --metro traces Metro\'s minifier as its transform worker finds it, the stub a pnpm override puts there too', withTmp(async (t, tmp) => {
  // The worker requires its minifier (metro-config's default `minifierPath`) from its own directory, by a
  // name no import holds, as it minifies: carried as the bundler's, with what it imports, whether or
  // not this build minifies.
  const minifierDir = 'node_modules/metro-transform-worker/node_modules/metro-minify-terser'
  // A project with `files`, its minifier only beside the worker, as a pnpm install links it (to `link`).
  const project = async (dir, files, link) => {
    mkdirSync(dir)
    jsProject(dir, { 'index.js': 'export default 1\n' }, { name: 'app', version: '0.0.0' })
    writeTree(dir, {
      ...pkgFiles('node_modules/metro', 'metro', 'src/index.js', 'module.exports = {}\n'),
      ...pkgFiles('node_modules/metro-transform-worker', 'metro-transform-worker', 'src/index.js', 'module.exports = {}\n'),
      ...pkgFiles('node_modules/terser', 'terser', 'dist/bundle.min.js', 'exports.minify = () => {}\n'),
      ...files,
    })
    if (link !== undefined) {
      mkdirSync(dirname(join(dir, minifierDir)), { recursive: true })
      symlinkSync(link, join(dir, minifierDir))
    }
    return buildBundle({ cwd: dir, entries: ['index.js'], metro: true, platforms: ['ios'] })
  }
  const bundle = await project(join(tmp, 'terser'), pkgFiles(minifierDir, 'metro-minify-terser', 'src/index.js', "module.exports = require('terser')\n"))
  const minifier = [`${minifierDir}/src/index.js`, 'node_modules/terser/dist/bundle.min.js']
  t.assert.deepStrictEqual(minifier.filter((rel) => !bundle.reason['bundle:metro:build'].includes(rel)), [])
  t.assert.equal(bundle.formats.get(minifier[0]), 'commonjs')

  // A pnpm override linking it to a stub of the project's: that stub, and nothing of terser's.
  const stubbed = await project(join(tmp, 'stubbed'), { 'stubs/minifier/index.js': 'module.exports = {}\n' }, join('..', '..', '..', 'stubs', 'minifier'))
  t.assert.ok(stubbed.reason['bundle:metro:build'].includes('stubs/minifier/index.js'))
  t.assert.ok(!stubbed.sources.has(minifier[1]))
}))

test('buildBundle --metro traces what a Babel config\'s modules name as Babel plugins or presets by their form, anywhere in them', withTmp(async (t, tmp) => {
  // A module of the Babel config by its name (create-babel-config.js, @org/babel-config) names its plugins
  // as strings it builds the config of: in a variable, joined to a path, spread into `plugins`, wherever.
  const files = {
    'package.json': JSON.stringify({ name: 'app', version: '0.0.0' }),
    'pnpm-workspace.yaml': '',
    'index.js': 'export default 1\n',
    'aliases.json': '{}',
    'babel.config.js': "module.exports = require('./create-babel-config.js')()\n",
    'create-babel-config.js': [
      "const path = require('path')",
      "const shared = require('@org/babel-config')",
      "const { alias } = require('./aliases.js')",
      "const inline = path.resolve(__dirname, 'node_modules/@org/foo-babel-whatever/babel/plugin-inline.js')",
      "const extra = ['@babel/plugin-transform-arrow-functions', '@babel/plugin-transform-numeric-separator']",
      "const production = ['babel-plugin-transform-remove-console', 'babel-plugin-missing']",
      'module.exports = () => ({',
      "  presets: ['module:@org/babel-config-native'],",
      "  plugins: [inline, ...extra, ...shared, ['module-resolver', { alias }]],",
      '  env: { production: { plugins: production } },',
      '})',
      '',
    ].join('\n'),
    // Not a Babel config's by its name: what it names isn't read.
    'aliases.js': "exports.alias = {}\nexports.unused = 'babel-plugin-unused'\n",
    // A Babel config's by its name, but one the config doesn't reach: neither carried nor read.
    'old-babel-config.js': "module.exports = { plugins: ['babel-plugin-unreached'] }\n",
    ...pkgFiles('node_modules/@org/babel-config', '@org/babel-config', 'index.js', "module.exports = ['@babel/plugin-transform-export-namespace-from']\n"),
    // A shared config found by its name alone, which names a plugin in turn.
    ...pkgFiles('node_modules/@org/babel-config-native', '@org/babel-config-native', 'index.js', "module.exports = () => ({ plugins: ['babel-plugin-from-shared'] })\n"),
    ...pkgFiles('node_modules/@org/foo-babel-whatever', '@org/foo-babel-whatever', 'index.js', 'module.exports = {}\n'),
    'node_modules/@org/foo-babel-whatever/babel/plugin-inline.js': "module.exports = require('./helper.js')\n",
    'node_modules/@org/foo-babel-whatever/babel/helper.js': 'module.exports = {}\n',
    ...pkgFiles('node_modules/@babel/plugin-transform-arrow-functions', '@babel/plugin-transform-arrow-functions', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@babel/plugin-transform-numeric-separator', '@babel/plugin-transform-numeric-separator', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@babel/plugin-transform-export-namespace-from', '@babel/plugin-transform-export-namespace-from', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-transform-remove-console', 'babel-plugin-transform-remove-console', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-module-resolver', 'babel-plugin-module-resolver', 'lib/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-from-shared', 'babel-plugin-from-shared', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-unused', 'babel-plugin-unused', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-unreached', 'babel-plugin-unreached', 'index.js', 'module.exports = {}\n'),
  }
  writeTree(tmp, files)
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...bundle.reason['bundle:metro:build']].toSorted(), [
    'aliases.js',
    'babel.config.js',
    'create-babel-config.js',
    'node_modules/@babel/plugin-transform-arrow-functions/lib/index.js',
    'node_modules/@babel/plugin-transform-export-namespace-from/lib/index.js',
    'node_modules/@babel/plugin-transform-numeric-separator/lib/index.js',
    'node_modules/@org/babel-config-native/index.js',
    'node_modules/@org/babel-config/index.js',
    'node_modules/@org/foo-babel-whatever/babel/helper.js',
    'node_modules/@org/foo-babel-whatever/babel/plugin-inline.js',
    'node_modules/babel-plugin-from-shared/index.js',
    'node_modules/babel-plugin-module-resolver/lib/index.js',
    'node_modules/babel-plugin-transform-remove-console/lib/index.js',
  ])
  t.assert.ok(!bundle.sources.has('node_modules/babel-plugin-unused/index.js'))
  t.assert.ok(!bundle.sources.has('old-babel-config.js'))
  t.assert.ok(!bundle.sources.has('node_modules/babel-plugin-unreached/index.js'))
}))

test('buildBundle --metro traces the plugins and presets a Babel config\'s modules name by a path they compute, in the lists Babel takes them from', withTmp(async (t, tmp) => {
  // A plugin named by a path into its package, joined to the module's own directory, or resolved by
  // require.resolve, from the module calling it: written in `plugins`, held in a variable, pushed onto a
  // list so named, or in an array concatenated onto one. A path the config computes for anything else
  // (a module-resolver alias or root) names no plugin.
  const files = {
    'package.json': JSON.stringify({ name: 'app', version: '0.0.0' }),
    'pnpm-workspace.yaml': '',
    'index.js': 'export default 1\n',
    'aliases.json': '{}',
    'babel.config.js': "module.exports = require('./create-babel-config.js')()\n",
    'create-babel-config.js': [
      "const path = require('path')",
      "const shared = require('@org/babel-config-shared')",
      "const ticker = path.join(__dirname, 'node_modules', '@org/ticker', 'plugin.js')",
      "const more = [path.resolve(__dirname, 'node_modules/@org/tail/plugin.js'), 'two']",
      // One array named as plugins and as presets: each name is read as both.
      "const both = ['@org/both']",
      // A list made of another: concatenated onto, filtered.
      "const base = [path.resolve(__dirname, 'node_modules/@org/first/plugin.js')]",
      'const production = true',
      "const groups = [['sixth', 'seventh']]",
      'module.exports = () => {',
      "  const plugins = [path.resolve(__dirname, 'node_modules/@org/motion/plugin')]",
      '  plugins.push(ticker)',
      '  return {',
      "    presets: [require.resolve('@org/preset-native'), ...shared.presets, ...both],",
      '    plugins: [',
      '      ...plugins.concat(more),',
      '      ...both,',
      "      ...base.concat(['second']),",
      "      ...[production && 'third', null].filter(Boolean),",
      "      ...[['fourth', 'fifth']].flat(),",
      "      ...[...groups].flat(),",
      "      ...[[['eighth', 'ninth']]].flat(2),",
      "      ['module-resolver', { root: [path.resolve(__dirname, 'src')], alias: { lib: path.resolve(__dirname, 'node_modules/@org/aliased') } }],",
      '    ],',
      '  }',
      '}',
      '',
    ].join('\n'),
    'src/index.js': 'module.exports = 1\n',
    ...pkgFiles('node_modules/@org/motion', '@org/motion', 'src/index.js', 'module.exports = 1\n'),
    'node_modules/@org/motion/plugin/index.js': "module.exports = require('./build/plugin.js')\n",
    // The plugin runs Babel with transforms of its own, by `require.resolve`, as react-native-reanimated's
    // does; one not installed, which it probes, resolves nowhere.
    'node_modules/@org/motion/plugin/build/plugin.js': [
      "const path = require('path')",
      "const transforms = [require.resolve('@org/inner-transform'), [require.resolve('@org/inner-preset'), { loose: true }]]",
      // A copy of its own it resolves in `paths`, besides the one it require()s: traced, the require()'s edge kept.
      "const own = require('@org/inner-transform')",
      "const vendored = require.resolve('@org/inner-transform', { paths: [path.join(__dirname, 'vendor')] })",
      "const lint = require('./lint.js')",
      "const optional = (() => { try { return require.resolve('@org/not-installed') } catch { return null } })()",
      'module.exports = () => ({ visitor: {} })',
      '',
    ].join('\n'),
    ...pkgFiles('node_modules/@org/inner-transform', '@org/inner-transform', 'index.js', "module.exports = require('./helper.js')\n"),
    'node_modules/@org/inner-transform/helper.js': 'module.exports = {}\n',
    ...pkgFiles('node_modules/@org/motion/plugin/build/vendor/node_modules/@org/inner-transform', '@org/inner-transform', 'index.js', 'module.exports = 2\n'),
    // A module it requires that only resolves one, in either place, the call split across lines: both
    // copies traced, the first resolution's edge kept.
    'node_modules/@org/motion/plugin/build/lint.js': [
      "const path = require('path')",
      "module.exports = [require\n  .resolve('@org/lint-transform'), require\n  .resolve('@org/lint-transform', { paths: [path.join(__dirname, 'vendor')] })]",
      '',
    ].join('\n'),
    ...pkgFiles('node_modules/@org/lint-transform', '@org/lint-transform', 'index.js', 'module.exports = 1\n'),
    ...pkgFiles('node_modules/@org/motion/plugin/build/vendor/node_modules/@org/lint-transform', '@org/lint-transform', 'index.js', 'module.exports = 2\n'),
    ...pkgFiles('node_modules/@org/inner-preset', '@org/inner-preset', 'lib/index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/ticker', '@org/ticker', 'index.js', 'module.exports = 1\n'),
    'node_modules/@org/ticker/plugin.js': 'module.exports = () => ({ visitor: {} })\n',
    ...pkgFiles('node_modules/@org/preset-native', '@org/preset-native', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/tail', '@org/tail', 'index.js', 'module.exports = 1\n'),
    'node_modules/@org/tail/plugin.js': 'module.exports = () => ({ visitor: {} })\n',
    ...pkgFiles('node_modules/babel-plugin-two', 'babel-plugin-two', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@org/babel-plugin-both', '@org/babel-plugin-both', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@org/first', '@org/first', 'index.js', 'module.exports = 1\n'),
    'node_modules/@org/first/plugin.js': 'module.exports = () => ({ visitor: {} })\n',
    ...pkgFiles('node_modules/babel-plugin-second', 'babel-plugin-second', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-third', 'babel-plugin-third', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-fourth', 'babel-plugin-fourth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-fifth', 'babel-plugin-fifth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-sixth', 'babel-plugin-sixth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-seventh', 'babel-plugin-seventh', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-eighth', 'babel-plugin-eighth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/babel-plugin-ninth', 'babel-plugin-ninth', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@org/babel-preset-both', '@org/babel-preset-both', 'index.js', 'module.exports = {}\n'),
    // A shared config whose require.resolve finds its own copy of a preset, not the project's.
    ...pkgFiles('node_modules/@org/babel-config-shared', '@org/babel-config-shared', 'index.js', [
      "const path = require('path')",
      "exports.presets = [require.resolve('@org/preset-inner'), require.resolve('@org/preset-vendored', { paths: [path.join(__dirname, 'vendor')] })]",
      '',
    ].join('\n')),
    // Where its require.resolve looks, in the paths it gives, not the project's copy.
    ...pkgFiles('node_modules/@org/babel-config-shared/vendor/node_modules/@org/preset-vendored', '@org/preset-vendored', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/preset-vendored', '@org/preset-vendored', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/babel-config-shared/node_modules/@org/preset-inner', '@org/preset-inner', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/preset-inner', '@org/preset-inner', 'index.js', 'module.exports = () => ({})\n'),
    ...pkgFiles('node_modules/@org/aliased', '@org/aliased', 'index.js', 'module.exports = 1\n'),
    ...pkgFiles('node_modules/babel-plugin-module-resolver', 'babel-plugin-module-resolver', 'lib/index.js', 'module.exports = {}\n'),
  }
  writeTree(tmp, files)
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...bundle.reason['bundle:metro:build']].toSorted(), [
    'babel.config.js',
    'create-babel-config.js',
    'node_modules/@org/babel-config-shared/index.js',
    'node_modules/@org/babel-config-shared/node_modules/@org/preset-inner/index.js',
    'node_modules/@org/babel-config-shared/vendor/node_modules/@org/preset-vendored/index.js',
    'node_modules/@org/babel-plugin-both/index.js',
    'node_modules/@org/babel-preset-both/index.js',
    'node_modules/@org/first/plugin.js',
    'node_modules/@org/inner-preset/lib/index.js',
    'node_modules/@org/inner-transform/helper.js',
    'node_modules/@org/inner-transform/index.js',
    'node_modules/@org/lint-transform/index.js',
    'node_modules/@org/motion/plugin/build/lint.js',
    'node_modules/@org/motion/plugin/build/plugin.js',
    'node_modules/@org/motion/plugin/build/vendor/node_modules/@org/inner-transform/index.js',
    'node_modules/@org/motion/plugin/build/vendor/node_modules/@org/lint-transform/index.js',
    'node_modules/@org/motion/plugin/index.js',
    'node_modules/@org/preset-native/index.js',
    'node_modules/@org/tail/plugin.js',
    'node_modules/@org/ticker/plugin.js',
    'node_modules/babel-plugin-eighth/index.js',
    'node_modules/babel-plugin-fifth/index.js',
    'node_modules/babel-plugin-fourth/index.js',
    'node_modules/babel-plugin-module-resolver/lib/index.js',
    'node_modules/babel-plugin-ninth/index.js',
    'node_modules/babel-plugin-second/index.js',
    'node_modules/babel-plugin-seventh/index.js',
    'node_modules/babel-plugin-sixth/index.js',
    'node_modules/babel-plugin-third/index.js',
    'node_modules/babel-plugin-two/index.js',
  ])
  t.assert.ok(!bundle.sources.has('node_modules/@org/preset-inner/index.js'))
  t.assert.ok(!bundle.sources.has('node_modules/@org/preset-vendored/index.js'))
  t.assert.ok(!bundle.sources.has('node_modules/@org/aliased/index.js'))
  // With the edges Node's resolution makes, as a run records them.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('require, node, node-addons, module-sync').get('node_modules/@org/motion/plugin/build/plugin.js')), {
    '@org/inner-preset': 'node_modules/@org/inner-preset/lib/index.js',
    '@org/inner-transform': 'node_modules/@org/inner-transform/index.js',
    './lint.js': 'node_modules/@org/motion/plugin/build/lint.js',
  })
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('require, node, node-addons, module-sync').get('node_modules/@org/motion/plugin/build/lint.js')), {
    '@org/lint-transform': 'node_modules/@org/lint-transform/index.js',
  })
  t.assert.ok(!bundle.sources.has('src/index.js'))
}))

test('buildBundle --metro traces the CLI an app runs Metro through, Metro, what they load by path, and the React Native configs of the app\'s packages', withTmp(async (t, tmp) => {
  // The run of `react-native bundle` loads React Native's CLI, the React Native config of each of the
  // app's packages (react-native's own naming its CLI plugin), Metro as that plugin finds it, Metro's
  // worker, the child process jest-worker forks it in and metro-file-map's Haste worker, and the
  // transformers withStasis() points Metro at: each by a name or path, as the bundler's.
  const cliPlugin = 'node_modules/react-native/node_modules/@react-native/community-cli-plugin'
  const someLib = 'node_modules/.pnpm/some-lib@1.0.0/node_modules'
  const files = {
    'package.json': JSON.stringify({ name: 'app', version: '0.0.0', dependencies: { 'react-native': '*', 'some-lib': '*', 'plain-lib': '*' } }),
    'pnpm-workspace.yaml': '',
    'index.js': 'export default 1\n',
    'metro.config.js': "module.exports = require('@exodus/stasis-plugins/src/metro.js').withStasis({})\n",
    ...pkgFiles('node_modules/react-native', 'react-native', 'index.js', 'module.exports = {}\n'),
    'node_modules/react-native/cli.js': "require('@react-native-community/cli').run()\n",
    'node_modules/react-native/react-native.config.js': "module.exports = { commands: require('@react-native/community-cli-plugin').commands }\n",
    ...pkgFiles('node_modules/@react-native-community/cli', '@react-native-community/cli', 'build/index.js', 'exports.run = () => {}\n'),
    ...pkgFiles(cliPlugin, '@react-native/community-cli-plugin', 'dist/index.js', "exports.commands = [require('metro')]\n"),
    // The Metro React Native's CLI plugin finds, not the project's.
    ...pkgFiles(`${cliPlugin}/node_modules/metro`, 'metro', 'src/index.js', 'module.exports = {}\n'),
    // Metro's worker, which Metro forks by path alone.
    [`${cliPlugin}/node_modules/metro/src/DeltaBundler/Worker.js`]: "module.exports = require('./Worker.flow')\n",
    [`${cliPlugin}/node_modules/metro/src/DeltaBundler/Worker.flow.js`]: 'exports.transform = () => {}\n',
    ...pkgFiles('node_modules/metro', 'metro', 'src/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/metro-transform-worker', 'metro-transform-worker', 'src/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/jest-worker', 'jest-worker', 'build/index.js', 'module.exports = {}\n'),
    'node_modules/jest-worker/build/workers/processChild.js': "require('jest-util')\n",
    ...pkgFiles('node_modules/jest-util', 'jest-util', 'build/index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/metro-file-map', 'metro-file-map', 'src/index.js', 'module.exports = {}\n'),
    'node_modules/metro-file-map/src/plugins/haste/worker.js': 'module.exports = {}\n',
    // Installed by pnpm: linked into node_modules from the store, beside what it requires.
    ...pkgFiles(`${someLib}/some-lib`, 'some-lib', 'index.js', 'module.exports = {}\n'),
    [`${someLib}/some-lib/react-native.config.js`]: "module.exports = { dependency: require('lib-dep') }\n",
    ...pkgFiles(`${someLib}/lib-dep`, 'lib-dep', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/plain-lib', 'plain-lib', 'index.js', 'module.exports = {}\n'),
    ...pkgFiles('node_modules/@exodus/stasis-plugins', '@exodus/stasis-plugins', 'src/metro.js', 'exports.withStasis = (config) => config\n'),
    'node_modules/@exodus/stasis-plugins/src/metro-transformer.js': 'exports.transform = () => {}\n',
    'node_modules/@exodus/stasis-plugins/src/metro-babel-transformer.js': 'exports.transform = () => {}\n',
  }
  writeTree(tmp, files)
  symlinkSync(join(tmp, someLib, 'some-lib'), join(tmp, 'node_modules', 'some-lib'), 'dir')
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'] })
  t.assert.deepStrictEqual([...bundle.reason['bundle:metro:build']].toSorted(), [
    `${cliPlugin}/dist/index.js`,
    `${cliPlugin}/node_modules/metro/src/index.js`,
    `${cliPlugin}/node_modules/metro/src/DeltaBundler/Worker.js`,
    `${cliPlugin}/node_modules/metro/src/DeltaBundler/Worker.flow.js`,
    'metro.config.js',
    'node_modules/@exodus/stasis-plugins/src/metro-babel-transformer.js',
    'node_modules/@exodus/stasis-plugins/src/metro-transformer.js',
    'node_modules/@exodus/stasis-plugins/src/metro.js',
    'node_modules/@react-native-community/cli/build/index.js',
    'node_modules/jest-util/build/index.js',
    'node_modules/jest-worker/build/workers/processChild.js',
    'node_modules/metro-file-map/src/plugins/haste/worker.js',
    'node_modules/metro-transform-worker/src/index.js',
    'node_modules/react-native/cli.js',
    'node_modules/react-native/react-native.config.js',
    // By its real path, and what it requires beside it in the store.
    `${someLib}/some-lib/react-native.config.js`,
    `${someLib}/lib-dep/index.js`,
  ].toSorted())
  t.assert.ok(!bundle.sources.has('node_modules/metro/src/index.js'), 'not the project\'s metro')
  t.assert.equal(bundle.formats.get('node_modules/react-native/cli.js'), 'commonjs')
}))

test('buildBundle --metro keeps Metro\'s resolution apart where Node, for the configs, misses an import of a file both reach', withTmp(async (t, tmp) => {
  // Under `*`, Metro's edge would serve Node, which the config catches the miss of, the package's React Native
  // file. A miss in a file the configs alone reach is only warned of.
  jsProject(tmp, {
    'index.js': "import shared from './shared.js'\nexport default shared\n",
    'shared.js': "let rn = null\ntry { rn = require('rn-only') } catch {}\nmodule.exports = rn\n",
    'metro.config.js': "try { require('rn-only') } catch {}\nmodule.exports = {}\n",
  }, { name: 'app', version: '0.0.0' })
  mkdirSync(join(tmp, 'node_modules', 'rn-only'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'rn-only', 'package.json'), JSON.stringify({ name: 'rn-only', version: '1.0.0', exports: { 'react-native': './rn.js' } }))
  writeFileSync(join(tmp, 'node_modules', 'rn-only', 'rn.js'), "module.exports = 'rn'\n")
  const metro = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'] }

  const bundle = await buildBundle(metro)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'metro.config.js', 'node_modules/rn-only/rn.js', 'shared.js'])
  t.assert.ok(!bundle.imports.get('*').has('metro.config.js'), 'the config\'s miss is none of the edges')

  writeFileSync(join(tmp, 'metro.config.js'), "require('./shared.js')\nmodule.exports = {}\n")
  const { imports } = await buildBundle(metro)
  t.assert.equal(imports.get('*').get('shared.js')?.has('rn-only') ?? false, false)
  t.assert.equal(imports.get('react-native (mainFields: react-native, browser, main)').get('shared.js').get('rn-only'), 'node_modules/rn-only/rn.js')
  t.assert.deepStrictEqual([...imports].filter(([, byParent]) => byParent.get('shared.js')?.has('rn-only')).map(([key]) => key), ['react-native (mainFields: react-native, browser, main)'])
}))

test('buildBundle --metro records the code Metro builds as generic, as the Metro plugin does, but in the format its name gives it', withTmp(async (t, tmp) => {
  // Metro transforms each file from source, whatever Node would load it as: a typeless .js with
  // import/export, a .ts or a .jsx alike, each generic JavaScript or TypeScript. A .json, .mjs or .cjs
  // keeps the format its name alone gives it, as Node loads it too, and an asset keeps the format its
  // bytes are stored in.
  jsProject(tmp, {
    'index.js': "import './comp.jsx'\nimport './mod.ts'\nimport './util.mjs'\nimport './lib.cjs'\nimport './data.json'\nimport logo from './logo.png'\nexport default logo\n",
    'comp.jsx': 'export default () => <div />\n',
    'mod.ts': 'export const n: number = 1\n',
    'util.mjs': 'export default 3\n',
    'lib.cjs': 'module.exports = 4\n',
    'data.json': '{}',
  }, { name: 'app', version: '0.0.0' })
  writeAssets(tmp)
  const options = { cwd: tmp, entries: ['index.js'], resources: ['png'] }
  const bundle = await buildBundle({ ...options, metro: true, platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['comp.jsx', 'data.json', 'index.js', 'lib.cjs', 'logo.png', 'mod.ts', 'util.mjs'])
  t.assert.deepStrictEqual(Object.fromEntries([...bundle.formats].toSorted(([a], [b]) => (a < b ? -1 : 1))), {
    'comp.jsx': 'generic-javascript', 'data.json': 'json', 'index.js': 'generic-javascript', 'lib.cjs': 'commonjs', 'logo.png': 'resource:base64', 'mod.ts': 'generic-typescript', 'util.mjs': 'module',
  })
  // --mainFields records each as Node loads it.
  const fields = await buildBundle({ ...options, mainFields: ['main'] })
  t.assert.equal(fields.formats.get('index.js'), 'module')
  t.assert.equal(fields.formats.get('data.json'), 'json')
}))

// What Babel and Metro add to a React Native build, installed as their packages lay them out:
// @babel/runtime's helpers (with esm/ ones beside them, which Metro's CommonJS build never takes),
// metro-runtime's module system and asyncRequire, @react-native/js-polyfills listing two of its
// three files for Metro to prepend, and react's JSX runtime.
const writeMetroAddedPackages = (tmp) => {
  const files = {
    '@babel/runtime/package.json': JSON.stringify({ name: '@babel/runtime', version: '7.28.0' }),
    '@babel/runtime/helpers/interopRequireDefault.js': 'module.exports = (o) => o\n',
    '@babel/runtime/helpers/toPropertyKey.js': "var _typeof = require('./typeof.js')\nmodule.exports = (k) => _typeof(k)\n",
    '@babel/runtime/helpers/typeof.js': 'module.exports = (o) => typeof o\n',
    '@babel/runtime/helpers/esm/typeof.js': 'export default (o) => typeof o\n',
    'metro-runtime/package.json': JSON.stringify({ name: 'metro-runtime', version: '0.83.0' }),
    'metro-runtime/src/polyfills/require.js': 'global.__r = () => {}\n',
    'metro-runtime/src/modules/asyncRequire.js': 'module.exports = () => {}\n',
    '@react-native/js-polyfills/package.json': JSON.stringify({ name: '@react-native/js-polyfills', version: '0.81.0' }),
    '@react-native/js-polyfills/index.js': "'use strict'\nmodule.exports = () => [\n  require.resolve('./console.js'),\n  require.resolve('./error-guard.js'),\n]\n",
    '@react-native/js-polyfills/console.js': 'global.console = global.console\n',
    '@react-native/js-polyfills/error-guard.js': 'global.ErrorUtils = {}\n',
    '@react-native/js-polyfills/Object.es8.js': 'Object.entries = Object.entries\n',
    'react/package.json': JSON.stringify({ name: 'react', version: '19.1.0' }),
    'react/jsx-runtime.js': "if (process.env.NODE_ENV === 'production') module.exports = require('./cjs/react-jsx-runtime.production.js')\nelse module.exports = require('./cjs/react-jsx-runtime.development.js')\n",
    'react/cjs/react-jsx-runtime.production.js': 'exports.jsx = 1\n',
    'react/cjs/react-jsx-runtime.development.js': 'exports.jsx = 2\n',
  }
  writeTree(join(tmp, 'node_modules'), files)
}

const METRO_ADDED = {
  helpers: ['node_modules/@babel/runtime/helpers/interopRequireDefault.js', 'node_modules/@babel/runtime/helpers/toPropertyKey.js', 'node_modules/@babel/runtime/helpers/typeof.js'],
  runtime: ['node_modules/metro-runtime/src/polyfills/require.js'],
  // For an `import()`, as Metro adds it then (its graph, the Metro plugin's).
  asyncRequire: ['node_modules/metro-runtime/src/modules/asyncRequire.js'],
  polyfills: ['node_modules/@react-native/js-polyfills/console.js', 'node_modules/@react-native/js-polyfills/error-guard.js'],
  // Its production build alone: --metro defines process.env.NODE_ENV as Metro's release build does.
  jsx: ['node_modules/react/cjs/react-jsx-runtime.production.js', 'node_modules/react/jsx-runtime.js'],
}

test('buildBundle --metro records no edge for an import listing types alone, which Babel erases, as the Metro plugin records none', withTmp(async (t, tmp) => {
  // `import { type A } from` loads its module under Node (`import {} from`), but Babel's Flow and
  // TypeScript transforms erase it whole, so Metro depends on nothing there.
  jsProject(tmp, {
    'index.js': [
      '// @flow',
      "import {type A, typeof B} from './types.js'",
      "import {type C, D} from './mixed.js'",
      "import {} from './side.js'",
      "import { /* run it */ } from './init.js'",
      "import type {E} from './erased.js'",
      "import view from './view.ts'",
      'export default [D, view]',
      '',
    ].join('\n'),
    'types.js': '// @flow\nexport type A = number\nexport const B = 1\n',
    'mixed.js': '// @flow\nexport type C = number\nexport const D = 1\n',
    'side.js': 'globalThis.side = 1\n',
    'init.js': 'globalThis.init = 1\n',
    'erased.js': '// @flow\nexport type E = number\n',
    'view.ts': "import {type F} from './ts-types.ts'\nexport {type G} from './ts-more.ts'\nconst f: F = 1\nexport default f\n",
    'ts-types.ts': 'export type F = number\n',
    'ts-more.ts': 'export type G = number\n',
  }, { name: 'app', version: '0.0.0' })
  const metro = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], flow: true })
  // A statement written with no specifiers stays an edge, a comment in it whatever.
  t.assert.deepStrictEqual([...metro.sources.keys()].toSorted(), ['index.js', 'init.js', 'mixed.js', 'side.js', 'view.ts'])
  t.assert.deepStrictEqual(Object.fromEntries(metro.imports.get('*').get('index.js')), { './init.js': 'init.js', './mixed.js': 'mixed.js', './side.js': 'side.js', './view.ts': 'view.ts' })
  t.assert.equal(metro.imports.get('*').get('view.ts'), undefined)

  // Node keeps each (but `import type`), as `import {} from`.
  const node = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], flow: true })
  t.assert.deepStrictEqual([...node.sources.keys()].toSorted(), ['index.js', 'init.js', 'mixed.js', 'side.js', 'ts-more.ts', 'ts-types.ts', 'types.js', 'view.ts'])
}))

test('buildBundle --metro --babel keeps an import listing types alone where the project\'s TypeScript transform keeps it (onlyRemoveTypeImports)', withTmp(async (t, tmp) => {
  // The project's babel.config.js runs Babel's TypeScript transform with `onlyRemoveTypeImports`
  // (here a stand-in under its name), which keeps `import { type A } from './a.ts'` as
  // `import {} from './a.ts'`: a dependency Metro has. Only --babel runs the config to see it.
  jsProject(tmp, {
    'index.ts': "import {type A} from './a.ts'\nexport const n: A = 1\n",
    'a.ts': 'export type A = number\n',
    'aliases.json': '{}',
    'babel.config.js': "module.exports = { overrides: [{ test: /\\.ts$/, plugins: [[() => ({ name: 'transform-typescript', visitor: {} }), { onlyRemoveTypeImports: true }]] }] }\n",
  }, { name: 'app', version: '0.0.0' })
  symlinkSync(join(here, '..', 'node_modules'), join(tmp, 'node_modules'), 'dir')
  const options = { cwd: tmp, entries: ['index.ts'], metro: true, platforms: ['ios'] }
  const kept = await buildBundle({ ...options, babel: true })
  t.assert.equal(kept.imports.get('*').get('index.ts')?.get('./a.ts'), 'a.ts')
  t.assert.ok(kept.sources.has('a.ts'))
  // --babel-aliases runs no config: React Native's preset's default, erased.
  const erased = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.equal(erased.imports.get('*').get('index.ts'), undefined)
  t.assert.ok(!erased.sources.has('a.ts'))
}))

test('buildBundle --metro carries what Babel and Metro add to the build, as Metro bundles it, though the source imports none of it', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "export default () => <div />\nexport const lazy = () => import('./plain.js')\n", 'plain.js': 'export default 1\n', 'aliases.json': '{}' }, { name: 'app', version: '0.0.0' })
  writeMetroAddedPackages(tmp)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] }
  // Babel's (--babel-aliases): its helpers, all of them, which ones it adds hanging on the syntax a
  // file uses; Metro's module system; the polyfills React Native's Metro config prepends, as
  // js-polyfills lists them (read, never run). And the JSX runtime for JSX (--jsx, which --metro
  // turns on), and Metro's asyncRequire for the `import()`.
  const bundle = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [...Object.values(METRO_ADDED).flat(), 'index.js', 'plain.js'].toSorted())
  // No edge to any from the source, which imports none; theirs among themselves, written in theirs.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './plain.js': 'plain.js' })
  t.assert.equal(importTarget(bundle, 'node_modules/@babel/runtime/helpers/toPropertyKey.js', './typeof.js'), 'node_modules/@babel/runtime/helpers/typeof.js')
  // Metro's code: generic.
  t.assert.equal(bundle.formats.get('node_modules/react/jsx-runtime.js'), 'generic-javascript')
  // Plain --metro adds none of the rest for a file with no `import()`: the JSX runtime alone, as
  // --jsx adds it to any file; a .tsx file, JSX itself, takes it without --jsx or --metro.
  t.assert.deepStrictEqual([...(await buildBundle({ ...options, entries: ['plain.js'] })).sources.keys()].toSorted(), [...METRO_ADDED.jsx, 'plain.js'].toSorted())
  writeFileSync(join(tmp, 'view.tsx'), 'export const View = () => <div />\n')
  const tsx = await buildBundle({ ...options, entries: ['view.tsx'] })
  t.assert.deepStrictEqual([...tsx.sources.keys()].toSorted(), [...METRO_ADDED.jsx, 'view.tsx'].toSorted())
}))

// As pnpm lays them out: React Native's Metro config depends on js-polyfills and metro-config, which depends on
// metro-runtime, and none of those is linked at the project's root.
test('buildBundle --metro finds what Metro prepends and adds where its packages link them, as the app\'s', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "export const lazy = () => import('./plain.js')\n", 'plain.js': 'export default 1\n', 'aliases.json': '{}' }, { name: 'app', version: '0.0.0' })
  const config = '@react-native/metro-config'
  const polyfills = `${config}/node_modules/@react-native/js-polyfills`
  const runtime = `${config}/node_modules/metro-config/node_modules/metro-runtime`
  writeTree(join(tmp, 'node_modules'), {
    [`${config}/package.json`]: JSON.stringify({ name: config, version: '0.88.0' }),
    [`${polyfills}/package.json`]: JSON.stringify({ name: '@react-native/js-polyfills', version: '0.88.0' }),
    [`${polyfills}/index.js`]: "module.exports = () => [require.resolve('./console.js'), require.resolve('./error-guard.js')]\n",
    [`${polyfills}/console.js`]: 'global.console = global.console\n',
    [`${polyfills}/error-guard.js`]: 'global.ErrorUtils = {}\n',
    [`${config}/node_modules/metro-config/package.json`]: JSON.stringify({ name: 'metro-config', version: '0.87.0' }),
    [`${runtime}/package.json`]: JSON.stringify({ name: 'metro-runtime', version: '0.87.0' }),
    [`${runtime}/src/polyfills/require.js`]: 'global.__r = () => {}\n',
    [`${runtime}/src/modules/asyncRequire.js`]: 'module.exports = () => {}\n',
  })
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['android'], babelAliases: 'aliases.json' })
  const added = [`${runtime}/src/polyfills/require.js`, `${runtime}/src/modules/asyncRequire.js`, `${polyfills}/console.js`, `${polyfills}/error-guard.js`].map((rel) => `node_modules/${rel}`)
  // What the app's bundle runs: `bundle:metro`'s, as the app's own code is.
  t.assert.deepStrictEqual(added.filter((rel) => !bundle.reason['bundle:metro'].includes(rel)), [])
}))

test('buildBundle --metro carries the file the Metro plugin auto-includes as the bundler\'s, and Metro\'s asyncRequire for an import() as the app\'s', withTmp(async (t, tmp) => {
  // Under the project at app/: setup_env.sh, which React Native's CLI runs as each command of it
  // starts, and asyncRequire, which Metro adds for an `import()`. Each as a require() from the project
  // resolves it.
  const app = join(tmp, 'app')
  mkdirSync(app)
  const lazy = { 'index.js': "export const lazy = () => import('./lazy.js')\n", 'lazy.js': 'export default 1\n' }
  jsProject(app, lazy, { name: 'app', version: '0.0.0' })
  const ASYNC_REQUIRE = 'node_modules/metro-runtime/src/modules/asyncRequire.js'
  const SETUP_ENV = 'node_modules/@react-native-community/cli/setup_env.sh'
  writeTree(app, {
    'node_modules/metro-runtime/package.json': { name: 'metro-runtime', version: '0.83.0' },
    [ASYNC_REQUIRE]: 'module.exports = () => {}\n',
    'node_modules/@react-native-community/cli/package.json': { name: '@react-native-community/cli', version: '20.0.0' },
    [SETUP_ENV]: '#!/bin/bash\nexport NODE_BINARY=node\n',
  })
  chmodSync(join(app, SETUP_ENV), 0o755)
  const options = { cwd: app, entries: ['index.js'], metro: true, platforms: ['ios'] }

  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'lazy.js', ASYNC_REQUIRE, SETUP_ENV].toSorted())
  // asyncRequire is Metro's code (generic), the app's; setup_env.sh, tagged by the shared classifier,
  // the bundler's, as the plugin's run is, and executable, as the CLI runs it. No edge to either.
  t.assert.equal(bundle.formats.get(ASYNC_REQUIRE), 'generic-javascript')
  t.assert.equal(bundle.formats.get(SETUP_ENV), 'shell')
  t.assert.deepStrictEqual(bundle.reason['bundle:metro:build'], [SETUP_ENV])
  t.assert.deepStrictEqual(bundle.reason['bundle:metro'].toSorted(), ['index.js', 'lazy.js', ASYNC_REQUIRE].toSorted())
  t.assert.deepStrictEqual([...bundle.executable], [SETUP_ENV])
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './lazy.js': 'lazy.js' })
  // With no `import()`, Metro adds no asyncRequire.
  t.assert.deepStrictEqual([...(await buildBundle({ ...options, entries: ['lazy.js'] })).sources.keys()].toSorted(), ['lazy.js', SETUP_ENV])

  // One that isn't installed is passed over; so is one resolving outside the project root. (A project
  // of its own: Node caches what a path resolved to.)
  const other = join(tmp, 'other', 'app')
  mkdirSync(other, { recursive: true })
  jsProject(other, { 'index.js': 'export default 1\n' }, { name: 'app', version: '0.0.0' })
  cpSync(join(app, 'node_modules', '@react-native-community'), join(tmp, 'other', 'node_modules', '@react-native-community'), { recursive: true })
  t.assert.deepStrictEqual([...(await buildBundle({ ...options, cwd: other })).sources.keys()], ['index.js'])

  // Where metro-runtime lies only beside Metro (nested under it, as a pnpm install links it), it is
  // found through Metro, which depends on it.
  const nested = join(tmp, 'nested')
  mkdirSync(nested)
  jsProject(nested, lazy, { name: 'app', version: '0.0.0' })
  const NESTED = 'node_modules/metro/node_modules/metro-runtime/src/modules/asyncRequire.js'
  writeTree(nested, {
    'node_modules/metro/package.json': { name: 'metro', version: '0.83.0' },
    'node_modules/metro/node_modules/metro-runtime/package.json': { name: 'metro-runtime', version: '0.83.0' },
    [NESTED]: 'module.exports = () => {}\n',
  })
  const viaMetro = await buildBundle({ ...options, cwd: nested })
  t.assert.deepStrictEqual([...viaMetro.sources.keys()].toSorted(), ['index.js', 'lazy.js', NESTED].toSorted())
  t.assert.deepStrictEqual(viaMetro.reason['bundle:metro'].toSorted(), ['index.js', 'lazy.js', NESTED].toSorted())
}))

test('buildBundle --metro carries a resource no asset of Metro\'s as a transform\'s input, with no edge', withTmp(async (t, tmp) => {
  // Metro can't resolve `require('./locales/de/messages.po')` (.po is in neither its sourceExts nor its
  // assetExts): a Babel plugin (@exodus/i18n's plugin-inline-po) reads the file and inlines it before
  // Metro collects dependencies, so the Metro plugin records it under `metro`, with no edge. An asset
  // (.png) stays a module of Metro's, with its edge.
  jsProject(tmp, { 'index.js': "const de = require('./locales/de/messages.po')\nconst logo = require('./logo.png')\nmodule.exports = [de, logo]\n" }, { name: 'app', version: '0.0.0' })
  mkdirSync(join(tmp, 'locales', 'de'), { recursive: true })
  writeFileSync(join(tmp, 'locales', 'de', 'messages.po'), 'msgid "Hello"\nmsgstr "Hallo"\n')
  writeAssets(tmp)
  const options = { cwd: tmp, entries: ['index.js'], resources: ['po', 'png'] }
  const bundle = await buildBundle({ ...options, metro: true, platforms: ['ios'] })
  t.assert.ok(bundle.sources.has('locales/de/messages.po'))
  t.assert.equal(bundle.formats.get('locales/de/messages.po'), 'resource')
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './logo.png': 'logo.png' })
  t.assert.deepStrictEqual({ ...bundle.reason }, { 'bundle:metro': ['index.js', 'logo.png', 'locales/de/messages.po'] })
  // A Node build keeps the edge: Node requires what the source names.
  const node = await buildBundle({ ...options, mainFields: ['main'] })
  t.assert.equal(node.imports.get('*').get('index.js').get('./locales/de/messages.po'), 'locales/de/messages.po')
}))

test('buildBundle --metro takes an extension the project\'s Metro config adds to its assetExts as an asset, read off the config', withTmp(async (t, tmp) => {
  // metro.config.js adds `riv` to Metro's assetExts by a spread of the defaults and `lottie` by a push,
  // so Metro resolves each as an asset, scale variants and all, and the Metro plugin records the edge
  // to it: read off the config, never run (its getDefaultConfig would throw). A .po it doesn't add stays
  // a transform's input, with no edge.
  jsProject(tmp, { 'index.js': "const spin = require('./anim/spin.riv')\nconst wave = require('./anim/wave.lottie')\nconst de = require('./messages.po')\nmodule.exports = [spin, wave, de]\n" }, { name: 'app', version: '0.0.0' })
  const config = [
    "const { getDefaultConfig } = require('@react-native/metro-config')",
    'const defaultConfig = getDefaultConfig(__dirname)',
    "const config = { resolver: { assetExts: [...defaultConfig.resolver.assetExts, 'riv'] } }",
    "config.resolver.assetExts.push('lottie')",
    'module.exports = config',
  ].join('\n')
  writeTree(tmp, {
    'metro.config.js': `${config}\n`,
    ...pkgFiles('node_modules/@react-native/metro-config', '@react-native/metro-config', 'index.js', "exports.getDefaultConfig = () => { throw new Error('never run') }\n"),
    'anim/spin.riv': 'RIVE',
    'anim/spin@2x.riv': 'RIVE@2x',
    'anim/wave.lottie': 'PK',
    'messages.po': 'msgid "Hello"\nmsgstr "Hallo"\n',
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], resources: ['riv', 'lottie', 'po'] }
  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './anim/spin.riv': 'anim/spin.riv', './anim/wave.lottie': 'anim/wave.lottie' })
  t.assert.deepStrictEqual(bundle.reason['bundle:metro'].toSorted(), ['anim/spin.riv', 'anim/spin@2x.riv', 'anim/wave.lottie', 'index.js', 'messages.po'], 'the asset\'s other scale too')

  // Without them, Metro's defaults alone: each a transform's input, as the .po is.
  writeFileSync(join(tmp, 'metro.config.js'), 'module.exports = {}\n')
  const defaults = await buildBundle(options)
  t.assert.equal(defaults.imports.get('*').get('index.js'), undefined)
  t.assert.ok(!defaults.sources.has('anim/spin@2x.riv'))
}))

test('buildBundle --metro takes Metro\'s resolver lists from rn.config.json, and assetExts off the Metro config it loads', withTmp(async (t, tmp) => {
  // rn.config.json (rn-bundle's) adds `mjs` to Metro's sourceExts and 0.75 to its assetResolutions, each
  // after Metro's defaults; an option of rn-bundle's own (port) is none of Metro's lists. With no
  // assetExts and no metroConfig false, assetExts are those of the Metro config rn-bundle loads,
  // metro.config.js's `lottie`: a .riv is a transform's input.
  jsProject(tmp, { 'index.js': "const spin = require('./anim/spin.riv')\nconst wave = require('./anim/wave.lottie')\nconst util = require('./util')\nconst logo = require('./img/logo.png')\nmodule.exports = [spin, wave, util, logo]\n" }, { name: 'app', version: '0.0.0' })
  writeTree(tmp, {
    'rn.config.json': JSON.stringify({ sourceExts: ['mjs'], assetResolutions: [0.75], port: 8082 }),
    'metro.config.js': "module.exports = { resolver: { assetExts: ['lottie'] } }\n",
    'config/metro.js': "module.exports = { resolver: { assetExts: ['riv'] } }\n",
    'anim/spin.riv': 'RIVE',
    'anim/spin@0.75x.riv': 'RIVE@0.75x',
    'anim/wave.lottie': 'PK',
    'img/logo.png': 'PNG',
    'util.mjs': 'export default 1\n',
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], resources: ['riv', 'lottie', 'png'] }
  const build = async (config) => {
    writeFileSync(join(tmp, 'rn.config.json'), typeof config === 'string' ? config : JSON.stringify({ sourceExts: ['mjs'], assetResolutions: [0.75], port: 8082, ...config }))
    last = await buildBundle(options)
    return Object.fromEntries(last.imports.get('*').get('index.js'))
  }
  let last
  // The configs carried with the bundle, as the build's: rn.config.json, and the Metro config it names.
  const configs = () => ['rn.config.json', 'metro.config.js', 'config/metro.js'].filter((rel) => last.reason['bundle:metro:build']?.includes(rel))
  const common = { './util': 'util.mjs', './img/logo.png': 'img/logo.png' }

  t.assert.deepStrictEqual(await build({}), { ...common, './anim/wave.lottie': 'anim/wave.lottie' })
  t.assert.deepStrictEqual(configs(), ['rn.config.json', 'metro.config.js'])
  // Its metroConfig naming another file: that one's, `riv`, an asset at rn.config.json's scales too
  // (spin.riv and spin@0.75x.riv, Metro's module of the lowest path).
  t.assert.deepStrictEqual(await build({ metroConfig: 'config/metro.js' }), { ...common, './anim/spin.riv': 'anim/spin.riv' })
  t.assert.deepStrictEqual(configs(), ['rn.config.json', 'metro.config.js', 'config/metro.js'])
  // metroConfig false: no Metro config is loaded, so Metro's defaults alone.
  t.assert.deepStrictEqual(await build({ metroConfig: false }), common)
  // Its own assetExts: Metro's defaults and them, no Metro config read, whatever metroConfig. At its
  // scales, spin.riv resolves where only its 0.75x file is.
  rmSync(join(tmp, 'anim/spin.riv'))
  t.assert.deepStrictEqual(await build({ assetExts: ['riv'] }), { ...common, './anim/spin.riv': 'anim/spin@0.75x.riv' })
  writeFileSync(join(tmp, 'anim/spin.riv'), 'RIVE')
  t.assert.deepStrictEqual(await build({ assetExts: [], metroConfig: 'config/metro.js' }), common)

  // One rn-bundle refuses fails the bundle, as rn-bundle's build fails.
  for (const [config, why] of [
    [{ sourceExts: ['svg'] }, 'rn.config.json: svg is in both assetExts and sourceExts, which Metro takes a file of as an asset'],
    ['{', 'rn.config.json is not valid JSON'],
    ['[]', 'rn.config.json is not an object of options'],
    [{ assetExts: ['.riv'] }, 'rn.config.json: assetExts is a list of extensions, each without its dot ("riv"), not [".riv"]'],
    [{ metroConfig: 1 }, 'rn.config.json: metroConfig is true, false or the path of a Metro config, not 1'],
  ]) {
    // eslint-disable-next-line no-await-in-loop -- each build rewrites the one rn.config.json
    await t.assert.rejects(build(config), { message: why })
  }
}))

test('buildBundle --metro holds the app\'s Metro graph to rn.config.json\'s restrictions, as rn-bundle does', withTmp(async (t, tmp) => {
  // An npm alias ("nice": "npm:evil@1") is installed as nice but named evil; ./gone, mapped false, is
  // Metro's empty module; the .po is a transform's input and metro.config.js's `tooling` a config's.
  jsProject(tmp, { 'index.js': "require('./src/a')\nrequire('dep')\nrequire('nice')\nrequire('./gone')\nrequire('./img/logo.png')\nrequire('./messages.po')\n" }, { name: 'app', version: '0.0.0', 'react-native': { './gone.js': false } })
  writeTree(tmp, {
    'src/a.js': 'module.exports = 1\n',
    'img/logo.png': 'PNG',
    'img/logo@2x.png': 'PNG@2x',
    'messages.po': 'msgid "Hello"\nmsgstr "Hallo"\n',
    'metro.config.js': "require('tooling')\nmodule.exports = {}\n",
    ...pkgFiles('node_modules/dep', 'dep', 'index.js', 'module.exports = 2\n'),
    ...pkgFiles('node_modules/tooling', 'tooling', 'index.js', 'module.exports = 3\n'),
    ...pkgFiles('node_modules/metro-runtime', 'metro-runtime', 'src/modules/empty-module.js', "'use strict'\n"),
    'node_modules/nice/package.json': JSON.stringify({ name: 'evil', version: '1.0.0', main: 'index.js' }),
    'node_modules/nice/index.js': 'module.exports = 4\n',
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], resources: ['png', 'po'] }
  const refusal = async (config, given = options) => {
    writeFileSync(join(tmp, 'rn.config.json'), JSON.stringify(config))
    return buildBundle(given).then(() => null, (error) => error.message)
  }
  const forbids = (...errors) => `stasis bundle: the --metro build takes what rn.config.json forbids:\n${errors.map((error) => `  ${error}`).join('\n')}`

  t.assert.equal(await refusal({ disallowedModules: ['tooling'], disallowedPaths: ['messages.po'] }), null)
  // Each file of an asset, its other scales too, and Metro's empty module.
  t.assert.equal(await refusal({ allowedPaths: ['index.js', 'node_modules/dep', 'node_modules/nice'] }), forbids(
    'img/logo.png matches none of rn.config.json\'s allowedPaths',
    'img/logo@2x.png matches none of rn.config.json\'s allowedPaths',
    'node_modules/metro-runtime/src/modules/empty-module.js matches none of rn.config.json\'s allowedPaths',
    'src/a.js matches none of rn.config.json\'s allowedPaths',
  ))
  // A package by its package.json's name and the one it is installed under; the app's files are the app's.
  t.assert.equal(await refusal({ disallowedModules: ['evil'] }), forbids('node_modules/nice/index.js is of evil, which matches "evil" of rn.config.json\'s disallowedModules'))
  t.assert.equal(await refusal({ allowedModules: ['app', 'dep', 'e*', 'metro-runtime'] }), forbids('node_modules/nice/index.js is installed as nice (of evil), which matches none of rn.config.json\'s allowedModules'))
  t.assert.equal(await refusal({ allowedModules: ['app', 'dep', 'evil', 'nice', 'metro-runtime'] }), null)
  // A release build's: the top level's and production's, added together, never development's.
  t.assert.equal(await refusal({ disallowedPaths: ['src'], production: { disallowedPaths: ['img/logo@2x.png'] }, development: { disallowedModules: ['dep'] } }), forbids(
    'img/logo@2x.png matches "img/logo@2x.png" of rn.config.json\'s production.disallowedPaths',
    'src/a.js matches "src" of rn.config.json\'s disallowedPaths',
  ))

  // Without --metro, none applies; one of another kind fails the bundle, as rn-bundle's build fails.
  t.assert.equal(await refusal({ disallowedPaths: ['src'] }, { cwd: tmp, entries: ['index.js'], mainFields: ['main'], resources: ['png', 'po'] }), null)
  t.assert.equal(await refusal({ disallowedPaths: ['/etc'] }), 'rn.config.json: disallowedPaths is a list of globs of paths from the project root, each a directory\'s files too ("src", "src/**/*.js", "node_modules"), not ["/etc"]')
  t.assert.equal(await refusal({ development: { allowedModules: ['./x'] } }), 'rn.config.json: development.allowedModules is a list of globs of packages\' names ("react-native", "@react-native/*"), not ["./x"]')
  t.assert.equal(await refusal({ production: 5 }), 'rn.config.json: production is an object of options, not 5')
}))

test('buildBundle --metro carries the asset registry the module Metro builds of an asset requires, though the source imports none', withTmp(async (t, tmp) => {
  // Metro builds `require('./img/logo.png')` into a module of its own,
  // `module.exports = require('react-native/Libraries/Image/AssetRegistry').registerAsset({...})`, React
  // Native's Metro config's registry before 0.87: carried, with what it imports, and no edge from the asset.
  jsProject(tmp, { 'index.js': "module.exports = require('./img/logo.png')\n", 'plain.js': 'export default 1\n' }, { name: 'app', version: '0.0.0' })
  const files = {
    'img/logo.png': '\x89PNG\r\n',
    'node_modules/react-native/package.json': JSON.stringify({ name: 'react-native', version: '0.81.0' }),
    'node_modules/react-native/Libraries/Image/AssetRegistry.js': "'use strict'\nmodule.exports = require('@react-native/assets-registry/registry')\n",
    'node_modules/@react-native/assets-registry/package.json': JSON.stringify({ name: '@react-native/assets-registry', version: '0.81.0' }),
    'node_modules/@react-native/assets-registry/registry.js': 'module.exports = { registerAsset: () => 1 }\n',
  }
  writeTree(tmp, files)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'], resources: ['png'] }
  const registry = ['node_modules/@react-native/assets-registry/registry.js', 'node_modules/react-native/Libraries/Image/AssetRegistry.js']

  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual(registry.filter((rel) => !bundle.sources.has(rel)), [], 'the registry and what it imports')
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), { './img/logo.png': 'img/logo.png' })
  t.assert.equal(bundle.imports.get('*').get('img/logo.png'), undefined, 'no edge from the asset, as the Metro plugin records none')
  t.assert.equal(importTarget(bundle, registry[1], '@react-native/assets-registry/registry'), registry[0])
  t.assert.equal(bundle.formats.get(registry[1]), 'generic-javascript', 'Metro\'s code: generic')
  t.assert.ok(registry.every((rel) => bundle.reason['bundle:metro'].includes(rel)))

  // Without an asset, none of it.
  const plain = await buildBundle({ ...options, entries: ['plain.js'] })
  t.assert.deepStrictEqual([...plain.sources.keys()], ['plain.js'])

  // Metro builds the asset's module past Babel, so no alias of Babel's redirects the registry.
  writeFileSync(join(tmp, 'aliases.json'), JSON.stringify({ 'react-native': 'react-native-web' }))
  mkdirSync(join(tmp, 'node_modules', 'react-native-web', 'Libraries', 'Image'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'react-native-web', 'package.json'), JSON.stringify({ name: 'react-native-web', version: '0.21.0' }))
  writeFileSync(join(tmp, 'node_modules', 'react-native-web', 'Libraries', 'Image', 'AssetRegistry.js'), 'module.exports = {}\n')
  const aliased = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.ok(aliased.sources.has(registry[1]), 'React Native\'s registry')
  t.assert.ok(!aliased.sources.has('node_modules/react-native-web/Libraries/Image/AssetRegistry.js'), 'not the alias\'s')
}))

test('buildBundle --metro carries react-native 0.87\'s asset registry, react-native/asset-registry, where it resolves', withTmp(async (t, tmp) => {
  // From 0.87, React Native's Metro config's registry is `react-native/asset-registry`, which react-native's
  // `exports` maps to src/asset-registry.js; 0.88 has no Libraries/Image/AssetRegistry left.
  jsProject(tmp, { 'index.js': "module.exports = require('./img/logo.png')\n" }, { name: 'app', version: '0.0.0' })
  const exports = { '.': './index.js', './asset-registry': './src/asset-registry.js', './package.json': './package.json' }
  writeTree(tmp, {
    'img/logo.png': '\x89PNG\r\n',
    'node_modules/react-native/package.json': JSON.stringify({ name: 'react-native', version: '0.88.1', exports }),
    'node_modules/react-native/index.js': 'module.exports = {}\n',
    'node_modules/react-native/src/asset-registry.js': "export * from './private/assets/AssetRegistry'\n",
    'node_modules/react-native/src/private/assets/AssetRegistry.js': "export { registerAsset, getAssetByID } from '@react-native/assets-registry/registry'\n",
    'node_modules/@react-native/assets-registry/package.json': JSON.stringify({ name: '@react-native/assets-registry', version: '0.88.1' }),
    'node_modules/@react-native/assets-registry/registry.js': 'module.exports = { registerAsset: () => 1, getAssetByID: () => null }\n',
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'], resources: ['png'] }
  const registry = [
    'node_modules/react-native/src/asset-registry.js',
    'node_modules/react-native/src/private/assets/AssetRegistry.js',
    'node_modules/@react-native/assets-registry/registry.js',
  ]

  const bundle = await buildBundle(options)
  t.assert.deepStrictEqual(registry.filter((rel) => !bundle.sources.has(rel)), [], 'the registry and what it re-exports')
  t.assert.ok(registry.every((rel) => bundle.reason['bundle:metro'].includes(rel)), 'each a file the app ships')
  t.assert.equal(bundle.imports.get('*').get('img/logo.png'), undefined, 'no edge from the asset')
  t.assert.equal(importTarget(bundle, registry[0], './private/assets/AssetRegistry'), registry[1])
  t.assert.equal(bundle.formats.get(registry[0]), 'generic-javascript', 'Metro\'s code: generic')

  // 0.87 still has the old module: not carried, as Metro's config requires the new one.
  const legacy = 'node_modules/react-native/Libraries/Image/AssetRegistry.js'
  writeTree(tmp, { [legacy]: "module.exports = require('@react-native/assets-registry/registry')\n" })
  const both = await buildBundle(options)
  t.assert.deepStrictEqual(registry.filter((rel) => !both.sources.has(rel)), [], 'the registry and what it re-exports')
  t.assert.ok(!both.sources.has(legacy), 'not the old registry')

  // A react-native whose `exports` doesn't map it: the old module, as before 0.87.
  writeFileSync(join(tmp, 'node_modules', 'react-native', 'package.json'), JSON.stringify({ name: 'react-native', version: '0.86.0' }))
  const old = await buildBundle(options)
  t.assert.ok(old.sources.has(legacy) && old.reason['bundle:metro'].includes(legacy), 'the old registry')
  t.assert.ok(!old.sources.has(registry[0]), 'not the new one')
}))

// --- the empty module under --metro --------------------------------------------------------
//
// A disabled import (a `browser`/`react-native` map entry set to `false`) resolves, under --metro, to
// Metro's own empty module where the project installs metro-runtime and that file is in fact empty,
// as Metro (and so the Metro plugin) resolves it; else to the synthetic .stasis/empty-module.js.

const METRO_EMPTY = 'node_modules/metro-runtime/src/modules/empty-module.js'

// An app requiring `dis`, whose browser map disables ./gone.js and leftpad, with metro-runtime's
// empty-module.js holding `emptySource` (none where undefined); under .pnpm, linked into
// node_modules, with `pnpm`.
const metroEmptyProject = (dir, emptySource, { pnpm = false } = {}) => {
  mkdirSync(join(dir, 'node_modules', 'dis'), { recursive: true })
  jsProject(dir, { 'index.js': "require('dis')\n" }, { name: 'app', version: '0.0.0' })
  writeFileSync(join(dir, 'node_modules', 'dis', 'package.json'), JSON.stringify({ name: 'dis', version: '1.0.0', main: 'index.js', browser: { './gone.js': false, leftpad: false } }))
  writeFileSync(join(dir, 'node_modules', 'dis', 'index.js'), "require('./gone.js')\nrequire('leftpad')\n")
  if (emptySource === undefined) return
  const runtime = join(dir, 'node_modules', ...(pnpm ? ['.pnpm', 'metro-runtime@0.87.0', 'node_modules'] : []), 'metro-runtime')
  mkdirSync(join(runtime, 'src', 'modules'), { recursive: true })
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: 'metro-runtime', version: '0.87.0' }))
  writeFileSync(join(runtime, 'src', 'modules', 'empty-module.js'), emptySource)
  if (pnpm) symlinkSync(join('.pnpm', 'metro-runtime@0.87.0', 'node_modules', 'metro-runtime'), join(dir, 'node_modules', 'metro-runtime'), 'dir')
}

// What `dis`'s two disabled imports resolve to.
const disabledTargets = (bundle) => {
  const edges = [...bundle.imports.values()].map((m) => m.get('node_modules/dis/index.js')).find(Boolean)
  return [edges.get('./gone.js'), edges.get('leftpad')]
}

const metroOptions = (cwd) => ({ cwd, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] })

test('buildBundle --metro resolves a disabled import to metro-runtime\'s empty module where it is empty', withTmp(async (t, tmp) => {
  // Empty after trimming: nothing, or a lone "use strict" directive (metro-runtime ships `"use strict";`).
  await Promise.all(['"use strict";\n', "  'use strict'  \n\n", ''].map(async (source, i) => {
    const dir = join(tmp, `case${i}`)
    metroEmptyProject(dir, source)
    const bundle = await buildBundle(metroOptions(dir))
    t.assert.deepStrictEqual(disabledTargets(bundle), [METRO_EMPTY, METRO_EMPTY], JSON.stringify(source))
    // Carried as the file it is, in metro-runtime's own package, and the synthetic one not at all.
    t.assert.equal(bundle.sources.get(METRO_EMPTY), source)
    t.assert.equal(bundle.formats.get(METRO_EMPTY), 'generic-javascript')
    t.assert.equal(bundle.modules.get('node_modules/metro-runtime').name, 'metro-runtime')
    t.assert.ok(!bundle.sources.has('.stasis/empty-module.js'))
  }))
  // pnpm links metro-runtime into node_modules: the file is carried by its real path, as the scan
  // carries every file it reaches.
  const linked = join(tmp, 'pnpm')
  metroEmptyProject(linked, '"use strict";\n', { pnpm: true })
  const real = 'node_modules/.pnpm/metro-runtime@0.87.0/node_modules/metro-runtime/src/modules/empty-module.js'
  t.assert.deepStrictEqual(disabledTargets(await buildBundle(metroOptions(linked))), [real, real])
}))

test('buildBundle --metro resolves an asset to its scale variant where only that exists, as Metro does', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "require('./img/logo.png')\n" }, { name: 'app', version: '0.0.0' })
  mkdirSync(join(tmp, 'img'))
  writeFileSync(join(tmp, 'img', 'logo@3x.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'], resources: ['png'] })
  t.assert.equal(importTarget(bundle, 'index.js', './img/logo.png'), 'img/logo@3x.png')
  t.assert.equal(bundle.formats.get('img/logo@3x.png'), 'resource:base64')
  // --mainFields resolves as esbuild does: no file of that name, so no edge.
  const fields = await buildBundle({ cwd: tmp, entries: ['index.js'], mainFields: ['main'], resources: ['png'] })
  t.assert.equal(fields.imports.get('*')?.get('index.js')?.get('./img/logo.png'), undefined)
  t.assert.ok(!fields.sources.has('img/logo@3x.png'))
}))

test('buildBundle --metro carries each asset\'s other scales and platform files, as Metro reads them, with no edge', withTmp(async (t, tmp) => {
  // Metro builds `require('./img/logo.png')` from every scale of it in its directory (its `scales` and
  // `hash`) and copies them all out: those for the platform where there are any, else the generic
  // ones (getAbsoluteAssetRecord). Another type, another name or another platform's is no file of it.
  jsProject(tmp, { 'index.js': "require('./img/logo.png')\nrequire('./img/icon.png')\n" }, { name: 'app', version: '0.0.0' })
  mkdirSync(join(tmp, 'img'))
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  for (const name of ['logo.png', 'logo@2x.png', 'logo@3x.png', 'logo.svg', 'other.png', 'icon.png', 'icon.android.png', 'icon@3x.android.png']) {
    writeFileSync(join(tmp, 'img', name), png)
  }
  const options = { cwd: tmp, entries: ['index.js'], metro: true, resources: ['png', 'svg'] }
  const scales = ['img/logo.png', 'img/logo@2x.png', 'img/logo@3x.png']
  const ios = await buildBundle({ ...options, platforms: ['ios'] })
  t.assert.deepStrictEqual([...ios.sources.keys()].filter((f) => f.startsWith('img/')).toSorted(), [...scales, 'img/icon.png'].toSorted())
  for (const f of scales) t.assert.equal(ios.formats.get(f), 'resource:base64', f)
  t.assert.deepStrictEqual(Object.fromEntries(ios.imports.get('*').get('index.js')), { './img/icon.png': 'img/icon.png', './img/logo.png': 'img/logo.png' })
  t.assert.ok(['img/logo@2x.png', 'img/logo@3x.png'].every((f) => ios.reason['bundle:metro'].includes(f)))
  const android = await buildBundle({ ...options, platforms: ['android'] })
  t.assert.deepStrictEqual([...android.sources.keys()].filter((f) => f.startsWith('img/')).toSorted(), [...scales, 'img/icon.android.png', 'img/icon.png', 'img/icon@3x.android.png'].toSorted())

  // A scale linked in is carried by the name Metro reads it by, with its target's bytes; one linked
  // from outside the project is passed over.
  mkdirSync(join(tmp, 'shared'))
  writeFileSync(join(tmp, 'shared', 'mid.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]))
  symlinkSync(join('..', 'shared', 'mid.png'), join(tmp, 'img', 'logo@0.75x.png'))
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  writeFileSync(join(outside, 'big.png'), png)
  symlinkSync(join(outside, 'big.png'), join(tmp, 'img', 'logo@5x.png'))
  const linked = await buildBundle({ ...options, platforms: ['ios'] })
  t.assert.deepStrictEqual([...linked.sources.keys()].filter((f) => f.endsWith('.png')).toSorted(), [...scales, 'img/icon.png', 'img/logo@0.75x.png'].toSorted())
  t.assert.deepStrictEqual(Buffer.from(linked.sources.get('img/logo@0.75x.png'), 'base64'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]))
}))

test('buildBundle --metro keeps .stasis/empty-module.js where metro-runtime\'s is missing or not empty, as --mainFields does', withTmp(async (t, tmp) => {
  const synthetic = ['.stasis/empty-module.js', '.stasis/empty-module.js']
  await Promise.all([undefined, "module.exports = 'not empty'\n", '"use strict";\nexports.x = 1\n'].map(async (source, i) => {
    const dir = join(tmp, `case${i}`)
    metroEmptyProject(dir, source)
    const bundle = await buildBundle(metroOptions(dir))
    t.assert.deepStrictEqual(disabledTargets(bundle), synthetic, JSON.stringify(source))
    t.assert.equal(bundle.sources.get('.stasis/empty-module.js'), '')
    // Code of Metro's, as metro-runtime's is.
    t.assert.equal(bundle.formats.get('.stasis/empty-module.js'), 'generic-javascript')
    t.assert.ok(!bundle.sources.has(METRO_EMPTY))
  }))
  // Only Metro resolves to its own: --mainFields keeps the synthetic one beside an empty metro-runtime file.
  const fields = join(tmp, 'fields')
  metroEmptyProject(fields, '"use strict";\n')
  t.assert.deepStrictEqual(disabledTargets(await buildBundle({ cwd: fields, entries: ['index.js'], mainFields: ['browser', 'main'] })), synthetic)
}))

cliTest('CLI: bundle --metro carries reached assets only with --resources (binary -> base64, text -> resource)', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nimport icon from './icon.svg'\nexport const assets = [logo, icon]\n" })
  writeAssets(tmp)
  const outPath = join(tmp, 'out.br')

  const noRes = await runCli(['bundle', '--metro', '--platforms=ios,android', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noRes.status, 0, 'a reached asset must fail closed without --resources')
  t.assert.match(noRes.stderr, /\.\/logo\.png from index\.js resolves to logo\.png, which a source bundle can't carry/)
  t.assert.ok(!existsSync(outPath))

  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', '--resources=png,svg', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'index.js', 'logo.png'],
    'both assets must be carried alongside the entry')
  // Byte-derived formats: binary -> base64, UTF-8 -> verbatim resource.
  t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
  t.assert.equal(bundle.formats.get('icon.svg'), 'resource')
  t.assert.equal(bundle.sources.get('logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'))
  t.assert.match(bundle.sources.get('icon.svg'), /<svg xmlns/u)
  // The import edges to the assets are recorded.
  const edges = [...bundle.imports.values()].map((m) => m.get('index.js')).find(Boolean)
  t.assert.equal(edges.get('./logo.png'), 'logo.png')
  t.assert.equal(edges.get('./icon.svg'), 'icon.svg')
}))

cliTest('CLI: bundle (plain, no --metro) --resources carries a reached asset', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nexport const app = logo\n" })
  writeAssets(tmp)
  const outPath = join(tmp, 'out.br')

  const noRes = await runCli(['bundle', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.notEqual(noRes.status, 0, 'plain path must also fail closed on a reached asset without --resources')
  t.assert.match(noRes.stderr, /which a source bundle can't carry/)

  const r = await runCli(['bundle', '--resources=png', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', 'logo.png'])
  t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
}))

cliTest('CLI: stasis bundle takes resources from stasis.config.json, for its entries\' builds too, an entry\'s own replacing it', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nexport const app = logo\n" })
  writeAssets(tmp)
  const outPath = join(tmp, 'out.br')
  const entries = (options) => ({ entries: { 'index.js': options } })
  for (const [config, args] of [[{}, ['index.js']], [entries({}), []], [entries({ mainFields: 'main' }), []]]) {
    const what = JSON.stringify(config)
    writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png'], ...config }))
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const r = await runCli(['bundle', `--output=${outPath}`, ...args], { cwd: tmp })
    t.assert.equal(r.status, 0, `${what}: ${r.stderr}`)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
    t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64', what)
  }
  for (const options of [{ resources: ['svg'] }, { resources: ['svg'], mainFields: 'main' }]) {
    writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png'], ...entries(options) }))
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const r = await runCli(['bundle', `--output=${outPath}`], { cwd: tmp })
    t.assert.notEqual(r.status, 0, JSON.stringify(options))
    t.assert.match(r.stderr, /logo\.png, which a source bundle can't carry/)
  }
}))

// Vite's svgr `?react` (and its own `?url`, `?raw`), which Node's resolution of a path never drops.
test('buildBundle resolves an import\'s query as Vite does, as Node and --mainFields, not --metro', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.jsx': "import Logo from './icon.svg?react'\nimport url from './icon.svg?url'\nexport const App = () => <Logo src={url} />\n" })
  writeAssets(tmp)
  const edgesOf = (bundle) => Object.fromEntries([...bundle.imports.values()].map((m) => m.get('index.jsx')).find(Boolean))
  await Promise.all([{}, { mainFields: ['browser', 'module', 'main'] }].map(async (options) => {
    const bundle = await buildBundle({ cwd: tmp, entries: ['index.jsx'], jsx: true, resources: ['svg'], ...options })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'index.jsx'])
    t.assert.equal(bundle.formats.get('icon.svg'), 'resource')
    t.assert.deepStrictEqual(edgesOf(bundle), { './icon.svg?react': 'icon.svg', './icon.svg?url': 'icon.svg' })
    // What it names is held to --resources as an import of it is.
    await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['index.jsx'], jsx: true, resources: [], ...options }),
      /\.\/icon\.svg\?react from index\.jsx resolves to icon\.svg, which a source bundle can't carry/)
  }))
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['index.jsx'], jsx: true, resources: ['svg'], metro: true, platforms: ['ios'] }),
    /unresolved import \.\/icon\.svg\?react from index\.jsx \(MODULE_NOT_FOUND\)/)
}))

// Behind an import() or a require() too, where a miss would only warn, the bundle building without the file.
test('buildBundle resolves a query behind an import() or require() as a static import\'s, held to --resources alike', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'lazy.js': "export const Logo = () => import('./icon.svg?svgr')\n", 'raw.cjs': "module.exports = require('./icon.svg?raw')\n" })
  writeAssets(tmp)
  const edgesOf = (bundle) => Object.fromEntries([...bundle.imports.values()].flatMap((byParent) => [...byParent].flatMap(([parent, specs]) => [...specs].map(([spec, file]) => [`${parent} ${spec}`, file]))))
  await Promise.all([{}, { mainFields: ['browser', 'module', 'main'] }].map(async (options) => {
    const bundle = await buildBundle({ cwd: tmp, entries: ['lazy.js', 'raw.cjs'], resources: ['svg'], ...options })
    t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'lazy.js', 'raw.cjs'])
    t.assert.deepStrictEqual(edgesOf(bundle), { 'lazy.js ./icon.svg?svgr': 'icon.svg', 'raw.cjs ./icon.svg?raw': 'icon.svg' })
    await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['lazy.js', 'raw.cjs'], resources: [], ...options }),
      /\.\/icon\.svg\?svgr from lazy\.js resolves to icon\.svg, which a source bundle can't carry/)
  }))
}))

cliTest('CLI: bundle carries the native addons a require() names by a path spelled in part, as resources', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'index.js': 'const target = `${process.platform}-${process.arch}`\nmodule.exports = require(`./native/lib_${target}_nodejs.node`)\n',
    'literal.js': "module.exports = require('./native/lib_linux-x64_nodejs.node')\n",
  }, { name: 'natives', version: '0.0.0' })
  const addon = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe])
  writeTree(tmp, { 'native/lib_linux-x64_nodejs.node': addon, 'native/lib_darwin-arm64_nodejs.node': 'not an addon, but named as one\n', 'native/other.node': addon })
  const outPath = join(tmp, 'out.br')
  const lockPath = join(tmp, 'out.lock.json')

  // With no --resources: every file the path can name, for every target at once.
  const r = await runCli(['bundle', `--output=${outPath}`, `--lockfile=${lockPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /unresolved/)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const natives = ['native/lib_darwin-arm64_nodejs.node', 'native/lib_linux-x64_nodejs.node']
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['index.js', ...natives])
  t.assert.equal(bundle.formats.get('native/lib_linux-x64_nodejs.node'), 'resource:base64')
  t.assert.equal(bundle.sources.get('native/lib_linux-x64_nodejs.node'), addon.toString('base64'))
  t.assert.equal(bundle.formats.get('native/lib_darwin-arm64_nodejs.node'), 'resource')
  // Each an edge of the specifier that spells it, which a run asks for.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('index.js')), Object.fromEntries(natives.map((name) => [`./${name}`, name])))
  const lockfile = Lockfile.parse(readFileSync(lockPath, 'utf8'))
  t.assert.deepStrictEqual(Object.keys(lockfile.modules.get('.').files).toSorted(), ['index.js', ...natives])

  // A browser or React Native target loads no native addon.
  const fields = await runCli(['bundle', '--mainFields=main', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(fields.status, 0, `stderr: ${fields.stderr}`)
  t.assert.match(fields.stderr, /require <dynamic> from index\.js \(dynamic\)/)
  t.assert.deepStrictEqual([...Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8')).sources.keys()], ['index.js'])

  // One spelled whole is carried as well, with no --resources either.
  const literal = await runCli(['bundle', `--output=${outPath}`, 'literal.js'], { cwd: tmp })
  t.assert.equal(literal.status, 0, `stderr: ${literal.stderr}`)
  const spelled = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...spelled.sources.keys()].toSorted(), ['literal.js', 'native/lib_linux-x64_nodejs.node'])
  t.assert.equal(spelled.formats.get('native/lib_linux-x64_nodejs.node'), 'resource:base64')
  // But for a browser or React Native target, by --resources alone.
  const literalFields = await runCli(['bundle', '--mainFields=main', `--output=${outPath}`, 'literal.js'], { cwd: tmp })
  t.assert.notEqual(literalFields.status, 0)
  t.assert.match(literalFields.stderr, /\.\/native\/lib_linux-x64_nodejs\.node from literal\.js resolves to native\/lib_linux-x64_nodejs\.node, which a source bundle can't carry/)
  const allowed = await runCli(['bundle', '--mainFields=main', '--resources=node', `--output=${outPath}`, 'literal.js'], { cwd: tmp })
  t.assert.equal(allowed.status, 0, `stderr: ${allowed.stderr}`)
  t.assert.deepStrictEqual([...Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8')).sources.keys()].toSorted(), ['literal.js', 'native/lib_linux-x64_nodejs.node'])
}))

cliTest('CLI: bundle carries the WASM a require.resolve() names, as a native addon, with no --resources, and a load resolves it', withTmp(async (t, tmp) => {
  // @workflow/next's loader, which resolves the SWC plugin @swc/core loads by that path.
  jsProject(tmp, { 'loader.cjs': "const plugin = require.resolve('@workflow/swc-plugin')\nconsole.log(require('node:path').basename(plugin), require('node:fs').readFileSync(plugin, 'hex'))\n" })
  writeTree(tmp, {
    'node_modules/@workflow/swc-plugin/package.json': JSON.stringify({ name: '@workflow/swc-plugin', version: '1.0.0', type: 'module', main: 'swc_plugin_workflow.wasm', exports: { '.': './swc_plugin_workflow.wasm' } }),
    'node_modules/@workflow/swc-plugin/swc_plugin_workflow.wasm': '\0asm',
  })
  const outPath = join(tmp, 'out.br')
  const bundled = await runCli(['bundle', `--output=${outPath}`, 'loader.cjs'], { cwd: tmp })
  t.assert.equal(bundled.status, 0, `stderr: ${bundled.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const wasm = 'node_modules/@workflow/swc-plugin/swc_plugin_workflow.wasm'
  t.assert.equal(bundle.formats.get(wasm), 'resource')
  t.assert.deepStrictEqual(Object.fromEntries(bundle.imports.get('*').get('loader.cjs')), { '@workflow/swc-plugin': wasm })
  // Resolved from the bundle, as a native addon is.
  const loaded = await runCli(['run', '--lock=ignore', '--bundle=load', `--bundle-file=${outPath}`, 'loader.cjs'], { cwd: tmp })
  t.assert.equal(loaded.status, 0, `stderr: ${loaded.stderr}`)
  t.assert.match(loaded.stdout, /^swc_plugin_workflow\.wasm 0061736d$/m)
}))

// `answer() -> 42`, with bytes that are no UTF-8 as a real module's are.
const ANSWER_WASM = Buffer.from('0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b0003016e80', 'hex')

cliTest('CLI: a WASM module an import loads is bundled, captured and served from the bundle, with no --resources', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { answer } from './m.wasm'\nimport source mod from './m.wasm'\nconsole.log(answer(), new WebAssembly.Instance(mod).exports.answer())\n" })
  writeFileSync(join(tmp, 'm.wasm'), ANSWER_WASM)
  const outputs = ['scanned.br', 'captured.br']
  const bundled = await runCli(['bundle', '--output=scanned.br', 'index.js'], { cwd: tmp })
  t.assert.equal(bundled.status, 0, `stderr: ${bundled.stderr}`)
  const captured = await runCli(['run', '--lock=ignore', '--bundle=add', '--bundle-file=captured.br', 'index.js'], { cwd: tmp })
  t.assert.equal(captured.status, 0, `stderr: ${captured.stderr}`)
  t.assert.equal(captured.stdout.trim(), '42 42')
  for (const output of outputs) t.assert.equal(Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, output))).toString('utf8')).formats.get('m.wasm'), 'resource:base64', output)
  // Its bytes the bundle's, not the disk's.
  rmSync(join(tmp, 'm.wasm'))
  for (const output of outputs) {
    // eslint-disable-next-line no-await-in-loop -- one load per bundle
    const loaded = await runCli(['run', '--lock=ignore', '--bundle=load', `--bundle-file=${output}`, 'index.js'], { cwd: tmp })
    t.assert.equal(loaded.status, 0, `${output}: ${loaded.stderr}`)
    t.assert.equal(loaded.stdout.trim(), '42 42', output)
  }
}))

cliTest('CLI: a run records a WASM module an import loads in its lockfile and bundle, and a frozen load serves it', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'p.js': "import * as m from './m.wasm'\nconsole.log('ok', Object.keys(m))\n" })
  // An empty module, its bytes valid UTF-8: a `resource` as text, not `resource:base64`, served back as the same bytes.
  const wasm = Buffer.from('0061736d01000000', 'hex')
  writeFileSync(join(tmp, 'm.wasm'), wasm)
  const captured = await runCli(['run', '--lock=add', '--bundle=add', '--bundle-file=p.br', 'p.js'], { cwd: tmp })
  t.assert.equal(captured.status, 0, `stderr: ${captured.stderr}`)
  t.assert.equal(captured.stdout.trim(), 'ok []')
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'p.br'))).toString('utf8'))
  t.assert.equal(bundle.formats.get('m.wasm'), 'resource')
  t.assert.deepStrictEqual(Buffer.from(bundle.sources.get('m.wasm')), wasm)
  t.assert.equal(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8')).formats.get('m.wasm'), 'resource')
  // The lockfile attests the bytes the bundle serves, with none on disk.
  rmSync(join(tmp, 'm.wasm'))
  const loaded = await runCli(['run', '--lock=frozen', '--bundle=load', '--bundle-file=p.br', 'p.js'], { cwd: tmp })
  t.assert.equal(loaded.status, 0, `stderr: ${loaded.stderr}`)
  t.assert.equal(loaded.stdout.trim(), 'ok []')
}))

cliTest('CLI: a WASM module\'s own imports are bundled, and a load links them from the bundle', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { run } from './m.wasm'\nconsole.log(run())\n", 'dep.js': 'export const answer = () => 42\n' })
  // `run() -> answer()`, `answer` imported from `./dep.js`.
  writeFileSync(join(tmp, 'm.wasm'), Buffer.from('0061736d010000000105016000017f021301082e2f6465702e6a7306616e737765720000030201000707010372756e00010a0601040010000b', 'hex'))
  const bundled = await runCli(['bundle', '--output=scanned.br', 'index.js'], { cwd: tmp })
  t.assert.equal(bundled.status, 0, `stderr: ${bundled.stderr}`)
  t.assert.deepStrictEqual([...Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'scanned.br'))).toString('utf8')).sources.keys()].toSorted(), ['dep.js', 'index.js', 'm.wasm'])
  rmSync(join(tmp, 'm.wasm'))
  rmSync(join(tmp, 'dep.js'))
  const loaded = await runCli(['run', '--lock=ignore', '--bundle=load', '--bundle-file=scanned.br', 'index.js'], { cwd: tmp })
  t.assert.equal(loaded.status, 0, `stderr: ${loaded.stderr}`)
  t.assert.equal(loaded.stdout.trim(), '42')
}))

cliTest('CLI: bundle refuses a WASM module an import instantiates under two URLs, which Node keeps apart', withTmp(async (t, tmp) => {
  jsProject(tmp, { 'index.js': "import { answer as a } from './m.wasm?a'\nimport { answer as b } from './m.wasm?b'\nconsole.log(a(), b())\n" })
  writeFileSync(join(tmp, 'm.wasm'), ANSWER_WASM)
  const bundled = await runCli(['bundle', '--output=out.br', 'index.js'], { cwd: tmp })
  t.assert.notEqual(bundled.status, 0)
  t.assert.match(bundled.stderr, /unresolved import \.\/m\.wasm\?b from index\.js \(a WASM module an import instantiates under another URL too/)
}))

cliTest('CLI: run refuses a JS module, or a WASM module\'s second instance, at a URL with a query or fragment, as bundle does', withTmp(async (t, tmp) => {
  jsProject(tmp, {
    'a.js': 'export const a = 1\n',
    'query.js': "import { a } from './a.js?x'\nconsole.log(a)\n",
    'fragment.js': "import { a } from './a.js#x'\nconsole.log(a)\n",
    'split.js': "import './m.wasm?module'\nimport './m.wasm'\n",
    // As Prisma's edge client imports its query compiler.
    'index.js': "import { a } from './a.js'\nimport { answer } from './m.wasm?module'\nconsole.log(a, answer())\nif (process.env.IMPORT) await import(new URL(process.env.IMPORT, import.meta.url))\n",
  })
  writeFileSync(join(tmp, 'm.wasm'), ANSWER_WASM)
  const capture = (entry) => runCli(['run', '--lock=ignore', '--bundle=add', `--bundle-file=${entry}.br`, entry], { cwd: tmp })
  const JS = 'a query or fragment on a JS or JSON module, which Node loads as a module of its own'
  const [captured] = await Promise.all([capture('index.js'), ...[
    ['query.js', `'./a.js?x' from query.js: ${JS}, and a bundle records a.js alone`],
    ['fragment.js', `'./a.js#x' from fragment.js: ${JS}, and a bundle records a.js alone`],
    ['split.js', "'./m.wasm' from split.js: a WASM module an import instantiates under another URL too, which Node loads as a module of its own (first as m.wasm?module), and a bundle records m.wasm alone"],
  ].map(async ([entry, refused]) => {
    const r = await capture(entry)
    t.assert.notEqual(r.status, 0, entry)
    t.assert.ok(r.stderr.includes(`stasis: can't record ${refused}`), r.stderr)
    t.assert.ok(!existsSync(join(tmp, `${entry}.br`)), entry)
  })])
  t.assert.equal(captured.status, 0, captured.stderr)
  t.assert.deepStrictEqual(Object.fromEntries([...Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'index.js.br'))).toString('utf8')).imports.values()][0].get('index.js')), { './a.js': 'a.js', './m.wasm?module': 'm.wasm' })

  rmSync(join(tmp, 'a.js'))
  rmSync(join(tmp, 'm.wasm'))
  const load = (env) => runCli(['run', '--lock=none', '--bundle=load', '--bundle-file=index.js.br', 'index.js'], { cwd: tmp, env: { ...cleanEnv, ...env } })
  const [loaded, wasmURL, jsURL] = await Promise.all([load({}), load({ IMPORT: './m.wasm?module' }), load({ IMPORT: './a.js?x' })])
  for (const r of [loaded, wasmURL]) {
    t.assert.equal(r.status, 0, r.stderr)
    t.assert.equal(r.stdout, '1 42\n')
  }
  t.assert.notEqual(jsURL.status, 0)
  t.assert.ok(jsURL.stderr.includes(`/a.js?x: ${JS}, and a bundle records the file alone`), jsURL.stderr)
}))

cliTest('CLI: run --dependencies --bundle=load refuses a dependency at a URL with a query, rather than reading it from disk', withTmp(async (t, tmp) => {
  mkdirSync(join(tmp, 'node_modules/pkg'), { recursive: true })
  jsProject(tmp, {
    'node_modules/pkg/package.json': '{ "name": "pkg", "version": "1.0.0" }',
    'node_modules/pkg/a.mjs': 'export const a = 1\n',
    'add.js': "import 'pkg/a.mjs'\n",
    'load.js': "import './node_modules/pkg/a.mjs?x'\n",
  })
  const run = (bundle, entry) => runCli(['run', '--dependencies', '--lock=ignore', `--bundle=${bundle}`, entry], { cwd: tmp })
  t.assert.equal((await run('add', 'add.js')).status, 0)
  const loaded = await run('load', 'load.js')
  t.assert.notEqual(loaded.status, 0)
  t.assert.ok(loaded.stderr.includes('/node_modules/pkg/a.mjs?x: a query or fragment on a JS or JSON module, which Node loads as a module of its own, and a bundle records the file alone'), loaded.stderr)
}))

cliTest('CLI: bundle --resources rejects a code extension and non-JS bundles', async (t) => {
  const code = await runCli(['bundle', '--resources=js', 'index.js'])
  t.assert.notEqual(code.status, 0)
  t.assert.match(code.stderr, /resources entry 'js' is a code extension/)

  const nonJs = await runCli(['bundle', '--resources=png', 'a.sol'])
  t.assert.notEqual(nonJs.status, 0)
  t.assert.match(nonJs.stderr, /--resources is only valid for JS bundles/)
})

test('buildBundle threads resources through to the scanner (programmatic API)', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'res-prog', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import icon from './icon.svg'\nexport const app = icon\n")
  writeFileSync(join(tmp, 'icon.svg'), '<svg/>\n')
  await t.assert.rejects(
    () => buildBundle({ cwd: tmp, entries: ['index.js'] }),
    /which a source bundle can't carry/,
    'default (no resources) must fail closed on a reached asset',
  )
  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], resources: ['svg'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['icon.svg', 'index.js'])
  t.assert.equal(bundle.formats.get('icon.svg'), 'resource')
}))

cliTest('CLI: bundle --metro --resources round-trips through its companion --lockfile (diff clean)', withTmp(async (t, tmp) => {
  // The lockfile attests the resource's RAW bytes (not the base64 string); diff of bundle vs
  // lockfile must report no differences, proving the resource:base64 round-trip is consistent.
  jsProject(tmp, { 'index.js': "import logo from './logo.png'\nexport const app = logo\n" })
  writeFileSync(join(tmp, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const out = join(tmp, 'out.br')
  const lock = join(tmp, 'out.lock.json')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', '--resources=png', `--lockfile=${lock}`, `--output=${out}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.ok(existsSync(out) && existsSync(lock))
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(out)).toString('utf8'))
  t.assert.equal(bundle.formats.get('logo.png'), 'resource:base64')
  t.assert.equal((await runCli(['diff', '--stat', out, lock])).status, 0, 'resource bytes must round-trip through the lockfile')
}))

cliTest('CLI: bundle --resources carries an extensionless allowlisted filename and ignores unreached extensions', withTmp(async (t, tmp) => {
  // classifyExtension falls back to the basename for extensionless files, so --resources=NOTICE
  // carries a reached `NOTICE` by name. `png` is allowlisted but nothing imports one -> it's a no-op.
  jsProject(tmp, { 'index.js': "import notice from './NOTICE'\nexport const app = notice\n" })
  writeFileSync(join(tmp, 'NOTICE'), 'all rights reserved\n')
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--resources=NOTICE,png', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['NOTICE', 'index.js'],
    'the extensionless allowlisted file is carried; the unreached png extension adds nothing')
  t.assert.equal(bundle.formats.get('NOTICE'), 'resource')
}))

cliTest('CLI: bundle --metro does not native-capture a package reached only for an asset', withTmp(async (t, tmp) => {
  // A node_modules package with a native ios/ file plus an asset; the entry imports ONLY the asset.
  // Importing an asset does not link a native module, so the package's ios/ surface must NOT be
  // captured (native capture follows the code/module graph, not --resources reaches).
  jsProject(tmp, { 'index.js': "import logo from 'asset-pkg/logo.png'\nexport const app = logo\n" })
  const pkg = join(tmp, 'node_modules', 'asset-pkg')
  mkdirSync(join(pkg, 'ios'), { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'asset-pkg', version: '1.0.0' }))
  writeFileSync(join(pkg, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(join(pkg, 'ios', 'Native.m'), '// native source\n')
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', '--metro', '--platforms=ios,android', '--resources=png', `--output=${outPath}`, 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const files = [...bundle.sources.keys()]
  t.assert.ok(files.includes('node_modules/asset-pkg/logo.png'), 'the imported asset itself is carried')
  t.assert.ok(!files.some((f) => f.endsWith('ios/Native.m')), 'the package native surface must not be captured for an asset-only reach')
}))

cliTest('CLI: bundle (JS) fails loudly when the oxc-parser dependency is missing', withTmp(async (t, tmp) => {
  // The original bug report's root cause: stasis installed without oxc-parser.
  // getParser()'s throw was caught by the per-file parse handler, so every file
  // scanned as a silent zero-edge leaf -- the CLI bundled just the entry and
  // exited 0 with no warning at all. The setup error must propagate with its
  // install hint instead. Exercised against a copy of stasis whose node_modules
  // carries only the zero-dep @exodus/stasis-core (so the moved-module shims
  // resolve), @exodus/stasis-plugins (whose native walk `--metro` imports, on the
  // core alone), @preventive/lockfile (whose TOML, .gitmodules and Cargo readers the
  // loaders import), @exodus/bytes (its dependency, and the loaders' UTF-8 decoder) and
  // the zero-dep @preventive/rn (Metro's resolution, which the resolvers import), so
  // the bundle command loads, but no oxc-parser, so the lazy lookup (createRequire
  // from src/scan.js) genuinely misses.
  const stasisCopy = join(tmp, 'stasis')
  mkdirSync(stasisCopy)
  for (const entry of ['bin', 'src']) cpSync(join(here, '..', 'stasis', entry), join(stasisCopy, entry), { recursive: true })
  cpSync(join(here, '..', 'stasis', 'package.json'), join(stasisCopy, 'package.json'))
  // Vendor the zero-dep core so the `@exodus/stasis-core/*` shims resolve;
  // oxc-parser is deliberately left out of this tree.
  const coreDest = join(stasisCopy, 'node_modules', '@exodus', 'stasis-core')
  mkdirSync(coreDest, { recursive: true })
  for (const entry of ['bin', 'src']) cpSync(join(here, '..', 'stasis-core', entry), join(coreDest, entry), { recursive: true })
  cpSync(join(here, '..', 'stasis-core', 'package.json'), join(coreDest, 'package.json'))
  const pluginsDest = join(stasisCopy, 'node_modules', '@exodus', 'stasis-plugins')
  mkdirSync(pluginsDest, { recursive: true })
  cpSync(join(here, '..', 'stasis-plugins', 'src'), join(pluginsDest, 'src'), { recursive: true })
  cpSync(join(here, '..', 'stasis-plugins', 'package.json'), join(pluginsDest, 'package.json'))
  // pnpm links them from its store: the real directories are what get copied.
  const lockfile = realpathSync(join(here, '..', 'stasis', 'node_modules', '@preventive', 'lockfile'))
  cpSync(lockfile, join(stasisCopy, 'node_modules', '@preventive', 'lockfile'), { recursive: true })
  cpSync(realpathSync(join(lockfile, '..', '..', '@exodus', 'bytes')), join(stasisCopy, 'node_modules', '@exodus', 'bytes'), { recursive: true })
  cpSync(realpathSync(join(here, '..', 'stasis', 'node_modules', '@preventive', 'rn')), join(stasisCopy, 'node_modules', '@preventive', 'rn'), { recursive: true })
  const proj = join(tmp, 'proj')
  mkdirSync(proj)
  jsProject(proj, { 'file.mjs': 'export * from "@noble/ciphers/_arx.js"\n' })

  const outPath = join(proj, 'out.br')
  const r = await spawnAsync(
    process.execPath,
    [join(stasisCopy, 'bin', 'stasis.js'), 'bundle', `--output=${outPath}`, 'file.mjs'],
    // NODE_PATH could expose an oxc-parser from elsewhere; blank it so the
    // lazy lookup genuinely misses regardless of the host environment.
    { encoding: 'utf-8', env: { ...cleanEnv, NODE_PATH: '' }, cwd: proj },
  )
  t.assert.notEqual(r.status, 0, 'must exit non-zero when the parser is missing')
  // getParser() no longer wraps the failure in a custom message (oxc-parser is a
  // regular dep now); a missing parser surfaces as Node's MODULE_NOT_FOUND, which
  // still names oxc-parser. The point of the test stands: it must fail loudly, not
  // silently bundle just the entry.
  t.assert.match(r.stderr, /oxc-parser/)
  t.assert.doesNotMatch(r.stderr, /Bundled \d+ files/, 'must not pretend a bundle was produced')
  t.assert.ok(!existsSync(outPath), 'no bundle must be written without a parser')
}))

cliTest('CLI: bundle (JS) honors Node module-syntax detection for ambiguous .js and the bundle loads', withTmp(async (t, tmp) => {
  // No "type" in package.json: plain node (detect-module) runs ESM-syntax .js
  // as ESM. The bundle used to record format=commonjs for dep.js, so loading
  // it died with "does not provide an export named ..." while plain node ran
  // the same entry fine.
  jsProject(tmp, {
    'entry.mjs': "import { x } from './dep.js'\nconsole.log(x)\n",
    'dep.js': 'export const x = 42\n',
  }, { name: 'detect-module', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.mjs'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.equal(decoded.formats['dep.js'], 'module',
    'ambiguous .js with module syntax must be recorded as ESM, matching plain node')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${outPath}`, 'entry.mjs'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, '42\n')
}))

cliTest('CLI: bundle (JS) detects module via top-level await in ambiguous .js and the bundle loads', withTmp(async (t, tmp) => {
  // Node's detector counts top-level await as module syntax; oxc's
  // hasModuleSyntax did not before 0.109. This lazy-load entry runs as ESM in plain node
  // but used to be bundled as format=commonjs -- a parse-error warning, exit
  // 0, then SyntaxError at load: the exact fail-open this branch removes.
  jsProject(tmp, {
    'entry.js': "const lazy = await import('./lazy.js')\nconsole.log('lazy', lazy.v)\n",
    'lazy.js': 'export const v = 42\n',
  }, { name: 'tla', version: '0.0.0' })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.doesNotMatch(r.stderr, /parse error/, 'a clean module re-parse must not surface as a parse error')
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.equal(decoded.formats['entry.js'], 'module',
    'TLA-only ambiguous .js must be recorded as ESM, matching plain node')

  const load = await runCli(
    ['run', '--lock=none', '--bundle=load', `--bundle-file=${outPath}`, 'entry.js'],
    { cwd: tmp },
  )
  t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
  t.assert.equal(load.stdout, 'lazy 42\n')
}))

cliTest('CLI: bundle (JS) still warns and writes the bundle for an unresolved require()', withTmp(async (t, tmp) => {
  // try/catch-able at runtime: the runtime loader never records this edge
  // either, and the user's catch handles the miss at load time exactly as it
  // handles MODULE_NOT_FOUND without a bundle. Must stay warn-only.
  jsProject(tmp, { 'entry.cjs': "try { require('not-installed-pkg') } catch {}\n" })
  const outPath = join(tmp, 'out.br')
  const r = await runCli(['bundle', `--output=${outPath}`, 'entry.cjs'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.match(r.stderr, /unresolved import\(s\); they will fall through at load time/)
  t.assert.match(r.stderr, /require not-installed-pkg from .*entry\.cjs \(MODULE_NOT_FOUND\)/)
  const decoded = JSON.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf-8'))
  t.assert.deepStrictEqual(Object.keys(decoded.sources['.'].files), ['entry.cjs'])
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

// --- Rust bundles ---

test('buildRustBundle produces a Bundle with sources, formats, imports, entries', async (t) => {
  const cwd = join(rustFixtures, 'basic')
  const bundle = await buildRustBundle({ cwd, entries: ['src/main.rs'] })

  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
  t.assert.deepStrictEqual([...bundle.entries], ['src/main.rs'])

  t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'rust-bundle')
  t.assert.equal(workspace.version, '0.0.0')
  t.assert.deepStrictEqual(Object.keys(workspace.files).toSorted(), ['src/foo.rs', 'src/main.rs'])

  t.assert.equal(bundle.formats.get('src/main.rs'), 'rust')
  t.assert.equal(bundle.formats.get('src/foo.rs'), 'rust')

  t.assert.deepStrictEqual([...bundle.imports.keys()], ['rust'])
  t.assert.equal(bundle.imports.get('rust').get('src/main.rs').get('mod foo'), 'src/foo.rs')
})

test('buildRustBundle records mod edges and crate:: use edges', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'use-crate'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/bar.rs', 'src/foo.rs', 'src/main.rs'])
  const main = bundle.imports.get('rust').get('src/main.rs')
  t.assert.equal(main.get('mod foo'), 'src/foo.rs')
  t.assert.equal(main.get('mod bar'), 'src/bar.rs')
  t.assert.equal(main.get('crate::foo::Greeter'), 'src/foo.rs')
  t.assert.equal(bundle.imports.get('rust').get('src/bar.rs').get('crate::foo::Greeter'), 'src/foo.rs')
})

test('buildRustBundle follows nested mods into stem subdirectories', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'nested'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['src/foo.rs', 'src/foo/bar.rs', 'src/main.rs'],
  )
  t.assert.equal(bundle.imports.get('rust').get('src/foo.rs').get('mod bar'), 'src/foo/bar.rs')
})

test('buildRustBundle follows mod.rs-style submodules', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'mod-rs'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(
    Object.keys(bundle.modules.get('.').files).toSorted(),
    ['src/foo/bar.rs', 'src/foo/mod.rs', 'src/main.rs'],
  )
})

test('buildRustBundle bundles from a lib.rs crate root', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'lib'), entries: ['src/lib.rs'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/bar.rs', 'src/foo.rs', 'src/lib.rs'])
  t.assert.equal(bundle.imports.get('rust').get('src/lib.rs').get('mod foo'), 'src/foo.rs')
  t.assert.equal(bundle.imports.get('rust').get('src/lib.rs').get('mod bar'), 'src/bar.rs')
})

test('buildRustBundle does not follow inline mods', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'inline-mod'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/main.rs', 'src/real.rs'])
})

test('buildRustBundle does not bundle external crates that are not vendored', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'external-crate'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['src/local.rs', 'src/main.rs'])
})

test('buildRustBundle collects a `cargo vendor` crate into its own bucket tagged `cargo`', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'with-vendored-crate'), entries: ['src/main.rs'] })

  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(), ['.', 'vendor/cool-lib'])

  // Workspace: the project's own code, no ecosystem.
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.ecosystem, undefined)
  t.assert.deepStrictEqual(Object.keys(workspace.files).toSorted(), ['src/main.rs', 'src/util.rs'])

  // Vendored crate: reached via `use cool_lib::…` (the on-disk package dir
  // hyphenates the crate's snake_case lib name), bucketed with name/version from
  // its Cargo.toml [package], and tagged `cargo`.
  const crate = bundle.modules.get('vendor/cool-lib')
  t.assert.equal(crate.name, 'cool-lib')
  t.assert.equal(crate.version, '0.4.2')
  t.assert.equal(crate.ecosystem, 'cargo')
  t.assert.deepStrictEqual(Object.keys(crate.files).toSorted(), ['src/inner.rs', 'src/lib.rs'])

  // The cross-crate dependency is recorded as a `use <crate>` edge to its root.
  t.assert.equal(
    bundle.imports.get('rust').get('src/main.rs').get('use cool_lib'),
    'vendor/cool-lib/src/lib.rs',
  )
})

test('buildRustBundle takes the workspace bucket name/version from package.json', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'with-package-json'), entries: ['src/main.rs'] })
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'rusty')
  t.assert.equal(workspace.version, '3.0.0')
})

test('buildRustBundle pulls the package\'s own lib in when main.rs uses it, bucketed by Cargo.toml', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'lib-bin'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/cli.rs', 'src/config.rs', 'src/lib.rs', 'src/main.rs'])
  t.assert.deepStrictEqual([...bundle.modules.keys()], ['.'])
  const workspace = bundle.modules.get('.')
  t.assert.equal(workspace.name, 'my-app')
  t.assert.equal(workspace.version, '0.1.0')
  t.assert.equal(workspace.ecosystem, undefined) // first-party: no ecosystem
  const imports = bundle.imports.get('rust')
  t.assert.equal(imports.get('src/main.rs').get('use my_app'), 'src/lib.rs')
  t.assert.equal(imports.get('src/lib.rs').get('mod cli'), 'src/cli.rs')
  t.assert.equal(imports.get('src/cli.rs').get('crate::config::Config'), 'src/config.rs')
})

test('buildRustBundle treats src/bin and tests entries as crate roots (sibling modules, own lib)', async (t) => {
  const bin = await buildRustBundle({ cwd: join(rustFixtures, 'lib-bin'), entries: ['src/bin/tool.rs'] })
  t.assert.deepStrictEqual([...bin.sources.keys()].toSorted(), ['src/bin/helper.rs', 'src/bin/tool.rs', 'src/cli.rs', 'src/config.rs', 'src/lib.rs'])
  t.assert.equal(bin.imports.get('rust').get('src/bin/tool.rs').get('mod helper'), 'src/bin/helper.rs')
  t.assert.equal(bin.imports.get('rust').get('src/bin/tool.rs').get('use my_app'), 'src/lib.rs')

  const it = await buildRustBundle({ cwd: join(rustFixtures, 'lib-bin'), entries: ['tests/smoke.rs'] })
  t.assert.deepStrictEqual([...it.sources.keys()].toSorted(), ['src/cli.rs', 'src/config.rs', 'src/lib.rs', 'tests/common/mod.rs', 'tests/helpers.rs', 'tests/smoke.rs'])
  t.assert.equal(it.imports.get('rust').get('tests/smoke.rs').get('mod common'), 'tests/common/mod.rs')
})

test('buildRustBundle follows Cargo path dependencies across a workspace, one bucket per member', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'workspace'), entries: ['crates/app/src/main.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'crates/app/src/local.rs', 'crates/app/src/main.rs', 'crates/tools/src/lib.rs', 'crates/util/src/detail.rs', 'crates/util/src/std_impl.rs', 'crates/util/src/util_lib.rs',
  ])
  const buckets = [...bundle.modules].map(([dir, m]) => [dir, m.name, m.version, m.ecosystem])
  t.assert.deepStrictEqual(buckets.toSorted(), [
    ['crates/app', 'app', '0.3.0', undefined], // version.workspace = true -> [workspace.package]
    ['crates/tools', 'dev-tools', '1.0.0', undefined], // reached as `tools` (package = "dev-tools")
    ['crates/util', 'util', '0.2.0', undefined], // workspace = true dep with a [lib] path
  ])
  const main = bundle.imports.get('rust').get('crates/app/src/main.rs')
  t.assert.equal(main.get('use util'), 'crates/util/src/util_lib.rs')
  t.assert.equal(main.get('use tools'), 'crates/tools/src/lib.rs')
  t.assert.equal(bundle.imports.get('rust').get('crates/util/src/util_lib.rs').get('mod detail'), 'crates/util/src/detail.rs')
})

test('buildRustBundle honours #[path] (crate root, non-root sibling, inside an inline module) and cfg_attr variants', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'path-attr'), entries: ['src/lib.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'src/de.rs', 'src/de/extra.rs', 'src/de/seed.rs', 'src/discouraged.rs', 'src/documented.rs', 'src/lib.rs', 'src/parse.rs', 'src/private/mod.rs',
    'src/raw/mod.rs', 'src/sys.rs', 'src/sys/unix.rs', 'src/sys/windows.rs',
  ])
  const lib = bundle.imports.get('rust').get('src/lib.rs')
  t.assert.equal(lib.get('mod __private'), 'src/private/mod.rs')
  t.assert.equal(lib.get('mod seed'), 'src/de/seed.rs')
  t.assert.equal(lib.get('mod raw::inner'), 'src/raw/mod.rs')
  t.assert.deepStrictEqual(Object.fromEntries(lib.get('mod sys')), { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs', '*': 'src/sys.rs' })
  t.assert.equal(bundle.imports.get('rust').get('src/parse.rs').get('mod discouraged'), 'src/discouraged.rs')
})

test('bundleCommand round-trips a cfg-keyed mod target through Bundle.parse', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(rustFixtures, 'path-attr'), entries: ['src/lib.rs'], output: outPath })
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const sys = parsed.imports.get('rust').get('src/lib.rs').get('mod sys')
  t.assert.ok(sys instanceof Map)
  t.assert.deepStrictEqual(Object.fromEntries(sys), { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs', '*': 'src/sys.rs' })
}))

test('buildRustBundle refuses a #[path] escaping the crate root as an unresolved module', async (t) => {
  await t.assert.rejects(
    () => buildRustBundle({ cwd: join(rustFixtures, 'path-attr-escape'), entries: ['src/main.rs'] }),
    /Rust bundle has unresolved modules[\s\S]*Unresolved module: mod evil from src\/main\.rs/u,
  )
})

test('buildRustBundle resolves a mod declared inside inline modules under their directories', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'inline-nested'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/main.rs', 'src/outer/deep/leaf.rs', 'src/outer/inner.rs'])
  const main = bundle.imports.get('rust').get('src/main.rs')
  t.assert.equal(main.get('mod outer::inner'), 'src/outer/inner.rs')
  t.assert.equal(main.get('mod outer::deep::leaf'), 'src/outer/deep/leaf.rs')
  t.assert.equal(main.get('outer::inner::go'), 'src/outer/inner.rs')
})

test('buildRustBundle leaves test/doc-only modules and the dev-deps they reach out of the bundle', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: join(rustFixtures, 'cfg-test'), entries: ['src/lib.rs'] }))
  t.assert.deepStrictEqual(warnings, ["[stasis] Rust features from a replay of the manifests, not cargo's resolver: no --cargo-target"])
  // Not bundled: src/tests/mod.rs, src/prop/strategies.rs, src/doc_only.rs, src/sys/mock.rs, src/maybe.rs (its feature
  // is off), vendor/proptest, vendor/quickcheck, serde's test helpers.
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'src/backend.rs', 'src/lib.rs', 'src/real.rs', 'src/sys/unix.rs', 'src/sys/windows.rs', 'vendor/serde/src/lib.rs',
  ])
  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(), ['.', 'vendor/serde'])
  const lib = bundle.imports.get('rust').get('src/lib.rs')
  t.assert.deepStrictEqual(Object.fromEntries(lib.get('mod sys')), { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs' })
  t.assert.equal(lib.get('mod backend'), 'src/backend.rs')
})

cliTest('CLI: bundle rejects --cargo for a non-Rust bundle', async (t) => {
  const r = await runCli(['bundle', '--cargo', 'main.sh'], { cwd: join(bashFixtures, 'basic') })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--cargo is only valid for Rust bundles/u)
})

test('buildBundle rejects --cargo for a non-Rust bundle', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'], cargo: true }),
    /--cargo is only valid for Rust bundles/u,
  )
})

cliTest('CLI: bundle rejects the --cargo-* feature flags for a non-Rust bundle, and an empty --cargo-features', async (t) => {
  const cwd = join(bashFixtures, 'basic')
  t.assert.match((await runCli(['bundle', '--cargo-features=x', 'main.sh'], { cwd })).stderr, /--cargo-features is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-no-default-features', 'main.sh'], { cwd })).stderr, /--cargo-no-default-features is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-all-features', 'main.sh'], { cwd })).stderr, /--cargo-all-features is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-target=host', 'main.sh'], { cwd })).stderr, /--cargo-target is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-manifests', 'main.sh'], { cwd })).stderr, /--cargo-manifests is only valid for Rust bundles/u)
  t.assert.match((await runCli(['bundle', '--cargo-workspace', 'main.sh'], { cwd })).stderr, /--cargo-workspace is only valid for Rust bundles/u)
  const empty = await runCli(['bundle', '--cargo-features=,', 'src/main.rs'], { cwd: join(rustFixtures, 'features') })
  t.assert.equal(empty.status, 1)
  t.assert.match(empty.stderr, /--cargo-features must list at least one feature/u)
  const target = await runCli(['bundle', '--cargo-target=x86_64 linux', 'src/main.rs'], { cwd: join(rustFixtures, 'features') })
  t.assert.equal(target.status, 1)
  t.assert.match(target.stderr, /--cargo-target must be a target triple or "host"/u)
})

cliTest('CLI: bundle --cargo-workspace takes the features of every workspace member, as `cargo build --workspace` does', withTmp(async (t, tmp) => {
  const pkg = (name, rest = '') => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`
  const files = {
    'Cargo.toml': '[workspace]\nmembers = ["shared", "tool"]\nresolver = "2"\n',
    'shared/Cargo.toml': pkg('shared', '\n[features]\nextra = []\n'),
    'shared/src/lib.rs': '#[cfg(feature = "extra")]\nmod extra;\n',
    'shared/src/extra.rs': '',
    'tool/Cargo.toml': pkg('tool', '\n[dependencies]\nshared = { path = "../shared", features = ["extra"] }\n'),
    'tool/src/main.rs': 'fn main() {}\n',
  }
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    writeFileSync(join(tmp, rel), text)
  }
  const bundled = async (...flags) => {
    const r = await runCli(['bundle', ...flags, '--output=out.br', 'shared/src/lib.rs'], { cwd: tmp })
    t.assert.equal(r.status, 0, r.stderr)
    return Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
  }
  t.assert.ok(!(await bundled()).sources.has('shared/src/extra.rs'))
  t.assert.ok((await bundled('--cargo-workspace')).sources.has('shared/src/extra.rs'))
}))

test('buildBundle rejects --cargo-target and --cargo-manifests for a non-Rust bundle', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'], cargoTarget: 'host' }),
    /--cargo-target is only valid for Rust bundles/u,
  )
  await t.assert.rejects(
    () => buildBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'], cargoManifests: true }),
    /--cargo-manifests is only valid for Rust bundles/u,
  )
})

cliTest('CLI: bundle --cargo-manifests adds the package manifest, lockfile and build script to a Rust bundle', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const cwd = rustFixture('includes')
  const plain = await runCli(['bundle', '-o', outPath, 'src/lib.rs'], { cwd })
  t.assert.equal(plain.status, 0, plain.stderr)
  t.assert.match(plain.stderr, /Bundled 7 files in 1 package/u)
  const withManifests = await runCli(['bundle', '--cargo-manifests', '-o', outPath, 'src/lib.rs'], { cwd })
  t.assert.equal(withManifests.status, 0, withManifests.stderr)
  t.assert.match(withManifests.stderr, /Bundled 11 files in 1 package/u)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.sources.keys()].toSorted(), [
    'Cargo.lock', 'Cargo.toml', 'README.md', 'build.rs', 'build/helper.rs', 'data/blob.bin', 'data/table.txt',
    'src/gated.rs', 'src/generated/consts.rs', 'src/lib.rs', 'src/macros.rs',
  ])
  t.assert.equal(parsed.formats.get('Cargo.toml'), 'resource')
  t.assert.equal(parsed.formats.get('build.rs'), 'rust')
  t.assert.equal(parsed.imports.get('rust').get('build.rs').get('mod helper'), 'build/helper.rs')
  t.assert.deepStrictEqual([...parsed.entries], ['src/lib.rs'])
}))

const hasRustc = spawnSync('rustc', ['--version'], { stdio: 'ignore' }).status === 0

cliTest('CLI: bundle --cargo-target keeps only the named target\'s #[cfg_attr(…, path)] variant', { skip: hasRustc ? false : 'rustc not on PATH' }, withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '--cargo-target=x86_64-unknown-linux-gnu', '-o', outPath, 'src/lib.rs'], { cwd: join(rustFixtures, 'path-attr') })
  t.assert.equal(r.status, 0, r.stderr)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.ok(parsed.sources.has('src/sys/unix.rs'))
  // Neither the windows variant nor the default `src/sys.rs`: the unix `#[path]` applies outright.
  t.assert.ok(!parsed.sources.has('src/sys/windows.rs'))
  t.assert.ok(!parsed.sources.has('src/sys.rs'))
  t.assert.equal(parsed.imports.get('rust').get('src/lib.rs').get('mod sys'), 'src/sys/unix.rs')
}))

cliTest('CLI: EXODUS_STASIS_DEBUG=1 prints the resolved Rust features per package', async (t) => {
  const r = await runCli(['bundle', '-o', '/dev/null', 'src/main.rs'], { cwd: join(rustFixtures, 'features'), env: { ...cleanEnv, EXODUS_STASIS_DEBUG: '1' } })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /^\[stasis\] Rust features \(manifest replay, target\), 6 packages:$/mu)
  t.assert.match(r.stderr, /^\[stasis\] Rust features \(manifest replay, host\), 0 packages:$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}app@0\.1\.0 \(\.\): default, fast$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}lib-a@0\.2\.0 \(crates\/lib-a\): default, extra, extra-dep, std$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}extra-dep@1\.0\.0 \(vendor\/extra-dep\): \(none\)$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}winnowish@0\.6\.1 \(vendor\/winnowish\): default, std$/mu)
  t.assert.match(r.stderr, /^\[stasis\] {3}winnowish@0\.5\.0 \(vendor\/winnowish-0\.5\.0\): default, std$/mu)
  const quiet = await runCli(['bundle', '-o', '/dev/null', 'src/main.rs'], { cwd: join(rustFixtures, 'features') })
  t.assert.doesNotMatch(quiet.stderr, /Rust features \(/u)
})

cliTest('CLI: bundle --cargo-features enables a root feature (repeatable, comma-separated)', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const cwd = join(rustFixtures, 'features')
  const plain = await runCli(['bundle', '-o', outPath, 'src/main.rs'], { cwd })
  t.assert.equal(plain.status, 0, plain.stderr)
  t.assert.match(plain.stderr, /Bundled 13 files in 6 packages/u)
  const withSerde = await runCli(['bundle', '--cargo-features=with-serde', '--cargo-features', 'fast,', '-o', outPath, 'src/main.rs'], { cwd })
  t.assert.equal(withSerde.status, 0, withSerde.stderr)
  t.assert.match(withSerde.stderr, /Bundled 17 files in 7 packages/u)
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.ok(parsed.sources.has('src/ser.rs'))
  t.assert.equal(parsed.modules.get('vendor/serde').ecosystem, 'cargo')
  const noDefault = await runCli(['bundle', '--cargo-no-default-features', '-o', outPath, 'src/main.rs'], { cwd })
  t.assert.equal(noDefault.status, 0, noDefault.stderr)
  t.assert.match(noDefault.stderr, /Bundled 12 files in 6 packages/u)
}))

test('buildRustBundle follows cfg_if!-style mods and tolerates macro-generated ones with no .rs file', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: join(rustFixtures, 'macro-mods'), entries: ['src/main.rs'] }))
  t.assert.deepStrictEqual(warnings, [])
  // The .md files behind serde_with's generate_guide! are docs, not modules: not bundled, not an error.
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/imp_other.rs', 'src/imp_unix.rs', 'src/main.rs', 'src/real.rs'])
  const main = bundle.imports.get('rust').get('src/main.rs')
  t.assert.equal(main.get('mod imp_unix'), 'src/imp_unix.rs')
  t.assert.equal(main.get('mod imp_other'), 'src/imp_other.rs')
})

test('buildRustBundle records edges for grouped/multi-line use trees, super::/self:: paths and one-line attributes', async (t) => {
  const bundle = await buildRustBundle({ cwd: join(rustFixtures, 'use-groups'), entries: ['src/main.rs'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'src/a.rs', 'src/after_string.rs', 'src/b.rs', 'src/config.rs', 'src/errors.rs', 'src/macros.rs', 'src/main.rs',
    'src/net/client.rs', 'src/net/mod.rs', 'src/net/server.rs', 'src/util.rs',
  ])
  const imports = bundle.imports.get('rust')
  const main = imports.get('src/main.rs')
  t.assert.equal(main.get('mod macros'), 'src/macros.rs') // `#[macro_use] mod macros;` on one line
  t.assert.equal(main.get('mod after_string'), 'src/after_string.rs') // after a `//` inside a string
  t.assert.equal(main.get('mod b'), 'src/b.rs') // after a nested block comment
  t.assert.ok(!main.has('mod ghost'))
  t.assert.equal(main.get('crate::config::Config'), 'src/config.rs') // `use crate::{a::B, c::D}`
  t.assert.equal(main.get('crate::errors::AppError'), 'src/errors.rs')
  t.assert.equal(main.get('crate::net::client::Client'), 'src/net/client.rs') // multi-line group
  t.assert.equal(main.get('crate::util::helper'), 'src/util.rs') // `as` rename
  t.assert.equal(main.get('crate::a'), 'src/a.rs') // glob
  t.assert.equal(imports.get('src/util.rs').get('super::config::Config'), 'src/config.rs')
  t.assert.equal(imports.get('src/net/mod.rs').get('self::client::Client'), 'src/net/client.rs')
  t.assert.equal(imports.get('src/net/client.rs').get('super::server::Server'), 'src/net/server.rs')
})

test('buildRustBundle follows a vendored crate\'s vendored dependency and records the edge (extern crate … as)', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: join(rustFixtures, 'vendored-transitive'), entries: ['src/main.rs'] }))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), [
    'src/main.rs', 'vendor/alpha/src/inner.rs', 'vendor/alpha/src/lib.rs', 'vendor/beta-lib/src/lib.rs', 'vendor/delta/src/lib.rs', 'vendor/gamma/src/lib.rs',
  ])
  t.assert.deepStrictEqual([...bundle.modules].map(([dir, m]) => [dir, m.name, m.version, m.ecosystem]).toSorted(), [
    ['.', 'rust-bundle', '0.0.0', undefined],
    ['vendor/alpha', 'alpha', '1.0.0', 'cargo'],
    ['vendor/beta-lib', 'beta-lib', '2.0.0', 'cargo'],
    ['vendor/delta', 'delta', '1.0.0', 'cargo'],
    ['vendor/gamma', 'gamma', '1.0.0', 'cargo'],
  ])
  const imports = bundle.imports.get('rust')
  t.assert.equal(imports.get('src/main.rs').get('use alpha'), 'vendor/alpha/src/lib.rs')
  t.assert.equal(imports.get('src/main.rs').get('use gamma'), 'vendor/gamma/src/lib.rs') // `use gamma;`
  t.assert.equal(imports.get('src/main.rs').get('use delta'), 'vendor/delta/src/lib.rs') // `use delta::{self, D};`
  t.assert.equal(imports.get('vendor/alpha/src/lib.rs').get('use beta_lib'), 'vendor/beta-lib/src/lib.rs')
  t.assert.equal(imports.get('vendor/alpha/src/lib.rs').get('crate::inner::x'), 'vendor/alpha/src/inner.rs')
  // `use missing_crate::Nope` is unresolved, but with a vendor/ dir present there is no `cargo vendor` hint.
  t.assert.ok(!warnings.some((w) => w.includes('cargo vendor')), warnings.join('\n'))
})

test('buildRustBundle bundles what is in-tree and hints at `cargo vendor` when deps are referenced with no vendor/ dir', async (t) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildRustBundle({ cwd: join(rustFixtures, 'no-vendor'), entries: ['src/main.rs'] }))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['src/a.rs', 'src/main.rs'])
  // Two short lines: the crates, then the remedy (no absolute path).
  const listed = warnings.find((w) => w.includes('referenced but not in the bundle'))
  t.assert.equal(listed, '[stasis] 2 crates referenced but not in the bundle: serde, syn') // not std, not the local module `a`
  const hint = warnings.find((w) => w.includes('cargo vendor'))
  t.assert.equal(hint, '[stasis] Registry dependencies are bundled only when vendored in-tree: run `cargo vendor` first.')
})

cliTest('CLI: bundle (rust) prints the `cargo vendor` hint to stderr and still exits 0', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/main.rs'], { cwd: join(rustFixtures, 'no-vendor') })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /^\[stasis\] 2 crates referenced but not in the bundle: serde, syn$/mu)
  t.assert.match(r.stderr, /^\[stasis\] Registry dependencies are bundled only when vendored in-tree: run `cargo vendor` first\.$/mu)
  t.assert.match(r.stderr, /Bundled 2 files in 1 package/u)
}))

test('buildRustBundle rejects an empty entry list', async (t) => {
  await t.assert.rejects(() => buildRustBundle({ cwd: join(rustFixtures, 'basic'), entries: [] }), /at least one entry/)
})

test('buildRustBundle rejects non-.rs entries', async (t) => {
  await t.assert.rejects(
    () => buildRustBundle({ cwd: join(rustFixtures, 'basic'), entries: ['src/main.js'] }),
    /not a \.rs file/,
  )
})

test('buildRustBundle throws when an entry is missing on disk', async (t) => {
  await t.assert.rejects(
    () => buildRustBundle({ cwd: join(rustFixtures, 'basic'), entries: ['src/nope.rs'] }),
    /Rust bundle has unresolved modules[\s\S]*nope\.rs/u,
  )
})

test('buildRustBundle throws on an unresolvable mod declaration', async (t) => {
  await t.assert.rejects(
    () => buildRustBundle({ cwd: join(rustFixtures, 'missing-mod'), entries: ['src/main.rs'] }),
    /Rust bundle has unresolved modules[\s\S]*Unresolved module: mod gone from src\/main\.rs/u,
  )
})

cliTest('CLI: bundle (rust) exits non-zero and writes no output on an unresolvable mod', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/main.rs'], { cwd: join(rustFixtures, 'missing-mod') })
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Rust bundle has unresolved modules/)
  t.assert.match(r.stderr, /mod gone/)
  t.assert.ok(!existsSync(outPath), 'output must not be written when bundling fails')
}))

test('bundleCommand writes a rust Bundle that round-trips through Bundle.parse', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(rustFixtures, 'use-crate'), entries: ['src/main.rs'], output: outPath })
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/main.rs'])
  t.assert.deepStrictEqual(Object.keys(parsed.modules.get('.').files).toSorted(), ['src/bar.rs', 'src/foo.rs', 'src/main.rs'])
  t.assert.equal(parsed.formats.get('src/main.rs'), 'rust')
  t.assert.equal(parsed.imports.get('rust').get('src/main.rs').get('mod foo'), 'src/foo.rs')
}))

cliTest('CLI: bundle writes a brotli-compressed Bundle for a .rs entry', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '-o', outPath, 'src/main.rs'], { cwd: join(rustFixtures, 'basic') })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  const buf = readFileSync(outPath)
  t.assert.notEqual(buf[0], 0x7b)
  const parsed = Bundle.parse(brotliDecompressSync(buf).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries], ['src/main.rs'])
  t.assert.equal(parsed.imports.get('rust').get('src/main.rs').get('mod foo'), 'src/foo.rs')
}))

cliTest('CLI: bundle rejects mixing .rs and .php entries', async (t) => {
  const r = await runCli(['bundle', 'a.rs', 'b.php'])
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /bundle entries must all be \.sol/)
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

test('buildRustBundle refuses a symlink whose target escapes the crate root', withTmp(async (t, tmp) => {
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'secret.rs'), 'pub fn s() {}\n')
    mkdirSync(join(tmp, 'src'))
    writeFileSync(join(tmp, 'src', 'main.rs'), 'mod foo;\n')
    symlinkSync(join(outside, 'secret.rs'), join(tmp, 'src', 'foo.rs'))
    await t.assert.rejects(
      () => buildRustBundle({ cwd: tmp, entries: ['src/main.rs'] }),
      /symlink escaping bundle root/,
    )
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}))

test('buildSolidityBundle refuses a symlink whose target escapes the bundle root', withTmp(async (t, tmp) => {
  const outside = mkdtempSync(join(tmpdir(), 'stasis-outside-'))
  try {
    writeFileSync(join(outside, 'Secret.sol'), '// SPDX-License-Identifier: MIT\n')
    writeFileSync(join(tmp, 'A.sol'), 'import "./link.sol";\n')
    symlinkSync(join(outside, 'Secret.sol'), join(tmp, 'link.sol'))
    await t.assert.rejects(
      () => buildSolidityBundle({ cwd: tmp, entries: ['A.sol'] }),
      /symlink escaping bundle root/,
    )
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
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

test('buildBundle dispatches .sol entries to the Solidity builder and returns an in-memory Bundle', async (t) => {
  const cwd = join(fixtures, 'basic')
  const bundle = await buildBundle({ cwd, entries: ['src/A.sol'] })
  t.assert.ok(bundle instanceof Bundle)
  const expected = await buildSolidityBundle({ cwd, entries: ['src/A.sol'] })
  t.assert.equal(bundle.serialize(), expected.serialize())
})

test('buildBundle passes the mapping file through to the Solidity builder', async (t) => {
  const cwd = join(fixtures, 'with-remappings-txt')
  const bundle = await buildBundle({ cwd, entries: ['src/A.sol'], mappingFile: 'remappings.txt' })
  t.assert.equal(
    bundle.imports.get('solidity').get('src/A.sol').get('@openzeppelin/contracts/utils/Math.sol'),
    'lib/openzeppelin-contracts/contracts/utils/Math.sol',
  )
  // mapping file itself must NOT appear in the bundle's files
  t.assert.ok(!Object.hasOwn(bundle.modules.get('.').files, 'remappings.txt'))
})

test('buildBundle dispatches .php, .sh, and .rs entries to their builders', async (t) => {
  const php = await buildBundle({ cwd: join(phpFixtures, 'basic'), entries: ['src/A.php'] })
  t.assert.ok(php instanceof Bundle)
  t.assert.equal(php.formats.get('src/A.php'), 'php')

  const bash = await buildBundle({ cwd: join(bashFixtures, 'basic'), entries: ['main.sh'] })
  t.assert.ok(bash instanceof Bundle)
  t.assert.equal(bash.formats.get('main.sh'), 'shell')

  const rust = await buildBundle({ cwd: join(rustFixtures, 'basic'), entries: ['src/main.rs'] })
  t.assert.ok(rust instanceof Bundle)
  t.assert.equal(rust.formats.get('src/main.rs'), 'rust')
})

test('buildBundle builds a JS Bundle identical to what bundleCommand writes, without touching disk', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'js-api', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'a.js'), "import { b } from './b.js'\nexport const a = b + 1\n")
  writeFileSync(join(tmp, 'b.js'), 'export const b = 2\n')

  const bundle = await buildBundle({ cwd: tmp, entries: ['a.js'] })
  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual([...bundle.entries], ['a.js'])
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['a.js', 'b.js'])
  t.assert.equal(bundle.formats.get('a.js'), 'module')
  // Static JS bundles store edges under the wildcard '*' condition key
  t.assert.equal(bundle.imports.get('*').get('a.js').get('./b.js'), 'b.js')
  // In-memory only: no bundle/lockfile artifacts were written
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
  t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')))

  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: tmp, entries: ['a.js'], output: outPath })
  const written = brotliDecompressSync(readFileSync(outPath)).toString('utf8')
  t.assert.equal(bundle.serialize(), written)
}))

test('buildBundle rejects an empty entry list', async (t) => {
  await t.assert.rejects(() => buildBundle({ cwd: fixtures, entries: [] }), /at least one entry/)
})

test('buildBundle rejects mixed-language entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fixtures, entries: ['a.sol', 'b.js'] }),
    /must all be \.sol, all be \.php, all be \.js\/\.cjs\/\.mjs\/\.ts\/\.cts\/\.mts\/\.jsx\/\.tsx\/\.css, all be \.sh\/\.bash, all be \.rs, or all be \.teal/,
  )
})

test('buildBundle rejects a mapping file for non-.sol entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fixtures, entries: ['a.js'], mappingFile: 'remappings.txt' }),
    /--mapping is only valid for \.sol bundles/,
  )
})

test('buildBundle rejects scope for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], scope: 'full' }),
    /--scope is only valid for JS bundles/,
  )
})

// --- `stasis bundle --add`: grow an existing bundle instead of replacing it ---
//
// The default is `replace` (a fresh build overwrites whatever was at --output; see
// the "does not inherit stale formats/imports" regression above). `--add` opts into
// the inverse: merge the freshly built bundle INTO the one already on disk, so a
// second entry (and its import graph) accretes rather than clobbering the first.

test('bundleCommand --add merges a second entry\'s graph into an existing bundle', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const cwd = join(fixtures, 'shared')
  // First build: A.sol pulls in Shared.sol.
  await bundleCommand({ cwd, entries: ['src/A.sol'], output: outPath })
  const first = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual([...first.entries], ['src/A.sol'])
  t.assert.deepStrictEqual(Object.keys(first.modules.get('.').files).toSorted(), ['src/A.sol', 'src/Shared.sol'])

  // Add B.sol (which also imports Shared.sol) to the same bundle.
  await bundleCommand({ cwd, entries: ['src/B.sol'], output: outPath, add: true })
  const merged = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  // Entries and files are unioned; the shared file is not duplicated.
  t.assert.deepStrictEqual([...merged.entries].toSorted(), ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(
    Object.keys(merged.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol', 'src/Shared.sol'],
  )
  // Both entries' resolution edges survive.
  t.assert.equal(merged.imports.get('solidity').get('src/A.sol').get('./Shared.sol'), 'src/Shared.sol')
  t.assert.equal(merged.imports.get('solidity').get('src/B.sol').get('./Shared.sol'), 'src/Shared.sol')
}))

test('bundleCommand --add writes a fresh bundle when the target does not exist yet', withTmp(async (t, tmp) => {
  // Bootstrap: `--add` against a non-existent target is just a plain write, so the
  // first-run/every-run-after invocation is uniform.
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath, add: true })
  t.assert.ok(existsSync(outPath))
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual(Object.keys(parsed.modules.get('.').files).toSorted(), ['src/A.sol', 'src/B.sol'])
}))

test('bundleCommand --add cannot stream to stdout', async (t) => {
  await t.assert.rejects(
    () => bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: '-', add: true }),
    /--add cannot be combined with --output=-/,
  )
})

test('bundleCommand --add fails closed on a file whose bytes conflict, leaving the existing bundle intact', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  // basic/src/A.sol and shared/src/A.sol are DIFFERENT files at the same project path.
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  const before = readFileSync(outPath)
  await t.assert.rejects(
    () => bundleCommand({ cwd: join(fixtures, 'shared'), entries: ['src/A.sol'], output: outPath, add: true }),
    /content mismatch for 'src\/A\.sol'/,
  )
  // The pre-existing bundle is untouched (the merge throws before any write).
  t.assert.deepStrictEqual(readFileSync(outPath), before)
}))

cliTest('CLI: bundle --add merges into stasis.code.br and reports the added count', withTmp(async (t, tmp) => {
  cpSync(join(fixtures, 'shared'), tmp, { recursive: true })
  const r1 = await runCli(['bundle', 'src/A.sol'], { cwd: tmp })
  t.assert.equal(r1.status, 0, `stderr: ${r1.stderr}`)

  const r2 = await runCli(['bundle', '--add', 'src/B.sol'], { cwd: tmp })
  t.assert.equal(r2.status, 0, `stderr: ${r2.stderr}`)
  // One new file (B.sol) on top of the two already there (A.sol + Shared.sol).
  t.assert.match(r2.stderr, /\[stasis\] Added 1 file \(3 total in 1 package\) from src to stasis\.code\.br/)

  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'stasis.code.br'))).toString('utf8'))
  t.assert.deepStrictEqual([...parsed.entries].toSorted(), ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(
    Object.keys(parsed.modules.get('.').files).toSorted(),
    ['src/A.sol', 'src/B.sol', 'src/Shared.sol'],
  )
}))

cliTest('CLI: bundle --add (JS) carries both entries and unions the companion lockfile', withTmp(async (t, tmp) => {
  // Contrast with the "does not inherit stale formats/imports" regression above:
  // there a second plain build REPLACES; here `--add` keeps the first entry too.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'add-js', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ scope: 'full' }))
  writeFileSync(join(tmp, 'shared.js'), 'export const S = 1\n')
  writeFileSync(join(tmp, 'a.js'), "import { S } from './shared.js'\nexport const A = S\n")
  writeFileSync(join(tmp, 'b.js'), "import { S } from './shared.js'\nexport const B = S\n")

  const bundlePath = join(tmp, 'stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  // Bootstrap with a.js.
  const r1 = await runCli(['bundle', '--add', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'a.js'], { cwd: tmp })
  t.assert.equal(r1.status, 0, `stderr: ${r1.stderr}`)
  // Add b.js.
  const r2 = await runCli(['bundle', '--add', `--lockfile=${lockPath}`, `--output=${bundlePath}`, 'b.js'], { cwd: tmp })
  t.assert.equal(r2.status, 0, `stderr: ${r2.stderr}`)
  t.assert.match(r2.stderr, /\[stasis\] Added 1 file/)

  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(bundlePath)).toString('utf8'))
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['a.js', 'b.js'])
  t.assert.deepStrictEqual(Object.keys(bundle.modules.get('.').files).toSorted(), ['a.js', 'b.js', 'shared.js'])

  // The companion lockfile attests the whole merged graph, not just b.js's subset.
  const lockfile = Lockfile.parse(readFileSync(lockPath, 'utf8'))
  t.assert.deepStrictEqual([...lockfile.entries].toSorted(), ['a.js', 'b.js'])
  t.assert.deepStrictEqual(Object.keys(lockfile.modules.get('.').files).toSorted(), ['a.js', 'b.js', 'shared.js'])
}))

cliTest('CLI: bundle --add with --output=- prints usage', async (t) => {
  const r = await runCli(['bundle', '--add', '--output=-', 'src/A.sol'], { cwd: join(fixtures, 'basic') })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /--add cannot be combined with --output=-/)
})

// --- --lockfile-only: the companion lockfile alone, no bundle ---

cliTest('CLI: bundle --lockfile-only writes the lockfile alone, the one --lockfile writes beside the bundle', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'lockfile-only', version: '1.0.0', type: 'module' },
    'src/a.js': "import { S } from './shared.js'\nexport const A = S\n",
    'src/shared.js': 'export const S = 1\n',
  })
  const r = await runCli(['bundle', '--lockfile=locks/only.lock.json', '--lockfile-only', 'src/a.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  t.assert.equal(r.stderr, '[stasis] Locked 2 files in 1 package from src to locks/only.lock.json\n')
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')), 'no bundle written')
  const only = Lockfile.parse(readFileSync(join(tmp, 'locks', 'only.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(Object.keys(only.modules.get('.').files).toSorted(), ['src/a.js', 'src/shared.js'])
  // Byte for byte the lockfile a build writing the bundle too writes.
  const beside = await runCli(['bundle', '--lockfile=beside.lock.json', 'src/a.js'], { cwd: tmp })
  t.assert.equal(beside.status, 0, `stderr: ${beside.stderr}`)
  t.assert.ok(existsSync(join(tmp, 'stasis.code.br')))
  t.assert.equal(readFileSync(join(tmp, 'locks', 'only.lock.json'), 'utf8'), readFileSync(join(tmp, 'beside.lock.json'), 'utf8'))
}))

cliTest('CLI: bundle --lockfile-only takes no empty --lockfile, --output, --add or --brotli-quality, writing nothing', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'package.json': { name: 'lockfile-only', version: '1.0.0', type: 'module' }, 'a.js': 'export default 1\n' })
  const output = "--lockfile-only can't be combined with --output (no bundle is written)"
  const cases = [
    [['--lockfile=', '--lockfile-only'], "--lockfile can't be empty: give a path, or leave it out for the default name"],
    [['--lockfile-only', '--output=a.br'], output],
    [['--lockfile=l.json', '--lockfile-only', '--output=a.br'], output],
    [['--lockfile=l.json', '--lockfile-only', '--output=-'], output],
    [['--lockfile=l.json', '--lockfile-only', '--add'], "--lockfile-only can't be combined with --add (no bundle is merged into)"],
    [['--lockfile=l.json', '--lockfile-only', '--brotli-quality=3'], "--lockfile-only can't be combined with --brotli-quality (no bundle is compressed)"],
  ]
  const results = await Promise.all(cases.map(([args]) => runCli(['bundle', ...args, 'a.js'], { cwd: tmp })))
  t.assert.deepStrictEqual(results.map((r) => [r.status, r.stdout, r.stderr]), cases.map(([, error]) => [1, '', `Error: ${error}\nRun 'stasis --help' for usage.\n`]))
  for (const file of ['l.json', 'a.br', 'stasis.code.br', 'stasis.lock.json']) t.assert.ok(!existsSync(join(tmp, file)), `${file} must not be written`)
}))

test('bundleCommand lockfileOnly takes no empty lockfile, output, add or brotliQuality, refused before anything is built', async (t) => {
  // An entry that isn't there: refused before it is looked for.
  const bundle = (options) => bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['missing.js'], lockfileOnly: true, ...options })
  await t.assert.rejects(bundle({ lockfile: '' }), { message: "bundleCommand: --lockfile can't be empty: give a path, or leave it out for the default name" })
  await t.assert.rejects(bundle({ output: 'a.br' }), { message: "bundleCommand: --lockfile-only can't be combined with --output (no bundle is written)" })
  await t.assert.rejects(bundle({ lockfile: 'l.json', output: 'a.br' }), { message: "bundleCommand: --lockfile-only can't be combined with --output (no bundle is written)" })
  await t.assert.rejects(bundle({ lockfile: 'l.json', add: true }), { message: "bundleCommand: --lockfile-only can't be combined with --add (no bundle is merged into)" })
  await t.assert.rejects(bundle({ lockfile: 'l.json', brotliQuality: 3 }), { message: "bundleCommand: --lockfile-only can't be combined with --brotli-quality (no bundle is compressed)" })
})

// --- `reason` provenance: `stasis bundle` attributes its files to `bundle` ---
//
// Unlike the runtime (`stasis run`), which drops a single-consumer reason map as
// noise, a statically built bundle ALWAYS names `bundle` as the consumer of the files
// it wrote -- so a `--add` that merges these into a bundle other consumers touched
// keeps the provenance map complete.

test('bundleCommand attributes every bundled file to the `bundle` consumer', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  const parsed = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  t.assert.deepStrictEqual(parsed.reason, { bundle: ['src/A.sol', 'src/B.sol'] })
}))

test('buildBundle attributes files to `bundle`, matching what bundleCommand writes', async (t) => {
  const bundle = await buildBundle({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'] })
  t.assert.deepStrictEqual({ ...bundle.reason }, { bundle: ['src/A.sol', 'src/B.sol'] })
})

test('buildBundle --metro attributes every file to `bundle:metro`, --mainFields to `bundle`', async (t) => {
  // --metro is told apart from the other static builds: its files are what Metro would ship.
  const metro = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], metro: true, platforms: ['ios', 'android'] })
  t.assert.deepStrictEqual(Object.keys(metro.reason), ['bundle:metro'])
  t.assert.deepStrictEqual(new Set(metro.reason['bundle:metro']), new Set(metro.sources.keys()))
  t.assert.ok(metro.reason['bundle:metro'].includes('src/Button.android.js'))
  const fields = await buildBundle({ cwd: fieldsFixture, entries: ['src/entry.js'], mainFields: ['react-native', 'browser', 'main'] })
  t.assert.deepStrictEqual(Object.keys(fields.reason), ['bundle'])
  t.assert.deepStrictEqual(new Set(fields.reason.bundle), new Set(fields.sources.keys()))
})

test('bundleCommand --add unions the `bundle` attribution across builds', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const cwd = join(fixtures, 'shared')
  await bundleCommand({ cwd, entries: ['src/A.sol'], output: outPath })
  await bundleCommand({ cwd, entries: ['src/B.sol'], output: outPath, add: true })
  const merged = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  // Both builds attributed under `bundle`; the union covers every merged file.
  t.assert.deepStrictEqual(merged.reason, { bundle: ['src/A.sol', 'src/B.sol', 'src/Shared.sol'] })
}))

test('bundleCommand --add preserves other consumers when growing a captured bundle', withTmp(async (t, tmp) => {
  // Seed an existing bundle that looks like a multi-consumer runtime/plugin capture
  // (it carries a `reason` naming `run` and `webpack`). A static `--add` must
  // keep those and attribute only the newly added file to `bundle`.
  const outPath = join(tmp, 'out.stasis.code.br')
  const seed = new Bundle({
    config: { scope: 'full' },
    entries: new Set(['src/A.sol']),
    modules: new Map([['.', { name: 'solidity-bundle', version: '0.0.0', files: {
      'src/A.sol': readFileSync(join(fixtures, 'shared', 'src/A.sol'), 'utf8'),
      'src/Shared.sol': readFileSync(join(fixtures, 'shared', 'src/Shared.sol'), 'utf8'),
    } }]]),
    formats: new Map([['src/A.sol', 'solidity'], ['src/Shared.sol', 'solidity']]),
    imports: new Map([['solidity', new Map([['src/A.sol', new Map([['./Shared.sol', 'src/Shared.sol']])]])]]),
    reason: { run: ['src/A.sol'], webpack: ['src/Shared.sol'] },
  })
  writeFileSync(outPath, brotliCompressSync(seed.serialize()))

  await bundleCommand({ cwd: join(fixtures, 'shared'), entries: ['src/B.sol'], output: outPath, add: true })
  const merged = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  // Original consumers survive; the added file (B.sol) is attributed to `bundle`.
  // (Shared.sol was re-bundled by the static build too, so `bundle` names it as well.)
  t.assert.deepStrictEqual(merged.reason.run, ['src/A.sol'])
  t.assert.deepStrictEqual(merged.reason.webpack, ['src/Shared.sol'])
  t.assert.deepStrictEqual(merged.reason.bundle, ['src/B.sol', 'src/Shared.sol'])
}))

test('bundleCommand --add refuses to write an under-attesting lockfile when the bundle exists but its lockfile does not', withTmp(async (t, tmp) => {
  // Build a bundle WITHOUT a companion lockfile.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'add-nolock', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'a.js'), 'export const a = 1\n')
  writeFileSync(join(tmp, 'b.js'), 'export const b = 2\n')
  const outPath = join(tmp, 'out.stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  await bundleCommand({ cwd: tmp, entries: ['a.js'], output: outPath })
  t.assert.ok(!existsSync(lockPath))

  // --add WITH a lockfile now: the bundle carries a.js already, but a fresh lockfile
  // would attest only b.js, and there's no prior lockfile to merge into -> refuse
  // rather than write a lockfile that a later --lock=frozen --bundle=load would reject.
  await t.assert.rejects(
    () => bundleCommand({ cwd: tmp, entries: ['b.js'], output: outPath, lockfile: lockPath, add: true }),
    /can't write a complete lockfile/,
  )
  t.assert.ok(!existsSync(lockPath), 'no lockfile is written on refusal')
}))

// A package `top/npm` nested in the project `top`, its entry requiring a dependency of its own: run
// there, `stasis bundle` roots its bundle at `top`, and a lockfile it writes in `top/npm` roots the
// next build at `top/npm` (a stasis.lock.json there is a root marker).
const nestedPackageTree = (tmp) => {
  writeTree(tmp, {
    // The State's walk up stops here.
    'pnpm-workspace.yaml': '',
    'top/package.json': { name: 'top', version: '1.0.0' },
    'top/npm/package.json': { name: 'top-npm', version: '1.0.0' },
    'top/npm/index.js': "require('reg')\n",
    'top/npm/other.js': "require('reg')\n",
    'top/npm/node_modules/reg/package.json': { name: 'reg', version: '1.0.0' },
    'top/npm/node_modules/reg/index.js': 'module.exports = 1\n',
  })
  return join(tmp, 'top', 'npm')
}

// The refusal of --add in `top/npm` to add to `what`, rooted at `top`.
const otherRootRefusal = (what) => `bundleCommand: --add can't add to ${what}: its paths are relative to .. and this build's to . (rooted there by its stasis.lock.json); rebuild it without --add`

test('bundleCommand --add refuses a bundle and lockfile rooted above the root their own lockfile gives the build', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  const options = { cwd, entries: ['index.js'], output: 'out.br', lockfile: 'stasis.lock.json' }
  const read = () => ({ bundle: readFileSync(join(cwd, 'out.br')), lock: readFileSync(join(cwd, 'stasis.lock.json'), 'utf8') })
  const parsed = () => {
    const { bundle, lock } = read()
    return [Bundle.parse(brotliDecompressSync(bundle).toString('utf8')), Lockfile.parse(lock)]
  }
  await captureWarningsAsync(() => bundleCommand(options))
  const written = read()
  // Rooted at `top`, out of the files of `top/npm`.
  for (const artifact of parsed()) {
    t.assert.deepStrictEqual([...artifact.entries], ['npm/index.js'])
    t.assert.deepStrictEqual([...artifact.modules.keys()].toSorted(), ['npm', 'npm/node_modules/reg'])
  }

  // Run again with --add, the stasis.lock.json in `top/npm` roots it there: its records would be
  // keyed `node_modules/reg`, the existing ones `npm/node_modules/reg`, and none held to another.
  await t.assert.rejects(captureWarningsAsync(() => bundleCommand({ ...options, add: true })), { message: otherRootRefusal('the bundle at out.br') })
  t.assert.deepStrictEqual(read(), written, 'nothing is written on refusal')

  // Rebuilt without --add (in replace: the lockfile there, frozen by default, is of the other root), both are rooted
  // at `top/npm`, and --add adds to them there.
  await captureWarningsAsync(() => bundleCommand({ ...options, env: { ...process.env, EXODUS_STASIS_LOCK: 'replace' } }))
  await captureWarningsAsync(() => bundleCommand({ ...options, entries: ['other.js'], add: true }))
  for (const artifact of parsed()) {
    t.assert.deepStrictEqual([...artifact.entries].toSorted(), ['index.js', 'other.js'])
    t.assert.deepStrictEqual([...artifact.modules.keys()].toSorted(), ['.', 'node_modules/reg'])
  }
}))

test('bundleCommand --add refuses to replace a lockfile rooted above the root it gives the build, its bundle there', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  // The bundle by default at the root, `top`; the lockfile in `top/npm`.
  const options = { cwd, entries: ['index.js'], lockfile: 'stasis.lock.json' }
  await captureWarningsAsync(() => bundleCommand(options))
  const lockPath = join(cwd, 'stasis.lock.json')
  const lock = readFileSync(lockPath, 'utf8')
  t.assert.ok(existsSync(join(tmp, 'top', 'stasis.code.br')))
  t.assert.deepStrictEqual([...Lockfile.parse(lock).entries], ['npm/index.js'])

  // Rooted at `top/npm` by that lockfile, --add would write its bundle there, with none to add to,
  // and its lockfile over the one of the bundle at `top`.
  await t.assert.rejects(captureWarningsAsync(() => bundleCommand({ ...options, add: true })), { message: otherRootRefusal('the lockfile at stasis.lock.json') })
  t.assert.equal(readFileSync(lockPath, 'utf8'), lock, 'the lockfile is kept')
  t.assert.ok(!existsSync(join(cwd, 'stasis.code.br')), 'no bundle is written apart')
}))

test('bundleCommand warns where it writes a stasis file in a package below its root, which roots stasis there', withTmp(async (t, tmp) => {
  const cwd = nestedPackageTree(tmp)
  const rootsIt = (file) => `[stasis] ${file} roots stasis run and stasis bundle in the package at ., but its paths are relative to ..: write it at ../${file}`
  const warned = (warnings) => warnings.filter((warning) => warning.includes(' roots stasis run '))
  // Rooted at `top`, both written in `top/npm`, which each roots in turn.
  const nested = await captureWarningsAsync(() => bundleCommand({ cwd, entries: ['index.js'], output: 'stasis.code.br', lockfile: 'stasis.lock.json' }))
  t.assert.deepStrictEqual(warned(nested.warnings), [rootsIt('stasis.code.br'), rootsIt('stasis.lock.json')])

  // Written at the root, they root nothing else.
  for (const file of ['stasis.code.br', 'stasis.lock.json']) rmSync(join(cwd, file))
  const atRoot = await captureWarningsAsync(() => bundleCommand({ cwd, entries: ['index.js'], lockfile: '../stasis.lock.json' }))
  t.assert.deepStrictEqual(warned(atRoot.warnings), [])
}))

// --package-json / packageJSON: fold each bundled module's package.json into the bundle even when
// the scan never reached it (config option, mirrored by the `--package-json` CLI flag). JS-only.
test('buildBundle (plain JS) with packageJSON includes each bundled module package.json', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")

  const without = await buildBundle({ cwd: tmp, entries: ['index.js'] })
  t.assert.ok(!new Set(without.sources.keys()).has('node_modules/dep/package.json'), 'off by default')
  t.assert.ok(!new Set(without.sources.keys()).has('package.json'))

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], packageJSON: true })
  const files = new Set(bundle.sources.keys())
  t.assert.ok(files.has('node_modules/dep/package.json'), 'dependency package.json included')
  t.assert.ok(files.has('package.json'), 'workspace package.json included')
  t.assert.equal(bundle.formats.get('node_modules/dep/package.json'), 'json')
  t.assert.equal(bundle.formats.get('package.json'), 'json')
  // The manifest's real bytes are carried (not a synthetic stub).
  t.assert.equal(JSON.parse(bundle.sources.get('node_modules/dep/package.json')).version, '1.2.3')
}))

test('buildBundle (plain JS) packageJSON is idempotent with an already-reached package.json', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  // index imports the dep's package.json directly, so the scan already reaches it.
  writeFileSync(join(tmp, 'index.js'), "import pkg from 'dep/package.json' with { type: 'json' }\nexport default pkg\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3' }))

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], packageJSON: true })
  const keys = [...bundle.sources.keys()].filter((k) => k === 'node_modules/dep/package.json')
  t.assert.deepStrictEqual(keys, ['node_modules/dep/package.json'], 'no duplicate entry')
}))

test('bundleCommand (JS + lockfile) with packageJSON attests the added package.json in the lockfile', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), '')
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")
  const outPath = join(tmp, 'out.stasis.code.br')
  const lockPath = join(tmp, 'stasis.lock.json')
  await bundleCommand({ cwd: tmp, entries: ['index.js'], output: outPath, lockfile: lockPath, packageJSON: true })

  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(outPath)).toString('utf8'))
  const lock = Lockfile.parse(readFileSync(lockPath, 'utf8'))
  // The bundle carries the added manifest, and the companion lockfile attests it (byte-for-byte),
  // so a later --bundle=load --lock=frozen verifies rather than rejecting an unattested file.
  t.assert.ok(new Set(bundle.sources.keys()).has('node_modules/dep/package.json'))
  t.assert.ok(Object.hasOwn(lock.modules.get('node_modules/dep').files, 'package.json'), 'dep package.json in lockfile')
}))

test('buildBundle (--metro) with packageJSON includes package.json for reached modules', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '2.0.0', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], packageJSON: true })
  const files = new Set(bundle.sources.keys())
  t.assert.ok(files.has('node_modules/dep/package.json'), 'dependency package.json included on the metro path')
  t.assert.equal(bundle.formats.get('node_modules/dep/package.json'), 'json')
}))

test('buildBundle with packageJSON includes the nearest package.json of each bundled file', withTmp(async (t, tmp) => {
  // A package's `{"type":"module"}` marker (`esm/package.json`, as @noble/* ship) is the package.json
  // Node takes its files' `type` from and Metro's resolver their fields, so the Metro plugin's --fs
  // capture carries it: --package-json carries it too, for a file the build bundles, on every path.
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nimport { a } from './src/lib/a.js'\nexport default [hi, a]\n")
  mkdirSync(join(tmp, 'src', 'lib'), { recursive: true })
  writeFileSync(join(tmp, 'src', 'lib', 'package.json'), JSON.stringify({ type: 'module' }))
  writeFileSync(join(tmp, 'src', 'lib', 'a.js'), 'export const a = 1\n')
  const dep = join(tmp, 'node_modules', 'dep')
  mkdirSync(join(dep, 'esm'), { recursive: true })
  mkdirSync(join(dep, 'cjs'), { recursive: true })
  writeFileSync(join(dep, 'package.json'), JSON.stringify({
    name: 'dep', version: '1.0.0', main: 'cjs/index.js', module: 'esm/index.js',
    exports: { '.': { import: './esm/index.js', require: './cjs/index.js' } },
  }))
  writeFileSync(join(dep, 'esm', 'package.json'), JSON.stringify({ type: 'module', sideEffects: false }))
  writeFileSync(join(dep, 'esm', 'index.js'), "export const hi = 'hi'\n")
  writeFileSync(join(dep, 'cjs', 'package.json'), JSON.stringify({ type: 'commonjs' }))
  writeFileSync(join(dep, 'cjs', 'index.js'), "exports.hi = 'hi'\n")

  for (const options of [{}, { mainFields: ['module', 'main'] }, { metro: true, platforms: ['ios'] }]) {
    const what = JSON.stringify(options)
    // eslint-disable-next-line no-await-in-loop -- one build per resolution mode
    const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON: true })
    const files = new Set(bundle.sources.keys())
    t.assert.ok(files.has('node_modules/dep/esm/index.js'), `${what}: the ESM entry is the one bundled`)
    t.assert.ok(files.has('node_modules/dep/package.json'), `${what}: the package's own manifest`)
    t.assert.ok(files.has('node_modules/dep/esm/package.json'), `${what}: the marker above a bundled file`)
    t.assert.equal(bundle.formats.get('node_modules/dep/esm/package.json'), 'json', what)
    t.assert.ok(files.has('src/lib/package.json'), `${what}: a marker in the workspace too`)
    t.assert.ok(!files.has('node_modules/dep/cjs/package.json'), `${what}: not the marker above no bundled file`)

    // eslint-disable-next-line no-await-in-loop -- one build per resolution mode
    const without = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys())
    t.assert.ok(!without.has('node_modules/dep/esm/package.json'), `${what}: off without packageJSON`)
  }
}))

test('buildBundle with packageJSON includes the package.json of a directory a request resolves through, and no other', withTmp(async (t, tmp) => {
  // A package mapping no `exports` (react-remove-scroll-bar) serves `dep/constants` by `constants/package.json`, which
  // is above no file it picks: a resolution of the bundle's files reads it again. Not one a file beside it wins over,
  // Metro's `beside.ios.js` too.
  const manifest = (fields) => JSON.stringify(fields)
  writeTree(tmp, {
    'package.json': manifest({ name: 'app', version: '0.0.0' }),
    'index.js': "require('dep/constants')\nrequire('dep/beside')\nrequire('./lib')\n",
    'lib/package.json': manifest({ name: 'lib', main: '../build/lib.js' }),
    'build/lib.js': '',
    'node_modules/dep/package.json': manifest({ name: 'dep', version: '1.0.0' }),
    'node_modules/dep/constants/package.json': manifest({ main: '../dist/es5/constants.js', module: '../dist/es2015/constants.js' }),
    'node_modules/dep/dist/es5/constants.js': '',
    'node_modules/dep/dist/es2015/constants.js': '',
    'node_modules/dep/beside.js': '',
    'node_modules/dep/beside.ios.js': '',
    'node_modules/dep/beside/package.json': manifest({ main: '../dist/es5/beside.js' }),
    'node_modules/dep/dist/es5/beside.js': '',
    'node_modules/dep/component/package.json': manifest({ main: '../dist/es5/component.js' }),
    'node_modules/dep/dist/es5/component.js': '',
  })
  for (const [options, picked] of [[{}, 'es5'], [{ mainFields: ['module', 'main'] }, 'es2015'], [{ metro: true, platforms: ['ios'] }, 'es5']]) {
    const what = JSON.stringify(options)
    // eslint-disable-next-line no-await-in-loop -- one build per resolution mode
    const files = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON: true })).sources.keys())
    t.assert.ok(files.has(`node_modules/dep/dist/${picked}/constants.js`), what)
    for (const file of ['node_modules/dep/constants/package.json', 'lib/package.json']) t.assert.ok(files.has(file), `${what}: ${file}`)
    for (const file of ['node_modules/dep/beside/package.json', 'node_modules/dep/component/package.json']) t.assert.ok(!files.has(file), `${what}: ${file}`)
    // eslint-disable-next-line no-await-in-loop -- one build per resolution mode
    const without = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys())
    t.assert.ok(!without.has('node_modules/dep/constants/package.json'), `${what}: off without packageJSON`)
  }
}))

test('buildBundle (--metro) with packageJSON never bakes in an unparseable manifest', withTmp(async (t, tmp) => {
  // The resolved --package-json fold never bakes in unparseable 'json': its fold targets come from
  // findPackageMetadata over *reached* files, which skips malformed manifests, so a malformed manifest
  // for a package the graph never reaches is simply never folded. (A malformed manifest for a
  // *reached* package fails earlier, loudly, at resolution, and so does a malformed marker such as
  // `esm/package.json` above a reached file, whose nearest package.json the resolver reads.)
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'rn-app', version: '1.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '2.0.0', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")
  // A second dependency the graph never imports, whose manifest is valid UTF-8 but not valid JSON.
  mkdirSync(join(tmp, 'node_modules', 'unused'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'unused', 'package.json'), '{ "name": "unused", ') // truncated

  const bundle = await buildBundle({ cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], packageJSON: true })
  const files = new Set(bundle.sources.keys())
  t.assert.ok(files.has('node_modules/dep/package.json'), 'reached dep manifest folded')
  t.assert.ok(!files.has('node_modules/unused/package.json'), 'unreached malformed manifest not folded')
  // Every folded manifest is parseable JSON.
  for (const [rel, content] of bundle.sources) if (rel.endsWith('package.json')) JSON.parse(content)
}))

test('buildBundle rejects packageJSON for non-JS entries', async (t) => {
  await t.assert.rejects(
    () => buildBundle({ cwd: fixtures, entries: ['contracts/A.sol'], packageJSON: true }),
    /--package-json is only valid for JS bundles/,
  )
})

// stasis.config.json's `packageJSON`, as `stasis run` takes it: the same as --package-json, for every
// JS build, and nothing to the others (JS-only, so a project-wide config can't break them).
const seedPackageJson = (tmp, config) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify(config))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")
}

test('buildBundle takes packageJSON from stasis.config.json, through a State or the field resolver', withTmp(async (t, tmp) => {
  for (const options of [{}, { mainFields: ['main'] }, { metro: true, platforms: ['ios'] }]) {
    const what = JSON.stringify(options)
    seedPackageJson(tmp, { packageJSON: true })
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const files = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys())
    t.assert.ok(files.has('node_modules/dep/package.json'), `${what}: dependency package.json included`)
    t.assert.ok(files.has('package.json'), `${what}: workspace package.json included`)

    seedPackageJson(tmp, { packageJSON: false })
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const off = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options })).sources.keys())
    t.assert.ok(!off.has('node_modules/dep/package.json'), `${what}: false is off`)
    // --package-json opts in whatever the config says.
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const flagged = new Set((await buildBundle({ cwd: tmp, entries: ['index.js'], ...options, packageJSON: true })).sources.keys())
    t.assert.ok(flagged.has('node_modules/dep/package.json'), `${what}: --package-json over packageJSON: false`)
  }
}))

test('buildBundle refuses a packageJSON in stasis.config.json that is no boolean', withTmp(async (t, tmp) => {
  for (const options of [{}, { mainFields: ['main'] }]) {
    seedPackageJson(tmp, { packageJSON: 'yes' })
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['index.js'], ...options }), /packageJSON/, JSON.stringify(options))
  }
}))

test('buildBundle of non-JS entries leaves stasis.config.json\'s packageJSON be', withTmp(async (t, tmp) => {
  seedPackageJson(tmp, { packageJSON: true })
  writeFileSync(join(tmp, 'run.sh'), '#!/bin/sh\necho hi\n')
  const bundle = await buildBundle({ cwd: tmp, entries: ['run.sh'] })
  t.assert.deepStrictEqual([...bundle.sources.keys()], ['run.sh'])
}))

cliTest('CLI: stasis bundle takes packageJSON from stasis.config.json, for its entries\' builds too', withTmp(async (t, tmp) => {
  for (const config of [{ packageJSON: true }, { packageJSON: true, entries: { 'index.js': { mainFields: 'main' } } }]) {
    seedPackageJson(tmp, config)
    // eslint-disable-next-line no-await-in-loop -- each build reads the stasis.config.json just written
    const r = await runCli(['bundle', '--output=out.br', 'index.js'], { cwd: tmp })
    t.assert.equal(r.status, 0, r.stderr)
    const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
    t.assert.ok(new Set(bundle.sources.keys()).has('node_modules/dep/package.json'), JSON.stringify(config))
  }
}))

cliTest('CLI: stasis bundle --package-json includes module manifests; rejected for .sol', withTmp(async (t, tmp) => {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0', type: 'module' }))
  writeFileSync(join(tmp, 'index.js'), "import { hi } from 'dep'\nexport default hi\n")
  mkdirSync(join(tmp, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(tmp, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.2.3', type: 'module', main: 'main.js' }))
  writeFileSync(join(tmp, 'node_modules', 'dep', 'main.js'), "export const hi = 'hi'\n")

  const r = await runCli(['bundle', '--package-json', '--output=out.br', 'index.js'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = Bundle.parse(brotliDecompressSync(readFileSync(join(tmp, 'out.br'))).toString('utf8'))
  t.assert.ok(new Set(bundle.sources.keys()).has('node_modules/dep/package.json'))

  writeFileSync(join(tmp, 'a.sol'), 'contract A {}\n')
  const bad = await runCli(['bundle', '--package-json', '--output=out2.br', 'a.sol'], { cwd: tmp })
  t.assert.notEqual(bad.status, 0)
  t.assert.match(bad.stderr, /--package-json is only valid for JS bundles/)
}))

// Every cliTest above, after the in-process tests: each spawns its own CLI processes, in its own tmp
// or read-only in a fixture, so CONCURRENCY of them overlap.
describe('stasis CLI (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  for (const args of cliTests) test(...args)
})

test('bundleCommand replaces a file at the output whole, keeping its mode, and writes through a link, as to /dev/stdout', withTmp(async (t, tmp) => {
  const entries = (path) => [...Bundle.parse(brotliDecompressSync(readFileSync(path)).toString()).entries]
  const outPath = join(tmp, 'out.code.br')
  writeFileSync(outPath, 'old\n', { mode: 0o600 })
  linkSync(outPath, join(tmp, 'other-name'))
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: outPath })
  t.assert.deepStrictEqual(entries(outPath), ['src/A.sol'])
  t.assert.equal(lstatSync(outPath).mode & 0o777, 0o600)
  // A new file, renamed over the old: a reader never meets half of it.
  t.assert.equal(readFileSync(join(tmp, 'other-name'), 'utf8'), 'old\n')
  t.assert.deepStrictEqual(readdirSync(tmp).toSorted(), ['other-name', 'out.code.br'])
  const target = join(tmp, 'target.code.br')
  symlinkSync(target, join(tmp, 'linked.code.br'))
  await bundleCommand({ cwd: join(fixtures, 'basic'), entries: ['src/A.sol'], output: join(tmp, 'linked.code.br') })
  t.assert.ok(lstatSync(join(tmp, 'linked.code.br')).isSymbolicLink())
  t.assert.deepStrictEqual(entries(target), ['src/A.sol'])
}))

test('buildBundle refuses an entry spelled inside the root that a link leads out of it, as any file outside is', withTmp(async (t, tmp) => {
  const cwd = join(tmp, 'app')
  mkdirSync(join(cwd, 'pages'), { recursive: true })
  mkdirSync(join(tmp, 'outside'))
  writeFileSync(join(tmp, 'outside', 'creds.js'), 'export const token = "secret"\n')
  writeFileSync(join(tmp, 'package.json'), '{"name":"above","version":"1.0.0","type":"module"}\n')
  writeFileSync(join(cwd, 'package.json'), '{"name":"app","version":"1.0.0","type":"module"}\n')
  writeFileSync(join(cwd, 'stasis.config.json'), '{}\n')
  writeFileSync(join(cwd, 'index.js'), 'export {}\n')
  symlinkSync(join(tmp, 'outside'), join(cwd, 'pages', 'ext'), 'dir')
  await t.assert.rejects(() => buildBundle({ cwd, entries: ['index.js', 'pages/ext/creds.js'] }), /pages\/ext\/creds\.js is outside the project root/u)
}))
