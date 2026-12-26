import { test } from 'node:test'
import { symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { createAliases } from '../stasis/src/babel.js'
import { buildBundle } from '../stasis/src/cmd/bundle.js'
import { readBundle, repoPath, writeTree } from './files.helper.js'
import { runCliSync } from './spawn.helper.js'
import { withTmp } from './tmp.helper.js'

const ALIAS = { '#local': './src', '^@lib/(.+)': './lib/\\1' }

// A project importing through ALIAS, with it in aliases.json and a babel.config.js taking it, and the
// workspace's @babel/core and babel-plugin-module-resolver installed where --babel resolves them.
const aliasProject = (tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'aliased', version: '1.0.0' },
    'index.js': "import x from '#local/abc'\nimport y from '@lib/util'\nexport default [x, y]\n",
    'src/abc.js': 'export default 1\n',
    'lib/util.js': 'export default 2\n',
    'aliases.json': ALIAS,
    'babel.config.js': "module.exports = { plugins: [['module-resolver', { alias: require('./aliases.json') }]] }\n",
  })
  symlinkSync(repoPath('node_modules'), join(tmp, 'node_modules'), 'dir')
}

const edgesOf = (bundle) => Object.fromEntries([...bundle.imports.values()].map((m) => m.get('index.js')).find(Boolean))

test('createAliases maps as babel-plugin-module-resolver\'s resolvePath does', (t) => {
  const { resolvePath } = createRequire(import.meta.url)('babel-plugin-module-resolver')
  const cwd = '/p'
  const alias = {
    '#local': './src', '#up': '../shared', 'lodash': 'lodash-es', '^@(.+)/(.+)$': './lib/\\1/\\2', '^~(.*)': './src\\1',
    'idx': './src/index', 'empty': '', 'same': 'same', 'dot.name': './dot', 'x$': './exact',
  }
  const aliases = createAliases(alias, cwd)
  const specifiers = ['#local', '#local/abc', '#localx', '#up/y', 'lodash', 'lodash/fp', '@a/b', '@a/b/c', '~/x', '~', 'idx', 'empty', 'same', 'dot.name', 'dotxname', 'x', './rel', '../rel', 'none']
  // The plugin warns of a package it can't find, outside production.
  const { NODE_ENV } = process.env
  process.env.NODE_ENV = 'production'
  try {
    for (const file of ['/p/index.js', '/p/src/a/b.js', '/q/other.js']) {
      for (const specifier of specifiers) {
        const mapped = resolvePath(specifier, file, { cwd, alias })
        t.assert.equal(aliases(file, specifier), mapped && mapped !== specifier ? mapped : null, `${specifier} from ${file}`)
      }
    }
  } finally {
    if (NODE_ENV === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = NODE_ENV
  }
})

test('buildBundle --metro --babel-aliases resolves a JSON file\'s aliases as --babel resolves the config taking it', withTmp(async (t, tmp) => {
  aliasProject(tmp)
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios', 'android'] }
  await t.assert.rejects(() => buildBundle(options), /unresolved import #local\/abc from index\.js/u)
  const aliased = await buildBundle({ ...options, babelAliases: 'aliases.json' })
  t.assert.deepStrictEqual(edgesOf(aliased), { '#local/abc': 'src/abc.js', '@lib/util': 'lib/util.js' })
  // The graph's files are carried, and the project's Babel config, as with --babel, with what it
  // imports: the aliases file here, which it requires.
  t.assert.deepStrictEqual([...aliased.sources.keys()].toSorted(), ['aliases.json', 'babel.config.js', 'index.js', 'lib/util.js', 'src/abc.js'])
  t.assert.equal(aliased.formats.get('aliases.json'), 'json')
  t.assert.equal(aliased.serialize(), (await buildBundle({ ...options, babel: true })).serialize())
}))

test('buildBundle --babel-aliases is only valid with --metro, not with --babel, and reads a JSON object in the project', withTmp(async (t, tmp) => {
  const cwd = join(tmp, 'project')
  aliasProject(cwd)
  writeTree(tmp, { 'aliases.json': ALIAS })
  writeTree(cwd, { 'cut.json': '{', 'list.json': '["./src"]', 'lists.json': '{ "#local": ["./src"] }', 'regex.json': '{ "^(": "./src" }' })
  symlinkSync(join(tmp, 'aliases.json'), join(cwd, 'linked.json'))
  const refused = (options, message) => t.assert.rejects(() => buildBundle({ cwd, entries: ['index.js'], ...options }), message)
  await refused({ mainFields: ['main'], babelAliases: 'aliases.json' }, /^Error: buildBundle: --babel-aliases is only valid with --metro$/u)
  const metro = { metro: true, platforms: ['ios'] }
  await refused({ ...metro, babel: true, babelAliases: 'aliases.json' }, /^Error: buildBundle: --babel-aliases can't be combined with --babel/u)
  await Promise.all([
    ['../aliases.json', /--babel-aliases must name a file in the project: \.\.\/aliases\.json$/u],
    ['none.json', /--babel-aliases file not found: none\.json$/u],
    ['cut.json', /--babel-aliases file cut\.json is not valid JSON$/u],
    ['list.json', /--babel-aliases file list\.json must be an object mapping each alias to a string$/u],
    ['lists.json', /--babel-aliases file lists\.json must be an object mapping each alias to a string$/u],
    ['regex.json', /--babel-aliases file regex\.json: "\^\(" is not a valid regular expression$/u],
    ['linked.json', /Refusing to follow symlink escaping bundle root: linked\.json/u],
  ].map(([babelAliases, message]) => refused({ ...metro, babelAliases }, message)))
}))

test('CLI: bundle --metro --babel-aliases, and an entry\'s babel-aliases with no flag given', withTmp((t, tmp) => {
  aliasProject(tmp)
  const flagged = runCliSync(['bundle', '--metro', '--babel-aliases=aliases.json', '--platforms=ios', '--output=flag.br', 'index.js'], { cwd: tmp })
  t.assert.equal(flagged.status, 0, flagged.stderr)
  const bundle = readBundle(join(tmp, 'flag.br'))
  t.assert.deepStrictEqual(edgesOf(bundle), { '#local/abc': 'src/abc.js', '@lib/util': 'lib/util.js' })
  writeTree(tmp, { 'stasis.config.json': { entries: { 'index.js': { metro: true, platforms: 'ios', 'babel-aliases': 'aliases.json' } } } })
  const configured = runCliSync(['bundle', '--output=config.br'], { cwd: tmp })
  t.assert.equal(configured.status, 0, configured.stderr)
  t.assert.equal(readBundle(join(tmp, 'config.br')).serialize(), bundle.serialize())
}))

test('buildBundle --babel-aliases leaves package.json imports to Metro\'s exact rule, unless an alias names them', withTmp(async (t, tmp) => {
  writeTree(tmp, {
    'package.json': { name: 'imp', version: '1.0.0', imports: { '#local/*': './src/*' } },
    'index.js': "import a from '#local/abc'\nexport default a\n",
    'src/abc.js': 'export default 1\n',
    'aliases.json': {},
  })
  const options = { cwd: tmp, entries: ['index.js'], metro: true, platforms: ['ios'], babelAliases: 'aliases.json' }
  // As module-resolver leaves them: the target must name the file itself.
  await t.assert.rejects(() => buildBundle(options), /unresolved import #local\/abc from index\.js/u)
  writeTree(tmp, { 'aliases.json': { '#local': './src' } })
  t.assert.deepStrictEqual(edgesOf(await buildBundle(options)), { '#local/abc': 'src/abc.js' })
}))
