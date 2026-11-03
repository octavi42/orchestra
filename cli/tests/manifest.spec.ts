import assert from 'node:assert/strict'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import type { Manifest } from '../src/manifest.ts'
import { MANIFEST_FILE, readManifest, SCHEMA } from '../src/manifest.ts'
import { tmp } from './helpers.ts'

const base = (): Manifest => ({
  schema: SCHEMA,
  name: 'owner',
  trees: [{ id: 'claude', from: 'claude', to: '~/.claude', include: ['CLAUDE.md'] }],
  secrets: [],
  models: {},
  checks: [{ id: 'cli:claude', type: 'cli', bin: 'claude' }],
})

async function rejects(t: { after: (fn: () => unknown) => void }, mutate: (m: Manifest) => void, re: RegExp) {
  const repo = await tmp('manifest-')
  t.after(() => rm(repo, { recursive: true, force: true }))
  const m = base()
  mutate(m)
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(m))
  await assert.rejects(readManifest(repo), re)
}

test('readManifest validates ids, path shapes and check records before anything runs', async t => {
  await rejects(t, m => m.checks.push({ id: 'cli:claude', type: 'file', path: '~/x' }), /duplicate.*cli:claude/i)
  await rejects(t, m => m.trees.push({ id: 'claude', from: 'other', to: '~/.other', include: [] }), /duplicate.*claude/i)
  await rejects(t, m => m.trees.push({ id: 'two', from: 'claude', to: '~/.other', include: [] }), /from.*claude/i)
  await rejects(t, m => { m.trees[0]!.to = '/etc' }, /to.*~\//i)
  await rejects(t, m => { m.trees[0]!.to = '~/.claude/../..' }, /to|escape/i)
  await rejects(t, m => { m.trees[0]!.from = '.git' }, /from/i)
  await rejects(t, m => { m.trees[0]!.include.push('a/b') }, /include.*single/i)
  await rejects(t, m => { m.trees[0]!.include.push('..') }, /include/i)
  await rejects(t, m => m.checks.push({ id: 'bad', type: 'grep', path: '~/x', pattern: '(' }), /pattern|regex/i)
  await rejects(t, m => m.checks.push({ id: 'bad', type: 'command', run: [] }), /run/i)
  await rejects(t, m => m.checks.push({ id: 'bad', type: 'teleport' } as never), /type/i)
  await rejects(t, m => { (m as { schema: number }).schema = 2 }, /schema/)
})

test('readManifest accepts the documented shape and fills in nothing silently', async t => {
  const repo = await tmp('manifest-')
  t.after(() => rm(repo, { recursive: true, force: true }))
  const m = base()
  m.defaultMachine = 'mac'
  m.checks.push({ id: 'login:gh', type: 'command', run: ['gh', 'auth', 'status'], timeoutMs: 5_000, machines: ['mac'], required: false, fix: 'gh auth login' })
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(m))
  assert.deepEqual(await readManifest(repo), m)
})

test('tree from may not be a repo name init owns, in any case (APFS folds case)', async t => {
  for (const from of ['.git', '.GIT', 'orchestra.json', 'Orchestra.JSON', '.gitignore', '.GitIgnore', 'README.md', 'readme.MD', '.orchestra-staging-x', '.Orchestra-Trash-1']) {
    await rejects(t, m => { m.trees[0]!.from = from }, /from/i)
  }
  // Two trees that differ only in case are the same directory.
  await rejects(t, m => m.trees.push({ id: 'two', from: 'CLAUDE', to: '~/.other', include: [] }), /from.*CLAUDE/i)
})
