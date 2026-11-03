import { extname, matchesGlob } from 'node:path'

export const CLAUDE_ENTRIES = ['settings.json', 'keybindings.json', 'agents', 'hooks', 'commands', 'skills', 'scripts']
export const AGENT_ENTRIES = ['GLOBAL.md', 'skills', '.skill-lock.json']
export const CLI_FIXES: Record<string, string> = {
  claude: 'curl -fsSL https://claude.ai/install.sh | bash',
  codex: 'npm i -g @openai/codex',
  'cursor-agent': 'curl https://cursor.com/install -fsS | bash',
  gemini: 'npm i -g @google/gemini-cli',
  rtk: 'brew install rtk',
  gh: 'brew install gh',
}
export const LOGIN_CHECKS = [
  { id: 'login:codex', type: 'command' as const, run: ['codex', 'login', 'status'], fix: 'codex login' },
  { id: 'login:gh', type: 'command' as const, run: ['gh', 'auth', 'status'], fix: 'gh auth login' },
]
export const SECRET_KEY = /TOKEN(?!S)|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL|AUTH/i

// The scanner judges the value, not the syntax around it. Prefixed tokens are unambiguous and
// match anywhere; every other rule only finds a candidate value, which counts when it passes
// `secretValue`. Quantifiers are bounded and unanchored starts sit behind lookbehinds, so a scan
// stays linear in the input.
type Range = [number, number]
const TOKENS = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,512}/g,
  /(?<![A-Za-z0-9])sk\.eyJ[A-Za-z0-9_-]{20,1024}/g,
  /\bgh[pousr]_[A-Za-z0-9]{36}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,255}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,255}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\bhf_[A-Za-z0-9]{30,255}/g,
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\blin_api_[A-Za-z0-9]{30,255}/g,
  /\b[sr]k_live_[A-Za-z0-9]{20,255}/g,
  /(?<!\d)\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  /-----BEGIN [A-Z ]{0,64}PRIVATE KEY-----/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{20,4096}\.[A-Za-z0-9_-]{20,4096}\.[A-Za-z0-9_-]{10,4096}/g,
]
const SECRET_NAME = /KEY|TOKEN(?!S)|SECRET|PASSWORD|PASSWD|PWD|AUTH|CREDENTIAL/i
// A name (identifier, member chain, header or flag), an optional closing quote or bracket, then = : := =>.
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,128})["'`]?\]?[ \t]{0,8}(?::=|=>|=(?!=)|:(?![:/]))/g
// Auth schemes and the .netrc form, where the next word is the candidate value.
const PREFIXED = /(?<![A-Za-z0-9_.-])(?:Bearer|Basic|password|passwd)[ \t]{1,8}(?![ \t=:])/gi
const XML = /<([A-Za-z_][A-Za-z0-9_.:-]{0,63})>/g
const CREDENTIAL_URL = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s/:@"'`<>]{1,128}:([^\s/@"'`<>]{1,256})@(\[[0-9A-Fa-f:.]{1,64}\]|[^\s/:?#@"'`<>]{1,256})/dg
// Values are classified on a bounded sample, then redacted to their true end with the matching linear scan.
const SAMPLE = 512
const VALUE = /[ \t]{0,8}(?:"([^"\r\n]{0,512})|'([^'\r\n]{0,512})|`([^`\r\n]{0,512})|([^\s"'`,;()[\]{}<>]{0,512}))/y
const VALUE_REST = [/[^"\r\n]*/y, /[^'\r\n]*/y, /[^`\r\n]*/y, /[^\s"'`,;()[\]{}<>]*/y]
const TOKEN_REST = /[A-Za-z0-9_-]*/y
const XML_REST = /[^<>\s]*/y
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'])
const REFERENCE = /^(?:\$|<|\{\{|process\.env|os\.environ)/
const URL_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/(?:([^/?#@]{0,256})@)?[^/?#]{0,256}/
const PATH = /^(?:(?:~|\.{1,2})\/|\/[A-Za-z]{1,32}\/)/
// renders/clip-123.mp4: a relative file path, not a key (base64 has no '.', so keys rarely end in .ext).
const RELATIVE_FILE = /^[\w.-]{1,128}(?:\/[\w.-]{1,128}){1,16}\.[A-Za-z][A-Za-z0-9]{0,4}$/
// config.authentication.credentials: an unquoted member reference (no digits anywhere), called or not.
const MEMBER = /^[A-Za-z_$][A-Za-z_$]{0,128}(?:\.[A-Za-z_$][A-Za-z_$]{0,128}){1,16}$/
// service_account.Credentials.from_file( or hashlib.sha256 (: a dotted call, when no segment looks random
// on its own. A bare random value glued to "(" is not dotted, so it stays a candidate.
const CALL = /^[A-Za-z_$][\w$]{0,128}(?:\.[A-Za-z_$][\w$]{0,128}){1,16}$/
// A placeholder word counts only at the start of the value or of a segment (coyXtest5... is a key).
const PLACEHOLDER = /(?:^|[-_./:])(?:test|mock|fake|dummy|example|sample|xxx|your|changeme|placeholder|redacted)/i
const PLACEHOLDER_SPLIT = new RegExp(PLACEHOLDER.source, 'gi')

function entropy(value: string): number {
  const counts = new Map<string, number>()
  let length = 0
  for (const char of value) { counts.set(char, (counts.get(char) ?? 0) + 1); length++ }
  let bits = 0
  for (const count of counts.values()) bits -= (count / length) * Math.log2(count / length)
  return bits
}
// A placeholder word marks a placeholder only when nothing left around it still looks random.
function placeholder(value: string): boolean {
  if (!PLACEHOLDER.test(value)) return false
  return !value.split(PLACEHOLDER_SPLIT).flatMap(part => part.split(/[-_./:]/)).some(part => secretValue(part))
}
// AWS secret keys contain '/': a path is exempt only without base64 '+' or '=' and without a random
// alphanumeric segment. Segments with '.', '-' or '_' are names (key-helper2.sh), never standard base64.
function pathLike(value: string): boolean {
  return (PATH.test(value) || RELATIVE_FILE.test(value)) && !/[+=]/.test(value)
    && !value.split('/').some(part => /^[A-Za-z0-9]+$/.test(part) && secretValue(part))
}
// The value gate: a literal that looks random, not a reference, path, identifier or placeholder.
function secretValue(value: string): boolean {
  if (REFERENCE.test(value)) return false
  const url = URL_PREFIX.exec(value)
  // A URL is not a secret by itself; a random userinfo, path or query component (a webhook key) is.
  if (url) return [...(url[1] ?? '').split(':'), ...value.slice(url[0].length).split(/[/?#&=;,]/)].some(part => secretValue(part))
  if (pathLike(value) || value.length < 12 || /\s/.test(value)) return false
  if (/^(.)\1*$/su.test(value) || placeholder(value)) return false
  const bits = entropy(value)
  return (value.length >= 32 && bits >= 3.5) || (bits >= 3 && /[A-Za-z]/.test(value) && /\d/.test(value))
}

// redacting: URL passwords on remote hosts are redacted whenever literal, since a diagnostic loses
// nothing by it. localhost is no exemption (a tunnel can serve production there); it only keeps the gate.
function scan(text: string, redacting: boolean): Range[] {
  const found: Range[] = []
  // A value starting inside one already found is covered; skipping it keeps the extension scans linear.
  let covered = 0
  const restEnd = (rest: RegExp, from: number) => { rest.lastIndex = from; return from + rest.exec(text)![0].length }
  const call = (value: string, after: number) => CALL.test(value) && /^[ \t]*\(/.test(text.slice(after, after + 9)) && !value.split('.').some(part => secretValue(part))
  const valueAt = (index: number) => {
    if (index < covered) return
    VALUE.lastIndex = index
    const match = VALUE.exec(text)!
    const group = [1, 2, 3, 4].find(i => match[i] !== undefined)!
    const sample = match[group]!
    const start = index + match[0].length - sample.length
    const end = sample.length === SAMPLE ? restEnd(VALUE_REST[group - 1]!, start + SAMPLE) : start + sample.length
    if (group === 4 && (MEMBER.test(sample) || call(sample, end))) return
    if (secretValue(sample)) { found.push([start, end]); covered = Math.max(covered, end) }
  }
  for (const pattern of TOKENS) {
    let tokenEnd = 0
    for (const match of text.matchAll(pattern)) {
      if (match.index < tokenEnd) continue
      tokenEnd = restEnd(TOKEN_REST, match.index + match[0].length)
      found.push([match.index, tokenEnd])
    }
  }
  for (const match of text.matchAll(ASSIGNMENT)) if (SECRET_NAME.test(match[1]!)) valueAt(match.index + match[0].length)
  covered = 0
  for (const match of text.matchAll(PREFIXED)) valueAt(match.index + match[0].length)
  for (const match of text.matchAll(XML)) {
    if (!SECRET_NAME.test(match[1]!)) continue
    const start = match.index + match[0].length
    const end = restEnd(XML_REST, start)
    if (text.startsWith(`</${match[1]}>`, end) && secretValue(text.slice(start, Math.min(end, start + SAMPLE)))) found.push([start, end])
  }
  for (const match of text.matchAll(CREDENTIAL_URL)) {
    const password = match[1]!
    const loose = redacting && !LOCAL_HOSTS.has(match[2]!.toLowerCase())
    if (loose ? !REFERENCE.test(password) && !placeholder(password) : secretValue(password)) found.push(match.indices![1]!)
  }
  return found
}

export function redactSecrets(text: string): string {
  const merged: Range[] = []
  for (const [start, end] of scan(text, true).sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1)
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end)
    else merged.push([start, end])
  }
  let redacted = ''
  let last = 0
  for (const [start, end] of merged) { redacted += text.slice(last, start) + '[redacted]'; last = end }
  return redacted + text.slice(last)
}
export const hasSecret = (text: string): boolean => scan(text, false).length > 0

const EVERYWHERE = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest-tmp', '.pytest_cache', '.DS_Store'])
const CLAUDE_STATE = new Set([
  'projects', 'sessions', 'history.jsonl', 'file-history', 'telemetry', 'cache', 'caches', 'paste-cache',
  'shell-snapshots', 'session-env', 'debug', 'jobs', 'backups', 'tts', 'plugins', 'dev-mods', 'statsig',
  'todos', 'ide', 'logs', 'state', 'briefs', 'plans', 'feedback', 'remote-settings.json',
  'mcp-needs-auth-cache.json', '.credentials.json',
])
export function neverCapture(to: string, rel: string): boolean {
  const parts = rel.split('/')
  if (parts.some(p => EVERYWHERE.has(p) || /\.bak|\.before-|\.log(?:\.|$)|\.(?:pyc|orig|swp)$/.test(p))) return true
  // Match the actual home-relative source, including custom trees beneath .claude.
  const source = `${to.slice(2)}/${rel}`.split('/')
  return source[0] === '.claude' && (
    CLAUDE_STATE.has(source[1] ?? '') || /^(session-|daemon)/.test(source[1] ?? '') ||
    (source[1] === 'skills' && source[2] === 'synced')
  )
}
export function excluded(rel: string, globs: string[] = []): boolean {
  const parts = rel.split('/')
  return globs.some(glob => parts.some((_, i) => matchesGlob(parts.slice(0, i + 1).join('/'), glob)))
}
export const allowedBinary = (file: string): boolean => /\.(png|jpg|jpeg|gif|webp|ico|pdf|woff2?|ttf|otf|mp3|wav|ogg|m4a|aac|flac|mp4|webm|mov)$/.test(extname(file).toLowerCase())
