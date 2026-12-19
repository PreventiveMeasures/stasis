import { describe, test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { brotliDecompressSync } from 'node:zlib'

import { Bundle } from '@exodus/stasis-core/bundle'
import { Lockfile } from '@exodus/stasis-core/lockfile'
import { sortPaths } from '@exodus/stasis-core/util'
import { withTmp } from './tmp.helper.js'

// stasis.config.json's `extra`: files attested beside what `stasis run` (when it writes) and
// `stasis bundle` reach, named as `stasis add` takes its arguments from a shell, and the config
// itself unless `!stasis.config.json` leaves it out.

const here = dirname(fileURLToPath(import.meta.url))
const stasisCli = join(here, '..', 'stasis', 'bin', 'stasis.js')
const coreCli = join(here, '..', 'stasis-core', 'bin', 'stasis-core.js')

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EXODUS_STASIS_')))

const runCli = async (cli, args, cwd) => {
  const child = spawn(process.execPath, [cli, ...args], { env: cleanEnv, cwd })
  child.stdin.end()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d))
  const [status] = await once(child, 'close')
  return { status, stderr: stripVTControlCharacters(stderr) }
}

// Every test spawns the CLI, in its own tmp: they register through cliTest and run CONCURRENCY at a
// time (the describe at the bottom of this file).
const CONCURRENCY = 4 // matches CI runner cores, like the other spawning test files
const cliTests = []
const cliTest = (...args) => cliTests.push(args)

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
const EXTRA = ['scripts/tool.js', 'assets/', 'src/*.js']

// Writes a file at a path from `tmp`, its directories first.
const writer = (tmp) => (rel, content) => {
  mkdirSync(dirname(join(tmp, rel)), { recursive: true })
  writeFileSync(join(tmp, rel), content)
}

// An ESM project whose entry imports src/util.js; scripts/tool.js and the assets are never reached.
const seed = (tmp, config = { resources: ['png', 'svg'], extra: EXTRA }) => {
  const write = writer(tmp)
  write('package.json', JSON.stringify({ name: 'app', version: '1.0.0', type: 'module' }))
  write('stasis.config.json', JSON.stringify(config))
  write('src/entry.js', "import { u } from './util.js'\nconsole.log('ok', u)\n")
  write('src/util.js', 'export const u = 1\n')
  write('src/notes.txt', 'not matched by src/*.js\n')
  write('scripts/tool.js', 'export const tool = 1\n')
  write('assets/logo.png', PNG)
  write('assets/icon.svg', '<svg/>\n')
  // Left out of a directory sweep, as `stasis add assets` leaves them.
  write('assets/README.md', '# assets\n')
  write('assets/examples/demo.png', PNG)
  write('assets/.hidden.png', PNG)
}

const decode = (path) => Bundle.parse(brotliDecompressSync(readFileSync(path)).toString('utf8'))
const filesOf = (artifact) => Object.keys(artifact.modules.get('.').files).toSorted()
const EXTRA_FILES = ['assets/icon.svg', 'assets/logo.png', 'scripts/tool.js', 'stasis.config.json']

// --- stasis run --------------------------------------------------------------

cliTest('run --lock=add --bundle=add attests the extra files beside what the run reached', withTmp(async (t, tmp) => {
  seed(tmp)
  const r = await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)

  const all = [...EXTRA_FILES, 'src/entry.js', 'src/util.js'].toSorted()
  const bundle = decode(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(filesOf(bundle), all)
  const lock = Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(filesOf(lock), all)

  // Read, not loaded: a resource by its bytes, JS with no loader format (the loader's to decide).
  t.assert.equal(bundle.formats.get('assets/logo.png'), 'resource:base64')
  t.assert.equal(bundle.formats.get('assets/icon.svg'), 'resource')
  t.assert.equal(bundle.formats.has('scripts/tool.js'), false)
  // A file the run loaded itself (src/*.js) keeps the run's own record, and is `extra`'s too.
  t.assert.equal(bundle.formats.get('src/util.js'), 'module')
  // In paths' order: a directory's own files before what's under it.
  t.assert.deepStrictEqual(bundle.reason, { extra: all.toSorted(sortPaths), run: ['src/entry.js', 'src/util.js'] })
  t.assert.deepStrictEqual([...bundle.entries], ['src/entry.js'], 'extra files are no entries')

  // The bundle runs on its own, and a frozen replay of both passes.
  const load = await runCli(stasisCli, ['run', '--lock=frozen', '--bundle=load', 'src/entry.js'], tmp)
  t.assert.equal(load.status, 0, load.stderr)
  const frozen = await runCli(stasisCli, ['run', '--lock=frozen', '--bundle=frozen', 'src/entry.js'], tmp)
  t.assert.equal(frozen.status, 0, frozen.stderr)
}))

cliTest('run takes extra into a lockfile alone, and on the core CLI too', withTmp(async (t, tmp) => {
  seed(tmp)
  const r = await runCli(coreCli, ['run', '--lock=add', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
  const lock = Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))
  t.assert.deepStrictEqual(filesOf(lock), [...EXTRA_FILES, 'src/entry.js', 'src/util.js'].toSorted())
}))

cliTest('run adds extra only when it writes: frozen and load runs never read it', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['png', 'svg'] })
  t.assert.equal((await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)).status, 0)
  // An `extra` naming a missing file would fail any run that took it.
  writeFileSync(join(tmp, 'stasis.config.json'), JSON.stringify({ resources: ['png', 'svg'], extra: ['missing.js'] }))
  await Promise.all([['--lock=frozen', '--bundle=frozen'], ['--lock=frozen', '--bundle=load']].map(async (modes) => {
    const r = await runCli(stasisCli, ['run', ...modes, 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, `${modes}: ${r.stderr}`)
  }))
  const add = await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.notEqual(add.status, 0)
  t.assert.match(add.stderr, /extra: file not found: missing\.js/)
}))

cliTest('run refuses an extra file that changed since it was recorded, as any recorded file', withTmp(async (t, tmp) => {
  seed(tmp)
  t.assert.equal((await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)).status, 0)
  writeFileSync(join(tmp, 'scripts/tool.js'), 'export const tool = 2\n')
  const r = await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /Conflict for "scripts\/tool\.js"/)
}))

cliTest('run names every extra offender at once and writes nothing', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['png'], extra: ['missing.js', 'nomatch/*.png', 'assets/', 'src/notes.txt'] })
  const r = await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.notEqual(r.status, 0)
  // A pattern matching nothing stands for itself, as in a shell.
  t.assert.match(r.stderr, /extra: 2 files not found: missing\.js, nomatch\/\*\.png; 2 files are neither recognized source files nor declared resources; add their extensions to "resources" in stasis\.config\.json: assets\/icon\.svg, src\/notes\.txt/)
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
  t.assert.ok(!existsSync(join(tmp, 'stasis.lock.json')))
}))

cliTest('run never sweeps the bundle it writes into extra, so it is repeatable', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['br'], bundleFile: 'dist/code.br', extra: ['dist/'] })
  mkdirSync(join(tmp, 'dist'))
  writeFileSync(join(tmp, 'dist', 'helper.js'), 'export const h = 1\n')
  for (let i = 0; i < 2; i++) {
    // eslint-disable-next-line no-await-in-loop -- the second run over the first's output
    const r = await runCli(stasisCli, ['run', '--bundle=add', 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, r.stderr)
  }
  t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'dist', 'code.br'))), ['dist/helper.js', 'src/entry.js', 'src/util.js', 'stasis.config.json'])
}))

cliTest('run never takes the artifacts it writes into extra, even matched by a glob', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['br'], extra: ['*.json', '*.br'] })
  writeFileSync(join(tmp, 'top.br'), PNG)
  for (let i = 0; i < 2; i++) {
    // eslint-disable-next-line no-await-in-loop -- the second run over the first's output
    const r = await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, r.stderr)
  }
  const files = ['package.json', 'src/entry.js', 'src/util.js', 'stasis.config.json', 'top.br']
  t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), files)
  t.assert.deepStrictEqual(filesOf(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))), files)
}))

cliTest('run takes a stasis artifact it does not write when extra names it', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['br'], extra: ['vendor.stasis.code.br'] })
  writeFileSync(join(tmp, 'vendor.stasis.code.br'), PNG)
  const r = await runCli(stasisCli, ['run', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), ['src/entry.js', 'src/util.js', 'stasis.config.json', 'vendor.stasis.code.br'])
}))

cliTest('run never takes the lockfile into a bundle, even one it only tolerates and extra names', withTmp(async (t, tmp) => {
  seed(tmp, { extra: ['stasis.lock.json'] })
  // Written by this run: never taken.
  t.assert.equal((await runCli(stasisCli, ['run', '--lock=add', 'src/entry.js'], tmp)).status, 0)
  // Only tolerated by this one, but no bundle carries a stasis.lock.json (see bundle-lockfile.test.js).
  const r = await runCli(stasisCli, ['run', '--lock=ignore', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /bundle: stasis\.lock\.json is a file no bundle may carry/)
  t.assert.ok(!existsSync(join(tmp, 'stasis.code.br')))
}))

cliTest('extra never takes a file it writes under another name, a symlink or hard link to it', withTmp(async (t, tmp) => {
  const runs = {
    run: { config: { bundleFile: 'dist/code.br' }, args: ['run', '--bundle=add', 'src/entry.js'], out: 'dist/code.br' },
    bundle: { config: {}, args: ['bundle', '--output=dist/code.br', 'src/entry.js'], out: 'dist/code.br' },
    mainFields: { config: {}, args: ['bundle', '--mainFields=main', '--output=dist/code.br', 'src/entry.js'], out: 'dist/code.br' },
  }
  for (const [name, { config, args, out }] of Object.entries(runs)) {
    rmSync(join(tmp, 'dist'), { recursive: true, force: true })
    rmSync(join(tmp, 'alias.br'), { force: true })
    rmSync(join(tmp, 'hard.br'), { force: true })
    // The output is there from an earlier build, and named in `extra` through a link (and swept through one).
    seed(tmp, { ...config, resources: ['br'] })
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    t.assert.equal((await runCli(stasisCli, args, tmp)).status, 0, name)
    symlinkSync(out, join(tmp, 'alias.br'))
    linkSync(join(tmp, out), join(tmp, 'hard.br'))
    mkdirSync(join(tmp, 'links'))
    symlinkSync(join('..', out), join(tmp, 'links', 'alias.br'))
    writeFileSync(join(tmp, 'links', 'helper.js'), 'export const h = 1\n')
    seed(tmp, { ...config, resources: ['br'], extra: ['alias.br', 'hard.br', 'links/'] })
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    const r = await runCli(stasisCli, args, tmp)
    t.assert.equal(r.status, 0, `${name}: ${r.stderr}`)
    t.assert.deepStrictEqual(filesOf(decode(join(tmp, out))), ['links/helper.js', 'src/entry.js', 'src/util.js', 'stasis.config.json'], name)
    rmSync(join(tmp, 'links'), { recursive: true })
  }
}))

cliTest('run --fs never captures the extra sweep itself as the program\'s reads', withTmp(async (t, tmp) => {
  seed(tmp)
  const r = await runCli(stasisCli, ['run', '--bundle=add', '--fs=sync', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = decode(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(filesOf(bundle), [...EXTRA_FILES, 'src/entry.js', 'src/util.js'].toSorted())
  // No directory listing or stat record of the swept tree.
  t.assert.deepStrictEqual([...bundle.formats.values()].filter((format) => format === 'directory' || format.startsWith('stat:')), [])
}))

// --- stasis bundle -----------------------------------------------------------

cliTest('bundle adds the extra files beside what the scan reached, into its lockfile too', withTmp(async (t, tmp) => {
  seed(tmp)
  const r = await runCli(stasisCli, ['bundle', '--lockfile=stasis.lock.json', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)

  const all = [...EXTRA_FILES, 'src/entry.js', 'src/util.js'].toSorted()
  const bundle = decode(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(filesOf(bundle), all)
  t.assert.deepStrictEqual(filesOf(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))), all)
  // As `stasis run` records them.
  t.assert.equal(bundle.formats.get('assets/logo.png'), 'resource:base64')
  t.assert.equal(bundle.formats.has('scripts/tool.js'), false)
  t.assert.deepStrictEqual(bundle.reason, { bundle: ['src/entry.js', 'src/util.js'], extra: all.toSorted(sortPaths) })

  const load = await runCli(stasisCli, ['run', '--lock=frozen', '--bundle=load', 'src/entry.js'], tmp)
  t.assert.equal(load.status, 0, load.stderr)
}))

cliTest('a file extra names that the build reached itself is the `extra` consumer\'s too', withTmp(async (t, tmp) => {
  // Nothing but already-reached files named (the config left out): no file is added, every one is
  // attributed to both.
  for (const [args, own] of [[['run', '--bundle=add'], 'run'], [['bundle'], 'bundle'], [['bundle', '--mainFields=main'], 'bundle']]) {
    seed(tmp, { extra: ['src/*.js', '!stasis.config.json'] })
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    const r = await runCli(stasisCli, [...args, 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, `${args}: ${r.stderr}`)
    const bundle = decode(join(tmp, 'stasis.code.br'))
    t.assert.deepStrictEqual(filesOf(bundle), ['src/entry.js', 'src/util.js'], `${args}`)
    t.assert.deepStrictEqual(bundle.reason, { [own]: ['src/entry.js', 'src/util.js'], extra: ['src/entry.js', 'src/util.js'] }, `${args}`)
    rmSync(join(tmp, 'stasis.code.br'))
  }
}))

cliTest('extra names stasis.config.json itself, unless an exclusion leaves it out', withTmp(async (t, tmp) => {
  for (const args of [['run', '--bundle=add'], ['bundle'], ['bundle', '--mainFields=main']]) {
    // Set at all, even to no entries: the bundle carries the config that adds its files, as written.
    seed(tmp, { extra: [] })
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    const r = await runCli(stasisCli, [...args, 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, `${args}: ${r.stderr}`)
    const bundle = decode(join(tmp, 'stasis.code.br'))
    t.assert.deepStrictEqual(filesOf(bundle), ['src/entry.js', 'src/util.js', 'stasis.config.json'], `${args}`)
    t.assert.deepStrictEqual(bundle.reason.extra, ['stasis.config.json'], `${args}`)
    t.assert.equal(bundle.sources.get('stasis.config.json'), readFileSync(join(tmp, 'stasis.config.json'), 'utf8'), `${args}`)
    rmSync(join(tmp, 'stasis.code.br'))
    // `!stasis.config.json` leaves it out, as any exclusion matching it does.
    for (const exclusion of ['!stasis.config.json', '!./stasis.config.json', '!*.json']) {
      seed(tmp, { extra: ['scripts/tool.js', exclusion] })
      // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
      const excluded = await runCli(stasisCli, [...args, 'src/entry.js'], tmp)
      t.assert.equal(excluded.status, 0, `${args} ${exclusion}: ${excluded.stderr}`)
      t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), ['scripts/tool.js', 'src/entry.js', 'src/util.js'], `${args} ${exclusion}`)
      rmSync(join(tmp, 'stasis.code.br'))
    }
  }
}))

cliTest('bundle without extra keeps a single `bundle` consumer', withTmp(async (t, tmp) => {
  seed(tmp, { resources: ['png', 'svg'] })
  t.assert.equal((await runCli(stasisCli, ['bundle', 'src/entry.js'], tmp)).status, 0)
  t.assert.deepStrictEqual(decode(join(tmp, 'stasis.code.br')).reason, { bundle: ['src/entry.js', 'src/util.js'] })
}))

cliTest('bundle never takes its own --output or --lockfile into extra, swept or matched', withTmp(async (t, tmp) => {
  for (const [extra, mainFields] of [[['dist/'], []], [['dist/*'], []], [['dist/*'], ['--mainFields=main']]]) {
    rmSync(join(tmp, 'dist'), { recursive: true, force: true })
    seed(tmp, { resources: ['br'], extra })
    mkdirSync(join(tmp, 'dist'))
    writeFileSync(join(tmp, 'dist', 'helper.js'), 'export const h = 1\n')
    for (let i = 0; i < 2; i++) {
      // eslint-disable-next-line no-await-in-loop -- the second run over the first's output
      const r = await runCli(stasisCli, ['bundle', ...mainFields, '--output=dist/app.br', '--lockfile=dist/lock.json', 'src/entry.js'], tmp)
      t.assert.equal(r.status, 0, `${extra} ${mainFields}: ${r.stderr}`)
    }
    const files = ['dist/helper.js', 'src/entry.js', 'src/util.js', 'stasis.config.json']
    t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'dist', 'app.br'))), files, `${extra} ${mainFields}`)
    t.assert.deepStrictEqual(filesOf(Lockfile.parse(readFileSync(join(tmp, 'dist', 'lock.json'), 'utf8'))), files, `${extra} ${mainFields}`)
  }
}))

cliTest('bundle never takes its default output into extra, matched by a glob', withTmp(async (t, tmp) => {
  for (const mainFields of [[], ['--mainFields=main']]) {
    seed(tmp, { resources: ['br'], extra: ['*.br'] })
    writeFileSync(join(tmp, 'top.br'), PNG)
    for (let i = 0; i < 2; i++) {
      // eslint-disable-next-line no-await-in-loop -- the second run over the first's output
      const r = await runCli(stasisCli, ['bundle', ...mainFields, 'src/entry.js'], tmp)
      t.assert.equal(r.status, 0, `${mainFields}: ${r.stderr}`)
    }
    t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), ['src/entry.js', 'src/util.js', 'stasis.config.json', 'top.br'], `${mainFields}`)
    rmSync(join(tmp, 'stasis.code.br'))
  }
}))

cliTest('bundle takes a default-named bundle it does not write when extra names it', withTmp(async (t, tmp) => {
  for (const mainFields of [[], ['--mainFields=main']]) {
    seed(tmp, { resources: ['br'], extra: ['stasis.code.br'] })
    writeFileSync(join(tmp, 'stasis.code.br'), PNG)
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    const r = await runCli(stasisCli, ['bundle', ...mainFields, '--output=other.br', 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, `${mainFields}: ${r.stderr}`)
    t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'other.br'))), ['src/entry.js', 'src/util.js', 'stasis.code.br', 'stasis.config.json'], `${mainFields}`)
  }
}))

cliTest('bundle takes .nvmrc, .ruby-version and .bundle/config from extra with no `resources` entry', withTmp(async (t, tmp) => {
  seed(tmp, { extra: ['.nvmrc', '.ruby-version', '.bundle/config'] })
  const write = writer(tmp)
  write('.nvmrc', '24\n')
  write('.ruby-version', '3.3.5\n')
  write('.bundle/config', 'BUNDLE_PATH: "vendor/bundle"\n')
  const r = await runCli(stasisCli, ['bundle', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = decode(join(tmp, 'stasis.code.br'))
  for (const rel of ['.nvmrc', '.ruby-version', '.bundle/config']) t.assert.equal(bundle.formats.get(rel), 'resource', rel)
}))

cliTest('bundle validates extra against --resources where given, else the config\'s resources', withTmp(async (t, tmp) => {
  for (const mainFields of [[], ['--mainFields=main']]) {
    seed(tmp, { extra: ['assets/'] })
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    const r = await runCli(stasisCli, ['bundle', ...mainFields, '--resources=png,svg', 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, `${mainFields}: ${r.stderr}`)
    t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), ['assets/icon.svg', 'assets/logo.png', 'src/entry.js', 'src/util.js', 'stasis.config.json'], `${mainFields}`)

    // A flag narrower than the config's list is the one that holds.
    seed(tmp, { resources: ['png', 'svg'], extra: ['assets/'] })
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    const narrow = await runCli(stasisCli, ['bundle', ...mainFields, '--resources=png', 'src/entry.js'], tmp)
    t.assert.notEqual(narrow.status, 0, `${mainFields}`)
    t.assert.match(narrow.stderr, /extra: assets\/icon\.svg is neither a recognized source file nor a declared resource/, `${mainFields}`)
    rmSync(join(tmp, 'stasis.code.br'), { force: true })
  }
}))

cliTest('bundle --mainFields adds extra as `stasis add` adds files, into its lockfile too', withTmp(async (t, tmp) => {
  seed(tmp)
  const r = await runCli(stasisCli, ['bundle', '--mainFields=main', '--lockfile=stasis.lock.json', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const all = [...EXTRA_FILES, 'src/entry.js', 'src/util.js'].toSorted()
  const bundle = decode(join(tmp, 'stasis.code.br'))
  t.assert.deepStrictEqual(filesOf(bundle), all)
  t.assert.deepStrictEqual(filesOf(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))), all)
  // `add`'s format: the package's `type`.
  t.assert.equal(bundle.formats.get('scripts/tool.js'), 'module')
  t.assert.deepStrictEqual(bundle.reason, { bundle: ['src/entry.js', 'src/util.js'], extra: all.toSorted(sortPaths) })

  const load = await runCli(stasisCli, ['run', '--lock=frozen', '--bundle=load', 'src/entry.js'], tmp)
  t.assert.equal(load.status, 0, load.stderr)
}))

cliTest('bundle of a Bash entry takes extra into its own workspace bucket', withTmp(async (t, tmp) => {
  seed(tmp)
  // No package.json: the bundle names its workspace bucket itself, where `add` would say `workspace`.
  rmSync(join(tmp, 'package.json'))
  writeFileSync(join(tmp, 'run.sh'), '#!/bin/sh\necho ok\n')
  const r = await runCli(stasisCli, ['bundle', 'run.sh'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const bundle = decode(join(tmp, 'stasis.code.br'))
  const files = ['assets/icon.svg', 'assets/logo.png', 'run.sh', 'scripts/tool.js', 'src/entry.js', 'src/util.js', 'stasis.config.json']
  t.assert.deepStrictEqual(filesOf(bundle), files)
  t.assert.equal(bundle.modules.get('.').name, 'bash-bundle')
}))

// --- exclusions -------------------------------------------------------------

// An ios/ tree as a build leaves it: the sources beside CocoaPods' and Xcode's output and per-user
// state, none of which a sweep of `ios` should take (and none of which validates).
const seedIos = (tmp, extra) => {
  seed(tmp, { resources: ['png'], extra })
  const write = writer(tmp)
  write('ios/Podfile', "platform :ios, '15.0'\n")
  write('ios/.xcode.env', 'export NODE_BINARY=$(command -v node)\n')
  write('ios/App/AppDelegate.swift', 'import UIKit\n')
  write('ios/App/Images.xcassets/icon.png', PNG)
  write('ios/App.xcodeproj/project.pbxproj', '// !$*UTF8*$!\n{ archiveVersion = 1; }\n')
  write('ios/App.xcodeproj/xcuserdata/me.xcuserdatad/UserInterfaceState.xcuserstate', 'bplist00')
  write('ios/Pods/Manifest.lock', 'PODS:\n')
  write('ios/Pods/Target Support Files/Pods-App/Pods-App.debug.xcconfig', 'FOO = 1\n')
  write('ios/build/Build/Products/App.app/App', Buffer.from([0xff, 0xfe, 0x00]))
}
const IOS_FILES = ['ios/.xcode.env', 'ios/App.xcodeproj/project.pbxproj', 'ios/App/AppDelegate.swift', 'ios/App/Images.xcassets/icon.png', 'ios/Podfile']
// A file named under an excluded directory is out too (ios/Pods/Manifest.lock).
const IOS_EXTRA = ['ios', 'ios/.xcode.env', 'ios/Pods/Manifest.lock', '!ios/Pods', '!ios/build/', '!**/xcuserdata', '!ios/DerivedData']

cliTest('extra `!` entries take out what they match, a directory with everything under it', withTmp(async (t, tmp) => {
  // Without them, the sweep takes in what the build left, which doesn't validate.
  seedIos(tmp, ['ios', 'ios/.xcode.env'])
  const unexcluded = await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.notEqual(unexcluded.status, 0)
  t.assert.match(unexcluded.stderr, /extra: 4 files are neither recognized source files nor declared resources/)

  // `!ios/DerivedData` matches nothing, which is no error.
  seedIos(tmp, IOS_EXTRA)
  const r = await runCli(stasisCli, ['run', '--lock=add', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  const files = [...IOS_FILES, 'src/entry.js', 'src/util.js', 'stasis.config.json'].toSorted()
  t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), files)
  t.assert.deepStrictEqual(filesOf(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))), files)
}))

cliTest('extra `!` entries take out named and matched paths too, in any order', withTmp(async (t, tmp) => {
  // `assets/*` names assets/examples, swept as a named root (as `stasis add assets/*` would), unless taken out.
  seed(tmp, { resources: ['png', 'svg'], extra: ['!assets/logo.png', 'assets/*', 'scripts/tool.js', '!./scripts/tool.js', '!assets/README.md', '!assets/examples/'] })
  const r = await runCli(stasisCli, ['run', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), ['assets/icon.svg', 'src/entry.js', 'src/util.js', 'stasis.config.json'])
}))

cliTest('a directory extra excludes is never walked, by a sweep or a pattern\'s expansion', withTmp(async (t, tmp) => {
  // A name holding `\` is refused wherever a walk keeps it: the run passes only if ios/Pods is skipped whole.
  for (const ios of ['ios', 'ios/**/*']) {
    seedIos(tmp, [ios, ...IOS_EXTRA.slice(1)])
    writeFileSync(join(tmp, 'ios/Pods/odd\\name.m'), '')
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    const r = await runCli(stasisCli, ['run', '--bundle=add', 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, `${ios}: ${r.stderr}`)
    t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), [...IOS_FILES, 'src/entry.js', 'src/util.js', 'stasis.config.json'].toSorted(), ios)
    rmSync(join(tmp, 'stasis.code.br'))
  }
}))

cliTest('extra `!` entries take out what a sweep finds below the directory swept, by a pattern with braces too', withTmp(async (t, tmp) => {
  // Deeper than ios/ itself, which Node's glob holds its exclude to alone.
  seedIos(tmp, [...IOS_EXTRA, '!ios/*.xcodeproj/project.xcworkspace', '!ios/fastlane/*.{md,xml}'])
  const write = writer(tmp)
  write('ios/App.xcodeproj/project.xcworkspace/contents.xcworkspacedata', '<Workspace/>\n')
  write('ios/fastlane/Fastfile', 'lane :beta do\nend\n')
  write('ios/fastlane/report.xml', '<testsuites/>\n')
  const files = [...IOS_FILES, 'ios/fastlane/Fastfile', 'src/entry.js', 'src/util.js', 'stasis.config.json'].toSorted()
  const run = await runCli(stasisCli, ['run', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.equal(run.status, 0, run.stderr)
  t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), files)
  const bundle = await runCli(stasisCli, ['bundle', '--output=out.br', 'src/entry.js'], tmp)
  t.assert.equal(bundle.status, 0, bundle.stderr)
  t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'out.br'))), files)
}))

cliTest('a walk never refuses a name it passes by, only one it keeps', withTmp(async (t, tmp) => {
  // static/odd\name.txt neither matches `static/*.wav` nor is excluded: matching against the
  // exclusions must not trip on it.
  seed(tmp, { resources: ['wav'], extra: ['static/*.wav', '!static/skip.wav'] })
  mkdirSync(join(tmp, 'static'))
  writeFileSync(join(tmp, 'static', 'a.wav'), PNG)
  writeFileSync(join(tmp, 'static', 'skip.wav'), PNG)
  writeFileSync(join(tmp, 'static', 'odd\\name.txt'), '')
  const r = await runCli(stasisCli, ['run', '--bundle=add', 'src/entry.js'], tmp)
  t.assert.equal(r.status, 0, r.stderr)
  t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), ['src/entry.js', 'src/util.js', 'stasis.config.json', 'static/a.wav'])
}))

cliTest('bundle takes extra `!` entries as run does', withTmp(async (t, tmp) => {
  for (const mainFields of [[], ['--mainFields=main']]) {
    seedIos(tmp, IOS_EXTRA)
    // eslint-disable-next-line no-await-in-loop -- each in turn over the one tmp
    const r = await runCli(stasisCli, ['bundle', ...mainFields, '--lockfile=stasis.lock.json', 'src/entry.js'], tmp)
    t.assert.equal(r.status, 0, `${mainFields}: ${r.stderr}`)
    const files = [...IOS_FILES, 'src/entry.js', 'src/util.js', 'stasis.config.json'].toSorted()
    t.assert.deepStrictEqual(filesOf(decode(join(tmp, 'stasis.code.br'))), files, `${mainFields}`)
    t.assert.deepStrictEqual(filesOf(Lockfile.parse(readFileSync(join(tmp, 'stasis.lock.json'), 'utf8'))), files, `${mainFields}`)
  }
}))

cliTest('bundle refuses an invalid extra', withTmp(async (t, tmp) => {
  seed(tmp, { extra: ['../outside.js'] })
  const r = await runCli(stasisCli, ['bundle', 'src/entry.js'], tmp)
  t.assert.notEqual(r.status, 0)
  t.assert.match(r.stderr, /extra entry '\.\.\/outside\.js' must be a path or pattern within the project root/)
}))

// Every cliTest above: each spawns its own CLI processes in its own tmp, so CONCURRENCY of them overlap.
describe('stasis CLI (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  for (const args of cliTests) test(...args)
})
