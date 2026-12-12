// Standalone entrypoint for `oahd` (run directly via `bin/oahd` or `oah daemon run`).
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { OahDaemon } from './server.ts'
import { logPathFor, pidPathFor, resolveOahHome, rotateLogIfNeeded } from './store.ts'

async function main(): Promise<void> {
  const home = resolveOahHome()
  const pidPath = pidPathFor(home)
  const logPath = logPathFor(home)
  const foreground = process.argv.includes('--foreground') || process.argv.includes('-f')
  let writes = 0

  rotateLogIfNeeded(logPath)
  const log = (msg: string) => {
    const line = `${new Date().toISOString()} [oahd] ${msg}\n`
    if (foreground) process.stderr.write(line)
    try {
      if (++writes % 100 === 0) rotateLogIfNeeded(logPath)
      appendFileSync(logPath, line, { mode: 0o600, encoding: 'utf8' })
    } catch {
      // Ignore log write failure.
    }
  }

  let shutdownPromise: Promise<void> | null = null
  const cleanupAndExit = () => {
    try {
      if (existsSync(pidPath) && readFileSync(pidPath, 'utf8').trim() === String(process.pid)) unlinkSync(pidPath)
    } catch {
      // Ignore.
    }
    process.exit(0)
  }

  const daemon = new OahDaemon({ home, log, onStop: cleanupAndExit })
  await daemon.start()
  writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600, encoding: 'utf8' })

  const shutdown = (sig: string) => {
    if (shutdownPromise) return shutdownPromise
    shutdownPromise = (async () => {
      log(`received ${sig}, shutting down`)
      await daemon.stop()
      cleanupAndExit()
    })()
    return shutdownPromise
  }

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

main().catch((err) => {
  process.stderr.write(`oahd: ${String((err as Error)?.message ?? err)}\n`)
  process.exit(1)
})
