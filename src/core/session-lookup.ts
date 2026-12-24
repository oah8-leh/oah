// Which Claude conversation runs in a terminal, when Orca does not say. Orca's agent row has no
// session id for a pane whose Claude never reported to Orca (live: a pane started with a launcher's
// config dir, such as ClaudeBar's, has none of Orca's hooks), and without one a session can be
// neither resumed nor named. Two ways find it without Orca:
//
// 1. The console status line. Claude Code gives its status line command `session_id` and its
//    folders, and the command runs in the pane's environment, where Orca has put
//    `ORCA_TERMINAL_HANDLE`. The wrapper leaves both in `live/sessions/<handle>.tsv`, and writes
//    it again at least once a minute while the session runs.
// 2. The process. A pane whose status line does not run the wrapper has no fresh file: its `claude`
//    process still carries `ORCA_TERMINAL_HANDLE` and `CLAUDE_CONFIG_DIR` in its environment, its
//    working folder names the transcript folder (`<config dir>/projects/<folder with every other
//    character than a letter or digit as ->`), and the newest interactive transcript written
//    since the process started is the session.
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type FoundSession = {
  sessionId: string
  /** The folder Claude runs in, where `claude --resume` finds the session. */
  cwd?: string
  /** The Claude config dir the session runs on (its transcripts are under it). */
  configDir?: string
  /** The id of the model the session runs (`claude-fable-5-2`), lower case, when the status
   *  line's file gives it: which model's own weekly limit counts for this session. */
  model?: string
  source: 'statusline' | 'process'
}

/** What `claudeResume` prepared: the session, and whether its transcript is now in the account new
 *  sessions start on (copied there, or already there and current), so a plain `claude --resume`
 *  finds all of it. */
export type ResumeHint = FoundSession & { ready: boolean; command: string }

/** Claude session ids are UUIDs; anything else is not taken, as it goes into a shell command. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Orca terminal handles (`term_<uuid>`): the only names a session file may have. The wrapper
 *  takes the same characters and length. */
export const TERMINAL_HANDLE = /^term_[A-Za-z0-9_-]{1,80}$/
/** A model id as the wrapper writes it: letters, digits and `. _ : -`, at most 80. */
const MODEL_ID = /^[A-Za-z0-9._:-]{1,80}$/
/** Folder under the live folder where the wrapper leaves each pane's session. */
export const SESSIONS_DIR = 'sessions'
export const sessionFileName = (handle: string) => `${SESSIONS_DIR}/${handle}.tsv`
/** A session file is taken only when written at most this long before the pane's process started
 *  (clocks and second rounding). */
const START_SLACK_MS = 2_000

/** Claude Code's transcript folder name for a working folder. */
export const projectDirName = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-')

type SessionFile = FoundSession & { writtenMs: number }

/** A session file the wrapper wrote: `1 <tab> written (epoch s) <tab> session id <tab> project
 *  folder <tab> config dir <tab> model id`. A file from before the model was written has five
 *  fields, and reads as no model known. */
export function parseSessionFile(text: string | null): SessionFile | null {
  const line = text?.split('\n')[0]
  if (!line) return null
  const [version, written, sessionId, cwd, configDir, model] = line.split('\t')
  if (version !== '1' || !sessionId || !SESSION_ID.test(sessionId)) return null
  const found: SessionFile = { sessionId, source: 'statusline', writtenMs: /^\d+$/.test(written ?? '') ? Number(written) * 1000 : 0 }
  if (cwd && cwd !== '-' && cwd.startsWith('/')) found.cwd = cwd
  if (configDir && configDir !== '-' && configDir.startsWith('/')) found.configDir = configDir.replace(/\/+$/, '')
  if (model && model !== '-' && MODEL_ID.test(model)) found.model = model.toLowerCase()
  return found
}

/** One variable from `ps eww` output: what follows `NAME=` up to the next ` OTHER=`. Values with
 *  spaces (`…/Application Support/…`) are kept whole; a value that holds ` X=` would be cut. */
export function envValue(line: string, name: string): string | undefined {
  const m = line.match(new RegExp(`(?:^| )${name}=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)`))
  return m ? m[1] : undefined
}

const lastPart = (path: string) => path.split('/').pop() ?? ''

/** Whether a `ps` command line is Claude Code: the `claude` program (`claude`, `/…/bin/claude`, its
 *  versioned binary), or Node or Bun running the npm package's `claude` / `cli.js`. Not Claude
 *  Desktop, ClaudeBar or a helper. */
export function isClaudeCommand(line: string): boolean {
  const [program = '', ...rest] = line.trimStart().split(/\s+/)
  if (lastPart(program) === 'claude' || /\/claude\/versions\/[^/ ]+$/.test(program)) return true
  if (!['node', 'bun'].includes(lastPart(program))) return false
  const script = rest.find((a) => !a.startsWith('-')) ?? ''
  return lastPart(script) === 'claude' || /\/@anthropic-ai\/claude-code\/cli\.m?js$/.test(script)
}

export type ProcessSystem = {
  /** `ps eww -Ax -o pid=,lstart=,command=`: every process, its start time, then its arguments and
   *  environment. */
  processes(): Promise<string>
  /** The working folder of a process, or null. */
  cwdOf(pid: number): Promise<string | null>
  /** The `.jsonl` files of a folder with their modification times; none when it is missing. */
  transcripts(dir: string): { name: string; mtimeMs: number }[]
  /** The `entrypoint` a transcript's first entries name (`cli`, `sdk-cli` for `claude -p`, …), or
   *  null when they name none. */
  entrypoint(path: string): string | null
  home: string
}

export type ClaudeProcess = { pid: number; startedMs: number; configDir: string; child: boolean; handle?: string }

const LSTART = /^\s*(\d+)\s+(\w{3} \w{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})\s+(.*)$/

/** The Claude Code processes in `ps` output. */
export function claudeProcesses(output: string, home: string): ClaudeProcess[] {
  const all: ClaudeProcess[] = []
  for (const raw of output.split('\n')) {
    const m = raw.match(LSTART)
    if (!m || !isClaudeCommand(m[3]!)) continue
    const line = m[3]!
    const startedMs = Date.parse(m[2]!.replace(/ +/g, ' '))
    if (!Number.isFinite(startedMs)) continue
    const p: ClaudeProcess = {
      pid: Number(m[1]),
      startedMs,
      configDir: (envValue(line, 'CLAUDE_CONFIG_DIR') || join(home, '.claude')).replace(/\/+$/, ''),
      // Processes Claude itself started (a subagent, `claude -p` from a hook or its Bash tool)
      // inherit the pane's variables and carry CLAUDECODE=1; the pane's own `claude` does not.
      child: envValue(line, 'CLAUDECODE') === '1'
    }
    const handle = envValue(line, 'ORCA_TERMINAL_HANDLE')
    if (handle) p.handle = handle
    all.push(p)
  }
  return all
}

/** The pane's own `claude`: exactly one, or none. */
function paneProcess(all: readonly ClaudeProcess[], terminalId: string): ClaudeProcess | null {
  const mine = all.filter((p) => !p.child && p.handle === terminalId)
  return mine.length === 1 ? mine[0]! : null
}

export type ClaudeLogin = { email: string; organizationUuid?: string }

/** The login metadata (email + optional organizationUuid) for this pane's running Claude process.
 *  No token or credential file is needed. Re-read on each check because /login can replace it
 *  without replacing the pane. */
export async function readClaudeLoginInfo(
  terminalId: string,
  read: (path: string) => string | null,
  sys: ProcessSystem = nodeProcessSystem()
): Promise<ClaudeLogin | undefined> {
  if (!TERMINAL_HANDLE.test(terminalId)) return undefined
  const all = await sys.processes()
  const pane = paneProcess(claudeProcesses(all, sys.home), terminalId)
  if (!pane) return undefined
  const path = pane.configDir === join(sys.home, '.claude') ? join(sys.home, '.claude.json') : join(pane.configDir, '.claude.json')
  try {
    const oauth = JSON.parse(read(path) ?? 'null')?.oauthAccount
    const email = typeof oauth?.emailAddress === 'string' && oauth.emailAddress.trim() ? oauth.emailAddress.trim().toLowerCase() : undefined
    if (!email) return undefined
    const org = typeof oauth?.organizationUuid === 'string' && oauth.organizationUuid.trim() ? oauth.organizationUuid.trim() : undefined
    return org ? { email, organizationUuid: org } : { email }
  } catch {
    return undefined
  }
}

/** The login email for this pane's running Claude process. */
export async function readClaudeLogin(
  terminalId: string,
  read: (path: string) => string | null,
  sys: ProcessSystem = nodeProcessSystem()
): Promise<string | undefined> {
  return (await readClaudeLoginInfo(terminalId, read, sys))?.email
}

/** The session of the pane's `claude` process: the newest transcript in its folder written since
 *  it started, leaving out `claude -p` runs. null when another `claude` (another pane's, or one
 *  this session started) on the same config dir runs in the same folder: their transcripts share
 *  one folder, and the newest could be the other one's. */
export async function sessionOfProcess(me: ClaudeProcess, all: readonly ClaudeProcess[], sys: ProcessSystem): Promise<FoundSession | null> {
  const others = all.filter((p) => p.pid !== me.pid && p.configDir === me.configDir)
  const [cwd, ...otherCwds] = await Promise.all([sys.cwdOf(me.pid), ...others.map((p) => sys.cwdOf(p.pid))])
  if (!cwd || otherCwds.includes(cwd)) return null
  const dir = join(me.configDir, 'projects', projectDirName(cwd))
  const recent = sys.transcripts(dir)
    .filter((t) => t.name.endsWith('.jsonl') && t.mtimeMs >= me.startedMs - START_SLACK_MS)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const t of recent) {
    if (sys.entrypoint(join(dir, t.name)) === 'sdk-cli') continue
    const sessionId = t.name.slice(0, -'.jsonl'.length)
    if (SESSION_ID.test(sessionId)) return { sessionId, cwd, configDir: me.configDir, source: 'process' }
  }
  return null
}

/** As `findClaudeSession`, by the process only. */
export async function findSessionByProcess(terminalId: string, sys: ProcessSystem): Promise<FoundSession | null> {
  if (!TERMINAL_HANDLE.test(terminalId)) return null
  const all = claudeProcesses(await sys.processes(), sys.home)
  const me = paneProcess(all, terminalId)
  return me ? sessionOfProcess(me, all, sys) : null
}

function run(file: string, args: string[], timeout = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout))
  })
}

/** The first `"entrypoint":"…"` in the first 64 KiB of a file. */
function readEntrypoint(path: string): string | null {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buffer = new Uint8Array(64 * 1024)
    const n = readSync(fd, buffer, 0, buffer.length, 0)
    const text = new TextDecoder().decode(buffer.subarray(0, n))
    return text.match(/"entrypoint":"([A-Za-z0-9_-]+)"/)?.[1] ?? null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function nodeProcessSystem(): ProcessSystem {
  return {
    home: homedir(),
    // LC_ALL=C keeps `lstart` in English, which Date.parse reads.
    processes: () => run('/usr/bin/env', ['LC_ALL=C', 'ps', 'eww', '-Ax', '-o', 'pid=,lstart=,command=']),
    async cwdOf(pid) {
      if (process.platform === 'linux') {
        try {
          return readlinkSync(`/proc/${pid}/cwd`)
        } catch {
          return null
        }
      }
      const out = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], 3_000).catch(() => '')
      const line = out.split('\n').find((l) => l.startsWith('n/'))
      return line ? line.slice(1) : null
    },
    transcripts(dir) {
      try {
        return readdirSync(dir).filter((n) => n.endsWith('.jsonl')).map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
      } catch {
        return []
      }
    },
    entrypoint: readEntrypoint
  }
}

/** The session in a terminal. The wrapper's file comes first (Claude itself named the session)
 *  when the pane's `claude` wrote it: on the same config dir, and not before that process
 *  started (a file an earlier Claude in this terminal left is not this session's). Else the
 *  process. */
export async function findClaudeSession(
  terminalId: string,
  readSessionFile: (fileName: string) => string | null,
  sys: ProcessSystem = nodeProcessSystem()
): Promise<FoundSession | null> {
  if (!TERMINAL_HANDLE.test(terminalId)) return null
  const file = parseSessionFile(readSessionFile(sessionFileName(terminalId)))
  const all = await sys.processes().then((out) => claudeProcesses(out, sys.home), () => null)
  const me = all ? paneProcess(all, terminalId) : null
  const strip = ({ writtenMs: _, ...found }: SessionFile): FoundSession => found
  // Without a process to check it against (ps unavailable, or a `claude` it does not recognise),
  // the file is all there is: the limit on screen says a session runs there.
  if (file && !me) return strip(file)
  if (file && me && file.writtenMs >= me.startedMs - START_SLACK_MS && (!file.configDir || file.configDir === me.configDir)) {
    return strip(file)
  }
  return me && all ? sessionOfProcess(me, all, sys).catch(() => null) : null
}

/** Puts a session's transcript where the account new sessions start on finds it, and returns
 *  whether `claude --resume <id>` on that account will find all of it. A copy made at an earlier
 *  limit is brought up to date when the original has only grown since (the copy is where the
 *  original began); a copy that went on by itself (resumed there and continued) is never
 *  replaced, and the session is then not ready: one of the two would lose turns. `targetDir`:
 *  that account's Claude config dir. */
export function shareTranscript(found: FoundSession, targetDir: string | undefined): boolean {
  if (!found.cwd || !targetDir) return false
  const source = (found.configDir ?? join(homedir(), '.claude')).replace(/\/+$/, '')
  const target = targetDir.replace(/\/+$/, '')
  if (source === target) return true
  const name = `${found.sessionId}.jsonl`
  const folder = projectDirName(found.cwd)
  const from = join(source, 'projects', folder, name)
  const toDir = join(target, 'projects', folder)
  const to = join(toDir, name)
  try {
    if (!existsSync(from) || lstatSync(from).isSymbolicLink()) return existsSync(to)
    const original = readFileSync(from, 'utf8')
    if (existsSync(to)) {
      if (lstatSync(to).isSymbolicLink()) return false
      const copy = readFileSync(to, 'utf8')
      if (copy === original) return true
      if (!original.startsWith(copy)) return false
    }
    mkdirSync(toDir, { recursive: true, mode: 0o700 })
    const tmp = `${to}.oah-${process.pid}-${randomBytes(6).toString('hex')}`
    try {
      writeFileSync(tmp, original, { mode: 0o600, flag: 'wx' })
      renameSync(tmp, to)
    } catch (err) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        // Ignore cleanup failure.
      }
      throw err
    }
    return true
  } catch {
    return false
  }
}

/** One shell word that is `text` exactly. */
const shellWord = (text: string) => (/^[A-Za-z0-9_./-]+$/.test(text) ? text : `'${text.split("'").join("'\\''")}'`)

/** The command that resumes the session in a new tab: `cd <folder> && claude --resume <id>`.
 *  With `targetDir` (the config dir of the account new sessions start on) the command names it,
 *  and `command` skips a shell function named `claude`: a launcher's (live: ClaudeBar's) sets its
 *  own `CLAUDE_CONFIG_DIR`, where the session is not, and Claude says "No conversation found". */
export function resumeCommand(found: FoundSession, targetDir?: string): string {
  const dir = targetDir?.replace(/\/+$/, '')
  const claude = dir ? `CLAUDE_CONFIG_DIR=${shellWord(dir)} command claude` : 'claude'
  return `${found.cwd ? `cd ${shellWord(found.cwd)} && ` : ''}${claude} --resume ${found.sessionId}`
}

/** `promise`, or `fallback` once `ms` have passed. */
export function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms) })
  ]).finally(() => clearTimeout(timer))
}
