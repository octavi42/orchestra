import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { chmod, cp, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { allowedBinary } from './rules.ts'
import { renderHome } from './paths.ts'

export async function statIfExists(path: string): Promise<Stats | undefined> {
  try { return await lstat(path) }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
}
export async function names(path: string): Promise<string[]> {
  if (!(await statIfExists(path))) return []
  return (await readdir(path)).sort()
}
export type WalkEntry = { path: string; rel: string; stat: Stats }
export async function* walk(root: string, skip: (rel: string) => boolean = () => false): AsyncGenerator<WalkEntry> {
  async function* visit(path: string): AsyncGenerator<WalkEntry> {
    const rel = relative(root, path)
    if (skip(rel)) return
    const stat = await statIfExists(path)
    if (!stat) return
    yield { path, rel, stat }
    if (stat.isDirectory()) for (const name of await names(path)) yield* visit(join(path, name))
  }
  yield* visit(root)
}
export function isText(data: Buffer): boolean {
  if (data.subarray(0, 8192).includes(0)) return false
  try { new TextDecoder('utf-8', { fatal: true }).decode(data); return true }
  catch { return false }
}
export async function textFile(path: string): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    if ((await file.stat()).size > 2 * 1024 * 1024) return false
    return isText(await file.readFile())
  } finally { await file.close() }
}
export const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
export const executable = (mode: number): boolean => (mode & 0o111) !== 0
export const targetMode = (sourceMode: number, force?: boolean): number => force || executable(sourceMode) ? 0o755 : 0o644
// Exec bits for an existing file: they follow its read bits (r-- becomes r-x), so 0600 gives 0700, 0641 gives 0750.
export const execBits = (localMode: number, wanted: boolean): number => wanted ? ((localMode & 0o444) >> 2) || 0o100 : 0
export async function renderedFile(path: string, home: string): Promise<Buffer> {
  const data = await readFile(path)
  return !allowedBinary(path) && isText(data) ? Buffer.from(renderHome(data.toString('utf8'), home)) : data
}
export async function writeWithMode(path: string, data: Buffer, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, data, { mode })
  await chmod(path, mode)
}
export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export function deepMerge(local: unknown, repo: unknown): unknown {
  if (!isObject(local) || !isObject(repo)) return repo
  const result = { ...local }
  for (const [key, value] of Object.entries(repo)) {
    Object.defineProperty(result, key, { value: deepMerge(Object.hasOwn(local, key) ? local[key] : undefined, value), enumerable: true, writable: true, configurable: true })
  }
  return result
}
export function isSubset(repo: unknown, local: unknown): boolean {
  if (isObject(repo) && isObject(local)) return Object.entries(repo).every(([key, value]) => Object.hasOwn(local, key) && isSubset(value, local[key]))
  return isDeepStrictEqual(repo, local)
}
export async function moveBackup(source: string, destination: string): Promise<void> {
  if (await statIfExists(destination)) throw new Error(`backup target already exists: ${destination}`)
  await mkdir(dirname(destination), { recursive: true })
  try { await rename(source, destination) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await cp(source, destination, { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false })
    await rm(source, { recursive: true })
  }
}
export async function readJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error(`invalid JSON in ${path}`)
    throw error
  }
}
