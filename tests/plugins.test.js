// The options the bundler plugins refuse, whichever of them is given them, and the classifier they share with State's `--fs`
// capture: what is 'code', a 'resource' or 'unknown', and what the `resources` option takes.

import { test } from 'node:test'

import { CODE_EXTENSIONS, classifyExtension, parseResourcesOption, pathExt } from '@exodus/stasis-core/util'
import { StasisEsbuild } from '@exodus/stasis-plugins/esbuild'
import { StasisMetro } from '@exodus/stasis-plugins/metro'
import { StasisRollup } from '@exodus/stasis-plugins/rollup'
import { StasisWebpack } from '@exodus/stasis-plugins/webpack'

// `stasis run` sets it, for plugins to find they are under one. Here they aren't, unless a test sets it.
delete process.env.EXODUS_STASIS_LOCK

for (const Plugin of [StasisEsbuild, StasisMetro, StasisRollup, StasisWebpack]) {
  const { name } = Plugin
  for (const [title, options, reason] of [
    ['unknown plugin option is rejected', { lock: 'add', bogus: 'x' }, new RegExp(`^Unknown ${name} options: bogus`)],
    ['invalid plugin option value is rejected', { lock: 'bogus' }, /^Invalid lock: bogus$/],
    ['resources rejects code extensions', { lock: 'add', resources: ['js'] }, new RegExp(`^${name}: resources entry 'js' is a code extension`)],
    ['resources rejects malformed entries', { lock: 'add', resources: ['../etc/passwd'] }, new RegExp(`^${name}: resources entry '../etc/passwd' is not a valid extension`)],
    ['rule 1: plugin lockfile without preload is a hard throw', { lock: 'add' }, new RegExp(`^${name}: lockfile mode 'add' requires a stasis preload`)],
  ]) {
    test(`${name}: ${title}`, (t) => {
      t.assert.throws(() => new Plugin(options), { message: reason })
    })
  }

  test(`${name}: options conflict with env is reported`, (t) => {
    process.env.EXODUS_STASIS_LOCK = 'add'
    try {
      t.assert.throws(() => new Plugin({ lock: 'frozen' }), { message: 'Config options can not override stasis env' })
    } finally {
      delete process.env.EXODUS_STASIS_LOCK
    }
  })
}

test('pathExt: lowercased dot-less extension or empty string', (t) => {
  // Only a last segment counts, of a dotfile too.
  const exts = { 'foo.JS': 'js', 'foo.tsx': 'tsx', Makefile: '', '.eslintrc': 'eslintrc', 'foo.d.ts': 'ts', 'a/b/c.json': 'json' }
  t.assert.deepStrictEqual(Object.fromEntries(Object.keys(exts).map((path) => [path, pathExt(path)])), exts)
})

test('CODE_EXTENSIONS covers the JS/TS/JSON loader-format set', (t) => {
  for (const ext of ['js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'json', 'mts', 'cts']) t.assert.ok(CODE_EXTENSIONS.has(ext), ext)
})

for (const [title, resources, parsed] of [
  ['undefined returns an empty Set', undefined, []],
  ['empty array returns an empty Set', [], []],
  ['lowercases and strips a leading dot', ['.PNG', 'SVG'], ['png', 'svg']],
  ['deduplicates entries silently', ['png', 'png', '.png'], ['png']],
  ['accepts extensions and extensionless filenames', ['png', '.SVG', 'LICENSE', 'Makefile', '.eslintrc', 'license-mit', 'code_of_conduct'],
    ['png', 'svg', 'license', 'makefile', 'eslintrc', 'license-mit', 'code_of_conduct']],
]) {
  test(`parseResourcesOption: ${title}`, (t) => {
    t.assert.deepStrictEqual(parseResourcesOption('X', resources), new Set(parsed))
  })
}

for (const [what, values, reason] of [
  ['non-array', ['png', { png: true }], /^X: resources must be an array of extension\/filename strings/],
  ['non-string entries', [[42]], /^X: resources entry must be a string, got number/],
  // A file with an extension is matched by it alone, so a dotted entry would match nothing.
  ['dotted / whitespace / path / empty entries', [['tar.gz'], ['png '], ['a/b'], [''], ['.']], /is not a valid extension or filename/],
  ['code extensions (already always tracked)', [['js'], ['mjs'], ['cjs'], ['ts'], ['jsx'], ['tsx'], ['json'], ['.json']], /is a code extension; remove it/],
]) {
  test(`parseResourcesOption: rejects ${what}`, (t) => {
    for (const value of values) t.assert.throws(() => parseResourcesOption('X', value), { message: reason }, JSON.stringify(value))
  })
}

for (const [title, resources, kinds] of [
  ['code extensions classify as "code" regardless of resources', ['png'], { code: ['src/foo.js', 'foo.JSON', 'a/b/c.tsx', 'types.d.ts'] }],
  ['allowlisted extensions classify as "resource"', ['png', 'svg'], { resource: ['icon.png', 'logo.SVG'] }],
  ['an extensionless file, and only one, matches a filename entry by basename', ['png', 'LICENSE', 'makefile'], {
    resource: ['proj/LICENSE', 'proj/license', 'proj/Makefile'],
    unknown: ['proj/license.txt', 'proj/AUTHORS'],
  }],
  // A bare `config` is a resource only in Bundler's directory.
  ['.nvmrc, .ruby-version and .bundle/config are resources with no allowlist entry', [], {
    resource: ['.nvmrc', 'app/.nvmrc', '.ruby-version', 'ios/.ruby-version', '.bundle/config', 'ios/.bundle/config', '.Bundle/CONFIG'],
    unknown: ['config', 'lib/config', 'x.bundle/config', '.bundle/config.yml', '.nvmrc.bak'],
  }],
  ['anything else classifies as "unknown"', ['png'], { unknown: ['foo.svg', 'Makefile', 'foo.', '', '.', '..', '/', 'a', 'a.', '.a', 'a.B', '.hidden'] }],
]) {
  test(`classifyExtension: ${title}`, (t) => {
    const parsed = parseResourcesOption('X', resources)
    for (const [kind, paths] of Object.entries(kinds)) {
      for (const path of paths) t.assert.equal(classifyExtension(path, parsed), kind, path)
    }
  })
}
