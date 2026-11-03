import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Exec, ExecResult } from './exec.ts'
import { realExec, versionOf } from './exec.ts'
import { execBits, executable, isObject, isSubset, readJson, renderedFile, sha256, statIfExists, targetMode, walk } from './fsx.ts'
import type { Check, Tree } from './manifest.ts'
import { MANIFEST_FILE, readManifest } from './manifest.ts'
import { assertResolvedInside, expandHome, hasSymlink, HOME_TOKEN } from './paths.ts'
import { redactSecrets } from './rules.ts'
import { readState, resolveMachine } from './state.ts'

// 'warn' is a notice (an entry init did not capture): never scored, never fails the run.
export type CheckResult = { id: string; type: Check['type'] | 'tree' | 'secret' | 'path'; status: 'pass' | 'fail' | 'na' | 'warn'; required: boolean; detail: string; fix?: string }
export type DoctorReport = { repo: string; machine: string; passed: number; total: number; na: number; warn: number; ok: boolean; results: CheckResult[] }
export type DoctorOptions = { home: string; repo?: string; machine?: string; exec?: Exec; env?: Record<string, string | undefined>; stdout?: NodeJS.WritableStream }

export function redactDetail(text: string): string {
  const line = redactSecrets(text.split(/[\r\n]/, 1)[0] ?? '')
  return line.length > 200 ? line.slice(0, 200) + '…' : line
}

async function compareFile(source: string, destination: string, home: string, tree: Tree, merge: boolean): Promise<'missing' | 'changed' | 'mode' | undefined> {
  const local = await statIfExists(destination)
  if (!local) return 'missing'
  if (!local.isFile()) return 'changed'
  await assertResolvedInside(home, dirname(destination))
  const expected = await renderedFile(source, home)
  const actual = await readFile(destination)
  if (merge) {
    try { if (!isSubset(JSON.parse(expected.toString()), JSON.parse(actual.toString()))) return 'changed' }
    catch { return 'changed' }
  } else if (sha256(expected) !== sha256(actual)) return 'changed'
  const sourceStat = await statIfExists(source)
  // The same exec mask install derives from the local read bits, not just "is executable".
  return (local.mode & 0o111) === execBits(local.mode, executable(targetMode(sourceStat!.mode, tree.executable))) ? undefined : 'mode'
}

async function treeResult(home: string, repo: string, tree: Tree, entry: string): Promise<CheckResult> {
  const result: CheckResult = { id: `tree:${tree.id}/${entry}`, type: 'tree', status: 'fail', required: true, detail: '', fix: `orchestra install ${repo}` }
  const source = join(repo, tree.from, entry)
  const destination = join(expandHome(tree.to, home), entry)
  try {
    await assertResolvedInside(repo, join(repo, tree.from))
    const sourceStat = await statIfExists(source)
    if (!sourceStat || await hasSymlink(repo, source)) { result.detail = 'not in repo (re-run orchestra init)'; return result }
    if (sourceStat.isFile()) {
      const difference = await compareFile(source, destination, home, tree, tree.merge?.includes(entry) ?? false)
      result.status = difference ? 'fail' : 'pass'
      result.detail = difference === 'mode' ? 'not executable or mode differs' : difference === 'changed' ? 'differs' : difference ?? 'matches'
      return result
    }
    if (!sourceStat.isDirectory()) { result.detail = 'not in repo (re-run orchestra init)'; return result }
    const local = await statIfExists(destination)
    if (!local) { result.detail = 'missing'; return result }
    if (!local.isDirectory()) { result.detail = 'differs'; return result }
    await assertResolvedInside(home, dirname(destination))
    const differences = { missing: [] as string[], changed: [] as string[], mode: [] as string[] }
    for await (const file of walk(source)) {
      if (file.stat.isDirectory() && file.rel) {
        const path = join(destination, file.rel)
        await assertResolvedInside(home, dirname(path))
        const directory = await statIfExists(path)
        if (!directory) differences.missing.push(file.rel)
        else if (!directory.isDirectory()) differences.changed.push(file.rel)
      }
      if (!file.stat.isFile()) continue
      const difference = await compareFile(file.path, join(destination, file.rel), home, tree, false)
      if (difference) differences[difference].push(file.rel)
    }
    const details = Object.entries(differences).filter(([, files]) => files.length).map(([kind, files]) => `${kind}: ${files.join(', ')}`)
    result.status = details.length ? 'fail' : 'pass'
    result.detail = details.length ? `differs (${details.join('; ')})` : 'matches'
  } catch (error) { result.detail = error instanceof Error ? error.message : 'unreadable' }
  return result
}

function atLeast(version: string, minimum: string): boolean {
  const actual = version.split('.').map(Number)
  const min = minimum.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((actual[i] ?? 0) !== (min[i] ?? 0)) return (actual[i] ?? 0) > (min[i] ?? 0)
  }
  return true
}
function probeDetail(probe: ExecResult, timeoutMs: number): string {
  return probe.code === 124 ? `timed out after ${timeoutMs} ms` : probe.code === 0 ? 'ok' : `exit ${probe.code}: ${probe.stderr || probe.stdout}`
}
async function explicitResult(check: Check, home: string, machine: string, exec: Exec): Promise<CheckResult> {
  const result: CheckResult = { id: check.id, type: check.type, required: check.required ?? true, status: 'fail', detail: '', ...(check.fix ? { fix: check.fix } : {}) }
  if (check.machines && !check.machines.includes(machine)) return { ...result, status: 'na', detail: check.machines.join(', ') }
  const timeoutMs = check.timeoutMs ?? 20_000
  try {
    switch (check.type) {
      case 'cli': {
        const probe = await exec([check.bin, '--version'], { timeoutMs })
        const version = versionOf(probe.stdout + probe.stderr)
        if (probe.code === 127) result.detail = 'not found'
        else if (probe.code !== 0) result.detail = probeDetail(probe, timeoutMs)
        else if (!version) result.detail = 'no version in output'
        else if (check.min && !atLeast(version, check.min)) result.detail = `${check.bin} ${version} < ${check.min}`
        else { result.status = 'pass'; result.detail = `${check.bin} ${version}` }
        break
      }
      case 'command':
      case 'mcp': {
        const argv = check.type === 'mcp' ? ['claude', 'mcp', 'get', check.name] : check.run
        const probe = await exec(argv, { timeoutMs })
        result.status = probe.code === 0 ? 'pass' : 'fail'
        result.detail = probeDetail(probe, timeoutMs)
        break
      }
      case 'file': {
        const found = await statIfExists(expandHome(check.path, home))
        result.status = found ? 'pass' : 'fail'
        result.detail = found ? 'exists' : 'missing'
        break
      }
      case 'grep': {
        const text = await readFile(expandHome(check.path, home), 'utf8')
        const matches = new RegExp(check.pattern, 'm').test(text)
        result.status = matches ? 'pass' : 'fail'
        result.detail = matches ? 'matches' : 'pattern not found'
        break
      }
    }
  } catch (error) { result.detail = error instanceof Error ? error.message : 'check failed' }
  return result
}

export async function doctor(o: DoctorOptions): Promise<DoctorReport> {
  const home = resolve(o.home)
  const env = o.env ?? process.env
  const state = await readState(home)
  let repo = o.repo ?? state.repo
  if (!repo && await statIfExists(join(process.cwd(), MANIFEST_FILE))) repo = process.cwd()
  if (!repo) throw new Error('no setup found: run `orchestra install <url>` or pass --repo')
  repo = resolve(expandHome(repo, home))
  const manifest = await readManifest(repo)
  const machine = resolveMachine(o.machine, state, manifest)
  const exec = o.exec ?? realExec({ home, env })
  const results: CheckResult[] = []
  for (const tree of manifest.trees) {
    const notCaptured = new Set([...(tree.skippedLinks ?? []).map(link => link.path), ...(tree.skippedSecrets ?? [])])
    for (const entry of tree.include) {
      if (!notCaptured.has(entry)) results.push(await treeResult(home, repo, tree, entry))
    }
    for (const link of tree.skippedLinks ?? []) {
      const target = link.target.split(HOME_TOKEN).join('~')
      results.push({ id: `tree:${tree.id}/${redactSecrets(link.path)}`, type: 'tree', status: 'warn', required: false, detail: `not captured: symlink to ${target}` })
    }
    for (const path of tree.skippedSecrets ?? []) {
      const detail = path.includes('[redacted]') ? 'not captured: its name looks like a secret' : `not captured: secret detected (false positive? add "${tree.from}/${path}" to "allow")`
      results.push({ id: `tree:${tree.id}/${redactSecrets(path)}`, type: 'tree', status: 'warn', required: false, detail })
    }
  }
  for (const secret of manifest.secrets) {
    let present = typeof env[secret.env] === 'string' && env[secret.env]!.length > 0
    const [from, ...parts] = secret.file.split('/')
    const tree = manifest.trees.find(t => t.from === from)!
    if (!present) {
      const path = join(expandHome(tree.to, home), ...parts)
      try {
        await assertResolvedInside(home, dirname(path))
        if ((await statIfExists(path))?.isFile()) {
          let value = await readJson(path)
          for (const key of secret.path.split('.')) value = isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined
          present = typeof value === 'string' && value.length > 0
        }
      } catch { /* Presence checks never include file contents or secret values in diagnostics. */ }
    }
    results.push({ id: `secret:${secret.env}`, type: 'secret', required: true, status: present ? 'pass' : 'fail', detail: present ? 'present' : 'missing', fix: `add env.${secret.env} to ${tree.to}/${parts.join('/')} on this machine (kept local, never in the setup repo)` })
  }
  for (const tree of manifest.trees.filter(t => t.executable)) {
    const present = (env.PATH ?? '').split(':').includes(expandHome(tree.to, home))
    results.push({ id: `path:${tree.id}`, type: 'path', required: false, status: present ? 'pass' : 'fail', detail: present ? 'on PATH' : 'not on PATH', fix: `add ${tree.to} to PATH` })
  }
  for (const check of manifest.checks) results.push(await explicitResult(check, home, machine, exec))
  for (const result of results) {
    result.detail = redactDetail(result.detail)
    if (result.fix) result.fix = redactSecrets(result.fix)
  }
  const na = results.filter(r => r.status === 'na').length
  const warn = results.filter(r => r.status === 'warn').length
  const report: DoctorReport = {
    repo: redactSecrets(repo), machine: redactSecrets(machine), results,
    passed: results.filter(r => r.status === 'pass').length,
    total: results.length - na - warn, na, warn,
    ok: !results.some(r => r.status === 'fail' && r.required),
  }
  if (o.stdout) o.stdout.write(formatReport(report))
  return report
}

export function formatReport(r: DoctorReport): string {
  const lines = [
    `Orchestra doctor · machine ${r.machine} · repo ${r.repo}`,
    `${r.passed}/${r.total} ready${r.na ? ` (${r.na} n/a on ${r.machine})` : ''}${r.warn ? `, ${r.warn} not captured` : ''}`,
  ]
  for (const result of r.results) {
    if (result.status === 'fail') lines.push(`FAIL  ${result.id}${result.required ? '' : ' (optional)'}  ${result.detail}${result.fix ? `  fix: ${result.fix}` : ''}`)
    if (result.status === 'na') lines.push(` n/a  ${result.id}  ${result.detail}`)
    if (result.status === 'warn') lines.push(`warn  ${result.id}  ${result.detail}`)
  }
  lines.push(`ok  ${r.passed} checks passed`)
  return lines.join('\n') + '\n'
}
