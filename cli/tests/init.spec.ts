import assert from 'node:assert/strict'
import { chmod, lstat, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { doctor } from '../src/doctor.ts'
import { init } from '../src/init.ts'
import type { Check, Manifest } from '../src/manifest.ts'
import { MANIFEST_FILE, readManifest, SCHEMA } from '../src/manifest.ts'
import { exists, GOOD_EXEC, LEAK, put, SECRET, seedHome, skipGit, snapshot, text, tmp, TOKEN, walk } from './helpers.ts'

// Path segments that may never appear anywhere in a setup repo.
const FORBIDDEN = [
  'projects', 'sessions', 'session-summaries', 'history.jsonl', 'file-history', 'telemetry', 'cache', 'paste-cache',
  'shell-snapshots', 'session-env', 'debug', 'plugins', '.credentials.json', '.claude.json', '__pycache__',
  'node_modules', '.venv', 'synced', '.codex',
]

function checkOf<T extends Check['type']>(m: Manifest, id: string, type: T): Extract<Check, { type: T }> {
  const c = m.checks.find(x => x.id === id)
  assert.ok(c, `missing check ${id}`)
  assert.equal(c.type, type)
  return c as Extract<Check, { type: T }>
}

async function fixture(t: { after: (fn: () => unknown) => void }) {
  const home = await tmp('home-')
  const repo = await tmp('repo-')
  t.after(() => Promise.all([rm(home, { recursive: true, force: true }), rm(repo, { recursive: true, force: true })]))
  await seedHome(home)
  return { home, repo }
}

test('init captures config, never state, caches, credentials or non-image binaries', async t => {
  const { home, repo } = await fixture(t)

  const result = await init({ home, repo, name: 'owner', exec: GOOD_EXEC })

  const files = await walk(repo, skipGit)
  for (const rel of [
    'orchestra.json',
    'claude/CLAUDE.md', 'claude/RTK.md', 'claude/settings.json',
    'claude/agents/fable-planner.md', 'claude/hooks/guard.sh', 'claude/hooks/literal.sh', 'claude/commands/eod.md',
    'claude/skills/good/SKILL.md', 'claude/skills/good/diagram.png', 'claude/skills/heavy/SKILL.md', 'claude/skills/heavy/poetry.lock',
    'claude/scripts/backfill.py',
    'agents/GLOBAL.md', 'agents/skills/figma/SKILL.md', 'agents/.skill-lock.json',
    'bin/astra', 'bin/agent-ping',
  ]) assert.ok(files.includes(rel), `expected ${rel} in repo, got:\n${files.join('\n')}`)

  for (const rel of files) {
    for (const seg of rel.split('/')) {
      assert.ok(!FORBIDDEN.includes(seg), `${rel} leaks state into the repo`)
      assert.ok(!/\.bak/.test(seg) && !/\.before-/.test(seg), `${rel} is a backup file`)
      assert.ok(!/\.log(\.|$)/.test(seg), `${rel} is a log`)
    }
  }
  // Nested .git inside a skill is not the repo's own .git.
  assert.ok(!files.some(f => f.includes('/.git/')), 'nested .git copied')
  // Third-party entries in ~/.local/bin stay out: symlinks, Mach-O, backups.
  for (const bad of ['bin/claude', 'bin/coder', 'bin/devbox.bak-1791961874']) assert.ok(!files.includes(bad), `${bad} captured`)
  // Binary files outside the image/font/pdf allowlist are refused, not copied unscanned.
  assert.ok(!files.includes('claude/skills/heavy/tool.bin'))
  assert.ok(result.skipped.some(s => s.path.endsWith('skills/heavy/tool.bin') && s.reason === 'binary'), JSON.stringify(result.skipped))
  // Executable bits survive into the repo (git keeps them).
  assert.ok(((await lstat(join(repo, 'claude/hooks/guard.sh'))).mode & 0o111) !== 0)
  assert.ok(((await lstat(join(repo, 'claude/commands/eod.md'))).mode & 0o111) === 0)

  assert.deepEqual([...result.binCandidates].sort(), ['agent-ping', 'astra'])
  assert.ok(await exists(join(repo, '.git/HEAD')), 'init should git init the repo')
})

test('init redacts secrets into a needed-secrets list and refuses files that hold credentials', async t => {
  const { home, repo } = await fixture(t)
  // A token, a password assignment and a credential-bearing URL: each file is refused whole.
  await put(home, '.claude/hooks/leak.sh', `#!/bin/bash\nexport GH_TOKEN=${LEAK}\n`, 0o755)
  await put(home, '.claude/hooks/pw.sh', '#!/bin/bash\nPASSWORD=hunter2Xk9mQ2vL7pR4\n', 0o755)
  await put(home, '.claude/commands/db.md', 'Connect with postgres://admin:S3cretPassw0rd@db.internal:5432/app\n')

  const result = await init({ home, repo, exec: GOOD_EXEC })

  const settings = JSON.parse(await text(repo, 'claude/settings.json'))
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, undefined, 'secret env value written to repo')
  assert.equal(settings.env.CLAUDE_CODE_FLAG, '1', 'non-secret env dropped')
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'https://gateway.example')

  const manifest = await readManifest(repo)
  assert.deepEqual(manifest.secrets.map(s => s.env), ['ANTHROPIC_AUTH_TOKEN'])
  assert.deepEqual(result.secrets, ['ANTHROPIC_AUTH_TOKEN'])

  for (const rel of ['claude/hooks/leak.sh', 'claude/hooks/pw.sh', 'claude/commands/db.md']) {
    assert.ok(!(await exists(join(repo, rel))), `${rel} was captured`)
    assert.ok(result.skipped.some(s => s.path.endsWith(rel.replace(/^claude\//, '.claude/')) && s.reason === 'secret'), `${rel} not reported: ${JSON.stringify(result.skipped)}`)
  }
  // Placeholders and variable references are not secrets: literal.sh is kept.
  assert.ok(await exists(join(repo, 'claude/hooks/literal.sh')))

  // Belt and braces: grep the whole repo for the planted values.
  for (const rel of await walk(repo, skipGit)) {
    const body = await readFile(join(repo, rel), 'latin1')
    for (const needle of [SECRET, LEAK, 'hunter2Xk9mQ2vL7pR4', 'S3cretPassw0rd']) assert.ok(!body.includes(needle), `${rel} contains a planted secret`)
  }
})

test('init templates the home directory on path boundaries and leaves literal ${HOME} alone', async t => {
  const { home, repo } = await fixture(t)
  await init({ home, repo, exec: GOOD_EXEC })

  for (const rel of ['claude/CLAUDE.md', 'claude/settings.json', 'claude/commands/eod.md', 'agents/GLOBAL.md']) {
    const body = await text(repo, rel)
    assert.ok(!body.includes(home + '/'), `${rel} still holds the absolute home path`)
  }
  assert.ok((await text(repo, 'claude/CLAUDE.md')).includes(`${TOKEN}/vault/`))
  assert.ok((await text(repo, 'claude/settings.json')).includes(`bash '${TOKEN}/.claude/hooks/guard.sh'`))
  // `~` and `@RTK.md` includes are left exactly as written.
  assert.match(await text(repo, 'claude/CLAUDE.md'), /^@~\/\.agents\/GLOBAL\.md$/m)

  const literal = await text(repo, 'claude/hooks/literal.sh')
  assert.ok(literal.includes('echo "${HOME}/x"'), 'shell ${HOME} was rewritten')
  assert.ok(literal.includes(`ls ${home}x/other`), 'a sibling path sharing the home prefix was templated')
  assert.ok(!literal.includes(`${TOKEN}x/other`))
})

test('init writes a versioned manifest with trees, default checks and MCP names', async t => {
  const { home, repo } = await fixture(t)
  await init({ home, repo, name: 'owner', exec: GOOD_EXEC })

  const manifest = await readManifest(repo)
  assert.equal(manifest.schema, SCHEMA)
  assert.equal(manifest.name, 'owner')
  assert.deepEqual(manifest.trees.map(tr => tr.id), ['claude', 'agents', 'bin'])

  const claude = manifest.trees.find(tr => tr.id === 'claude')!
  assert.equal(claude.to, '~/.claude')
  assert.deepEqual([...claude.include].sort(), ['CLAUDE.md', 'RTK.md', 'agents', 'commands', 'hooks', 'scripts', 'settings.json', 'skills'])
  assert.deepEqual(claude.merge, ['settings.json'])

  const agents = manifest.trees.find(tr => tr.id === 'agents')!
  assert.equal(agents.to, '~/.agents')
  assert.deepEqual([...agents.include].sort(), ['.skill-lock.json', 'GLOBAL.md', 'skills'])

  const bin = manifest.trees.find(tr => tr.id === 'bin')!
  assert.equal(bin.to, '~/.local/bin')
  assert.equal(bin.executable, true)
  assert.deepEqual([...bin.include].sort(), ['agent-ping', 'astra'])

  // Default checks: every CLI the fake machine has, pinned to the version seen,
  // login checks for codex and gh, and the MCP server names (names only).
  const claudeCli = checkOf(manifest, 'cli:claude', 'cli')
  assert.deepEqual(claudeCli, { id: 'cli:claude', type: 'cli', bin: 'claude', min: '2.1.312', fix: claudeCli.fix })
  assert.equal(checkOf(manifest, 'cli:codex', 'cli').min, '0.165.0')
  for (const id of ['cli:rtk', 'cli:gh', 'cli:cursor-agent', 'cli:gemini']) checkOf(manifest, id, 'cli')
  assert.deepEqual(checkOf(manifest, 'login:codex', 'command').run, ['codex', 'login', 'status'])
  assert.deepEqual(checkOf(manifest, 'login:gh', 'command').run, ['gh', 'auth', 'status'])
  assert.deepEqual(checkOf(manifest, 'mcp:linear', 'mcp'), { id: 'mcp:linear', type: 'mcp', name: 'linear' })
  // The MCP server config itself (urls, headers) is never copied.
  assert.ok(!JSON.stringify(manifest).includes('mcp.linear.app'))
  // Nothing time-dependent lives in the manifest, so re-runs are byte-stable.
  assert.ok(!/20\d\d-\d\d-\d\dT/.test(JSON.stringify(manifest)))
})

test('re-running init keeps user edits, secret requirements and checks, and owns each tree directory', async t => {
  const { home, repo } = await fixture(t)
  await init({ home, repo, exec: GOOD_EXEC })

  // The user drops a script from bin and adds a check and a default machine.
  const manifest = await readManifest(repo)
  const bin = manifest.trees.find(tr => tr.id === 'bin')!
  bin.include = bin.include.filter(n => n !== 'agent-ping')
  manifest.checks.push({ id: 'vault', type: 'file', path: '~/vault', machines: ['mac'], required: false, fix: 'link the Obsidian vault' })
  manifest.defaultMachine = 'mac'
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(manifest, null, 2))
  // Meanwhile a skill was deleted, the secret moved to the shell, and someone
  // dropped a stray file into the owned tree directory.
  await rm(join(home, '.claude/skills/good'), { recursive: true })
  const settings = JSON.parse(await text(home, '.claude/settings.json'))
  delete settings.env.ANTHROPIC_AUTH_TOKEN
  await writeFile(join(home, '.claude/settings.json'), JSON.stringify(settings, null, 2))
  await put(repo, 'claude/stray.txt', 'not from the machine\n')
  await rm(join(home, '.claude.json'))

  const again = await init({ home, repo, exec: GOOD_EXEC })
  const after = await readManifest(repo)
  assert.deepEqual([...after.trees.find(tr => tr.id === 'bin')!.include].sort(), ['astra'])
  assert.ok(after.checks.some(c => c.id === 'vault'))
  assert.ok(after.checks.some(c => c.id === 'mcp:linear'), 'generated checks are kept even when ~/.claude.json is gone')
  assert.equal(after.defaultMachine, 'mac')
  assert.deepEqual(after.secrets.map(s => s.env), ['ANTHROPIC_AUTH_TOKEN'], 'secret requirement lost when the key is not in settings.json')
  assert.deepEqual(again.secrets, [], 'nothing was redacted this run')
  assert.ok(!(await exists(join(repo, 'bin/agent-ping'))), 'dropped script still in repo')
  assert.ok(!(await exists(join(repo, 'claude/skills/good'))), 'deleted skill still in repo')
  assert.ok(!(await exists(join(repo, 'claude/stray.txt'))), 'tree directories are owned snapshots')
  // The dropped script is reported as a candidate so the user sees it, not re-added.
  assert.ok(again.binCandidates.includes('agent-ping'))
})

test('init refuses a non-empty directory that is not a setup repo', async t => {
  const { home, repo } = await fixture(t)
  await put(repo, 'README.md', 'some other project\n')
  await assert.rejects(init({ home, repo, exec: GOOD_EXEC }), /orchestra\.json/)
  assert.ok(!(await exists(join(repo, 'claude'))), 'wrote into a foreign directory')
})

test('init rejects escaping manifest paths before touching anything', async t => {
  const { home, repo } = await fixture(t)
  await init({ home, repo, exec: GOOD_EXEC })
  const validManifest = await readManifest(repo)
  const before = await snapshot(repo)

  for (const mutate of [
    (m: Manifest) => { m.trees[0]!.include.push('../.credentials.json') },
    (m: Manifest) => { m.trees[0]!.include.push('hooks/../../.claude.json') },
    (m: Manifest) => { m.trees[0]!.to = '~/../' + home.split('/').pop() + '/.claude' },
    (m: Manifest) => { m.trees[0]!.from = '../outside' },
    (m: Manifest) => { m.trees[0]!.include.push('/etc') },
  ]) {
    // Each case starts valid; readManifest must reject the previous invalid case.
    const m = structuredClone(validManifest)
    mutate(m)
    await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(m))
    await assert.rejects(init({ home, repo, exec: GOOD_EXEC }), /path|escape|outside|include/i)
    const after = await snapshot(repo)
    delete after[MANIFEST_FILE]
    delete before[MANIFEST_FILE]
    assert.deepEqual(after, before, 'a rejected manifest must leave the previous capture intact')
  }
})

test('init never follows symlinks, even to files inside the never-list', async t => {
  const { home, repo } = await fixture(t)
  await symlink(join(home, '.claude/.credentials.json'), join(home, '.claude/hooks/creds.json'))
  await symlink(join(home, '.codex/AGENTS.md'), join(home, '.claude/commands/codex-rules.md'))
  await symlink(join(home, '.codex'), join(home, '.claude/skills/codex-link'))

  const result = await init({ home, repo, exec: GOOD_EXEC })

  const files = await walk(repo, skipGit)
  assert.ok(!files.includes('claude/hooks/creds.json'))
  assert.ok(!files.includes('claude/commands/codex-rules.md'))
  assert.ok(!files.some(f => f.startsWith('claude/skills/codex-link')))
  assert.equal(result.skipped.filter(s => s.reason === 'symlink').length, 3, JSON.stringify(result.skipped))
  for (const rel of files) assert.ok(!(await readFile(join(repo, rel), 'latin1')).includes('oauth-FAKE'), `${rel} holds the credential`)
})

test('init names each refused file with an allow hint, records it per tree, and captures allowed false positives', async t => {
  const { home, repo } = await fixture(t)
  // A doc that only looks like it holds a key, a settings file the scanner refuses, and a real leak.
  const doc = 'Rotate with `DEPLOY_TOKEN=q7Rk2mXv9LpT4wZs` before the demo.\n'
  await put(home, '.claude/skills/good/notes.md', doc)
  const settings = JSON.parse(await text(home, '.claude/settings.json'))
  settings.statusLine = { type: 'command', command: 'STATUS_TOKEN=Xk9mQ2vL7pR4tZ8w status.sh' }
  await writeFile(join(home, '.claude/settings.json'), JSON.stringify(settings, null, 2))
  await put(home, '.claude/hooks/leak.sh', `#!/bin/bash\nexport GH_TOKEN=${LEAK}\n`, 0o755)
  let output = ''
  const stdout = { write: (s: string) => { output += s; return true } } as unknown as NodeJS.WritableStream

  await init({ home, repo, exec: GOOD_EXEC, stdout })
  let manifest = await readManifest(repo)
  assert.deepEqual(manifest.trees.find(tr => tr.id === 'claude')!.skippedSecrets, ['hooks/leak.sh', 'settings.json', 'skills/good/notes.md'])
  for (const rel of ['skills/good/notes.md', 'settings.json', 'hooks/leak.sh']) {
    const line = output.split('\n').find(l => l.startsWith(`skipped (secret): ${join(home, '.claude', rel)}  `))
    assert.equal(line, `skipped (secret): ${join(home, '.claude', rel)}  (if this is a false positive, add "claude/${rel}" to "allow" in orchestra.json)`, output)
  }
  for (const needle of ['q7Rk2mXv9LpT4wZs', 'Xk9mQ2vL7pR4tZ8w', LEAK]) {
    assert.ok(!output.includes(needle), 'printed a value')
    assert.ok(!JSON.stringify(manifest).includes(needle), 'manifest holds a value')
  }

  // The user reviews the two false positives and allows them; the leak stays refused.
  manifest.allow = ['claude/skills/good/notes.md', 'claude/settings.json']
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(manifest, null, 2))
  await init({ home, repo, exec: GOOD_EXEC, stdout })
  manifest = await readManifest(repo)
  assert.deepEqual(manifest.allow, ['claude/skills/good/notes.md', 'claude/settings.json'])
  assert.deepEqual(manifest.trees.find(tr => tr.id === 'claude')!.skippedSecrets, ['hooks/leak.sh'])
  assert.equal(await text(repo, 'claude/skills/good/notes.md'), doc)
  // An allowed settings.json still loses its secret env keys.
  const captured = JSON.parse(await text(repo, 'claude/settings.json'))
  assert.equal(captured.env.ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(captured.statusLine.command, settings.statusLine.command)
  assert.deepEqual(manifest.secrets.map(s => s.env), ['ANTHROPIC_AUTH_TOKEN'])
  assert.ok(!(await exists(join(repo, 'claude/hooks/leak.sh'))))

  // allow entries are validated like include paths.
  for (const allow of [['../outside'], ['/etc/passwd'], ['claude'], ['nowhere/file.md'], ['claude/a', 'claude/a']]) {
    await writeFile(join(repo, MANIFEST_FILE), JSON.stringify({ ...manifest, allow }))
    await assert.rejects(readManifest(repo), /allow/)
  }
})

test('a failed first init leaves nothing that blocks a retry', async t => {
  const { home, repo } = await fixture(t)
  const unreadable = join(home, '.claude/commands/eod.md')
  await chmod(unreadable, 0)
  try {
    const error = await readFile(unreadable).then(() => undefined, (e: NodeJS.ErrnoException) => e)
    if (!error && process.getuid?.() === 0) { t.skip('root can read chmod 000 fixtures'); return }
    assert.ok(error, 'fixture must be unreadable')
    await assert.rejects(init({ home, repo, exec: GOOD_EXEC }), { code: error.code })
  } finally { await chmod(unreadable, 0o644) }
  assert.deepEqual(await readdir(repo), [], 'a failed capture must not leave .gitignore or staging behind')
  // A crash can still leave a staging directory; it is orchestra's own, not a foreign file.
  await put(repo, '.orchestra-staging-crashed/partial', 'partial')
  await init({ home, repo, exec: GOOD_EXEC })
  const entries = await readdir(repo)
  assert.ok(entries.includes(MANIFEST_FILE) && entries.includes('.gitignore'), entries.join(', '))
  assert.ok(!entries.some(name => name.startsWith('.orchestra-')), entries.join(', '))
  assert.ok(await exists(join(repo, 'claude/commands/eod.md')))
})

test('every settings.json loses secret env keys before allow is consulted, at any depth and in any case', async t => {
  const { home, repo } = await fixture(t)
  const token = 'q7Rk2mXv9LpT4wZs8NcB'
  // The non-env field is a scanner hit, so these files are captured only through allow.
  for (const rel of ['skills/tool/settings.json', 'skills/other/SETTINGS.JSON']) {
    await put(home, `.claude/${rel}`, JSON.stringify({ env: { TOOL_API_TOKEN: token, TOOL_MODE: 'fast' }, note: 'DEPLOY_TOKEN=Xk9mQ2vL7pR4tZ8w' }))
  }
  await init({ home, repo, exec: GOOD_EXEC })
  const manifest = await readManifest(repo)
  manifest.allow = ['claude/skills/tool/settings.json', 'claude/skills/other/SETTINGS.JSON']
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(manifest, null, 2))
  await init({ home, repo, exec: GOOD_EXEC })

  for (const rel of ['claude/skills/tool/settings.json', 'claude/skills/other/SETTINGS.JSON']) {
    const captured = JSON.parse(await text(repo, rel))
    assert.deepEqual(captured.env, { TOOL_MODE: 'fast' }, rel)
    assert.equal(captured.note, 'DEPLOY_TOKEN=Xk9mQ2vL7pR4tZ8w', 'allowed, so the rest is kept verbatim')
  }
  const secrets = (await readManifest(repo)).secrets.filter(s => s.env === 'TOOL_API_TOKEN').map(s => s.file).sort()
  assert.deepEqual(secrets, ['claude/skills/other/SETTINGS.JSON', 'claude/skills/tool/settings.json'])
  for (const rel of await walk(repo, skipGit)) assert.ok(!(await readFile(join(repo, rel), 'latin1')).includes(token), `${rel} holds the env secret`)
})

test('a path that looks like a secret is never persisted, only a redacted label', async t => {
  const { home, repo } = await fixture(t)
  const value = 'q7Rk2mXv9LpT4wZs'
  await put(home, `.claude/skills/TOKEN=${value}`, 'harmless\n')
  await put(home, `.claude/skills/API_KEY=${value}/SKILL.md`, 'harmless\n')
  // A top-level *.md the default include would list.
  await put(home, `.claude/TOKEN=${value}.md`, 'harmless\n')
  let output = ''
  const stdout = { write: (s: string) => { output += s; return true } } as unknown as NodeJS.WritableStream
  await init({ home, repo, exec: GOOD_EXEC, stdout })

  const claude = (await readManifest(repo)).trees.find(tr => tr.id === 'claude')!
  assert.deepEqual(claude.skippedSecrets, ['TOKEN=[redacted]', 'skills/API_KEY=[redacted]', 'skills/TOKEN=[redacted]'])
  assert.ok(!(await text(repo, MANIFEST_FILE)).includes(value), 'manifest holds the value')
  for (const rel of await walk(repo, skipGit)) assert.ok(!rel.includes(value), `${rel} carries the value in its name`)
  assert.ok(!output.includes(value))
  assert.match(output, /^skipped \(secret in name\): .*\/\.claude\/skills\/TOKEN=\[redacted\]$/m)
  const report = await doctor({ home, repo, exec: GOOD_EXEC, env: { PATH: `${home}/.local/bin` } })
  assert.equal(report.results.find(r => r.id === 'tree:claude/skills/TOKEN=[redacted]')?.detail, 'not captured: its name looks like a secret')
  assert.ok(!JSON.stringify(report).includes(value))

  // An include entry the user wrote is dropped the same way.
  const manifest = await readManifest(repo)
  manifest.trees.find(tr => tr.id === 'claude')!.include.push(`TOKEN=${value}.md`)
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(manifest, null, 2))
  await init({ home, repo, exec: GOOD_EXEC, stdout })
  assert.ok(!(await text(repo, MANIFEST_FILE)).includes(value))
})

test('a first init that fails after the tree swap puts the directory back, so a retry works', async t => {
  const { home, repo } = await fixture(t)
  await assert.rejects(init({ home, repo, exec: GOOD_EXEC, git: async () => ({ code: 1, stdout: '', stderr: 'boom' }) }), /git init failed/)
  assert.deepEqual(await readdir(repo), [])
  // A .gitignore the user left that cannot be rewritten fails after the swap too; it survives as it was.
  await put(repo, '.gitignore', 'mine\n', 0o444)
  const error = await init({ home, repo, exec: GOOD_EXEC }).then(() => undefined, (e: NodeJS.ErrnoException) => e)
  if (error || process.getuid?.() !== 0) {
    assert.equal(error?.code, 'EACCES')
    assert.deepEqual(await readdir(repo), ['.gitignore'])
    assert.equal(await text(repo, '.gitignore'), 'mine\n')
  }
  await chmod(join(repo, '.gitignore'), 0o644)
  await init({ home, repo, exec: GOOD_EXEC })
  assert.ok(await exists(join(repo, MANIFEST_FILE)))
  assert.ok((await text(repo, '.gitignore')).startsWith('mine\n.orchestra-staging-*/'))
})
