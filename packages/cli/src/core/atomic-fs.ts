import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { CliExecutionError } from './envelope.js'

/**
 * Atomically and securely write a file:
 * - Creates parent directory with mode 0o700 (and rejects symlink parent directory)
 * - Uses lstatSync to reject symlinks and directories at the target path
 * - Writes sibling temp file with `wx` and requested mode (default 0o600)
 * - Atomically renames temp file into place
 */
export function writeFileAtomicSecure(
  filePath: string,
  content: string | Buffer,
  mode = 0o600,
): void {
  const targetPath = resolve(filePath)
  const parentDir = dirname(targetPath)

  if (existsSync(parentDir)) {
    const parentStat = lstatSync(parentDir)
    if (parentStat.isSymbolicLink()) {
      throw new CliExecutionError({
        code: 'SYMLINK_REJECTED',
        category: 'policy',
        reason: `Refusing to write into symlink directory "${parentDir}".`,
        exitCode: EXIT_CODES.FORBIDDEN,
      })
    }
    if (!parentStat.isDirectory()) {
      throw new CliExecutionError({
        code: 'INVALID_PARENT_DIR',
        category: 'execution',
        reason: `Parent path "${parentDir}" is not a directory.`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
  } else {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 })
  }

  try {
    chmodSync(parentDir, 0o700)
  } catch {
    // ignore chmod failure on platforms without POSIX permission bits
  }

  // Reject symlinks or directories at targetPath (lstatSync catches dangling symlinks too)
  let existingStat: ReturnType<typeof lstatSync> | null = null
  try {
    existingStat = lstatSync(targetPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') {
      throw err
    }
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new CliExecutionError({
        code: 'SYMLINK_REJECTED',
        category: 'policy',
        reason: `Refusing to write through symlink "${targetPath}".`,
        exitCode: EXIT_CODES.FORBIDDEN,
      })
    }
    if (existingStat.isDirectory()) {
      throw new CliExecutionError({
        code: 'INVALID_FILE_TARGET',
        category: 'execution',
        reason: `Refusing to overwrite directory "${targetPath}" with a file.`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
  }

  const tmpName = `.${basename(targetPath)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  const tmpPath = join(parentDir, tmpName)

  try {
    if (typeof content === 'string') {
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' })
    } else {
      writeFileSync(tmpPath, content, { mode, flag: 'wx' })
    }
    try {
      chmodSync(tmpPath, mode)
    } catch {
      // ignore chmod failure on platforms without POSIX permission bits
    }
    renameSync(tmpPath, targetPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup failure
    }
    throw err
  }
}
