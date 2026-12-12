// Executable entrypoint for the `oah` CLI.
import { unrefTimer } from '../core/types.ts'
import { OahClient } from './client.ts'
import { runCli } from './commands.ts'
import { runSession } from './session.ts'
import { runFooter } from './statusline.ts'

function readBoundedStdin(timeoutMs = 200, maxBytes = 65_536): Promise<string | undefined> {
  if (process.stdin.isTTY) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    process.stdin.setEncoding('utf8')
    const chunks: string[] = []
    let total = 0
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      process.stdin.removeListener('data', onData)
      process.stdin.removeListener('end', finish)
      process.stdin.removeListener('error', finish)
      try {
        process.stdin.pause()
      } catch {
        // Ignore.
      }
      resolve(total > 0 ? chunks.join('') : undefined)
    }
    const onData = (chunk: string) => {
      const take = Math.min(chunk.length, maxBytes - total)
      if (take > 0) {
        chunks.push(take === chunk.length ? chunk : chunk.slice(0, take))
        total += take
      }
      if (total >= maxBytes) finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    unrefTimer(timer)
    process.stdin.on('data', onData)
    process.stdin.on('end', finish)
    process.stdin.on('error', finish)
  })
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const wantHelp = args.includes('-h') || args.includes('--help')
  const [command, provider] = args
  if (!wantHelp && command === 'statusline' && (provider === 'antigravity' || provider === 'codex')) {
    await runFooter(provider)
    return
  }
  const client = new OahClient()
  if (!wantHelp && args[0] === 'session') {
    await runSession(client)
    process.exit(0)
  }
  const stdin = command === 'event' ? await readBoundedStdin() : undefined
  const out = await runCli(args, client, stdin !== undefined ? { stdin } : {})
  if (out.stdout) process.stdout.write(out.stdout)
  if (out.stderr) process.stderr.write(out.stderr)
  process.exit(out.code)
}

main().catch((err) => {
  const msg = String((err as Error)?.message ?? err)
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: { message: msg } }, null, 2)}\n`)
  } else {
    process.stderr.write(`oah: ${msg}\n`)
  }
  process.exit(1)
})
