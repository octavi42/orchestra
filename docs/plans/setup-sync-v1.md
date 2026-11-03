# Orchestra setup sync v1: dotfiles for AI agents

Status: implemented; 65 tests, build, typecheck and help pass after the final review fixes.
Revision 2 after Astra's critique (2026-11-03): compiled distribution, isolated git and probe
runners, path containment, stricter secret scanning, owned tree snapshots, collision-proof backups,
exec-bit checks, `{{HOME}}` token, explicit doctor.
Revision 3 (2026-11-03): the secret scanner judges the value (keyword regexes alone leaked real
formats and refused ordinary code); `allow` for reviewed false positives; skipped files and links
are doctor notices; unusable tree roots are skipped instead of aborting init. Final review fixes:
reserved repo names, narrower path/placeholder/localhost exemptions, full-length redaction, member
references, settings env removal at any depth, no secret-bearing paths in the manifest, first-init
rollback, exact exec masks.

Orchestra stays the public engine. Each user keeps their own agent setup in their own private git
repo ("setup repo") and restores it anywhere with one command. v1 covers Claude Code only
(`~/.claude`, `~/.agents`, own scripts in `~/.local/bin`). The manifest format leaves room for
Codex, Cursor and Gemini in v2.

## Approach

A zero-runtime-dependency Node/TS CLI (`orchestra`) in `cli/`, compiled by `tsc` to `cli/dist`
for distribution (Node refuses built-in type stripping under `node_modules`, so the shipped entry
point must be JavaScript). Tests run against the TypeScript sources with `node --test` and against
the built binary for the CLI surface. Three commands: `init` scans the machine into a setup repo,
`install` copies a setup repo onto the machine, `doctor` scores the machine against the manifest.
Files are **copied and rendered**, never symlinked; `{{HOME}}` is the only template token. Doctor
checks are declarative JSON records with five check types plus auto-generated checks for every
captured entry, every redacted secret and the PATH of the scripts directory. Doctor is the only
command that runs manifest-declared programs, and only when the user asks for it.

Why copy over symlink: the two files that matter most cannot be symlinked anyway. `settings.json`
must be rendered (hook commands hold absolute paths) and must never carry env secrets back into the
repo, so it is written per machine and deep-merged with what is local. Every other captured file
also holds absolute paths. Symlinks would need a second mechanism for all of these, and the sync
direction they buy is covered by `init` being idempotent: the round-trip test proves re-capturing a
restored machine into the same repo changes nothing.

Why JSON for the manifest: Node parses it natively, `init` writes most of it, the hand-edited parts
are short arrays. YAML and TOML need a dependency. Unknown `schema` fails loudly.

## Decisions

| Decision | Choice | Reason |
| --- | --- | --- |
| Distribution | `tsc` -> `cli/dist`, `cli/bin/orchestra.js` imports `../dist/main.js`, `prepare` script builds on `npm i -g github:octavi42/orchestra` | type stripping is refused under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`, reproduced on Node 26.8.1) |
| Manifest | `orchestra.json`, `"schema": 1`, validated on read (ids unique, path shapes, check records, regexes) | zero deps; bad manifests fail before any write |
| Install strategy | copy + render; `settings.json` deep-merged (repo keys win, local-only keys kept, arrays replaced) | symlinks cannot carry secrets or absolute paths safely |
| Existing files | identical content and exec mask (derived from the local read bits): skip; exec mask only: chmod, no backup; different: move to `~/.orchestra/backups/<UTC yyyymmdd-HHMMSS>-<6 hex random>/<path relative to home>` then write | never silently overwrite, never delete what the repo does not know, no collisions within a second |
| Template token | `{{HOME}}`, replaced only on a path boundary (a left path boundary and home followed by `/`, end of text, or a non-path character) | literal shell `${HOME}` survives; `/Users/ann` never touches `/Users/anna` |
| Secrets | `settings.json` `env` keys matching a key regex are removed and listed in `manifest.secrets`; a text file holding a prefixed token or a keyword-named value that passes the value gate (see init step 6) is refused whole, unless its repo path is in `manifest.allow`; binary files are refused unless image/font/pdf/media; doctor details are one line, capped, and run through the same scanner | detected text values never written; a refused file is named with the `allow` entry that would keep it; allowlisted assets remain opaque |
| Symlinks | never followed on capture (skipped, reported, target recorded home-templated or as `<outside home>`); never written through on install (a leaf link is moved to the backup, an ancestor link that escapes home aborts the install before any write) | a link to `.credentials.json` must not defeat the never-list; a linked `~/.claude/hooks` must not write outside home |
| Containment | every `from`, `to`, `include` is validated at manifest load (single segments, `~/`-rooted `to`, no `..`, no absolute) and realpath-checked against home and repo before the first write or delete | enforceable guarantee, not a convention |
| Tree ownership | `repo/<from>` is an owned snapshot: `init` builds it in a staging dir inside the repo and swaps it in only on success; stray files there are dropped; removed includes vanish | mirror semantics with no partial state |
| Own scripts in `~/.local/bin` | text regular files (no NUL in first 8 KiB, not a symlink, not `*.bak*`); first `init` includes all, later runs trust `include` and print new candidates | no prompt; user edits one array |
| Doctor checks | `cli`, `command`, `file`, `grep`, `mcp`; auto `tree`, `secret`, `path`; `required` defaults true; `timeoutMs` default 20000 | pure functions of (manifest, home, exec, env) |
| Machine | `--machine` > `~/.orchestra/state.json` > `manifest.defaultMachine` > `os.hostname()`, for both install and doctor; install persists the resolved value | a reinstall never silently changes applicability |
| Score | `passed/total ready`; total excludes n/a; exit 1 when a required applicable check fails | n/a neither inflates nor deflates |
| Process runners | `Exec` (probes: `--version`, logins, `claude mcp get`) and `GitRunner` (`git init`, `git clone`) are separate injectable functions; `realExec` runs with `HOME=home`, `cwd=home`, a scrubbed env; `realGit` isolates init/commit with `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1`; clone retains credential helpers, the gh/GitHub token and config env and SSH/proxy env with no timeout; all git runs disable prompts/hooks and init/clone use `--template=` | tests fake probes and use isolated real git; `install` takes no `Exec` at all |
| Install and doctor | `install` ends with "run `orchestra doctor`"; it never runs manifest commands | copying config must not execute programs the manifest names |
| Test runner | `node:test`, files `cli/tests/*.spec.ts` | `claude plugin test .` globs `*.test.ts(x)` recursively (verified unaffected: still "Ran 4 tests across 1 file") |
| `sync` | v2; command exists, prints "v2: re-run `orchestra init --repo <dir>` and commit", exits 2 | init is idempotent; sync is commit/push/pull plumbing |
| Codex / Cursor / Gemini | v2; `init` prints "found ~/.codex/AGENTS.md (Codex support is v2)" | trees are generic data |

Deferred to v2 (recorded, not planned): transactional install with rollback (per-file backups are
enough for v1); relocating non-home paths (`/opt/homebrew`, external disks, `CLAUDE_CONFIG_DIR`
style custom config dirs); restoring MCP definitions and plugins (v1 doctor reports them with a fix
command); exhaustive manifest fuzzing (v1 validates ids, shapes, regexes, timeouts; prototype keys
are handled by `JSON.parse` + `Object.create(null)`-free plain access, nothing more).

## Manifest schema (v1)

```ts
// cli/src/manifest.ts
export const MANIFEST_FILE = 'orchestra.json'
export const SCHEMA = 1

export type Tree = {
  id: string            // unique; 'claude' | 'agents' | 'bin' in v1
  from: string          // dir inside the setup repo: one path segment, not '.', '..' or a name init owns (.git, orchestra.json,
                        // .gitignore, README.md, .orchestra-*), compared case-insensitively; unique across trees, also case-insensitively
  to: string            // '~/' + one or more segments, none '.', '..'
  include: string[]     // top-level entries of `to`: single segments, not '.', '..'
  skippedLinks?: { path: string; target: string }[] // tree-relative path, home-templated target or '<outside home>'; doctor notices
  skippedSecrets?: string[] // tree-relative files refused by the scanner on the last init; doctor notices, no values
  exclude?: string[]    // globs relative to `to`, no leading '/', no '..'
  merge?: string[]      // JSON files (members of include) merged on install instead of replaced
  executable?: boolean  // enable exec bits on install (bin tree)
}
export type Secret = { env: string; file: string; path: string }   // { env: 'ANTHROPIC_AUTH_TOKEN', file: 'claude/settings.json', path: 'env.ANTHROPIC_AUTH_TOKEN' }

type Common = { id: string; required?: boolean; machines?: string[]; fix?: string; timeoutMs?: number }
export type Check = Common & (
  | { type: 'cli'; bin: string; min?: string }        // `<bin> --version`; first x.y[.z] >= min
  | { type: 'command'; run: string[] }               // argv (non-empty) exits 0
  | { type: 'file'; path: string }                   // lstat succeeds (~ expanded)
  | { type: 'grep'; path: string; pattern: string }  // new RegExp(pattern, 'm') matches; pattern validated on load
  | { type: 'mcp'; name: string }                    // `claude mcp get <name>` exits 0
)

export type Manifest = {
  schema: 1
  name: string
  defaultMachine?: string
  trees: Tree[]
  secrets: Secret[]
  allow?: string[]                 // repo-relative files ('claude/skills/x/README.md') the user reviewed as scanner false positives
  models: Record<string, string>   // informational pins; verified via `grep` checks the user writes
  checks: Check[]
}
export async function readManifest(repo: string): Promise<Manifest>   // throws Error whose message names the problem (see manifest.spec.ts)
export async function writeManifest(repo: string, m: Manifest): Promise<void>  // JSON.stringify(m, null, 2) + '\n'; no timestamps ever
```

Validation errors must match the regexes in `cli/tests/manifest.spec.ts`: duplicate ids
(`duplicate ... <id>`), duplicate `from`, overlapping tree destinations, invalid skippedLinks or skippedSecrets records,
`allow` entries that are not unique repo-relative file paths under a tree's `from` (`allow`), `to` not `~/`-rooted (`to ... ~/`), `..` anywhere,
`from` of `.git` or another reserved name in any case, include with a slash (`include ... single`), invalid regex (`pattern`), empty
`run`, unknown `type`, wrong `schema`. `readManifest` returns exactly what was written (no
defaults injected), so `deepEqual(readManifest(repo), written)` holds.

Example (owner-like, generic):

```json
{
  "schema": 1,
  "name": "owner",
  "defaultMachine": "mac",
  "trees": [
    { "id": "claude", "from": "claude", "to": "~/.claude",
      "include": ["CLAUDE.md", "RTK.md", "settings.json", "agents", "hooks", "commands", "skills", "scripts"],
      "exclude": ["skills/memwarden/.venv"],
      "merge": ["settings.json"] },
    { "id": "agents", "from": "agents", "to": "~/.agents", "include": ["GLOBAL.md", "skills", ".skill-lock.json"] },
    { "id": "bin", "from": "bin", "to": "~/.local/bin", "include": ["astra", "agent-ping", "devbox", "pr-monitor"], "executable": true }
  ],
  "secrets": [{ "env": "ANTHROPIC_AUTH_TOKEN", "file": "claude/settings.json", "path": "env.ANTHROPIC_AUTH_TOKEN" }],
  "models": { "plan": "claude-fable-5-1", "implement": "claude-opus-5-5", "codex": "gpt-6-astra", "cursor": "composer-2.5" },
  "checks": [
    { "id": "cli:claude", "type": "cli", "bin": "claude", "min": "2.1.286", "fix": "curl -fsSL https://claude.ai/install.sh | bash" },
    { "id": "cli:codex", "type": "cli", "bin": "codex", "min": "0.153.4", "fix": "npm i -g @openai/codex" },
    { "id": "cli:gh", "type": "cli", "bin": "gh", "fix": "brew install gh" },
    { "id": "login:codex", "type": "command", "run": ["codex", "login", "status"], "fix": "codex login" },
    { "id": "login:gh", "type": "command", "run": ["gh", "auth", "status"], "fix": "gh auth login" },
    { "id": "mcp:linear", "type": "mcp", "name": "linear", "fix": "claude mcp add --transport http linear https://mcp.linear.app/mcp" },
    { "id": "pin:fable", "type": "grep", "path": "~/.claude/agents/fable-planner.md", "pattern": "^model: claude-fable-5-1$" },
    { "id": "app:chrome", "type": "file", "path": "/Applications/Google Chrome.app", "machines": ["mac"], "fix": "brew install --cask google-chrome" },
    { "id": "vault", "type": "file", "path": "~/vault", "machines": ["mac"], "required": false, "fix": "link the Obsidian vault at ~/vault" }
  ]
}
```

Setup repo layout written by `init`:

```
orchestra.json
README.md              static text, written only if absent
claude/                owned snapshot of the captured entries of ~/.claude
agents/                owned snapshot of ~/.agents
bin/                   owned snapshot of own scripts from ~/.local/bin
```

## Files in this repo

Add (nothing existing changes except one README section):

```
package.json                 root: name "@octavi42/orchestra", "type": "module", "bin": { "orchestra": "cli/bin/orchestra.js" },
                             "files": ["cli/bin", "cli/dist"], "engines": { "node": ">=22.5" },
                             scripts: build "tsc -p cli/tsconfig.build.json", prepare "npm run build",
                             typecheck "tsc -p cli/tsconfig.json", test "npm run build && node --test 'cli/tests/*.spec.ts'",
                             devDependencies typescript ^5.9 + @types/node ^26, no dependencies
cli/tsconfig.json            typecheck only: strict, noUncheckedIndexedAccess, noEmit, module/moduleResolution nodenext, target es2023,
                             allowImportingTsExtensions, erasableSyntaxOnly, verbatimModuleSyntax, types ["node"], include ["src", "tests"]
cli/tsconfig.build.json      extends ./tsconfig.json; noEmit false, rootDir src, outDir dist, rewriteRelativeImportExtensions true,
                             declaration false, include ["src"]
cli/bin/orchestra.js         #!/usr/bin/env node
                             import { main } from '../dist/main.js'
                             process.exitCode = await main(process.argv.slice(2))
cli/src/main.ts              parseArgs dispatch, help, exit codes
cli/src/manifest.ts          types, readManifest (validation), writeManifest
cli/src/rules.ts             never-list, default include allowlists, default check table, value-gated secret scanner, binary allowlist
cli/src/paths.ts             expandHome, containment (assertInside), realpath helpers, template token functions
cli/src/fsx.ts               walk (no symlink following), isText, sha256, copy with mode, deepMerge, isSubset, backup move
cli/src/exec.ts              Exec, ExecResult, realExec; GitRunner, realGit
cli/src/init.ts              init()
cli/src/install.ts           install()
cli/src/doctor.ts            doctor(), formatReport(), redactDetail()
cli/tests/helpers.ts         (written)
cli/tests/{init,install,doctor,roundtrip,exec,manifest,review}.spec.ts   (baseline and review regressions)
docs/plans/setup-sync-v1.md  this file
```

`.gitignore` gains `cli/dist/`. Rules for TS under `cli/`: relative imports carry `.ts`,
`import type` for types, no enums, namespaces or parameter properties.

## Public API the tests pin down

```ts
// cli/src/exec.ts
export type ExecResult = { code: number; stdout: string; stderr: string }
export type Exec = (argv: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>
export function realExec(o: { home: string; env?: Record<string, string | undefined> }): Exec
//   child env = { HOME: home, PATH, LANG, LC_*, TERM, TMPDIR, NO_COLOR } from o.env only (everything else dropped,
//   including CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_*, ANTHROPIC_*); cwd = home; shell: false;
//   ENOENT -> code 127; timeout (default 20000 ms) -> detached process group SIGKILL, code 124; stdout/stderr capped at 64 KiB each
export type GitRunner = (args: string[], cwd: string) => Promise<ExecResult>
export function realGit(o: { home: string; env?: Record<string, string | undefined> }): GitRunner
//   init/commit: scrubbed env plus GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1; clone: no timeout, normal credential config, SSH_AUTH_SOCK,
//   HTTP_PROXY/HTTPS_PROXY/NO_PROXY (also lowercase), GH_TOKEN, GITHUB_TOKEN, GH_CONFIG_DIR, XDG_CONFIG_HOME, GIT_SSH_COMMAND, GIT_SSH; all: GIT_TERMINAL_PROMPT=0;
//   always prefixes ['-c', 'core.hooksPath=/dev/null']

// cli/src/init.ts
export type InitOptions = { home: string; repo: string; name?: string; machine?: string; exec?: Exec; git?: GitRunner; stdout?: NodeJS.WritableStream }
export type InitResult = {
  manifest: Manifest
  captured: string[]                                   // repo-relative paths written
  skipped: { path: string; reason: 'secret' | 'binary' | 'symlink' | 'too-large' | 'size' }[]   // absolute source paths refused
  secrets: string[]                                    // env keys redacted this run (not the preserved ones)
  binCandidates: string[]                              // every own-script candidate seen in ~/.local/bin, included or not
}
export async function init(o: InitOptions): Promise<InitResult>

// cli/src/install.ts
export type InstallOptions = { home: string; repo: string; machine?: string; git?: GitRunner; now?: () => Date; stdout?: NodeJS.WritableStream }
export type InstallResult = {
  repo: string                                         // local dir used (clone target for urls)
  machine: string                                      // resolved and persisted
  written: string[]                                    // absolute dest paths written or chmod'ed
  unchanged: string[]                                  // absolute dest paths already identical (content and exec bit)
  backedUp: { path: string; backup: string }[]         // absolute dest path -> absolute backup path
  backupDir?: string                                   // undefined when nothing was backed up
}
export async function install(o: InstallOptions): Promise<InstallResult>

// cli/src/doctor.ts
export type CheckResult = { id: string; type: Check['type'] | 'tree' | 'secret' | 'path'; status: 'pass' | 'fail' | 'na' | 'warn'; required: boolean; detail: string; fix?: string }
export type DoctorReport = { repo: string; machine: string; passed: number; total: number; na: number; warn: number; ok: boolean; results: CheckResult[] }
export type DoctorOptions = { home: string; repo?: string; machine?: string; exec?: Exec; env?: Record<string, string | undefined>; stdout?: NodeJS.WritableStream }
export async function doctor(o: DoctorOptions): Promise<DoctorReport>
export function formatReport(r: DoctorReport): string
export function redactDetail(s: string): string          // first line, detected secrets -> '[redacted]', cut at 200 chars + '…'

// cli/src/main.ts
export type MainContext = { home?: string; exec?: Exec; git?: GitRunner; env?: Record<string, string | undefined>; stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream }
export async function main(argv: string[], ctx?: MainContext): Promise<number>   // 0 ok, 1 doctor failed, 2 usage or manifest error
```

Defaults: `home` = `process.env.HOME ?? os.homedir()`; `env` = `process.env`; `exec` =
`realExec({ home, env })`; `git` = `realGit({ home, env })`. `install` has no `exec`: it cannot
run probes. Nothing reads the real home unless the caller passes it.

## Command behaviour

### `orchestra init [--repo <dir>] [--name <n>] [--machine <m>]`

1. `repo` defaults to cwd. Non-empty dir without `orchestra.json`: throw
   `Error("<dir> is not empty and has no orchestra.json; pass --repo <new dir>")`. Orchestra's own
   files (`.gitignore`, `.orchestra-staging-*`, `.orchestra-trash-*`) do not count, and a first run
   (no `orchestra.json` yet) that fails at any point, including after the tree swap, removes every
   entry it created and restores a pre-existing `.gitignore`, so a retry is never refused.
   Refuse (exit 2) when `home` contains `"`, `'`, `\`, a newline or `{{`.
2. Existing manifest: `readManifest` (validation errors abort before any write). Its `name`,
   `defaultMachine`, `trees[].include/exclude/merge/executable`, `checks` and `models` are kept
   verbatim. `secrets` becomes the union of the previous list and what this run redacts (a
   requirement never disappears because the key moved to the shell).
3. No manifest: build the default, omitting absent tree roots (a root that links elsewhere inside home is listed through the link); exclude and report selected top-level symlinks as skippedLinks.
   - `claude` tree: include = every top-level `*.md` in `~/.claude` + `settings.json`,
     `keybindings.json` if present + each of `agents`, `hooks`, `commands`, `skills`, `scripts`
     that exists. `merge: ["settings.json"]`.
   - `agents` tree: `GLOBAL.md`, `skills`, `.skill-lock.json`, each if present.
   - `bin` tree: `include` = candidates, `executable: true`.
   - checks: `cli:claude` always; `cli:<bin>` for each of `codex`, `cursor-agent`, `gemini`,
     `rtk`, `gh` whose `<bin> --version` exits 0 via `exec`, `min` = parsed version; `login:codex`
     and `login:gh` when their CLI is present; `mcp:<name>` for every key of `mcpServers` in
     `~/.claude.json` (names only). Fix strings from a constant table. Generated records carry
     exactly the keys in the example (no `required`/`machines`; mcp records have no `fix`).
   - `models: {}`; `name` = `--name` or `os.userInfo().username`; `defaultMachine` = `--machine`
     if given.
4. Bin candidates: regular files in `~/.local/bin`, not symlinks, no NUL in the first 8 KiB, name
   not matching `*.bak*`. `binCandidates` returns all of them. Those not in `include` and not
   matched by `exclude` are printed: "not captured (edit trees[bin].include): x, y".
5. Containment preflight (before any write): `repo/<from>` must resolve inside `realpath(repo)` and
   not be a symlink; any failure throws with a message matching `/path|escape|outside|include/i` and
   leaves the repo untouched; reject repo realpath overlap in either direction with any home tree
   root or include realpath. A tree whose root is missing, not a directory, a dangling link or
   resolves outside `realpath(home)` is skipped: init prints
   `skipped tree <id>: <to> <reason>; <from>/ left unchanged`, keeps `repo/<from>` and its manifest
   entry as they were (never an empty snapshot), and the other trees proceed. A root that links
   elsewhere inside home (`~/.claude -> ~/dotfiles/claude`) is captured through the link, as install
   and doctor already allow.
6. After containment validation, remove leftover `.orchestra-staging-*`/`.orchestra-trash-*` entries, then capture into `repo/.orchestra-staging-<random>/<from>`:
   - Never-list, applied before `include`/`exclude`, not overridable: anywhere `.git`,
     `node_modules`, `.venv`, `venv`, `__pycache__`, `.pytest-tmp`, `.pytest_cache`, `.DS_Store`,
     `*.bak*`, `*.before-*`, `*.log`, `*.log.*`, `*.pyc`, `*.orig`, `*.swp`; under `~/.claude`:
     `projects`, `sessions`, `session-*`, `history.jsonl`, `file-history`, `telemetry`, `cache`,
     `caches`, `paste-cache`, `shell-snapshots`, `session-env`, `debug`, `daemon*`, `jobs`,
     `backups`, `tts`, `plugins`, `dev-mods`, `statsig`, `todos`, `ide`, `logs`, `state`,
     `briefs`, `plans`, `feedback`, `remote-settings.json`, `mcp-needs-auth-cache.json`,
     `.credentials.json`, `skills/synced`. `~/.claude.json` is outside every tree and never
     copied. (`*.lock` and `*token*` are deliberately not on the list: lockfiles and tokenizer
     code are legitimate skill content.)
   - Then the tree's `exclude` globs (`path.matchesGlob`).
   - Symlinks (file or dir, anywhere in the walk, including include entries themselves) are
     skipped with reason `symlink`, recorded in optional tree.skippedLinks with relative path and home-templated, secret-redacted target. Never dereferenced; absent recorded links retain their diagnostic.
   - Text files over 2 MiB: reason `too-large`; allowlisted binaries over 10 MiB: reason `size`.
   - Binary files (NUL in first 8 KiB or invalid UTF-8 using a fatal TextDecoder): refused with reason `binary` unless the extension is in
     `.png .jpg .jpeg .gif .webp .ico .pdf .woff .woff2 .ttf .otf .mp3 .wav .ogg .m4a .aac .flac .mp4 .webm .mov`; these extensions are always binary and copied
     verbatim.
   - Any path that itself passes the scanner (`skills/TOKEN=<value>`) is refused by name: include
     entries are dropped from the manifest, files, directories and links are skipped, and only a
     redacted label (`skills/TOKEN=[redacted]`) is recorded in `skippedSecrets`; `allow` does not apply.
   - Every `settings.json` (basename compared case-insensitively, any tree, any depth): parse; delete every `env` key matching
     `/TOKEN(?!S)|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL|AUTH/i`, record in `secrets`; re-serialise
     `JSON.stringify(v, null, 2) + '\n'`; continue as text. This always happens before `allow` is
     consulted. Invalid JSON aborts for a merge entry; any other invalid `settings.json` is scanned as
     text and is never covered by `allow`, since its env could not be checked.
   - Text files: scanned for secrets; a hit refuses the file with reason `secret`, records its
     tree-relative path in `tree.skippedSecrets`, and is skipped unless `<from>/<rel>` is listed in
     `manifest.allow` (then the file is captured as is, after the `settings.json` env removal above).
     The scanner (`rules.ts`) judges the value, not the syntax around it:
     - Prefixed tokens match anywhere: `sk-` (incl. `sk-ant-`, `sk-proj-`, `sk-or-v1-`), Mapbox `sk.eyJ`,
       `gh[pousr]_` (36), `github_pat_`, `xox[abprs]-`, `AKIA` (16), `AIza` (35), `hf_`, `npm_` (36),
       `lin_api_`, `sk_live_`/`rk_live_`, Telegram bot tokens, PEM private key headers, JWTs.
     - Candidate values: a name containing (any case) `KEY`, `TOKEN` (not `TOKENS`), `SECRET`,
       `PASSWORD`, `PASSWD`, `PWD`, `AUTH` or `CREDENTIAL` with any prefix or suffix (identifiers,
       member chains, headers like `x-api-key`, flags like `--password`), then `=`, `:`, `:=` or `=>`
       and an optional quoted value; XML `<password>v</password>`; .netrc `password v`;
       `Basic <b64>`; `Bearer <v>`. A candidate counts only if it passes the value gate.
     - Value gate: not a reference (starting with `$`, `${`, `<`, `{{`, `process.env`, `os.environ`),
       not an unquoted member reference without digits (`config.authentication.credentials`), not a
       dotted call (`hashlib.sha256(` or `hashlib.sha256 (`) whose segments do not look random on
       their own, not a path (`~/`, `./`, `../`, `/<letters>/`, `dir/file.ext`) unless it holds `+`
       or `=` or a random alphanumeric segment (AWS secret keys contain `/`), at least 12
       characters, no whitespace, not a placeholder (test, mock, fake, dummy, example, sample, xxx,
       your, changeme, placeholder, redacted at the start of the value or of a `-_./:` segment, with
       nothing random left around it), not one repeated character, Shannon entropy >= 3.0 bits per
       character, and both letters and digits; values of 32+ characters with entropy >= 3.5 pass
       without the letter and digit mix. A URL value is judged by its userinfo, path and query
       components, so an OAuth endpoint is not a secret and a webhook key is.
     - Credential URLs `scheme://user:pass@host` count when `pass` passes the value gate, on any host:
       localhost can be a tunnel to production. Diagnostics (`redactSecrets`) redact any literal
       URL password on a remote host, gate or not.
     - A value is classified on its first 512 characters and redacted to its true end (a linear scan
       to the next whitespace, quote or delimiter); prefixed tokens are redacted to the end of their run.
     - Every quantifier is bounded and unanchored starts sit behind lookbehinds; a 2 MiB input
       scans in well under a second.
     Then template: every left-path-boundary occurrence of `home` or `realpath(home)` followed by `/`, end of text,
     or a character outside `[A-Za-z0-9_.-]` becomes `{{HOME}}` (`/Users/ann` leaves `/Users/anna`
     alone). Write with the source mode (exec bit preserved).
7. Swap: for each captured (not skipped) tree, rename `repo/<from>` to `repo/.orchestra-trash-<random>`, rename the
   staged dir into place, delete the trash dir. Anything the user left inside `repo/<from>` is
   gone: tree dirs are owned snapshots. On any failure before the swap, delete staging and leave
   the repo as it was.
8. Preserve and extend `.gitignore` with `.orchestra-staging-*/` and `.orchestra-trash-*/` (only
   after a successful swap), write `orchestra.json`, `README.md` if absent (static text), `git init -q --template= <repo>`
   via `git` if `.git` is absent. No commit, no push. Print captured count, skipped trees, one line
   per refused file (`skipped (secret): <path>  (if this is a false positive, add "<from>/<rel>" to
   "allow" in orchestra.json)`), other skipped files grouped by reason, secrets needed, bin hints,
   the Codex v2 note when `~/.codex/AGENTS.md` exists.

### `orchestra install <git-url-or-path> [--machine <name>]`

1. Existing directory (stat follows a repo alias): use it. Otherwise it is a URL: `git clone --template= <url> ~/.orchestra/setup`
   via `git` without a timeout; remove the partial clone target on nonzero exit or thrown failure; if `~/.orchestra/setup` exists, throw "already cloned at ~/.orchestra/setup; run
   `git -C ~/.orchestra/setup pull` then `orchestra install ~/.orchestra/setup`".
2. `readManifest`. Machine = `--machine` > existing `~/.orchestra/state.json`.machine >
   `manifest.defaultMachine` > `os.hostname()`.
3. Preflight (no writes yet): read all source/local file data and parse every repo merge JSON even if the destination is absent; for each tree and each repo file under `repo/<from>/<entry>`
   (repo-side symlinks are skipped, not read), compute dest = `home/<to>/<rel>`; walk the dest's
   existing ancestors: if any is a symlink whose `realpath` is outside `realpath(home)`, throw
   `Error("<dest> resolves outside home (<ancestor> -> <target>)")`. Also `realpath(repo/<from>)`
   must be inside `realpath(repo)`; reject repo overlap in either direction with home tree roots/include realpaths, while preserving replaceable leaf links. Nothing is written, not even `state.json`, if preflight fails.
4. Apply per file: render `{{HOME}}` -> `home` (verbatim string) for text files; target mode =
   new files use 0o755 when `tree.executable` or repo exec bit is set, otherwise 0o644; existing regular files retain all permission bits except exec bits, including private settings merges; when the target is executable, exec bits follow the local read bits (`r--` becomes `r-x` for user, group and other, so 0600 becomes 0700 and 0640 becomes 0750). Identical content counts as unchanged only when the exec mask equals that derived mask (0641 becomes 0750 and is written); doctor compares the same mask.
   - dest missing: mkdir -p, write, chmod; `written`.
   - dest is a regular file with identical content: exec bit differs -> chmod, `written`;
     else `unchanged`.
   - dest differs or is a symlink or a directory: `fs.rename` it to
     `~/.orchestra/backups/<stamp>/<rel to home>` (stamp = `now()` UTC `yyyymmdd-HHMMSS` + `-` +
     6 random hex chars, one dir per install run, created lazily; copy+unlink fallback across
     devices), refusing any existing backup target including dangling symlinks, write, chmod; `written` and `backedUp`.
   - merge files (`tree.merge`): if dest is valid JSON, `deepMerge(local, repo)` (recurse plain
     objects, repo wins on conflicts, arrays replaced, local-only keys kept); identical result ->
     `unchanged`, else backup + write. Invalid local JSON = plain conflict.
   - Never delete anything the repo does not mention. Never touch paths outside `home/<to>`.
5. Write `~/.orchestra/state.json` `{ repo, machine, installedAt }` (not counted). Print
   written/unchanged/backed-up counts, the backup dir, and "next: run `orchestra doctor`".
   Exit 0. Install never runs a manifest command.

### `orchestra doctor [--repo <dir>] [--machine <name>] [--json]`

1. Repo: `--repo`, else `state.json`.repo, else cwd if it holds `orchestra.json`, else exit 2
   "no setup found: run `orchestra install <url>` or pass --repo".
2. Machine: `--machine` > state.json > `defaultMachine` > hostname.
3. Results, in order:
   - Notices, status `warn`, never required, never scored: `tree:<treeId>/<path>` for each skippedLinks record with detail
     `not captured: symlink to <target>` (`{{HOME}}` shown as `~`), and for each skippedSecrets file with detail
     `not captured: secret detected (false positive? add "<from>/<path>" to "allow")`, or
     `not captured: its name looks like a secret` for a redacted label. Include entries that are
     notices get no tree check; other include entries do. Entry absent from repo -> fail "not in repo
     (re-run orchestra init)". File: rendered content hash equal and exec bit equal, else
     "differs" / "missing" / "not executable". Dir: every repo file must exist, match and have the
     same exec bit; lstat destination leaves, allow safe in-home ancestor symlinks as install does, including secret presence checks; extra local files are fine; "missing" when the dir is absent, otherwise
     "differs (missing: a, changed: b, mode: c)". Merge files: `isSubset(repoJson, destJson)`.
     `fix: "orchestra install <repo>"`.
   - `secret:<ENV>` per `manifest.secrets`: pass when the installed file has a non-empty string
     at `path` or `env[ENV]` is non-empty. required. fix: "add env.<ENV> to <to>/<file in tree>
     on this machine (kept local, never in the setup repo)".
   - `path:<treeId>` per `executable` tree: `env.PATH` split on `:` contains the expanded `to`.
     `required: false`. fix: "add ~/.local/bin to PATH".
   - Explicit checks: `na` when `machines` is set and excludes the current machine. `cli`: 127 ->
     fail "not found"; version = first `\d+\.\d+(\.\d+)?` in stdout+stderr, else fail "no version
     in output"; below `min` -> fail "`<bin> <v> < <min>`"; pass "`<bin> <v>`". `command`: exit 0
     passes, 124 -> "timed out after <ms> ms", else "exit <code>: <redactDetail(stderr || stdout)>".
     `file`: lstat. `grep`: readable and matches. `mcp`: `claude mcp get <name>` exit 0.
   - Skipped-link paths in result ids and all fixes are secret-redacted; every `detail` passes through `redactDetail` (first line only, detected secrets replaced by
     `[redacted]`, cut at 200 chars).
4. `total` = results neither n/a nor warn; `passed`; `na`; `warn`; `ok` = no `fail` with `required: true`. Exit 1 if `!ok`.
5. Human output: `Orchestra doctor · machine <m> · repo <path>`, `<passed>/<total> ready` plus
   ` (<na> n/a on <machine>)` when na > 0 and `, <warn> not captured` when warn > 0, a `FAIL  <id>  <detail>  fix: <fix>` line per failure
   (`optional` tag when not required), ` n/a  <id>  <machines>` per n/a, `warn  <id>  <detail>` per notice, `ok  <passed> checks
   passed`. `--json` prints the `DoctorReport` and nothing else on stdout.

### `orchestra sync`

stderr: "sync is v2. For now: `orchestra init --repo <setup dir>` re-captures this machine
(idempotent), then commit and push; elsewhere `git pull` and `orchestra install <dir>`." Exit 2.

### `orchestra help`

Usage for the four commands on stdout, exit 0. This is what the packaged-binary test runs.

## Safety rules (encoded in `rules.ts` and `paths.ts`, covered by tests)

1. Never-list before `include`/`exclude`, not overridable.
2. Symlinks are never followed on capture and never written through on install.
3. Every manifest path is validated on load and realpath-checked against home and repo before the
   first write or delete, in both `init` and `install`.
4. Detected secrets in text and settings are never written to the repo or diagnostics; allowlisted binary assets are opaque. The
   one place a secret may legitimately live is the user's local `settings.json`, which `install`
   preserves through the merge and `doctor` only tests for presence.
5. Binary files are refused unless image/font/pdf/media, whose bytes are always preserved verbatim.
6. `install` never deletes, never overwrites without a backup, never runs a manifest command.
7. `init` runs only isolated `git init`; `install` runs only credential-enabled `git clone`; both through the
   `GitRunner`. Probes run only in `init` (version discovery) and `doctor`, through `Exec`, inside
   the injected home with a scrubbed environment.
8. `init` refuses non-empty directories without `orchestra.json`, and tree directories inside the
   repo are rebuilt from staging and swapped only on success.

## Steps for the implementer

1. Root `package.json`, `.gitignore` entry, `cli/tsconfig.json`, `cli/tsconfig.build.json`,
   `cli/bin/orchestra.js`; `npm install`; `claude plugin validate .` and `claude plugin test .`
   must be unchanged (see Done criterion) right after this step.
2. `exec.ts` (realExec, realGit) until `exec.spec.ts` is green. `manifest.ts` until
   `manifest.spec.ts` is green. `rules.ts`, `paths.ts`, `fsx.ts`.
3. `init.ts` until `init.spec.ts` is green.
4. `install.ts` until `install.spec.ts` is green.
5. `doctor.ts` and `main.ts`; `npm run build`; until `doctor.spec.ts` and `roundtrip.spec.ts`
   are green (the binary test needs `dist`).
6. Append a "Setup sync" section to `README.md`: `npm i -g github:octavi42/orchestra`, the three
   commands, two lines of safety rules. Touch nothing else in the README.
7. Full done criterion. Then one generic read-only smoke run against your own machine:
   `orchestra init --repo "$(mktemp -d)"`, read the printed summary and confirm (a) no state dirs
   (`projects`, `history.jsonl`, `file-history`, ...) in the repo, (b) `secrets` lists the env keys
   you expect redacted, (c) `bin/` holds only your own text scripts, (d) the hint line names the
   text scripts you consider third-party. Delete the temp dir. Never run `install` against the
   real home.

## Done criterion

TEST COMMAND (from the repo root; `npm ci` once beforehand):

```
npm run build && node --test 'cli/tests/*.spec.ts'
```

Verified after the final review fixes: `ℹ tests 65`, `ℹ pass 65`, `ℹ fail 0`, `ℹ skipped 0`, exit 0.

Historical baseline (verified 2026-11-03, before any implementation): `node --test 'cli/tests/*.spec.ts'`
fails all six files with `ERR_MODULE_NOT_FOUND` for `cli/src/{init,doctor,exec,manifest}.ts`;
`npm run build` fails because there is no `package.json` yet. Both are the right reason.

Secondary gates, all must hold:

```
npx tsc -p cli/tsconfig.json      # strict typecheck of src AND tests, no errors
node cli/bin/orchestra.js help    # exit 0, lists init/install/doctor (built entry point)
claude plugin validate .           # "Validation passed"
claude plugin test .               # "Ran 4 tests across 1 file", 3 pass 1 fail: the failure is pre-existing in
                                                                   #  hooks/register.test.tsx test 4 (before this work); must not get worse
git status --short                 # hooks/, types/, .claude-plugin/, tsconfig.json unchanged
```

What the baseline and review regression tests cover (`cli/tests/`):

- `init.spec.ts` (13): capture includes config (incl. an allowed `.png` and a `poetry.lock`) and
  excludes every state, cache, credential, nested `.git`/`node_modules`/`.venv`/`__pycache__`,
  `*.bak*`, logs, `skills/synced`, non-image binaries (reason `binary`), symlinks and Mach-O in
  bin; exec bits preserved; `git init` done. Redaction of `env` secrets plus refusal of files
  holding a token, a `PASSWORD=` assignment, or a credential URL, with placeholders and `$VAR`
  references kept; whole-repo grep for every planted value. Templating on path boundaries with
  literal `${HOME}` preserved. Manifest shape, default checks, MCP names only, no timestamps.
  Re-run keeps user edits, preserves `secrets` and generated checks when the key and
  `~/.claude.json` are gone, drops removed includes and stray files (owned snapshot). Refuses a
  foreign dir. Rejects five escaping manifest edits before touching the previous capture. Never
  follows symlinks, including one to `.credentials.json`.
- `install.spec.ts` (6): clean target rendered with exec bits and literal `${HOME}` intact, no
  state files, `state.json`, second run no-op; conflicts backed up under a
  `yyyymmdd-HHMMSS-<hex>` dir, `settings.json` merged with local secret and local-only hook group
  kept, leaf symlink moved as a symlink, unknown local files untouched, two installs in the same
  second get distinct backup dirs; lost exec bit repaired without backup; machine precedence
  (flag > saved > default); ancestor symlink escaping home aborts before any write; `file://`
  clone into `~/.orchestra/setup` with exec bits, second clone refused with the pull hint.
- `doctor.spec.ts` (8): devbox scoring with n/a, failures, fixes, auto checks; mac with optional
  failure and env-provided secret, `--machine` override; drift, missing, lost exec bit, PATH;
  secrets and 10 KB output in probe stderr never reach the report (`[redacted]`, one line,
  <= 240 chars); schema 99 rejected; built binary prints `N/M ready`, `--json`, exit 1, exit 2
  with no repo, `help`; auto checks alone can be all green.
- `roundtrip.spec.ts` (2): init -> install -> doctor all pass with na 0 and repo found via
  state.json; re-init from the restored machine into the same repo is byte-identical including
  `orchestra.json`; the same through `main()`, with `install` given a probe runner that throws
  (proving install runs no probes) and `sync` exiting 2.
- `exec.spec.ts` (3): missing binary -> 127; timeout -> 124 within 5 s; children see
  `HOME=<injected>`, `cwd=<injected>`, and no `CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`XDG_CONFIG_HOME`/
  `ANTHROPIC_AUTH_TOKEN`.
- `manifest.spec.ts` (3): twelve invalid manifests rejected with named reasons; a valid one round-trips; reserved `from` names in any case.
- `review.spec.ts`: scanner boundaries through init and doctor, opaque assets and full UTF-8 detection, printed skipped links and `<outside home>` targets as doctor notices, skipped and in-home linked tree roots, containment and replacement links, preflight reads, private creation modes and read-derived exec bits, clone failure cleanup and env, process-group timeout isolation.
- `scanner.spec.ts` (5): table A (real credential formats incl. AWS keys with `/` or an inner `test` and localhost tunnels, detected and redacted), table B (ordinary code incl. member references and dotted calls, untouched), value gate boundaries (references, paths, placeholders, URL components, length, entropy, names), full-length redaction of 1200-character values, 2 MiB linear-time inputs under 1 s.
- `init.spec.ts` and `doctor.spec.ts` also cover the `allow` list, per-file refusal hints, `skippedSecrets`, settings env removal at any depth before `allow`, secret-bearing path names, rollback and retry after a first init fails before or after the swap, and skipped-secret notices. `review.spec.ts` covers the derived exec mask (0641) in install and doctor.

## Scope fences

- Do not touch `hooks/register.tsx`, `hooks/register.test.tsx`, `hooks/hooks.json`, `types/`,
  `.claude-plugin/`, root `tsconfig.json`, `LICENSE`.
- Do not edit `cli/tests/*` except to fix a provable mistake in a test; name the assertion and why
  in the report.
- No runtime dependencies. devDependencies: `typescript`, `@types/node` only.
- No pane integration, no real `sync`, no Codex/Cursor/Gemini trees, no per-machine values, no
  interactive prompts, no npm publish, no transactional rollback beyond per-file backups.
- Never write to the real `~/.claude`, `~/.agents`, `~/.codex`, `~/.local/bin`. One read-only
  `init` smoke run into a temp dir is allowed; `install` against the real home is not.
- No commit, no push.

## Risks

1. Root `package.json` with `"type": "module"` beside a Claude Code plugin. Extra directories are
   verified harmless for `claude plugin validate`/`test`, but no root `package.json` existed during
   that check. Blast radius: plugin fails to load for every user. Step 1 re-checks immediately;
   fallback is `cli/package.json` and `npm i -g ./cli` in the README.
2. Secret scanning false positives. The value gate still admits identifiers and member calls that
   contain digits when assigned to a keyword name (`"key": "user_profile_v2"`,
   `password_hash = hashlib.sha256(...)`), and realistic example keys in docs. Blast radius: one
   file missing from the repo until the user adds it to `allow`, which init's message and a doctor
   notice both name. Acceptable: a dropped doc is cheaper than a leaked key, and the fix is one line.
3. `settings.json` merge replaces arrays, so a hook group added locally under a key the repo also
   has (`hooks.PreToolUse`) is backed up, not merged. Blast radius: one local hook gone until
   restored from the named backup dir. Only the "local-only top-level key survives" case is tested.

Not verified from code: `claude plugin test` with a root `package.json` (risk 1); `npm i -g
github:...` running `prepare` with devDependencies on a clean machine (npm does this for git
dependencies, not re-tested here); type stripping is no longer needed at runtime, so Node >=22.5 is
enough for the built CLI, but `node --test` of the `.ts` specs needs Node >= 23.6 (Mac 26.8.1 ok;
devbox 24.21 ok). `cursor-agent --version` output elsewhere (parser takes the first `x.y[.z]`).

## Assumptions

- `git` is on PATH for `init` (`git init`) and URL installs (`git clone`).
- `claude mcp get <name>` keeps its exit-code contract (0 found, 1 not found; 0.9 s, no health probes).
- First `init` captures every text script in `~/.local/bin`; the user prunes third-party text
  wrappers from `include` once, and later runs only hint about new ones.
- `skills/synced` under `~/.claude` is Claude Code's managed cache and belongs on the never-list;
  skills from the skills CLI live in `~/.agents/skills` and are captured.
- A captured file that already contains the literal text `{{HOME}}` would be rendered on install;
  accepted as a known limitation and printed as a warning by `init` when seen.
