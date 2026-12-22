# Orchestra

Pick which model runs each kind of task, from inside Claude Code.

Orchestra is a Claude Code mod (a plugin with a live pane). It gives you one table: your tasks on the left, the model each one runs on to the right. Send a task from the pane and it goes to that model. Claude also reads the table, so when it delegates on its own it follows your picks.

```
Orchestra
Accounts                                                    refresh
● Claude    Fable, Opus        you@example.com
● ChatGPT   Astra              using ChatGPT                sign out
○ Cursor    Composer           not signed in                sign in
● Gemini    Gemini             you@gmail.com                switch

Tasks                                            model it runs on
▸ Plan a change (with reproduction test)         Fable 5.1
  Red-team a plan or design                      GPT-6 Astra · read-only
  Implement with a done-criterion                Opus 5.5
  Review a PR                                    GPT-6 Astra · read-only
  Write tests                                    Composer 2.5 · edits files   ×
+ Add a task                                     Opus 5.5

╭ Plan a change  →  Fable 5.1 ──────────────────────╮
│ › What do you want done? Enter sends it           │
╰───────────────────────────────────────────────────╯
Jobs
1: ● running  Fable 5.1      0m42s  Plan a change: add rate limiting
```

## Install

```
/plugin marketplace add octavi42/orchestra
/plugin install orchestra@orchestra
```

Then run `/orchestrate`.

## What you get

- **Tasks and models.** Every task has a model picker. Add your own tasks with the `+` row and the model beside it. Your table is saved across sessions.
- **Run from the pane.** Pick a task, type what you want, press Enter. Jobs stream their output; open one to rerun it, ask a follow-up, hand the result to another task, or send it into your Claude conversation.
- **A pipeline.** "Full pipeline" runs plan, red-team, implement and review in order, each step reading the last one's output, and pauses for your approval between steps.
- **Sign-ins.** See which of your subscriptions are signed in and sign in from the pane: Claude, ChatGPT (Codex CLI), Cursor and Gemini.
- **Claude follows it.** Your table is added to the conversation so Claude routes its own delegation the same way. Turn this off in the plugin settings.

## Requirements

- A Claude Code version with mods (plugin hooks modules); tested on 2.1.286.
- Any of these CLIs for the non-Claude models, signed in: [Codex](https://github.com/openai/codex) (`codex`), [Cursor CLI](https://cursor.com/cli) (`cursor-agent`), [Gemini CLI](https://github.com/google-gemini/gemini-cli) (`gemini`). Models whose CLI is not installed are hidden from the pickers.

## Settings

Change these in the `/config` menu under Orchestra:

| Setting | Default | What it does |
| --- | --- | --- |
| Planning model (Claude) | `claude-fable-5-1` | Model id behind the "Fable" choice |
| Implementation model (Claude) | `claude-opus-5-5` | Model id behind the "Opus" choice |
| Codex model | `gpt-6-astra` | Passed to `codex exec -m` |
| Cursor model | `composer-2.5` | Passed to `cursor-agent --model` |
| Model guard | off | Runs Haiku, Sonnet and older Opus subagents on the implementation model instead |
| Share routing with Claude | on | Adds your table to the conversation |

## Safety notes

Every task row is either **read-only** or **edits files**, and that setting is enforced per tool:

| Model | Read-only | Edits files |
| --- | --- | --- |
| Claude (Fable, Opus) | a read-only agent with Edit/Write removed and its own permission mode | a general-purpose agent |
| Codex | `codex exec -s read-only` | `codex exec -s workspace-write` |
| Cursor | `cursor-agent --mode ask` | `cursor-agent --force` |
| Gemini | `gemini --approval-mode plan` | `gemini --approval-mode yolo` |

- "Edits files" runs in your current directory without asking. Use it for tasks you would hand off unattended.
- Task text never passes through a shell and can never be read as a flag: Codex gets it on stdin, Cursor after `--`, Gemini as one `--prompt=` value.
- Jobs are kept per repository, so a paused pipeline never continues in a different project.
- Nothing is posted anywhere: the review templates tell the model not to comment on PRs.

## Develop

```
claude --plugin-dir ./
claude plugin validate .
claude plugin test .
```

## Setup sync

Save your Claude Code configuration and scripts in a private Git repository, then restore them on a second Mac. Install the CLI on both Macs with Node.js 22.5 or later and Git available.

```sh
npm i -g github:octavi42/orchestra
```

### On the first Mac

Create an empty **private** repository named `agent-setup`. Replace `YOUR-USERNAME` in both examples with your GitHub username. Make sure both Macs have SSH access to the repository.

Capture your setup in a new directory and review what Git will store.

```sh
orchestra init --repo ~/agent-setup
cd ~/agent-setup
git add -A
git diff --cached
```

Check the diff for credentials and machine-specific files. To exclude a file, edit `orchestra.json`, then repeat the capture and review steps. Once the diff looks right, push the snapshot.

```sh
git commit -m "Save agent setup"
git branch -M main
git remote add origin git@github.com:YOUR-USERNAME/agent-setup.git
git push -u origin main
```

### On the second Mac

`install` clones the repository into `~/.orchestra/setup` and backs up conflicting files under `~/.orchestra/backups/`. Run `doctor` to see which tools, logins or secrets you need to set up locally.

```sh
orchestra install git@github.com:YOUR-USERNAME/agent-setup.git --machine laptop
orchestra doctor
```

### Transfer later changes

On the first Mac, repeat the capture and review steps, then commit the changes and run `git push`. On the second Mac, update the existing clone and install from its local path.

```sh
git -C ~/.orchestra/setup pull --ff-only
orchestra install ~/.orchestra/setup
orchestra doctor
```

Edit `orchestra.json` to choose captured entries, exclude files, and add readiness checks. `orchestra doctor --json` produces a machine-readable report. `sync` is reserved for v2.

Capture excludes state and credentials, redacts secret environment keys, refuses secret-bearing text (list reviewed false positives under `allow` in `orchestra.json`), and skips symlinks.
Install backs up conflicts, preserves local-only settings and secrets, and never runs manifest commands; run `doctor` explicitly for probes.

## License

MIT
