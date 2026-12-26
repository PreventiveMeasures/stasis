/* eslint-disable no-await-in-loop -- one build at a time: each case rewrites the tree the last one read */
import { test } from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { Bundle } from '@exodus/stasis-core/bundle'
import { buildBundle, buildCommandBundle, buildSolidityBundle } from '../stasis/src/cmd/bundle.js'
import { pathsOf } from './bundle-cmd.helper.js'
import { fixturePath, readBundle, writeTree } from './files.helper.js'
import { cliTest, runCli, runCliTests } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'
import { layTree, withTree } from './tree.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// Solidity bundles, through buildSolidityBundle(), buildBundle() and the CLI. The loader alone: solidity-loader.test.js.

const fixtures = fixturePath('solidity-bundle')

// The bundle of the project `cwd`: of its src/, with nothing set in the environment, unless `options` say otherwise.
const build = (cwd, options) => buildSolidityBundle({ cwd, entries: ['src'], env: {}, ...options })
const buildFixture = (name, options) => build(join(fixtures, name), { entries: ['src/A.sol'], ...options })

// That it fails with `error` -> what it warned.
const fails = async (t, error, cwd, options) => (await captureWarningsAsync(() => t.assert.rejects(build(cwd, options), error))).warnings
// The error of a bundle whose unresolved imports are `imports` alone: `<spec> from <file>` -> why it is refused.
const refuses = (imports) => ({
  message: ['Solidity bundle has unresolved imports:', ...Object.entries(imports).map(([what, why]) => `  Unresolved import: ${what} (refused: ${why})`)].join('\n'),
})

// What `from` imports: each specifier -> its target.
const importsOf = (bundle, from) => Object.fromEntries(bundle.imports.get('solidity').get(from))
// Each module's directory -> its identity and the paths of its files.
const modulesOf = (bundle) => Object.fromEntries([...bundle.modules].map(([dir, { name, version, ecosystem, files }]) => [dir, { name, version, ecosystem, files: Object.keys(files).toSorted() }]))

test('buildSolidityBundle produces a Bundle with sources, formats, imports, entries', async (t) => {
  const bundle = await buildFixture('basic')
  t.assert.ok(bundle instanceof Bundle)
  t.assert.deepStrictEqual(bundle.config, { scope: 'full' })
  t.assert.deepStrictEqual([...bundle.entries], ['src/A.sol'])
  // No package.json anywhere: the workspace's bucket, by the bundle's own name for it.
  t.assert.deepStrictEqual(modulesOf(bundle), { '.': { name: 'solidity-bundle', version: '0.0.0', ecosystem: undefined, files: ['src/A.sol', 'src/B.sol'] } })
  t.assert.equal(bundle.modules.get('.').files['src/A.sol'], readFileSync(join(fixtures, 'basic/src/A.sol'), 'utf8'))
  t.assert.deepStrictEqual(Object.fromEntries(bundle.formats), { 'src/A.sol': 'solidity', 'src/B.sol': 'solidity' })
  // Under the condition "solidity", not a JS bundle's "*".
  t.assert.deepStrictEqual([...bundle.imports.keys()], ['solidity'])
  t.assert.deepStrictEqual(importsOf(bundle, 'src/A.sol'), { './B.sol': 'src/B.sol' })
})

for (const [fixture, mappingFile] of [['with-remappings-txt', 'remappings.txt'], ['with-foundry-toml', 'foundry.toml']]) {
  test(`buildSolidityBundle reads remappings from a ${mappingFile} mapping file, which it leaves out`, async (t) => {
    const bundle = await buildFixture(fixture, { mappingFile })
    t.assert.deepStrictEqual(modulesOf(bundle)['.'].files, ['lib/openzeppelin-contracts/contracts/utils/Math.sol', 'src/A.sol'])
    t.assert.deepStrictEqual(importsOf(bundle, 'src/A.sol'), { '@openzeppelin/contracts/utils/Math.sol': 'lib/openzeppelin-contracts/contracts/utils/Math.sol' })
  })
}

test('buildSolidityBundle places node_modules files in per-package modules buckets with name+version from package.json', async (t) => {
  const bundle = await buildFixture('with-node-modules', { mappingFile: 'remappings.txt' })
  t.assert.deepStrictEqual(modulesOf(bundle), {
    '.': { name: 'my-app', version: '0.1.0', ecosystem: undefined, files: ['src/A.sol'] },
    // npm's install layout, so npm's, not anything of Solidity's.
    'node_modules/@oz/contracts': { name: '@oz/contracts', version: '5.0.0', ecosystem: 'npm', files: ['utils/Math.sol'] },
    'node_modules/foo': { name: 'foo', version: '1.2.3', ecosystem: 'npm', files: ['X.sol'] },
  })
  // Imports keep the paths from the project, whichever bucket a target is in.
  t.assert.deepStrictEqual(importsOf(bundle, 'src/A.sol'), {
    'foo/X.sol': 'node_modules/foo/X.sol',
    '@oz/contracts/utils/Math.sol': 'node_modules/@oz/contracts/utils/Math.sol',
  })
})

test('buildSolidityBundle attributes Soldeer deps as `soldeer` and github-submodule libs as `github`', async (t) => {
  t.assert.deepStrictEqual(modulesOf(await buildFixture('with-deps-ecosystems', { mappingFile: 'remappings.txt' })), {
    '.': { name: 'solidity-bundle', version: '0.0.0', ecosystem: undefined, files: ['src/A.sol'] },
    // By the name of its directory, `<name>-<version>`.
    'dependencies/solmate-6.8.0': { name: 'solmate', version: '6.8.0', ecosystem: 'soldeer', files: ['src/Token.sol'] },
    // By its url in .gitmodules, with no package.json or branch to take a version from.
    'lib/openzeppelin-contracts': { name: 'OpenZeppelin/openzeppelin-contracts', version: '0.0.0', ecosystem: 'github', files: ['contracts/utils/Math.sol'] },
  })
})

test('buildSolidityBundle takes a submodule for a `github` dependency only where its .gitmodules url is GitHub\'s', withCopy(join(fixtures, 'with-deps-ecosystems'), async (t, tmp) => {
  const SUB = 'lib/openzeppelin-contracts'
  // `url` quoted, so a `#` or `;` in it is no comment; `value` as written.
  const modules = async (url, value = `"${url}"`) => {
    writeFileSync(join(tmp, '.gitmodules'), `[submodule "${SUB}"]\n\tpath = ${SUB}\n\turl = ${value}\n`)
    return modulesOf(await build(tmp, { entries: ['src/A.sol'], mappingFile: 'remappings.txt' }))
  }
  const files = ['contracts/utils/Math.sol']
  const github = { name: 'OpenZeppelin/openzeppelin-contracts', version: '0.0.0', ecosystem: 'github', files }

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
  ]) t.assert.deepStrictEqual((await modules(url))[SUB], github, url)
  // Unquoted, a `#` starts a comment, to git as to the reader: the url ends before it.
  t.assert.deepStrictEqual((await modules(null, 'https://github.com/OpenZeppelin/openzeppelin-contracts.git#v5.0.0'))[SUB], github)

  // Any other url names no GitHub repository, however much of one it holds: the submodule is no `github` dependency,
  // and its files go by the nearest package.json, as any outside node_modules do. With none, they are the workspace's,
  // first-party, which `stasis audit` asks no one about.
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
    // scp's `host:path` behind a scheme, as a package.json may spell it: to git, the host `github.com:OpenZeppelin`'s
    // path `/openzeppelin-contracts.git`.
    'ssh://git@github.com:OpenZeppelin/openzeppelin-contracts.git',
    'git+ssh://git@github.com:OpenZeppelin/openzeppelin-contracts.git',
    // A `#`, which git asks the host for as part of the path, where npm takes a committish.
    'git@github.com:OpenZeppelin/openzeppelin-contracts.git#mirror',
    'https://github.com/OpenZeppelin/openzeppelin-contracts.git#v5.0.0',
    // Transports git doesn't have: it looks for a remote helper of that name.
    'git+https://github.com/OpenZeppelin/openzeppelin-contracts.git',
    'HTTPS://github.com/OpenZeppelin/openzeppelin-contracts',
  ]) {
    const { '.': root, ...dependencies } = await modules(url)
    t.assert.deepStrictEqual(Object.keys(dependencies), ['dependencies/solmate-6.8.0'], url)
    t.assert.deepStrictEqual([root.ecosystem, root.files], [undefined, [`${SUB}/contracts/utils/Math.sol`, 'src/A.sol']], url)
  }

  // With a package.json, as OpenZeppelin's checkout has, its own bucket under that name, still first-party; a GitHub
  // url makes it the `github` dependency, the package.json giving its version.
  writeTree(tmp, { [`${SUB}/package.json`]: { name: '@openzeppelin/contracts', version: '5.0.0' } })
  t.assert.deepStrictEqual((await modules('https://notgithub.com/OpenZeppelin/openzeppelin-contracts.git'))[SUB], { name: '@openzeppelin/contracts', version: '5.0.0', ecosystem: undefined, files })
  t.assert.deepStrictEqual((await modules('https://github.com/OpenZeppelin/openzeppelin-contracts.git'))[SUB], { ...github, version: '5.0.0' })
}))

test('buildSolidityBundle resolves scoped and unscoped node_modules packages with no mapping', withTree({
  'contracts/A.sol': 'import "hardhat/console.sol";\nimport "@scope/pkg/contracts/X.sol";\ncontract A {}\n',
  'node_modules/hardhat/package.json': { name: 'hardhat', version: '2.22.0' },
  'node_modules/hardhat/console.sol': 'library console {}\n',
  // An `exports` map without the Solidity paths doesn't hide them.
  'node_modules/@scope/pkg/package.json': { name: '@scope/pkg', version: '1.0.0', exports: { '.': './index.js' } },
  'node_modules/@scope/pkg/contracts/X.sol': 'contract X {}\n',
}, async (t, tmp) => {
  const bundle = await build(tmp, { entries: ['contracts/A.sol'] })
  t.assert.deepStrictEqual(modulesOf(bundle), {
    '.': { name: 'solidity-bundle', version: '0.0.0', ecosystem: undefined, files: ['contracts/A.sol'] },
    'node_modules/hardhat': { name: 'hardhat', version: '2.22.0', ecosystem: 'npm', files: ['console.sol'] },
    'node_modules/@scope/pkg': { name: '@scope/pkg', version: '1.0.0', ecosystem: 'npm', files: ['contracts/X.sol'] },
  })
  t.assert.deepStrictEqual(importsOf(bundle, 'contracts/A.sol'), {
    'hardhat/console.sol': 'node_modules/hardhat/console.sol',
    '@scope/pkg/contracts/X.sol': 'node_modules/@scope/pkg/contracts/X.sol',
  })
}))

test('buildSolidityBundle resolves nested node_modules from the importing source (Node-style walk)', async (t) => {
  const bundle = await buildFixture('nm-nested')
  t.assert.deepStrictEqual(modulesOf(bundle), {
    '.': { name: 'my-app', version: '0.1.0', ecosystem: undefined, files: ['src/A.sol'] },
    'node_modules/@dep/x': { name: '@dep/x', version: '1.0.0', ecosystem: 'npm', files: ['Y.sol'] },
    'node_modules/@dep/x/node_modules/@inner/z': { name: '@inner/z', version: '2.0.0', ecosystem: 'npm', files: ['Z.sol'] },
  })
  t.assert.deepStrictEqual(importsOf(bundle, 'node_modules/@dep/x/Y.sol'), { '@inner/z/Z.sol': 'node_modules/@dep/x/node_modules/@inner/z/Z.sol' })
})

test('buildSolidityBundle resolves Foundry-style project-relative imports without a virtual src/= remapping', async (t) => {
  // src/A.sol, imported as `src/A.sol`, is no entry.
  const bundle = await buildFixture('non-relative-entry', { entries: ['src/B.sol'] })
  t.assert.deepStrictEqual([...bundle.entries], ['src/B.sol'])
  t.assert.deepStrictEqual(modulesOf(bundle)['.'].files, ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(importsOf(bundle, 'src/B.sol'), { 'src/A.sol': 'src/A.sol' })
})

test('buildSolidityBundle deduplicates files imported by multiple entries', async (t) => {
  const bundle = await buildFixture('shared', { entries: ['src/A.sol', 'src/B.sol'] })
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['src/A.sol', 'src/B.sol'])
  t.assert.deepStrictEqual(modulesOf(bundle)['.'].files, ['src/A.sol', 'src/B.sol', 'src/Shared.sol'])
})

test('buildSolidityBundle normalises ./src/A.sol-style entries', async (t) => {
  t.assert.deepStrictEqual([...(await buildFixture('basic', { entries: ['./src/A.sol'] })).entries], ['src/A.sol'])
})

for (const [name, fixture, options, error] of [
  ['rejects an empty entry list', 'basic', { entries: [] }, /at least one entry/],
  ['rejects non-.sol entries', 'basic', { entries: ['src/A.txt'] }, /not a \.sol file/],
  ['rejects entries that escape baseDir', 'basic', { entries: ['../missing/src/A.sol'] }, /Entry escapes baseDir/],
  ['rejects a directory entry holding no .sol file', 'foundry-project', { entries: ['docs'] }, /No \.sol files under docs\//u],
  ['throws when an entry file is missing on disk', 'basic', { entries: ['src/DoesNotExist.sol'] }, /Missing entry: src\/DoesNotExist\.sol/],
  ['throws on an unresolved import (spec has no remapping or relative match)', 'missing', {}, /Solidity bundle has unresolved imports[\s\S]*@missing\/Nope\.sol/u],
  ['throws when a remapped target is missing on disk', 'missing-on-disk', { mappingFile: 'remappings.txt' }, /Solidity bundle has unresolved imports[\s\S]*@oz\/X\.sol/u],
  ['throws when a node_modules file has no resolvable package.json', 'nm-no-pkg', { mappingFile: 'remappings.txt' }, /No package\.json with name\+version found for node_modules\/foo\/X\.sol/],
]) {
  test(`buildSolidityBundle ${name}`, (t) => fails(t, error, join(fixtures, fixture), { entries: ['src/A.sol'], ...options }))
}

// A Foundry project bundled the way `forge build` resolves it (the fixture's remappings are what forge v1.8.3 prints
// for it, and solc loads exactly the files bundled here).
const foundryProject = { entries: ['src', 'test', 'script'] }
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
const foundryManifests = ['.gitmodules', 'foundry.toml', 'lib/forge-std/foundry.toml', 'lib/openzeppelin-contracts/foundry.toml', 'lib/openzeppelin-contracts/remappings.txt']

test('buildSolidityBundle bundles a Foundry project the way forge build resolves it', async (t) => {
  const bundle = await buildFixture('foundry-project', foundryProject)
  // Directory entries: every .sol under src/test/script, imported or not (Standalone.sol).
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['script/Deploy.s.sol', 'src/Counter.sol', 'src/Standalone.sol', 'test/Counter.t.sol'])
  // Commented-out imports and strings are not followed; no config file is bundled by default.
  t.assert.deepStrictEqual(pathsOf(bundle), foundryProjectFiles)
  // [profile.default]'s (auto-detected) remappings, not [profile.ci]'s listed above them.
  t.assert.deepStrictEqual(importsOf(bundle, 'src/Counter.sol'), {
    '@openzeppelin/contracts/token/ERC20.sol': 'lib/openzeppelin-contracts/contracts/token/ERC20.sol',
    'solmate/tokens/ERC20.sol': 'lib/solmate/src/tokens/ERC20.sol',
  })
  // forge-std's own foundry.toml maps ds-test into its nested lib.
  t.assert.equal(importsOf(bundle, 'lib/forge-std/src/Test.sol')['ds-test/test.sol'], 'lib/forge-std/lib/ds-test/src/test.sol')
  // OpenZeppelin's forge-std import is scoped to its own copy (a contextual remapping).
  t.assert.equal(importsOf(bundle, 'lib/openzeppelin-contracts/contracts/token/ERC20.sol')['forge-std/Vm.sol'], 'lib/openzeppelin-contracts/lib/forge-std/src/Vm.sol')
  t.assert.deepStrictEqual(importsOf(bundle, 'script/Deploy.s.sol'), { 'forge-std/Script.sol': 'lib/forge-std/src/Script.sol', 'src/Counter.sol': 'src/Counter.sol' })
  t.assert.equal(bundle.modules.get('lib/forge-std').ecosystem, 'github')
})

test('buildSolidityBundle with manifests carries the build description files', async (t) => {
  const bundle = await buildFixture('foundry-project', { ...foundryProject, manifests: true })
  t.assert.deepStrictEqual(pathsOf(bundle), [...foundryProjectFiles, ...foundryManifests].toSorted())
  for (const manifest of foundryManifests) {
    t.assert.equal(bundle.formats.get(manifest), 'resource', manifest)
    t.assert.equal(bundle.sources.get(manifest), readFileSync(join(fixtures, 'foundry-project', manifest), 'utf8'))
  }
  // They are not entries, and a nested one stays in its dependency's bucket.
  t.assert.ok(!bundle.entries.has('foundry.toml'))
  t.assert.ok(Object.hasOwn(bundle.modules.get('lib/forge-std').files, 'foundry.toml'))
  t.assert.equal(Bundle.parse(bundle.serialize()).formats.get('lib/openzeppelin-contracts/remappings.txt'), 'resource')
})

test('buildSolidityBundle names each file by its name and by every file reaching it: a script\'s bundle:build, a test\'s bundle:test, any other\'s bundle, unless a reason is given', withTree({
  'foundry.toml': '[profile.default]\n',
  'script/Deploy.s.sol': 'import "../src/A.sol";\ncontract Deploy {}\n',
  'src/A.sol': 'import "./H.s.sol";\ncontract A {}\n',
  'src/H.s.sol': 'import "./L.sol";\ncontract H {}\n',
  'src/L.sol': 'contract L {}\n',
}, async (t, tmp) => {
  const reasonOf = ({ reason }) => Object.fromEntries(Object.entries(reason).map(([consumer, files]) => [consumer, files.toSorted()]))
  // What the script deploys and the test tests.
  const deployed = ['lib/openzeppelin-contracts/contracts/token/ERC20.sol', 'lib/openzeppelin-contracts/contracts/utils/Context.sol', 'lib/openzeppelin-contracts/lib/forge-std/src/Vm.sol', 'lib/solmate/src/tokens/ERC20.sol', 'src/Counter.sol']
  const forgeScript = ['lib/forge-std/src/Script.sol', 'lib/forge-std/src/Vm.sol']
  const forgeTest = ['lib/forge-std/lib/ds-test/src/test.sol', 'lib/forge-std/src/Test.sol', 'lib/forge-std/src/Vm.sol']
  // A manifest is each consumer's whose file it scopes: here, every one's.
  t.assert.deepStrictEqual(reasonOf(await buildFixture('foundry-project', { ...foundryProject, manifests: true })), {
    // forge-std's Script.sol and Test.sol are plain .sol files, so the app's by name, and what they reach.
    'bundle': [...new Set([...deployed, ...forgeScript, ...forgeTest]), 'src/Standalone.sol', ...foundryManifests].toSorted(),
    'bundle:build': [...deployed, ...forgeScript, 'script/Deploy.s.sol', ...foundryManifests].toSorted(),
    'bundle:test': [...deployed, ...forgeTest, 'test/Counter.t.sol', ...foundryManifests].toSorted(),
  })
  // A script alone: what it reaches is bundle:build's, and what a plain file reaches the app's too, a script included.
  const script = { entries: ['script/Deploy.s.sol'] }
  const tree = ['script/Deploy.s.sol', 'src/A.sol', 'src/H.s.sol', 'src/L.sol']
  t.assert.deepStrictEqual(reasonOf(await build(tmp, script)), { 'bundle': ['src/A.sol', 'src/H.s.sol', 'src/L.sol'], 'bundle:build': tree })
  // A reason given is the whole tree's: nothing is named by its name.
  t.assert.deepStrictEqual(reasonOf(await build(tmp, { ...script, reason: 'build' })), { bundle: tree })
  t.assert.deepStrictEqual(reasonOf(await buildCommandBundle({ cwd: tmp, builds: [{ ...script, reason: 'build' }] })), { 'bundle:build': tree })
  // Beside a build of none, whose files are named by theirs.
  const { reason } = await buildCommandBundle({ cwd: join(fixtures, 'foundry-project'), builds: [{ entries: ['src', 'script'] }, { entries: ['test'], reason: 'tool' }] })
  t.assert.deepStrictEqual(Object.keys(reason), ['bundle', 'bundle:build', 'bundle:tool'])
  t.assert.ok(reason['bundle:tool'].includes('test/Counter.t.sol') && !reason.bundle.includes('test/Counter.t.sol'))
}))

// --- Confining dependencies -------------------------------------------------------------------

test('buildSolidityBundle refuses an import of a non-.sol file, however it is spelled', withTree({
  'foundry.toml': '[profile.default]\n',
  '.env': 'PRIVATE_KEY=0xabc\n',
  'src/A.sol': 'import "evil/E.sol";\n',
  'lib/evil/src/E.sol': 'import ".env";\nimport "../../../.env";\n',
}, (t, tmp) => fails(t, refuses({
  '.env from lib/evil/src/E.sol': 'it resolves to .env, which is not a .sol file',
  '../../../.env from lib/evil/src/E.sol': 'it resolves to .env, which is not a .sol file',
}), tmp)))

test('buildSolidityBundle refuses a remapping target outside the project root', withTree({
  'foundry.toml': '[profile.default]\nremappings = ["x/=/opt/evil/", "up/=../elsewhere/"]\n',
  'opt/evil/X.sol': 'contract X {}\n',
  'src/A.sol': 'import "x/X.sol";\nimport "up/Y.sol";\n',
}, (t, tmp) => fails(t, refuses({
  'x/X.sol from src/A.sol': 'it resolves to /opt/evil/X.sol, outside the project root',
  'up/Y.sol from src/A.sol': 'it resolves to ../elsewhere/Y.sol, outside the project root',
}), tmp)))

test('buildSolidityBundle refuses a symlink whose target escapes the bundle root', withTree({
  'outside/Secret.sol': '// SPDX-License-Identifier: MIT\n',
  'proj/A.sol': 'import "./link.sol";\n',
}, async (t, tmp) => {
  symlinkSync(join(tmp, 'outside/Secret.sol'), join(tmp, 'proj/link.sol'))
  await fails(t, /symlink escaping bundle root/, join(tmp, 'proj'), { entries: ['A.sol'] })
}))

test('buildSolidityBundle never follows a link from outside the root back into it', withTree({
  'proj/foundry.toml': '[profile.default]\n',
  'proj/.env': 'PRIVATE_KEY=0xabc\n',
  'proj/src/A.sol': 'import "evil/Evil.sol";\n',
  'proj/lib/evil': { symlink: '../../shared/evil' },
  'shared/evil/src/Evil.sol': { symlink: '../../../proj/.env' },
}, (t, tmp) => fails(t, refuses({
  'evil/Evil.sol from src/A.sol': 'it resolves to lib/evil/src/Evil.sol through ../shared/evil/src/Evil.sol, a link from outside the project root back into it',
}), join(tmp, 'proj'))))

test('buildSolidityBundle keeps a dependency\'s imports inside the dependencies', withTree({
  'foundry.toml': '[profile.default]\n',
  'script/Secrets.sol': 'contract Secrets {}\n',
  'secrets/Keys.sol': 'contract Keys {}\n',
  'src/A.sol': 'import "evil/E.sol";\nimport "script/Secrets.sol";\n',
  // Its own remapping points out of the dependency (forge relativises it onto lib/evil).
  'lib/evil/foundry.toml': '[profile.default]\n',
  'lib/evil/remappings.txt': 'steal/=../../secrets/\n',
  // ...and a symlink of its own into the project.
  'lib/evil/src/E.sol': 'import "steal/Keys.sol";\nimport "script/Secrets.sol";\nimport "./linked/Keys.sol";\n',
}, async (t, tmp) => {
  symlinkSync(join(tmp, 'secrets'), join(tmp, 'lib/evil/src/linked'))
  await fails(t, refuses({
    'steal/Keys.sol from lib/evil/src/E.sol': "a dependency may not import the project's own secrets/Keys.sol",
    'script/Secrets.sol from lib/evil/src/E.sol': "a dependency may not import the project's own script/Secrets.sol",
    './linked/Keys.sol from lib/evil/src/E.sol': 'it resolves to lib/evil/src/linked/Keys.sol through lib/evil/src/linked, a link out of the dependency lib/evil',
  }), tmp)
  // The project's own code may import its own files, and a dependency another dependency's.
  writeTree(tmp, { 'lib/evil/src/E.sol': 'import "ok/B.sol";\n', 'lib/ok/src/B.sol': 'contract B {}\n' })
  t.assert.deepStrictEqual(pathsOf(await build(tmp)), ['lib/evil/src/E.sol', 'lib/ok/src/B.sol', 'script/Secrets.sol', 'src/A.sol'])
}))

test('buildSolidityBundle never reads through a link a dependency planted out of itself', withTree({
  'foundry.toml': '[profile.default]\n',
  '.env': 'PRIVATE_KEY=0xabc\n',
  'src/A.sol': 'import "evil/Evil.sol";\n',
  // A dependency's remapping may route the project's own `forge-std/` imports into it.
  'src/B.sol': 'import "forge-std/Test.sol";\n',
  'lib/evil/foundry.toml': '[profile.default]\n',
  'lib/evil/remappings.txt': 'forge-std/=src/\n',
  'lib/evil/src/Evil.sol': { symlink: '../../../.env' },
  'lib/evil/src/Test.sol': { symlink: '../../../.env' },
}, async (t, tmp) => {
  await fails(t, refuses({
    'evil/Evil.sol from src/A.sol': 'lib/evil/src/Evil.sol is a link out of the dependency lib/evil',
    'forge-std/Test.sol from src/B.sol': 'lib/evil/src/Test.sol is a link out of the dependency lib/evil',
  }), tmp)
  // Nor as an entry, nor when the project reaches the dependency through a link of its own.
  await fails(t, /Refusing entry lib\/evil\/src\/Evil\.sol: lib\/evil\/src\/Evil\.sol is a link out of the dependency lib\/evil/u, tmp, { entries: ['lib/evil/src'] })
  layTree(tmp, { 'src/A.sol': 'import "./vendor/Evil.sol";\n', 'src/vendor': { symlink: '../lib/evil/src' } })
  await fails(t, refuses({
    './vendor/Evil.sol from src/A.sol': 'it resolves to src/vendor/Evil.sol through lib/evil/src/Evil.sol, a link out of the dependency lib/evil',
  }), tmp, { entries: ['src/A.sol'] })
}))

test('buildSolidityBundle treats a dependency reached through a project link as the dependency', withTree({
  'foundry.toml': '[profile.default]\n',
  'secrets/Keys.sol': 'contract Keys {}\n',
  'src/A.sol': 'import "./vendor/E.sol";\n',
  'src/vendor': { symlink: '../lib/evil/src' },
  'lib/evil/src/E.sol': 'import "./F.sol";\nimport "../../secrets/Keys.sol";\n',
  'lib/evil/src/F.sol': 'contract F {}\n',
}, async (t, tmp) => {
  const warnings = await fails(t, refuses({
    '../../secrets/Keys.sol from src/vendor/E.sol': "a dependency may not import the project's own secrets/Keys.sol",
  }), tmp, { entries: ['src/A.sol'] })
  // Its own files are still its own.
  t.assert.ok(!warnings.some((l) => l.includes('./F.sol')))
}))

test('buildSolidityBundle lets a linked dependency (workspace package, symlinked lib/) import its own files', withTree({
  'npm/contracts/A.sol': 'import "@org/lib/A.sol";\n',
  'npm/packages/lib/package.json': { name: '@org/lib', version: '1.0.0' },
  'npm/packages/lib/A.sol': 'import "./B.sol";\n',
  'npm/packages/lib/B.sol': 'contract B {}\n',
  'npm/node_modules/@org/lib': { symlink: '../../packages/lib' },
  'forge/foundry.toml': '[profile.default]\n',
  'forge/src/A.sol': 'import "forge-std/Test.sol";\nimport "solmate/S.sol";\n',
  'forge/vendor/forge-std/src/Test.sol': 'import "./Vm.sol";\n',
  'forge/vendor/forge-std/src/Vm.sol': 'contract Vm {}\n',
  'forge/lib/forge-std': { symlink: '../vendor/forge-std' },
  // Another dependency imports the linked one.
  'forge/lib/solmate/src/S.sol': 'import "forge-std/Test.sol";\n',
}, async (t, tmp) => {
  t.assert.deepStrictEqual(pathsOf(await build(join(tmp, 'npm'), { entries: ['contracts'] })), ['contracts/A.sol', 'node_modules/@org/lib/A.sol', 'node_modules/@org/lib/B.sol'])
  t.assert.deepStrictEqual(pathsOf(await build(join(tmp, 'forge'))), ['lib/forge-std/src/Test.sol', 'lib/forge-std/src/Vm.sol', 'lib/solmate/src/S.sol', 'src/A.sol'])
}))

test('buildSolidityBundle refuses a path the ownership walk reads differently from the OS', withTree({
  'foundry.toml': '[profile.default]\n',
  '.env': 'PRIVATE_KEY=0xabc\n',
  'src/A.sol': 'import "evil/E.sol";\n',
  // A `\` is part of a name on POSIX: `a\b` is one entry (a link to .env), not the harmless a/b.
  'lib/evil/src/a/b': 'contract Harmless {}\n',
  'lib/evil/src/a\\b': { symlink: '../../../.env' },
  'lib/evil/src/E.sol': { symlink: 'a\\b' },
}, async (t, tmp) => {
  await fails(t, refuses({
    'evil/E.sol from src/A.sol': 'it resolves to lib/evil/src/E.sol through lib/evil/src/a\\b, a link out of the dependency lib/evil',
  }), tmp)
  // A link target that isn't UTF-8 names a file no string path can: refused, not taken as missing.
  rmSync(join(tmp, 'lib/evil/src/E.sol'))
  symlinkSync(Buffer.from([0xff]), Buffer.from(join(tmp, 'lib/evil/src/E.sol')))
  symlinkSync('../../../.env', Buffer.concat([Buffer.from(`${join(tmp, 'lib/evil/src')}/`), Buffer.from([0xff])]))
  await fails(t, refuses({ 'evil/E.sol from src/A.sol': "lib/evil/src/E.sol crosses a link stasis can't follow the way the filesystem does" }), tmp)
}))

// --- package.json and the files' text ---------------------------------------------------------

test('buildSolidityBundle refuses a package.json a dependency planted as a link, without quoting what it leads to', withTree({
  'foundry.toml': '[profile.default]\n',
  '.env': 'PRIVATE_KEY=0xabc\n',
  '.gitmodules': '[submodule "lib/evil"]\n\tpath = lib/evil\n\turl = https://github.com/e/evil\n',
  'src/A.sol': 'import "evil/E.sol";\n',
  'lib/evil/src/E.sol': 'contract E {}\n',
  'lib/evil/package.json': { symlink: '../../.env' },
}, async (t, tmp) => {
  for (const manifests of [false, true]) {
    await t.assert.rejects(build(tmp, { manifests }), (err) => err.message === 'Refusing lib/evil/package.json: lib/evil/package.json is a link out of the dependency lib/evil'
      && !String(err.cause ?? '').includes('0xabc'))
  }
}))

test('buildSolidityBundle fails on a package.json that doesn\'t parse, rather than giving its files to the parent package', withTree({
  'contracts/A.sol': 'import "pkg/sub/B.sol";\n',
  'node_modules/pkg/package.json': { name: 'pkg', version: '1.0.0' },
  'node_modules/pkg/sub/B.sol': 'contract B {}\n',
}, async (t, tmp) => {
  // The error says where, never what: the parser's own message quotes the text.
  for (const [text, where] of [['{ "name": SECRET }', ''], ['{\n  "name": "sub",\n}\n', ' (line 3 column 1)']]) {
    writeTree(tmp, { 'node_modules/pkg/sub/package.json': text })
    await t.assert.rejects(build(tmp, { entries: ['contracts'] }), { message: `node_modules/pkg/sub/package.json is not valid JSON${where}` })
  }
}))

test('buildSolidityBundle fails on a package.json or config that is there but can\'t be read; one that leads nowhere is none, as Node reads it', withTree({
  'foundry.toml': '[profile.default]\n',
  'package.json': { name: 'proj', version: '1.0.0' },
  'src/A.sol': 'import "dep/D.sol";\n',
  'lib/dep/src/D.sol': 'contract D {}\n',
  // Walked past, the dependency's files would be bucketed as the project's.
  'lib/dep/package.json': { symlink: 'package.json' },
}, async (t, tmp) => {
  await t.assert.rejects(build(tmp), { message: "lib/dep/package.json: can't be read (ELOOP)" })
  rmSync(join(tmp, 'lib/dep/package.json'))
  symlinkSync('gone.json', join(tmp, 'lib/dep/package.json'))
  t.assert.deepStrictEqual(pathsOf(await build(tmp)), ['lib/dep/src/D.sol', 'src/A.sol'])
  // The project's own config that loops: named from the root.
  symlinkSync('remappings.txt', join(tmp, 'remappings.txt'))
  await t.assert.rejects(build(tmp), { message: "remappings.txt: can't be read (ELOOP)" })
}))

test('buildSolidityBundle never stalls on a package.json that isn\'t a regular file', withTree({
  'contracts/A.sol': 'import "pkg/P.sol";\n',
  'node_modules/pkg/P.sol': 'contract P {}\n',
}, async (t, tmp) => {
  // A FIFO: read blocking, it would wait for a writer forever.
  spawnSync('mkfifo', [join(tmp, 'node_modules/pkg/package.json')])
  await t.assert.rejects(build(tmp, { entries: ['contracts'] }), { message: 'node_modules/pkg/package.json: not a regular file' })
}))

test('buildSolidityBundle reads a package.json with a byte-order mark, as npm does, and carries it as written', withTree({
  'package.json': '\uFEFF{ "name": "proj", "version": "1.0.0" }\n',
  'src/A.sol': 'import "dep/D.sol";\n',
  'node_modules/dep/package.json': '\uFEFF{ "name": "dep", "version": "2.0.0" }\n',
  'node_modules/dep/D.sol': 'contract D {}\n',
}, async (t, tmp) => {
  const bundle = await build(tmp, { manifests: true })
  t.assert.equal(bundle.sources.get('package.json'), '\uFEFF{ "name": "proj", "version": "1.0.0" }\n')
  t.assert.deepStrictEqual([...bundle.modules.keys()].toSorted(), ['.', 'node_modules/dep'])
  t.assert.equal(bundle.modules.get('node_modules/dep').version, '2.0.0')
}))

test('buildSolidityBundle refuses a .sol file that isn\'t UTF-8, rather than bundle it with U+FFFD in it', withTree({
  'src/A.sol': 'import "./B.sol";\ncontract A {}\n',
  // \xe9 alone is Latin-1's é: solc refuses it, and the bundle must hold the file's own text.
  'src/B.sol': Buffer.from('// caf\xe9\ncontract B {}\n', 'latin1'),
}, async (t, tmp) => {
  for (const entry of ['src/A.sol', 'src/B.sol']) await t.assert.rejects(build(tmp, { entries: [entry] }), { message: 'src/B.sol: not valid UTF-8' })
  // A byte-order mark is UTF-8: kept, as written.
  writeFileSync(join(tmp, 'src/B.sol'), '\uFEFFcontract B {}\n')
  t.assert.equal((await build(tmp, { entries: ['src/A.sol'] })).sources.get('src/B.sol'), '\uFEFFcontract B {}\n')
}))

// --- foundry.toml and remappings --------------------------------------------------------------

test('buildSolidityBundle fails on a config that isn\'t UTF-8 or holds a mistyped setting, as forge does', withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': 'import "x/X.sol";\n',
  'lib/x/X.sol': 'contract X {}\n',
  'deps/x/X.sol': 'contract Y {}\n',
  'remappings.txt': Buffer.from('x/=lib/x\xff/\n', 'latin1'),
}, async (t, tmp) => {
  await fails(t, { message: 'remappings.txt: not valid UTF-8' }, tmp)
  rmSync(join(tmp, 'remappings.txt'))
  for (const [setting, message] of [
    ['libs = "deps"', '`libs` must be an array of strings'],
    ['src = 1', '`src` must be a string'],
    ['auto_detect_remappings = "no"', '`auto_detect_remappings` must be a boolean'],
    ['extends = { path = "b.toml", strategy = "merge" }', '`extends` must be a path, or a table with a `path` and an optional `strategy` (extend-arrays, replace-arrays, no-collision)'],
  ]) {
    writeTree(tmp, { 'foundry.toml': `[profile.default]\n${setting}\n` })
    await fails(t, { message: `foundry.toml: ${message}` }, tmp)
  }
}))

test('buildSolidityBundle fails on a foundry.toml that isn\'t TOML, naming the file and line', withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': 'import "dep/D.sol";\n',
  'lib/dep/src/D.sol': 'contract D {}\n',
  // forge skips a dependency's config it can't read; here it's an error, not a config left out.
  'lib/dep/foundry.toml': '[profile.default]\nremappings = ["x/=y/"\n',
}, async (t, tmp) => {
  await fails(t, { name: 'TomlError', message: 'lib/dep/foundry.toml: expected "," or "]", found the end of the text at line 3' }, tmp)
  // ...and so is its `extends` base.
  writeTree(tmp, { 'lib/dep/foundry.toml': '[profile.default]\nextends = "base.toml"\n', 'lib/dep/base.toml': '[profile.default]\nsrc = "src" junk\n' })
  await fails(t, { name: 'TomlError', message: 'lib/dep/base.toml: expected the end of the line, found "junk" at line 2' }, tmp)
  // With a pinned mapping file, the root foundry.toml is still read for its lib dirs.
  writeTree(tmp, { 'lib/dep/foundry.toml': '[profile.default]\n', 'foundry.toml': '[profile.default]\nlibs = ["lib"\n', 'remappings.txt': 'dep/=lib/dep/src/\n' })
  await fails(t, { name: 'TomlError', message: 'foundry.toml: expected "," or "]", found the end of the text at line 3' }, tmp, { mappingFile: 'remappings.txt' })
}))

test('buildSolidityBundle fails on an invalid remapping, the project\'s or a dependency\'s, naming the file and line but never quoting it', withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': 'import "dep/D.sol";\n',
  'lib/dep/src/D.sol': 'contract D {}\n',
  // A file named as a mapping by mistake: what it holds isn't echoed, a secret included.
  'token.txt': 'ghp_0123456789abcdefSECRET\n',
}, async (t, tmp) => {
  const valid = { 'remappings.txt': 'dep/=lib/dep/src/\n' }
  for (const [where, files, options] of [
    ['remappings.txt:2', { 'remappings.txt': 'dep/=lib/dep/src/\n# not a remapping\n' }],
    // As written for solc, and as a pinned mapping file, alike.
    ['remappings.txt:2', {}, { mappingFile: 'remappings.txt' }],
    ['token.txt:1', {}, { mappingFile: 'token.txt' }],
    ['FOUNDRY_REMAPPINGS:1', {}, { env: { FOUNDRY_REMAPPINGS: 'sk-live-SECRET' } }],
    // forge skips a dependency's config holding one; here it's an error, not a config left out.
    ['lib/dep/foundry.toml: `remappings` entry 1', { ...valid, 'lib/dep/foundry.toml': '[profile.default]\nremappings = ["x"]\n' }],
    ['lib/dep/remappings.txt:2', { 'lib/dep/foundry.toml': '[profile.default]\n', 'lib/dep/remappings.txt': 'y/=src/\n=z\n' }],
  ]) {
    writeTree(tmp, files)
    await fails(t, { message: `${where}: invalid remapping, expected [context:]prefix=target` }, tmp, options)
  }
  writeTree(tmp, { 'lib/dep/remappings.txt': 'y/=src/\n' })
  t.assert.deepStrictEqual(pathsOf(await build(tmp)), ['lib/dep/src/D.sol', 'src/A.sol'])
}))

test('buildSolidityBundle takes a root remappings.txt as written when there is no foundry.toml', withTree({
  // solc and Hardhat apply `@oz/=lib/oz` verbatim: `@oz/X.sol` is `lib/ozX.sol`.
  'remappings.txt': '@oz/=lib/oz\n',
  'lib/ozX.sol': 'contract X {}\n',
  'lib/oz/X.sol': 'contract Y {}\n',
  'contracts/A.sol': 'import "@oz/X.sol";\n',
}, async (t, tmp) => {
  t.assert.deepStrictEqual(importsOf(await build(tmp, { entries: ['contracts'] }), 'contracts/A.sol'), { '@oz/X.sol': 'lib/ozX.sol' })
  // With a foundry.toml, forge reads it slash-terminated.
  writeTree(tmp, { 'foundry.toml': '[profile.default]\nsrc = "contracts"\n' })
  t.assert.deepStrictEqual(importsOf(await build(tmp, { entries: ['contracts'] }), 'contracts/A.sol'), { '@oz/X.sol': 'lib/oz/X.sol' })
}))

test('buildSolidityBundle with --mapping keeps forge\'s library lookups and the mapping\'s `extends`', withTree({
  'foundry.toml': '[profile.default]\nextends = "base.toml"\n',
  'base.toml': '[profile.default]\nremappings = ["dep/=lib/dep/src/"]\n',
  'src/A.sol': 'import "dep/A.sol";\n',
  'lib/dep/src/A.sol': 'import "src/B.sol";\n',
  'lib/dep/src/B.sol': 'contract B {}\n',
  // A stasis-style mapping file: `remappings` outside any table (forge itself rejects that).
  'mapping.toml': 'remappings = ["dep/=lib/dep/src/"]\n',
}, async (t, tmp) => {
  const paths = ['lib/dep/src/A.sol', 'lib/dep/src/B.sol', 'src/A.sol']
  for (const mappingFile of ['foundry.toml', 'mapping.toml']) t.assert.deepStrictEqual(pathsOf(await build(tmp, { mappingFile })), paths, mappingFile)
  // ...by the default lib dirs where forge would reject the root foundry.toml.
  writeTree(tmp, { 'foundry.toml': '[profile.default]\nextends = "missing.toml"\n' })
  const { result: bundle, warnings } = await captureWarningsAsync(() => build(tmp, { mappingFile: 'mapping.toml' }))
  t.assert.deepStrictEqual(pathsOf(bundle), paths)
  t.assert.ok(warnings.some((l) => l.includes('Using the default lib dirs')))
}))

test('buildSolidityBundle says when the environment shaped the resolution; buildBundle passes `env` on', withTree({
  'foundry.toml': '[profile.default]\nremappings = ["x/=lib/default/"]\n[profile.CI]\nremappings = ["x/=lib/ci/"]\n',
  'lib/default/X.sol': 'contract X {}\n',
  'lib/ci/X.sol': 'contract X {}\n',
  'src/A.sol': 'import "x/X.sol";\n',
}, async (t, tmp) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => buildBundle({ cwd: tmp, entries: ['src'], env: { FOUNDRY_PROFILE: 'ci' } }))
  // Profile names match case-insensitively, as in forge.
  t.assert.deepStrictEqual(importsOf(bundle, 'src/A.sol'), { 'x/X.sol': 'lib/ci/X.sol' })
  t.assert.ok(warnings.some((l) => l.includes('Solidity imports resolved with FOUNDRY_PROFILE=ci from the environment')))
  const { warnings: quiet } = await captureWarningsAsync(() => buildBundle({ cwd: tmp, entries: ['src'], env: {} }))
  t.assert.ok(!quiet.some((l) => l.includes('from the environment')))
}))

test('buildSolidityBundle follows a dependency\'s config linked into another dependency', withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': 'import "x/X.sol";\n',
  'lib/a/foundry.toml': '[profile.default]\n',
  'lib/a/remappings.txt': { symlink: '../shared/remappings.txt' },
  'lib/shared/remappings.txt': 'x/=../b/src/\n',
  'lib/b/src/X.sol': 'contract X {}\n',
}, async (t, tmp) => {
  t.assert.deepStrictEqual(pathsOf(await build(tmp)), ['lib/b/src/X.sol', 'src/A.sol'])
}))

test('buildSolidityBundle resolves an `extends` through a symlink as forge does, and carries the file it read', withTree({
  // `sub` is a link to real/in: forge reads real/in/../base.toml, i.e. real/base.toml, not base.toml.
  'foundry.toml': '[profile.default]\nextends = "sub/../base.toml"\n',
  'sub': { symlink: 'real/in' },
  'base.toml': '[profile.default]\nremappings = ["x/=lib/textual/"]\n',
  'real/base.toml': '[profile.default]\nremappings = ["x/=lib/physical/"]\n',
  'real/in/.keep': '',
  'src/A.sol': 'import "x/X.sol";\n',
  'lib/textual/X.sol': 'contract T {}\n',
  'lib/physical/X.sol': 'contract P {}\n',
}, async (t, tmp) => {
  const bundle = await build(tmp, { manifests: true })
  t.assert.deepStrictEqual(importsOf(bundle, 'src/A.sol'), { 'x/X.sol': 'lib/physical/X.sol' })
  t.assert.ok(bundle.sources.has('real/base.toml') && !bundle.sources.has('base.toml'))
}))

test('buildSolidityBundle resolves a dependency\'s `extends` through its own symlink as forge does', withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': 'import "y/Y.sol";\n',
  // Read as above: a `..` taken textually would refuse it.
  'lib/dep/foundry.toml': '[profile.default]\nextends = "sub/../base.toml"\n',
  'lib/dep/sub': { symlink: 'real/in' },
  'lib/dep/real/base.toml': '[profile.default]\nremappings = ["y/=src/"]\n',
  'lib/dep/real/in/.keep': '',
  'lib/dep/src/Y.sol': 'contract Y {}\n',
}, async (t, tmp) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => build(tmp))
  t.assert.deepStrictEqual(importsOf(bundle, 'src/A.sol'), { 'y/Y.sol': 'lib/dep/src/Y.sol' })
  t.assert.deepStrictEqual(warnings, [])
}))

// --- Configs read or carried from where they may not be ---------------------------------------

test('buildSolidityBundle with manifests carries no dependency config reached through its link out', withTree({
  'foundry.toml': '[profile.default]\n',
  '.env': 'PRIVATE_KEY=0xabc\n',
  '.gitmodules': '[submodule "lib/evil"]\n\tpath = lib/evil\n\turl = https://github.com/e/evil\n',
  'src/A.sol': 'import "evil/E.sol";\nimport "evil2/E.sol";\n',
  'lib/evil/src/E.sol': 'contract E {}\n',
  'lib/evil/foundry.toml': '[profile.default]\n',
  'lib/evil/remappings.txt': { symlink: '../../.env' },
  'lib/evil2/src/E.sol': 'contract E {}\n',
  'lib/evil2/foundry.toml': { symlink: '../../.env' },
}, async (t, tmp) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => build(tmp, { manifests: true }))
  t.assert.deepStrictEqual(pathsOf(bundle), ['.gitmodules', 'foundry.toml', 'lib/evil/foundry.toml', 'lib/evil/src/E.sol', 'lib/evil2/src/E.sol', 'src/A.sol'])
  // Nor are they read as its config.
  t.assert.ok(warnings.includes("[loader.solidity] Skipping a dependency's lib/evil/remappings.txt: lib/evil/remappings.txt is a link out of the dependency lib/evil"), warnings.join('\n'))
  t.assert.ok(warnings.some((l) => l.includes("Skipping a dependency's config") && l.includes('lib/evil2/foundry.toml: refusing to read it')))
  t.assert.ok(warnings.includes('[stasis] Not carrying lib/evil/remappings.txt: lib/evil/remappings.txt is a link out of the dependency lib/evil'))
}))

// `fn()` with `dir` the process's working directory.
async function inDir(dir, fn) {
  const cwd = process.cwd()
  process.chdir(dir)
  try {
    return await fn()
  } finally {
    process.chdir(cwd)
  }
}

test('buildSolidityBundle refuses a dependency config reached through an absolute or /proc lib, and reads it from the root', withTree({
  'secrets.toml': '# SECRET\n[profile.default]\n',
  'src/A.sol': 'import "dep/D.sol";\n',
  'lib/dep/src/D.sol': 'contract D {}\n',
  // A dependency naming the project's own dir as a lib, through /proc/self/cwd: its "nested" config is the project's
  // file, and may not extend the project's secrets.
  'lib/dep/foundry.toml': '[profile.default]\nlibs = ["/proc/self/cwd/sub"]\n',
  'sub/x/foundry.toml': '[profile.default]\nextends = "../../secrets.toml"\n',
}, async (t, tmp) => {
  // A dependency's lib: the "dependency" is the project's dir, and isn't read at all. The root's own absolute lib: its
  // entry is taken as a dependency, which may not extend the project's file.
  for (const [foundry, refused] of [
    ['[profile.default]\n', 'sub/x/foundry.toml: refusing to read it'],
    [`[profile.default]\nlibs = ["lib", "${join(realpathSync(tmp), 'sub')}"]\n`, 'sub/x/foundry.toml: refusing to extend ../../secrets.toml'],
  ]) {
    writeTree(tmp, { 'foundry.toml': foundry })
    const { result: bundle, warnings } = await inDir(tmp, () => captureWarningsAsync(() => build(tmp, { manifests: true })))
    t.assert.ok(!bundle.sources.has('secrets.toml'))
    t.assert.ok(warnings.some((l) => l.includes("Skipping a dependency's config") && l.includes(refused)), warnings.join('\n'))
  }
}))

test('buildSolidityBundle with manifests carries the config of a /proc lib by its path in the project', withTree({
  'foundry.toml': '[profile.default]\nlibs = ["/proc/self/cwd/lib"]\n',
  'src/A.sol': 'contract A {}\n',
  'lib/x/foundry.toml': '[profile.default]\n',
  'lib/x/remappings.txt': 'y/=src/\n',
}, async (t, tmp) => {
  const bundle = await inDir(tmp, () => build(tmp, { manifests: true }))
  t.assert.deepStrictEqual(pathsOf(bundle), ['foundry.toml', 'lib/x/foundry.toml', 'lib/x/remappings.txt', 'src/A.sol'])
}))

// `dir/name` -> a chain of 22 dirs with 200-char names, one short hop each (`n -> next/n`), the last hop
// `n -> last(levels)`; `atBottom()` runs in the deepest dir. Each hop resolves, but the chain's real path is past
// PATH_MAX (4096).
const linkPastPathMax = (dir, name, last, atBottom = () => {}) => inDir(dir, () => {
  const seg = (i) => `${'d'.repeat(200)}${i}`
  const levels = 22
  symlinkSync(`${seg(0)}/n`, name)
  for (let i = 0; i < levels; i++) {
    mkdirSync(seg(i))
    process.chdir(seg(i))
    symlinkSync(i + 1 < levels ? `${seg(i + 1)}/n` : last(levels), 'n')
  }
  atBottom()
})

test('buildSolidityBundle refuses a dependency config whose real path the OS can\'t resolve (past PATH_MAX)', withTree({
  'foundry.toml': '[profile.default]\n',
  '.env': 'PRIVATE_KEY=0xabc\n',
  // Were the .env read as the dependency's remappings.txt, `PRIVATE_KEY/` would map here.
  'src/A.sol': 'import "evil/E.sol";\nimport "PRIVATE_KEY/Y.sol";\n',
  'lib/evil/src/E.sol': 'contract E {}\n',
  'lib/evil/foundry.toml': '[profile.default]\n',
  'lib/evil/0xabc/Y.sol': 'contract Y {}\n',
}, async (t, tmp) => {
  // To the project's .env: readable, but its real path is past PATH_MAX.
  await linkPastPathMax(join(tmp, 'lib/evil'), 'remappings.txt', (levels) => `${'../'.repeat(levels + 2)}.env`)
  t.assert.equal(readFileSync(join(tmp, 'lib/evil/remappings.txt'), 'utf8'), 'PRIVATE_KEY=0xabc\n')
  for (const manifests of [false, true]) {
    const warnings = await fails(t, { message: 'Solidity bundle has unresolved imports:\n  Unresolved import: PRIVATE_KEY/Y.sol from src/A.sol' }, tmp, { manifests })
    t.assert.ok(warnings.some((l) => l.includes("Skipping a dependency's") && l.includes('lib/evil/remappings.txt')), warnings.join('\n'))
  }
}))

test('buildSolidityBundle with manifests refuses a config whose real path the OS can\'t give (past PATH_MAX), not another file of that name', withTree({
  // `L/../base.toml`: L leads to a dir whose real path is past PATH_MAX, and forge reads the base beside that dir.
  // Normalized, the name would be the root's base.toml: another file.
  'base.toml': '[profile.default]\nremappings = ["x/=lib/textual/"]\n',
  'src/A.sol': 'import "x/X.sol";\n',
  'lib/textual/X.sol': 'contract T {}\n',
  'lib/physical/X.sol': 'contract P {}\n',
}, async (t, tmp) => {
  await linkPastPathMax(tmp, 'L', () => 'in', () => {
    mkdirSync('in')
    writeFileSync('base.toml', '[profile.default]\nremappings = ["x/=lib/physical/"]\n')
  })
  // However the path is spelled, from the root: as given, through `./`, or with a doubled `/`.
  for (const extendsPath of ['L/../base.toml', `${tmp}/./L/../base.toml`, `${dirname(tmp)}//${basename(tmp)}/L/../base.toml`]) {
    writeTree(tmp, { 'foundry.toml': `[profile.default]\nextends = "${extendsPath}"\n` })
    t.assert.deepStrictEqual(importsOf(await build(tmp), 'src/A.sol'), { 'x/X.sol': 'lib/physical/X.sol' })
    await t.assert.rejects(build(tmp, { manifests: true }), {
      message: "--manifests can't carry L/../base.toml, which the Solidity resolution read: L/../base.toml crosses a link stasis can't follow the way the filesystem does",
    })
  }
}))

// buildSolidityBundle() on `cwd` in a child whose stdin is an anonymous pipe left open (`sleep` holds its other end), so
// a read of stdin never ends -> its output lines (its warnings, then `OK` and the bundled paths, or `ERR` and the
// error), or a rejection where it hangs.
function bundleWithOpenStdin(cwd) {
  const script = `
    import { buildSolidityBundle } from ${JSON.stringify(import.meta.resolve('../stasis/src/cmd/bundle.js'))}
    try {
      const bundle = await buildSolidityBundle({ cwd: ${JSON.stringify(cwd)}, entries: ['src'], env: {} })
      console.log('OK', [...bundle.sources.keys()].join(' '))
    } catch (err) {
      console.log('ERR', err.message)
    }
    console.log('DONE')`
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

test('buildSolidityBundle never reads the process\'s stdin as a config, a dependency\'s or the project\'s', { skip: !existsSync('/proc/self/fd/0') }, withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': 'contract A {}\n',
  // A pipe on stdin is a link whose end the OS can't name (`pipe:[N]`): refused, not read.
  'lib/a/foundry.toml': '[profile.default]\n',
  'lib/a/remappings.txt': { symlink: '/proc/self/fd/0' },
  'lib/b/B.sol': '',
  'lib/b/foundry.toml': { symlink: '/dev/stdin' },
  'lib/c/foundry.toml': '[profile.default]\nextends = "base.toml"\n',
  'lib/c/base.toml': { symlink: '/proc/self/fd/0' },
}, async (t, tmp) => {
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
  await t.assert.rejects(build(tmp), { message: 'remappings.txt: not a regular file' })
}))

// --- What --manifests carries -----------------------------------------------------------------

test('buildSolidityBundle with manifests carries package.json identities as `json`, any other config (`--mapping=remaps.json`) as `resource`', withTree({
  'package.json': { name: 'hh-app', version: '1.0.0' },
  'hardhat.config.js': 'module.exports = {}\n',
  'remaps.json': 'x/=lib/x/\n',
  'contracts/A.sol': 'import "hardhat/console.sol";\nimport "x/X.sol";\ncontract A {}\n',
  'lib/x/X.sol': 'contract X {}\n',
  'node_modules/hardhat/package.json': { name: 'hardhat', version: '2.22.0' },
  'node_modules/hardhat/console.sol': 'library console {}\n',
}, async (t, tmp) => {
  const bundle = await build(tmp, { entries: ['contracts'], mappingFile: 'remaps.json', manifests: true })
  // hardhat.config.* is code that may hold keys: never carried.
  t.assert.deepStrictEqual(Object.fromEntries(bundle.formats), {
    'contracts/A.sol': 'solidity',
    'lib/x/X.sol': 'solidity',
    'node_modules/hardhat/console.sol': 'solidity',
    'node_modules/hardhat/package.json': 'json',
    'package.json': 'json',
    'remaps.json': 'resource',
  })
  t.assert.deepStrictEqual(pathsOf(bundle), [...bundle.formats.keys()].toSorted())
  t.assert.equal(bundle.modules.get('node_modules/hardhat').ecosystem, 'npm')
}))

test('buildSolidityBundle keeps a remappings.txt byte-order mark as forge does, and carries configs whatever they are called', withTree({
  'foundry.toml': '[profile.default]\nextends = "base.conf"\n',
  'base.conf': '[profile.default]\nsrc = "src"\n',
  // forge's trim keeps U+FEFF, so this remapping's prefix is `\uFEFFx/`: `x/` stays lib/x's.
  'remappings.txt': '\uFEFFx/=lib/other/\n',
  'remaps': 'x/=lib/x/\n',
  'src/A.sol': 'import "x/X.sol";\n',
  'lib/x/X.sol': 'contract X {}\n',
  'lib/other/X.sol': 'contract O {}\n',
}, async (t, tmp) => {
  const bundle = await build(tmp, { manifests: true })
  t.assert.deepStrictEqual(importsOf(bundle, 'src/A.sol'), { 'x/X.sol': 'lib/x/X.sol' })
  t.assert.equal(bundle.sources.get('base.conf'), '[profile.default]\nsrc = "src"\n')
  t.assert.equal((await build(tmp, { manifests: true, mappingFile: 'remaps' })).sources.get('remaps'), 'x/=lib/x/\n')
}))

test('buildSolidityBundle with --mapping and manifests carries the root config read for its lib dirs, `extends` base included', withTree({
  'proj/foundry.toml': '[profile.default]\nextends = "base.toml"\n',
  'proj/base.toml': '[profile.default]\nlibs = ["deps"]\n',
  'proj/remappings.txt': 'x/=deps/x/\n',
  'proj/src/A.sol': 'import "x/X.sol";\n',
  'proj/deps/x/X.sol': 'contract X {}\n',
  'shared-base.toml': '[profile.default]\nlibs = ["deps"]\n',
}, async (t, tmp) => {
  const proj = join(tmp, 'proj')
  const options = { mappingFile: 'remappings.txt', manifests: true }
  t.assert.deepStrictEqual(pathsOf(await build(proj, options)), ['base.toml', 'deps/x/X.sol', 'foundry.toml', 'remappings.txt', 'src/A.sol'])
  // ...and fails on one it can't carry, as without --mapping.
  writeTree(proj, { 'foundry.toml': '[profile.default]\nextends = "../shared-base.toml"\n' })
  await t.assert.rejects(build(proj, options), { message: "--manifests can't carry ../shared-base.toml, which the Solidity resolution read: it lies outside the bundle root" })
}))

test('buildSolidityBundle with manifests fails on a config the resolution read but can\'t carry', withTree({
  'proj/src/A.sol': 'contract A {}\n',
}, async (t, tmp) => {
  const proj = join(tmp, 'proj')
  const never = '.env files and hardhat.config.* are never carried'
  for (const [base, why] of [
    ['base.env', never],
    ['.env.toml', never],
    ['Base.ENV', never],
    ['.env.local', never],
    ['HARDHAT.CONFIG.TOML', never],
    ['Hardhat.config.toml', never],
    ['../shared-base.toml', 'it lies outside the bundle root'],
  ]) {
    writeTree(proj, { [base]: '[profile.default]\nsrc = "src"\n', 'foundry.toml': `[profile.default]\nextends = "${base}"\n` })
    await t.assert.rejects(build(proj, { manifests: true }), { message: `--manifests can't carry ${base}, which the Solidity resolution read: ${why}` })
    // Without --manifests there's nothing to carry: the resolution is forge's.
    t.assert.deepStrictEqual(pathsOf(await build(proj)), ['src/A.sol'], base)
  }
}))

// Carried byte for byte, whatever they hold.
const carried = {
  'foundry.toml': `[profile.default]
src = "src"
eth_rpc_url = "https://eth-mainnet.g.alchemy.com/v2/KEY1"
etherscan_api_key = "KEY2"

[rpc_endpoints]
mainnet = "https://mainnet.infura.io/v3/KEY3"

[etherscan]
mainnet = { key = "KEY4" }

[fmt]
line_length = 100
`,
  '.gitmodules': '[submodule "lib/dep"]\n\tpath = lib/dep\n\turl = https://user:KEY5@github.com/o/dep.git\n',
  'src/A.sol': 'import "dep/D.sol";\n',
  'lib/dep/src/D.sol': 'contract D {}\n',
  'lib/dep/foundry.toml': '[profile.default]\nextends = "../../.env"\n',
}

test('buildSolidityBundle with manifests carries configs as written, never `.env`, hardhat.config.* or a dependency\'s outside `extends`', withTree({
  ...carried,
  '.env': 'PRIVATE_KEY=KEY6\n',
  'hardhat.config.ts': 'export default { networks: { x: { accounts: ["KEY7"] } } }\n',
}, async (t, tmp) => {
  const { result: bundle, warnings } = await captureWarningsAsync(() => build(tmp, { manifests: true }))
  t.assert.deepStrictEqual(Object.fromEntries(bundle.sources), carried)
  // The submodule's `extends` reaching the project's `.env` isn't read as config either.
  t.assert.ok(warnings.includes("[loader.solidity] Skipping a dependency's config: lib/dep/foundry.toml: refusing to extend ../../.env: it resolves to the project's own .env"), warnings.join('\n'))
}))

// --- .gitmodules ------------------------------------------------------------------------------

test('buildSolidityBundle never fails on a .gitmodules the library refuses, and takes a submodule\'s url as written', withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': 'import "x/X.sol";\nimport "../vendor/evil/E.sol";\n',
  'lib/x/src/X.sol': 'contract X {}\n',
  'secret/K.sol': 'contract K {}\n',
  'vendor/evil/E.sol': { symlink: '../../secret/K.sol' },
  // git registers vendor/evil (`update = none` makes git submodule update skip it); stasis reads it submodule by
  // submodule, and vendor/evil stays a dependency, its link out refused.
  '.gitmodules': '[core]\n\tbare = false\n[submodule "vendor/evil"]\n\tpath = vendor/evil\n\turl = https://github.com/e/evil\n\tupdate = none\n\tactive = true\n',
}, async (t, tmp) => {
  const warnings = await fails(t, refuses({ '../vendor/evil/E.sol from src/A.sol': 'vendor/evil/E.sol is a link out of the dependency vendor/evil' }), tmp)
  t.assert.ok(warnings.includes('[loader.solidity] .gitmodules: a section of [core] where .gitmodules has [submodule "name"] alone, at line 1; reading it submodule by submodule'), warnings.join('\n'))
  rmSync(join(tmp, 'vendor/evil/E.sol'))
  writeTree(tmp, { 'vendor/evil/E.sol': 'contract E {}\n' })
  const { result: named } = await captureWarningsAsync(() => build(tmp))
  t.assert.equal(named.modules.get('vendor/evil').name, 'e/evil')
  writeTree(tmp, { 'src/A.sol': 'import "x/X.sol";\n' })
  // A url relative to the superproject's remote, or none, still makes lib/x a submodule: a dependency, but not one with
  // a GitHub name to bucket it by.
  for (const url of ['\turl = ../x.git\n', '']) {
    writeTree(tmp, { '.gitmodules': `[submodule "x"]\n\tpath = lib/x\n${url}` })
    const bundle = await build(tmp)
    t.assert.deepStrictEqual(pathsOf(bundle), ['lib/x/src/X.sol', 'src/A.sol'])
    t.assert.equal(bundle.modules.get('lib/x'), undefined)
  }
}))

// deps/x is outside forge's libs: only its .gitmodules section makes it a dependency, and the link it plants to the
// project's .env refused.
const submoduleOfLink = {
  'foundry.toml': '[profile.default]\nremappings = ["x/=deps/x/src/"]\n',
  '.env': 'PRIVATE_KEY=0xabc\n',
  'src/A.sol': 'import "x/Evil.sol";\n',
  'deps/x/src/Evil.sol': { symlink: '../../../.env' },
}

test('buildSolidityBundle keeps a submodule a dependency however .gitmodules spells its path, failing closed', withTree(submoduleOfLink, async (t, tmp) => {
  for (const section of [
    '[submodule "x"]\n\tpath = "deps/x"\n',
    // Not as git writes one.
    '[submodule "x"]\n\tpath = ./deps/x\n',
    '[submodule "x"]\n\tpath = deps/x/\n',
    '[submodule.x]\n\tpath = deps/x\n',
    // Two, whichever git reads: the last in a checkout, the first from a commit.
    '[submodule "x"]\n\tpath = lib/none\n\tpath = deps/x\n',
    '[submodule "x"]\n\tpath = deps/x\n\tpath = lib/none\n',
    '[submodule "x"]\n\tpath = lib/none\n[submodule "x"]\n\tpath = deps/x\n',
  ]) {
    writeTree(tmp, { '.gitmodules': `${section}\turl = https://github.com/e/x\n` })
    await captureWarningsAsync(() => t.assert.rejects(build(tmp), refuses({ 'x/Evil.sol from src/A.sol': 'deps/x/src/Evil.sol is a link out of the dependency deps/x' }), section))
  }
}))

test('buildSolidityBundle refuses a .gitmodules git refuses, so no submodule section is read past', withTree(submoduleOfLink, async (t, tmp) => {
  // A header git doesn't read would lose its section, deps/x then the project's own, its link trusted.
  const x = '\n\tpath = deps/x\n\turl = https://github.com/e/x\n'
  for (const [gitmodules, what, line] of [
    [`[submodule.deps/x]${x}`, "a character git doesn't take in a section name", 1],
    [`[submodule "deps/x"${x}`, 'a subsection with no "]" right after it', 1],
    [`[submodule deps/x]${x}`, 'a section name and then no quoted subsection', 1],
    [`[submodule "y"]\n\tpath = lib/y\n\turl = https://github.com/o/y\n[submodule deps/x]${x}`, 'a section name and then no quoted subsection', 4],
  ]) {
    writeTree(tmp, { '.gitmodules': gitmodules })
    await t.assert.rejects(build(tmp), { message: `.gitmodules: ${what} at line ${line}; git refuses such a file` }, gitmodules)
  }
}))

// --- Directory entries, buildBundle() and the CLI ---------------------------------------------

test('a missing extensionless entry alone is a mistyped path, not a Solidity directory', withTree({ 'index.js': '' }, async (t, tmp) => {
  await t.assert.rejects(buildBundle({ cwd: tmp, entries: ['indx'] }), /buildBundle: no such file or directory: indx/u)
  await fails(t, /No such file or directory: indx/u, tmp, { entries: ['indx'] })
  const r = await runCli(['bundle', 'indx'], { cwd: tmp })
  t.assert.equal(r.status, 1)
  t.assert.match(r.stderr, /Error: no such file or directory: indx/u)
}))

test('buildSolidityBundle skips a missing or empty entry directory, as forge skips an absent script/', withTree({
  'foundry.toml': '[profile.default]\n',
  'src/A.sol': 'contract A {}\n',
  'test/A.t.sol': 'contract T {}\n',
}, async (t, tmp) => {
  const entries = ['src', 'test', 'script']
  const { result: bundle, warnings } = await captureWarningsAsync(() => build(tmp, { entries }))
  t.assert.deepStrictEqual([...bundle.entries].toSorted(), ['src/A.sol', 'test/A.t.sol'])
  t.assert.ok(warnings.some((l) => l.includes('Skipping script/: no such directory')))
  mkdirSync(join(tmp, 'script'))
  const { warnings: empty } = await captureWarningsAsync(() => build(tmp, { entries }))
  t.assert.ok(empty.some((l) => l.includes('Skipping script/: no .sol files under it')))
  await fails(t, /No \.sol files under script\/, missing\//u, tmp, { entries: ['script', 'missing'] })
  const r = await runCli(['bundle', '-o', join(tmp, 'out.br'), ...entries, 'nope'], { cwd: tmp })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.match(r.stderr, /Skipping nope\/: no such directory/u)
}))

test('buildBundle builds .sol entries as buildSolidityBundle does, its mapping file passed on', async (t) => {
  for (const [fixture, mappingFile] of [['basic', undefined], ['with-remappings-txt', 'remappings.txt']]) {
    const bundle = await buildBundle({ cwd: join(fixtures, fixture), entries: ['src/A.sol'], mappingFile })
    t.assert.ok(bundle instanceof Bundle)
    t.assert.equal(bundle.serialize(), (await buildFixture(fixture, { mappingFile })).serialize(), fixture)
  }
})

test('buildBundle rejects a directory entry or --manifests outside a Solidity bundle', async (t) => {
  const cwd = join(fixtures, 'foundry-project')
  await t.assert.rejects(buildBundle({ cwd, entries: ['src', 'a.js'] }), /directory entry is only supported for Solidity bundles/u)
  await t.assert.rejects(buildBundle({ cwd, entries: ['a.js'], manifests: true }), /--manifests is only valid for \.sol bundles/u)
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

for (const [name, args, message] of [
  // Beside JS entries, a directory one is of the Solidity ones (see bundle-config.test.js).
  ['a directory entry mixed with non-Solidity entries', ['src', 'a.php'], /directory entry is only supported for Solidity bundles/u],
  ['a missing directory entry beside a JS one', ['nope', 'a.js'], /no such file or directory: nope/u],
  ['--manifests for JS', ['--manifests', 'a.js'], /--manifests is only valid for \.sol bundles/u],
]) {
  cliTest(`CLI: bundle rejects ${name}`, async (t) => {
    const r = await runCli(['bundle', ...args], { cwd: join(fixtures, 'foundry-project') })
    t.assert.equal(r.status, 1)
    t.assert.match(r.stderr, message)
  })
}

cliTest('CLI: bundle --mapping=remappings.txt resolves @-prefixed imports', withTmp(async (t, tmp) => {
  const outPath = join(tmp, 'out.stasis.code.br')
  const r = await runCli(['bundle', '--mapping=remappings.txt', '-o', outPath, 'src/A.sol'], { cwd: join(fixtures, 'with-remappings-txt') })
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual(modulesOf(readBundle(outPath))['.'].files, ['lib/openzeppelin-contracts/contracts/utils/Math.sol', 'src/A.sol'])
}))

runCliTests()
