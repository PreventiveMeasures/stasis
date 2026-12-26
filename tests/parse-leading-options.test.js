import { test } from 'node:test'

import { parseLeadingOptions } from '@exodus/stasis-core/util'

// In the bins it is usage(), which exits: this throws, to halt as that does.
const onError = (msg) => {
  throw new Error(`ONERROR:${msg}`)
}
const OUTPUT = { options: { output: { type: 'string', short: 'o' } }, valueFlags: ['--output', '-o'] }
const LOCK = { options: { lock: { type: 'string', default: 'none' } }, valueFlags: ['--lock'] }
const STAT = { options: { stat: { type: 'boolean' }, imports: { type: 'boolean' } } }

for (const [name, argv, { options, valueFlags }, values, positionals] of [
  ['splits the leading options off argv and leaves the positionals behind', ['--output', 'dir', 'bundle.br'], OUTPUT, { output: 'dir' }, ['bundle.br']],
  ['consumes a separate-token value for a short value flag', ['-o', 'dir', 'bundle.br'], OUTPUT, { output: 'dir' }, ['bundle.br']],
  ['accepts the =-form for a long option', ['--output=dir', 'bundle.br'], OUTPUT, { output: 'dir' }, ['bundle.br']],
  ['stops at the first positional so a forwarded child argv survives verbatim (run semantics)', ['--lock', 'add', 'app.js', '--app-flag', '-x'], LOCK, { lock: 'add' }, ['app.js', '--app-flag', '-x']],
  ['honors option defaults when the flag is absent', ['file.js'], { options: LOCK.options }, { lock: 'none' }, ['file.js']],
  ['works with no valueFlags (a boolean-only command like diff)', ['--stat', '--imports', 'a.json', 'b.json'], STAT, { stat: true, imports: true }, ['a.json', 'b.json']],
  ['empty argv yields empty values and leaves argv empty', [], { options: OUTPUT.options }, {}, []],
]) {
  test(name, (t) => {
    t.assert.deepStrictEqual({ ...parseLeadingOptions(argv, options, { valueFlags, onError }) }, values)
    t.assert.deepStrictEqual(argv, positionals, 'argv is mutated in place to hold only the positionals')
  })
}

for (const [name, argv, { options, valueFlags }] of [
  ['routes an unknown-option parse error to onError with an "Error:" prefix', ['--nope', 'file'], { options: { known: { type: 'boolean' } } }],
  ['routes a missing value-flag argument to onError', ['-o'], OUTPUT],
]) {
  test(name, (t) => {
    t.assert.throws(() => parseLeadingOptions(argv, options, { valueFlags, onError }), /ONERROR:Error: /)
  })
}
