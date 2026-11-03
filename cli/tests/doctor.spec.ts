import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import type { DoctorReport } from '../src/doctor.ts'
import { doctor, formatReport } from '../src/doctor.ts'
import { init } from '../src/init.ts'
import { install } from '../src/install.ts'
import type { Check } from '../src/manifest.ts'
import { MANIFEST_FILE, readManifest } from '../src/manifest.ts'
import { byId, fakeExec, GOOD_EXEC, GOOD_TABLE, json, LEAK, put, seedHome, tmp } from './helpers.ts'

const run = promisify(execFile)
// The shipped entry point imports the compiled ../dist, so this needs `npm run build` first.
const BIN = new URL('../bin/orchestra.js', import.meta.url).pathname

// Explicit checks a user would write, covering every v1 check type and both
// kinds of machine override (mac-only required, mac-only optional).
const CHECKS: Check[] = [
  { id: 'cli:claude', type: 'cli', bin: 'claude', min: '2.1.286', fix: 'curl -fsSL https://claude.ai/install.sh | bash' },
  { id: 'cli:codex', type: 'cli', bin: 'codex', min: '0.153.4', fix: 'npm i -g @openai/codex' },
  { id: 'login:gh', type: 'command', run: ['gh', 'auth', 'status'], fix: 'gh auth login' },
  { id: 'mcp:linear', type: 'mcp', name: 'linear', fix: 'claude mcp add --transport http linear https://mcp.linear.app/mcp' },
  { id: 'pin:fable', type: 'grep', path: '~/.claude/agents/fable-planner.md', pattern: '^model: claude-fable-5-1$' },
  { id: 'app:chrome', type: 'file', path: '~/Applications/Chrome.app', machines: ['mac'], fix: 'brew install --cask google-chrome' },
  { id: 'vault', type: 'file', path: '~/vault', machines: ['mac'], required: false, fix: 'link the Obsidian vault at ~/vault' },
]

// Capture a source machine, install onto a fresh one, swap in the checks above.
async function installed(t: { after: (fn: () => unknown) => void }, machine: string, checks: Check[] = CHECKS): Promise<{ home: string; repo: string }> {
  const source = await tmp('source-')
  const repo = await tmp('repo-')
  const home = await tmp('target-')
  t.after(() => Promise.all([source, repo, home].map(d => rm(d, { recursive: true, force: true }))))
  await seedHome(source)
  await init({ home: source, repo, exec: GOOD_EXEC })
  const manifest = await readManifest(repo)
  manifest.checks = checks
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(manifest, null, 2))
  await install({ home, repo, machine })
  return { home, repo }
}

test('doctor scores a machine: failures listed with fixes, mac-only items are n/a on devbox', async t => {
  const { home, repo } = await installed(t, 'devbox')
  // codex too old, gh signed out; the secret was never added on this machine.
  const exec = fakeExec({ ...GOOD_TABLE, 'codex --version': { code: 0, stdout: 'codex-cli 0.150.0\n' }, 'gh auth status': { code: 1, stderr: 'You are not logged into any GitHub hosts.\n' } })

  const report = await doctor({ home, repo, exec, env: { PATH: `${home}/.local/bin:/usr/bin` } })
  const r = byId(report)

  assert.equal(report.machine, 'devbox', 'machine comes from state.json written by install')
  assert.equal(r['cli:claude']?.status, 'pass')
  assert.equal(r['cli:codex']?.status, 'fail')
  assert.match(r['cli:codex']?.detail ?? '', /0\.150\.0/)
  assert.match(r['cli:codex']?.detail ?? '', /0\.153\.4/)
  assert.equal(r['cli:codex']?.fix, 'npm i -g @openai/codex')
  assert.equal(r['login:gh']?.status, 'fail')
  assert.equal(r['login:gh']?.fix, 'gh auth login')
  assert.equal(r['mcp:linear']?.status, 'pass')
  assert.equal(r['pin:fable']?.status, 'pass')
  assert.equal(r['app:chrome']?.status, 'na')
  assert.equal(r['vault']?.status, 'na')

  // Auto checks: one per installed tree entry, one per needed secret, PATH for bin.
  const trees = report.results.filter(x => x.type === 'tree')
  assert.ok(trees.length >= 12, `expected a tree check per include entry, got ${trees.length}`)
  assert.ok(trees.every(x => x.status === 'pass'), JSON.stringify(trees.filter(x => x.status !== 'pass')))
  assert.equal(r['secret:ANTHROPIC_AUTH_TOKEN']?.status, 'fail')
  assert.equal(r['secret:ANTHROPIC_AUTH_TOKEN']?.required, true)
  assert.match(r['secret:ANTHROPIC_AUTH_TOKEN']?.fix ?? '', /settings\.json/)
  assert.equal(r['path:bin']?.status, 'pass')

  const failed = report.results.filter(x => x.status === 'fail').map(x => x.id).sort()
  assert.deepEqual(failed, ['cli:codex', 'login:gh', 'secret:ANTHROPIC_AUTH_TOKEN'])
  const na = report.results.filter(x => x.status === 'na').map(x => x.id).sort()
  assert.deepEqual(na, ['app:chrome', 'vault'])

  // Score counts applicable checks only: n/a is in neither numerator nor denominator.
  assert.equal(report.na, 2)
  assert.equal(report.total, report.results.length - 2)
  assert.equal(report.passed, report.total - 3)
  assert.equal(report.ok, false)
})

test('doctor on mac: optional failures do not block, the secret can come from the environment', async t => {
  const { home, repo } = await installed(t, 'mac')
  await mkdir(join(home, 'Applications/Chrome.app'), { recursive: true })
  // No ~/vault on this machine: optional, so reported but not blocking.

  const report = await doctor({ home, repo, exec: GOOD_EXEC, env: { PATH: `${home}/.local/bin:/usr/bin`, ANTHROPIC_AUTH_TOKEN: 'from-shell' } })
  const r = byId(report)
  assert.equal(report.machine, 'mac')
  assert.equal(r['app:chrome']?.status, 'pass')
  assert.equal(r['vault']?.status, 'fail')
  assert.equal(r['vault']?.required, false)
  assert.equal(r['secret:ANTHROPIC_AUTH_TOKEN']?.status, 'pass')
  assert.equal(report.na, 0)
  assert.equal(report.passed, report.total - 1)
  assert.equal(report.ok, true, 'an optional failure must not fail the run')

  // --machine overrides what install recorded.
  const asDevbox = await doctor({ home, repo, machine: 'devbox', exec: GOOD_EXEC, env: { PATH: `${home}/.local/bin`, ANTHROPIC_AUTH_TOKEN: 'x' } })
  assert.equal(byId(asDevbox)['vault']?.status, 'na')
  assert.equal(asDevbox.ok, true)
  assert.equal(asDevbox.passed, asDevbox.total)
})

test('doctor sees content drift, missing entries, lost exec bits, and bin off PATH as optional', async t => {
  const { home, repo } = await installed(t, 'devbox')
  await writeFile(join(home, '.claude/CLAUDE.md'), 'edited locally\n')
  await rm(join(home, '.claude/commands'), { recursive: true })
  await chmod(join(home, '.local/bin/astra'), 0o644)

  const report = await doctor({ home, repo, exec: GOOD_EXEC, env: { PATH: '/usr/bin', ANTHROPIC_AUTH_TOKEN: 'x' } })
  const r = byId(report)
  assert.equal(r['tree:claude/CLAUDE.md']?.status, 'fail')
  assert.match(r['tree:claude/CLAUDE.md']?.detail ?? '', /differs/)
  assert.match(r['tree:claude/CLAUDE.md']?.fix ?? '', /orchestra install/)
  assert.equal(r['tree:claude/commands']?.status, 'fail')
  assert.match(r['tree:claude/commands']?.detail ?? '', /missing/)
  assert.equal(r['tree:bin/astra']?.status, 'fail')
  assert.match(r['tree:bin/astra']?.detail ?? '', /executable|mode/)
  assert.equal(r['tree:claude/settings.json']?.status, 'pass', 'merged file: repo keys present means pass')
  assert.equal(r['path:bin']?.status, 'fail')
  assert.equal(r['path:bin']?.required, false)
  assert.equal(report.ok, false)
})

test('doctor never echoes secrets or unbounded output from probe commands', async t => {
  const { home, repo } = await installed(t, 'devbox', [
    { id: 'login:gh', type: 'command', run: ['gh', 'auth', 'status'], fix: 'gh auth login' },
    { id: 'noisy', type: 'command', run: ['noisy'] },
  ])
  const exec = fakeExec({
    'gh auth status': { code: 1, stderr: `error: token ${LEAK} rejected for https://bot:hunter2hunter2@github.com\n` },
    noisy: { code: 1, stdout: 'x'.repeat(10_000) },
  })
  const report = await doctor({ home, repo, exec, env: { PATH: '/usr/bin', ANTHROPIC_AUTH_TOKEN: 'x' } })
  const r = byId(report)
  const serialized = JSON.stringify(report)
  assert.ok(!serialized.includes(LEAK), 'token leaked into the report')
  assert.ok(!serialized.includes('hunter2hunter2'), 'url credential leaked into the report')
  assert.match(r['login:gh']?.detail ?? '', /\[redacted\]/)
  assert.ok((r['noisy']?.detail ?? '').length <= 240, 'detail not capped')
  assert.ok(!(r['noisy']?.detail ?? '').includes('\n'), 'detail must be one line')
})

test('doctor rejects a manifest from the future', async t => {
  const { home, repo } = await installed(t, 'devbox')
  const manifest = await readManifest(repo)
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify({ ...manifest, schema: 99 }))
  await assert.rejects(doctor({ home, repo, exec: GOOD_EXEC }), /schema/)
})

test('the built orchestra binary prints a score, honours --json and exits nonzero on required failures', async t => {
  const { home, repo } = await installed(t, 'devbox')
  // An empty PATH: every real CLI is missing, which is the honest state of a brand-new machine.
  const env = { HOME: home, PATH: join(home, 'nowhere') }

  const human = await run(process.execPath, [BIN, 'doctor', '--repo', repo], { env }).catch(e => e)
  assert.equal(human.code, 1, human.stderr)
  assert.match(human.stdout, /\b\d+\/\d+ ready\b/)
  assert.match(human.stdout, /cli:claude/)
  assert.match(human.stdout, /n\/a/)

  const asJson = await run(process.execPath, [BIN, 'doctor', '--repo', repo, '--machine', 'mac', '--json'], { env }).catch(e => e)
  assert.equal(asJson.code, 1)
  const report = JSON.parse(asJson.stdout) as DoctorReport
  assert.equal(report.machine, 'mac')
  assert.equal(typeof report.passed, 'number')
  assert.equal(typeof report.total, 'number')
  assert.equal(report.ok, false)
  assert.equal(byId(report)['cli:claude']?.status, 'fail')
  assert.match(byId(report)['cli:claude']?.detail ?? '', /not found/)

  // No repo anywhere: usage error, exit 2, nothing written.
  const lost = await tmp('lost-')
  t.after(() => rm(lost, { recursive: true, force: true }))
  const none = await run(process.execPath, [BIN, 'doctor'], { env: { HOME: lost, PATH: env.PATH }, cwd: lost }).catch(e => e)
  assert.equal(none.code, 2)
  assert.match(none.stderr, /orchestra install|--repo/)

  // The packaged entry point must start without TypeScript on the PATH of a user.
  const help = await run(process.execPath, [BIN, 'help'], { env })
  assert.match(help.stdout, /init/)
  assert.match(help.stdout, /install/)
  assert.match(help.stdout, /doctor/)
})

test('doctor with no explicit checks still scores the auto checks', async t => {
  const { home, repo } = await installed(t, 'devbox', [])
  const settings = await json(home, '.claude/settings.json')
  settings.env.ANTHROPIC_AUTH_TOKEN = 'set-by-hand'
  await put(home, '.claude/settings.json', JSON.stringify(settings, null, 2))

  const report = await doctor({ home, repo, exec: GOOD_EXEC, env: { PATH: `${home}/.local/bin` } })
  assert.ok(report.total >= 13)
  assert.equal(report.passed, report.total)
  assert.equal(report.ok, true)
})

test('doctor lists files init refused as unscored notices that name the allow entry', async t => {
  const home = await tmp('home-')
  const repo = await tmp('repo-')
  t.after(() => Promise.all([home, repo].map(d => rm(d, { recursive: true, force: true }))))
  await seedHome(home)
  // A whole top-level include entry and one file inside an included directory are refused.
  await put(home, '.claude/RTK.md', `# RTK\n\nexport RTK_TOKEN=${LEAK}\n`)
  await put(home, '.claude/skills/good/notes.md', 'DEPLOY_TOKEN=q7Rk2mXv9LpT4wZs\n')
  const quiet = { write: () => true } as unknown as NodeJS.WritableStream
  await init({ home, repo, exec: GOOD_EXEC, stdout: quiet })

  const report = await doctor({ home, repo, exec: GOOD_EXEC, env: { PATH: `${home}/.local/bin` } })
  const r = byId(report)
  for (const id of ['tree:claude/RTK.md', 'tree:claude/skills/good/notes.md']) {
    assert.equal(r[id]?.status, 'warn', id)
    assert.equal(r[id]?.required, false, id)
  }
  assert.equal(r['tree:claude/skills/good/notes.md']?.detail, 'not captured: secret detected (false positive? add "claude/skills/good/notes.md" to "allow")')
  // Notices are not scored: the refused entry does not fail as "not in repo".
  assert.equal(report.warn, 2)
  assert.equal(report.na, 0)
  assert.equal(report.total, report.results.length - 2)
  assert.equal(report.passed, report.total, JSON.stringify(report.results.filter(x => x.status === 'fail')))
  assert.equal(report.ok, true)
  const human = formatReport(report)
  assert.match(human, /^warn  tree:claude\/RTK\.md  not captured: secret detected/m)
  assert.ok(!JSON.stringify(report).includes('q7Rk2mXv9LpT4wZs') && !human.includes(LEAK))
})
