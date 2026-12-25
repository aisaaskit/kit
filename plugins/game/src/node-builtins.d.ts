// Minimal ambient Node.js built-in module declarations so @aisaaskit/plugin-game compiles
// under strict TypeScript without requiring @types/node in pnpm-lock.yaml.

declare module 'node:fs' {
  export interface Dirent {
    readonly name: string
    isDirectory(): boolean
    isFile(): boolean
  }
  export interface Stats {
    readonly size: number
    isDirectory(): boolean
    isFile(): boolean
  }
  export function existsSync(path: string | URL): boolean
  export function readFileSync(path: string | URL, encoding: 'utf8'): string
  export function readFileSync(path: string | URL): Uint8Array
  export function writeFileSync(path: string | URL, data: string | Uint8Array, encoding?: 'utf8'): void
  export function mkdirSync(path: string | URL, options?: { recursive?: boolean }): string | undefined
  export function rmSync(path: string | URL, options?: { recursive?: boolean; force?: boolean }): void
  export function cpSync(src: string | URL, dest: string | URL, options?: { recursive?: boolean }): void
  export function readdirSync(path: string | URL): string[]
  export function readdirSync(path: string | URL, options: { withFileTypes: true }): Dirent[]
  export function statSync(path: string | URL): Stats
  export function mkdtempSync(prefix: string): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function dirname(path: string): string
  export function basename(path: string, suffix?: string): string
  export function relative(from: string, to: string): string
  export function extname(path: string): string
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:zlib' {
  export function deflateRawSync(buf: Uint8Array, options?: { level?: number }): Uint8Array
  export function inflateRawSync(buf: Uint8Array): Uint8Array
}

declare module 'node:child_process' {
  export interface SpawnSyncResult {
    status: number | null
    stdout?: string
    stderr?: string
    error?: Error
  }
  export function spawnSync(
    command: string,
    args?: readonly string[],
    options?: { cwd?: string; encoding?: 'utf8'; stdio?: 'inherit' | 'pipe' },
  ): SpawnSyncResult
}

declare const process: {
  env: Record<string, string | undefined>
  cwd(): string
}
