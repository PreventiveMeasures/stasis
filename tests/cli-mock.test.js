import { test } from 'node:test'
import { cpSync, existsSync } from 'node:fs'
import { join } from 'node:path'

import { fixturePath, readBundleJson } from './files.helper.js'
import { fails, succeeds } from './stasis-run.helper.js'
import { withTmp } from './tmp.helper.js'

// Each run is in `app`, a copy of the fixture in `tmp`, which is outside the tree it may write.
const withApp = (fn) => withTmp((t, tmp) => {
  const app = join(tmp, 'app')
  cpSync(fixturePath('cli-run-effects'), app, { recursive: true })
  return fn(t, app, tmp)
})

test('run --mock denies fs/child_process/network side-effects (fail closed) while capturing the import graph', withApp(async (t, app, tmp) => {
  // Two layers deny a write: Node's --permission, and the mock in JS. --permission allows one inside cwd, where the
  // bundle goes, so only the mock keeps that sentinel from being written.
  const sentinel = join(tmp, 'sentinel.txt')
  const incwdSentinel = join(app, 'incwd-sentinel.txt')
  // Exiting 0 also shows that the rejected writes that the fixture never awaits don't crash the run.
  const r = await succeeds(t, app, 'run --lock=none --bundle=add --bundle-file=snapshot.br --mock src/entry.js', {
    STASIS_MOCK_SENTINEL: sentinel,
    STASIS_MOCK_INCWD_SENTINEL: incwdSentinel,
  })
  t.assert.match(r.stderr, /mock: true/)
  // Where both layers deny, the mock does so first, hence its code. The entry ends by awaiting a timer that the mock never
  // resolves, and prints nothing past it: the bundle is written once the loop drains.
  t.assert.equal(r.stdout, [
    ...['fs-destructured', 'spawn', 'worker', 'http', 'net', 'ws', 'chdir', 'open-write', 'open-write-flags', 'write-stream'].map((effect) => `${effect} blocked ERR_STASIS_MOCK_BLOCKED`),
    'open-read NOT BLOCKED',
    'hello, world',
    '',
  ].join('\n'))
  t.assert.ok(!existsSync(sentinel), 'fs write outside cwd must be blocked')
  t.assert.ok(!existsSync(incwdSentinel), 'JS fs/promises mock must block writes even when --allow-fs-write would permit them')

  const bundle = readBundleJson(join(app, 'snapshot.br'))
  t.assert.deepStrictEqual(bundle.entries, ['src/entry.js'])
  t.assert.deepStrictEqual(Object.keys(bundle.sources['.'].files), ['src/entry.js', 'src/hello.js'])
  t.assert.deepStrictEqual(bundle.formats, { 'src/entry.js': 'module', 'src/hello.js': 'module' })
  t.assert.deepStrictEqual(Object.values(bundle.imports), [{ 'src/entry.js': { './hello.js': 'src/hello.js' } }])
}))

for (const [name, flags, stderr] of [
  ['with --bundle=load is rejected (mock is for capture, not replay)', '--bundle=load --bundle-file=/tmp/x.br', /--mock is for capturing imports/],
  // The nearest directory there is would be granted, and that is the root: --permission would then deny nothing.
  ['refuses a --bundle-file whose ancestors do not exist', '--bundle=add --bundle-file=/zzz-no-such-toplevel-9999/foo.br', /no existing parent directory for --bundle-file/],
  ['refuses a --resources-bundle-file whose ancestors do not exist', '--bundle=add --bundle-file=/tmp/stasis-mock-code.br --resources-bundle-file=/zzz-no-such-toplevel-9998/res.br', /no existing parent directory for --resources-bundle-file/],
]) {
  test(`run --mock ${name}`, async (t) => {
    const r = await fails(t, undefined, `run --lock=frozen ${flags} --mock a.js`, stderr)
    t.assert.equal(r.status, 1)
  })
}

test('run --mock writes a --bundle-file under a not-yet-existing directory outside cwd', withApp(async (t, app, tmp) => {
  // --allow-fs-write takes only a path that exists, so the nearest ancestor is what must be granted.
  await succeeds(t, app, 'run --lock=none --bundle=add --bundle-file=../outside/nested/snap.br --mock src/entry.js', { STASIS_MOCK_SENTINEL: join(tmp, 'sentinel.txt') })
  t.assert.ok(existsSync(join(tmp, 'outside', 'nested', 'snap.br')), 'bundle should be written under the freshly-created parent dirs')
}))
