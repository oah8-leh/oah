// What else runs in a pane besides its agent. A hand-off closes the old pane (`closePane`), and
// closing a terminal ends every process in it: a dev server, a build or a watcher the user started
// in that tab would stop with the session. Orca does not say what runs in a pane, but it puts
// `ORCA_TERMINAL_HANDLE` (the terminal id, `term_…`) into the environment of everything started
// there, and `ps eww` shows each process's environment after its arguments. So the processes of a
// pane are the ones carrying its handle, and the jobs among them are what is left once the shell,
// the agent and the agent's own helpers are set aside.
import { execFile } from 'node:child_process'
import { envValue, isClaudeCommand, TERMINAL_HANDLE, within } from './session-lookup.ts'

/** One process from `ps eww -Ax -o pid=,ppid=,lstart=,command=`. `command` is its arguments, then
 *  its environment (`NAME=value …`); `handle` is the pane it was started in, when it says. */
export type PaneProcess = { pid: number; ppid: number; startedMs: number; command: string; handle?: string }

/** A job in a pane, as the panel and the notification name it. */
export type PaneJob = { pid: number; command: string }

/** Processes younger than this are not jobs: Claude's status line command, a git call, a hook and
 *  other short helpers come and go within a second or two. */
export const JOB_MIN_AGE_MS = 5_000
/** A job's name is cut to this length. */
export const JOB_NAME_MAX = 60

const LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})\s+(.*)$/

/** Every process in `ps eww -Ax -o pid=,ppid=,lstart=,command=` output. */
export function parseProcesses(output: string): PaneProcess[] {
  const all: PaneProcess[] = []
  for (const raw of output.split('\n')) {
    const m = raw.match(LINE)
    if (!m) continue
    const startedMs = Date.parse(m[3]!.replace(/ +/g, ' '))
    if (!Number.isFinite(startedMs)) continue
    const command = m[4]!
    const p: PaneProcess = { pid: Number(m[1]), ppid: Number(m[2]), startedMs, command }
    const handle = envValue(command, 'ORCA_TERMINAL_HANDLE')
    if (handle) p.handle = handle
    all.push(p)
  }
  return all
}

/** A `NAME=value` word: where `ps eww` starts the environment after the arguments. */
const ENV_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/

/** The arguments of a `ps eww` command line, without the environment after them. (An argument
 *  that itself looks like `NAME=value`, as in `env FOO=1 make`, ends them early: the name is
 *  then shorter, never wrong about which program runs.) */
function argsOf(command: string): string[] {
  const words = command.trim().split(/\s+/)
  const end = words.findIndex((w, i) => i > 0 && ENV_WORD.test(w))
  return end < 0 ? words : words.slice(0, end)
}

const base = (path: string) => path.split('/').pop() ?? ''
/** A script's name without its extension (`codex.js` is Codex). */
const scriptName = (path: string) => base(path).replace(/\.(m|c)?js$/, '')

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash'])
const AGENTS = new Set(['codex', 'agy', 'antigravity'])

/** The pane's interactive shell: a shell program (`zsh`, or the login form `-zsh`) with no script
 *  to run, only flags. `bash build.sh` or `sh -c "npm run dev"` runs something, so it is a job. */
export function isInteractiveShell(command: string): boolean {
  const [program = '', ...rest] = argsOf(command)
  if (!SHELLS.has(base(program).replace(/^-/, ''))) return false
  return rest.every((a) => a.startsWith('-'))
}

/** An agent: Claude Code (`isClaudeCommand`), or Codex or Antigravity by the
 *  name of the program or of the script a runtime runs (`node …/codex.js`). */
export function isAgentCommand(command: string): boolean {
  if (isClaudeCommand(command)) return true
  const [program = '', ...rest] = argsOf(command)
  if (AGENTS.has(scriptName(program))) return true
  const script = rest.find((a) => !a.startsWith('-'))
  return !!script && ['node', 'bun', 'deno'].includes(base(program)) && AGENTS.has(scriptName(script))
}

const SECRET_FLAG = /^--?(?:token|api[-_]?key|key|password|passwd|secret|auth|bearer|credential)(?:=.*)?$/i

function redactArgs(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (SECRET_FLAG.test(a)) {
      const eq = a.indexOf('=')
      if (eq >= 0) {
        out.push(`${a.slice(0, eq + 1)}[redacted]`)
      } else {
        out.push(a)
        if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
          out.push('[redacted]')
          i++
        }
      }
      continue
    }
    if (/^bearer\s+/i.test(a)) {
      out.push('Bearer [redacted]')
      continue
    }
    out.push(a)
  }
  return out
}

/** How a job is named: the program's own name and its arguments, without its folder or its
 *  environment, at most JOB_NAME_MAX characters (`node vite --port 5173`). */
export function jobName(command: string): string {
  const [program = '', ...rest] = argsOf(command)
  const name = [base(program), ...redactArgs(rest)].join(' ')
  return name.length > JOB_NAME_MAX ? `${name.slice(0, JOB_NAME_MAX - 1)}…` : name
}

/**
 * The jobs running in a pane: the processes carrying its handle, except
 * - its interactive shell (whatever that shell starts by the user's hand does count);
 * - processes younger than JOB_MIN_AGE_MS (helpers that come and go);
 * - the agent, whatever runs it (a wrapper shell above it), and everything the agent started (its
 *   tools, a subagent, a `claude -p`): they belong to the session, which goes on elsewhere. One
 *   exception: a process the agent started that listens on a port (`listeningPids`) is a server it
 *   left running for the user (`npm run dev` from its Bash tool), which closing the pane would stop.
 * Only the top of each job is named: `npm run dev` stands for the `sh -c vite` and the `node vite`
 * under it.
 */
export function paneJobs(all: readonly PaneProcess[], terminalId: string, nowMs: number, listeningPids: ReadonlySet<number>): PaneJob[] {
  const mine = all.filter((p) => p.handle === terminalId)
  const byPid = new Map(all.map((p) => [p.pid, p]))
  /** The ancestors of a process, nearest first (the chain stops at a loop or an unknown parent). */
  const ancestors = (p: PaneProcess): PaneProcess[] => {
    const out: PaneProcess[] = []
    const seen = new Set([p.pid])
    for (let up = byPid.get(p.ppid); up && !seen.has(up.pid); up = byPid.get(up.ppid)) {
      seen.add(up.pid)
      out.push(up)
    }
    return out
  }
  const agents = new Set(mine.filter((p) => isAgentCommand(p.command)).map((p) => p.pid))
  // Whatever runs an agent (a `zsh -c claude` wrapper, `env`): not a job of its own.
  const wrappers = new Set<number>()
  for (const p of mine) if (agents.has(p.pid)) for (const a of ancestors(p)) wrappers.add(a.pid)
  const isJob = (p: PaneProcess): boolean => {
    if (agents.has(p.pid) || wrappers.has(p.pid)) return false
    if (isInteractiveShell(p.command)) return false
    if (nowMs - p.startedMs < JOB_MIN_AGE_MS) return false
    const underAgent = ancestors(p).some((a) => agents.has(a.pid))
    return !underAgent || listeningPids.has(p.pid)
  }
  const jobs = mine.filter(isJob)
  const pids = new Set(jobs.map((p) => p.pid))
  return jobs
    .filter((p) => !ancestors(p).some((a) => pids.has(a.pid)))
    .sort((a, b) => a.startedMs - b.startedMs || a.pid - b.pid)
    .map((p) => ({ pid: p.pid, command: jobName(p.command) }))
}

/** The process ids in `lsof -nP -iTCP -sTCP:LISTEN -Fp` output (`p<pid>` lines). */
export function parseListening(output: string): Set<number> {
  const pids = new Set<number>()
  for (const line of output.split('\n')) if (/^p\d+$/.test(line)) pids.add(Number(line.slice(1)))
  return pids
}

function run(file: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout))
  })
}

/** How long a look at a pane's jobs may take, `ps` and `lsof` together. */
const LOOK_MS = 5_000

/** The daemon's look at a pane on this computer: its jobs, or null when that could not be found
 *  out (no `ps`, too slow, not a terminal handle), which the engine takes as "go ahead as before".
 *  `lsof` exits non-zero when nothing listens: that is no listening process, not a failure. */
export function nodePaneJobs(now: () => number = () => Date.now()): (terminalId: string) => Promise<PaneJob[] | null> {
  return (terminalId) => {
    if (!TERMINAL_HANDLE.test(terminalId)) return Promise.resolve(null)
    const look = async (): Promise<PaneJob[] | null> => {
      const [ps, lsof] = await Promise.all([
        // LC_ALL=C keeps `lstart` in English, which Date.parse reads.
        run('/usr/bin/env', ['LC_ALL=C', 'ps', 'eww', '-Ax', '-o', 'pid=,ppid=,lstart=,command='], LOOK_MS),
        run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fp'], LOOK_MS).catch(() => '')
      ])
      return paneJobs(parseProcesses(ps), terminalId, now(), parseListening(lsof))
    }
    return within(look().catch(() => null), LOOK_MS, null)
  }
}
