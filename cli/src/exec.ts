import { spawn } from 'node:child_process'

export type ExecResult = { code: number; stdout: string; stderr: string }
export type Exec = (argv: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>
export type GitRunner = (args: string[], cwd: string) => Promise<ExecResult>
type RunnerOptions = { home: string; env?: Record<string, string | undefined> }

function environment(o: RunnerOptions): Record<string, string> {
  const env: Record<string, string> = { HOME: o.home }
  for (const [key, value] of Object.entries(o.env ?? process.env)) {
    if (value !== undefined && /^(PATH|LANG|LC_.*|TERM|TMPDIR|NO_COLOR)$/.test(key)) env[key] = value
  }
  return env
}

function run(argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number | undefined): Promise<ExecResult> {
  return new Promise(resolve => {
    const [bin, ...args] = argv
    if (!bin) return resolve({ code: 127, stdout: '', stderr: 'missing program' })
    const child = spawn(bin, args, { cwd, env, shell: false, detached: timeoutMs !== undefined, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let finished = false
    const cap = (previous: Buffer, chunk: Buffer) => Buffer.concat([previous, chunk.subarray(0, Math.max(0, 65_536 - previous.length))])
    child.stdout.on('data', (chunk: Buffer) => { stdout = cap(stdout, chunk) })
    child.stderr.on('data', (chunk: Buffer) => { stderr = cap(stderr, chunk) })
    const finish = (code: number) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ code, stdout: stdout.toString(), stderr: stderr.toString() })
    }
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
        }
      }
      child.stdout.destroy()
      child.stderr.destroy()
      finish(124)
    }, timeoutMs)
    child.on('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ENOENT' ? 127 : 1))
    child.on('close', code => finish(code ?? 1))
  })
}

export function realExec(o: RunnerOptions): Exec {
  const env = environment(o)
  return (argv, opts) => run(argv, o.home, env, opts?.timeoutMs ?? 20_000)
}

export function realGit(o: RunnerOptions): GitRunner {
  return (args, cwd) => {
    const clone = args[0] === 'clone'
    const env = environment(o)
    env.GIT_TERMINAL_PROMPT = '0'
    if (clone) {
      for (const [key, value] of Object.entries(o.env ?? process.env)) {
        if (value !== undefined && /^(SSH_AUTH_SOCK|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|http_proxy|https_proxy|no_proxy|GH_TOKEN|GITHUB_TOKEN|GH_CONFIG_DIR|XDG_CONFIG_HOME|GIT_SSH_COMMAND|GIT_SSH)$/.test(key)) env[key] = value
      }
    } else {
      env.GIT_CONFIG_GLOBAL = '/dev/null'
      env.GIT_CONFIG_NOSYSTEM = '1'
    }
    return run(['git', '-c', 'core.hooksPath=/dev/null', ...args], cwd, env, clone ? undefined : 20_000)
  }
}

export function versionOf(output: string): string | undefined {
  return output.match(/\d+\.\d+(?:\.\d+)?/)?.[0]
}
