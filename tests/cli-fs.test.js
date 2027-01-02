// End-to-end `stasis run --fs`: what a program reads through fs is captured into the bundle (bundle=add) and served from
// it (bundle=load). The cli-run-fs fixture's entry reads a text file (resource), a .json (code) and a binary blob
// (resource:base64), and lists a directory (directory): one of each format.
import { describe, test } from 'node:test'
import { cpSync, existsSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

import { fixturePath, readBundleJson, readJson, repoPath, writeTree } from './files.helper.js'
import { CONCURRENCY, runCli, runCoreCli } from './spawn.helper.js'
import { withCopy, withTmp } from './tmp.helper.js'

const fixture = fixturePath('cli-run-fs')
const withProject = (fn) => withCopy(fixture, fn)

const EXPECTED_STDOUT = [
  'message:hello from txt',
  'data:v',
  'blob:12:AAH//hBQTkdibG9i',
  'dir:blob.bin,data.json,message.txt',
  '',
].join('\n')

const EXPECTED_FORMATS = { 'src/assets': 'directory', 'src/assets/blob.bin': 'resource:base64', 'src/assets/data.json': 'json', 'src/assets/message.txt': 'resource' }

// `stasis run` of src/entry.js in `cwd`, with snapshot.br as its bundle and the paths `gone` removed from disk first.
// It is to exit 0, or not to where it `fails`.
const stasisRun = async (t, cwd, modes, { flags = ['--fs=sync'], gone = [], env, fails = false, cli = runCli } = {}) => {
  for (const path of gone) rmSync(join(cwd, path), { recursive: true })
  const args = [...modes, ...flags]
  const r = await cli(['run', ...args, `--bundle-file=${join(cwd, 'snapshot.br')}`, 'src/entry.js'], { cwd, env })
  if (fails) t.assert.notEqual(r.status, 0, args.join(' '))
  else t.assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`)
  return r
}
const capture = (t, cwd, options) => stasisRun(t, cwd, ['--lock=add', '--bundle=add'], options)
const load = (t, cwd, options) => stasisRun(t, cwd, ['--lock=frozen', '--bundle=load'], options)

const ASYNC = ['--fs=async']

const bundleOf = (cwd) => readBundleJson(join(cwd, 'snapshot.br'))
const lockOf = (cwd) => readJson(join(cwd, 'stasis.lock.json'))
const butEntry = (byPath) => Object.fromEntries(Object.entries(byPath).filter(([path]) => path !== 'src/entry.js'))
// What a bundle (or a lockfile) has beside the entry: a path -> its format, and -> its payload (or hash).
const captured = ({ formats, sources }) => ({ formats: butEntry(formats), files: butEntry(sources['.'].files) })

describe('stasis run --fs (spawned, concurrent)', { concurrency: CONCURRENCY }, () => {
  test('run --fs --bundle=add captures readFileSync/readdirSync with per-kind formats, and --bundle=load serves them with the files gone, under --fs alone', withProject(async (t, tmp) => {
    t.assert.equal((await capture(t, tmp)).stdout, EXPECTED_STDOUT)

    const bundle = bundleOf(tmp)
    t.assert.deepStrictEqual(captured(bundle), {
      formats: EXPECTED_FORMATS,
      files: {
        'src/assets': '["blob.bin","data.json","message.txt"]', // the sorted listing
        'src/assets/blob.bin': 'AAH//hBQTkdibG9i',
        'src/assets/data.json': '{ "k": "v" }\n',
        'src/assets/message.txt': 'hello from txt\n',
      },
    })
    // The lockfile attests each of them, the listing's JSON text included.
    const lock = lockOf(tmp)
    t.assert.deepStrictEqual(lock.formats, bundle.formats)
    t.assert.deepStrictEqual(Object.keys(lock.sources['.'].files), Object.keys(bundle.sources['.'].files))
    for (const [file, hash] of Object.entries(lock.sources['.'].files)) t.assert.match(hash, /^sha512-/, file)

    t.assert.equal((await load(t, tmp, { gone: ['src/assets'] })).stdout, EXPECTED_STDOUT)

    // Without --fs, the reads are the real fs's.
    t.assert.match((await load(t, tmp, { flags: [], fails: true })).stderr, /ENOENT/)
  }))

  test('stasis-core run --fs captures and serves the same way', withProject(async (t, tmp) => {
    t.assert.equal((await capture(t, tmp, { cli: runCoreCli })).stdout, EXPECTED_STDOUT)
    t.assert.equal(bundleOf(tmp).formats['src/assets'], 'directory')
    t.assert.equal((await load(t, tmp, { cli: runCoreCli, gone: ['src/assets'] })).stdout, EXPECTED_STDOUT)
  }))

  for (const [from, flags, config] of [
    ['the flags', ['--bundle-file=code.br', '--resources-bundle-file=resources.br']],
    ['stasis.config.json alone', [], { scope: 'full', resources: ['bin', 'txt'], bundleFile: 'code.br', resourcesBundleFile: 'resources.br' }],
  ]) {
    test(`run --fs splits resources into a separate bundle (and load round-trips), the two named by ${from}`, withProject(async (t, tmp) => {
      writeTree(tmp, { 'stasis.config.json': config })
      const run = (...modes) => runCli(['run', ...modes, ...flags, '--fs=sync', 'src/entry.js'], { cwd: tmp })

      const save = await run('--lock=add', '--bundle=add')
      t.assert.equal(save.status, 0, `save stderr: ${save.stderr}`)
      t.assert.equal(save.stdout, EXPECTED_STDOUT)

      const code = readBundleJson(join(tmp, 'code.br'))
      const resources = readBundleJson(join(tmp, 'resources.br'))
      t.assert.deepStrictEqual(Object.keys(code.sources['.'].files).toSorted(), ['src/assets/data.json', 'src/entry.js'])
      t.assert.deepStrictEqual(Object.keys(resources.sources['.'].files).toSorted(), ['src/assets', 'src/assets/blob.bin', 'src/assets/message.txt'])
      // Each half has the formats of its own files.
      t.assert.deepStrictEqual(code.formats, { 'src/assets/data.json': 'json', 'src/entry.js': 'module' })
      t.assert.deepStrictEqual(resources.formats, { 'src/assets': 'directory', 'src/assets/blob.bin': 'resource:base64', 'src/assets/message.txt': 'resource' })
      t.assert.equal((resources.entries ?? []).length, 0, 'resources half carries no entries')

      rmSync(join(tmp, 'src'), { recursive: true })
      const replay = await run('--lock=frozen', '--bundle=load')
      t.assert.equal(replay.status, 0, `load stderr: ${replay.stderr}`)
      t.assert.equal(replay.stdout, EXPECTED_STDOUT)
    }))
  }

  test('run --fs only captures the single-argument readdirSync, lstatSync and statSync (options pass through)', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/opt.dat': 'O',
      'src/entry.js': `
        import { lstatSync, readdirSync, statSync } from 'node:fs'
        console.log('count:' + readdirSync('src/assets', { withFileTypes: true }).length)
        console.log('big:' + typeof lstatSync('src/opt.dat', { bigint: true }).size)
        console.log('quiet:' + statSync('src/nope.dat', { throwIfNoEntry: false }))
      `,
    })
    t.assert.equal((await capture(t, tmp)).stdout, 'count:3\nbig:bigint\nquiet:undefined\n')
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: {}, files: {} })
  }))

  test('run --fs honors readFileSync encoding (string + object form) identically on capture and serve', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/entry.js': `
        import { readFileSync } from 'node:fs'
        console.log('obj:' + readFileSync('src/assets/message.txt', { encoding: 'utf8' }).trim())
        console.log('hex:' + readFileSync('src/assets/blob.bin', 'hex'))
        const buf = readFileSync('src/assets/blob.bin')
        console.log('buf:' + Buffer.isBuffer(buf) + ':' + buf.length)
        // No encoding of readFileSync's: it throws, as the real fs does, rather than return the Buffer.
        let code = 'none'
        try { readFileSync('src/assets/message.txt', 'buffer') } catch (e) { code = e.code }
        console.log('buffer-throws:' + code)
      `,
    })
    const expected = 'obj:hello from txt\nhex:0001fffe10504e47626c6f62\nbuf:true:12\nbuffer-throws:ERR_UNKNOWN_ENCODING\n'
    t.assert.equal((await capture(t, tmp)).stdout, expected)
    t.assert.equal((await load(t, tmp, { gone: ['src/assets'] })).stdout, expected)
  }))

  test('run --fs on a CommonJS program: a required module stays code, explicit reads are captured', withProject(async (t, tmp) => {
    // Node reads CommonJS sources through the public fs.readFileSync the hook patches: the loader records them, as code,
    // and the hook must not take them for the program's own reads.
    writeTree(tmp, {
      'package.json': { name: 'stasis-cli-run-fs', version: '0.0.0', private: true },
      'src/dep.cjs': 'module.exports = (n) => `hi ${n}`\n',
      'src/data.txt': 'DATA\n',
      'src/entry.js': `
        const { readFileSync, readdirSync } = require('node:fs')
        const greet = require('./dep.cjs')
        console.log([greet('x'), readFileSync('src/data.txt', 'utf8').trim(), readdirSync('src').sort().join(',')].join(':'))
      `,
    })
    const expected = 'hi x:DATA:assets,data.txt,dep.cjs,entry.js\n'
    t.assert.equal((await capture(t, tmp)).stdout, expected)
    const { formats, files } = captured(bundleOf(tmp))
    t.assert.deepStrictEqual(formats, { src: 'directory', 'src/data.txt': 'resource', 'src/dep.cjs': 'commonjs' })
    t.assert.equal(files['src/data.txt'], 'DATA\n')
    t.assert.equal((await load(t, tmp, { gone: ['src/data.txt'] })).stdout, expected)
  }))

  for (const [requirement, args, message] of [
    ['an active bundle mode', ['--fs=sync'], /--fs requires --bundle=\(add\|replace\|load\)/],
    ['the mode argument', ['--bundle=add', '--fs'], /Option '--fs <value>' argument missing/],
    ['the mode argument to be sync or async', ['--bundle=add', '--fs=nope'], /--fs must be 'sync' or 'async'/],
  ]) {
    test(`run --fs requires ${requirement}`, async (t) => {
      const r = await runCli(['run', '--lock=add', ...args, 'src/entry.js'], { cwd: fixture })
      t.assert.equal(r.status, 1)
      t.assert.match(r.stderr, message)
    })
  }

  const DAT_READER = {
    'src/thing.dat': 'PAYLOAD',
    'src/entry.js': `
      import { readFileSync } from 'node:fs'
      console.log('dat:' + readFileSync(new URL('./thing.dat', import.meta.url), 'utf8'))
    `,
  }

  test('run --fs taints the run (writes nothing) on a read of an undeclared extension', withProject(async (t, tmp) => {
    // .dat is neither code nor in the fixture's resources allowlist: the program still runs, but its capture is aborted
    // with a warning, and the run fails, rather than widen what is attested.
    writeTree(tmp, DAT_READER)
    const { status, stdout, stderr } = await capture(t, tmp, { fails: true })
    t.assert.equal(status, 1)
    t.assert.equal(stdout, 'dat:PAYLOAD\n')
    t.assert.match(stderr, /--fs: capture aborted/)
    t.assert.match(stderr, /neither code nor a declared resource/)
    t.assert.ok(!existsSync(join(tmp, 'snapshot.br')), 'an undeclared read writes no bundle')
  }))

  for (const [title, end, expected] of [
    ['fails a run that calls process.exit(0)', 'process.exit(0)', 1],
    ["keeps the program's own failing exit code", 'process.exit(3)', 3],
    ['fails a run whose exit handler resets the exit code', "process.on('exit', () => { process.exitCode = 0 })", 1],
    ['fails a run that exits by process.exit(0), its exit handler resetting the exit code', "process.on('exit', () => { process.exitCode = 0 })\nprocess.exit(0)", 1],
    ['fails a run whose exit handler calls process.exit(0)', "process.on('exit', () => process.exit(0))", 1],
    ['fails a run whose exit handler throws, after another resets the exit code', "process.on('exit', () => { process.exitCode = 0 })\nprocess.on('exit', () => { throw new Error('late') })", 1],
    ['fails a run that resets the exit code after its exit handlers, as signal-exit can', "const { emit } = process\nprocess.emit = (...args) => { emit.apply(process, args); process.exitCode = 0 }", 1],
    ['keeps the failing exit code an exit handler sets', "process.on('exit', () => { process.exitCode = 3 })", 3],
  ]) {
    test(`run --fs: an aborted capture ${title}`, withProject(async (t, tmp) => {
      writeTree(tmp, { ...DAT_READER, 'src/entry.js': `${DAT_READER['src/entry.js']}\n${end}\n` })
      const { status, stderr } = await capture(t, tmp, { fails: true })
      t.assert.equal(status, expected)
      t.assert.equal(stderr.match(/capture aborted/g)?.length, 1)
    }))
  }

  // thing.dat, which the capture must refuse, is read by reader.js, in a process or a thread that isn't the root's.
  const READER = { 'src/thing.dat': DAT_READER['src/thing.dat'], 'src/reader.js': DAT_READER['src/entry.js'] }
  const WORKER = `
    import { Worker } from 'node:worker_threads'
    const child = new Worker(new URL('./reader.js', import.meta.url))
  `
  const FORK = `
    import { fork } from 'node:child_process'
    const child = fork(new URL('./reader.js', import.meta.url))
  `
  const FORWARDED = ['--fs=sync', '--child-process']
  const wrote = (cwd) => ['snapshot.br', 'stasis.lock.json'].filter((name) => existsSync(join(cwd, name)))
  const BOTH = ['snapshot.br', 'stasis.lock.json']

  for (const [where, entry] of [['a worker', WORKER], ['a forked child', FORK]]) {
    test(`run --fs --child-process: a read refused in ${where} aborts the capture and fails the run`, withProject(async (t, tmp) => {
      writeTree(tmp, { ...READER, 'src/entry.js': entry })
      const { status, stdout, stderr } = await capture(t, tmp, { flags: FORWARDED, fails: true })
      t.assert.equal(status, 1)
      t.assert.equal(stdout, 'dat:PAYLOAD\n')
      t.assert.deepStrictEqual(wrote(tmp), [])
      t.assert.match(stderr, /--fs: capture aborted, no bundle\/lockfile will be written/)
      t.assert.match(stderr, /will be written -- in a child process or worker: addFsFile: .*thing\.dat/)
    }))

    test(`run --fs: without --child-process, a read refused in ${where} is said not to be recorded, and the run passes`, withProject(async (t, tmp) => {
      writeTree(tmp, { ...READER, 'src/entry.js': entry })
      const { stdout, stderr } = await capture(t, tmp)
      t.assert.equal(stdout, 'dat:PAYLOAD\n')
      t.assert.deepStrictEqual(wrote(tmp), BOTH)
      t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: {}, files: {} })
      t.assert.match(stderr, /--fs: not recorded, .* without --child-process -- addFsFile: .*thing\.dat/)
      t.assert.doesNotMatch(stderr, /capture aborted/)
    }))
  }

  for (const [title, entry] of [
    // Neither runs an exit handler of its own.
    ['a worker then terminated', `${WORKER}\nchild.on('message', () => child.terminate())`],
    ['a child then killed', `${FORK}\nchild.on('message', () => child.kill('SIGKILL'))`],
  ]) {
    test(`run --fs --child-process: a read refused in ${title} still fails the run`, withProject(async (t, tmp) => {
      const tell = `
        import { parentPort } from 'node:worker_threads'
        if (parentPort) parentPort.postMessage('read')
        else process.send('read')
        setInterval(() => {}, 1000)
      `
      writeTree(tmp, { ...READER, 'src/reader.js': `${READER['src/reader.js']}\n${tell}`, 'src/entry.js': entry })
      t.assert.equal((await capture(t, tmp, { flags: FORWARDED, fails: true })).status, 1)
      t.assert.deepStrictEqual(wrote(tmp), [])
    }))
  }

  test("run --fs --child-process: a read refused in a child of another project is not the run's", withTmp(async (t, tmp) => {
    const [app, other] = [join(tmp, 'app'), join(tmp, 'other')]
    cpSync(fixture, app, { recursive: true })
    writeTree(other, { ...READER, 'package.json': { name: 'other', version: '0.0.0', type: 'module' } })
    writeTree(app, { 'src/entry.js': "import { fork } from 'node:child_process'\nfork(new URL('../../other/src/reader.js', import.meta.url))\n" })
    const { stdout } = await capture(t, app, { flags: FORWARDED })
    t.assert.equal(stdout, 'dat:PAYLOAD\n')
    t.assert.deepStrictEqual(wrote(app), BOTH)
  }))

  const LATE = {
    'a read': "import { readFileSync } from 'node:fs'\nprocess.on('exit', () => { readFileSync('src/thing.dat') })",
    'an import the program catches': "import { createRequire } from 'node:module'\nconst require = createRequire(import.meta.url)\nprocess.on('exit', () => { try { require('./late.cjs') } catch {} })",
  }
  for (const [what, entry] of Object.entries(LATE)) {
    for (const [flags, code, expected] of [[['--fs=sync'], 0, 1], [FORWARDED, 0, 1], [['--fs=sync'], 3, 3]]) {
      test(`run ${flags.join(' ')}: ${what} refused in an exit handler, once the artifacts are written, fails a run exiting ${code}`, withProject(async (t, tmp) => {
        writeTree(tmp, { 'src/thing.dat': 'PAYLOAD', 'src/late.cjs': 'module.exports = 1\n', 'src/entry.js': `${entry}\nprocess.exitCode = ${code}\n` })
        const { status, stderr } = await capture(t, tmp, { flags, fails: true })
        t.assert.equal(status, expected)
        t.assert.deepStrictEqual(wrote(tmp), BOTH)
        t.assert.deepStrictEqual(captured(bundleOf(tmp)).files, {})
        t.assert.match(stderr, /capture aborted after the bundle\/lockfile was written, which is incomplete -- .*(?:thing\.dat|late\.cjs)/)
        t.assert.doesNotMatch(stderr, /will be written/)
      }))
    }
  }

  test('run --fs --mock: an aborted capture fails a run left on an unsettled await, which --mock exits 0', withProject(async (t, tmp) => {
    writeTree(tmp, { ...DAT_READER, 'stasis.config.json': { scope: 'full' }, 'src/entry.js': `${DAT_READER['src/entry.js']}\nawait new Promise(() => {})\n` })
    t.assert.equal((await capture(t, tmp, { flags: ['--fs=sync', '--mock'], fails: true })).status, 1)
    t.assert.equal((await capture(t, tmp, { flags: ['--fs=sync', '--mock', '--resources=dat'] })).stdout, 'dat:PAYLOAD\n')
  }))

  test('run --fs --resources declares an extra extension so its read is captured', withProject(async (t, tmp) => {
    writeTree(tmp, { ...DAT_READER, 'stasis.config.json': { scope: 'full' } }) // the flag is the sole allowlist
    t.assert.equal((await capture(t, tmp, { flags: ['--fs=sync', '--resources=dat'] })).stdout, 'dat:PAYLOAD\n')
    t.assert.equal(bundleOf(tmp).formats['src/thing.dat'], 'resource')
  }))

  test('run --fs reading a BINARY plist captures it as base64 when declared, and never fails the read', withProject(async (t, tmp) => {
    // A .plist is 'xml' code, stored as UTF-8; a binary one (bplist00) is a resource, which the allowlist gates.
    const bplist = Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0xff, 0xfe, 0x00])])
    writeTree(tmp, {
      'stasis.config.json': { scope: 'full' },
      'src/Binary.plist': bplist,
      'src/entry.js': `
        import { readFileSync } from 'node:fs'
        console.log('plist:' + readFileSync('src/Binary.plist').length)
      `,
    })
    const { stdout, stderr } = await capture(t, tmp, { flags: ['--fs=sync', '--resources=plist'] })
    t.assert.equal(stdout, `plist:${bplist.length}\n`)
    t.assert.doesNotMatch(stderr, /capture aborted|not UTF-8/u, 'reading a binary plist must not fail the capture')
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: { 'src/Binary.plist': 'resource:base64' }, files: { 'src/Binary.plist': bplist.toString('base64') } })
  }))

  test('run --fs=async round-trips a readdir of the project root through bundle=load', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/entry.js': `
        import { readdir } from 'node:fs/promises'
        console.log('root:' + (await readdir(process.cwd())).includes('package.json'))
      `,
    })
    t.assert.equal((await capture(t, tmp, { flags: ASYNC })).stdout, 'root:true\n')
    // The listing's key is '.', which its hash, at '' in the '.' bucket, is looked up by at load.
    const lock = lockOf(tmp)
    t.assert.equal(bundleOf(tmp).formats['.'], 'directory')
    t.assert.equal(lock.formats['.'], 'directory')
    t.assert.match(lock.sources['.'].files[''], /^sha512-/)
    t.assert.equal((await load(t, tmp, { flags: ASYNC })).stdout, 'root:true\n')
  }))

  test('run --fs excludes stasis\'s own bundle/lockfile from a project-root readdir capture (replace then add)', withProject(async (t, tmp) => {
    // Written by the first run at their default paths, in the root, they are in the second's listing of it alone: were
    // they recorded, the two listings would conflict, and the second capture be aborted.
    writeTree(tmp, {
      'src/entry.js': `
        import { readdirSync } from 'node:fs'
        console.log('root:' + readdirSync(process.cwd()).includes('package.json'))
      `,
    })
    const rootListing = async (mode) => {
      const r = await runCli(['run', `--lock=${mode}`, `--bundle=${mode}`, '--fs=sync', 'src/entry.js'], { cwd: tmp })
      t.assert.equal(r.status, 0, `${mode} stderr: ${r.stderr}`)
      t.assert.equal(r.stdout, 'root:true\n')
      t.assert.doesNotMatch(r.stderr, /capture aborted/, mode)
      t.assert.ok(existsSync(join(tmp, 'stasis.lock.json')), mode)
      const bundle = readBundleJson(join(tmp, 'stasis.code.br'))
      t.assert.equal(bundle.formats['.'], 'directory')
      return bundle.sources['.'].files['']
    }
    const listing = await rootListing('replace')
    t.assert.doesNotMatch(listing, /stasis\.(?:code\.br|lock\.json)/, 'root listing must exclude stasis artifacts')
    t.assert.equal(await rootListing('add'), listing)
  }))

  test('run --fs handles a type-less .js that is both imported and readFileSync-read', withProject(async (t, tmp) => {
    // The loader records it as 'module', by its syntax; the read gives no format, which could but conflict with that.
    writeTree(tmp, {
      'package.json': { name: 'stasis-cli-run-fs', version: '0.0.0', private: true },
      'src/lib.js': 'export const greeting = "hi"\n',
      'src/entry.js': `
        import { greeting } from './lib.js'
        import { readFileSync } from 'node:fs'
        console.log(greeting + ':' + readFileSync(new URL('./lib.js', import.meta.url), 'utf8').length)
      `,
    })
    t.assert.equal((await capture(t, tmp)).stdout, 'hi:29\n')
    t.assert.equal(bundleOf(tmp).formats['src/lib.js'], 'module')
  }))

  test('run --fs does NOT attest a listing or a stat through a symlink that escapes the project root, nor a symlink itself', withTmp(async (t, tmp) => {
    // The program still sees them as they are on disk. A symlink is a kind no stat record models.
    const app = join(tmp, 'app')
    cpSync(fixture, app, { recursive: true })
    writeTree(tmp, {
      'outside/secret.env': 'TOKEN=1',
      'app/src/real.txt': 'R',
      'app/src/entry.js': `
        import { lstatSync, readdirSync, statSync } from 'node:fs'
        console.log('listed:' + readdirSync('src/listed').join(','))
        console.log('statted:' + statSync('src/statted').isDirectory())
        console.log('link:' + lstatSync('src/link.txt').isSymbolicLink())
      `,
    })
    symlinkSync(join(tmp, 'outside'), join(app, 'src', 'listed'))
    symlinkSync(join(tmp, 'outside'), join(app, 'src', 'statted'))
    symlinkSync(join(app, 'src', 'real.txt'), join(app, 'src', 'link.txt'))
    const { stdout, stderr } = await capture(t, app)
    t.assert.equal(stdout, 'listed:secret.env\nstatted:true\nlink:true\n')
    t.assert.doesNotMatch(stderr, /capture aborted/)
    t.assert.deepStrictEqual(captured(bundleOf(app)), { formats: {}, files: {} })
  }))

  test('run --fs warns (not silently) when a capture is aborted by a mid-run byte conflict', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/data.txt': 'A',
      'src/entry.js': `
        import { readFileSync, writeFileSync } from 'node:fs'
        readFileSync('src/data.txt'); writeFileSync('src/data.txt', 'B'); readFileSync('src/data.txt')
        console.log('done')
      `,
    })
    const { status, stdout, stderr } = await capture(t, tmp, { fails: true })
    t.assert.equal(status, 1)
    t.assert.equal(stdout, 'done\n')
    t.assert.match(stderr, /--fs: capture aborted/)
    t.assert.ok(!existsSync(join(tmp, 'snapshot.br')), 'a tainted capture writes no bundle')
  }))

  test('run --fs serves lstatSync() and statSync() of recorded paths gone from disk, and passes others through', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/data/a.txt': 'A',
      'src/entry.js': `
        import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
        readdirSync('src/data'); readFileSync('src/data/a.txt') // records both
        const S_IFMT = 0o170000
        for (const stat of [lstatSync, statSync]) {
          const file = stat('src/data/a.txt')
          const dir = stat('src/data')
          console.log('file:' + file.isFile() + ':' + file.isDirectory())
          console.log('dir:' + dir.isDirectory())
          // Synthetic: read by a wrapper (graceful-fs takes uid and gid), they must not raise the absent file's ENOENT.
          console.log('fields:' + [file.uid, file.gid, file.size, file.mtime.getTime()].join(':'))
          // For code that tells a file from a directory by the mode rather than is*().
          console.log('mode:' + ((file.mode & S_IFMT) === 0o100000) + ':' + ((dir.mode & S_IFMT) === 0o040000))
          // No thenable, which would forward \`then\` to the absent file and reject.
          console.log('awaited:' + (await stat('src/data/a.txt')).isFile())
          try { stat('src/data/missing') } catch (e) { console.log('miss:' + e.code) }
        }
      `,
    })
    await capture(t, tmp)
    const each = 'file:true:false\ndir:true\nfields:0:0:0:0\nmode:true:true\nawaited:true\nmiss:ENOENT\n'
    t.assert.equal((await load(t, tmp, { gone: ['src/data'] })).stdout, each.repeat(2))
  }))

  test('run --fs=async: the sync stats and async reads of the real graceful-fs survive bundle=load', withProject(async (t, tmp) => {
    // It wraps the stats, reading uid/gid off them, and passes readdir a null for no options, as enhanced-resolve uses
    // it. Copied into the project: a symlink out of it would be refused.
    const pnpmDir = repoPath('node_modules', '.pnpm')
    const hit = existsSync(pnpmDir) && readdirSync(pnpmDir).find((d) => d.startsWith('graceful-fs@'))
    const gracefulFs = hit && join(pnpmDir, hit, 'node_modules', 'graceful-fs')
    if (!gracefulFs || !existsSync(join(gracefulFs, 'package.json'))) return t.skip('graceful-fs not installed')
    cpSync(gracefulFs, join(tmp, 'node_modules', 'graceful-fs'), { recursive: true })

    writeTree(tmp, {
      'src/data/a.json': '{"k":1}',
      'src/data/b.txt': 'b',
      'src/entry.js': `
        import gfs from 'graceful-fs'
        const viaCallback = (fn, ...args) => new Promise((resolve, reject) => fn(...args, (err, res) => (err ? reject(err) : resolve(res))))
        const dir = 'src/data'
        const file = 'src/data/a.json'
        console.log('readFile:' + JSON.parse(await viaCallback(gfs.readFile, file)).k)
        console.log('stat:' + (await viaCallback(gfs.stat, file)).isFile())
        console.log('readdir:' + (await viaCallback(gfs.readdir, dir)).slice().sort().join(','))
        console.log('statSync:' + gfs.statSync(file).isFile() + ':' + gfs.statSync(dir).isDirectory())
        console.log('lstatSync:' + gfs.lstatSync(file).isFile())
      `,
    })
    await capture(t, tmp, { flags: ASYNC })
    t.assert.equal((await load(t, tmp, { flags: ASYNC, gone: ['src/data'] })).stdout, 'readFile:1\nstat:true\nreaddir:a.json,b.txt\nstatSync:true:true\nlstatSync:true\n')
  }))

  test('run --fs: statSync/lstatSync report implied ancestor directories of bundled files', withProject(async (t, tmp) => {
    // node_modules/dep/index.js, recorded, proves node_modules and node_modules/dep directories, never listed or stat'd.
    writeTree(tmp, {
      'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', main: 'index.js' },
      'node_modules/dep/index.js': "module.exports = 'DEP'\n",
      'src/entry.js': `
        import dep from 'dep'
        import { lstatSync, statSync } from 'node:fs'
        console.log('dep:' + dep)
        console.log('stat-nm:' + statSync('node_modules').isDirectory())
        console.log('stat-dep:' + statSync('node_modules/dep').isDirectory())
        console.log('lstat-nm:' + lstatSync('node_modules').isDirectory())
        try { statSync('nope') } catch (e) { console.log('miss:' + e.code) }
      `,
    })
    await capture(t, tmp)
    t.assert.equal((await load(t, tmp, { gone: ['node_modules'] })).stdout, 'dep:DEP\nstat-nm:true\nstat-dep:true\nlstat-nm:true\nmiss:ENOENT\n')
  }))

  test('run --fs=async captures and serves the async readers, callback and fs/promises', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/d/x.txt': 'x',
      'src/d/y.txt': 'y',
      'src/entry.js': `
        import { lstat, readFile, readdir, stat } from 'node:fs'
        import * as promises from 'node:fs/promises'
        const viaCallback = (fn, ...args) => new Promise((resolve, reject) => fn(...args, (err, res) => (err ? reject(err) : resolve(res))))
        const file = 'src/assets/message.txt'
        console.log('cb:' + (await viaCallback(readFile, file, 'utf8')).trim())
        console.log('p:' + (await promises.readFile(file, 'utf8')).trim())
        console.log('p-dir:' + (await promises.readdir('src/assets')).sort().join(','))
        // graceful-fs's form of a readdir with no options, which must count as one.
        console.log('cb-dir:' + (await viaCallback(readdir, 'src/d', null)).slice().sort().join(','))
        console.log('p-stat:' + (await promises.stat(file)).isFile())
        console.log('cb-stat:' + (await viaCallback(stat, file)).isFile())
        console.log('cb-lstat-dir:' + (await viaCallback(lstat, 'src/assets')).isDirectory())
        // An error for the callback, not one to crash the process.
        console.log('bad-enc:' + (await viaCallback(readFile, file, 'buffer').catch((err) => err.code)))
      `,
    })
    const expected = [
      'cb:hello from txt',
      'p:hello from txt',
      'p-dir:blob.bin,data.json,message.txt',
      'cb-dir:x.txt,y.txt',
      'p-stat:true',
      'cb-stat:true',
      'cb-lstat-dir:true',
      'bad-enc:ERR_UNKNOWN_ENCODING',
      '',
    ].join('\n')
    t.assert.equal((await capture(t, tmp, { flags: ASYNC })).stdout, expected)
    t.assert.equal((await load(t, tmp, { flags: ASYNC, gone: ['src/assets', 'src/d'] })).stdout, expected)
  }))

  test('run --fs=sync does not patch the async readers (only --fs=async does)', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/entry.js': `
        import { readFile } from 'node:fs/promises'
        console.log((await readFile('src/assets/message.txt', 'utf8')).trim())
      `,
    })
    await capture(t, tmp)
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: {}, files: {} })
    t.assert.match((await load(t, tmp, { gone: ['src/assets'], fails: true })).stderr, /ENOENT/)
  }))

  // --- `*.map` is skipped ---
  // A program (@babel/core's normalizeFile) reads the `.js.map` beside a file it transforms, for an input source map
  // that doesn't change what it emits. So to --fs an in-root `*.map` is non-existent, in capture and load alike: never
  // recorded, never aborting a capture. Unless `map` is in the resources allowlist.

  test('run --fs treats a *.map as NON-EXISTENT, in capture and in load, and captures what is read beside it', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/note.txt': 'NOTE\n',
      'src/mod.js.map': '{"version":3,"sources":["mod.ts"]}\n',
      'src/entry.js': `
        import { lstatSync, readFileSync, statSync } from 'node:fs'
        const answer = (fn, ...args) => { try { return 'ok:' + fn('src/mod.js.map', ...args) } catch (e) { return e.code } }
        console.log('read:' + answer(readFileSync, 'utf8') + ' stat:' + answer(statSync) + ' lstat:' + answer(lstatSync))
        console.log('txt:' + readFileSync('src/note.txt', 'utf8').trim())
      `,
    })
    const expected = 'read:ENOENT stat:ENOENT lstat:ENOENT\ntxt:NOTE\n'
    const { stdout, stderr } = await capture(t, tmp)
    t.assert.equal(stdout, expected)
    t.assert.doesNotMatch(stderr, /capture aborted/, 'a *.map read must not taint the capture')
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: { 'src/note.txt': 'resource' }, files: { 'src/note.txt': 'NOTE\n' } })

    t.assert.ok(existsSync(join(tmp, 'src', 'mod.js.map')), 'precondition: the map is on disk (so the ENOENT is synthetic)')
    t.assert.equal((await load(t, tmp)).stdout, expected, 'no fallback to the map on disk')
  }))

  test('run --fs --resources=map opts source maps back in: captured, and served on load with the flag or without', withProject(async (t, tmp) => {
    const map = '{"version":3}\n'
    writeTree(tmp, {
      'stasis.config.json': { scope: 'full' },
      'src/sync.js.map': map,
      'src/async.js.map': map,
      'src/entry.js': `
        import { readFileSync } from 'node:fs'
        import { readFile } from 'node:fs/promises'
        console.log('sync:' + readFileSync('src/sync.js.map', 'utf8').trim())
        console.log('async:' + (await readFile('src/async.js.map', 'utf8')).trim())
      `,
    })
    const expected = 'sync:{"version":3}\nasync:{"version":3}\n'
    t.assert.equal((await capture(t, tmp, { flags: ['--fs=async', '--resources=map'] })).stdout, expected)
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), {
      formats: { 'src/async.js.map': 'resource', 'src/sync.js.map': 'resource' },
      files: { 'src/async.js.map': map, 'src/sync.js.map': map },
    })
    t.assert.equal((await load(t, tmp, { flags: ['--fs=async', '--resources=map'], gone: ['src/sync.js.map', 'src/async.js.map'] })).stdout, expected)
    // By its being in the bundle, as any resource is: the skip must not shadow a recorded map.
    t.assert.equal((await load(t, tmp, { flags: ASYNC })).stdout, expected)
  }))

  // --- The probes a tool makes before it reads ---
  // @babel/core guards its config with existsSync(babel.config.js), and takes its realpath, before it require()s it:
  // unless these too are served, a file of the bundle's that is not on disk is silently skipped.

  test('run --fs=async --bundle=load serves existsSync/accessSync/realpathSync for recorded files absent from disk, read or imported', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/cfg.json': '{ "k": "v" }\n',
      'src/sib.js': 'export const k = "v"\n', // how a babel.config.js lands in the bundle
      'src/entry.js': `
        import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs'
        import { access, realpath } from 'node:fs/promises'
        import { basename } from 'node:path'
        import { k } from './sib.js'
        console.log('data:' + JSON.parse(readFileSync('src/cfg.json', 'utf8')).k + ' k:' + k)
        console.log('missing:' + existsSync('src/nope.json'))
        const answer = async (fn) => { try { return await fn() } catch (e) { return e.code } }
        for (const path of ['src/cfg.json', 'src/sib.js']) {
          console.log([
            'exists:' + existsSync(path),
            'access:' + await answer(() => accessSync(path, constants.R_OK) ?? 'ok'),
            'realpath:' + await answer(() => basename(realpathSync(path))),
            'accessP:' + await answer(async () => await access(path) ?? 'ok'),
            'realpathP:' + await answer(async () => basename(await realpath(path))),
          ].join(' '))
        }
      `,
    })
    const expected = [
      'data:v k:v',
      'missing:false',
      'exists:true access:ok realpath:cfg.json accessP:ok realpathP:cfg.json',
      'exists:true access:ok realpath:sib.js accessP:ok realpathP:sib.js',
      '',
    ].join('\n')
    t.assert.equal((await capture(t, tmp, { flags: ASYNC })).stdout, expected)
    t.assert.equal((await load(t, tmp, { flags: ASYNC, gone: ['src/cfg.json', 'src/sib.js'] })).stdout, expected)
  }))

  test('run --fs=async --bundle=load serves accessSync READ-ONLY (F_OK/R_OK ok, W_OK/X_OK deny)', withProject(async (t, tmp) => {
    // Any mode but a read's is left to the real fs, which has no such file, or no such mode.
    writeTree(tmp, {
      'src/cfg.json': '{ "k": "v" }\n',
      'src/entry.js': `
        import { accessSync, constants, readFileSync } from 'node:fs'
        readFileSync('src/cfg.json') // captures it
        const probe = (mode) => { try { accessSync('src/cfg.json', mode); return 'ok' } catch (e) { return e.code } }
        console.log(['r:' + probe(constants.R_OK), 'w:' + probe(constants.W_OK), 'x:' + probe(constants.X_OK), 'o:' + probe(8)].join('\\n'))
      `,
    })
    await capture(t, tmp, { flags: ASYNC })
    t.assert.equal((await load(t, tmp, { flags: ASYNC, gone: ['src/cfg.json'] })).stdout, 'r:ok\nw:ENOENT\nx:ENOENT\no:ERR_OUT_OF_RANGE\n')
  }))

  // --- The env family is skipped ---
  // A program reads its own `.env`, but a capture must never bake a secret into an artifact: to --fs `.env`, `.env.*` and
  // any `*.env` are non-existent, in capture and load alike, and (unlike `*.map`) with no opt-in but `stasis add`.

  test('run --fs skips the whole env family, as NON-EXISTENT: `.env` basename AND any `*.env`-extension file', withProject(async (t, tmp) => {
    // Whatever the stem: `web.env` (Docker Compose's env_file) and `.abc.env` hold secrets as `.env` does.
    writeTree(tmp, {
      '.env': 'SECRET=1\n',
      'src/config.env': 'API_URL=https://x\n',
      'src/.abc.env': 'TOKEN=abc\n',
      'src/entry.js': `
        import { readFileSync } from 'node:fs'
        const probe = (path) => { try { return 'read:' + readFileSync(path, 'utf8') } catch (e) { return e.code } }
        console.log('dot:' + probe('.env') + ' cfg:' + probe('src/config.env') + ' abc:' + probe('src/.abc.env'))
      `,
    })
    const { stdout, stderr } = await capture(t, tmp)
    t.assert.equal(stdout, 'dot:ENOENT cfg:ENOENT abc:ENOENT\n')
    t.assert.doesNotMatch(stderr, /capture aborted/, 'a .env read must not taint the capture')
    t.assert.ok(existsSync(join(tmp, '.env')), 'precondition: the .env is on disk (so the ENOENT is synthetic)')
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: {}, files: {} })
  }))

  test('run --fs=async treats a *.map and a .env.local read as non-existent too (capture + hermetic load)', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/mod.js.map': '{"version":3}\n',
      '.env.local': 'TOKEN=xyz\n',
      'src/entry.js': `
        import { readFile } from 'node:fs/promises'
        const probe = (path) => readFile(path, 'utf8').then((text) => 'bytes:' + text, (e) => e.code)
        console.log('map:' + await probe('src/mod.js.map') + ' env:' + await probe('.env.local'))
      `,
    })
    t.assert.equal((await capture(t, tmp, { flags: ASYNC })).stdout, 'map:ENOENT env:ENOENT\n')
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: {}, files: {} })
    // Both are on disk still.
    t.assert.equal((await load(t, tmp, { flags: ASYNC })).stdout, 'map:ENOENT env:ENOENT\n')
  }))

  test('run --fs reports a .env absent from every stat form, options included (capture and load)', withProject(async (t, tmp) => {
    // An options argument (`bigint`, `throwIfNoEntry`) only stops a stat being served or captured: the secret
    // still answers as a missing file does, which Node's version decides (async stat honours throwIfNoEntry
    // from 24.15), so each probe of it is held to the same probe of a path missing outside the project.
    const syncForms = 'sync(fs.statSync), sync(fs.statSync, B), sync(fs.statSync, T), sync(fs.lstatSync, B), sync(fs.lstatSync, T), (p) => String(fs.existsSync(p))'
    const asyncForms = 'viaCallback(fs.stat, B), viaCallback(fs.stat, T), viaCallback(fs.lstat, T), viaPromise(fs.promises.stat, B), viaPromise(fs.promises.stat, T), viaPromise(fs.promises.lstat, T)'
    const writeProgram = (forms) => writeTree(tmp, {
      'src/entry.js': `
        import * as fs from 'node:fs'
        import { tmpdir } from 'node:os'
        import { join } from 'node:path'
        const T = { throwIfNoEntry: false }
        const B = { bigint: true }
        const sync = (fn, o) => (p) => { try { return String(fn(p, o)) } catch (e) { return e.code } }
        const viaCallback = (fn, o) => (p) => new Promise((done) => fn(p, o, (e, s) => done(e ? e.code : String(s))))
        const viaPromise = (fn, o) => (p) => fn(p, o).then(String, (e) => e.code)
        const probes = [${forms}]
        const answers = async (p) => (await Promise.all(probes.map((probe) => probe(p)))).join(' ')
        console.log(await answers('.env'))
        console.log(await answers(join(tmpdir(), 'stasis-missing-' + process.pid)))
      `,
    })
    const asMissing = ({ stdout }, what) => {
      const [secret, missing] = stdout.trim().split('\n')
      t.assert.equal(secret, missing, `${what}: the .env answers as a missing file`)
      t.assert.match(secret, /^ENOENT ENOENT undefined ENOENT undefined false/u, what)
    }
    writeTree(tmp, { '.env': 'API_KEY=secret\n' })
    writeProgram(syncForms)
    asMissing(await capture(t, tmp), 'sync capture')
    writeProgram(`${syncForms}, ${asyncForms}`)
    asMissing(await stasisRun(t, tmp, ['--lock=replace', '--bundle=replace'], { flags: ASYNC }), 'async capture')
    t.assert.equal(bundleOf(tmp).formats['.env'], undefined, 'the secret is not recorded, as a stat record either')
    asMissing(await load(t, tmp, { flags: ASYNC }), 'load')
  }))

  // --- `fs` in stasis.config.json, in place of the flag ---

  // The fixture's config, with `fs`.
  const fsConfig = (fs) => ({ 'stasis.config.json': { scope: 'full', resources: ['bin', 'txt'], fs } })

  test('"fs":"sync" in stasis.config.json captures fs reads, and serves them on bundle=load, without the --fs flag', withProject(async (t, tmp) => {
    writeTree(tmp, fsConfig('sync'))
    t.assert.equal((await capture(t, tmp, { flags: [] })).stdout, EXPECTED_STDOUT)
    const { formats, files } = captured(bundleOf(tmp))
    t.assert.deepStrictEqual(formats, EXPECTED_FORMATS)
    t.assert.equal(files['src/assets/message.txt'], 'hello from txt\n')
    t.assert.equal((await load(t, tmp, { flags: [], gone: ['src/assets'] })).stdout, EXPECTED_STDOUT)
  }))

  test('"fs":"async" in stasis.config.json captures async reads too, without the --fs flag', withProject(async (t, tmp) => {
    writeTree(tmp, {
      ...fsConfig('async'),
      'src/entry.js': `
        import { readFileSync } from 'node:fs'
        import { readdir } from 'node:fs/promises'
        console.log('message:' + readFileSync('src/assets/message.txt', 'utf8').trim())
        console.log('dir:' + (await readdir('src/assets')).sort().join(','))
      `,
    })
    t.assert.equal((await capture(t, tmp, { flags: [] })).stdout, 'message:hello from txt\ndir:blob.bin,data.json,message.txt\n')
    t.assert.deepStrictEqual(captured(bundleOf(tmp)).formats, { 'src/assets': 'directory', 'src/assets/message.txt': 'resource' })
  }))

  test('"fs" in stasis.config.json requires an active bundle mode', withProject(async (t, tmp) => {
    writeTree(tmp, fsConfig('sync'))
    const r = await runCli(['run', '--lock=add', 'src/entry.js'], { cwd: tmp })
    t.assert.notEqual(r.status, 0)
    t.assert.match(r.stderr, /fs requires bundle=\(add\|replace\|load\)/)
  }))

  // --- Stat records ---
  // A path only stat'd -- never read, listed or imported -- is recorded as its kind alone, a 'stat:file' or
  // 'stat:directory' format with no payload and no hash, which answers for it at load.

  test('run --fs records a stat-only path and serves its type getters on load', withProject(async (t, tmp) => {
    // A read of the .dat, undeclared, would abort the capture; a stat takes any extension.
    writeTree(tmp, {
      'src/zone/deep/probe.dat': 'PAYLOAD',
      'src/entry.js': `
        import { existsSync, lstatSync, statSync } from 'node:fs'
        const file = 'src/zone/deep/probe.dat'
        console.log('file:' + lstatSync(file).isFile() + ':' + lstatSync(file).isDirectory())
        console.log('dir:' + statSync('src/zone').isDirectory())
        console.log('exists:' + existsSync(file))
        // Implied by the record of a file in it: not stat'd at capture, to have no record of its own.
        if (process.env.STASIS_TEST_IMPLIED) console.log('implied:' + statSync('src/zone/deep').isDirectory())
        try { lstatSync('src/zone/missing.dat') } catch (e) { console.log('miss:' + e.code) }
      `,
    })
    t.assert.equal((await capture(t, tmp)).stdout, 'file:true:false\ndir:true\nexists:true\nmiss:ENOENT\n')
    const statOnly = { formats: { 'src/zone': 'stat:directory', 'src/zone/deep/probe.dat': 'stat:file' }, files: {} }
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), statOnly)
    t.assert.deepStrictEqual(captured(lockOf(tmp)), statOnly)

    const { stdout } = await load(t, tmp, { gone: ['src/zone'], env: { STASIS_TEST_IMPLIED: '1' } })
    t.assert.equal(stdout, 'file:true:false\ndir:true\nexists:true\nimplied:true\nmiss:ENOENT\n')
  }))

  test('run --fs=async records stat-only paths via callback lstat and fs.promises.stat', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/d/probe.dat': 'P',
      'src/entry.js': `
        import { lstat } from 'node:fs'
        import { stat } from 'node:fs/promises'
        const dir = await new Promise((resolve, reject) => lstat('src/d', (err, stats) => (err ? reject(err) : resolve(stats))))
        console.log('cb-lstat-dir:' + dir.isDirectory())
        console.log('p-stat-file:' + (await stat('src/d/probe.dat')).isFile())
      `,
    })
    await capture(t, tmp, { flags: ASYNC })
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: { 'src/d': 'stat:directory', 'src/d/probe.dat': 'stat:file' }, files: {} })
    t.assert.equal((await load(t, tmp, { flags: ASYNC, gone: ['src/d'] })).stdout, 'cb-lstat-dir:true\np-stat-file:true\n')
  }))

  test('run --fs collapses a path that is both stat\'d and read into the content record (either order)', withProject(async (t, tmp) => {
    writeTree(tmp, {
      'src/x.txt': 'X',
      'src/y.txt': 'Y',
      'src/entry.js': `
        import { lstatSync, readFileSync, statSync } from 'node:fs'
        console.log('x:' + lstatSync('src/x.txt').isFile() + ':' + readFileSync('src/x.txt', 'utf8'))
        const y = readFileSync('src/y.txt', 'utf8')
        console.log('y:' + statSync('src/y.txt').isFile() + ':' + y)
      `,
    })
    const { stdout, stderr } = await capture(t, tmp)
    t.assert.equal(stdout, 'x:true:X\ny:true:Y\n')
    t.assert.doesNotMatch(stderr, /capture aborted/, 'stat + read of one path must not conflict')
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: { 'src/x.txt': 'resource', 'src/y.txt': 'resource' }, files: { 'src/x.txt': 'X', 'src/y.txt': 'Y' } })
    t.assert.equal((await load(t, tmp, { gone: ['src/x.txt', 'src/y.txt'] })).stdout, 'x:true:X\ny:true:Y\n')
  }))

  test('run --fs lock=add re-run upgrades stat-only records to content ones, leaving no stat:file beside a hash', withProject(async (t, tmp) => {
    // A first run only stats the files; a second, over its artifacts, also reads them. That is no format flip, and what a
    // file is read as replaces its stat record: its real format, or none, for a .js (the loader's to tell) as well.
    const files = {
      'src/data.json': '{ "k": "v" }\n',
      'src/helper.js': 'export const h = 1\n',
      'src/mod.mjs': 'export const m = 2\n',
      'src/x.txt': 'X',
    }
    const paths = Object.keys(files)
    writeTree(tmp, {
      ...files,
      'src/entry.js': `
        import { lstatSync, readFileSync } from 'node:fs'
        const paths = ${JSON.stringify(paths)}
        console.log('stat:' + paths.map((path) => lstatSync(path).isFile()).join(','))
        if (process.env.STASIS_TEST_READ) console.log('read:' + paths.map((path) => readFileSync(path, 'utf8')).join(''))
      `,
    })
    const stats = 'stat:true,true,true,true\n'
    t.assert.equal((await capture(t, tmp)).stdout, stats)
    const statOnly = { formats: Object.fromEntries(paths.map((path) => [path, 'stat:file'])), files: {} }
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), statOnly)
    t.assert.deepStrictEqual(captured(lockOf(tmp)), statOnly)

    const env = { STASIS_TEST_READ: '1' }
    const contents = `${stats}read:${Object.values(files).join('')}\n`
    const reread = await capture(t, tmp, { env })
    t.assert.equal(reread.stdout, contents)
    t.assert.doesNotMatch(reread.stderr, /format flip|capture aborted/)
    const formats = { 'src/data.json': 'json', 'src/mod.mjs': 'module', 'src/x.txt': 'resource' }
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats, files })
    const lock = captured(lockOf(tmp))
    t.assert.deepStrictEqual(lock.formats, formats)
    t.assert.deepStrictEqual(Object.keys(lock.files), paths)

    // Gone, the .js still stats as a file, by its content alone.
    t.assert.equal((await load(t, tmp, { gone: paths, env })).stdout, contents)
  }))

  test('run --fs --child-process forwards a child-only stat record through the shard channel', withCopy(fixturePath('cli-run-fork-shard'), async (t, tmp) => {
    // Only the forked worker stats these: their records reach the root's artifacts by the child's shard, the root taking
    // each kind anew from its own disk. Through the link too, as the child's statSync does (pnpm's node_modules/<pkg>):
    // an lstat would see a symlink, and drop the record.
    symlinkSync('statonly.dat', join(tmp, 'src', 'statlink.dat'))
    const options = { flags: ['--fs=sync', '--child-process'], env: { STAT_PROBE: '1' } }
    const probed = [/WORKER stat-only=true/, /WORKER stat-link=true/]

    const save = await capture(t, tmp, options)
    for (const line of probed) t.assert.match(save.stdout, line)
    for (const [artifact, { formats, files }] of [['lockfile', captured(lockOf(tmp))], ['bundle', captured(bundleOf(tmp))]]) {
      t.assert.equal(formats['src/statonly.dat'], 'stat:file', artifact)
      t.assert.equal(formats['src/statlink.dat'], 'stat:file', artifact)
      t.assert.equal(files['src/statonly.dat'], undefined, `${artifact}: no payload, no hash`)
    }

    const replay = await load(t, tmp, { ...options, gone: ['src/statonly.dat', 'src/statlink.dat'] })
    for (const line of probed) t.assert.match(replay.stdout, line)
  }))

  test('run --fs: a module stat\'d before it is ever imported upgrades to the real format (no conflict)', withProject(async (t, tmp) => {
    // The import's format comes when it is resolved, not with the bytes: it too must replace the stat record.
    writeTree(tmp, {
      'src/dep.js': 'export const k = "v"\n',
      'src/entry.js': `
        import { lstatSync } from 'node:fs'
        console.log('stat:' + lstatSync(new URL('./dep.js', import.meta.url)).isFile())
        const { k } = await import('./dep.js')
        console.log('k:' + k)
      `,
    })
    const { stdout, stderr } = await capture(t, tmp)
    t.assert.equal(stdout, 'stat:true\nk:v\n')
    t.assert.doesNotMatch(stderr, /capture aborted|Conflict/, 'the real format must upgrade the stat record, not conflict')
    t.assert.equal(bundleOf(tmp).formats['src/dep.js'], 'module')
    t.assert.equal(lockOf(tmp).formats['src/dep.js'], 'module')
    t.assert.equal((await load(t, tmp, { gone: ['src/dep.js'] })).stdout, 'stat:true\nk:v\n')
  }))

  test('run --fs: a stat\'d, never-loaded file still resolves at bundle=load (require.resolve + import.meta.resolve)', withProject(async (t, tmp) => {
    // Its one format is a stat record, which is no loader's: a resolution must not be given it, to be refused for it.
    // import.meta.resolve is left to the load, as at capture it would record the real format.
    writeTree(tmp, {
      'src/dep.cjs': 'module.exports = 1\n',
      'src/entry.js': `
        import { lstatSync } from 'node:fs'
        import { createRequire } from 'node:module'
        const require = createRequire(import.meta.url)
        console.log('stat:' + lstatSync('src/dep.cjs').isFile())
        console.log('resolved:' + require.resolve('./dep.cjs').endsWith('dep.cjs'))
        if (process.env.STASIS_TEST_META_RESOLVE) console.log('meta:' + import.meta.resolve('./dep.cjs').endsWith('dep.cjs'))
      `,
    })
    t.assert.equal((await capture(t, tmp)).stdout, 'stat:true\nresolved:true\n')
    t.assert.deepStrictEqual(captured(bundleOf(tmp)), { formats: { 'src/dep.cjs': 'stat:file' }, files: {} })
    const { stdout } = await load(t, tmp, { gone: ['src/dep.cjs'], env: { STASIS_TEST_META_RESOLVE: '1' } })
    t.assert.equal(stdout, 'stat:true\nresolved:true\nmeta:true\n')
  }))
})
