import assert from 'node:assert/strict'
import { chmod, lstat, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { test } from 'node:test'

import { init } from '../src/init.ts'
import { install } from '../src/install.ts'
import { MANIFEST_FILE, readManifest } from '../src/manifest.ts'
import { exists, GOOD_EXEC, isolatedGit, json, put, SECRET, seedHome, text, tmp, TOKEN } from './helpers.ts'

// One source machine, captured once, shared by the install tests.
async function capturedRepo(t: { after: (fn: () => unknown) => void }): Promise<string> {
  const source = await tmp('source-')
  const repo = await tmp('repo-')
  t.after(() => Promise.all([rm(source, { recursive: true, force: true }), rm(repo, { recursive: true, force: true })]))
  await seedHome(source)
  await init({ home: source, repo, exec: GOOD_EXEC })
  return repo
}

const STAMP = /^20261103-100000-[0-9a-f]{6,}$/

test('install reproduces the setup on a clean machine and renders the home path', async t => {
  const repo = await capturedRepo(t)
  const home = await tmp('clean-')
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await install({ home, repo, machine: 'devbox', now: () => new Date('2026-11-03T10:00:00Z') })

  // Files land where they came from, with the token rendered to this machine.
  const claudeMd = await text(home, '.claude/CLAUDE.md')
  assert.ok(claudeMd.includes(`${home}/vault/`), claudeMd)
  assert.ok(!claudeMd.includes(TOKEN))
  const settings = await json(home, '.claude/settings.json')
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, `bash '${home}/.claude/hooks/guard.sh'`)
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, undefined, 'install must not invent the secret')
  assert.equal(settings.env.CLAUDE_CODE_FLAG, '1')
  assert.equal(await text(home, '.agents/skills/figma/SKILL.md'), '---\nname: figma\n---\n')
  assert.ok(await exists(join(home, '.claude/agents/fable-planner.md')))
  assert.ok(await exists(join(home, '.claude/skills/good/SKILL.md')))
  assert.ok(await exists(join(home, '.claude/skills/good/diagram.png')))
  // Literal shell ${HOME} is still literal after the round trip.
  assert.ok((await text(home, '.claude/hooks/literal.sh')).includes('echo "${HOME}/x"'))

  // Own scripts are executable; the hook keeps its bit; a markdown file does not gain one.
  for (const rel of ['.local/bin/astra', '.local/bin/agent-ping', '.claude/hooks/guard.sh']) {
    const st = await lstat(join(home, rel))
    assert.ok(st.isFile() && (st.mode & 0o111) !== 0, `${rel} should be an executable file`)
  }
  assert.equal((await lstat(join(home, '.claude/commands/eod.md'))).mode & 0o111, 0)

  // Nothing from the never-list was created on the target.
  for (const rel of ['.claude/projects', '.claude/history.jsonl', '.claude.json', '.claude/.credentials.json', '.codex']) {
    assert.ok(!(await exists(join(home, rel))), `${rel} appeared on the target`)
  }

  // A clean target needs no backups, and install remembers where the repo is.
  assert.deepEqual(result.backedUp, [])
  assert.equal(result.backupDir, undefined)
  assert.ok(result.written.length > 0)
  const state = await json(home, '.orchestra/state.json')
  assert.equal(state.repo, repo)
  assert.equal(state.machine, 'devbox')

  // Installing again is a no-op: nothing written, nothing backed up.
  const second = await install({ home, repo, machine: 'devbox' })
  assert.deepEqual(second.written, [])
  assert.deepEqual(second.backedUp, [])
  assert.equal(second.unchanged.length, result.written.length)
  assert.ok(!(await exists(join(home, '.orchestra/backups'))), 'backup dir created for a no-op install')
})

test('install backs up conflicting files, merges settings.json and keeps local secrets', async t => {
  const repo = await capturedRepo(t)
  const home = await tmp('busy-')
  t.after(() => rm(home, { recursive: true, force: true }))

  // This machine already has its own config and a secret it added by hand.
  await put(home, '.claude/CLAUDE.md', 'mine, do not lose\n')
  await put(
    home,
    '.claude/settings.json',
    JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'local-' + SECRET }, model: 'old-model', theme: 'light', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] } }),
  )
  await put(home, '.claude/commands/mine.md', 'a local command\n')
  await put(home, '.local/share/cursor-agent/cursor-agent', '#!/bin/sh\n', 0o755)
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await symlink(join(home, '.local/share/cursor-agent/cursor-agent'), join(home, '.local/bin/astra'))

  const result = await install({ home, repo, machine: 'mac', now: () => new Date('2026-11-03T10:00:00Z') })

  // Conflicts are replaced, but the previous content is kept under a collision-proof backup dir.
  assert.ok(result.backupDir, 'no backup dir reported')
  assert.equal(join(result.backupDir, '..'), join(home, '.orchestra/backups'))
  assert.match(basename(result.backupDir), STAMP)
  assert.match(await text(home, '.claude/CLAUDE.md'), /vault/)
  assert.equal(await text(result.backupDir, '.claude/CLAUDE.md'), 'mine, do not lose\n')

  // settings.json is merged: repo keys win, local-only keys (the secret, theme) survive.
  const settings = await json(home, '.claude/settings.json')
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, 'local-' + SECRET)
  assert.equal(settings.env.CLAUDE_CODE_FLAG, '1')
  assert.equal(settings.model, 'opus[1m]')
  assert.equal(settings.theme, 'light')
  assert.ok(settings.hooks.PreToolUse, 'repo hooks missing')
  assert.ok(settings.hooks.Stop, 'local-only hook group dropped')
  assert.equal((await json(result.backupDir, '.claude/settings.json')).model, 'old-model')

  // A symlink in the way is moved to the backup as a symlink; the script becomes a real file.
  const astra = await lstat(join(home, '.local/bin/astra'))
  assert.ok(astra.isFile() && !astra.isSymbolicLink())
  assert.ok((await lstat(join(result.backupDir, '.local/bin/astra'))).isSymbolicLink())

  // Files the repo does not know about are never deleted.
  assert.equal(await text(home, '.claude/commands/mine.md'), 'a local command\n')

  // Backups list the exact paths so the report can show them.
  assert.deepEqual(result.backedUp.map(b => b.path).sort(), [join(home, '.claude/CLAUDE.md'), join(home, '.claude/settings.json'), join(home, '.local/bin/astra')])
  assert.equal((await readdir(join(home, '.orchestra/backups'))).length, 1)

  // A second conflicting install in the same second gets its own directory.
  await writeFile(join(home, '.claude/CLAUDE.md'), 'edited again\n')
  const again = await install({ home, repo, machine: 'mac', now: () => new Date('2026-11-03T10:00:00Z') })
  assert.ok(again.backupDir && again.backupDir !== result.backupDir)
  assert.equal((await readdir(join(home, '.orchestra/backups'))).length, 2)
})

test('install repairs a lost executable bit without a backup', async t => {
  const repo = await capturedRepo(t)
  const home = await tmp('mode-')
  t.after(() => rm(home, { recursive: true, force: true }))
  await install({ home, repo, machine: 'devbox' })
  await chmod(join(home, '.local/bin/astra'), 0o644)

  const result = await install({ home, repo })
  assert.deepEqual(result.written, [join(home, '.local/bin/astra')])
  assert.deepEqual(result.backedUp, [])
  assert.ok(((await lstat(join(home, '.local/bin/astra'))).mode & 0o111) !== 0)
})

test('install remembers the machine: flag, then saved state, then the manifest default', async t => {
  const repo = await capturedRepo(t)
  const manifest = await readManifest(repo)
  manifest.defaultMachine = 'mac'
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(manifest, null, 2))

  const fresh = await tmp('fresh-')
  const known = await tmp('known-')
  t.after(() => Promise.all([rm(fresh, { recursive: true, force: true }), rm(known, { recursive: true, force: true })]))

  assert.equal((await install({ home: fresh, repo })).machine, 'mac')
  assert.equal((await json(fresh, '.orchestra/state.json')).machine, 'mac')

  await install({ home: known, repo, machine: 'devbox' })
  assert.equal((await install({ home: known, repo })).machine, 'devbox', 'a reinstall must not silently change the machine')
  assert.equal((await json(known, '.orchestra/state.json')).machine, 'devbox')
  assert.equal((await install({ home: known, repo, machine: 'laptop' })).machine, 'laptop')
})

test('install refuses to write through a destination that escapes home, before writing anything', async t => {
  const repo = await capturedRepo(t)
  const home = await tmp('escape-')
  const outside = await tmp('outside-')
  t.after(() => Promise.all([rm(home, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]))
  // ~/.claude/hooks already exists as a symlink to a directory outside home.
  await mkdir(join(home, '.claude'), { recursive: true })
  await symlink(outside, join(home, '.claude/hooks'))

  await assert.rejects(install({ home, repo, machine: 'devbox' }), /outside|escape/i)
  assert.deepEqual(await readdir(outside), [])
  assert.ok(!(await exists(join(home, '.claude/CLAUDE.md'))), 'preflight must run before the first write')
  assert.ok(!(await exists(join(home, '.orchestra/state.json'))))
})

test('install from a git url clones into ~/.orchestra/setup with an isolated git', async t => {
  const repo = await capturedRepo(t)
  const home = await tmp('clone-')
  t.after(() => rm(home, { recursive: true, force: true }))

  // `git init` happened in init; commit so there is something to clone.
  await isolatedGit(['add', '-A'], repo)
  await isolatedGit(['commit', '-q', '-m', 'setup'], repo)

  const result = await install({ home, repo: `file://${repo}`, machine: 'devbox' })
  assert.equal(result.repo, join(home, '.orchestra/setup'))
  assert.ok(await exists(join(home, '.orchestra/setup/orchestra.json')))
  assert.ok(await exists(join(home, '.claude/CLAUDE.md')))
  // Executable bits come through the clone (git keeps them) onto the machine.
  assert.ok(((await lstat(join(home, '.claude/hooks/guard.sh'))).mode & 0o111) !== 0)
  assert.equal((await json(home, '.orchestra/state.json')).repo, join(home, '.orchestra/setup'))

  // A second url install does not clobber the clone; it says how to update.
  await assert.rejects(install({ home, repo: `file://${repo}` }), /git -C .*pull/)
})
