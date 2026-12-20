import { after, before, describe, test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { Vfs, buildVfsBundle, loadNodeModules, setCacheDir } from '../stasis/src/vfs-bundle.js'
import { hardlinkCopy } from './hardlink-copy.helper.js'
import { npmFixture, npmFixtureFiles } from './npm-fixtures.helper.js'
import { withTmp } from './tmp.helper.js'

// @exodus/stasis/vfs-bundle builds from a lockfile alone: @preventive/deptree fetches the tarballs
// into a cache, verifies them and lays them out in memory as the package manager would, which is
// then scanned like any other static bundle. The fixtures are one package set, under pnpm's
// default (isolated) layout and under yarn 1's and npm's hoisted ones, so the oracle is simple: a
// real install + plain `stasis bundle` must produce the byte-identical artifact.

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'stasis', 'bin', 'stasis.js')

// A root devDependency's own CLI, run on this node: the yarn and npm pnpm-lock.yaml pins, rather than
// whatever is on PATH or an unverified npx fetch.
const require = createRequire(import.meta.url)
const devBin = (pkg) => {
  const manifest = require.resolve(`${pkg}/package.json`)
  return join(dirname(manifest), require(manifest).bin[pkg])
}

const MANAGERS = {
  pnpm: {
    fixture: npmFixture('pnpm-bundle'),
    files: npmFixtureFiles('pnpm-bundle'),
    installed: join('node_modules', '.pnpm'),
    install: ['pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts']],
    stats: { projects: 1, snapshots: 86, installed: 86, skipped: 0, tarballs: 86 },
    // What a lazy build unpacks: src/entry.js reaches every package.
    lazy: { tarballs: 86 },
    // An installed lodash, as pnpm lays it out.
    tamper: (vfs) => {
      vfs.mkdir('/node_modules/.pnpm/lodash@4.17.21/node_modules/lodash', { recursive: true })
      vfs.writeFile('/node_modules/.pnpm/lodash@4.17.21/node_modules/lodash/lodash.js', 'module.exports = "TAMPERED"\n')
      vfs.symlink('.pnpm/lodash@4.17.21/node_modules/lodash', '/node_modules/lodash')
    },
    lockfile: 'pnpm-lock.yaml',
    integrity: /(ms@2\.1\.3:\n\s+resolution: \{integrity: )sha512-[^}]+/u,
    tampered: 'ms@2.1.3',
  },
  yarn1: {
    fixture: npmFixture('yarn1-bundle'),
    files: npmFixtureFiles('yarn1-bundle'),
    installed: join('node_modules', '.yarn-integrity'),
    install: [process.execPath, [devBin('yarn'), 'install', '--frozen-lockfile', '--ignore-scripts', '--non-interactive']],
    stats: { packages: 86, skipped: 0, installed: 92, links: 0 },
    // An installed lodash, as yarn lays it out.
    tamper: (vfs) => {
      vfs.mkdir('/node_modules/lodash', { recursive: true })
      vfs.writeFile('/node_modules/lodash/lodash.js', 'module.exports = "TAMPERED"\n')
    },
    lockfile: 'yarn.lock',
    integrity: /(ms@2\.1\.3:\n(?: {2}.*\n)*? {2}integrity )sha512-\S+/u,
    tampered: 'ms@2.1.3',
  },
  npm: {
    fixture: npmFixture('npm-bundle'),
    files: npmFixtureFiles('npm-bundle'),
    installed: join('node_modules', '.package-lock.json'),
    install: [process.execPath, [devBin('npm'), 'ci', '--ignore-scripts', '--no-audit', '--no-fund']],
    stats: { packages: 92, installed: 92, skipped: 0, tarballs: 86, links: 0 },
    lazy: { tarballs: 86 },
    // An installed lodash, as npm lays it out.
    tamper: (vfs) => {
      vfs.mkdir('/node_modules/lodash', { recursive: true })
      vfs.writeFile('/node_modules/lodash/lodash.js', 'module.exports = "TAMPERED"\n')
    },
    lockfile: 'package-lock.json',
    // npm resolves debug's ms to 2.1.2, which pnpm and yarn take as 2.1.3.
    integrity: /("node_modules\/ms": \{\n\s+"version": "2\.1\.2",\n\s+"resolved": "[^"]+",\n\s+"integrity": ")sha512-[^"]+/u,
    tampered: 'ms@2.1.2',
  },
}

const expectedOutput = `${JSON.stringify([
  ['express.app', true],
  ['lodash.chunk', '[[1,2],[3,4],[5]]'],
  ['chalk.red', true],
  ['debug.fn', true],
  ['semver.gt', true],
  ['uuid.len', 36],
  ['axios.create', true],
  ['dotenv.parse', '{"A":"1","B":"2"}'],
  ['picocolors.green', true],
  ['nanoid.length', 21],
])}\n`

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
  return { ...rest, EXODUS_STASIS_BROTLI_QUALITY: '5' }
})()

// One tarball cache for the whole file: the first test pays the downloads, the rest read the cache.
// The home and npm's cache are pointed away from the user's too, so nothing a tarball reader could
// consult (npm's or ~/.audit's cached tarballs) comes from this machine.
let cacheRoot
const tarballDir = () => join(cacheRoot, 'stasis', 'npm', 'tarballs')
const isolatedEnv = () => ({ HOME: join(cacheRoot, 'home'), npm_config_cache: join(cacheRoot, 'npm-cache') })

// `node: true` runs node itself on `args` rather than the CLI.
const run = async (args, { node = false, ...opts } = {}) => {
  const child = spawn(process.execPath, node ? args : [cli, ...args], { env: { ...cleanEnv, ...isolatedEnv() }, ...opts })
  const stdoutChunks = []
  const stderrChunks = []
  child.stdout.on('data', (d) => stdoutChunks.push(d))
  child.stderr.on('data', (d) => stderrChunks.push(d))
  const [status] = await once(child, 'close')
  return {
    status,
    stdout: stripVTControlCharacters(Buffer.concat(stdoutChunks).toString('utf-8')),
    stderr: stripVTControlCharacters(Buffer.concat(stderrChunks).toString('utf-8')),
  }
}

const decode = (buf) => brotliDecompressSync(buf).toString('utf-8')
// Quality 5, as the CLI writes here (EXODUS_STASIS_BROTLI_QUALITY): the default 11 is ~4s on these ~2MB bundles.
const encode = (text) => brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })

// Each fixture's oracle, from a hardlinked copy of its real install: the files it is built from,
// and the bundle and lockfile plain `stasis bundle` writes there.
const oracles = {}
// Each fixture's plain scope=full build from its lockfile, which several tests check: built beside
// its oracle, so the tests after find every tarball cached.
const fullBuilds = {}

const environment = Object.fromEntries(['HOME', 'npm_config_cache'].map((key) => [key, process.env[key]]))

before(async () => {
  cacheRoot = await mkdtemp(join(tmpdir(), 'stasis-vfs-bundle-cache-'))
  await mkdir(join(cacheRoot, 'home'))
  Object.assign(process.env, isolatedEnv())
  setCacheDir(join(cacheRoot, 'stasis'))
  await Promise.all(Object.entries(MANAGERS).map(async ([packageManager, m]) => {
    if (!existsSync(join(m.fixture, m.installed))) {
      // Through an npm cache of its own: the tarballs an install leaves in the one the builds
      // consult would be read from there, and never fetched into the tarball cache.
      const child = spawn(m.install[0], m.install[1], { cwd: m.fixture, env: { ...process.env, npm_config_cache: join(cacheRoot, 'install-cache') } })
      const stderrChunks = []
      child.stderr.on('data', (d) => stderrChunks.push(d))
      const [status] = await once(child, 'close')
      if (status !== 0) throw new Error(`Failed to install fixture deps in ${m.fixture}: ${Buffer.concat(stderrChunks).toString('utf-8')}`)
    }
    const installedCopy = await mkdtemp(join(tmpdir(), `stasis-vfs-bundle-${packageManager}-`))
    await hardlinkCopy(m.fixture, installedCopy)
    const vfs = projectVfs(packageManager)
    const [r, built] = await Promise.all([
      run(['bundle', '--scope=full', `--output=${join(installedCopy, 'real.br')}`, `--lockfile=${join(installedCopy, 'real.lock.json')}`, 'src/entry.js'], { cwd: installedCopy }),
      buildVfsBundle({ vfs, packageManager, entries: ['src/entry.js'], scope: 'full' }),
    ])
    if (r.status !== 0) throw new Error(`Failed to build the ${packageManager} oracle bundle: ${r.stderr}`)
    oracles[packageManager] = { files: m.files, installedCopy, bundle: decode(await readFile(join(installedCopy, 'real.br'))), lockfile: await readFile(join(installedCopy, 'real.lock.json'), 'utf-8') }
    fullBuilds[packageManager] = { vfs, built }
  }))
})

after(async () => {
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await Promise.all([cacheRoot, ...Object.values(oracles).map((o) => o.installedCopy)].map((dir) => dir && rm(dir, { recursive: true, force: true })))
})

// The fixture's files WITHOUT its node_modules, in a Vfs whose `/` is the lockfile's directory,
// with `files` over them.
const projectVfs = (packageManager, files = {}) => {
  const vfs = new Vfs()
  for (const [path, text] of Object.entries({ ...MANAGERS[packageManager].files, ...files })) {
    vfs.mkdir(dirname(`/${path}`), { recursive: true })
    vfs.writeFile(`/${path}`, text)
  }
  return vfs
}

const pick = (stats, keys) => Object.fromEntries(Object.keys(keys).map((key) => [key, stats[key]]))

// A bundle's text with each dependency's `commit` left out: a build from the lockfile records the
// one its version document names, which no installed package.json tells `stasis bundle`.
const unpinned = (text) => {
  const bundle = Bundle.parse(text)
  for (const [dir, { repo, ...info }] of bundle.modules) {
    if (repo?.commit === undefined) continue
    const { commit: _, ...rest } = repo
    bundle.modules.set(dir, { ...info, repo: rest })
  }
  return bundle.serialize()
}

// Where debug's src/common.js resolves its `ms` to in `bundle`, under any condition key.
const debugMs = (bundle) => {
  for (const byParent of bundle.imports.values()) {
    for (const [parent, specs] of byParent) {
      if (parent.endsWith('/debug/src/common.js') && specs.has('ms')) return specs.get('ms')
    }
  }
  return undefined
}

// A module, for `node --input-type=module -e`, that runs `body` with `build(options)`: buildVfsBundle with
// `packageManager` over the fixture's files in a Vfs, through this file's tarball cache. `prelude` runs
// before stasis is loaded.
const vfsScript = (packageManager, body, prelude = '') => {
  const files = Object.fromEntries(Object.entries(oracles[packageManager].files).map(([f, text]) => [`/${f}`, text]))
  return `
  ${prelude}
  const { Vfs, buildVfsBundle, setCacheDir } = await import(${JSON.stringify(pathToFileURL(join(here, '..', 'stasis', 'src', 'vfs-bundle.js')).href)})
  setCacheDir(${JSON.stringify(join(cacheRoot, 'stasis'))})
  const build = (options) => {
    const vfs = new Vfs()
    for (const [path, text] of Object.entries(${JSON.stringify(files)})) {
      vfs.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', { recursive: true })
      vfs.writeFile(path, text)
    }
    return buildVfsBundle({ vfs, packageManager: ${JSON.stringify(packageManager)}, entries: ['src/entry.js'], ...options })
  }
  ${body}
`
}

// The package managers side by side, and each one's tests side by side, over its own installed copy,
// which they only read or write their own files in; the tarball cache they share is written
// write-then-rename.
describe('buildVfsBundle with each package manager', { concurrency: true }, () => {
  for (const [packageManager, m] of Object.entries(MANAGERS)) {
    const build = (vfs, options) => buildVfsBundle({ vfs, packageManager, entries: ['src/entry.js'], ...options })

    describe(`buildVfsBundle with ${packageManager}`, { concurrency: true }, () => {
      test('builds, from the lockfile alone, the byte-identical bundle + lockfile a real install yields', async (t) => {
        const { vfs, built } = fullBuilds[packageManager]
        t.assert.ok(built.bundle instanceof Bundle)
        t.assert.equal(unpinned(built.bundle.serialize()), oracles[packageManager].bundle)
        t.assert.ok(built.lockfile instanceof Lockfile)
        t.assert.equal(built.lockfile.serialize(), oracles[packageManager].lockfile)
        t.assert.deepStrictEqual(pick(built.stats, m.stats), m.stats)
        t.assert.equal(vfs.isDirectory('/node_modules'), false, 'the project\'s Vfs is only read')
      })

      test('stasis bundle --deptree builds the same from a checkout with nothing installed, writes nothing in it but the bundle and lockfile, and caches what it fetches', withTmp(async (t, tmp) => {
        // node:fs is wrapped in a preload, so each write through it is seen. The CLI caches in a
        // directory of its own (STASIS_CACHE_DIR). The tarballs the builds here fetched are read
        // from stasis's default cache (XDG_CACHE_HOME), which is never written; each version
        // document is fetched, into the CLI's cache, from which a second build reads it.
        const project = join(tmp, 'project')
        const cache = join(tmp, 'cache')
        const inCache = (p) => p === cache || p.startsWith(`${cache}/`)
        await Promise.all(Object.entries(oracles[packageManager].files).map(async ([file, text]) => {
          await mkdir(dirname(join(project, file)), { recursive: true })
          await writeFile(join(project, file), text)
        }))
        const spy = join(tmp, 'spy.mjs')
        await writeFile(spy, `
          import fs from 'node:fs'
          import { syncBuiltinESMExports } from 'node:module'
          const { O_WRONLY, O_RDWR } = fs.constants
          const written = []
          const save = fs.writeFileSync
          const writes = (flags) => (typeof flags === 'number' ? (flags & (O_WRONLY | O_RDWR)) !== 0 : flags !== undefined && !/^(?:r|rs|sr)$/u.test(flags))
          const spy = (obj, name, paths = (args) => [args[0]]) => {
            const real = obj[name]
            obj[name] = Object.assign(function (...args) {
              for (const p of paths(args)) if (p !== undefined) written.push(String(p))
              return real.apply(this, args)
            }, real)
          }
          const both = (args) => [args[0], args[1]]
          const opened = (args) => (writes(args[1]) ? [args[0]] : [])
          for (const obj of [fs, fs.promises]) {
            const sync = obj === fs ? 'Sync' : ''
            for (const name of ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'truncate', 'chmod', 'utimes']) spy(obj, name + sync)
            for (const name of ['rename', 'copyFile', 'cp', 'symlink', 'link']) spy(obj, name + sync, both)
            spy(obj, 'open' + sync, opened)
          }
          spy(fs, 'createWriteStream')
          syncBuiltinESMExports()
          process.on('exit', () => save(process.env.WRITES_LOG, JSON.stringify(written)))
        `)
        // -> the CLI's result, and every path it wrote.
        const deptree = async (output, log) => {
          const r = await run(['--import', pathToFileURL(spy).href, cli, 'bundle', '--deptree', '--scope=full', `--output=${output}`, '--lockfile=out.lock.json', 'src/entry.js'], { node: true, cwd: project, env: { ...cleanEnv, ...isolatedEnv(), STASIS_CACHE_DIR: cache, XDG_CACHE_HOME: cacheRoot, WRITES_LOG: log } })
          return { ...r, written: r.status === 0 ? JSON.parse(await readFile(log, 'utf8')) : [] }
        }
        // Beside it, over what a real install left there, it builds nothing.
        const [r, installed] = await Promise.all([
          deptree('out.br', join(tmp, 'written.json')),
          run(['bundle', '--deptree', '--scope=full', '--output=deptree.br', 'src/entry.js'], { cwd: oracles[packageManager].installedCopy }),
        ])
        t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
        t.assert.match(r.stderr, /^\[stasis\] Unpacked \d+ of \d+ packages: \d+ files, [\d.]+ MiB/mu)
        t.assert.equal(unpinned(decode(await readFile(join(project, 'out.br')))), oracles[packageManager].bundle)
        t.assert.equal(await readFile(join(project, 'out.lock.json'), 'utf8'), oracles[packageManager].lockfile)
        // An output is written to a temp file beside it, renamed over it.
        const isTemp = (p) => dirname(p) === project && /\/\.stasis-[\da-f]{16}\.tmp$/u.test(p)
        const outputs = new Set([project, join(project, 'out.br'), join(project, 'out.lock.json')])
        t.assert.ok(r.written.includes(join(project, 'out.br')), 'the spy sees the bundle written')
        t.assert.deepStrictEqual(r.written.filter((p) => !outputs.has(p) && !isTemp(p) && !inCache(p)), [], 'nothing is written but the outputs and the cache')
        t.assert.ok((await readdir(join(cache, 'npm', 'versions'))).length > 0, 'the version documents fetched are cached')
        // Again, from that cache: the same bundle, and nothing more cached, as nothing more is fetched. The
        // documents are fetched and cached by name and version whatever the manager, so pnpm's build stands for all.
        if (packageManager === 'pnpm') {
          const again = await deptree('again.br', join(tmp, 'again.json'))
          t.assert.equal(again.status, 0, `stderr: ${again.stderr}`)
          t.assert.equal(decode(await readFile(join(project, 'again.br'))), decode(await readFile(join(project, 'out.br'))))
          t.assert.deepStrictEqual(again.written.filter((p) => !outputs.has(p) && !isTemp(p) && p !== join(project, 'again.br')), [], 'nothing is written but the outputs')
        }
        t.assert.equal(installed.status, 1)
        t.assert.match(installed.stderr, new RegExp(`^Error: .*/node_modules is there already, and the tree is laid out from .*/${m.lockfile.replaceAll('.', '\\.')} alone, over nothing installed: remove it first$`, 'mu'))
        t.assert.equal(existsSync(join(oracles[packageManager].installedCopy, 'deptree.br')), false)
      }))

      test('records each dependency at the commit its version document names, in the repository its package.json does', async (t) => {
        const { bundle } = fullBuilds[packageManager].built
        const { installed } = await loadNodeModules({ vfs: projectVfs(packageManager), packageManager })
        const named = new Map(installed.filter((pkg) => pkg.commit !== undefined).map((pkg) => [pkg.path, pkg.commit]))
        const pinned = [...bundle.modules].filter(([, { repo }]) => repo?.commit !== undefined)
        t.assert.ok(pinned.length > 0, 'the registry names the commit of some')
        for (const [dir, { repo }] of bundle.modules) {
          t.assert.equal(repo?.commit, repo?.github === undefined ? undefined : named.get(dir), dir)
        }
      })

      test('packageJSON, mainFields, vite, metro and node_modules scope match the real install too', withTmp(async (t, tmp) => {
        const { installedCopy } = oracles[packageManager]
        // Each variant is checked over pnpm's isolated layout and over one of the hoisted ones, npm's or yarn 1's.
        const variants = [
          [['--package-json', '--scope=full'], { packageJSON: true, scope: 'full' }, 'npm'],
          [['--mainFields=browser,main'], { mainFields: ['browser', 'main'] }, 'yarn1'],
          [['--vite'], { vite: true }, 'npm'],
          [['--scope=node_modules'], { scope: 'node_modules' }, 'yarn1'],
          [['--metro', '--platforms=ios,android', '--package-json'], { metro: true, platforms: ['ios', 'android'], packageJSON: true }, 'npm'],
        ].filter(([, , hoisted]) => packageManager === 'pnpm' || packageManager === hoisted)
        // Every build runs in a child process, the ones from the lockfile in one of their own: this file's
        // thread is shared by every package manager's tests.
        const out = join(tmp, 'builts.json')
        const script = vfsScript(packageManager, `
          const builts = await Promise.all(${JSON.stringify(variants.map(([, options]) => options))}.map(build))
          const { writeFileSync } = await import('node:fs')
          writeFileSync(${JSON.stringify(out)}, JSON.stringify(builts.map(({ bundle, lockfile }) => [bundle.serialize(), lockfile.serialize()])))
        `)
        const [reals, child] = await Promise.all([
          Promise.all(variants.map(async ([flags]) => {
            const name = flags.join('_').replaceAll(/[^\w]/gu, '_')
            const r = await run(['bundle', ...flags, `--output=${join(installedCopy, `${name}.br`)}`, `--lockfile=${join(installedCopy, `${name}.lock.json`)}`, 'src/entry.js'], { cwd: installedCopy })
            t.assert.equal(r.status, 0, `real ${flags}: ${r.stderr}`)
            return { bundle: decode(await readFile(join(installedCopy, `${name}.br`))), lockfile: await readFile(join(installedCopy, `${name}.lock.json`), 'utf-8') }
          })),
          run(['--input-type=module', '-e', script], { cwd: tmp, node: true }),
        ])
        t.assert.equal(child.status, 0, `stderr: ${child.stderr}`)
        const builts = JSON.parse(await readFile(out, 'utf8'))
        for (const [i, [flags]] of variants.entries()) {
          const [text, lockfile] = builts[i]
          const bundle = Bundle.parse(text)
          t.assert.equal(unpinned(text), reals[i].bundle, `bundle for ${flags.join(' ')}`)
          t.assert.equal(lockfile, reals[i].lockfile, `lockfile for ${flags.join(' ')}`)
          // debug's own ms, which pnpm links beside where debug really lies, under .pnpm.
          t.assert.ok(bundle.sources.has(debugMs(bundle)), `debug's ms for ${flags.join(' ')}`)
        }
      }))

      test('the bundle loads (--bundle=load) and its lockfile verifies (--lock=frozen) against the real install', withTmp(async (t, tmp) => {
        // The lockfile is verified in a copy of the install of its own, as it is written there.
        const { installedCopy } = oracles[packageManager]
        const locked = join(tmp, 'installed')
        const { bundle, lockfile } = fullBuilds[packageManager].built
        await hardlinkCopy(installedCopy, locked)
        await Promise.all([writeFile(join(tmp, 'v.br'), encode(bundle.serialize())), writeFile(join(locked, 'stasis.lock.json'), lockfile.serialize())])
        const [load, frozen] = await Promise.all([
          run(['run', '--lock=none', '--bundle=load', `--bundle-file=${join(tmp, 'v.br')}`, 'src/entry.js'], { cwd: installedCopy }),
          run(['run', '--lock=frozen', 'src/entry.js'], { cwd: locked }),
        ])
        t.assert.equal(load.status, 0, `load stderr: ${load.stderr}`)
        t.assert.equal(load.stdout, expectedOutput)
        t.assert.equal(frozen.status, 0, `frozen stderr: ${frozen.stderr}`)
        t.assert.equal(frozen.stdout, expectedOutput)
      }))

      test('lazily, builds the same bundle + lockfile, unpacking the packages it reads alone', async (t) => {
        const lazily = build(projectVfs(packageManager), { scope: 'full', lazy: true })
        if (packageManager === 'yarn1') {
          await t.assert.rejects(lazily, /^Error: buildVfsBundle: lazy is taken with pnpm and npm alone/u)
          return
        }
        const { built } = fullBuilds[packageManager]
        const lazy = await lazily
        t.assert.equal(lazy.bundle.serialize(), built.bundle.serialize())
        t.assert.equal(lazy.lockfile.serialize(), built.lockfile.serialize())
        t.assert.deepStrictEqual(pick(lazy.stats, { tarballs: 0 }), m.lazy)
      })

      test('whatever the project holds as installed is ignored: a tampered node_modules does not reach the bundle', async (t) => {
        const vfs = projectVfs(packageManager)
        m.tamper(vfs)
        const text = (await build(vfs, { scope: 'full' })).bundle.serialize()
        t.assert.equal(unpinned(text), oracles[packageManager].bundle)
        t.assert.doesNotMatch(text, /TAMPERED/u)
      })

      test('a lockfile integrity that does not match the registry tarball fails closed', async (t) => {
        const lock = oracles[packageManager].files[m.lockfile]
        const tampered = lock.replace(m.integrity, `$1sha512-${'A'.repeat(86)}==`)
        t.assert.notEqual(tampered, lock)
        await t.assert.rejects(build(projectVfs(packageManager, { [m.lockfile]: tampered }), { scope: 'full' }), new RegExp(`integrity mismatch for ${m.tampered.replaceAll('.', '\\.')}`, 'u'))
      })

      test('over a project held in a Vfs, nothing is read from disk but the tarball cache', withTmp(async (t, tmp) => {
        // node:fs is wrapped before stasis is loaded, so every read through it is seen; a first build
        // loads every module the build does, so what the second reads is data.
        const script = vfsScript(packageManager, `
          await build({ scope: 'full' })
          read.clear()
          const { bundle, lockfile } = await build({ scope: 'full' })
          fs.writeFileSync(${JSON.stringify(join(tmp, 'out.json'))}, JSON.stringify({ bundle: bundle.serialize(), lockfile: lockfile.serialize(), read: [...read] }))
        `, `
          import fs from 'node:fs'
          import { syncBuiltinESMExports } from 'node:module'
          const read = new Set()
          const spy = (obj, name) => {
            const real = obj[name]
            obj[name] = Object.assign(function (p, ...rest) {
              read.add(String(p))
              return real.call(this, p, ...rest)
            }, real)
          }
          for (const name of ['accessSync', 'existsSync', 'lstatSync', 'openSync', 'opendirSync', 'readFileSync', 'readdirSync', 'readlinkSync', 'realpathSync', 'statSync']) spy(fs, name)
          for (const name of ['access', 'lstat', 'open', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'stat']) spy(fs.promises, name)
          syncBuiltinESMExports()
        `)
        const r = await run(['--input-type=module', '-e', script], { cwd: tmp, node: true })
        t.assert.equal(r.status, 0, `stderr: ${r.stderr}`)
        const { bundle, lockfile, read } = JSON.parse(await readFile(join(tmp, 'out.json'), 'utf8'))
        t.assert.equal(unpinned(bundle), oracles[packageManager].bundle)
        t.assert.equal(lockfile, oracles[packageManager].lockfile)
        t.assert.ok(read.length >= 86, 'the tarballs are read from the cache')
        t.assert.deepStrictEqual(read.filter((p) => !p.startsWith(`${cacheRoot}/`)), [], 'nothing else on disk is read')
      }))
    })
  }
})

describe('buildVfsBundle with pnpm, its cache and its lockfile', { concurrency: 1 }, () => {
  const build = (vfs) => buildVfsBundle({ vfs, packageManager: 'pnpm', entries: ['src/entry.js'], scope: 'full' })

  test('the tree is pnpm\'s, and its tarballs are cached by name and version', async (t) => {
    const cached = await readdir(tarballDir())
    t.assert.ok(cached.every((f) => f.endsWith('.tgz')))
    t.assert.ok(cached.includes('axios@1.7.7.tgz'), 'the cache reads at a glance: name@version.tgz')
    // Paths are pnpm's real virtual-store paths, peer suffixes included.
    const bundle = Bundle.parse(oracles.pnpm.bundle)
    t.assert.ok(bundle.modules.has('node_modules/.pnpm/axios@1.7.7_debug@4.3.6/node_modules/axios'))
    t.assert.ok(bundle.modules.has('node_modules/.pnpm/follow-redirects@1.16.0_debug@4.3.6/node_modules/follow-redirects'))
    const tree = await loadNodeModules({ vfs: projectVfs('pnpm'), packageManager: 'pnpm', cwd: '/src' })
    t.assert.equal(tree.root, '/')
    t.assert.equal(tree.packageManagerVersion, '10.33.4')
    t.assert.equal(tree.vfs.readlink('/node_modules/axios'), '.pnpm/axios@1.7.7_debug@4.3.6/node_modules/axios')
    t.assert.equal(JSON.parse(Buffer.from(tree.vfs.readFile('/node_modules/axios/package.json'))).version, '1.7.7')
  })

  test('a second build is served from the cache; a cache file that no longer matches the lockfile aborts it', async (t) => {
    // A download rewrites its cache file (write-then-rename), so untouched mtimes mean cache hits.
    const mtimes = async () => new Map(await Promise.all((await readdir(tarballDir())).map(async (f) => [f, (await stat(join(tarballDir(), f))).mtimeMs])))
    const stamped = await mtimes()
    const warm = await build(projectVfs('pnpm'))
    t.assert.equal(warm.stats.tarballs, 86)
    t.assert.equal(unpinned(warm.bundle.serialize()), oracles.pnpm.bundle)
    t.assert.deepStrictEqual(await mtimes(), stamped, 'every tarball was served from the cache')
    // Corrupt one cached tarball: the build stops there, fetches nothing over it, and leaves the
    // file for inspection.
    const cachedMs = join(tarballDir(), 'ms@2.1.3.tgz')
    const pristine = await readFile(cachedMs)
    try {
      await writeFile(cachedMs, 'garbage')
      await t.assert.rejects(build(projectVfs('pnpm')), /integrity mismatch for ms@2\.1\.3 from the cache/u)
      t.assert.equal(await readFile(cachedMs, 'utf-8'), 'garbage', 'the corrupt file is not fetched over')
    } finally {
      await writeFile(cachedMs, pristine)
    }
  })

  test('tarball URLs recorded in the lockfile (lockfileIncludeTarballUrl) must be the registry\'s own', async (t) => {
    // Rewrite every resolution the way `lockfileIncludeTarballUrl: true` records it.
    const withUrls = oracles.pnpm.files['pnpm-lock.yaml'].replaceAll(/^ {2}'?(@?[^'\n]+?)@([^'(\n]+)'?:\n {4}resolution: \{integrity: ([^}]+)\}/gmu, (m, name, version, integrity) => {
      const basename = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name
      return `  ${name.startsWith('@') ? `'${name}@${version}'` : `${name}@${version}`}:\n    resolution: {integrity: ${integrity}, tarball: https://registry.npmjs.org/${name}/-/${basename}-${version}.tgz}`
    })
    t.assert.equal((withUrls.match(/tarball: https:\/\//gu) ?? []).length, 86, 'every package got a URL')
    const workspace = { 'pnpm-workspace.yaml': 'lockfileIncludeTarballUrl: true\n' }
    t.assert.equal(unpinned((await build(projectVfs('pnpm', { ...workspace, 'pnpm-lock.yaml': withUrls }))).bundle.serialize()), oracles.pnpm.bundle)
    // One URL off the registry, or naming another version's tarball: the build fails before
    // anything is fetched.
    await Promise.all([
      ['https://evil.example/ms/-/ms-2.1.3.tgz', /"ms@2\.1\.3": only packages from https:\/\/registry\.npmjs\.org\/ are supported/u],
      ['https://registry.npmjs.org/ms/-/ms-2.1.2.tgz', /packages\["ms@2\.1\.3"\]\.resolution\.tarball: "https:\/\/registry\.npmjs\.org\/ms\/-\/ms-2\.1\.2\.tgz" is not the registry's tarball of ms@2\.1\.3/u],
    ].map(([url, refused]) => {
      const vfs = projectVfs('pnpm', { ...workspace, 'pnpm-lock.yaml': withUrls.replace('https://registry.npmjs.org/ms/-/ms-2.1.3.tgz', url) })
      return t.assert.rejects(build(vfs), refused)
    }))
  })
})

describe('buildVfsBundle with yarn1, its lockfile', { concurrency: 1 }, () => {
  test('the tree is yarn\'s hoisted one', async (t) => {
    const bundle = Bundle.parse(oracles.yarn1.bundle)
    t.assert.ok(bundle.modules.has('node_modules/send/node_modules/debug/node_modules/ms'))
    const tree = await loadNodeModules({ vfs: projectVfs('yarn1'), packageManager: 'yarn1', cwd: '/src' })
    t.assert.equal(tree.root, '/')
    t.assert.equal(tree.packageManagerVersion, '1.22.22', 'as the fixture\'s packageManager pins')
    t.assert.deepStrictEqual(tree.vfs.readdir('/node_modules/express/node_modules'), ['debug', 'ms'])
  })

  test('a resolved URL off the registry is refused', async (t) => {
    const lock = oracles.yarn1.files['yarn.lock']
    const offRegistry = lock.replace('https://registry.yarnpkg.com/ms/-/ms-2.1.3.tgz', 'https://evil.example/ms/-/ms-2.1.3.tgz')
    t.assert.notEqual(offRegistry, lock)
    await t.assert.rejects(buildVfsBundle({ vfs: projectVfs('yarn1', { 'yarn.lock': offRegistry }), packageManager: 'yarn1', entries: ['src/entry.js'] }), /"ms@2\.1\.3": only the registry's own tarball of ms@2\.1\.3, https:\/\/registry\.npmjs\.org\/ms\/-\/ms-2\.1\.3\.tgz, is supported/u)
  })
})

test('buildVfsBundle refuses layouts and options it cannot reproduce', async (t) => {
  const build = (options) => buildVfsBundle({ packageManager: 'pnpm', entries: ['src/entry.js'], ...options })
  await t.assert.rejects(build({ vfs: projectVfs('pnpm', { '.npmrc': 'node-linker=hoisted\n' }) }), /packageImportMethod: "auto" is not supported with the hoisted layout/u)
  await t.assert.rejects(build({ vfs: projectVfs('pnpm', { '.npmrc': 'node-linker=pnp\n' }) }), /\.npmrc:1: node-linker: "pnp" is not supported/u)
  const noLock = projectVfs('pnpm')
  noLock.rm('/pnpm-lock.yaml')
  await t.assert.rejects(build({ vfs: noLock }), /no pnpm-lock\.yaml found/u)
  await t.assert.rejects(build({ vfs: projectVfs('pnpm'), packageManager: 'yarn1' }), /no yarn\.lock found/u)
  await t.assert.rejects(build({ vfs: new Vfs(), entries: ['a.rs'] }), /^Error: buildVfsBundle: only JS and Solidity bundles are built with pnpm$/u)
  await t.assert.rejects(build({ vfs: new Vfs(), entries: ['a.js'], metro: true, metroResolver: true, platforms: ['ios'] }), /^Error: buildVfsBundle: metroResolver is not supported/u)
  await t.assert.rejects(build({ vfs: new Vfs(), entries: ['a.js'], metro: true, babel: true, platforms: ['ios'] }), /^Error: buildVfsBundle: babel is not supported/u)
  // The project's own stasis.config.json, read from the Vfs before anything is fetched.
  await t.assert.rejects(build({ vfs: projectVfs('pnpm', { 'stasis.config.json': '{"scope":"node_modules"}' }), mainFields: ['main'] }), /^Error: buildVfsBundle: stasis\.config\.json sets scope "node_modules", which --mainFields and --metro don't support/u)
  await t.assert.rejects(build({ entries: ['a.js'] }), /^TypeError: buildVfsBundle: vfs must be a @preventive\/vfs Vfs holding the project/u)
})

test('createMetroResolver refuses a host that is not the disk: it reads the disk itself', async (t) => {
  const { createMetroResolver } = await import('../stasis/src/metro-resolver.js')
  t.assert.throws(() => createMetroResolver({ projectDir: '/', platform: 'ios', host: { stat: () => null } }), /^Error: createMetroResolver: metro-resolver reads the disk, so it is not supported off disk/u)
})

// What reads through `host` must not reach the disk itself: none of these names node:fs (or fs, or
// fs/promises) anywhere -- a static import, an export, import(), require() -- but to import its
// `constants`, which read nothing.
test('the host-aware modules import nothing from node:fs to read with', (t) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const modules = ['stasis/src/scan.js', 'stasis/src/resolve-node.js', 'stasis/src/resolve-fields.js', 'stasis/src/resolve-typescript.js', 'stasis-core/src/bundle-util.js', 'stasis/src/vfs-bundle.js', 'stasis/src/vfs-bundle/github.js', 'stasis/src/vfs-bundle/tree.js', 'stasis/src/vfs-bundle/lazy.js', 'stasis/src/vfs-bundle/entries.js', 'stasis/src/cmd/bundle-options.js', 'stasis/src/loaders/foundry.js']
  const FS = /(['"`])(?:node:)?fs(?:\/promises)?\1/gu
  const CONSTANTS = /\bimport\s*\{\s*constants\s*\}\s*from\s*(['"])(?:node:)?fs\1/gu
  for (const file of modules) {
    const text = readFileSync(join(root, file), 'utf8')
    t.assert.equal(text.match(FS)?.length ?? 0, text.match(CONSTANTS)?.length ?? 0, `${file} names node:fs other than for its constants`)
  }
  // The check itself sees each spelling a reader could come by.
  for (const text of ["import {\n  readFileSync,\n} from 'node:fs'", 'import { readFileSync } from "fs"', "const fs = await import('node:fs/promises')", "createRequire(import.meta.url)('fs')", "export { readFile } from 'fs/promises'"]) {
    t.assert.notEqual(text.match(FS)?.length ?? 0, text.match(CONSTANTS)?.length ?? 0, text)
  }
})
