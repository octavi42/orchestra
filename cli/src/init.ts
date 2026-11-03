import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { Exec, GitRunner } from './exec.ts'
import { realExec, realGit, versionOf } from './exec.ts'
import { isObject, isText, names, readJson, statIfExists, textFile, walk, writeWithMode } from './fsx.ts'
import type { Check, Manifest, Secret, Tree } from './manifest.ts'
import { MANIFEST_FILE, readManifest, SCHEMA, validateManifest, writeManifest } from './manifest.ts'
import { assertInside, assertRepoSeparate, assertResolvedInside, expandHome, hasSymlink, HOME_TOKEN, templateHome, validateHome } from './paths.ts'
import { AGENT_ENTRIES, allowedBinary, CLAUDE_ENTRIES, CLI_FIXES, excluded, hasSecret, LOGIN_CHECKS, neverCapture, redactSecrets, SECRET_KEY } from './rules.ts'

export type InitOptions = { home: string; repo: string; name?: string; machine?: string; exec?: Exec; git?: GitRunner; stdout?: NodeJS.WritableStream }
export type InitResult = {
  manifest: Manifest
  captured: string[]
  skipped: { path: string; reason: 'secret' | 'binary' | 'symlink' | 'too-large' | 'size' }[]
  secrets: string[]
  binCandidates: string[]
}

const OUTSIDE_HOME = '<outside home>'
// Files a failed run may leave behind; they do not make a directory foreign.
const ORCHESTRA_OWNED = /^(?:\.gitignore|\.orchestra-(?:staging|trash)-.*)$/

// Why a tree root cannot be captured. A root that links elsewhere inside home is captured through the link.
async function sourceProblem(home: string, root: string): Promise<string | undefined> {
  try { await assertResolvedInside(home, root) }
  catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('dangling')) return 'is a dangling symlink'
    if (message.includes('resolves outside')) return 'resolves outside home'
    throw error
  }
  const found = await stat(root).catch((error: NodeJS.ErrnoException) => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code ?? '')) return undefined
    throw error
  })
  return !found ? 'is missing' : found.isDirectory() ? undefined : 'is not a directory'
}
// A skipped link's target is a diagnostic: home-templated inside home, never an absolute path outside it.
async function linkTarget(path: string, homes: string[]): Promise<string> {
  const target = await readlink(path)
  const absolute = resolve(await realpath(dirname(path)), target)
  const inside = homes.some(home => { try { assertInside(home, absolute); return true } catch { return false } })
  return inside ? redactSecrets(templateHome(target, homes)) : OUTSIDE_HOME
}

async function candidates(home: string): Promise<string[]> {
  const bin = join(home, '.local/bin')
  if (await sourceProblem(home, bin)) return []
  const result: string[] = []
  for (const name of await names(bin)) {
    const path = join(bin, name)
    if (!name.includes('.bak') && (await statIfExists(path))?.isFile() && await textFile(path)) result.push(name)
  }
  return result
}

async function defaultManifest(o: InitOptions, binCandidates: string[]): Promise<Manifest> {
  const home = o.home
  const claudeRoot = join(home, '.claude')
  const agentRoot = join(home, '.agents')
  const claudeNames = await sourceProblem(home, claudeRoot) ? [] : await names(claudeRoot)
  const agentNames = await sourceProblem(home, agentRoot) ? [] : await names(agentRoot)
  const claudeInclude = claudeNames.filter(n => n.endsWith('.md') || CLAUDE_ENTRIES.includes(n))
  const trees: Tree[] = [
    { id: 'claude', from: 'claude', to: '~/.claude', include: claudeInclude, merge: claudeInclude.includes('settings.json') ? ['settings.json'] : [] },
    { id: 'agents', from: 'agents', to: '~/.agents', include: AGENT_ENTRIES.filter(n => agentNames.includes(n)) },
    { id: 'bin', from: 'bin', to: '~/.local/bin', include: binCandidates, executable: true },
  ]
  for (let i = trees.length - 1; i >= 0; i--) {
    const tree = trees[i]!
    const root = expandHome(tree.to, home)
    if (!(await statIfExists(root))) { trees.splice(i, 1); continue }
    const include: string[] = []
    for (const entry of tree.include) {
      if ((await statIfExists(join(root, entry)))?.isSymbolicLink()) {
        (tree.skippedLinks ??= []).push({ path: entry, target: await linkTarget(join(root, entry), [home, await realpath(home)]) })
      } else include.push(entry)
    }
    tree.include = include
    if (tree.merge) tree.merge = tree.merge.filter(entry => include.includes(entry))
  }
  const exec = o.exec ?? realExec({ home })
  const checks: Check[] = []
  const present = new Set<string>()
  for (const [bin, fix] of Object.entries(CLI_FIXES)) {
    const probe = await exec([bin, '--version'])
    if (probe.code === 0) present.add(bin)
    if (probe.code !== 0 && bin !== 'claude') continue
    const min = probe.code === 0 ? versionOf(probe.stdout + probe.stderr) : undefined
    checks.push({ id: `cli:${bin}`, type: 'cli', bin, ...(min ? { min } : {}), fix })
  }
  for (const check of LOGIN_CHECKS) if (present.has(check.run[0]!)) checks.push({ ...check, run: [...check.run] })
  const mcpFile = join(home, '.claude.json')
  if ((await statIfExists(mcpFile))?.isFile()) {
    const config = await readJson(mcpFile)
    if (isObject(config) && isObject(config.mcpServers)) {
      for (const name of Object.keys(config.mcpServers).sort()) checks.push({ id: `mcp:${name}`, type: 'mcp', name })
    }
  }
  return { schema: SCHEMA, name: o.name ?? userInfo().username, ...(o.machine ? { defaultMachine: o.machine } : {}), trees, secrets: [], models: {}, checks }
}

export async function init(o: InitOptions): Promise<InitResult> {
  const repo = resolve(o.repo)
  if (await statIfExists(join(repo, MANIFEST_FILE))) return capture(o)
  // A failed first run puts the directory back as it found it, so a retry is never refused.
  const before = new Set(await names(repo))
  const ignorePath = join(repo, '.gitignore')
  const ignore = (await statIfExists(ignorePath))?.isFile() ? await readFile(ignorePath) : undefined
  try { return await capture(o) }
  catch (error) {
    for (const name of await names(repo)) if (!before.has(name)) await rm(join(repo, name), { recursive: true, force: true })
    if (ignore && !(await readFile(ignorePath).catch(() => undefined))?.equals(ignore)) await writeFile(ignorePath, ignore)
    throw error
  }
}

async function capture(o: InitOptions): Promise<InitResult> {
  const home = resolve(o.home)
  const repo = resolve(o.repo)
  validateHome(home)
  const canonicalHome = await realpath(home)
  const homes = [home, canonicalHome]
  const manifestPath = join(repo, MANIFEST_FILE)
  if (await hasSymlink(repo, manifestPath)) throw new Error('manifest path must not be a symlink')
  const existing = await statIfExists(manifestPath)
  if (!existing && (await names(repo)).some(name => !ORCHESTRA_OWNED.test(name))) throw new Error(`${repo} is not empty and has no orchestra.json; pass --repo <new dir>`)
  // Validate an existing manifest before discovery or any write.
  let manifest = existing ? await readManifest(repo) : undefined
  const binCandidates = await candidates(home)
  manifest ??= await defaultManifest({ ...o, home }, binCandidates)
  validateManifest(manifest)
  // A path that looks like a secret is never persisted: such include entries are dropped with a notice,
  // and recorded diagnostics keep only redacted labels.
  const secretNames = new Map<Tree, string[]>()
  for (const tree of manifest.trees) {
    const named = tree.include.filter(hasSecret)
    if (named.length) {
      secretNames.set(tree, named)
      tree.include = tree.include.filter(entry => !named.includes(entry))
      if (tree.merge) tree.merge = tree.merge.filter(entry => !named.includes(entry))
    }
    if (tree.skippedLinks) tree.skippedLinks = tree.skippedLinks.filter(link => !hasSecret(link.path))
    if (tree.skippedSecrets) tree.skippedSecrets = [...new Set(tree.skippedSecrets.map(redactSecrets))]
  }
  // A tree whose root cannot be captured keeps its previous snapshot; the other trees proceed.
  const skippedTrees = new Map<Tree, string>()
  for (const tree of manifest.trees) {
    const source = expandHome(tree.to, home)
    const destination = join(repo, tree.from)
    await assertResolvedInside(repo, destination)
    if ((await statIfExists(destination))?.isSymbolicLink()) throw new Error(`tree path must not be a symlink: ${destination}`)
    const problem = await sourceProblem(home, source)
    if (problem) { skippedTrees.set(tree, problem); continue }
    await assertRepoSeparate(repo, source)
    for (const entry of [...tree.include, ...(tree.skippedLinks ?? []).map(link => link.path)]) {
      await assertRepoSeparate(repo, join(source, entry), true)
    }
  }
  const result: InitResult = { manifest, captured: [], skipped: [], secrets: [], binCandidates }
  const stdout = o.stdout ?? process.stdout
  const print = (text: string) => stdout.write(redactSecrets(text) + '\n')
  const secrets = new Set(manifest.secrets.map(s => JSON.stringify(s)))
  await mkdir(repo, { recursive: true })
  for (const name of await names(repo)) {
    if (/^\.orchestra-(staging|trash)-.*$/.test(name)) await rm(join(repo, name), { recursive: true, force: true })
  }
  const ignorePath = join(repo, '.gitignore')
  if ((await statIfExists(ignorePath))?.isSymbolicLink()) throw new Error('gitignore path must not be a symlink')
  const allowed = new Set(manifest.allow ?? [])
  const refusedSecrets: { path: string; allow: string }[] = []
  const refusedNames: string[] = []
  const staging = await mkdtemp(join(repo, '.orchestra-staging-'))
  try {
    for (const tree of manifest.trees) {
      if (skippedTrees.has(tree)) continue
      const source = expandHome(tree.to, home)
      const staged = join(staging, tree.from)
      await mkdir(staged, { recursive: true })
      const links = new Map<string, string>()
      const secretFiles: string[] = []
      const refuseName = (rel: string) => {
        result.skipped.push({ path: join(source, rel), reason: 'secret' })
        refusedNames.push(join(source, rel))
        secretFiles.push(redactSecrets(rel))
      }
      for (const entry of secretNames.get(tree) ?? []) refuseName(entry)
      for (const link of tree.skippedLinks ?? []) {
        const path = join(source, link.path)
        if (await hasSymlink(source, dirname(path))) continue
        const stat = await statIfExists(path)
        if (!stat || stat.isSymbolicLink()) {
          links.set(link.path, stat ? await linkTarget(path, homes) : link.target)
          if (stat) result.skipped.push({ path, reason: 'symlink' })
        }
      }
      for (const entry of tree.include) {
        const skip = (rel: string) => {
          const path = join(entry, rel)
          if (neverCapture(tree.to, path) || excluded(path, tree.exclude)) return true
          if (!rel || !hasSecret(path)) return false
          refuseName(path)
          return true
        }
        for await (const file of walk(join(source, entry), skip)) {
          const rel = join(entry, file.rel)
          const destination = join(staged, rel)
          if (file.stat.isSymbolicLink()) {
            if (!links.has(rel)) result.skipped.push({ path: file.path, reason: 'symlink' })
            links.set(rel, await linkTarget(file.path, homes))
            continue
          }
          if (file.stat.isDirectory()) { await mkdir(destination, { recursive: true }); continue }
          if (!file.stat.isFile()) continue
          const binary = allowedBinary(file.path)
          if (file.stat.size > (binary ? 10 : 2) * 1024 * 1024) {
            result.skipped.push({ path: file.path, reason: binary ? 'size' : 'too-large' })
            continue
          }
          let data = await readFile(file.path)
          if (binary) {
            // Allowlisted formats are opaque, even when their bytes are valid UTF-8.
          } else if (!isText(data)) {
            result.skipped.push({ path: file.path, reason: 'binary' }); continue
          } else {
            let text = data.toString('utf8')
            // Every settings.json (any tree, any depth, any case) loses secret env keys before `allow` is consulted.
            let envChecked = true
            if (basename(rel).toLowerCase() === 'settings.json') {
              let settings: unknown
              try { settings = JSON.parse(text) }
              catch {
                if (tree.merge?.includes(rel)) throw new Error(`invalid JSON in ${file.path}`)
                envChecked = false
              }
              if (isObject(settings) && isObject(settings.env)) {
                for (const env of Object.keys(settings.env)) {
                  if (!SECRET_KEY.test(env)) continue
                  delete settings.env[env]
                  if (!result.secrets.includes(env)) result.secrets.push(env)
                  const secret: Secret = { env, file: join(tree.from, rel), path: `env.${env}` }
                  const key = JSON.stringify(secret)
                  if (!secrets.has(key)) { manifest.secrets.push(secret); secrets.add(key) }
                }
              }
              if (envChecked) text = JSON.stringify(settings, null, 2) + '\n'
            }
            // `allow` lists files the user reviewed as false positives; it never covers a settings.json
            // whose env could not be checked because it is not valid JSON.
            if (hasSecret(text) && !(envChecked && allowed.has(`${tree.from}/${rel}`))) {
              result.skipped.push({ path: file.path, reason: 'secret' })
              refusedSecrets.push({ path: file.path, allow: `${tree.from}/${rel}` })
              secretFiles.push(rel)
              continue
            }
            if (text.includes(HOME_TOKEN)) print(`warning: literal ${HOME_TOKEN} in ${file.path} will be rendered on install`)
            data = Buffer.from(templateHome(text, homes))
          }
          await writeWithMode(destination, data, file.stat.mode & 0o777)
          result.captured.push(join(tree.from, rel))
        }
      }
      if (links.size) tree.skippedLinks = [...links].sort(([a], [b]) => a.localeCompare(b)).map(([path, target]) => ({ path, target }))
      else delete tree.skippedLinks
      if (secretFiles.length) tree.skippedSecrets = [...new Set(secretFiles)].sort()
      else delete tree.skippedSecrets
    }
    validateManifest(manifest)
    for (const tree of manifest.trees) {
      if (skippedTrees.has(tree)) continue
      const destination = join(repo, tree.from)
      const trash = join(repo, `.orchestra-trash-${randomBytes(12).toString('hex')}`)
      const existed = await statIfExists(destination)
      if (existed) await rename(destination, trash)
      try { await rename(join(staging, tree.from), destination) }
      catch (error) {
        if (existed) await rename(trash, destination)
        throw error
      }
      if (existed) await rm(trash, { recursive: true, force: true })
    }
  } finally { await rm(staging, { recursive: true, force: true }) }
  // Written only after a successful swap, so a failed first run leaves nothing that blocks a retry.
  let ignore = (await statIfExists(ignorePath)) ? await readFile(ignorePath, 'utf8') : ''
  for (const pattern of ['.orchestra-staging-*/', '.orchestra-trash-*/']) {
    if (!ignore.split('\n').includes(pattern)) ignore += `${ignore && !ignore.endsWith('\n') ? '\n' : ''}${pattern}\n`
  }
  await writeFile(ignorePath, ignore)
  await writeManifest(repo, manifest)
  if (!(await statIfExists(join(repo, 'README.md')))) {
    await writeFile(join(repo, 'README.md'), '# Agent setup\n\nRestore with `orchestra install <repo>`, then run `orchestra doctor`.\nRe-capture with `orchestra init --repo <repo>`. Keep required secrets local.\n')
  }
  if (!(await statIfExists(join(repo, '.git')))) {
    const git = o.git ?? realGit({ home })
    const response = await git(['init', '-q', '--template=', repo], home)
    if (response.code !== 0) throw new Error(`git init failed (exit ${response.code})`)
  }
  print(`captured ${result.captured.length} files`)
  for (const [tree, problem] of skippedTrees) print(`skipped tree ${tree.id}: ${tree.to} ${problem}; ${tree.from}/ left unchanged`)
  for (const path of refusedNames) print(`skipped (secret in name): ${path}`)
  for (const file of refusedSecrets) {
    print(`skipped (secret): ${file.path}  (if this is a false positive, add "${file.allow}" to "allow" in ${MANIFEST_FILE})`)
  }
  for (const reason of ['binary', 'symlink', 'too-large', 'size'] as const) {
    const skipped = result.skipped.filter(s => s.reason === reason)
    if (skipped.length) print(`skipped (${reason}): ${skipped.map(s => s.path).join(', ')}`)
  }
  if (manifest.secrets.length) print(`secrets needed: ${[...new Set(manifest.secrets.map(s => s.env))].join(', ')}`)
  const bin = manifest.trees.find(t => t.id === 'bin')
  const newCandidates = binCandidates.filter(n => !bin?.include.includes(n) && !excluded(n, bin?.exclude) && !hasSecret(n))
  if (newCandidates.length) print(`not captured (edit trees[bin].include): ${newCandidates.join(', ')}`)
  const codexNote = join(home, '.codex/AGENTS.md')
  if (!(await hasSymlink(home, codexNote)) && await statIfExists(codexNote)) print('found ~/.codex/AGENTS.md (Codex support is v2)')
  return result
}
