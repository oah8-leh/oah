import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  claudeProcesses,
  envValue,
  findClaudeSession,
  findSessionByProcess,
  isClaudeCommand,
  parseSessionFile,
  projectDirName,
  readClaudeLogin,
  readClaudeLoginInfo,
  resumeCommand,
  shareTranscript,
  within,
  type ProcessSystem
} from './session-lookup.ts'
import { SCRIPT } from './statusline.ts'

const ID = '3400f9d3-f91d-459a-9903-00f6d8ef5782'
const OTHER = '06188f39-8637-4883-91e3-7f404d362071'
const T1 = 'term_2e86229e-7b77-482f-b94d-5fcc3a7cfcfd'
/** When the processes below started (`ps lstart`), and that time in ms. */
const STARTED = 'Sat Nov 28 16:19:14 2026'
const START = Date.parse(STARTED)
const LATER = START + 60_000

/** A `ps eww -o pid=,lstart=,command=` line: the start time, the command, then the environment. */
const ps = (pid: number, command: string, env: Record<string, string>, started = STARTED) =>
  `${String(pid).padStart(5)} ${started}     ${command} ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')}`

type Transcript = { name: string; mtimeMs: number; entrypoint?: string }

function system(lines: string[], cwds: Record<number, string>, transcripts: Record<string, Transcript[]> = {}): ProcessSystem & { cwdCalls: number[] } {
  const cwdCalls: number[] = []
  return {
    home: '/Users/me',
    cwdCalls,
    processes: async () => lines.join('\n') + '\n',
    cwdOf: async (pid) => { cwdCalls.push(pid); return cwds[pid] ?? null },
    transcripts: (dir) => (transcripts[dir] ?? []).map(({ name, mtimeMs }) => ({ name, mtimeMs })),
    entrypoint: (path) => {
      for (const [dir, list] of Object.entries(transcripts)) {
        const t = list.find((x) => join(dir, x.name) === path)
        if (t) return t.entrypoint ?? 'cli'
      }
      return null
    }
  }
}

const CB = '/Users/me/.claudebar/accounts/claude/abc'
const PROFILE = '/Users/me/Library/Application Support/orca/claude-profiles/p1/home'

test('the live login comes from the profile of the requested Claude pane', async () => {
  const sys = system([
    ps(10, 'claude', { ORCA_TERMINAL_HANDLE: T1, CLAUDE_CONFIG_DIR: PROFILE }),
    ps(11, 'claude', { ORCA_TERMINAL_HANDLE: 'term_other' })
  ], {})
  let emailAddress = 'First@example.test'
  const read = (path: string) => {
    if (path === '/Users/me/.claude.json') return JSON.stringify({ oauthAccount: { emailAddress: 'default@example.test', organizationUuid: 'org-default' } })
    assert.equal(path, join(PROFILE, '.claude.json'))
    return JSON.stringify({ oauthAccount: { emailAddress, organizationUuid: 'org-p1' } })
  }
  assert.equal(await readClaudeLogin(T1, read, sys), 'first@example.test')
  assert.deepEqual(await readClaudeLoginInfo(T1, read, sys), { email: 'first@example.test', organizationUuid: 'org-p1' })
  emailAddress = 'Second@example.test'
  assert.equal(await readClaudeLogin(T1, read, sys), 'second@example.test')
  assert.equal(await readClaudeLogin('term_other', read, sys), 'default@example.test')
  assert.deepEqual(await readClaudeLoginInfo('term_other', read, sys), { email: 'default@example.test', organizationUuid: 'org-default' })
  assert.equal(await readClaudeLogin('term_gone', read, sys), undefined)
})

test('the Claude Code transcript folder of a working folder', () => {
  assert.equal(projectDirName('/Volumes/AI4TB/githubs/PehoejiFont'), '-Volumes-AI4TB-githubs-PehoejiFont')
  assert.equal(projectDirName('/a/b.c_d e'), '-a-b-c-d-e')
})

test('a ps environment value keeps its spaces and stops at the next variable', () => {
  const line = ps(1, 'claude --x', { CLAUDE_CONFIG_DIR: PROFILE, ORCA_TERMINAL_HANDLE: T1, TMPDIR: '/tmp' })
  assert.equal(envValue(line, 'CLAUDE_CONFIG_DIR'), PROFILE)
  assert.equal(envValue(line, 'ORCA_TERMINAL_HANDLE'), T1)
  assert.equal(envValue(line, 'TMPDIR'), '/tmp')
  assert.equal(envValue(line, 'MISSING'), undefined)
})

test('Claude Code counts, native or npm; Claude Desktop, ClaudeBar and helpers do not', () => {
  assert.ok(isClaudeCommand('claude --plugin-dir /x'))
  assert.ok(isClaudeCommand('/Users/me/.local/bin/claude'))
  assert.ok(isClaudeCommand('/Users/me/.local/share/claude/versions/2.1.332 --resume x'))
  assert.ok(isClaudeCommand('node /opt/homebrew/bin/claude --resume x'))
  assert.ok(isClaudeCommand('/usr/local/bin/node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js'))
  assert.ok(isClaudeCommand('bun /Users/me/.bun/bin/claude'))
  assert.ok(!isClaudeCommand('/Applications/ClaudeBar.app/Contents/MacOS/ClaudeBar'))
  assert.ok(!isClaudeCommand('/Applications/Claude.app/Contents/MacOS/Claude'))
  assert.ok(!isClaudeCommand('node /x/claude-statusline.js'))
  assert.ok(!isClaudeCommand('node /x/server.js'))
})

test('ps lines: start time, config dir, children, handle', () => {
  const all = claudeProcesses([
    ps(10, 'claude', { ORCA_TERMINAL_HANDLE: T1 }),
    ps(11, 'claude -p x', { CLAUDE_CONFIG_DIR: CB + '/', CLAUDECODE: '1' }, 'Mon Dec  1 09:05:03 2026'),
    ps(12, '/bin/zsh', { ORCA_TERMINAL_HANDLE: T1 }),
    'garbage'
  ].join('\n'), '/Users/me')
  assert.deepEqual(all, [
    { pid: 10, startedMs: START, configDir: '/Users/me/.claude', child: false, handle: T1 },
    { pid: 11, startedMs: Date.parse('Mon Dec 1 09:05:03 2026'), configDir: CB, child: true }
  ])
})

test('the process: its config dir, its folder and the newest transcript there', async () => {
  const dir = join(CB, 'projects', '-work-font')
  const sys = system(
    [
      ps(10, 'claude --plugin-dir /x', { CLAUDE_CONFIG_DIR: CB, ORCA_TERMINAL_HANDLE: T1 }),
      ps(12, 'claude', { CLAUDE_CONFIG_DIR: PROFILE, ORCA_TERMINAL_HANDLE: 'term_other' }),
      ps(13, '/Applications/ClaudeBar.app/Contents/MacOS/ClaudeBar', { ORCA_TERMINAL_HANDLE: T1 })
    ],
    { 10: '/work/font', 12: '/work/font' },
    { [dir]: [{ name: `${OTHER}.jsonl`, mtimeMs: START + 1 }, { name: `${ID}.jsonl`, mtimeMs: LATER }, { name: 'notes.txt', mtimeMs: LATER + 9 }] }
  )
  assert.deepEqual(await findSessionByProcess(T1, sys), { sessionId: ID, cwd: '/work/font', configDir: CB, source: 'process' })
})

test('the process: Claude’s own login when no config dir is set', async () => {
  const sys = system([ps(10, 'claude', { ORCA_TERMINAL_HANDLE: T1 })], { 10: '/w' },
    { '/Users/me/.claude/projects/-w': [{ name: `${ID}.jsonl`, mtimeMs: LATER }] })
  assert.equal((await findSessionByProcess(T1, sys))?.configDir, '/Users/me/.claude')
})

test('the process: a `claude -p` transcript is not the session, nor one older than the process', async () => {
  const dir = join(PROFILE, 'projects', '-w')
  const lines = [ps(10, 'claude', { CLAUDE_CONFIG_DIR: PROFILE, ORCA_TERMINAL_HANDLE: T1 })]
  // A `claude -p` the session ran (and that has exited) wrote the newest transcript.
  const ran = system(lines, { 10: '/w' }, { [dir]: [
    { name: `${ID}.jsonl`, mtimeMs: LATER },
    { name: `${OTHER}.jsonl`, mtimeMs: LATER + 5, entrypoint: 'sdk-cli' }
  ] })
  assert.equal((await findSessionByProcess(T1, ran))?.sessionId, ID)
  // Only transcripts older than the process: the session has written nothing yet.
  const old = system(lines, { 10: '/w' }, { [dir]: [{ name: `${ID}.jsonl`, mtimeMs: START - 60_000 }] })
  assert.equal(await findSessionByProcess(T1, old), null)
})

test('the process: nothing when it is not certain which transcript is the pane’s', async () => {
  const dir = join(PROFILE, 'projects', '-w')
  const files = { [dir]: [{ name: `${ID}.jsonl`, mtimeMs: LATER }] }
  const me = ps(10, 'claude', { CLAUDE_CONFIG_DIR: PROFILE, ORCA_TERMINAL_HANDLE: T1 })
  // Another pane's claude on the same account in the same folder: the newest could be its.
  const shared = system([me, ps(12, 'claude', { CLAUDE_CONFIG_DIR: PROFILE + '/', ORCA_TERMINAL_HANDLE: 'term_x' })], { 10: '/w', 12: '/w' }, files)
  assert.equal(await findSessionByProcess(T1, shared), null)
  // A claude this session started (it carries the pane's handle and CLAUDECODE=1) runs there too.
  const child = system([me, ps(11, 'claude -p hi', { CLAUDE_CONFIG_DIR: PROFILE, ORCA_TERMINAL_HANDLE: T1, CLAUDECODE: '1' })], { 10: '/w', 11: '/w' }, files)
  assert.equal(await findSessionByProcess(T1, child), null)
  // The same folder on another account is fine; the folders are read side by side.
  const apart = system([me, ps(12, 'claude', { CLAUDE_CONFIG_DIR: CB, ORCA_TERMINAL_HANDLE: 'term_x' }), ps(14, 'claude', { CLAUDE_CONFIG_DIR: PROFILE })], { 10: '/w', 12: '/w', 14: '/v' }, files)
  assert.equal((await findSessionByProcess(T1, apart))?.sessionId, ID)
  assert.deepEqual(apart.cwdCalls.sort(), [10, 14])
  // Two of the pane's own, no folder, no transcript, a name that is no session id, a bad handle.
  const two = system([ps(10, 'claude', { ORCA_TERMINAL_HANDLE: T1 }), ps(11, 'claude', { ORCA_TERMINAL_HANDLE: T1 })], { 10: '/w', 11: '/v' })
  assert.equal(await findSessionByProcess(T1, two), null)
  assert.equal(await findSessionByProcess(T1, system([ps(10, 'claude', { ORCA_TERMINAL_HANDLE: T1 })], {})), null)
  assert.equal(await findSessionByProcess(T1, system([ps(10, 'claude', { ORCA_TERMINAL_HANDLE: T1 })], { 10: '/w' })), null)
  const odd = system([ps(10, 'claude', { ORCA_TERMINAL_HANDLE: T1 })], { 10: '/w' },
    { '/Users/me/.claude/projects/-w': [{ name: 'x; rm -rf ~.jsonl', mtimeMs: LATER }] })
  assert.equal(await findSessionByProcess(T1, odd), null)
  assert.equal(await findSessionByProcess('../x', shared), null)
})

test('a session file: version 1 and a real session id only', () => {
  assert.deepEqual(parseSessionFile(`1\t100\t${ID}\t/w\t${PROFILE}/\n`), { sessionId: ID, cwd: '/w', configDir: PROFILE, source: 'statusline', writtenMs: 100_000 })
  assert.deepEqual(parseSessionFile(`1\t100\t${ID}\t-\t-\n`), { sessionId: ID, source: 'statusline', writtenMs: 100_000 })
  // The model the session runs is a sixth field, lower case; a file from before it was written
  // has five, and anything that is no model id reads as none.
  assert.equal(parseSessionFile(`1\t100\t${ID}\t/w\t${PROFILE}\tclaude-Fable-5-2\n`)?.model, 'claude-fable-5-2')
  assert.equal(parseSessionFile(`1\t100\t${ID}\t/w\t${PROFILE}\t-\n`)?.model, undefined)
  assert.equal(parseSessionFile(`1\t100\t${ID}\t/w\t${PROFILE}\t$(rm -rf ~)\n`)?.model, undefined)
  assert.equal(parseSessionFile(`1\t100\t${ID}\t/w\t${PROFILE}\t${'a'.repeat(81)}\n`)?.model, undefined)
  assert.equal(parseSessionFile(`2\t100\t${ID}\t/w\t-\n`), null)
  assert.equal(parseSessionFile('1\t100\t$(rm -rf ~)\t/w\t-\n'), null)
  assert.equal(parseSessionFile(''), null)
  assert.equal(parseSessionFile(null), null)
})

test('the status line’s file wins when the pane’s claude wrote it', async () => {
  const reads: string[] = []
  const dir = join(PROFILE, 'projects', '-w')
  const sys = system([ps(10, 'claude', { CLAUDE_CONFIG_DIR: PROFILE, ORCA_TERMINAL_HANDLE: T1 })], { 10: '/w' },
    { [dir]: [{ name: `${OTHER}.jsonl`, mtimeMs: LATER }] })
  const file = (writtenMs: number, configDir = PROFILE) => `1\t${Math.floor(writtenMs / 1000)}\t${ID}\t/w\t${configDir}\n`
  const found = await findClaudeSession(T1, (name) => { reads.push(name); return file(LATER) }, sys)
  assert.deepEqual(reads, [`sessions/${T1}.tsv`])
  assert.deepEqual(found, { sessionId: ID, cwd: '/w', configDir: PROFILE, source: 'statusline' })
  // Left by an earlier Claude in this terminal (before this process started), or written on
  // another config dir: the process decides.
  assert.deepEqual(await findClaudeSession(T1, () => file(START - 60_000), sys), { sessionId: OTHER, cwd: '/w', configDir: PROFILE, source: 'process' })
  assert.equal((await findClaudeSession(T1, () => file(LATER, CB), sys))?.source, 'process')
  // No process to check the file against: the file. Neither: nothing.
  const none = system([], {})
  assert.equal((await findClaudeSession(T1, () => file(LATER), none))?.source, 'statusline')
  const broken: ProcessSystem = { ...none, processes: async () => { throw new Error('no ps') } }
  assert.equal((await findClaudeSession(T1, () => file(START - 60_000), broken))?.source, 'statusline')
  assert.equal(await findClaudeSession(T1, () => null, broken), null)
})

test('the resume command quotes a folder only when it must', () => {
  assert.equal(resumeCommand({ sessionId: ID, cwd: '/work/font', source: 'process' }), `cd /work/font && claude --resume ${ID}`)
  assert.equal(resumeCommand({ sessionId: ID, cwd: "/a b/it's", source: 'process' }), `cd '/a b/it'\\''s' && claude --resume ${ID}`)
  assert.equal(resumeCommand({ sessionId: ID, source: 'statusline' }), `claude --resume ${ID}`)
  assert.equal(
    resumeCommand({ sessionId: ID, cwd: '/work/font', source: 'process' }, '/Users/me/Library/Application Support/orca/claude-profiles/a/home/'),
    `cd /work/font && CLAUDE_CONFIG_DIR='/Users/me/Library/Application Support/orca/claude-profiles/a/home' command claude --resume ${ID}`
  )
})

test('the transcript copy on the active account: made, brought up to date, never replaced once it went on alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'oah-share-'))
  try {
    const from = join(root, 'cb'), to = join(root, 'profile')
    const folder = projectDirName('/work/font')
    const original = join(from, 'projects', folder, `${ID}.jsonl`)
    const copy = join(to, 'projects', folder, `${ID}.jsonl`)
    mkdirSync(join(from, 'projects', folder), { recursive: true })
    writeFileSync(original, 'turn 1\n')
    const found = { sessionId: ID, cwd: '/work/font', configDir: from, source: 'process' as const }
    assert.equal(shareTranscript(found, to), true)
    assert.equal(readFileSync(copy, 'utf8'), 'turn 1\n')
    // The session went on where it was, and hit a limit again: the copy follows.
    writeFileSync(original, 'turn 1\nturn 2\n')
    assert.equal(shareTranscript(found, to), true)
    assert.equal(readFileSync(copy, 'utf8'), 'turn 1\nturn 2\n')
    assert.equal(shareTranscript(found, to), true)
    // Resumed on the active account and continued there, while the original went on too.
    writeFileSync(copy, 'turn 1\nturn 2\nnew account\n')
    writeFileSync(original, 'turn 1\nturn 2\nturn 3\n')
    assert.equal(shareTranscript(found, to), false)
    assert.equal(readFileSync(copy, 'utf8'), 'turn 1\nturn 2\nnew account\n')
    // Same account: nothing to copy. No transcript, no folder or no target: not ready.
    assert.equal(shareTranscript(found, from + '/'), true)
    assert.equal(shareTranscript({ ...found, sessionId: OTHER }, to), false)
    assert.equal(shareTranscript({ sessionId: ID, configDir: from, source: 'process' }, to), false)
    assert.equal(shareTranscript(found, undefined), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a slow lookup gives way after its time', async () => {
  assert.equal(await within(new Promise<string>(() => {}), 5, 'late'), 'late')
  assert.equal(await within(Promise.resolve('now'), 1000, 'late'), 'now')
})

/** A PATH with the basics but no jq, so the wrapper reads the payload with sed. */
function noJqPath(home: string): string {
  const bin = join(home, 'bin-no-jq')
  if (!existsSync(bin)) {
    mkdirSync(bin)
    for (const tool of ['sed', 'tr', 'date', 'cat', 'mkdir', 'mv', 'cksum', 'cut']) {
      const found = ['/usr/bin', '/bin'].map((d) => join(d, tool)).find((p) => existsSync(p))
      if (found) symlinkSync(found, join(bin, tool))
    }
  }
  return bin
}

test('the status line leaves the pane’s session for its Orca terminal, and only a safe one', () => {
  const home = mkdtempSync(join(tmpdir(), 'oah-sl-'))
  try {
    const script = join(home, 'sl.sh')
    writeFileSync(script, SCRIPT)
    const payload = JSON.stringify({ session_id: ID, cwd: '/w/sub', workspace: { project_dir: '/w', current_dir: '/w/sub' }, model: { display_name: 'Opus' } })
    const run = (env: Record<string, string>, input = payload) =>
      execFileSync('/bin/sh', [script], { input, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...env } })
    const sessions = join(home, '.orca/account-rotator/live/sessions')
    const file = join(sessions, `${T1}.tsv`)
    run({ ORCA_TERMINAL_HANDLE: T1, CLAUDE_CONFIG_DIR: PROFILE })
    const first = parseSessionFile(readFileSync(file, 'utf8'))
    assert.deepEqual({ ...first, writtenMs: 0 }, { sessionId: ID, cwd: '/w', configDir: PROFILE, source: 'statusline', writtenMs: 0 })
    assert.ok(Math.abs(first!.writtenMs - Date.now()) < 5_000)
    // Unchanged and older than a minute: written again, so the time says the session still runs.
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^1\t\d+/, '1\t1000'))
    run({ ORCA_TERMINAL_HANDLE: T1, CLAUDE_CONFIG_DIR: PROFILE })
    assert.ok(parseSessionFile(readFileSync(file, 'utf8'))!.writtenMs > 1_000_000)
    // The model the session runs goes with it, by its id, in both ways of reading the payload
    // (with jq, and with sed where jq is missing); none named is none. A change of model
    // (/model) is written at once, although nothing else changed.
    const withModel = (id: string) => payload.replace('"model":{', `"model":{"id":"${id}",`)
    for (const path of [process.env.PATH ?? '/usr/bin:/bin', noJqPath(home)]) {
      run({ ORCA_TERMINAL_HANDLE: T1, CLAUDE_CONFIG_DIR: PROFILE, PATH: path }, withModel('claude-fable-5-2'))
      assert.equal(parseSessionFile(readFileSync(file, 'utf8'))?.model, 'claude-fable-5-2', path)
      assert.equal(readFileSync(file, 'utf8').trim().split('\t').length, 6)
      run({ ORCA_TERMINAL_HANDLE: T1, CLAUDE_CONFIG_DIR: PROFILE, PATH: path }, withModel('claude-opus-5-5[1m]'))
      assert.equal(parseSessionFile(readFileSync(file, 'utf8'))?.model, 'claude-opus-5-51m', path)
      run({ ORCA_TERMINAL_HANDLE: T1, CLAUDE_CONFIG_DIR: PROFILE, PATH: path }, withModel('$(touch pwned) x'))
      assert.equal(parseSessionFile(readFileSync(file, 'utf8'))?.model, 'touchpwnedx', path)
      run({ ORCA_TERMINAL_HANDLE: T1, CLAUDE_CONFIG_DIR: PROFILE, PATH: path })
      assert.equal(parseSessionFile(readFileSync(file, 'utf8'))?.model, undefined, path)
      assert.deepEqual({ ...parseSessionFile(readFileSync(file, 'utf8')), writtenMs: 0 }, { sessionId: ID, cwd: '/w', configDir: PROFILE, source: 'statusline', writtenMs: 0 }, path)
    }
    // /clear starts a new session in the same pane: the file follows.
    run({ ORCA_TERMINAL_HANDLE: T1, CLAUDE_CONFIG_DIR: PROFILE }, payload.replace(ID, OTHER))
    assert.equal(parseSessionFile(readFileSync(file, 'utf8'))?.sessionId, OTHER)
    // The plugin's names only: a handle that could leave the folder, a bare prefix, one too long;
    // and a session id that is not one.
    run({ ORCA_TERMINAL_HANDLE: 'term_../../x' })
    run({ ORCA_TERMINAL_HANDLE: 'term_' })
    run({ ORCA_TERMINAL_HANDLE: `term_${'a'.repeat(81)}` })
    run({ ORCA_TERMINAL_HANDLE: 'term_y' }, JSON.stringify({ session_id: '$(touch pwned)', cwd: '/w' }))
    run({ ORCA_TERMINAL_HANDLE: `term_a_${'b'.repeat(78)}` })
    assert.deepEqual(execFileSync('ls', [sessions], { encoding: 'utf8' }).trim().split('\n').sort(), [`term_a_${'b'.repeat(78)}.tsv`, `${T1}.tsv`].sort())
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
