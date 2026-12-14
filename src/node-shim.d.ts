// Minimal Node API declarations so `tsc` passes without @types/node (zero npm dependencies).
declare module 'node:crypto' {
  export function createHash(algorithm: string): { update(value: string): { digest(encoding: 'hex'): string } }
  export function randomBytes(size: number): { toString(encoding: 'hex'): string }
}
declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean })
    exec(sql: string): void
    prepare(sql: string): {
      all(...params: unknown[]): Record<string, unknown>[]
      get(...params: unknown[]): Record<string, unknown> | undefined
    }
    close(): void
  }
}
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { cwd?: string | undefined; timeout?: number; maxBuffer?: number; env?: Record<string, string | undefined> },
    callback: (error: (Error & { code?: number | string }) | null, stdout: string, stderr: string) => void
  ): unknown
  export function execFileSync(
    file: string,
    args: readonly string[],
    options?: { input?: string; env?: Record<string, string | undefined>; encoding?: 'utf8' }
  ): string
  export type ChildProcess = {
    pid?: number
    unref(): void
    on(event: string, cb: (...args: unknown[]) => void): ChildProcess
    once(event: string, cb: (...args: unknown[]) => void): ChildProcess
  }
  export function spawn(
    file: string,
    args: readonly string[],
    options?: {
      cwd?: string
      env?: Record<string, string | undefined>
      detached?: boolean
      stdio?: 'ignore' | 'inherit' | 'pipe' | readonly ('ignore' | 'inherit' | 'pipe' | number)[]
    }
  ): ChildProcess
}
declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function realpathSync(path: string): string
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): unknown
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, data: string, options?: { mode?: number; encoding?: 'utf8'; flag?: string }): void
  export function appendFileSync(path: string, data: string, options?: { mode?: number; encoding?: 'utf8' }): void
  export function openSync(path: string, flags: string, mode?: number): number
  export function closeSync(fd: number): void
  export function writeSync(fd: number, data: string): number
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number
  export function renameSync(from: string, to: string): void
  export function unlinkSync(path: string): void
  export function chmodSync(path: string, mode: number): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function readdirSync(path: string): string[]
  export function readlinkSync(path: string): string
  export function copyFileSync(from: string, to: string, mode?: number): void
  export function symlinkSync(target: string, path: string): void
  export function statSync(path: string): { mode: number; size: number; ino: number; mtimeMs: number }
  export function lstatSync(path: string): { isSymbolicLink(): boolean; mode: number; size: number; ino: number; mtimeMs: number }
  export function utimesSync(path: string, atime: number | Date, mtime: number | Date): void
  export type FSWatcher = { close(): void; on(event: string, cb: () => void): unknown }
  export function watch(path: string, listener: () => void): FSWatcher
}
declare module 'node:http' {
  export type IncomingMessage = {
    method?: string
    url?: string
    headers: Record<string, string | string[] | undefined>
    on(event: 'data', cb: (chunk: Uint8Array | string) => void): IncomingMessage
    on(event: 'end', cb: () => void): IncomingMessage
    on(event: 'error', cb: (err: Error) => void): IncomingMessage
  }
  export type ServerResponse = {
    statusCode: number
    headersSent: boolean
    setHeader(name: string, value: string | string[]): void
    writeHead(statusCode: number, headers?: Record<string, string | string[]>): ServerResponse
    write(chunk: Uint8Array | string): boolean
    end(chunk?: Uint8Array | string): void
  }
  export type Server = {
    listen(port: number, host?: string, cb?: () => void): Server
    close(cb?: (err?: Error) => void): Server
    address(): { port: number; address: string } | string | null
    on(event: 'error', cb: (err: Error & { code?: string }) => void): Server
  }
  export function createServer(listener: (req: IncomingMessage, res: ServerResponse) => void): Server
}
declare module 'node:net' {
  export type Socket = {
    destroyed?: boolean
    write(data: string): boolean
    end(): void
    destroy(): void
    unref(): void
    on(event: 'data', cb: (chunk: { toString(enc?: string): string }) => void): Socket
    on(event: 'error', cb: (err: Error & { code?: string }) => void): Socket
    on(event: 'close' | 'connect' | 'end', cb: () => void): Socket
    setEncoding(encoding: 'utf8'): Socket
  }
  export type Server = {
    listen(path: string, cb?: () => void): Server
    close(cb?: (err?: Error) => void): Server
    on(event: 'error', cb: (err: Error & { code?: string }) => void): Server
    on(event: 'connection', cb: (socket: Socket) => void): Server
  }
  export function createServer(listener?: (socket: Socket) => void): Server
  export function createConnection(path: string, listener?: () => void): Socket
}
declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}
declare module 'node:readline' {
  export function createInterface(options: { input: typeof process.stdin; crlfDelay?: number }): AsyncIterable<string>
}
declare module 'node:path' {
  export function dirname(path: string): string
  export function isAbsolute(path: string): boolean
  export function join(...parts: string[]): string
  export function resolve(...parts: string[]): string
}
declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}
declare module 'node:test' {
  export default function test(name: string, fn: () => unknown | Promise<unknown>): void
}
declare module 'node:assert/strict' {
  const assert: {
    ok(value: unknown, message?: string): asserts value
    equal<T>(actual: T, expected: T, message?: string): void
    deepEqual(actual: unknown, expected: unknown, message?: string): void
    match(actual: string, regexp: RegExp, message?: string): void
    throws(fn: () => unknown, error?: RegExp | ((err: unknown) => boolean)): void
    rejects(fn: () => Promise<unknown>, error?: RegExp | ((err: unknown) => boolean)): Promise<void>
  }
  export default assert
}
declare const process: {
  argv: string[]
  cwd(): string
  env: Record<string, string | undefined>
  versions: Record<string, string | undefined>
  platform: string
  execPath: string
  pid: number
  stdin: {
    isTTY?: boolean
    setEncoding(encoding: 'utf8'): void
    pause(): void
    on(event: 'data', cb: (chunk: string) => void): unknown
    on(event: 'end' | 'close' | 'error', cb: () => void): unknown
    removeListener(event: string, cb: (...args: any[]) => void): unknown
  }
  stdout: { write(data: string): boolean; isTTY?: boolean }
  stderr: { write(data: string): boolean; isTTY?: boolean }
  exit(code?: number): never
  kill(pid: number, signal?: number | string): boolean
  on(event: string, cb: (...args: unknown[]) => void): unknown
}
declare const Buffer: {
  from(data: string, encoding?: 'utf8' | 'base64' | 'base64url'): { toString(encoding?: 'utf8' | 'base64' | 'base64url'): string; length: number }
}

declare module 'node:module' {
  /** A CommonJS `require` for an ES module, resolving from `path` (usually `import.meta.url`). */
  export function createRequire(path: string): (id: string) => unknown
}
