import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const MANIFEST_FILE = 'orchestra.json'
export const SCHEMA = 1

export type Tree = {
  id: string
  from: string
  to: string
  include: string[]
  exclude?: string[]
  merge?: string[]
  executable?: boolean
  skippedLinks?: { path: string; target: string }[]
  skippedSecrets?: string[]
}
export type Secret = { env: string; file: string; path: string }
type Common = { id: string; required?: boolean; machines?: string[]; fix?: string; timeoutMs?: number }
export type Check = Common & (
  | { type: 'cli'; bin: string; min?: string }
  | { type: 'command'; run: string[] }
  | { type: 'file'; path: string }
  | { type: 'grep'; path: string; pattern: string }
  | { type: 'mcp'; name: string }
)
export type Manifest = {
  schema: 1
  name: string
  defaultMachine?: string
  trees: Tree[]
  secrets: Secret[]
  allow?: string[]
  models: Record<string, string>
  checks: Check[]
}

function requireThat(ok: unknown, problem: string): asserts ok {
  if (!ok) throw new Error(problem)
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function string(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(string)
}
function segment(value: unknown): value is string {
  return string(value) && !/[\\/]/.test(value) && value !== '.' && value !== '..'
}
// Repo names init owns. Compared case-insensitively: on APFS `.GIT` is `.git`.
function reserved(name: string): boolean {
  return ['.git', 'orchestra.json', '.gitignore', 'readme.md'].includes(name.toLowerCase()) || name.toLowerCase().startsWith('.orchestra-')
}
function relativePath(value: unknown): value is string {
  return string(value) && !value.includes('\\') && value.split('/').every(segment)
}

export function validateManifest(value: unknown): asserts value is Manifest {
  requireThat(record(value), 'manifest must be an object')
  requireThat(value.schema === SCHEMA, `unsupported schema: ${String(value.schema)}`)
  requireThat(string(value.name), 'name must be a non-empty string')
  requireThat(value.defaultMachine === undefined || string(value.defaultMachine), 'invalid defaultMachine')
  requireThat(Array.isArray(value.trees), 'trees must be an array')
  const ids = new Set<string>()
  const sources = new Set<string>()
  const destinations: string[] = []
  const uniqueId = (id: unknown) => {
    requireThat(string(id), 'id must be a non-empty string')
    requireThat(!ids.has(id), `duplicate id ${id}`)
    ids.add(id)
  }
  for (const tree of value.trees) {
    requireThat(record(tree), 'tree must be an object')
    uniqueId(tree.id)
    requireThat(segment(tree.from) && !reserved(tree.from), 'from path must be a single segment, not .git, orchestra.json, .gitignore, README.md or .orchestra-*')
    requireThat(![...sources].some(from => from.toLowerCase() === (tree.from as string).toLowerCase()), `duplicate from ${tree.from}`)
    sources.add(tree.from)
    requireThat(string(tree.to) && tree.to.startsWith('~/') && relativePath(tree.to.slice(2)), 'to path must be ~/ rooted without escaping segments')
    requireThat(!destinations.some(to => to === tree.to || to.startsWith(`${tree.to}/`) || (tree.to as string).startsWith(`${to}/`)), 'overlapping tree destination paths')
    destinations.push(tree.to)
    if (tree.skippedLinks !== undefined) {
      requireThat(Array.isArray(tree.skippedLinks), 'skippedLinks must be an array')
      const links = new Set<string>()
      for (const link of tree.skippedLinks) {
        requireThat(record(link) && relativePath(link.path) && string(link.target), 'invalid skippedLinks path or target')
        requireThat(!links.has(link.path), 'duplicate skippedLinks path')
        links.add(link.path)
      }
    }
    if (tree.skippedSecrets !== undefined) {
      requireThat(strings(tree.skippedSecrets) && tree.skippedSecrets.every(relativePath), 'invalid skippedSecrets path')
      requireThat(new Set(tree.skippedSecrets).size === tree.skippedSecrets.length, 'duplicate skippedSecrets path')
    }
    requireThat(Array.isArray(tree.include) && tree.include.every(segment), 'include path must be a single segment')
    const include = tree.include
    requireThat(new Set(include).size === include.length, 'duplicate include path')
    requireThat(tree.exclude === undefined || (strings(tree.exclude) && tree.exclude.every(relativePath)), 'exclude path must be relative without ..')
    requireThat(tree.merge === undefined || (strings(tree.merge) && tree.merge.every(p => segment(p) && include.includes(p))), 'merge paths must be members of include')
    requireThat(tree.executable === undefined || typeof tree.executable === 'boolean', 'executable must be boolean')
  }
  requireThat(Array.isArray(value.secrets), 'secrets must be an array')
  for (const secret of value.secrets) {
    requireThat(record(secret) && string(secret.env), 'invalid secret env')
    requireThat(relativePath(secret.file) && sources.has(secret.file.split('/')[0]!) && secret.file.includes('/'), 'invalid secret file path')
    requireThat(string(secret.path) && secret.path.split('.').every(string), 'invalid secret property path')
  }
  if (value.allow !== undefined) {
    requireThat(strings(value.allow) && value.allow.every(path => relativePath(path) && path.includes('/') && sources.has(path.split('/')[0]!)), 'allow entries must be repo-relative file paths inside a tree')
    requireThat(new Set(value.allow).size === value.allow.length, 'duplicate allow path')
  }
  requireThat(record(value.models) && Object.values(value.models).every(string), 'models must map names to strings')
  requireThat(Array.isArray(value.checks), 'checks must be an array')
  for (const check of value.checks) {
    requireThat(record(check), 'check must be an object')
    uniqueId(check.id)
    requireThat(check.required === undefined || typeof check.required === 'boolean', 'required must be boolean')
    requireThat(check.machines === undefined || strings(check.machines), 'machines must be strings')
    requireThat(check.fix === undefined || string(check.fix), 'fix must be a string')
    requireThat(check.timeoutMs === undefined || (typeof check.timeoutMs === 'number' && Number.isInteger(check.timeoutMs) && check.timeoutMs > 0 && check.timeoutMs <= 2_147_483_647), 'timeoutMs must be a positive timer duration')
    switch (check.type) {
      case 'cli':
        requireThat(string(check.bin), 'cli bin must be a string')
        requireThat(check.min === undefined || (string(check.min) && /^\d+\.\d+(?:\.\d+)?$/.test(check.min)), 'invalid min version')
        break
      case 'command':
        requireThat(Array.isArray(check.run) && string(check.run[0]) && check.run.every(a => typeof a === 'string' && !a.includes('\0')), 'run must be a non-empty argv array')
        break
      case 'file':
      case 'grep':
        requireThat(string(check.path) && !check.path.split(/[\\/]/).includes('..'), 'invalid check path')
        if (check.type === 'grep') {
          requireThat(typeof check.pattern === 'string', 'pattern must be a string')
          try { new RegExp(check.pattern, 'm') } catch { throw new Error('invalid pattern regex') }
        }
        break
      case 'mcp':
        requireThat(string(check.name), 'mcp name must be a string')
        break
      default: throw new Error(`unknown check type: ${String(check.type)}`)
    }
  }
}

export async function readManifest(repo: string): Promise<Manifest> {
  let value: unknown
  try { value = JSON.parse(await readFile(join(repo, MANIFEST_FILE), 'utf8')) }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('invalid orchestra.json JSON')
    throw error
  }
  validateManifest(value)
  return value
}

export async function writeManifest(repo: string, m: Manifest): Promise<void> {
  validateManifest(m)
  await writeFile(join(repo, MANIFEST_FILE), JSON.stringify(m, null, 2) + '\n')
}
