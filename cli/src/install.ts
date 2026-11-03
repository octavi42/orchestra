import type { Stats } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { GitRunner } from './exec.ts'
import { realGit } from './exec.ts'
import { deepMerge, execBits, executable, moveBackup, renderedFile, statIfExists, targetMode, walk, writeWithMode } from './fsx.ts'
import { readManifest } from './manifest.ts'
import { assertRepoSeparate, assertResolvedInside, expandHome, hasSymlink, validateHome } from './paths.ts'
import { redactSecrets } from './rules.ts'
import { readState, resolveMachine } from './state.ts'

export type InstallOptions = { home: string; repo: string; machine?: string; git?: GitRunner; now?: () => Date; stdout?: NodeJS.WritableStream }
export type InstallResult = {
  repo: string
  machine: string
  written: string[]
  unchanged: string[]
  backedUp: { path: string; backup: string }[]
  backupDir?: string
}
type PlannedFile = { source: string; destination: string; mode: number; merge: boolean; directory: boolean; local?: Stats; content?: Buffer; previous?: Buffer }

export async function install(o: InstallOptions): Promise<InstallResult> {
  const home = resolve(o.home)
  validateHome(home)
  const state = await readState(home)
  const metadata = join(home, '.orchestra')
  await assertResolvedInside(home, metadata)
  await assertResolvedInside(home, join(metadata, 'backups'))
  const stateFile = join(metadata, 'state.json')
  if ((await statIfExists(stateFile))?.isSymbolicLink()) throw new Error('state path must not be a symlink')
  let repo = resolve(o.repo)
  const localRepo = await stat(repo).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  })
  if (!localRepo?.isDirectory()) {
    repo = join(metadata, 'setup')
    if (await statIfExists(repo)) throw new Error('already cloned at ~/.orchestra/setup; run `git -C ~/.orchestra/setup pull` then `orchestra install ~/.orchestra/setup`')
    await assertResolvedInside(home, repo)
    await mkdir(metadata, { recursive: true })
    const git = o.git ?? realGit({ home })
    try {
      const response = await git(['clone', '--template=', '--', o.repo, repo], home)
      if (response.code !== 0) throw new Error(`git clone failed (exit ${response.code})`)
    } catch (error) {
      await rm(repo, { recursive: true, force: true })
      throw error
    }
  }
  const manifest = await readManifest(repo)
  const machine = resolveMachine(o.machine, state, manifest)
  const result: InstallResult = { repo, machine, written: [], unchanged: [], backedUp: [] }
  const planned: PlannedFile[] = []
  // Check every destination before applying even the first file.
  for (const tree of manifest.trees) {
    const sourceRoot = join(repo, tree.from)
    await assertResolvedInside(repo, sourceRoot)
    const destinationRoot = expandHome(tree.to, home)
    await assertResolvedInside(home, destinationRoot)
    await assertRepoSeparate(repo, destinationRoot)
    for (const entry of tree.include) await assertRepoSeparate(repo, join(destinationRoot, entry), true)
    if (await hasSymlink(repo, sourceRoot)) continue
    for (const entry of tree.include) {
      for await (const file of walk(join(sourceRoot, entry))) {
        if (file.stat.isSymbolicLink() || (!file.stat.isFile() && !file.stat.isDirectory())) continue
        const rel = join(entry, file.rel)
        const destination = join(destinationRoot, rel)
        await assertResolvedInside(repo, file.path)
        planned.push({ source: file.path, destination, mode: targetMode(file.stat.mode, tree.executable), merge: tree.merge?.includes(rel) ?? false, directory: file.stat.isDirectory() })
      }
    }
  }
  const replacedDirectories: string[] = []
  for (const file of planned) {
    const beneathReplacement = replacedDirectories.some(path => file.destination.startsWith(`${path}/`))
    if (!beneathReplacement) await assertResolvedInside(home, dirname(file.destination))
    file.local = beneathReplacement ? undefined : await statIfExists(file.destination)
    if (file.directory) {
      if (file.local?.isSymbolicLink()) {
        const target = await stat(file.destination).catch(error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        })
        // Validate the replaced link, but never inspect descendants through its old target.
        await assertResolvedInside(home, target ? file.destination : resolve(dirname(file.destination), await readlink(file.destination)))
      }
      if (file.local && !file.local.isDirectory()) replacedDirectories.push(file.destination)
      continue
    }
    file.content = await renderedFile(file.source, home)
    let repoJson: unknown
    if (file.merge) {
      try { repoJson = JSON.parse(file.content.toString()) }
      catch { throw new Error(`invalid JSON in ${file.source}`) }
    }
    if (file.local?.isFile()) {
      const base = file.local.mode & 0o7777 & ~0o111
      file.mode = base | execBits(base, executable(file.mode))
      file.previous = await readFile(file.destination)
      if (file.merge) {
        try {
          const localJson: unknown = JSON.parse(file.previous.toString())
          file.content = Buffer.from(JSON.stringify(deepMerge(localJson, repoJson), null, 2) + '\n')
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          // Invalid local JSON is backed up as an ordinary file conflict.
        }
      }
    }
  }
  const now = o.now?.() ?? new Date()
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const backup = async (path: string) => {
    if (!result.backupDir) {
      await mkdir(join(metadata, 'backups'), { recursive: true })
      // mkdir is exclusive, so even a random collision cannot overwrite an earlier backup.
      for (;;) {
        const candidate = join(metadata, 'backups', `${stamp}-${randomBytes(3).toString('hex')}`)
        try { await mkdir(candidate); result.backupDir = candidate; break }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
      }
    }
    const destination = join(result.backupDir, relative(home, path))
    await moveBackup(path, destination)
    result.backedUp.push({ path, backup: destination })
  }
  for (const file of planned) {
    const local = file.local
    if (file.directory) {
      if (local && !local.isDirectory()) await backup(file.destination)
      await mkdir(file.destination, { recursive: true })
      continue
    }
    const content = file.content!
    const previous = file.previous
    if (previous?.equals(content)) {
      if ((local!.mode & 0o111) === (file.mode & 0o111)) result.unchanged.push(file.destination)
      else { await chmod(file.destination, file.mode); result.written.push(file.destination) }
      continue
    }
    if (local) await backup(file.destination)
    await writeWithMode(file.destination, content, file.mode)
    result.written.push(file.destination)
  }
  await mkdir(metadata, { recursive: true })
  await writeFile(stateFile, JSON.stringify({ repo, machine, installedAt: now.toISOString() }, null, 2) + '\n')
  const stdout = o.stdout ?? process.stdout
  stdout.write(`${result.written.length} written, ${result.unchanged.length} unchanged, ${result.backedUp.length} backed up\n`)
  if (result.backupDir) stdout.write(`backups: ${redactSecrets(result.backupDir)}\n`)
  stdout.write('next: run `orchestra doctor`\n')
  return result
}
