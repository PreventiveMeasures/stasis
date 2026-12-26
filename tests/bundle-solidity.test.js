import { test } from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildBundle, buildCommandBundle, buildSolidityBundle } from '../stasis/src/cmd/bundle.js'
import { fixturePath, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

const fixtures = fixturePath('solidity-bundle')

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
  writeTree(project, {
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
// its other end), so a read of stdin never ends: the child's output warnings (its warnings, then `OK`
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
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\n',
    '.env': 'PRIVATE_KEY=0xabc\n',
    'src/A.sol': 'import "evil/E.sol";\n',
    'lib/evil/src/E.sol': 'import ".env";\nimport "../../../.env";\n',
  })
  const { result } = await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => /Unresolved import: \.env from lib\/evil\/src\/E\.sol \(refused: it resolves to \.env, which is not a \.sol file\)/u.test(err.message)
      && /Unresolved import: \.\.\/\.\.\/\.\.\/\.env from lib\/evil\/src\/E\.sol \(refused/u.test(err.message),
  ))
  await result
}))

test('buildSolidityBundle keeps a dependency\'s imports inside the dependencies', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => ['steal/Keys.sol', 'script/Secrets.sol'].every((spec) => err.message.includes(`Unresolved import: ${spec} from lib/evil/src/E.sol (refused: a dependency may not import the project's own`))
      && err.message.includes('Unresolved import: ./linked/Keys.sol from lib/evil/src/E.sol (refused: it resolves to lib/evil/src/linked/Keys.sol through lib/evil/src/linked, a link out of the dependency lib/evil)'),
  ))
  // The project's own code may import its own files, and a dependency another dependency's.
  writeFileSync(join(tmp, 'lib/evil/src/E.sol'), 'import "ok/B.sol";\n')
  writeTree(tmp, { 'lib/ok/src/B.sol': 'contract B {}\n' })
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/evil/src/E.sol', 'lib/ok/src/B.sol', 'script/Secrets.sol', 'src/A.sol'])
}))

test('buildSolidityBundle never reads through a link a dependency planted out of itself', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => err.message.includes('Unresolved import: evil/Evil.sol from src/A.sol (refused: lib/evil/src/Evil.sol is a link out of the dependency lib/evil)')
      && err.message.includes('Unresolved import: forge-std/Test.sol from src/B.sol (refused: lib/evil/src/Test.sol is a link out of the dependency lib/evil)'),
  ))
  // Nor as an entry, nor when the project reaches the dependency through a link of its own.
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['lib/evil/src'], env: {} }), /Refusing entry lib\/evil\/src\/Evil\.sol: lib\/evil\/src\/Evil\.sol is a link out of the dependency lib\/evil/u)
  writeTree(tmp, { 'src/A.sol': 'import "./vendor/Evil.sol";\n', 'src/B.sol': 'contract B {}\n' })
  symlinkSync('../lib/evil/src', join(tmp, 'src/vendor'))
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], env: {} }),
    /refused: it resolves to src\/vendor\/Evil\.sol through lib\/evil\/src\/Evil\.sol, a link out of the dependency lib\/evil/u,
  ))
}))

test('buildSolidityBundle treats a dependency reached through a project link as the dependency', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\n',
    'secrets/Keys.sol': 'contract Keys {}\n',
    'src/A.sol': 'import "./vendor/E.sol";\n',
    'lib/evil/src/E.sol': 'import "./F.sol";\nimport "../../secrets/Keys.sol";\n',
    'lib/evil/src/F.sol': 'contract F {}\n',
  })
  symlinkSync('../lib/evil/src', join(tmp, 'src/vendor'))
  const { warnings } = await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], env: {} }),
    (err) => err.message.includes("Unresolved import: ../../secrets/Keys.sol from src/vendor/E.sol (refused: a dependency may not import the project's own secrets/Keys.sol)"),
  ))
  // Its own files are still its own.
  t.assert.ok(!warnings.some((l) => l.includes('./F.sol')))
}))

test('buildSolidityBundle lets a linked dependency (workspace package, symlinked lib/) import its own files', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  writeTree(forge, {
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
  writeTree(tmp, {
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
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} }))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['.gitmodules', 'foundry.toml', 'lib/evil/foundry.toml', 'lib/evil/src/E.sol', 'lib/evil2/src/E.sol', 'src/A.sol'])
  // Nor are they read as its config.
  t.assert.ok(warnings.includes("[loader.solidity] Skipping a dependency's lib/evil/remappings.txt: lib/evil/remappings.txt is a link out of the dependency lib/evil"), warnings.join('\n'))
  t.assert.ok(warnings.some((l) => l.includes("Skipping a dependency's config") && l.includes('lib/evil2/foundry.toml: refusing to read it')))
  t.assert.ok(warnings.some((l) => l === '[stasis] Not carrying lib/evil/remappings.txt: lib/evil/remappings.txt is a link out of the dependency lib/evil'))
}))

test('buildSolidityBundle refuses a package.json a dependency planted as a link, without quoting what it leads to', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  writeTree(tmp, {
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
  writeTree(tmp, {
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
      const { result: bundle, warnings } = await captureWarningsAsync(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} }))
      t.assert.ok(!bundle.sources.has('secrets.toml'))
      t.assert.ok(warnings.some((l) => l.includes("Skipping a dependency's config") && l.includes(refused)), warnings.join('\n'))
    } finally {
      process.chdir(cwd)
    }
  }
}))

test('buildSolidityBundle with manifests carries the config of a /proc lib by its path in the project', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\n',
    '.env': 'PRIVATE_KEY=0xabc\n',
    'src/A.sol': 'import "evil/E.sol";\n',
    // A `\` is part of a name on POSIX: `a\b` is one entry (a link to .env), not the harmless a/b.
    'lib/evil/src/a/b': 'contract Harmless {}\n',
  })
  symlinkSync('../../../.env', join(tmp, 'lib/evil/src/a\\b'))
  symlinkSync('a\\b', join(tmp, 'lib/evil/src/E.sol'))
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    /refused: it resolves to lib\/evil\/src\/E\.sol through lib\/evil\/src\/a\\b, a link out of the dependency lib\/evil/u,
  ))
  // A link target that isn't UTF-8 names a file no string path can: refused, not taken as missing.
  rmSync(join(tmp, 'lib/evil/src/E.sol'))
  symlinkSync(Buffer.from([0xff]), Buffer.from(join(tmp, 'lib/evil/src/E.sol')))
  symlinkSync('../../../.env', Buffer.concat([Buffer.from(`${join(tmp, 'lib/evil/src')}/`), Buffer.from([0xff])]))
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    /refused: lib\/evil\/src\/E\.sol crosses a link stasis can't follow the way the filesystem does/u,
  ))
}))

test('buildSolidityBundle fails on a config that isn\'t UTF-8 or holds a mistyped setting, as forge does', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'foundry.toml': '[profile.default]\n', 'src/A.sol': 'import "x/X.sol";\n', 'lib/x/X.sol': 'contract X {}\n', 'deps/x/X.sol': 'contract Y {}\n' })
  writeFileSync(join(tmp, 'remappings.txt'), Buffer.concat([Buffer.from('x/=lib/x'), Buffer.from([0xff]), Buffer.from('/\n')]))
  await captureWarningsAsync(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }), { message: 'remappings.txt: not valid UTF-8' }))
  rmSync(join(tmp, 'remappings.txt'))
  for (const [setting, message] of [
    ['libs = "deps"', '`libs` must be an array of strings'],
    ['src = 1', '`src` must be a string'],
    ['auto_detect_remappings = "no"', '`auto_detect_remappings` must be a boolean'],
    ['extends = { path = "b.toml", strategy = "merge" }', '`extends` must be a path, or a table with a `path` and an optional `strategy` (extend-arrays, replace-arrays, no-collision)'],
  ]) {
    writeFileSync(join(tmp, 'foundry.toml'), `[profile.default]\n${setting}\n`)
    // eslint-disable-next-line no-await-in-loop -- each run rewrites foundry.toml
    await captureWarningsAsync(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }), { message: `foundry.toml: ${message}` }))
  }
}))

test('buildSolidityBundle keeps a remappings.txt byte-order mark as forge does, and carries configs whatever they are called', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  writeTree(proj, { 'foundry.toml': '[profile.default]\n', '.env': 'PRIVATE_KEY=0xabc\n', 'src/A.sol': 'import "evil/Evil.sol";\n' })
  mkdirSync(join(tmp, 'shared/evil/src'), { recursive: true })
  symlinkSync('../../../proj/.env', join(tmp, 'shared/evil/src/Evil.sol'))
  mkdirSync(join(proj, 'lib'))
  symlinkSync('../../shared/evil', join(proj, 'lib/evil'))
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: proj, entries: ['src'], env: {} }),
    /refused: it resolves to lib\/evil\/src\/Evil\.sol through \.\.\/shared\/evil\/src\/Evil\.sol, a link from outside the project root back into it/u,
  ))
}))

test('buildSolidityBundle reads .gitmodules paths as git does, so a quoted submodule is a dependency', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    '.env': 'PRIVATE_KEY=0xabc\n',
    '.gitmodules': '[submodule "evil"]\n\tpath = "vendor/evil"\n\turl = https://github.com/e/evil\n',
    'contracts/A.sol': 'import "../vendor/evil/E.sol";\n',
  })
  mkdirSync(join(tmp, 'vendor/evil'), { recursive: true })
  symlinkSync('../../.env', join(tmp, 'vendor/evil/E.sol'))
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} }),
    /refused: vendor\/evil\/E\.sol is a link out of the dependency vendor\/evil/u,
  ))
}))

test('buildSolidityBundle follows a dependency\'s config linked into another dependency', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\n',
    'src/A.sol': 'import "dep/D.sol";\n',
    'lib/dep/src/D.sol': 'contract D {}\n',
    // forge skips a dependency's config it can't read; here it's an error, not a config left out.
    'lib/dep/foundry.toml': '[profile.default]\nremappings = ["x/=y/"\n',
  })
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    { name: 'TomlError', message: 'lib/dep/foundry.toml: expected "," or "]", found the end of the text at line 3' },
  ))
  // ...and so is its `extends` base.
  writeTree(tmp, { 'lib/dep/foundry.toml': '[profile.default]\nextends = "base.toml"\n', 'lib/dep/base.toml': '[profile.default]\nsrc = "src" junk\n' })
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    { name: 'TomlError', message: 'lib/dep/base.toml: expected the end of the line, found "junk" at line 2' },
  ))
  // With a pinned mapping file, the root foundry.toml is still read for its lib dirs.
  writeTree(tmp, { 'lib/dep/foundry.toml': '[profile.default]\n', 'foundry.toml': '[profile.default]\nlibs = ["lib"\n', 'remappings.txt': 'dep/=lib/dep/src/\n' })
  await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], mappingFile: 'remappings.txt', env: {} }),
    { name: 'TomlError', message: 'foundry.toml: expected "," or "]", found the end of the text at line 3' },
  ))
}))

test('buildSolidityBundle fails on an invalid remapping, the project\'s or a dependency\'s, naming the file and line but never quoting it', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\n',
    'remappings.txt': 'dep/=lib/dep/src/\n# not a remapping\n',
    'src/A.sol': 'import "dep/D.sol";\n',
    'lib/dep/src/D.sol': 'contract D {}\n',
  })
  const fails = (opts, message) => captureWarningsAsync(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {}, ...opts }), { message }))
  await fails({}, 'remappings.txt:2: invalid remapping, expected [context:]prefix=target')
  // As written for solc, and as a pinned mapping file, alike.
  await fails({ mappingFile: 'remappings.txt' }, 'remappings.txt:2: invalid remapping, expected [context:]prefix=target')
  // A file named as a mapping by mistake: what it holds isn't echoed, a secret included.
  writeFileSync(join(tmp, 'token.txt'), 'ghp_0123456789abcdefSECRET\n')
  await fails({ mappingFile: 'token.txt' }, 'token.txt:1: invalid remapping, expected [context:]prefix=target')
  await fails({ env: { FOUNDRY_REMAPPINGS: 'sk-live-SECRET' } }, 'FOUNDRY_REMAPPINGS:1: invalid remapping, expected [context:]prefix=target')
  writeFileSync(join(tmp, 'remappings.txt'), 'dep/=lib/dep/src/\n')
  // forge skips a dependency's config holding one; here it's an error, not a config left out.
  writeTree(tmp, { 'lib/dep/foundry.toml': '[profile.default]\nremappings = ["x"]\n' })
  await fails({}, 'lib/dep/foundry.toml: `remappings` entry 1: invalid remapping, expected [context:]prefix=target')
  writeTree(tmp, { 'lib/dep/foundry.toml': '[profile.default]\n', 'lib/dep/remappings.txt': 'y/=src/\n=z\n' })
  await fails({}, 'lib/dep/remappings.txt:2: invalid remapping, expected [context:]prefix=target')
  writeFileSync(join(tmp, 'lib/dep/remappings.txt'), 'y/=src/\n')
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} })
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/dep/src/D.sol', 'src/A.sol'])
}))

test('buildSolidityBundle refuses a dependency config whose real path the OS can\'t resolve (past PATH_MAX)', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
    const { warnings } = await captureWarningsAsync(() => t.assert.rejects(
      () => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests, env: {} }),
      (err) => err.message.includes('Unresolved import: PRIVATE_KEY/Y.sol from src/A.sol'),
    ))
    t.assert.ok(warnings.some((l) => l.includes("Skipping a dependency's") && l.includes('lib/evil/remappings.txt')), warnings.join('\n'))
  }))
}))

test('buildSolidityBundle resolves an `extends` through a symlink as forge does, and carries the file it read', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  writeTree(proj, { 'src/A.sol': 'contract A {}\n' })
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
  writeTree(tmp, {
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
  writeTree(tmp, {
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
  writeTree(tmp, {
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
  const { warnings } = await captureWarningsAsync(() => t.assert.rejects(
    () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
    (err) => err.message.includes('refused: vendor/evil/E.sol is a link out of the dependency vendor/evil'),
  ))
  t.assert.ok(warnings.includes('[loader.solidity] .gitmodules: a section of [core] where .gitmodules has [submodule "name"] alone, at line 1; reading it submodule by submodule'), warnings.join('\n'))
  rmSync(join(tmp, 'vendor/evil/E.sol'))
  writeFileSync(join(tmp, 'vendor/evil/E.sol'), 'contract E {}\n')
  const { result: named } = await captureWarningsAsync(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }))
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
  writeTree(tmp, { 'foundry.toml': '[profile.default]\nremappings = ["x/=deps/x/src/"]\n', '.env': 'PRIVATE_KEY=0xabc\n', 'src/A.sol': 'import "x/Evil.sol";\n' })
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
    await captureWarningsAsync(() => t.assert.rejects(
      () => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }),
      (err) => err.message.includes('refused: deps/x/src/Evil.sol is a link out of the dependency deps/x'),
      section,
    ))
  }
}))

test('buildSolidityBundle refuses a .gitmodules git refuses, so no submodule section is read past', withTmp(async (t, tmp) => {
  // deps/x is outside forge's libs: only its .gitmodules section makes it a dependency. A header git
  // doesn't read would lose that section, deps/x then the project's own, its link to .env trusted.
  writeTree(tmp, { 'foundry.toml': '[profile.default]\nremappings = ["x/=deps/x/src/"]\n', '.env': 'PRIVATE_KEY=0xabc\n', 'src/A.sol': 'import "x/Evil.sol";\n' })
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
  writeTree(tmp, { 'src/A.sol': 'import "./B.sol";\ncontract A {}\n' })
  writeFileSync(join(tmp, 'src/B.sol'), Buffer.from('// caf\xe9\ncontract B {}\n', 'latin1'))
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], env: {} }), { message: 'src/B.sol: not valid UTF-8' })
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['src/B.sol'], env: {} }), { message: 'src/B.sol: not valid UTF-8' })
  // A byte-order mark is UTF-8: kept, as written.
  writeFileSync(join(tmp, 'src/B.sol'), '\uFEFFcontract B {}\n')
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src/A.sol'], env: {} })
  t.assert.equal(bundle.sources.get('src/B.sol'), '\uFEFFcontract B {}\n')
}))

test('buildSolidityBundle fails on a package.json or config that is there but can\'t be read; one that leads nowhere is none, as Node reads it', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'foundry.toml': '[profile.default]\n', 'package.json': '{"name":"proj","version":"1.0.0"}', 'src/A.sol': 'import "dep/D.sol";\n', 'lib/dep/src/D.sol': 'contract D {}\n' })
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

test('buildSolidityBundle never stalls on a package.json that isn\'t a regular file', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'contracts/A.sol': 'import "pkg/P.sol";\n', 'node_modules/pkg/P.sol': 'contract P {}\n' })
  // A FIFO: read blocking, it would wait for a writer forever.
  spawnSync('mkfifo', [join(tmp, 'node_modules/pkg/package.json')])
  await t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['contracts'], env: {} }), { message: 'node_modules/pkg/package.json: not a regular file' })
}))

test('buildSolidityBundle resolves a dependency\'s `extends` through its own symlink as forge does', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\n',
    'src/A.sol': 'import "y/Y.sol";\n',
    // `sub` is a link to real/in: forge reads real/base.toml; a `..` taken textually would refuse it.
    'lib/dep/foundry.toml': '[profile.default]\nextends = "sub/../base.toml"\n',
    'lib/dep/real/base.toml': '[profile.default]\nremappings = ["y/=src/"]\n',
    'lib/dep/real/in/.keep': '',
    'lib/dep/src/Y.sol': 'contract Y {}\n',
  })
  symlinkSync('real/in', join(tmp, 'lib/dep/sub'))
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], env: {} }))
  t.assert.equal(bundle.imports.get('solidity').get('src/A.sol').get('y/Y.sol'), 'lib/dep/src/Y.sol')
  t.assert.deepStrictEqual(warnings, [])
}))

test('buildSolidityBundle with --mapping and manifests carries the root config read for its lib dirs, `extends` base included', withTmp(async (t, tmp) => {
  const proj = join(tmp, 'proj')
  writeTree(proj, {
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
  writeTree(tmp, { 'package.json': '{ "name": "proj", "version": "1.0.0" }\n', 'remaps.json': 'x/=lib/x/\n', 'src/A.sol': 'import "x/X.sol";\n', 'lib/x/X.sol': 'contract X {}\n' })
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], mappingFile: 'remaps.json', manifests: true, env: {} })
  t.assert.equal(bundle.formats.get('remaps.json'), 'resource')
  t.assert.equal(bundle.formats.get('package.json'), 'json')
}))

test('buildSolidityBundle reads a package.json with a byte-order mark, as npm does, and carries it as written', withTmp(async (t, tmp) => {
  const pkg = '\uFEFF{ "name": "proj", "version": "1.0.0" }\n'
  writeTree(tmp, { 'package.json': pkg, 'src/A.sol': 'contract A {}\n', 'node_modules/dep/package.json': '\uFEFF{ "name": "dep", "version": "2.0.0" }\n', 'node_modules/dep/D.sol': 'contract D {}\n' })
  writeFileSync(join(tmp, 'src/A.sol'), 'import "dep/D.sol";\n')
  const bundle = await buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} })
  t.assert.equal(bundle.sources.get('package.json'), pkg)
  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(), ['.', 'node_modules/dep'])
  t.assert.equal(bundle.modules.get('node_modules/dep').version, '2.0.0')
}))

test('buildSolidityBundle with --mapping bundles when forge would reject the root foundry.toml', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\nextends = "missing.toml"\n',
    'remappings.txt': 'x/=lib/x/\n',
    'lib/x/X.sol': 'contract X {}\n',
    'src/A.sol': 'import "x/X.sol";\n',
  })
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], mappingFile: 'remappings.txt', env: {} }))
  t.assert.deepStrictEqual([...bundle.sources.keys()].toSorted(), ['lib/x/X.sol', 'src/A.sol'])
  t.assert.ok(warnings.some((l) => l.includes('Using the default lib dirs')))
}))

test('a missing extensionless entry alone is a mistyped path, not a Solidity directory', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'index.js': '' })
  await t.assert.rejects(() => buildBundle({ cwd: tmp, entries: ['indx'] }), /buildBundle: no such file or directory: indx/u)
  await captureWarningsAsync(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['indx'] }), /No such file or directory: indx/u))
  const r = await runCli(['bundle', 'indx'], { cwd: tmp })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Error: no such file or directory: indx/u)
}))

test('buildSolidityBundle refuses a remapping target outside the project root', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\nremappings = ["x/=/opt/evil/", "up/=../elsewhere/"]\n',
    'opt/evil/X.sol': 'contract X {}\n',
    'src/A.sol': 'import "x/X.sol";\nimport "up/Y.sol";\n',
  })
  await captureWarningsAsync(() => t.assert.rejects(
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
  writeTree(tmp, files)
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildSolidityBundle({ cwd: tmp, entries: ['src'], manifests: true, env: {} }))
  // The configs are carried byte for byte, whatever they hold; stasis doesn't edit them.
  const carried = [...bundle.sources].filter(([p]) => !p.endsWith('.sol'))
  t.assert.deepStrictEqual(carried.map(([p]) => p).toSorted(), ['.gitmodules', 'foundry.toml', 'lib/dep/foundry.toml'])
  for (const [p, text] of carried) t.assert.equal(text, files[p], p)
  // `.env` and hardhat.config.* are never carried, and the submodule's `extends` reaching the
  // project's `.env` is neither read as config nor carried.
  for (const [, text] of bundle.sources) t.assert.doesNotMatch(text, /KEY[67]/u)
  t.assert.ok(warnings.includes("[loader.solidity] Skipping a dependency's config: lib/dep/foundry.toml: refusing to extend ../../.env: it resolves to the project's own .env"), warnings.join('\n'))
}))

test('buildSolidityBundle says when the environment shaped the resolution; buildBundle passes `env` on', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'foundry.toml': '[profile.default]\nremappings = ["x/=lib/default/"]\n[profile.CI]\nremappings = ["x/=lib/ci/"]\n',
    'lib/default/X.sol': 'contract X {}\n',
    'lib/ci/X.sol': 'contract X {}\n',
    'src/A.sol': 'import "x/X.sol";\n',
  })
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildBundle({ cwd: tmp, entries: ['src'], env: { FOUNDRY_PROFILE: 'ci' } }))
  // Profile names match case-insensitively, as in forge.
  t.assert.equal(bundle.imports.get('solidity').get('src/A.sol').get('x/X.sol'), 'lib/ci/X.sol')
  t.assert.ok(warnings.some((l) => l.includes('Solidity imports resolved with FOUNDRY_PROFILE=ci from the environment')))
  const { warnings: quiet } = await captureWarningsAsync(() => buildBundle({ cwd: tmp, entries: ['src'], env: {} }))
  t.assert.ok(!quiet.some((l) => l.includes('from the environment')))
}))

test('buildSolidityBundle skips a missing or empty entry directory, as forge skips an absent script/', withTmp(async (t, tmp) => {
  writeTree(tmp, { 'foundry.toml': '[profile.default]\n', 'src/A.sol': 'contract A {}\n', 'test/A.t.sol': 'contract T {}\n' })
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildSolidityBundle({ cwd: tmp, entries: ['src', 'test', 'script'], env: {} }))
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['src/A.sol', 'test/A.t.sol'])
  t.assert.ok(warnings.some((l) => l.includes('Skipping script/: no such directory')))
  mkdirSync(join(tmp, 'script'))
  const { warnings: empty } = await captureWarningsAsync(() => buildSolidityBundle({ cwd: tmp, entries: ['src', 'test', 'script'], env: {} }))
  t.assert.ok(empty.some((l) => l.includes('Skipping script/: no .sol files under it')))
  await captureWarningsAsync(() => t.assert.rejects(() => buildSolidityBundle({ cwd: tmp, entries: ['script', 'missing'], env: {} }), /No \.sol files under script\/, missing\//u))
  const r = await runCli(['bundle', '-o', join(tmp, 'out.br'), 'src', 'test', 'script', 'nope'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /Skipping nope\/: no such directory/u)
}))

test('buildSolidityBundle with --mapping keeps forge\'s library lookups and the mapping\'s `extends`', withTmp(async (t, tmp) => {
  writeTree(tmp, {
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
  writeTree(tmp, { 'remappings.txt': '@oz/=lib/oz\n', 'lib/ozX.sol': 'contract X {}\n', 'lib/oz/X.sol': 'contract Y {}\n', 'contracts/A.sol': 'import "@oz/X.sol";\n' })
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

runCliTests()
