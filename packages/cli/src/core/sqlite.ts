import { EXIT_CODES } from '@aisaaskit/contracts'
import { CliExecutionError } from './envelope.js'

export async function importNodeSqlite(): Promise<typeof import('node:sqlite')> {
  try {
    return await import('node:sqlite')
  } catch (err) {
    throw new CliExecutionError({
      code: 'SQLITE_UNAVAILABLE',
      category: 'capability',
      reason: `Local SQLite execution requires Node.js >= 22.5.0 for built-in \`node:sqlite\` (detected ${process.version}).`,
      exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
      hint: 'Upgrade to Node.js >= 22.5.0 for local SQLite operations, or use Wrangler / remote D1 commands.',
      details: {
        node_version: process.version,
        required_node: '>=22.5.0',
        cause: err instanceof Error ? err.message : String(err),
      },
    })
  }
}
