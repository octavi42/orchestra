import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs/promises'
import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { doctor, formatReport, redactDetail } from '../src/doctor.ts'
import { init } from '../src/init.ts'
import { install } from '../src/install.ts'
import { realExec, realGit } from '../src/exec.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { moveBackup, textFile } from '../src/fsx.ts'
import { readManifest, validateManifest, writeManifest, type Manifest } from '../src/manifest.ts'
import { hasSecret } from '../src/rules.ts'
import { templateHome } from '../src/paths.ts'
import { GOOD_EXEC, json, put, snapshot, tmp } from './helpers.ts'

const quiet = { write: () => true } as unknown as NodeJS.WritableStream
const noGit = async () => ({ code: 0, stdout: '', stderr: '' })
async function fixture(t: TestContext) {
  const root = await tmp('review-')
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), repo = join(root, 'repo'), target = join(root, 'target')
  for (const dir of [home, repo, target]) await mkdir(dir)
  for (const dir of ['.claude', '.agents', '.local/bin']) await mkdir(join(home, dir), { recursive: true })
  return { root, home, repo, target }
}

test('review: secret formats share capture refusal, doctor redaction and printed init redaction', async t => {
  const { home, repo } = await fixture(t)
  const secrets = [
    'DB_PASSWORD=q7Rk2mXv9LpT', 'GITHUB_TOKEN=Xk9mQ2vL7pR4tZ8w',
    'OPENAI_API_KEY=sk-proj-' + 'A'.repeat(24), '{"api_key":"Xk9mQ2vL7pR4"}',
    'AUTH="Xk9mQ2vL7pR4"', 'Bearer Xk9mQ2vL7pR4tZ8wY1nB3cD5',
    '123456789:' + 'a'.repeat(35), 'sk_live_' + 'a'.repeat(24),
    'rk_live_' + 'a'.repeat(24), 'AIza' + 'a'.repeat(35),
    'hf_' + 'a'.repeat(30), 'npm_' + 'a'.repeat(36), 'lin_api_' + 'a'.repeat(30),
    'ghp_' + 'a'.repeat(36), 'github_pat_' + 'a'.repeat(24),
    'xoxb-' + 'a'.repeat(24), 'AKIA' + 'A'.repeat(16),
    '-----BEGIN PRIVATE KEY-----', 'https://user:Xk9mQ2vL7pR4@host',
    'sk-ant-' + 'a'.repeat(24),
    'sk-proj-' + 'a'.repeat(24), 'sk-or-' + 'a'.repeat(24),
    'https://api.telegram.org/bot123456789:' + 'a'.repeat(35) + '/sendMessage',
    '123456789:' + 'a'.repeat(34) + '-', '123456789:' + 'a'.repeat(34) + '_',
    'https://api.telegram.org/bot123456789:' + 'a'.repeat(34) + '-/sendMessage',
    'https://api.telegram.org/bot123456789:' + 'a'.repeat(34) + '_/sendMessage',
    'password: hunter2!hunter2!x', 'DB_PASSWORD=Tr0ub4dor&3xyzab',
    'password: hunter2.hunter2!x',
    '<code>PASSWORD=Tr0ub4dor&3xyzab</code>',
    'API_KEY=Xk9mQ2vL7pR4tZ8w<br>', 'DB_PASSWORD=hunter2hunter2!x <-- prod',
    'PASSWORD: hunter2hunter2!x</code>', 'PASSWORD: "Xk9mQ2vL7pR4"<string>',
    '/skills/DB_PASSWORD=q7Rk2mXv9LpT.md',
    'https://user:Xk9mQ2vL7pR4@example.com/repo',
    'eyJ' + 'a'.repeat(24) + '.' + 'a'.repeat(24) + '.' + 'a'.repeat(16),
  ]
  const safe = [
    'token = secrets.token_urlsafe(32)', 'token = os.read(fd)',
    'token = long_identifier_name (32)', 'token = module.long_identifier_name (fd)',
    'token: long_identifier_name (32)',
    'function f(token: Promise<string>)', 'list.map(token=>tokenMapping[token])',
    'PRIVATE_KEY: ~/.ssh/id_rsa', 'token: LongGenericType<string>',
    'token: LongGenericType <string>',
    'PRIVATE_KEY: ./credentials/id_rsa', 'PRIVATE_KEY: ../credentials/id_rsa',
    'MAX_THINKING_TOKENS=32000', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000',
    'ghp_', 'PASSWORD=$PASSWORD', 'PASSWORD="$PASSWORD_LONGER"',
    'OPENAI_API_KEY=your-key-here', 'SECRET=placeholder-value', 'TOKEN=abcdefghijkl(32)',
    'task-management-and-planning', 'risk-management-and-planning', 'ask-ant-long-ordinary-word',
    '9sk-' + 'a'.repeat(24), 'ask-ant-' + 'a'.repeat(24),
    '12345678901:' + 'a'.repeat(35), '123456789:' + 'a'.repeat(36),
    'token = settings.SLACK_BOT_TOKEN', 'apiKey: process.env.ANTHROPIC_API_KEY,',
    'password: short!short', 'DB_PASSWORD=your-password!here',
    'PASSWORD=${PASSWORD_LONGER}', 'PASSWORD="${PASSWORD_LONGER}"',
    'https://x-access-token:${GITHUB_TOKEN}@github.com/repo',
    'https://user:$PASS@host', 'https://user:placeholder-password@host',
    'https://user:your-password@host', 'https://user:<PASSWORD>@host',
    // The value gate: identifiers, words and paths without digits, digits without letters,
    // one repeated character, whitespace and references are not values that look random.
    'DB_PASSWORD=abcdefghijkl', 'GITHUB_TOKEN=abcdefghijklmnop', '{"api_key":"abcdefghijkl"}',
    'AUTH="abcdefghijkl"', 'API_KEY=abcdefghijklmnop<br>', 'PASSWORD=LongIdentifier <br>',
    'PASSWORD: longIdentifier<string>', '"PASSWORD": LongGenericType<string>', "PASSWORD: 'LongGenericType'<string>",
    'token = "settings.SLACK_BOT_TOKEN"', "apiKey: 'process.env.ANTHROPIC_API_KEY'",
    'password: "./credentials/private-value"', 'PRIVATE_KEY: "~/.ssh/id_rsa"',
    'password: 1234.5678.9012', 'Bearer ' + 'a'.repeat(25), 'password: "twelve chars! with punctuation &"',
    'https://user:password@host', 'https://user:actual-password@example.com/repo',
  ]
  for (const [i, value] of secrets.entries()) {
    assert.equal(hasSecret(value), true, value)
    assert.equal(redactDetail(value).includes('[redacted]'), true, value)
    await put(home, `.claude/secret-${i}.md`, value)
  }
  for (const [i, value] of safe.entries()) {
    assert.equal(hasSecret(value), false, value)
    await put(home, `.claude/safe-${i}.md`, value)
  }
  await put(home, '.claude/DB_PASSWORD=q7Rk2mXv9LpT.md', secrets[0]!)
  await put(home, '.claude/settings.json', JSON.stringify({ env: {
    MAX_THINKING_TOKENS: '32000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000', DB_PASSWORD: 'q7Rk2mXv9LpT',
  } }))
  let output = ''
  const stdout = { write: (s: string) => { output += s; return true } } as unknown as NodeJS.WritableStream
  const result = await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout })
  assert.equal(result.skipped.filter(s => s.reason === 'secret').length, secrets.length + 1)
  for (const i of safe.keys()) assert.ok(result.captured.includes(`claude/safe-${i}.md`))
  assert.ok(!output.includes('q7Rk2mXv9LpT'))
  assert.deepEqual((await json(repo, 'claude/settings.json')).env, { MAX_THINKING_TOKENS: '32000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000' })
})

test('review: allowlisted binaries stay byte exact, invalid UTF-8 is binary and media has a 10 MiB limit', async t => {
  const { home, repo, target } = await fixture(t)
  const files: Record<string, Buffer> = {
    'ascii.pdf': Buffer.from(`%PDF {{HOME}} ${home} DB_PASSWORD=abcdefghijkl`),
    'invalid.pdf': Buffer.from([0xff, 0xfe, 0x61]),
  }
  for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'mp4', 'webm', 'mov']) {
    files[`small.${ext}`] = Buffer.from(`{{HOME}} ${home} sk-proj-` + 'a'.repeat(24))
  }
  files['limit.mp4'] = Buffer.alloc(10 * 1024 * 1024, 0x61)
  for (const [name, data] of Object.entries(files)) await put(home, `.claude/skills/${name}`, data)
  await put(home, '.claude/skills/large.mp4', Buffer.alloc(10 * 1024 * 1024 + 1, 0x61))
  await put(home, '.claude/skills/large.txt', Buffer.alloc(2 * 1024 * 1024 + 1, 0x61))
  await put(home, '.claude/skills/invalid.txt', Buffer.from([0x61, 0xff, 0x62]))
  const result = await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout: quiet })
  assert.ok(result.skipped.some(s => s.path.endsWith('/large.mp4') && s.reason === 'size'))
  assert.ok(result.skipped.some(s => s.path.endsWith('/large.txt') && s.reason === 'too-large'))
  assert.ok(result.skipped.some(s => s.path.endsWith('/invalid.txt') && s.reason === 'binary'))
  await install({ home: target, repo, stdout: quiet })
  for (const [name, data] of Object.entries(files)) {
    assert.deepEqual(await readFile(join(repo, 'claude/skills', name)), data)
    assert.deepEqual(await readFile(join(target, '.claude/skills', name)), data)
  }
  const report = await doctor({ home: target, repo, exec: GOOD_EXEC, env: { PATH: join(target, '.local/bin') } })
  assert.equal(report.ok, true)
})

test('review: script discovery decodes full UTF-8 across and beyond byte 8192 within the text size limit', async t => {
  const { home, repo } = await fixture(t)
  const valid = Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from('€ trailing text')])
  const invalid = Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from([0xff])])
  await put(home, '.local/bin/valid', valid, 0o755)
  await put(home, '.local/bin/invalid', invalid, 0o755)
  await put(home, '.local/bin/oversized', Buffer.alloc(2 * 1024 * 1024 + 1, 0x61))
  assert.equal(await textFile(join(home, '.local/bin/valid')), true)
  assert.equal(await textFile(join(home, '.local/bin/invalid')), false)
  assert.equal(await textFile(join(home, '.local/bin/oversized')), false)
  const result = await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout: quiet })
  assert.deepEqual(result.binCandidates, ['valid'])
  assert.ok(result.captured.includes('bin/valid'))
  assert.deepEqual(await readFile(join(repo, 'bin/valid')), valid)
  await assert.rejects(lstat(join(repo, 'bin/invalid')), { code: 'ENOENT' })
})

test('review: home templating requires both path boundaries', () => {
  assert.equal(templateHome('/Users/ann/x /Volumes/Backup/Users/ann/x /Users/anna/x "/Users/ann"', ['/Users/ann']), '{{HOME}}/x /Volumes/Backup/Users/ann/x /Users/anna/x "{{HOME}}"')
})

function minimal(to = '~/.claude', include = ['a.txt']): Manifest {
  return { schema: 1, name: 'review', trees: [{ id: 'claude', from: 'claude', to, include }], secrets: [], checks: [], models: {} }
}

test('review: init and install reject repo containment and realpath aliases before any mutation', async t => {
  const { home, repo, root } = await fixture(t)
  for (const operation of [init, install]) {
    const nested = join(home, '.claude/skills/setup')
    await mkdir(nested, { recursive: true })
    await writeManifest(nested, minimal())
    await put(nested, 'claude/a.txt', 'repo content')
    await put(nested, '.orchestra-staging-old/keep', 'must survive rejected preflight')
    let before = await snapshot(nested)
    await assert.rejects(operation({ home, repo: nested, exec: GOOD_EXEC, git: noGit, stdout: quiet }), /overlap/)
    assert.deepEqual(await snapshot(nested), before)
    // The setup repo contains the selected home tree.
    const reverseHome = join(repo, 'home')
    await mkdir(join(reverseHome, '.claude'), { recursive: true })
    await writeManifest(repo, minimal())
    before = await snapshot(repo)
    await assert.rejects(operation({ home: reverseHome, repo, exec: GOOD_EXEC, git: noGit, stdout: quiet }), /overlap/)
    assert.deepEqual(await snapshot(repo), before)
    const alias = join(root, `alias-${operation.name}`)
    await symlink(nested, alias)
    await assert.rejects(operation({ home, repo: alias, exec: GOOD_EXEC, git: noGit, stdout: quiet }), /overlap/)
    assert.deepEqual(await snapshot(nested), await snapshot(alias))
    // An include can alias the repo even when the tree roots do not overlap.
    await put(home, '.claude/a.txt', 'local')
    await rm(join(home, '.claude/a.txt'))
    await symlink(repo, join(home, '.claude/a.txt'))
    before = await snapshot(repo)
    await assert.rejects(operation({ home, repo, exec: GOOD_EXEC, git: noGit, stdout: quiet }), /overlap/)
    assert.deepEqual(await snapshot(repo), before)
    await rm(join(home, '.claude/a.txt'))
  }
})

test('review: backup refuses existing targets including dangling symlinks', async t => {
  const { root } = await fixture(t)
  const source = join(root, 'source'), destination = join(root, 'backup')
  await put(root, 'source', 'new')
  await put(root, 'backup', 'old')
  await assert.rejects(moveBackup(source, destination), /already exists/)
  assert.equal(await readFile(source, 'utf8'), 'new')
  assert.equal(await readFile(destination, 'utf8'), 'old')
  await rm(destination)
  await symlink(join(root, 'missing'), destination)
  await assert.rejects(moveBackup(source, destination), /already exists/)
  assert.equal(await readlink(destination), join(root, 'missing'))
  assert.equal(await readFile(source, 'utf8'), 'new')
})

test('review: manifest rejects overlapping destinations and malformed skipped links', () => {
  for (const to of ['~/.claude', '~/.claude/skills', '~/parent']) {
    const manifest = minimal(to === '~/parent' ? '~/parent/child' : '~/.claude')
    manifest.trees.push({ id: 'other', from: 'other', to, include: [] })
    assert.throws(() => validateManifest(manifest), /overlapping/)
  }
  for (const links of [null, {}, [{ path: '../escape', target: 'x' }], [{ path: '/absolute', target: 'x' }], [{ path: 'a', target: 1 }], [{ path: 'a', target: '' }], [{ path: 'a', target: 'x' }, { path: 'a', target: 'y' }]]) {
    const manifest = minimal()
    Object.assign(manifest.trees[0]!, { skippedLinks: links })
    assert.throws(() => validateManifest(manifest), /skippedLinks/)
  }
})

test('review: default top-level and nested skipped links persist with templated targets as unscored notices', async t => {
  const { home, repo, root } = await fixture(t)
  await put(home, 'dotfiles/rules.md', 'rules')
  await symlink(join(home, 'dotfiles/rules.md'), join(home, '.claude/CLAUDE.md'))
  await put(home, '.claude/skills/good.md', 'good')
  await symlink(join(home, 'dotfiles/rules.md'), join(home, '.claude/skills/link.md'))
  await symlink('TOKEN=q7Rk2mXv9LpT4wZs', join(home, '.claude/skills/secret-link'))
  await put(root, 'elsewhere/private.md', 'outside home')
  await symlink(join(root, 'elsewhere/private.md'), join(home, '.claude/skills/outside.md'))
  let output = ''
  const stdout = { write: (s: string) => { output += s; return true } } as unknown as NodeJS.WritableStream
  const result = await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout })
  const tree = (await readManifest(repo)).trees.find(tree => tree.id === 'claude')!
  assert.ok(!tree.include.includes('CLAUDE.md'))
  assert.ok(result.skipped.some(s => s.path.endsWith('/CLAUDE.md') && s.reason === 'symlink'))
  const printed = output.split('\n').find(line => line.startsWith('skipped (symlink):'))
  assert.ok(printed?.includes(join(home, '.claude/CLAUDE.md')))
  assert.ok(printed?.includes(join(home, '.claude/skills/link.md')))
  assert.ok(!output.includes('q7Rk2mXv9LpT4wZs'))
  assert.ok(tree.skippedLinks?.some(link => link.path === 'CLAUDE.md' && link.target === '{{HOME}}/dotfiles/rules.md'))
  assert.ok(tree.skippedLinks?.some(link => link.path === 'skills/link.md' && link.target === '{{HOME}}/dotfiles/rules.md'))
  // A target outside home is never recorded as an absolute path.
  assert.ok(tree.skippedLinks?.some(link => link.path === 'skills/outside.md' && link.target === '<outside home>'))
  assert.ok(!(await readFile(join(repo, 'orchestra.json'), 'utf8')).includes(root))
  const report = await doctor({ home, repo, exec: GOOD_EXEC, env: { PATH: join(home, '.local/bin') } })
  const links = report.results.filter(r => r.status === 'warn')
  assert.equal(links.length, 4)
  assert.ok(links.every(r => !r.required && r.detail.startsWith('not captured: symlink to ')))
  assert.equal(links.find(r => r.id === 'tree:claude/CLAUDE.md')?.detail, 'not captured: symlink to ~/dotfiles/rules.md')
  assert.equal(links.find(r => r.id === 'tree:claude/skills/outside.md')?.detail, 'not captured: symlink to <outside home>')
  assert.ok(!JSON.stringify(report).includes('q7Rk2mXv9LpT4wZs'))
  assert.equal(report.na, 0)
  assert.equal(report.warn, 4)
  assert.equal(report.total, report.results.length - 4)
  assert.equal(report.passed, report.total)
  assert.equal(report.ok, true)
  const human = formatReport(report)
  assert.match(human, /^warn  tree:claude\/CLAUDE\.md  not captured: symlink to ~\/dotfiles\/rules\.md$/m)
  assert.match(human, /ready, 4 not captured$/m)
  assert.doesNotMatch(human, /n\/a/)
})

test('review: doctor accepts safe ancestor links, but rejects destination leaves and escaping ancestors', async t => {
  const { home, repo, target, root } = await fixture(t)
  await put(home, '.claude/CLAUDE.md', 'rules')
  await put(home, '.claude/skills/nested/file.md', 'skill')
  await put(home, '.claude/settings.json', '{"env":{"AUTH_TOKEN":"local-secret"},"model":"test"}')
  await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout: quiet })
  await mkdir(join(target, 'dotfiles/claude'), { recursive: true })
  await symlink(join(target, 'dotfiles/claude'), join(target, '.claude'))
  await put(target, 'dotfiles/claude/settings.json', '{"env":{"AUTH_TOKEN":"kept-local"}}')
  await install({ home: target, repo, stdout: quiet })
  const options = { home: target, repo, exec: GOOD_EXEC, env: { PATH: join(target, '.local/bin') } }
  let report = await doctor(options)
  assert.equal(report.ok, true, JSON.stringify(report.results))
  assert.equal(report.results.find(r => r.id === 'secret:AUTH_TOKEN')?.status, 'pass')
  await rename(join(target, 'dotfiles/claude/CLAUDE.md'), join(target, 'rules'))
  await symlink(join(target, 'rules'), join(target, '.claude/CLAUDE.md'))
  report = await doctor(options)
  assert.equal(report.results.find(r => r.id === 'tree:claude/CLAUDE.md')?.status, 'fail')
  await install({ home: target, repo, stdout: quiet })
  assert.ok((await lstat(join(target, '.claude/CLAUDE.md'))).isFile())
  await rename(join(target, 'dotfiles/claude'), join(root, 'outside-claude'))
  await symlink(join(root, 'outside-claude'), join(target, 'dotfiles/claude'))
  report = await doctor(options)
  assert.equal(report.ok, false)
  assert.equal(report.results.find(r => r.id === 'secret:AUTH_TOKEN')?.status, 'fail')
})

test('review: missing or outside-home capture roots keep their snapshot, in-home linked roots are captured, absent default roots are omitted', async t => {
  const { home, repo, root } = await fixture(t)
  await put(home, '.claude/CLAUDE.md', 'original')
  await put(home, '.agents/GLOBAL.md', 'rules v1')
  await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout: quiet })
  const claudeSnapshot = async () => Object.fromEntries(Object.entries(await snapshot(repo)).filter(([path]) => path.startsWith('claude/')))
  const before = await claudeSnapshot()
  const claudeTree = async () => (await readManifest(repo)).trees.find(tree => tree.id === 'claude')
  const treeBefore = await claudeTree()
  let output = ''
  const stdout = { write: (s: string) => { output += s; return true } } as unknown as NodeJS.WritableStream
  // A missing root is skipped with a notice; repo/claude is not swapped for an empty snapshot,
  // and the other trees are still captured.
  await rename(join(home, '.claude'), join(home, 'dotfiles-claude'))
  await put(home, '.agents/GLOBAL.md', 'rules v2')
  await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout })
  assert.match(output, /^skipped tree claude: ~\/\.claude is missing; claude\/ left unchanged$/m)
  assert.deepEqual(await claudeSnapshot(), before)
  assert.deepEqual(await claudeTree(), treeBefore)
  assert.equal(await readFile(join(repo, 'agents/GLOBAL.md'), 'utf8'), 'rules v2')
  // A root that links elsewhere inside home is captured through the link, like install and doctor.
  await put(home, 'dotfiles-claude/CLAUDE.md', 'edited in dotfiles')
  await symlink(join(home, 'dotfiles-claude'), join(home, '.claude'))
  output = ''
  await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout })
  assert.doesNotMatch(output, /skipped tree/)
  assert.equal(await readFile(join(repo, 'claude/CLAUDE.md'), 'utf8'), 'edited in dotfiles')
  const linked = await claudeSnapshot()
  // A root that resolves outside home is skipped, and its snapshot is kept.
  await rm(join(home, '.claude'))
  await put(root, 'outside-claude/CLAUDE.md', 'outside home')
  await symlink(join(root, 'outside-claude'), join(home, '.claude'))
  output = ''
  await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout })
  assert.match(output, /^skipped tree claude: ~\/\.claude resolves outside home; claude\/ left unchanged$/m)
  assert.deepEqual(await claudeSnapshot(), linked)
  const empty = join(home, 'empty'), fresh = join(home, 'fresh')
  await mkdir(empty)
  const captured = await init({ home: empty, repo: fresh, exec: GOOD_EXEC, git: noGit, stdout: quiet })
  assert.deepEqual(captured.manifest.trees, [])
})

test('review: staging cleanup and ignore rules preserve unrelated files and existing ignore contents', async t => {
  const { home, repo } = await fixture(t)
  await writeManifest(repo, minimal())
  await put(repo, '.gitignore', 'private-file')
  await put(repo, '.orchestra-staging-old/partial', 'partial')
  await put(repo, '.orchestra-trash-old/partial', 'partial')
  await put(repo, 'unrelated/keep', 'keep')
  await put(home, '.claude/a.txt', 'captured')
  await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout: quiet })
  const files = await snapshot(repo)
  assert.equal(files['.gitignore'], 'private-file\n.orchestra-staging-*/\n.orchestra-trash-*/\n')
  assert.equal(files['unrelated/keep'], 'keep')
  assert.ok(!Object.keys(files).some(path => /^\.orchestra-(staging|trash)-/.test(path)))
  await init({ home, repo, exec: GOOD_EXEC, git: noGit, stdout: quiet })
  assert.deepEqual(await snapshot(repo), files)
})

test('review: install preserves private permission bits on content and exec changes and uses defaults for new files', async t => {
  const { repo, target } = await fixture(t)
  const manifest = minimal('~/.claude', ['private.txt', 'script', 'group-script', 'new.txt', 'new-script', 'settings.json', 'noexec'])
  manifest.trees[0]!.merge = ['settings.json']
  await writeManifest(repo, manifest)
  await put(repo, 'claude/private.txt', 'new', 0o644)
  await put(repo, 'claude/script', '#!/bin/sh\n', 0o755)
  await put(repo, 'claude/group-script', '#!/bin/sh\n', 0o755)
  await put(repo, 'claude/new.txt', 'new', 0o600)
  await put(repo, 'claude/new-script', '#!/bin/sh\n', 0o700)
  await put(repo, 'claude/settings.json', '{"model":"new"}', 0o644)
  await put(repo, 'claude/noexec', 'same', 0o644)
  await put(target, '.claude/private.txt', 'old', 0o640)
  await put(target, '.claude/script', '#!/bin/sh\n', 0o600)
  await put(target, '.claude/settings.json', '{"model":"old","local":true}', 0o600)
  await put(target, '.claude/noexec', 'same', 0o751)
  await put(target, '.claude/group-script', '#!/bin/sh\n', 0o640)
  const result = await install({ home: target, repo, stdout: quiet })
  // Exec bits follow the local read bits: a private 0600 script becomes 0700, a 0640 one 0750.
  const expected = { 'private.txt': 0o640, script: 0o700, 'group-script': 0o750, 'new.txt': 0o644, 'new-script': 0o755, 'settings.json': 0o600, noexec: 0o640 }
  for (const [name, mode] of Object.entries(expected)) assert.equal((await lstat(join(target, '.claude', name))).mode & 0o7777, mode, name)
  assert.equal(await readFile(join(target, '.claude/private.txt'), 'utf8'), 'new')
  assert.deepEqual(await json(target, '.claude/settings.json'), { model: 'new', local: true })
  assert.deepEqual(result.backedUp.map(b => b.path).sort(), ['private.txt', 'settings.json'].map(name => join(target, '.claude', name)).sort())
})

test('review: install and doctor compare the derived exec mask, not just "is executable"', async t => {
  const { repo, target } = await fixture(t)
  await writeManifest(repo, minimal('~/.claude', ['script']))
  await put(repo, 'claude/script', '#!/bin/sh\n', 0o755)
  // Identical content; 0641 is executable, but only for other, so the owner cannot run it.
  await put(target, '.claude/script', '#!/bin/sh\n', 0o641)
  const options = { home: target, repo, exec: GOOD_EXEC, env: {} }
  let report = await doctor(options)
  assert.equal(report.results.find(r => r.id === 'tree:claude/script')?.detail, 'not executable or mode differs')
  const result = await install({ home: target, repo, stdout: quiet })
  assert.deepEqual(result.written, [join(target, '.claude/script')])
  assert.deepEqual(result.unchanged, [])
  assert.deepEqual(result.backedUp, [])
  assert.equal((await lstat(join(target, '.claude/script'))).mode & 0o7777, 0o750)
  report = await doctor(options)
  assert.equal(report.results.find(r => r.id === 'tree:claude/script')?.status, 'pass')
  assert.deepEqual((await install({ home: target, repo, stdout: quiet })).unchanged, [join(target, '.claude/script')])
})

test('review: merged private settings are created with mode 0600 before chmod', async t => {
  const { repo, target } = await fixture(t)
  const manifest = minimal('~/.claude', ['settings.json'])
  manifest.trees[0]!.merge = ['settings.json']
  await writeManifest(repo, manifest)
  await put(repo, 'claude/settings.json', '{"model":"new"}')
  await put(target, '.claude/settings.json', '{"localSecret":"kept-local"}', 0o600)
  const destination = join(target, '.claude/settings.json')
  const original = fs.writeFile
  let checked = false
  const writes = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    if (args[0] === destination) assert.deepEqual(args[2], { mode: 0o600 })
    await original(...args)
    if (args[0] === destination) {
      assert.equal((await lstat(destination)).mode & 0o777, 0o600, 'private at creation, before chmod')
      checked = true
    }
  })
  syncBuiltinESMExports()
  try {
    await install({ home: target, repo, stdout: quiet })
    assert.equal(checked, true)
    assert.deepEqual(await json(target, '.claude/settings.json'), { localSecret: 'kept-local', model: 'new' })
  } finally {
    writes.mock.restore()
    syncBuiltinESMExports()
  }
})

test('review: all repo merge JSON is parsed before any write with or without a local merge file', async t => {
  const { repo, target } = await fixture(t)
  const manifest = minimal('~/.claude', ['a.txt', 'z-settings.json'])
  manifest.trees[0]!.merge = ['z-settings.json']
  await writeManifest(repo, manifest)
  await put(repo, 'claude/a.txt', 'would write first')
  await put(repo, 'claude/z-settings.json', '{invalid')
  for (const withLocal of [false, true]) {
    if (withLocal) {
      await put(target, '.claude/z-settings.json', '{"local":true}', 0o600)
      await put(target, '.orchestra/state.json', '{"machine":"before"}')
    }
    const before = await snapshot(target)
    await assert.rejects(install({ home: target, repo, stdout: quiet }), /invalid JSON/)
    assert.deepEqual(await snapshot(target), before)
    assert.equal((await lstat(target)).isDirectory(), true)
    await assert.rejects(lstat(join(target, '.orchestra/backups')), { code: 'ENOENT' })
  }
  await put(repo, 'claude/z-settings.json', '{"repo":true}')
  await put(target, '.claude/z-settings.json', '{invalid local', 0o600)
  const result = await install({ home: target, repo, stdout: quiet })
  assert.deepEqual(await json(target, '.claude/z-settings.json'), { repo: true })
  assert.equal(await readFile(result.backedUp[0]!.backup, 'utf8'), '{invalid local')
  assert.equal((await lstat(join(target, '.claude/z-settings.json'))).mode & 0o777, 0o600)
})

for (const unreadable of ['source', 'local'] as const) {
  test(`review: unreadable ordinary ${unreadable} data late in preflight leaves targets, state and backups untouched`, async t => {
    const { repo, target } = await fixture(t)
    await writeManifest(repo, minimal('~/.claude', ['a.txt', 'z.txt']))
    await put(repo, 'claude/a.txt', 'new first file')
    await put(repo, 'claude/z.txt', 'new last file')
    await put(target, '.claude/a.txt', 'old first file', 0o600)
    await put(target, '.claude/z.txt', 'old last file', 0o600)
    await put(target, '.orchestra/state.json', '{"machine":"before"}', 0o600)
    await put(target, '.orchestra/backups/previous/keep', 'existing backup', 0o600)
    const before = await snapshot(target)
    const backups = await readdir(join(target, '.orchestra/backups'))
    const protectedPaths = ['.claude/a.txt', '.orchestra/state.json', '.orchestra/backups/previous/keep']
    const protectedStats = () => Promise.all(protectedPaths.map(async path => {
      const { ino, mode, size, mtimeMs, ctimeMs } = await lstat(join(target, path))
      return { ino, mode, size, mtimeMs, ctimeMs }
    }))
    const stats = await protectedStats()
    const path = unreadable === 'source' ? join(repo, 'claude/z.txt') : join(target, '.claude/z.txt')
    const mode = (await lstat(path)).mode & 0o7777
    await chmod(path, 0)
    try {
      const error = await readFile(path).then(() => undefined, (error: NodeJS.ErrnoException) => error)
      if (!error && process.getuid?.() === 0) { t.skip('root can read chmod 000 fixtures'); return }
      assert.ok(error && ['EACCES', 'EPERM'].includes(error.code ?? ''), 'fixture must be unreadable')
      await assert.rejects(install({ home: target, repo, stdout: quiet }), { code: error.code })
    } finally { await chmod(path, mode) }
    assert.deepEqual(await snapshot(target), before)
    assert.deepEqual(await readdir(join(target, '.orchestra/backups')), backups)
    assert.deepEqual(await protectedStats(), stats)
  })
}

test('review: in-home directory leaf replacement still installs cached descendant files', async t => {
  const { repo, target } = await fixture(t)
  await writeManifest(repo, minimal('~/.claude', ['skills']))
  await put(repo, 'claude/skills/a.txt', 'same')
  await put(target, 'other/a.txt', 'same')
  await mkdir(join(target, '.claude'))
  await symlink(join(target, 'other'), join(target, '.claude/skills'))
  const result = await install({ home: target, repo, stdout: quiet })
  assert.equal(result.backedUp.length, 1)
  assert.ok((await lstat(result.backedUp[0]!.backup)).isSymbolicLink())
  assert.ok((await lstat(join(target, '.claude/skills'))).isDirectory())
  assert.equal(await readFile(join(target, '.claude/skills/a.txt'), 'utf8'), 'same')
  assert.equal(await readFile(join(target, 'other/a.txt'), 'utf8'), 'same')
})


test('review: dangling in-home directory links are backed up before installing cached descendants', async t => {
  const { repo, target } = await fixture(t)
  await writeManifest(repo, minimal('~/.claude', ['skills']))
  await put(repo, 'claude/skills/a.txt', 'first')
  await put(repo, 'claude/skills/nested/b.txt', 'second')
  await mkdir(join(target, '.claude'))
  const link = '../dotfiles/skills'
  await symlink(link, join(target, '.claude/skills'))
  const result = await install({ home: target, repo, stdout: quiet })
  assert.equal(result.backedUp.length, 1)
  assert.ok((await lstat(result.backedUp[0]!.backup)).isSymbolicLink())
  assert.equal(await readlink(result.backedUp[0]!.backup), link)
  assert.ok((await lstat(join(target, '.claude/skills'))).isDirectory())
  assert.equal(await readFile(join(target, '.claude/skills/a.txt'), 'utf8'), 'first')
  assert.equal(await readFile(join(target, '.claude/skills/nested/b.txt'), 'utf8'), 'second')
  await assert.rejects(lstat(join(target, 'dotfiles')), { code: 'ENOENT' })
})

test('review: dangling directory links outside home still abort before mutation', async t => {
  const { repo, target, root } = await fixture(t)
  await writeManifest(repo, minimal('~/.claude', ['a.txt', 'skills']))
  await put(repo, 'claude/a.txt', 'new')
  await put(repo, 'claude/skills/nested/b.txt', 'second')
  await put(target, '.claude/a.txt', 'old')
  const outside = join(root, 'missing')
  await symlink(outside, join(target, '.claude/skills'))
  await assert.rejects(install({ home: target, repo, stdout: quiet }), /outside/)
  assert.equal(await readFile(join(target, '.claude/a.txt'), 'utf8'), 'old')
  assert.equal(await readlink(join(target, '.claude/skills')), outside)
  await assert.rejects(lstat(join(target, '.orchestra')), { code: 'ENOENT' })
  await assert.rejects(lstat(outside), { code: 'ENOENT' })
})

test('review: failed real local and file URL clones and throwing runners remove partial clone targets', async t => {
  const { home, root } = await fixture(t)
  for (const repo of [join(root, 'nonexistent'), `file://${root}/nonexistent`]) {
    await assert.rejects(install({ home, repo, stdout: quiet }), /git clone failed/)
    await assert.rejects(lstat(join(home, '.orchestra/setup')), { code: 'ENOENT' })
  }
  for (const throws of [false, true]) {
    const git = async (args: string[]) => {
      assert.deepEqual(args.slice(0, 3), ['clone', '--template=', '--'])
      await put(args.at(-1)!, 'partial', 'partial clone')
      if (throws) throw new Error('runner failed')
      return { code: 1, stdout: '', stderr: 'failed' }
    }
    await assert.rejects(install({ home, repo: 'https://invalid.test/setup.git', git, stdout: quiet }), /failed/)
    await assert.rejects(lstat(join(home, '.orchestra/setup')), { code: 'ENOENT' })
  }
})

test('review: clone has no timer or detachment and permits auth/proxy env while init and commit stay isolated', async t => {
  const { home } = await fixture(t)
  await put(home, 'fakebin/git', `#!${process.execPath}\nconsole.log(JSON.stringify({env:process.env,args:process.argv.slice(2)}))\n`, 0o755)
  const proxy = {
    SSH_AUTH_SOCK: '/fixture/socket', HTTP_PROXY: 'http://upper', HTTPS_PROXY: 'http://secure', NO_PROXY: 'local', http_proxy: 'http://lower', https_proxy: 'http://secure-lower', no_proxy: 'lower-local',
    GH_TOKEN: 'fixture-gh-token', GITHUB_TOKEN: 'fixture-github-token', GH_CONFIG_DIR: '/fixture/gh', XDG_CONFIG_HOME: '/fixture/xdg', GIT_SSH_COMMAND: 'ssh -i /fixture/key', GIT_SSH: '/fixture/ssh',
  }
  const git = realGit({ home, env: { PATH: join(home, 'fakebin'), ...proxy, GIT_CONFIG_GLOBAL: '/must-not-inherit', GIT_CONFIG_NOSYSTEM: '1', ANTHROPIC_AUTH_TOKEN: 'must-not-inherit' } })
  const timers = t.mock.method(globalThis, 'setTimeout')
  const spawns = t.mock.method(childProcess, 'spawn')
  syncBuiltinESMExports()
  t.after(() => { spawns.mock.restore(); syncBuiltinESMExports() })
  const cloned = await git(['clone', '--template=', 'fixture', 'target'], home)
  assert.equal(cloned.code, 0)
  assert.equal(timers.mock.callCount(), 0, 'clone must have no timer')
  assert.equal(spawns.mock.calls[0]!.arguments[2]!.detached, false, 'clone must remain in the terminal process group')
  timers.mock.restore()
  const clone = JSON.parse(cloned.stdout)
  assert.deepEqual(clone.args.slice(0, 4), ['-c', 'core.hooksPath=/dev/null', 'clone', '--template='])
  for (const [key, value] of Object.entries(proxy)) assert.equal(clone.env[key], value, key)
  assert.equal(clone.env.GIT_CONFIG_GLOBAL, undefined)
  assert.equal(clone.env.GIT_CONFIG_NOSYSTEM, undefined)
  assert.equal(clone.env.HOME, home)
  assert.equal(clone.env.ANTHROPIC_AUTH_TOKEN, undefined)
  for (const args of [['init', '--template='], ['commit', '-m', 'fixture']]) {
    const isolated = JSON.parse((await git(args, home)).stdout)
    assert.equal(spawns.mock.calls.at(-1)!.arguments[2]!.detached, true, 'timed git commands retain timeout process groups')
    assert.equal(isolated.env.GIT_CONFIG_GLOBAL, '/dev/null')
    assert.equal(isolated.env.GIT_CONFIG_NOSYSTEM, '1')
    assert.equal(isolated.env.GIT_TERMINAL_PROMPT, '0')
    for (const key of Object.keys(proxy)) assert.equal(isolated.env[key], undefined)
    assert.deepEqual(isolated.args.slice(0, 2), ['-c', 'core.hooksPath=/dev/null'])
  }
})

test('review: a local repo directory symlink is installed without invoking clone', async t => {
  const { home, repo, root } = await fixture(t)
  await writeManifest(repo, minimal())
  await put(repo, 'claude/a.txt', 'local repo')
  const alias = join(root, 'alias')
  await symlink(repo, alias)
  await install({ home, repo: alias, git: async () => { throw new Error('must not clone') }, stdout: quiet })
  assert.equal(await readFile(join(home, '.claude/a.txt'), 'utf8'), 'local repo')
})

test('review: probe timeout kills its whole process group including a spawned child', async t => {
  const { home } = await fixture(t)
  const exec = realExec({ home, env: {} })
  const result = await exec([process.execPath, '-e', `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(JSON.stringify({ parent: process.pid, child: child.pid }));
    setInterval(() => {}, 1000);
  `], { timeoutMs: 500 })
  assert.equal(result.code, 124)
  const pids: { parent: number; child: number } = JSON.parse(result.stdout)
  t.after(() => { try { process.kill(-pids.parent, 'SIGKILL') } catch {} })
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let attempt = 0; attempt < 20 && (alive(pids.parent) || alive(pids.child)); attempt++) await delay(25)
  assert.equal(alive(pids.parent), false)
  assert.equal(alive(pids.child), false, 'grandchild survived the timeout')
})


test('review: skipped-link diagnostic identifiers and targets are redacted', async t => {
  const { home, repo } = await fixture(t)
  const manifest = minimal('~/.claude', [])
  manifest.trees[0]!.skippedLinks = [{ path: 'TOKEN=q7Rk2mXv9LpT4wZs', target: 'AUTH=Xk9mQ2vL7pR4tZ8w' }]
  await writeManifest(repo, manifest)
  const report = await doctor({ home, repo, exec: GOOD_EXEC, env: {} })
  assert.equal(report.warn, 1)
  assert.equal(report.na, 0)
  assert.equal(report.total, 0)
  assert.equal(report.results[0]!.status, 'warn')
  assert.equal(report.results[0]!.required, false)
  assert.ok(!JSON.stringify(report).includes('q7Rk2mXv9LpT4wZs'))
  assert.ok(!JSON.stringify(report).includes('Xk9mQ2vL7pR4tZ8w'))
})
