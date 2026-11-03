import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const HOME_TOKEN = '{{HOME}}'
export function expandHome(path: string, home: string): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
}
export function validateHome(home: string): void {
  if (/["'\\\r\n]/.test(home) || home.includes('{{')) throw new Error('home path contains unsupported template characters')
}
export function assertInside(root: string, path: string): void {
  const rel = relative(root, path)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${path} resolves outside ${root}`)
}
export async function resolvedPath(path: string): Promise<string> {
  try { return await realpath(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    // A dangling symlink is not a missing directory that is safe to create.
    try {
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`path is a dangling symlink: ${path}`)
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError
    }
    const parent = dirname(path)
    if (parent === path) throw error
    return join(await resolvedPath(parent), relative(parent, path))
  }
}
export async function assertResolvedInside(root: string, path: string): Promise<void> {
  const absoluteRoot = resolve(root)
  const absolutePath = resolve(path)
  assertInside(absoluteRoot, absolutePath)
  const canonicalRoot = await resolvedPath(absoluteRoot)
  let ancestor = absoluteRoot
  // Checking only the final realpath misses a link that leaves home then links back in.
  for (const part of relative(absoluteRoot, absolutePath).split(sep).filter(Boolean)) {
    ancestor = join(ancestor, part)
    const target = await resolvedPath(ancestor)
    try { assertInside(canonicalRoot, target) }
    catch { throw new Error(`${path} resolves outside ${root} (${ancestor} -> ${target})`) }
  }
}
export async function hasSymlink(root: string, path: string): Promise<boolean> {
  assertInside(root, path)
  let current = root
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part)
    try { if ((await lstat(current)).isSymbolicLink()) return true }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
  return false
}
export function templateHome(text: string, homes: string[]): string {
  for (const home of [...new Set(homes)].sort((a, b) => b.length - a.length)) {
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_./~-])${escaped}(?=$|[^A-Za-z0-9_.-])`, 'g'), HOME_TOKEN)
  }
  return text
}
export const renderHome = (text: string, home: string): string => text.split(HOME_TOKEN).join(home)

export async function assertRepoSeparate(repo: string, path: string, leaf = false): Promise<void> {
  const canonicalRepo = await resolvedPath(repo)
  let canonicalPath: string
  try { canonicalPath = await resolvedPath(path) }
  catch (error) {
    // A dangling destination leaf is replaceable; it has no realpath to overlap.
    if (leaf && (await lstat(path)).isSymbolicLink()) {
      try { await realpath(path) } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return
      }
    }
    throw error
  }
  const contains = (root: string, child: string) => {
    const rel = relative(root, child)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }
  if (contains(canonicalRepo, canonicalPath) || contains(canonicalPath, canonicalRepo)) {
    throw new Error(`repo path overlaps home tree/include: ${repo} and ${path}`)
  }
}
