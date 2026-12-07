import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

import { PAIRS, cases, readHashes, typesHash, writeHashes } from './pothos-generate.helper.js'

// Writes fixtures/pothos-generate.json.br from each pair's real `prisma generate` over the corpus, Pothos's
// generator run from its bin as Prisma runs it, installed from the registry (scripts ignored) with the
// TypeScript whose printer Pothos before 4.15.0 writes with. Run by hand, with the network, after changing
// the corpus, PRISMA_VERSIONS or POTHOS_VERSIONS:
//   node tests/pothos-generate-truth.manual.js ["<pothos> <prisma>" ...]

const hashes = readHashes()
const pairs = process.argv.length > 2 ? process.argv.slice(2) : PAIRS
const npm = (cwd, ...args) => execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--silent', '--legacy-peer-deps', ...args], { cwd, stdio: 'inherit' })

for (const [prisma, ofPrisma] of Map.groupBy(pairs.map((pair) => pair.split(' ')), ([, version]) => version)) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `stasis-pothos-${prisma}-`)))
  try {
    writeFileSync(join(root, 'package.json'), '{"private":true}\n')
    npm(root, `prisma@${prisma}`, `@prisma/client@${prisma}`, 'typescript@5.9.3')
    for (const [pothos] of ofPrisma) {
      npm(root, `@pothos/plugin-prisma@${pothos}`)
      const pair = `${pothos} ${prisma}`
      hashes[pair] = {}
      for (const [name, c] of Object.entries(cases)) {
        const dir = join(root, 'projects', name)
        rmSync(dir, { recursive: true, force: true })
        for (const [rel, text] of Object.entries(c.files)) {
          mkdirSync(dirname(join(dir, rel)), { recursive: true })
          writeFileSync(join(dir, rel), text)
        }
        const env = { ...process.env, PATH: `${join(root, 'node_modules/.bin')}${delimiter}${process.env.PATH}`, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1', NO_COLOR: '1' }
        const run = spawnSync(process.execPath, [join(root, 'node_modules/prisma/build/index.js'), 'generate'], { cwd: dir, encoding: 'utf8', env })
        if (run.status !== 0) throw new Error(`prisma ${prisma} generate with Pothos ${pothos} failed for ${name}:\n${run.stdout}\n${run.stderr}`)
        hashes[pair][name] = typesHash(readFileSync(join(dir, c.output), 'utf8').replaceAll(dir, ''))
      }
      console.log(`pothos ${pothos}, prisma ${prisma}: ${Object.keys(cases).length} cases`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

writeHashes(Object.fromEntries(PAIRS.filter((pair) => hashes[pair]).map((pair) => [pair, hashes[pair]])))
