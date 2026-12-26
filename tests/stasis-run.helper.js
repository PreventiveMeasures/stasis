import { runCli } from './spawn.helper.js'

// `<cli> <command>` run in `cwd`, `env` over the environment: by succeeds() it must exit 0, and by fails() it must not,
// and print what `stderr` matches. -> its { status, stdout, stderr }
export const assertingRuns = (runner) => ({
  async succeeds(t, cwd, command, env) {
    const r = await runner(command.split(' '), { cwd, env })
    t.assert.equal(r.status, 0, `${command}: ${r.stderr}`)
    return r
  },
  async fails(t, cwd, command, stderr, env) {
    const r = await runner(command.split(' '), { cwd, env })
    t.assert.notEqual(r.status, 0, command)
    t.assert.match(r.stderr, stderr)
    return r
  },
})
export const { succeeds, fails } = assertingRuns(runCli)
