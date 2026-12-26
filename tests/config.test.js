import { test } from 'node:test'

import { Config } from '@exodus/stasis-core/config'
import { assertOptionsMatchConfig, validatePluginOptions } from '../stasis-plugins/src/plugins.js'
import { cleanEnv } from './spawn.helper.js'

// A Config of `options`, constructed (which is when it reads process.env) with `vars` as its only EXODUS_STASIS_*.
const configOf = (options, vars) => {
  const { env } = process
  process.env = { ...cleanEnv, ...vars }
  try {
    return new Config(options)
  } finally {
    process.env = env
  }
}

// The same, with `file` loaded as its stasis.config.json.
const loaded = (file, options, vars) => {
  const c = configOf(options, vars)
  c.loadConfig(JSON.stringify(file))
  return c
}

const ENV_CONFLICT = /Config options can not override stasis env/
const FILE_CONFLICT = /Flags\/env can not override stasis\.config\.json/

// --- What every option does --------------------------------------------------------

// Each option's variable, the value it has where unset, two it takes, what it `needs` set beside it, and the values it
// refuses, as `error` says. `resources`, a Set, has tests of its own.
const OPTIONS = {
  scope: { env: 'SCOPE', unset: 'full', value: 'node_modules', other: 'full', refused: ['bogus'], error: /Invalid scope: bogus/ },
  lock: { env: 'LOCK', unset: 'add', value: 'frozen', other: 'add', refused: ['bogus'], error: /Invalid lock: bogus/ },
  lockFile: { env: 'LOCK_FILE', value: '/a/my.lock.json', other: '/b/my.lock.json', refused: [42], error: /lockFile must be a string/ },
  bundle: { env: 'BUNDLE', unset: 'none', value: 'add', other: 'replace', refused: ['bogus'], error: /Invalid bundle: bogus/ },
  bundleFile: { env: 'BUNDLE_FILE', value: '/a/code.br', other: '/b/code.br', refused: [42], error: /bundleFile must be a string/ },
  resourcesBundleFile: { env: 'RESOURCES_BUNDLE_FILE', value: '/a/res.br', other: '/b/res.br', needs: { bundle: 'add', bundleFile: '/a/code.br' }, refused: [42], error: /resourcesBundleFile must be a string/ },
  format: { env: 'FORMAT', value: 'tgz', other: 'br', refused: ['zip'], error: /Invalid format: zip/ },
  debug: { env: 'DEBUG', unset: false, value: true, other: false, refused: [1, 'true', 'yes'], error: /debug must be a boolean/ },
  childProcess: { env: 'CHILD_PROCESS', unset: false, value: true, other: false, refused: [1, 'true', 'yes'], error: /childProcess must be a boolean/ },
  packageJSON: { env: 'PACKAGE_JSON', unset: false, value: true, other: false, refused: [1, 'true', 'yes'], error: /packageJSON must be a boolean/ },
  fs: { env: 'FS', value: 'sync', other: 'async', needs: { bundle: 'add' }, refused: ['maybe'], error: /Invalid fs: maybe/ },
  brotliQuality: { env: 'BROTLI_QUALITY', value: 4, other: 5, refused: [-1, 12, 5.5, '5', true, null, Number.NaN], error: /brotliQuality must be an integer 0\.\.11/ },
}
const NOT_IN_THE_FILE = new Set(['lockFile', 'bundle'])
// The lockfile is the whole process's, as are its fs readers and how it writes a bundle.
const NOT_FOR_A_PLUGIN = new Set(['lockFile', 'format', 'fs', 'brotliQuality'])

for (const [option, { env, unset, value, other, needs, refused, error }] of Object.entries(OPTIONS)) {
  const getter = option === 'bundle' ? 'bundleMode' : option
  const variable = `EXODUS_STASIS_${env}`
  const varsOf = (set) => ({ [variable]: String(set) })
  const file = { [option]: value }

  test(`Config ${option}: ${unset} by default, or as an option or ${variable} sets it, which must agree`, (t) => {
    const read = (options, vars) => configOf({ ...needs, ...options }, vars)[getter]
    t.assert.equal(read(), unset)
    t.assert.equal(read({ [option]: value }), value)
    t.assert.equal(read({ [option]: other }), other)
    t.assert.equal(read({}, varsOf(value)), value)
    t.assert.equal(read({ [option]: value }, varsOf(value)), value)
    for (const [set, given] of [[value, other], [other, value]]) t.assert.throws(() => read({ [option]: given }, varsOf(set)), ENV_CONFLICT, `${given}`)
    for (const bad of refused) t.assert.throws(() => read({ [option]: bad }), error, `${bad}`)
  })

  if (!NOT_IN_THE_FILE.has(option)) {
    test(`loadConfig ${option}: as stasis.config.json sets it, which must agree with an option and ${variable}, or as it was`, (t) => {
      const read = (json, options, vars) => loaded(json, { ...needs, ...options }, vars)[getter]
      t.assert.equal(read({}), unset)
      t.assert.equal(read(file), value)
      for (const set of [[{ [option]: value }], [{}, varsOf(value)]]) {
        t.assert.equal(read(file, ...set), value)
        t.assert.equal(read({}, ...set), value, 'a file without the key keeps it')
      }
      t.assert.throws(() => read(file, { [option]: other }), FILE_CONFLICT)
      t.assert.throws(() => read(file, {}, varsOf(other)), FILE_CONFLICT)
      // The file's lock can only be frozen: it refuses the others as such, below.
      if (option === 'lock') return
      t.assert.throws(() => read({ [option]: other }, { [option]: value }), FILE_CONFLICT)
      t.assert.throws(() => read({ [option]: other }, {}, varsOf(value)), FILE_CONFLICT)
      for (const bad of refused) t.assert.throws(() => read({ [option]: bad }), error, `${bad}`)
    })
  }

  if (NOT_FOR_A_PLUGIN.has(option)) {
    test(`validatePluginOptions rejects ${option}, which is no plugin option, whatever its value`, (t) => {
      for (const given of [value, ...refused]) {
        t.assert.throws(() => validatePluginOptions('Plug', { [option]: given }), new RegExp(`Unknown Plug options: ${option}`, 'u'), `${given}`)
      }
    })
  } else {
    test(`a plugin's ${option} is validated as Config's, and must be the active Config's`, (t) => {
      validatePluginOptions('Plug', { [option]: value })
      for (const bad of refused) t.assert.throws(() => validatePluginOptions('Plug', { [option]: bad }), error, `${bad}`)
      for (const [active, conflicting] of [[value, other], [other, value]]) {
        const c = configOf({ ...needs, [option]: active })
        assertOptionsMatchConfig(c, { [option]: active })
        t.assert.throws(() => assertOptionsMatchConfig(c, { [option]: conflicting }), /Plugin options conflict with active stasis state/)
      }
    })
  }
}

test('a plugin may set no option, or several', () => {
  const options = { scope: 'node_modules', lock: 'frozen', bundle: 'load', bundleFile: '/tmp/x.br', debug: true }
  for (const given of [{}, options, { bundle: 'load' }]) {
    validatePluginOptions('Plug', given)
    assertOptionsMatchConfig(configOf(options), given)
  }
  validatePluginOptions('Plug', { bundle: 'frozen' })
})

test('Config, loadConfig and validatePluginOptions reject an unknown key', (t) => {
  t.assert.throws(() => configOf({ bogus: 'x' }), /Unknown Config options: bogus/)
  t.assert.throws(() => loaded({ bogus: 'x' }), { code: 'ERR_ASSERTION' })
  t.assert.throws(() => validatePluginOptions('StasisFoo', { bogus: 1 }), /Unknown StasisFoo options: bogus/)
})

test('loadConfig rejects malformed JSON', (t) => {
  t.assert.throws(() => configOf().loadConfig('not json'), { name: 'SyntaxError' })
})

test('loadConfig can be called twice and applies the latest values', (t) => {
  const c = loaded({ scope: 'node_modules' })
  t.assert.equal(c.scope, 'node_modules')
  c.loadConfig('{"scope":"full"}')
  t.assert.equal(c.scope, 'full')
})

test('Config treats an empty-string path/mode option as unset, so loadConfig sees no phantom override', (t) => {
  const c = configOf({ scope: '', bundleFile: '' })
  t.assert.equal(c.scope, 'full')
  t.assert.equal(c.bundleFile, undefined)
  c.loadConfig('{"scope":"node_modules","bundleFile":"dist/code.br"}')
  t.assert.equal(c.scope, 'node_modules')
  t.assert.equal(c.bundleFile, 'dist/code.br')
})

// A truthiness parse would turn a toggle on by 'no' or 'off', or by '0'. shardSignalFlush, by which StasisMetro has its
// build's children flush on SIGTERM, is the env's alone.
for (const [toggle, env] of [...['debug', 'childProcess', 'packageJSON'].map((key) => [key, OPTIONS[key].env]), ['shardSignalFlush', 'SHARD_SIGNAL_FLUSH']]) {
  const variable = `EXODUS_STASIS_${env}`
  test(`Config ${toggle} is set by ${variable} '1' or 'true', unset by '0', 'false', '' or none, and refuses another`, (t) => {
    t.assert.equal(configOf()[toggle], false)
    for (const [text, expected] of [['1', true], ['true', true], ['0', false], ['false', false], ['', false]]) {
      t.assert.equal(configOf({}, { [variable]: text })[toggle], expected, `'${text}'`)
    }
    for (const text of ['yes', 'no']) {
      t.assert.throws(() => configOf({}, { [variable]: text }), { name: 'RangeError', message: `${variable} must be ''/'0'/'false' or '1'/'true' (got '${text}')` })
    }
  })
}

test('Config takes no shardSignalFlush option, and loadConfig no such key', (t) => {
  t.assert.throws(() => configOf({ shardSignalFlush: true }), /Unknown Config options: shardSignalFlush/)
  t.assert.throws(() => loaded({ shardSignalFlush: true }), { code: 'ERR_ASSERTION' })
})

// --- Modes ------------------------------------------------------------------------

// The flags each mode sets; the others are false.
const LOCKS = {
  none: [],
  ignore: ['ignoreLockfile'],
  add: ['useLockfile', 'writeLockfile'],
  replace: ['useLockfile', 'writeLockfile', 'replaceLockfile'],
  frozen: ['useLockfile', 'frozen'],
}
// `bundle`: content is in play. frozen verifies what it reads from disk, so neither loads nor writes the bundle.
const BUNDLES = {
  none: [],
  ignore: ['ignoreBundle'],
  add: ['bundle', 'writeBundle'],
  replace: ['bundle', 'writeBundle', 'replaceBundle'],
  load: ['bundle', 'loadBundle'],
  frozen: ['bundle', 'frozenBundle'],
}
const FLAGS = [...new Set([LOCKS, BUNDLES].flatMap((modes) => Object.values(modes).flat()))]

for (const [lock, lockFlags] of Object.entries(LOCKS)) {
  test(`Config lock=${lock} sets its flags alone beside those of each bundle mode it goes with`, (t) => {
    for (const [bundle, bundleFlags] of Object.entries(BUNDLES)) {
      if (lock === 'none' && bundle === 'none') {
        t.assert.throws(() => configOf({ lock, bundle }), { name: 'RangeError', message: /needs a lockfile or a bundle/ })
      } else if (bundle === 'load' && lockFlags.includes('writeLockfile')) {
        t.assert.throws(() => configOf({ lock, bundle }), { name: 'RangeError', message: /bundle=load is incompatible with lock/ })
      } else {
        const c = configOf({ lock, bundle })
        const set = new Set([...lockFlags, ...bundleFlags])
        t.assert.deepStrictEqual([c.lock, c.bundleMode], [lock, bundle])
        t.assert.deepStrictEqual(FLAGS.map((flag) => [flag, c[flag]]), FLAGS.map((flag) => [flag, set.has(flag)]), `bundle=${bundle}`)
      }
    }
  })
}

test('Config refuses lock=none, or bundle=load, beside the default of the other', (t) => {
  t.assert.throws(() => configOf({ lock: 'none' }), { name: 'RangeError', message: /needs a lockfile or a bundle/ })
  t.assert.throws(() => configOf({ bundle: 'load' }), { name: 'RangeError', message: /bundle=load is incompatible with lock/ })
})

test('Config scope=full sets `full`, and `values` hold the scope alone', (t) => {
  for (const [c, scope] of [[configOf(), 'full'], [configOf({ packageJSON: true }), 'full'], [configOf({ scope: 'node_modules' }), 'node_modules'], [loaded({ scope: 'node_modules' }), 'node_modules']]) {
    t.assert.equal(c.full, scope === 'full')
    t.assert.deepStrictEqual(c.values, { scope })
  }
})

// A stasis.config.json can pin a run's lockfile frozen, and set no other mode: a run that writes,
// loads or ignores is given its modes explicitly (flags, env, options).
test('loadConfig refuses any lock but frozen, and any bundle', (t) => {
  for (const lock of ['none', 'ignore', 'add', 'replace', 'thawed', '']) {
    t.assert.throws(() => loaded({ lock }), /^Error: stasis\.config\.json: lock can only be 'frozen'/, JSON.stringify(lock))
  }
  for (const bundle of ['none', 'ignore', 'add', 'replace', 'load', 'frozen', 'maybe']) {
    t.assert.throws(() => loaded({ bundle }, { bundle: 'add' }), /^Error: stasis\.config\.json: bundle can not be set here/, bundle)
  }
})

test('loadConfig lock=frozen composes with an explicit bundle mode', (t) => {
  const add = loaded({ lock: 'frozen' }, { bundle: 'add' })
  t.assert.deepStrictEqual([add.frozen, add.useLockfile, add.writeLockfile, add.writeBundle], [true, true, false, true])
  t.assert.equal(loaded({ lock: 'frozen' }, { lock: 'frozen', bundle: 'load' }).loadBundle, true)
})

// --- What an option needs beside it ------------------------------------------------

test('resourcesBundleFile requires an active bundle mode, which bundleFile does not', (t) => {
  const error = /resourcesBundleFile requires an active bundle mode/
  for (const bundle of [undefined, 'ignore']) {
    t.assert.throws(() => configOf({ bundle, resourcesBundleFile: '/tmp/res.br' }), error, bundle)
    t.assert.throws(() => loaded({ resourcesBundleFile: '/tmp/res.br' }, { bundle }), error, bundle)
    t.assert.equal(loaded({ bundleFile: 'bundle.br' }, { bundle }).bundleFile, 'bundle.br', bundle)
  }
  // It needs no bundleFile beside it.
  t.assert.equal(loaded({ resourcesBundleFile: 'res.br' }, { bundle: 'add' }).resourcesBundleFile, 'res.br')
  t.assert.equal(configOf({ bundle: 'add', resourcesBundleFile: '/tmp/res.br' }).resourcesBundleFile, '/tmp/res.br')
})

test('lockFile requires an active lock mode', (t) => {
  for (const modes of [{ lock: 'none', bundle: 'load', bundleFile: '/tmp/x.br' }, { lock: 'ignore' }]) {
    t.assert.throws(() => configOf({ ...modes, lockFile: '/tmp/my.lock.json' }), /lockFile requires an active lock mode/, modes.lock)
  }
})

test('fs requires bundle=(add|replace|load)', (t) => {
  for (const bundle of ['add', 'replace', 'load']) {
    for (const fs of ['sync', 'async']) {
      t.assert.equal(configOf({ lock: 'frozen', bundle, fs }).fs, fs, bundle)
      t.assert.equal(loaded({ lock: 'frozen', fs }, { lock: 'frozen', bundle }).fs, fs, bundle)
    }
  }
  // Nothing to capture into, or to serve from.
  for (const bundle of [undefined, 'none', 'ignore', 'frozen']) {
    t.assert.throws(() => configOf({ bundle, fs: 'sync' }), /fs requires bundle=\(add\|replace\|load\)/, bundle)
    t.assert.throws(() => loaded({ fs: 'sync' }, { bundle }), /fs requires bundle=\(add\|replace\|load\)/, bundle)
  }
})

// The bundle, written after the lockfile, would silently clobber it.
test('lockFile, bundleFile and resourcesBundleFile must each be another file, however its path is spelled', (t) => {
  for (const [paths, error] of [
    [{ bundleFile: '/tmp/x.br', resourcesBundleFile: '/tmp/x.br' }, /resourcesBundleFile '\/tmp\/x\.br' targets the same file as bundleFile/],
    [{ bundleFile: '/tmp/sub/x.br', resourcesBundleFile: '/tmp/sub/./x.br' }, /targets the same file as bundleFile/],
    [{ lockFile: '/tmp/x.br', bundleFile: '/tmp/x.br' }, /bundleFile '\/tmp\/x\.br' targets the same file as lockFile/],
    [{ lockFile: '/tmp/x.br', bundleFile: '/tmp/y.br', resourcesBundleFile: '/tmp/x.br' }, /resourcesBundleFile '\/tmp\/x\.br' targets the same file as lockFile/],
  ]) {
    t.assert.throws(() => configOf({ lock: 'add', bundle: 'add', ...paths }), error)
  }
})

test('Config format must agree with bundleFile', (t) => {
  const modes = { bundle: 'load', lock: 'none' }
  t.assert.equal(configOf({ ...modes, format: 'tgz', bundleFile: 'dist/app.stasis.tgz' }).format, 'tgz')
  // A State that writes refuses a .stasis.tgz (run-tgz.test.js), not Config: a build's State writes nothing.
  t.assert.equal(configOf({ bundle: 'replace', lock: 'none', format: 'tgz', bundleFile: 'app.stasis.tgz' }).format, 'tgz')
  const notTgz = { message: "format=tgz, but 'app.br' isn't a .stasis.tgz" }
  t.assert.throws(() => configOf({ ...modes, format: 'tgz', bundleFile: 'app.br' }), notTgz)
  t.assert.throws(() => loaded({ format: 'tgz', bundleFile: 'app.br' }, modes), notTgz)
  t.assert.throws(() => configOf({ ...modes, format: 'br', bundleFile: 'app.stasis.tgz' }), { message: "format=br, but 'app.stasis.tgz' is a .stasis.tgz" })
})

// --- brotliQuality ----------------------------------------------------------------

test('Config brotliQuality takes the edges of its range, 0 and 11', (t) => {
  // 0 is falsy: no truthiness shortcut may drop it.
  for (const brotliQuality of [0, 11]) t.assert.equal(configOf({ brotliQuality }).brotliQuality, brotliQuality)
})

test('Config brotliQuality env takes a canonical integer 0..11 alone, and "" as unset', (t) => {
  const read = (text) => configOf({}, { EXODUS_STASIS_BROTLI_QUALITY: text }).brotliQuality
  t.assert.equal(read(''), undefined)
  // Number() takes all but 'max', and '   ' as 0.
  for (const text of ['max', '12', '5.0', '05', '   ', ' 5 ', '0x5', '5e0', '+5']) {
    t.assert.throws(() => read(text), { name: 'RangeError', message: `EXODUS_STASIS_BROTLI_QUALITY must be an integer 0..11 (got '${text}')` })
  }
})

// --- resources --------------------------------------------------------------------

test('Config resources: a Set of extensions and filenames, empty by default, that rejects a code extension', (t) => {
  t.assert.deepStrictEqual(configOf().resources, new Set())
  t.assert.deepStrictEqual(configOf({ resources: ['.PNG', 'svg', 'LICENSE'] }).resources, new Set(['png', 'svg', 'license']))
  t.assert.throws(() => configOf({ resources: ['js'] }), /is a code extension/)
})

test('Config resources: the env var, comma-separated, is held to agree with an option or stasis.config.json in any order', (t) => {
  const vars = { EXODUS_STASIS_RESOURCES: 'png, svg' }
  for (const options of [{}, { resources: ['svg', 'png'] }]) t.assert.deepStrictEqual(configOf(options, vars).resources, new Set(['png', 'svg']))
  t.assert.throws(() => configOf({ resources: ['png'] }, vars), ENV_CONFLICT)
  t.assert.throws(() => loaded({ resources: ['svg'] }, {}, vars), FILE_CONFLICT)
})

// --- What json holds --------------------------------------------------------------

test('json is a stasis.config.json of the scope, a frozen lock and the resources alone, as loadConfig reads back', (t) => {
  const jsonOf = (options) => configOf(options).json
  const SCOPE_ALONE = '{\n  "scope": "full"\n}\n'
  t.assert.equal(jsonOf(), SCOPE_ALONE)
  for (const [option, { value, needs }] of Object.entries(OPTIONS)) {
    if (option !== 'scope' && option !== 'lock') t.assert.equal(jsonOf({ ...needs, [option]: value }), SCOPE_ALONE, option)
  }
  t.assert.equal(jsonOf({ lock: 'none', bundle: 'frozen' }), SCOPE_ALONE)
  t.assert.equal(jsonOf({ lock: 'replace', bundle: 'replace' }), SCOPE_ALONE)
  t.assert.deepStrictEqual(JSON.parse(jsonOf({ lock: 'frozen', bundle: 'load' })), { scope: 'full', lock: 'frozen' })

  const { json } = loaded({ scope: 'node_modules', lock: 'frozen', resources: ['svg', 'png', 'LICENSE'] }, { bundle: 'load', lock: 'frozen' })
  t.assert.deepStrictEqual(JSON.parse(json), { scope: 'node_modules', lock: 'frozen', resources: ['license', 'png', 'svg'] })
  const c = loaded(JSON.parse(json))
  t.assert.deepStrictEqual([c.scope, c.frozen, c.resources], ['node_modules', true, new Set(['license', 'png', 'svg'])])
})

// --- What stasis.config.json alone sets -------------------------------------------

const extraOf = (extra) => loaded({ extra }).extra

test('Config extra: empty by default, set by stasis.config.json alone, and never serialized', (t) => {
  t.assert.deepStrictEqual(configOf().extra, [])
  t.assert.deepStrictEqual(loaded({ scope: 'full' }).extra, [])
  const c = loaded({ extra: ['a.js', 'b/', 'c/*.png'] })
  t.assert.deepStrictEqual(c.extra, ['a.js', 'b/', 'c/*.png', 'stasis.config.json'])
  t.assert.deepStrictEqual(JSON.parse(c.json), { scope: 'full' })
  t.assert.throws(() => configOf({ extra: ['a.js'] }), /Unknown Config options: extra/)
})

test('Config extra: rejects a non-array, a non-string or empty entry, and a path out of the root', (t) => {
  for (const extra of ['a.js', 1, [1], [''], ['../x'], ['a/../../x'], ['/abs/x'], ['!'], ['!../x'], ['!/abs/x']]) {
    t.assert.throws(() => extraOf(extra), /stasis\.config\.json: extra/, JSON.stringify(extra))
  }
  const within = ['./a.js', 'b/../c/*.png', '!ios/Pods', '!**/xcuserdata']
  t.assert.deepStrictEqual(extraOf(within), [...within, 'stasis.config.json'])
})

test('Config extra: names stasis.config.json itself, unless an entry names it or `!stasis.config.json` leaves it out', (t) => {
  // Set at all, even to no entries: the config travels with what it adds.
  t.assert.deepStrictEqual(extraOf([]), ['stasis.config.json'])
  // Named already, or excluded, as expandExtra matches it: no `./`, no trailing `/`.
  for (const extra of [['stasis.config.json', 'a.js'], ['./stasis.config.json'], ['a.js', '!stasis.config.json'], ['!./stasis.config.json/']]) {
    t.assert.deepStrictEqual(extraOf(extra), extra, JSON.stringify(extra))
  }
  // Another file of that name, or an exclusion that only matches it as a glob: still added (a glob
  // exclusion takes it out again when the entries expand).
  for (const extra of [['src/stasis.config.json'], ['!*.json'], ['!src/stasis.config.json']]) {
    t.assert.deepStrictEqual(extraOf(extra), [...extra, 'stasis.config.json'], JSON.stringify(extra))
  }
})

for (const key of ['production', 'installDevDependencies', 'lazyDependencies', 'generatePrisma']) {
  test(`Config ${key}: taken by stasis.config.json as a boolean alone, changing nothing a run does, and never serialized`, (t) => {
    for (const value of [true, false]) {
      const c = loaded({ scope: 'node_modules', [key]: value })
      t.assert.equal(c.scope, 'node_modules')
      t.assert.deepStrictEqual(JSON.parse(c.json), { scope: 'node_modules' })
    }
    for (const value of ['false', 0, null, ['dev']]) {
      t.assert.throws(() => loaded({ [key]: value }), { message: `stasis.config.json: ${key} must be true or false, got ${JSON.stringify(value)}` })
    }
    t.assert.throws(() => configOf({ [key]: false }), new RegExp(`Unknown Config options: ${key}`, 'u'))
  })
}
