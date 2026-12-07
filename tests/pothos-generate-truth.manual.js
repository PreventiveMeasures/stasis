import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { INSTALLS, cases, installed, readFixture, typesHash, writeFixture } from './pothos-generate.helper.js'

// Writes fixtures/pothos-generate.json.br from each install's real `prisma generate` over the corpus (null where it
// fails, as a case may be expected to), Pothos's generator run from its bin as Prisma runs it, installed from the
// registry (scripts ignored, no peer installed unasked) with the TypeScript, if any, whose printer Pothos before
// 4.15.0 writes with. Run by hand, with the network, after changing the corpus, PRISMA_VERSIONS, POTHOS_VERSIONS or
// TYPESCRIPT_VERSIONS:
//   node tests/pothos-generate-truth.manual.js ["<pothos> <prisma>[ <typescript>]" ...]

// stasis writes the client's path from the repo root, POSIX; Windows' would be neither.
if (process.platform === 'win32') throw new Error('pothos-generate-truth: run where paths are POSIX')

const { installs: held = {}, texts = {} } = readFixture()
const runs = process.argv.length > 2 ? process.argv.slice(2) : INSTALLS
for (const run of runs) if (!INSTALLS.includes(run)) throw new Error(`pothos-generate-truth: ${run} is no install of INSTALLS`)

const execFiled = promisify(execFile)
const npm = (cwd, command, ...args) => execFileSync('npm', [command, '--ignore-scripts', '--no-audit', '--no-fund', '--silent', '--legacy-peer-deps', ...args], { cwd, stdio: 'inherit' })
const versionOf = (root, name) => JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version
const expect = (what, actual, wanted) => {
  if (actual !== wanted) throw new Error(`pothos-generate-truth: ${what} is ${actual}, not ${wanted}`)
}

// Nothing of the caller's Prisma or Node settings (NODE_PATH's folders, say), which `prisma generate` would read.
const settled = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PRISMA_|NODE_|DATABASE_URL$)/u.test(key)))
const envOf = (root) => ({ ...settled, PATH: `${join(root, 'node_modules/.bin')}${delimiter}${settled.PATH}`, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1', NO_COLOR: '1' })
// The typescript Pothos's generator requires, as Node resolves it from its bin's real path, as Prisma runs it.
const typescriptOf = (root) => {
  const bin = realpathSync(join(root, 'node_modules/@pothos/plugin-prisma/bin/generator.js'))
  const script = `try { console.log(require('node:module').createRequire(${JSON.stringify(bin)}).resolve('typescript/package.json')) } catch {}`
  const file = execFileSync(process.execPath, ['-e', script], { env: envOf(root), encoding: 'utf8' }).trim()
  return file === '' ? 'none' : `${JSON.parse(readFileSync(file, 'utf8')).version} at ${file}`
}
const generate = (root, dir) => execFiled(process.execPath, [join(root, 'node_modules/prisma/build/index.js'), 'generate'], { cwd: dir, env: envOf(root), maxBuffer: 1 << 26 })
  .catch((error) => { throw new Error(`prisma generate in ${dir} exited ${error.code}:\n${error.stdout}${error.stderr}`, { cause: error }) })
// Each of `items` through `each`, as many at once as there are CPUs; on a failure, none more, and the first thrown
// once those under way are done.
const pooled = async (items, each) => {
  const queue = [...items]
  const failures = []
  await Promise.all(Array.from({ length: availableParallelism() }, async () => {
    while (queue.length > 0 && failures.length === 0) {
      await Promise.try(each, queue.shift()).catch((error) => failures.push(error)) // eslint-disable-line no-await-in-loop -- one at a time per worker
    }
  }))
  if (failures.length > 0) throw failures[0]
}

/* eslint-disable no-await-in-loop -- one install at a time, into the one tree */
for (const [prisma, ofPrisma] of Map.groupBy(runs.map((run) => ({ run, ...installed(run) })), (each) => each.prisma)) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `stasis-pothos-${prisma}-`)))
  try {
    writeFileSync(join(root, 'package.json'), '{"private":true}\n')
    npm(root, 'install', `prisma@${prisma}`, `@prisma/client@${prisma}`)
    for (const { run, pothos, typescript } of ofPrisma) {
      npm(root, 'install', `@pothos/plugin-prisma@${pothos}`)
      if (typescript === undefined) npm(root, 'uninstall', 'typescript')
      else npm(root, 'install', `typescript@${typescript}`)
      for (const [name, version] of [['prisma', prisma], ['@prisma/client', prisma], ['@pothos/plugin-prisma', pothos]]) expect(name, versionOf(root, name), version)
      // Before 4.15.0, the one in the tree; from it, none to require.
      expect(`the typescript Pothos ${pothos} requires`, typescriptOf(root), typescript === undefined ? 'none' : `${typescript} at ${join(root, 'node_modules/typescript/package.json')}`)
      const hashes = {}
      await pooled(Object.entries(cases), async ([name, c]) => {
        const dir = join(root, 'projects', name)
        rmSync(dir, { recursive: true, force: true })
        for (const [rel, text] of Object.entries(c.files)) {
          mkdirSync(dirname(join(dir, rel)), { recursive: true })
          writeFileSync(join(dir, rel), text)
        }
        // A failure held as none written, where one is expected.
        const failed = await generate(root, dir).then(() => false, (error) => {
          if (!c.fails) throw error
          return true
        })
        hashes[name] = failed ? null : c.outputs.map((output) => {
          const text = readFileSync(join(dir, output), 'utf8').replaceAll(dir, '')
          // The case's directory, however written, is left out of what's held.
          if (text.includes('stasis-pothos-')) throw new Error(`pothos-generate-truth: ${name}'s ${output} names its directory other than as ${dir}`)
          texts[typesHash(text)] = text
          return typesHash(text)
        })
      })
      held[run] = Object.fromEntries(Object.keys(cases).map((name) => [name, hashes[name]]))
      console.log(`${run}: ${Object.keys(cases).length} cases`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
/* eslint-enable no-await-in-loop */

const installs = Object.fromEntries(INSTALLS.filter((run) => held[run]).map((run) => [run, held[run]]))
const kept = new Set(Object.values(installs).flatMap((byCase) => Object.values(byCase).flat().filter(Boolean)))
writeFixture({ installs, texts: Object.fromEntries(Object.entries(texts).filter(([hash]) => kept.has(hash)).toSorted(([a], [b]) => a.localeCompare(b))) })
