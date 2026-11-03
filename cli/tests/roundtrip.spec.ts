import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { test } from 'node:test'

import { doctor } from '../src/doctor.ts'
import { init } from '../src/init.ts'
import { install } from '../src/install.ts'
import { main } from '../src/main.ts'
import { GOOD_EXEC, seedHome, snapshot, tmp } from './helpers.ts'

// The headline promise: capture on one machine, restore on another, doctor says
// all green, and re-capturing from the restored machine changes nothing.
test('init -> install -> doctor round-trips to a fully ready machine', async t => {
  const source = await tmp('source-')
  const repo = await tmp('repo-')
  const target = await tmp('target-')
  t.after(() => Promise.all([source, repo, target].map(d => rm(d, { recursive: true, force: true }))))
  await seedHome(source)

  await init({ home: source, repo, name: 'owner', exec: GOOD_EXEC })
  const captured = await snapshot(repo)

  await install({ home: target, repo, machine: 'devbox' })
  const report = await doctor({
    home: target,
    exec: GOOD_EXEC,
    env: { PATH: `${target}/.local/bin:/usr/bin`, ANTHROPIC_AUTH_TOKEN: 'provided-on-this-machine' },
  })

  assert.equal(report.repo, repo, 'doctor finds the repo through ~/.orchestra/state.json')
  assert.equal(report.machine, 'devbox')
  assert.equal(report.na, 0)
  assert.equal(report.passed, report.total, JSON.stringify(report.results.filter(r => r.status !== 'pass'), null, 2))
  assert.equal(report.ok, true)

  // Sync direction: on the restored machine, re-capture into the same setup repo.
  // Every file, orchestra.json included (secret requirements, generated checks),
  // must come out byte-identical. This is what v2 sync builds on.
  await init({ home: target, repo, name: 'owner', exec: GOOD_EXEC })
  assert.deepEqual(await snapshot(repo), captured)
})

test('the same flow through the CLI entry point', async t => {
  const source = await tmp('source-')
  const repo = await tmp('repo-')
  const target = await tmp('target-')
  t.after(() => Promise.all([source, repo, target].map(d => rm(d, { recursive: true, force: true }))))
  await seedHome(source)

  const quiet = { write: () => true } as unknown as NodeJS.WritableStream
  assert.equal(await main(['init', '--repo', repo, '--name', 'owner'], { home: source, exec: GOOD_EXEC, stdout: quiet, stderr: quiet }), 0)

  // install never runs manifest commands: a probe runner that would blow up proves it.
  const forbidden = async () => { throw new Error('install must not run probes') }
  const out: string[] = []
  const capture = { write: (s: string) => (out.push(s), true) } as unknown as NodeJS.WritableStream
  assert.equal(await main(['install', repo, '--machine', 'devbox'], { home: target, exec: forbidden, stdout: capture, stderr: capture }), 0)
  assert.match(out.join(''), /orchestra doctor/, 'install should tell the user to run doctor')

  assert.equal(
    await main(['doctor'], { home: target, exec: GOOD_EXEC, env: { PATH: `${target}/.local/bin`, ANTHROPIC_AUTH_TOKEN: 'x' }, stdout: quiet, stderr: quiet }),
    0,
  )
  // Sync is v2: the command exists so the help is honest, and it says so.
  out.length = 0
  assert.equal(await main(['sync'], { home: target, stdout: capture, stderr: capture }), 2)
  assert.match(out.join(''), /v2|orchestra init --repo/)
})
