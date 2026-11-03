import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { doctor, formatReport, redactDetail } from './doctor.ts'
import type { Exec, GitRunner } from './exec.ts'
import { realExec, realGit } from './exec.ts'
import { init } from './init.ts'
import { install } from './install.ts'
import { expandHome } from './paths.ts'

export type MainContext = { home?: string; exec?: Exec; git?: GitRunner; env?: Record<string, string | undefined>; stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream }

const HELP = `Usage:
  orchestra init [--repo <dir>] [--name <name>] [--machine <machine>]
  orchestra install <git-url-or-path> [--machine <machine>]
  orchestra doctor [--repo <dir>] [--machine <machine>] [--json]
  orchestra sync                     Reserved for v2
  orchestra help

init captures config; install copies it; doctor reports readiness.
`

export async function main(argv: string[], ctx: MainContext = {}): Promise<number> {
  const stdout = ctx.stdout ?? process.stdout
  const stderr = ctx.stderr ?? process.stderr
  const [command = 'help', ...args] = argv
  try {
    if (['help', '--help', '-h'].includes(command)) {
      if (args.length) throw new Error('help takes no arguments')
      stdout.write(HELP)
      return 0
    }
    if (!['init', 'install', 'doctor', 'sync'].includes(command)) throw new Error(`unknown command: ${command}; run orchestra help`)
    const { values, positionals } = parseArgs({
      args, allowPositionals: true, strict: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        ...(command === 'init' || command === 'doctor' ? { repo: { type: 'string' as const } } : {}),
        ...(command !== 'sync' ? { machine: { type: 'string' as const } } : {}),
        ...(command === 'init' ? { name: { type: 'string' as const } } : {}),
        ...(command === 'doctor' ? { json: { type: 'boolean' as const } } : {}),
      },
    })
    if (values.help) { stdout.write(HELP); return 0 }
    if (positionals.length !== (command === 'install' ? 1 : 0)) throw new Error(`invalid arguments for ${command}; run orchestra help`)
    if (command === 'sync') {
      stderr.write('sync is v2. For now: `orchestra init --repo <setup dir>` re-captures this machine (idempotent), then commit and push; elsewhere `git pull` and `orchestra install <dir>`.\n')
      return 2
    }
    const home = ctx.home ?? process.env.HOME ?? homedir()
    const env = ctx.env ?? process.env
    const machine = typeof values.machine === 'string' ? values.machine : undefined
    const repo = typeof values.repo === 'string' ? values.repo : undefined
    const name = typeof values.name === 'string' ? values.name : undefined
    if (command === 'init') {
      await init({ home, repo: expandHome(repo ?? process.cwd(), home), name, machine, exec: ctx.exec ?? realExec({ home, env }), git: ctx.git ?? realGit({ home, env }), stdout })
      return 0
    }
    if (command === 'install') {
      await install({ home, repo: expandHome(positionals[0]!, home), machine, git: ctx.git ?? realGit({ home, env }), stdout })
      return 0
    }
    const report = await doctor({ home, repo, machine, exec: ctx.exec, env })
    stdout.write(values.json ? JSON.stringify(report, null, 2) + '\n' : formatReport(report))
    return report.ok ? 0 : 1
  } catch (error) {
    stderr.write(`orchestra: ${redactDetail(error instanceof Error ? error.message : String(error))}\n`)
    return 2
  }
}
