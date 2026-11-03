import assert from 'node:assert/strict'
import { test } from 'node:test'

import { redactDetail } from '../src/doctor.ts'
import { hasSecret, redactSecrets } from '../src/rules.ts'

// Deterministic letters-and-digits strings standing in for real credentials (xorshift32, not crypto).
function random(seed: number, length: number, alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'): string {
  let state = seed >>> 0 || 1
  let out = ''
  while (out.length < length) {
    state ^= state << 13; state >>>= 0
    state ^= state >>> 17
    state ^= state << 5; state >>>= 0
    out += alphabet[state % alphabet.length]
  }
  return out
}
// A value that must pass the gate on its own merits: letters and digits, no placeholder word.
function value(seed: number, length = 20): string {
  const v = random(seed * 0x9e3779b9, length)
  assert.match(v, /\d/)
  assert.match(v, /[A-Za-z]/)
  assert.doesNotMatch(v, /test|mock|fake|dummy|example|sample|xxx|your|changeme|placeholder|redacted/i)
  return v
}

const hex64 = random(77, 64, '0123456789abcdef')
const django = random(91, 50, 'abcdefghijklmnopqrstuvwxyz0123456789!@#%^&*(-_=+)')
const basic = Buffer.from(`deploy:${value(13, 16)}`).toString('base64')

// Table A: real credential formats. [line, the part that must not survive redaction]
const MUST_DETECT: [string, string][] = [
  [`DB_PASSWORD=${value(1)}`, value(1)],
  [`GITHUB_TOKEN=ghp_${value(2, 36)}`, value(2, 36)],
  [`OPENAI_API_KEY=sk-proj-${value(3, 40)}`, value(3, 40)],
  [`SECRET_KEY = '${django}'`, django],
  [`SECRET_KEY_BASE=${hex64}`, hex64],
  [`GITHUB_TOKEN_PROD=${value(4)}`, value(4)],
  [`OPENAI_API_KEY_2=${value(5)}`, value(5)],
  [`ENCRYPTION_KEY=${value(6, 32)}`, value(6, 32)],
  [`curl -H "x-api-key: ${value(7)}" https://api.acme.dev/v1`, value(7)],
  [`apiKey := "${value(8)}"`, value(8)],
  [`$config = ['api_key' => '${value(9)}'];`, value(9)],
  [`Authorization: Basic ${basic}`, basic],
  [`machine api.acme.dev login deploy password ${value(10)}`, value(10)],
  [`<password>${value(11)}</password>`, value(11)],
  [`MAPBOX_TOKEN=sk.eyJ${value(12, 60)}.${value(14, 22)}`, value(12, 60)],
  [`API_KEY=${value(15, 16)}.${value(16, 16)}`, value(16, 16)],
  [`TOKEN: ${value(17)} (rotate monthly)`, value(17)],
  [`TOKEN=${value(21)}(rotate)`, value(21)],
  [`{ "api_key": "${value(18)}" }`, value(18)],
  [`Authorization: Bearer ${value(19, 32)}`, value(19, 32)],
  [`postgres://admin:${value(20, 16)}@db.example.com:5432/app`, value(20, 16)],
  // AWS secret keys contain '/' and may contain a placeholder word mid-key; localhost can be a tunnel to production.
  ['AWS_SECRET_ACCESS_KEY=/AbCdEf/Lz8EA6qdy26ilHjuU7Ah+Vgsb8Z1APz9', 'Lz8EA6qdy26ilHjuU7Ah+Vgsb8Z1APz9'],
  ['AWS_SECRET_ACCESS_KEY=rEFQiWtw5/coyXtest5EjU4MwmrzflUL6aDPyGhg', 'coyXtest5EjU4MwmrzflUL6aDPyGhg'],
  [`DATABASE_URL=postgres://prod:${value(25, 16)}@localhost:15432/app`, value(25, 16)],
  // Both segments start with a letter, so only the random-segment guard keeps this from reading as a call.
  [`API_KEY=${value(26, 16)}.${value(29, 16)} (prod)`, value(29, 16)],
]

// Table B: ordinary code and config. None of it may be refused or redacted.
const MUST_NOT_DETECT = [
  'const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! })',
  'await db.user.create({ data: { email, password: hashedPassword } })',
  'refreshToken: RefreshTokenPayload;',
  'return login(password=userPassword)',
  'AUTH="Authorization: Bearer $TOKEN"',
  '{ "auth": "oauth-personal" }',
  'Use bearer authentication/authorization for every request.',
  'DATABASE_URL=postgres://postgres:postgres@localhost:5432/db',
  'token = secrets.token_urlsafe(32)',
  'token = os.read(fd, 256)',
  'MAX_THINKING_TOKENS=32000',
  'PASSWORD=$PASSWORD',
  'process.env.GEMINI_API_KEY = "test-gemini-key"',
  'api_key: POSTHOG_API_KEY',
  'const isOauth = "Authorization" in cred.headers',
  'Classic tokens start with "ghp_" and are 40 characters long.',
  'secret: "secret-value-for-tests"',
  'credentials = service_account.Credentials.from_service_account_file(path, scopes=SCOPES)',
  'digest_key = hashlib.sha256(data).hexdigest()',
  '{ "outputKey": "renders/clip-2026-11-03.mp4" }',
  'authorization = config.authentication.credentials',
  'digest_key = hashlib.sha256 (data).hexdigest()',
]

test('scanner: table A, every real credential format is detected and redacted', () => {
  for (const [line, secret] of MUST_DETECT) {
    assert.equal(hasSecret(line), true, line)
    const redacted = redactSecrets(line)
    assert.ok(redacted.includes('[redacted]'), redacted)
    assert.ok(!redacted.includes(secret), `${line} -> ${redacted}`)
    assert.ok(!redactDetail(line).includes(secret), line)
  }
})

test('scanner: table B, ordinary code is neither refused nor redacted', () => {
  for (const line of MUST_NOT_DETECT) {
    assert.equal(hasSecret(line), false, line)
    assert.equal(redactSecrets(line), line)
  }
})

test('scanner: the value gate decides, not the syntax around it', () => {
  const v = value(21)
  // Too short, whitespace, placeholders, one repeated character, references.
  for (const line of [
    `TOKEN=${v.slice(0, 11)}`, `TOKEN="${v.slice(0, 10)} ${v.slice(10)}"`, `API_KEY=${'x'.repeat(24)}`, 'API_KEY=your-api-key-here',
    `SECRET=${'7'.repeat(20)}`, `TOKEN=\${${v}}`, `TOKEN={{ ${v} }}`, `TOKEN=<${v}>`, `apiKey: os.environ["${v}"]`,
  ]) assert.equal(hasSecret(line), false, line)
  // A placeholder word counts at a segment start, and only when nothing left around it looks random.
  assert.equal(hasSecret(`API_KEY=your-${v}`), true)
  assert.equal(hasSecret(`API_KEY=${v.slice(0, 8)}test${v.slice(8)}`), true)
  // Paths and URLs are judged by their parts: a key file path or OAuth endpoint is not a secret,
  // a random component in a webhook URL is.
  for (const line of [
    'KEY_FILE=~/.ssh/id_ed25519', '"apiKeyHelper": "/Users/me/bin/key-helper2.sh"', 'PASSWORD_FILE=./secrets/db2.txt',
    '"token_uri": "https://oauth2.googleapis.com/token"', 'TOKEN_URL = "https://github.com/login/oauth/access_token"',
  ]) assert.equal(hasSecret(line), false, line)
  assert.equal(hasSecret(`SLACK_WEBHOOK_SECRET=https://hooks.slack.com/services/T0123ABCD/B0123ABCD/${value(22, 24)}`), true)
  assert.equal(hasSecret(`GIT_TOKEN_URL=https://${value(24)}@git.acme.dev/setup.git`), true)
  // Long high-entropy values pass without a digit; short ones need letters and digits.
  assert.equal(hasSecret(`SECRET=${random(23, 40, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ')}`), true)
  assert.equal(hasSecret('PASSWORD=correcthorsebatterystaple'), false)
  // Names carry the keyword anywhere, in any case; TOKENS is a count, not a credential.
  for (const name of ['SECRET_KEY_BASE', 'githubTokenProd', 'X-Api-Key', 'db_passwd', 'OLDPWD', 'client-credential', '--password']) {
    assert.equal(hasSecret(`${name}=${v}`), true, name)
  }
  assert.equal(hasSecret(`MAX_OUTPUT_TOKENS=${v}`), false)
  // A URL password must pass the gate to refuse a file; diagnostics redact any literal one.
  assert.equal(hasSecret('https://bot:hunter2hunter2@github.com'), false)
  assert.equal(redactSecrets('https://bot:hunter2hunter2@github.com'), 'https://bot:[redacted]@github.com')
  assert.equal(redactSecrets('https://bot:$TOKEN@github.com'), 'https://bot:$TOKEN@github.com')
})

test('scanner: every pattern stays linear on 2 MiB inputs', () => {
  const size = 2 * 1024 * 1024
  for (const text of ['ab_'.repeat(size / 2).slice(0, size), 'abcdefghijklmnopqrstuvwxyz'.repeat(size / 16).slice(0, size)]) {
    for (const run of [() => hasSecret(text), () => redactSecrets(text) !== text]) {
      const started = performance.now()
      assert.equal(run(), false)
      const elapsed = performance.now() - started
      assert.ok(elapsed < 1000, `${text.slice(0, 6)}... took ${Math.round(elapsed)} ms`)
    }
  }
})

test('scanner: a long value is classified on a sample but redacted to its true end', () => {
  const long = random(31, 1200, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/')
  const windows = (text: string) => { for (let i = 0; i + 8 <= long.length; i += 8) assert.ok(!text.includes(long.slice(i, i + 8)), text.slice(0, 120)) }
  for (const [line, expected] of [
    [`AWS_SESSION_TOKEN=${long}`, 'AWS_SESSION_TOKEN=[redacted]'],
    [`AWS_SESSION_TOKEN="${long}" more`, 'AWS_SESSION_TOKEN="[redacted]" more'],
    [`<password>${long}</password>`, '<password>[redacted]</password>'],
    [`Authorization: Bearer ${long}`, 'Authorization: Bearer [redacted]'],
    [`sk-ant-${long.replace(/[+/]/g, 'x')} next`, '[redacted] next'],
  ]) {
    assert.equal(redactSecrets(line!), expected)
    windows(redactDetail(line!))
    windows(redactSecrets(line!))
  }
})
