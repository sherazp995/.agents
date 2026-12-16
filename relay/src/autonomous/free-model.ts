/**
 * The limits on a turn that runs on a free or otherwise untrusted model: a
 * login named in `autonomous.free_accounts` (absent by default, which
 * changes nothing). Every shell command and every file write or edit waits
 * for an approval card and runs once; secrets are refused with no card; only
 * the reading tools below run unasked. A tool this file does not know is
 * refused.
 *
 * The secret check on a shell command reads its text, so a script or a glob
 * can get past it: there the card is the boundary. It is not a sandbox, and
 * an approved command runs with the machine user's full rights.
 */

import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, resolve, sep } from 'node:path'
import { z } from 'zod'
import { resolveRealPath } from '../agent/capabilities/files/scope.js'
import type { HookDecisionResult } from '../engine/hook-bridge.js'

/**
 * Whether a turn on the login `key` is limited. A configured name that no
 * login in the pool has (a typo, an unreadable accounts.toml) means the free
 * login cannot be told apart, so then every login is.
 */
export function isFreeAccount(key: string, pool: readonly { key: string }[], freeAccounts: readonly string[] | undefined): boolean {
  if (freeAccounts === undefined || freeAccounts.length === 0) return false
  return freeAccounts.includes(key) || freeAccounts.some((name) => !pool.some((account) => account.key === name))
}

/** A card section holds 3000 characters; anything longer would be approved unseen, so it is refused. */
const CARD_LIMIT = 2700

const SECRET_DIRS = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', 'relay-providers', 'keyrings', '.config/gh', '.config/systemd', '.relay/config', '.local/share/opencode']
const SECRET_FILE = /^(\.env(\..*)?|.*\.env|.*\.(pem|key)|id_(rsa|dsa|ecdsa|ed25519).*|\.?credentials(\.json)?|\.netrc|\.npmrc|\.pgpass|\.git-credentials|auth\.json)$/i

const END = String.raw`(?=$|[\s;|&)<>])`
const SECRET_IN_COMMAND = [
  /\.ssh\b|\.gnupg\b|\.aws\b|\.kube\b|relay-providers|keyrings|\.netrc\b|\.git-credentials|\.credentials\b|auth\.json|\.relay\/config|\.config\/(gh|systemd)\b/i,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b|\/proc\/\S*environ|\/etc\/shadow/i,
  new RegExp(String.raw`(^|[\s/=<>@:])\.env(\.[\w-]+)?${END}|[\w-]\.(env|pem|key)${END}`, 'i'),
  /\b(printenv|secret-tool)\b/,
  /(^|[;&|(\n]\s*)(env|set|export -p|declare -[px]+)\s*($|[;&|)>\n])/,
  /\$\{?!?\w*(KEY|TOKEN|SECRET|PASSWORD)/i,
]

/** How an approved file change is stored and shown; no shell command may start like this. */
export const FILE_CHANGE = /^(Write|Edit) file: (.*)/

const READERS = new Set(['TodoWrite', 'ToolSearch', 'BashOutput', 'KillShell', 'WebFetch', 'WebSearch'])
const PATH_READERS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])

const bashSchema = z.object({ command: z.string().min(1), workdir: z.string().optional() }).passthrough()
const writeSchema = z.object({ file_path: z.string().min(1), content: z.string() }).passthrough()
const editSchema = z.object({ file_path: z.string().min(1), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }).passthrough()
const readSchema = z.object({ file_path: z.string().optional(), path: z.string().optional(), notebook_path: z.string().optional(), pattern: z.string().optional(), glob: z.string().optional() }).passthrough()

export type FreeModelStep =
  | { kind: 'decided'; result: HookDecisionResult }
  /** Needs a card naming exactly `command`. */
  | { kind: 'card'; command: string; cwd: string }

const deny = (reason: string): FreeModelStep => ({ kind: 'decided', result: { decision: 'deny', reason } })
const allow: FreeModelStep = { kind: 'decided', result: { decision: 'allow', reason: 'a reading tool' } }
const secret = deny('this reaches a secret (keys, credentials or env files), which this chat may never read or change. There is no approval for it.')

const expand = (path: string, cwd: string): string => resolve(cwd, path.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, homedir()))

/** Judged both as written and with links followed. */
export function isSecretPath(path: string, cwd: string): boolean {
  const written = expand(path, cwd)
  return [written, resolveRealPath(written)].some((target) => {
    const slashed = `${target.split(sep).join('/').toLowerCase()}/`
    return SECRET_DIRS.some((dir) => slashed.includes(`/${dir}/`)) || slashed.startsWith('/proc/') || slashed.endsWith('/etc/shadow/') || SECRET_FILE.test(basename(target))
  })
}

export const commandNamesSecret = (command: string): boolean => SECRET_IN_COMMAND.some((pattern) => pattern.test(command.replace(/['"\\]/g, '')))

export function freeModelStep(toolName: string, toolInput: unknown, cwd: string): FreeModelStep {
  if (toolName === 'Bash') {
    const input = bashSchema.safeParse(toolInput)
    if (!input.success) return deny('malformed Bash tool input: no command')
    if (commandNamesSecret(input.data.command)) return secret
    // Otherwise an approved file change's text could be replayed as a shell command.
    if (FILE_CHANGE.test(input.data.command)) return deny('a shell command may not start like a file change; rewrite it')
    return card(input.data.command, input.data.workdir ?? cwd)
  }
  if (toolName === 'Write' || toolName === 'Edit') {
    let path: string
    let body: string
    if (toolName === 'Write') {
      const input = writeSchema.safeParse(toolInput)
      if (!input.success) return deny('malformed Write tool input')
      path = input.data.file_path
      body = input.data.content
    } else {
      const input = editSchema.safeParse(toolInput)
      if (!input.success) return deny('malformed Edit tool input')
      path = input.data.file_path
      body = `--- replace${input.data.replace_all === true ? ' every' : ''} ---\n${input.data.old_string}\n--- with ---\n${input.data.new_string}`
    }
    if (/[\r\n]/.test(path)) return deny('the file path holds a line break')
    if (isSecretPath(path, cwd)) return secret
    return card(`${toolName} file: ${path}\n${body}`, cwd)
  }
  if (PATH_READERS.has(toolName)) {
    const input = readSchema.safeParse(toolInput)
    if (!input.success) return deny(`malformed ${toolName} tool input`)
    const { file_path, path, notebook_path, pattern, glob } = input.data
    const named = [file_path, path, notebook_path, glob, ...(toolName === 'Glob' ? [pattern] : [])].filter((value) => value !== undefined)
    if (named.some((value) => isSecretPath(value, cwd))) return secret
    // A folder search would print lines of any key or env file under it.
    if (toolName === 'Grep' && !(path !== undefined && statSync(expand(path, cwd), { throwIfNoEntry: false })?.isFile() === true)) {
      return deny('search one named file at a time with Grep; to search a folder, run rg with Bash, which asks for approval.')
    }
    return allow
  }
  if (READERS.has(toolName)) return allow
  return deny(`${toolName} is not available in this chat: use Read, Grep, Glob, Bash, Write or Edit.`)
}

function card(command: string, cwd: string): FreeModelStep {
  // The card would show these differently from what runs.
  if (/```|[^\P{C}\n\t]/u.test(command)) return deny('this holds triple backticks or invisible characters, which an approval card cannot show faithfully; rewrite it without them')
  const shown = `${cwd}\n${command}`.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  if (shown.length > CARD_LIMIT) return deny(`this is too long to show on one approval card (${CARD_LIMIT} characters at most); split it into smaller steps`)
  return { kind: 'card', command, cwd }
}
