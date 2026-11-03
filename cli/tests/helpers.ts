// Shared fixtures for the setup-sync tests. Everything runs inside a fake HOME
// under the OS temp dir; nothing here touches the real ~/.claude, ~/.agents,
// ~/.codex or ~/.local/bin. Probes (`exec`) are always faked. Git is real but
// runs with an isolated environment (see `isolatedGit`).
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

import type { DoctorReport, CheckResult } from '../src/doctor.ts'
import type { Exec } from '../src/exec.ts'

const run = promisify(execFile)

// Looks like an Anthropic key so the content scanner must also catch it.
export const SECRET = 'sk-ant-api03-FAKE000000000000000000000000'
// A GitHub classic token shape, planted in a hook to prove files holding
// secret-looking strings are refused.
export const LEAK = 'ghp_' + 'A'.repeat(36)
// Template token the repo copies use in place of the absolute home path.
export const TOKEN = '{{HOME}}'

export async function tmp(prefix = 'orchestra-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

export async function put(root: string, rel: string, content: string | Buffer, mode?: number): Promise<void> {
  const file = join(root, rel)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
  if (mode !== undefined) await chmod(file, mode)
}

export async function text(root: string, rel: string): Promise<string> {
  return readFile(join(root, rel), 'utf8')
}

export async function json(root: string, rel: string): Promise<any> {
  return JSON.parse(await text(root, rel))
}

export const exists = (p: string) => readFile(p).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'EISDIR')

// Every file under root as a sorted list of posix-style relative paths.
// Symlinks are listed, not followed. `skip` drops whole subtrees by relative path.
export async function walk(root: string, skip: (rel: string) => boolean = () => false): Promise<string[]> {
  const out: string[] = []
  const visit = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      const rel = relative(root, abs).split(sep).join('/')
      if (skip(rel)) continue
      if (entry.isDirectory()) await visit(abs)
      else out.push(rel)
    }
  }
  await visit(root)
  return out.sort()
}

export const skipGit = (rel: string) => rel === '.git' || rel.startsWith('.git/')

// Content snapshot of a repo (minus its .git), for before/after comparisons.
export async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const rel of await walk(root, skipGit)) out[rel] = await readFile(join(root, rel), 'latin1')
  return out
}

// Git with no user config, no system config, no hooks, no signing, no prompts.
export async function isolatedGit(args: string[], cwd: string): Promise<void> {
  await run('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
}

// A machine that looks like the owner's: real config next to state, caches,
// secrets and third-party binaries that must never end up in a setup repo.
export async function seedHome(home: string): Promise<void> {
  // Config worth keeping. Absolute paths into this HOME must be templated.
  await put(home, '.claude/CLAUDE.md', `@~/.agents/GLOBAL.md\n\n@RTK.md\n\nMy vault lives at \`${home}/vault/\`.\n`)
  await put(home, '.claude/RTK.md', '# RTK\n\nToken-optimized proxy.\n')
  await put(
    home,
    '.claude/settings.json',
    JSON.stringify(
      {
        env: { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: SECRET, CLAUDE_CODE_FLAG: '1' },
        model: 'opus[1m]',
        effortLevel: 'high',
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `bash '${home}/.claude/hooks/guard.sh'`, timeout: 5 }] }] },
        enabledPlugins: { 'orchestra@orchestra': true },
      },
      null,
      2,
    ),
  )
  await put(home, '.claude/agents/fable-planner.md', '---\nname: fable-planner\nmodel: claude-fable-5-1\n---\nPlan the change.\n')
  await put(home, '.claude/hooks/guard.sh', '#!/bin/bash\nexit 0\n', 0o755)
  // Literal shell ${HOME} must survive the round trip untouched; a sibling
  // directory whose name merely starts with the home path must not be templated.
  await put(home, '.claude/hooks/literal.sh', `#!/bin/bash\necho "\${HOME}/x"\nls ${home}x/other\nexport TOKEN="$MY_TOKEN"\n# docs: OPENAI_API_KEY=your-key-here\n`, 0o755)
  await put(home, '.claude/hooks/__pycache__/guard.cpython-314.pyc', Buffer.from([0, 1, 2, 3]))
  await put(home, '.claude/commands/eod.md', `Read \`${home}/vault/Daily Notes/\` for today.\n`)
  await put(home, '.claude/skills/good/SKILL.md', '---\nname: good\n---\nA small skill.\n')
  // Images are the one binary kind allowed in; anything else binary is refused.
  await put(home, '.claude/skills/good/diagram.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), Buffer.from('png')]))
  await put(home, '.claude/skills/heavy/SKILL.md', '---\nname: heavy\n---\nHas deps.\n')
  await put(home, '.claude/skills/heavy/tool.bin', Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0]), Buffer.from('elf')]))
  await put(home, '.claude/skills/heavy/node_modules/pkg/index.js', 'module.exports = 1\n')
  await put(home, '.claude/skills/heavy/.git/HEAD', 'ref: refs/heads/main\n')
  await put(home, '.claude/skills/heavy/.venv/bin/python', '#!/bin/sh\n')
  await put(home, '.claude/skills/heavy/run.log', 'noise\n')
  await put(home, '.claude/skills/heavy/poetry.lock', '[[package]]\nname = "x"\n')
  await put(home, '.claude/skills/synced/0c80108c-uuid_8efdc8f1-uuid/SKILL.md', 'managed by Claude Code, not by the user\n')
  await put(home, '.claude/scripts/backfill.py', 'print(1)\n')

  // State, caches and credentials: never captured.
  await put(home, '.claude/projects/-Users-x-repo/abc.jsonl', '{"type":"user","message":"hi"}\n')
  await put(home, '.claude/sessions/s1.json', '{}')
  await put(home, '.claude/session-summaries/s1.md', 'summary')
  await put(home, '.claude/history.jsonl', '{"display":"hi"}\n')
  await put(home, '.claude/file-history/f1', 'old')
  await put(home, '.claude/telemetry/t.json', '{}')
  await put(home, '.claude/cache/c', 'c')
  await put(home, '.claude/paste-cache/p.txt', 'p')
  await put(home, '.claude/shell-snapshots/snap.sh', 'export X=1\n')
  await put(home, '.claude/session-env/e', 'e')
  await put(home, '.claude/debug/d.log', 'd')
  await put(home, '.claude/plugins/installed_plugins.json', '{}')
  await put(home, '.claude/settings.json.bak-2026-10-23', '{"old":true}')
  await put(home, '.claude/CLAUDE.md.bak-2026-10-20', 'old')
  await put(home, '.claude/.credentials.json', '{"claudeAiOauth":{"accessToken":"oauth-FAKE"}}')
  await put(
    home,
    '.claude.json',
    JSON.stringify({
      oauthAccount: { emailAddress: 'owner@example.com' },
      mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/mcp' } },
      projects: {},
    }),
  )

  // ~/.agents (shared rules + skills installed by the skills CLI)
  await put(home, '.agents/GLOBAL.md', `## Vault\n\nLives at \`${home}/vault/\`.\n`)
  await put(home, '.agents/skills/figma/SKILL.md', '---\nname: figma\n---\n')
  await put(home, '.agents/.skill-lock.json', JSON.stringify({ version: 3, skills: {} }))

  // ~/.codex is v2: present on the machine, not captured.
  await put(home, '.codex/AGENTS.md', '# codex rules\n')
  await put(home, '.codex/auth.json', '{"token":"FAKE"}')

  // ~/.local/bin: own scripts (text) mixed with installed binaries and symlinks.
  await put(home, '.local/bin/astra', '#!/bin/bash\ncodex exec "$@"\n', 0o755)
  await put(home, '.local/bin/agent-ping', '#!/usr/bin/env python3\nprint("sent")\n', 0o755)
  await put(home, '.local/bin/devbox.bak-1791961874', '#!/bin/bash\n', 0o755)
  await put(home, '.local/bin/coder', Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]), Buffer.from('mach-o payload')]), 0o755)
  await put(home, '.local/share/claude/versions/2.1.312', '#!/bin/sh\necho claude\n', 0o755)
  await symlink(join(home, '.local/share/claude/versions/2.1.312'), join(home, '.local/bin/claude'))
}

// Fake process runner: keyed by the full argv joined with spaces, falling back
// to the bare binary name. Anything unknown is "not found" (exit 127).
export function fakeExec(table: Record<string, { code: number; stdout?: string; stderr?: string }>): Exec {
  return async argv => {
    const hit = table[argv.join(' ')] ?? table[argv[0] ?? '']
    if (!hit) return { code: 127, stdout: '', stderr: `${argv[0]}: command not found` }
    return { code: hit.code, stdout: hit.stdout ?? '', stderr: hit.stderr ?? '' }
  }
}

// A fully set up machine: every CLI present, logged in, MCP server registered.
export const GOOD_TABLE = {
  'claude --version': { code: 0, stdout: '2.1.312 (Claude Code)\n' },
  'codex --version': { code: 0, stdout: 'codex-cli 0.165.0\n' },
  'cursor-agent --version': { code: 0, stdout: '2026.09.02-c22c1a3\n' },
  'gemini --version': { code: 0, stdout: '0.66.0\n' },
  'rtk --version': { code: 0, stdout: 'rtk 0.47.0\n' },
  'gh --version': { code: 0, stdout: 'gh version 2.100.0 (2026-09-03)\n' },
  'codex login status': { code: 0, stdout: 'Logged in using ChatGPT\n' },
  'gh auth status': { code: 0, stdout: 'Logged in to github.com\n' },
  'claude mcp get linear': { code: 0, stdout: 'linear: https://mcp.linear.app/mcp (HTTP)\n' },
}
export const GOOD_EXEC: Exec = fakeExec(GOOD_TABLE)

export const byId = (report: DoctorReport): Record<string, CheckResult | undefined> => Object.fromEntries(report.results.map(r => [r.id, r]))
