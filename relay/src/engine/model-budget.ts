/**
 * Which model and effort each process Relay starts gets
 * (~/.agents/skills/model-budget). Claude takes a family alias. Codex's newest
 * name is asked for each login when the process starts, so no version is
 * written here.
 */

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const CLAUDE_CHEAPEST = ['--model', 'haiku', '--effort', 'low'] as const
export const CLAUDE_ORDINARY = ['--model', 'sonnet', '--effort', 'medium'] as const

const RESOLVER = join(homedir(), '.agents', 'skills', 'model-budget', 'scripts', 'models.py')

export type CodexTier = 'small' | 'middle'
export type CodexModel = (tier: CodexTier, loginEnv: Readonly<Record<string, string>>) => Promise<string | undefined>

/**
 * The newest Codex model of a tier on this login. `undefined` when it cannot
 * be told: the login's own default then stands, which install.py keeps on the
 * middle family.
 */
export const codexModel: CodexModel = async (tier, loginEnv) => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.CODEX_HOME
  try {
    const { stdout } = await promisify(execFile)('python3', [RESOLVER, 'resolve', 'codex', tier], { encoding: 'utf8', timeout: 45_000, env: { ...env, ...loginEnv } })
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}
