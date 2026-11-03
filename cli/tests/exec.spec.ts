import assert from 'node:assert/strict'
import { realpath, rm } from 'node:fs/promises'
import { test } from 'node:test'

import { realExec } from '../src/exec.ts'
import { tmp } from './helpers.ts'

// The real probe runner is the only place the CLI touches the outside world.
// It must be sandboxed to the injected home, not the process's real one.
const PATH = '/usr/bin:/bin'

test('realExec reports a missing binary as exit 127 instead of throwing', async t => {
  const home = await tmp('exec-')
  t.after(() => rm(home, { recursive: true, force: true }))
  const exec = realExec({ home, env: { PATH } })
  const r = await exec(['definitely-not-a-binary-here', '--version'])
  assert.equal(r.code, 127)
})

test('realExec kills a probe that overruns its timeout and reports exit 124', async t => {
  const home = await tmp('exec-')
  t.after(() => rm(home, { recursive: true, force: true }))
  const exec = realExec({ home, env: { PATH } })
  const started = Date.now()
  const r = await exec(['sleep', '30'], { timeoutMs: 300 })
  assert.equal(r.code, 124)
  assert.ok(Date.now() - started < 5_000, 'timeout did not fire')
})

test('realExec runs probes inside the injected home with a scrubbed environment', async t => {
  const home = await tmp('exec-')
  t.after(() => rm(home, { recursive: true, force: true }))
  const exec = realExec({
    home,
    env: {
      PATH,
      HOME: '/real/home/must/not/leak',
      CLAUDE_CONFIG_DIR: '/real/claude',
      CODEX_HOME: '/real/codex',
      XDG_CONFIG_HOME: '/real/xdg',
      ANTHROPIC_AUTH_TOKEN: 'must-not-reach-children',
      LANG: 'en_US.UTF-8',
    },
  })
  const r = await exec(['sh', '-c', 'printf "%s|%s|%s|%s|%s|%s" "$HOME" "$PWD" "${CLAUDE_CONFIG_DIR-unset}" "${CODEX_HOME-unset}" "${XDG_CONFIG_HOME-unset}" "${ANTHROPIC_AUTH_TOKEN-unset}"'])
  assert.equal(r.code, 0)
  const [h, pwd, claude, codex, xdg, token] = r.stdout.split('|')
  assert.equal(h, home)
  // macOS resolves /var to /private/var when the shell initializes PWD.
  assert.equal(await realpath(pwd!), await realpath(home))
  assert.equal(claude, 'unset')
  assert.equal(codex, 'unset')
  assert.equal(xdg, 'unset')
  assert.equal(token, 'unset')
})
