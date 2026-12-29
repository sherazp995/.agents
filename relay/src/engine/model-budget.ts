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

/** The model policy and its resolver, found from the home folder so src/ and dist/ read the same ones. */
const SKILL = join(homedir(), '.agents', 'skills', 'model-budget')
export const MODEL_POLICY = join(SKILL, 'policy.json')
const RESOLVER = join(SKILL, 'scripts', 'models.py')

/** `wanted` is a tier or a family name, as `models.py resolve` takes. */
export type CodexModel = (wanted: string, loginEnv: Readonly<Record<string, string>>) => Promise<string | undefined>

/**
 * The newest Codex model of a tier or family on this login. `undefined` when
 * it cannot be told: for the ordinary tier the login's own default then stands,
 * which install.py keeps on the middle family.
 */
export const codexModel: CodexModel = async (wanted, loginEnv) => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.CODEX_HOME
  try {
    const { stdout } = await promisify(execFile)('python3', [RESOLVER, 'resolve', 'codex', wanted], { encoding: 'utf8', timeout: 45_000, env: { ...env, ...loginEnv } })
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}
