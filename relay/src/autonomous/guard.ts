/**
 * The guard hook for Slack chats: relay's one check on a worker's shell
 * calls (claude and codex, through scripts/hook-pretooluse.ts and the hook
 * bridge). A command that writes to a remote (`git push`, a `gh` write)
 * waits for the requester's approval in the thread and then runs once;
 * everything else runs, because the worker is a regular chat. A remote
 * write must be its own command, so one card names one action and what is
 * approved is exactly what runs; a chain, pipe, substitution or wrapper
 * shell around one is refused before any card is posted.
 *
 * Every dependency failure throws out of here, and the bridge turns a throw
 * (or a slow answer) into deny.
 *
 * A team member's token names its assignment: the member is checked
 * against that assignment's lease (not the lead's), and is refused MCP
 * tools, `relay live`, `notify`, `upload` and `ui`, the lead's `relay team`
 * commands, and every remote write, with no approval card.
 *
 * The shell parse reads quotes, separators, `$(...)`, backticks, `sh -c`
 * and `eval`, so an ordinary push cannot slip through by quoting or
 * chaining. It is a speed bump, not a sandbox: it is no boundary against a
 * worker (lead or member) that hides git or relay behind an interpreter or
 * a script it wrote.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import type { HookDecisionRequest, HookDecisionResult, InvocationContext } from '../engine/hook-bridge.js'
import type { KillSwitch } from '../killswitch.js'
import type { AutonomousTask } from './store.js'
import { freeModelStep } from './free-model.js'
import { mayRun, type Assignment } from '../teams/types.js'

export type ShellWriteAnswer = { kind: 'approved' } | { kind: 'pending' } | { kind: 'refused'; reason: string }

export type GuardDeps = {
  loadTask(taskId: string): Promise<AutonomousTask | undefined>
  /** A team member's assignment, for a token that names one. */
  loadAssignment?(assignmentId: string): Promise<Assignment | undefined>
  /** Re-reads the durable kill switch; see `killSwitchCheck`. A rejection denies. */
  isKillSwitchEngaged(): Promise<boolean>
  /** Uses up an approval for this exact command, or reports or requests one. */
  requestShellWrite(context: InvocationContext, write: { command: string; cwd: string }): Promise<ShellWriteAnswer>
  /** Whether a read-only task's reminder channel is set to `temp_files` in this laptop's config; absent means none is. */
  allowsTempFiles?(task: AutonomousTask): Promise<boolean>
}

export type AutonomousGuard = {
  decide(request: HookDecisionRequest, context: InvocationContext | undefined): Promise<HookDecisionResult>
}

/** The kill switch as the guard reads it: the durable state, so an engage from the CLI applies to the very next call. */
export function killSwitchCheck(killSwitch: Pick<KillSwitch, 'refresh'>): () => Promise<boolean> {
  return async () => (await killSwitch.refresh()).engaged
}

const requestSchema = z
  .object({
    toolUseId: z.string().trim().min(1),
    toolName: z.string().trim().min(1),
    sessionId: z.string().trim().min(1),
    cwd: z.string().optional(),
    toolInput: z.unknown().optional(),
  })
  .passthrough()

const shellInputSchema = z.object({ command: z.string().min(1), workdir: z.string().optional() }).passthrough()

const deny = (reason: string): HookDecisionResult => ({ decision: 'deny', reason })

export function createAutonomousGuard(deps: GuardDeps): AutonomousGuard {
  async function decide(request: HookDecisionRequest, context: InvocationContext | undefined): Promise<HookDecisionResult> {
    const parsed = requestSchema.safeParse(request)
    if (!parsed.success) return deny('malformed hook decision request')
    if (context === undefined) return deny('this call carries no per-turn token')
    if (await deps.isKillSwitchEngaged()) return deny('the relay kill switch is engaged')
    const task = await deps.loadTask(context.taskId)
    if (task === undefined || task.workspaceId !== context.workspaceId) return deny('the task for this token no longer exists')
    if (task.cancelRequestedAt !== null) return deny('the task was stopped; finish without running anything else')
    const member = context.assignment !== undefined
    if (member) {
      const stale = await staleMember(context, deps)
      if (stale !== undefined) return deny(stale)
    } else if (task.leaseGeneration !== context.leaseGeneration) return deny('this worker was superseded (stale lease generation)')
    if (context.freeModel === true) return decideFreeModel(context, parsed.data, member || task.readOnly)
    if (task.readOnly) {
      if (writesTempFile(parsed.data.toolName, parsed.data.toolInput) && (await deps.allowsTempFiles?.(task)) === true) {
        return { decision: 'allow', reason: 'a temp file, which this reminder channel allows' }
      }
      return readOnlyDecision(parsed.data.toolName, parsed.data.toolInput)
    }
    if (member && parsed.data.toolName.startsWith('mcp__')) return deny('team members have no MCP tools: your final text goes to the lead, who posts.')
    if (parsed.data.toolName !== 'Bash') return { decision: 'allow', reason: 'only shell commands are checked' }
    const input = shellInputSchema.safeParse(parsed.data.toolInput)
    if (!input.success) return deny('malformed Bash tool input: no command')

    if (runsRelayUi(input.data.command)) return deny('relay ui makes an owner login link for the setup page; agents may not run it. Ask the user to run it themselves.')
    if (member) {
      const refused = memberRelayRefusals(input.data.command)
      if (refused.length > 0) return deny(`team members may not run ${refused.join(', ')}: your final text goes to the lead; ask it with relay team ask-lead.`)
    }
    const writes = remoteWrites(input.data.command)
    if ('error' in writes) return deny(`could not parse this command (${writes.error}); rewrite it plainly`)
    if (writes.length === 0) return { decision: 'allow', reason: 'no remote write' }
    if (member) return deny(`team members never push or open pull requests (${writes.join(', ')}); commit locally and tell the lead in your report.`)
    if (writes.length > 1 || loneCommandWords(input.data.command) === undefined) {
      return deny(
        `This command holds a remote write (${writes.join(', ')}) together with other commands, so it cannot be approved as one action: ` +
          'run each remote write as its own command, with no chaining, pipes, substitutions or wrapper shells, and run the rest separately.',
      )
    }
    const answer = await deps.requestShellWrite(context, { command: input.data.command, cwd: input.data.workdir ?? parsed.data.cwd ?? '' })
    if (answer.kind === 'approved') return { decision: 'allow', reason: 'approved in the Slack thread' }
    if (answer.kind === 'refused') return deny(answer.reason)
    return deny(
      `This writes to a remote (${writes.join(', ')}), so it needs the user's approval in the Slack thread first; the card is posted. ` +
        'Stop here and say it is waiting for approval. Once approved you will be told to run the exact same command again.',
    )
  }

  async function decideFreeModel(context: InvocationContext, request: z.infer<typeof requestSchema>, readsOnly: boolean): Promise<HookDecisionResult> {
    const step = freeModelStep(request.toolName, request.toolInput, request.cwd ?? '')
    if (step.kind === 'decided') return step.result
    // Reminders and team members have no card to ask with.
    if (readsOnly) return deny('this worker may only read: it has no approval card for commands or file changes.')
    if (request.toolName === 'Bash' && runsRelayUi(step.command)) return deny('relay ui makes an owner login link for the setup page; agents may not run it.')
    const answer = await deps.requestShellWrite(context, { command: step.command, cwd: step.cwd })
    if (answer.kind === 'approved') return { decision: 'allow', reason: 'approved in the Slack thread' }
    if (answer.kind === 'refused') return deny(answer.reason)
    return deny(
      "This needs the user's approval in the Slack thread first; the card is posted. " +
        'Stop here and say it is waiting for approval. Once approved you will be told to run the exact same call again.',
    )
  }

  return { decide }
}

/**
 * The tools a reminder's read-only task may call (migration 0029). Bash is
 * among them because reading GitHub and git needs it; its remote writes and
 * every relay command are refused below, with no approval card. Like the
 * rest of this guard it is a speed bump for Bash, not a sandbox: a script
 * the chat writes can still get around it (relay/README.md, "Reminders").
 * A reminder channel set to `temp_files` also gets Write and Edit, inside
 * the temp folders only.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
  'Bash',
  'BashOutput',
  'KillShell',
  'Skill',
  'TodoWrite',
  'Task',
  'Agent',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
])

const READ_ONLY_PREFIX = 'this task was started by a reminder and has read access only'

function readOnlyDecision(toolName: string, toolInput: unknown): HookDecisionResult {
  if (!READ_ONLY_TOOLS.has(toolName)) return deny(`${READ_ONLY_PREFIX}, so ${toolName} is not available. Answer with what you can read.`)
  if (toolName !== 'Bash') return { decision: 'allow', reason: 'a reading tool' }
  const input = shellInputSchema.safeParse(toolInput)
  if (!input.success) return deny('malformed Bash tool input: no command')
  const relay = findInCommand(input.data.command, (segment) => (segment.words.some((word) => basename(word.text) === 'relay') ? ['relay'] : []))
  if ('error' in relay) return deny(`could not parse this command (${relay.error}); rewrite it plainly`)
  if (relay.length > 0) return deny(`${READ_ONLY_PREFIX}, so it may not run relay commands; your final text is posted for you.`)
  const writes = remoteWrites(input.data.command)
  if ('error' in writes) return deny(`could not parse this command (${writes.error}); rewrite it plainly`)
  if (writes.length > 0) return deny(`${READ_ONLY_PREFIX}, so it may not write to a remote (${writes.join(', ')}); there is no approval for it.`)
  return { decision: 'allow', reason: 'no remote write' }
}

const fileInputSchema = z.object({ file_path: z.string().min(1) }).passthrough()

/** Whether this is a Write or Edit of a file that really lands inside a temp folder, links followed. */
function writesTempFile(toolName: string, toolInput: unknown): boolean {
  if (toolName !== 'Write' && toolName !== 'Edit') return false
  const input = fileInputSchema.safeParse(toolInput)
  if (!input.success) return false
  const path = input.data.file_path
  // `..` after a link means something else to the filesystem than to a path join, so none is taken.
  if (!isAbsolute(path) || path.split(sep).includes('..')) return false
  try {
    let existing = path
    while (lstatSync(existing, { throwIfNoEntry: false }) === undefined) existing = dirname(existing)
    // Throws for a link that points nowhere, which a write would follow out of the folder.
    const target = join(realpathSync(existing), relative(existing, path))
    return [tmpdir(), '/tmp'].some((root) => target.startsWith(`${realpathSync(root)}${sep}`))
  } catch {
    return false
  }
}

/** Why a member's token is no longer good (its assignment gone, not running, or superseded); undefined when it is. */
async function staleMember(context: InvocationContext, deps: GuardDeps): Promise<string | undefined> {
  const claimed = context.assignment
  if (claimed === undefined || deps.loadAssignment === undefined) return 'this call names a team assignment that cannot be checked'
  const assignment = await deps.loadAssignment(claimed.id)
  if (assignment === undefined || assignment.taskId !== context.taskId || assignment.workspaceId !== context.workspaceId) return 'the team assignment for this token no longer exists'
  if (assignment.state !== 'running') return 'this team assignment is not running; finish without running anything else'
  if (assignment.leaseGeneration !== claimed.leaseGeneration) return 'this member was superseded (stale assignment lease generation)'
  return undefined
}

/** relay subcommands no team member may run; `relay team` ones are the lead's unless the role table gives them to members. */
const MEMBER_REFUSED_RELAY = new Set(['live', 'notify', 'upload', 'ui'])

/**
 * The relay commands in `command` a team member may not run, by name. Like
 * runsRelayUi, any word that is `relay` (or a path ending in it) starts one,
 * so a wrapper cannot hide it. A command that does not parse is left to
 * remoteWrites, which refuses it.
 */
export function memberRelayRefusals(command: string): string[] {
  const found = findInCommand(command, (segment) =>
    segment.words.flatMap((word, start) => {
      if (basename(word.text) !== 'relay') return []
      const rest = segment.words.slice(start + 1).filter((next) => !next.text.startsWith('-'))
      if (rest[0]?.dynamic === true || (rest[0]?.text === 'team' && rest[1]?.dynamic === true)) return ['relay with a substituted subcommand']
      const subcommand = rest[0]?.text
      if (subcommand === undefined) return []
      if (MEMBER_REFUSED_RELAY.has(subcommand)) return [`relay ${subcommand}`]
      if (subcommand !== 'team') return []
      const teamCommand = rest[1]?.text ?? ''
      return mayRun('member', teamCommand) ? [] : [`relay team ${teamCommand}`.trim()]
    }),
  )
  return 'error' in found ? [] : found
}

/**
 * The words of a command that is one plain command: one segment, no
 * `$(...)` or backticks, no grouping, and no `sh -c` or `eval` inside.
 * Undefined for anything else, including a command that does not parse.
 */
export function loneCommandWords(command: string): Word[] | undefined {
  const tokens = tokenize(command)
  if ('error' in tokens || tokens.grouped || tokens.nested.length > 0) return undefined
  const [segment, ...others] = tokens.segments
  if (segment === undefined || others.length > 0 || innerCommands(segment).length > 0) return undefined
  return segment.words
}

const MAX_NESTING = 8
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
/** git's global options that take the next word as their value. */
export const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path'])
/** gh command groups that never write to a remote. */
const GH_LOCAL_GROUPS = new Set(['auth', 'browse', 'completion', 'config', 'extension', 'alias', 'help', 'search', 'status', 'version'])
/** gh subcommands that only read (or fetch to the local machine). */
const GH_READ_SUBCOMMANDS = new Set(['view', 'list', 'ls', 'status', 'diff', 'checks', 'download', 'watch', 'logs', 'verify'])
/** Reads only in their own group: `gh label clone` writes labels, `gh repo clone` only fetches. */
const GH_LOCAL_COMMANDS = new Set(['repo clone', 'gist clone', 'pr checkout', 'repo set-default'])
const GH_BODY_FLAGS = new Set(['-f', '-F', '--field', '--raw-field', '--input'])

/** The remote writes a command holds, by name (`git push`, `gh pr create`, `gh api POST`); empty when it holds none. */
export function remoteWrites(command: string): string[] | { error: string } {
  return findInCommand(command, writesIn)
}

/**
 * Whether a command runs `relay ui`, which mints an owner's login link to
 * the setup page: agents may never run it, approved or not. Any word that is
 * `relay` (or a path ending in it) followed by `ui` counts, so a wrapper
 * cannot hide it. A command that does not parse is left to remoteWrites,
 * which refuses it.
 */
export function runsRelayUi(command: string): boolean {
  const found = findInCommand(command, (segment) =>
    segment.words.flatMap((word, start) => (basename(word.text) === 'relay' && segment.words.slice(start + 1).find((next) => !next.text.startsWith('-'))?.text === 'ui' ? ['relay ui'] : [])),
  )
  return !('error' in found) && found.length > 0
}

/** Every finding `inSegment` reports across the command's segments, nested commands included. */
function findInCommand(command: string, inSegment: (segment: Segment) => string[]): string[] | { error: string } {
  const found: string[] = []
  const pending = [{ text: command, depth: 0 }]
  while (pending.length > 0) {
    const next = pending.shift()
    if (next === undefined) break
    if (next.depth > MAX_NESTING) return { error: 'commands nested too deeply' }
    const tokens = tokenize(next.text)
    if ('error' in tokens) return tokens
    pending.push(...tokens.nested.map((text) => ({ text, depth: next.depth + 1 })))
    for (const segment of tokens.segments) {
      found.push(...inSegment(segment))
      pending.push(...innerCommands(segment).map((text) => ({ text, depth: next.depth + 1 })))
    }
  }
  return found
}

/**
 * Every word that is `git` or `gh` (or a path ending in one) starts a
 * command running to the end of its segment, whatever precedes it: a
 * wrapper like `xargs`, `env` or `sudo` cannot hide one, and `echo git push`
 * reads as a push, which is the safe mistake to make.
 */
function writesIn(segment: Segment): string[] {
  return segment.words.flatMap((word, start) => {
    const rest = segment.words.slice(start + 1)
    const name = basename(word.text)
    if (name === 'git') return gitWrite(rest)
    if (name === 'gh') return ghWrite(rest)
    return []
  })
}

function gitWrite(words: Word[]): string[] {
  let position = 0
  while (position < words.length && (words[position]?.text ?? '').startsWith('-')) {
    const option = words[position]?.text ?? ''
    position += GIT_OPTIONS_WITH_VALUE.has(option) ? 2 : 1
  }
  const subcommand = words[position]
  if (subcommand === undefined) return []
  if (subcommand.dynamic) return ['git with a substituted subcommand']
  return subcommand.text === 'push' ? ['git push'] : []
}

function ghWrite(words: Word[]): string[] {
  const texts = words.map((word) => word.text)
  const positional: Word[] = []
  for (let index = 0; index < words.length && positional.length < 2; index += 1) {
    const text = texts[index] ?? ''
    if (text === '-R' || text === '--repo') index += 1
    else if (!text.startsWith('-')) positional.push(words[index] as Word)
  }
  const [group, subcommand] = positional
  if (group === undefined) return []
  if (group.dynamic || subcommand?.dynamic === true) return ['gh with a substituted command']
  if (group.text === 'api') {
    const method = apiMethod(texts) ?? (texts.some((text) => GH_BODY_FLAGS.has(text) || /^(-[fF].|--(raw-)?field=|--input=)/.test(text)) ? 'POST' : 'GET')
    return method === 'GET' ? [] : [`gh api ${method}`]
  }
  if (GH_LOCAL_GROUPS.has(group.text) || subcommand === undefined || GH_READ_SUBCOMMANDS.has(subcommand.text)) return []
  if (GH_LOCAL_COMMANDS.has(`${group.text} ${subcommand.text}`)) return []
  return [`gh ${group.text} ${subcommand.text}`]
}

/** The method gh uses: the last -X or --method given. */
function apiMethod(texts: readonly string[]): string | undefined {
  let method: string | undefined
  for (const [index, text] of texts.entries()) {
    if (text === '-X' || text === '--method') method = texts[index + 1]?.toUpperCase()
    const inline = /^(?:-X=?|--method=)(.+)$/.exec(text)
    if (inline?.[1] !== undefined) method = inline[1].toUpperCase()
  }
  return method
}

export type Word = { text: string; quoted: boolean; dynamic: boolean }
type Segment = { words: Word[]; separator: string }

/** Strings a segment hands to a shell to run: `sh -c '<string>'` and `eval <words>`. */
function innerCommands(segment: Segment): string[] {
  const found: string[] = []
  segment.words.forEach((word, index) => {
    if (word.text === 'eval') found.push(segment.words.slice(index + 1).map((rest) => rest.text).join(' '))
    if (!SHELLS.has(basename(word.text))) return
    const flag = segment.words.slice(index + 1).findIndex((rest) => /^-[a-z]*c[a-z]*$/.test(rest.text))
    const script = flag === -1 ? undefined : segment.words[index + 1 + flag + 1]
    if (script !== undefined) found.push(script.text)
  })
  return found
}

type Tokens = { segments: Segment[]; nested: string[]; grouped: boolean }

/**
 * Splits a command into segments at `;`, `&`, `|`, `&&`, `||`, newlines and
 * parentheses, honouring quotes and backslashes, and collects every
 * `$(...)`, `<(...)`, `>(...)` and backtick body for a separate pass.
 * Redirections and their targets are dropped. An unterminated quote or
 * substitution is an error, never a guess.
 */
function tokenize(command: string): Tokens | { error: string } {
  const segments: Segment[] = []
  const nested: string[] = []
  let grouped = false
  let words: Word[] = []
  let current: Word | undefined
  let dropNextWord = false

  const word = (): Word => (current ??= { text: '', quoted: false, dynamic: false })
  const endWord = (): void => {
    if (current !== undefined) {
      if (dropNextWord) dropNextWord = false
      else words.push(current)
    }
    current = undefined
  }
  const endSegment = (separator: string): void => {
    endWord()
    if (words.length > 0) segments.push({ words, separator })
    else if (separator !== '' && segments.length > 0) {
      const last = segments[segments.length - 1]
      if (last !== undefined) last.separator = separator
    }
    words = []
  }
  /** Reads a `$(`-style body from `start` (just past the opening paren) to its matching close; returns the index after it. */
  const readParenBody = (start: number): number | undefined => {
    let depth = 1
    let quote: string | undefined
    for (let index = start; index < command.length; index += 1) {
      const char = command[index]
      if (quote !== undefined) {
        if (char === '\\' && quote === '"') index += 1
        else if (char === quote) quote = undefined
        continue
      }
      if (char === '\\') index += 1
      else if (char === "'" || char === '"') quote = char
      else if (char === '(') depth += 1
      else if (char === ')') {
        depth -= 1
        if (depth === 0) {
          nested.push(command.slice(start, index))
          return index + 1
        }
      }
    }
    return undefined
  }
  const readBackticks = (start: number): number | undefined => {
    const end = command.indexOf('`', start)
    if (end === -1) return undefined
    nested.push(command.slice(start, end))
    return end + 1
  }

  let index = 0
  while (index < command.length) {
    const char = command[index] ?? ''
    const next = command[index + 1] ?? ''
    if (char === '\\') {
      if (next === '\n') {
        index += 2
        continue
      }
      word().text += next
      index += 2
      continue
    }
    if (char === "'") {
      const end = command.indexOf("'", index + 1)
      if (end === -1) return { error: 'unterminated single quote' }
      const target = word()
      target.text += command.slice(index + 1, end)
      target.quoted = true
      index = end + 1
      continue
    }
    if (char === '"') {
      const target = word()
      target.quoted = true
      index += 1
      let closed = false
      while (index < command.length) {
        const inner = command[index] ?? ''
        if (inner === '"') {
          closed = true
          index += 1
          break
        }
        if (inner === '\\' && '"\\$`\n'.includes(command[index + 1] ?? '')) {
          target.text += command[index + 1]
          index += 2
          continue
        }
        if (inner === '$' && command[index + 1] === '(') {
          const after = readParenBody(index + 2)
          if (after === undefined) return { error: 'unterminated $(' }
          target.dynamic = true
          index = after
          continue
        }
        if (inner === '`') {
          const after = readBackticks(index + 1)
          if (after === undefined) return { error: 'unterminated backtick' }
          target.dynamic = true
          index = after
          continue
        }
        if (inner === '$') target.dynamic = true
        target.text += inner
        index += 1
      }
      if (!closed) return { error: 'unterminated double quote' }
      continue
    }
    if ((char === '$' || char === '<' || char === '>') && next === '(') {
      const after = readParenBody(index + 2)
      if (after === undefined) return { error: `unterminated ${char}(` }
      if (char !== '$') endWord()
      word().dynamic = true
      index = after
      continue
    }
    if (char === '`') {
      const after = readBackticks(index + 1)
      if (after === undefined) return { error: 'unterminated backtick' }
      word().dynamic = true
      index = after
      continue
    }
    if (char === '>' || char === '<') {
      // `2>&1`, `> out`, `<<EOF`: the fd number and the target are not arguments.
      if (current !== undefined && /^\d+$/.test(current.text) && !current.quoted) current = undefined
      endWord()
      index += 1
      while (command[index] === '>' || command[index] === '<' || command[index] === '&' || command[index] === '|') index += 1
      if (/\d/.test(command[index] ?? '') && command[index - 1] === '&') {
        while (/\d|-/.test(command[index] ?? '')) index += 1
        continue
      }
      dropNextWord = true
      continue
    }
    if (char === '&' || char === '|' || char === ';' || char === '\n') {
      const double = (char === '&' || char === '|' || char === ';') && next === char
      endSegment(double ? char + char : char)
      index += double ? 2 : 1
      continue
    }
    if (char === '(' || char === ')') {
      grouped = true
      endSegment(';')
      index += 1
      continue
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      endWord()
      index += 1
      continue
    }
    const target = word()
    if (char === '$' || '*?['.includes(char) || (char === '~' && target.text === '')) target.dynamic = true
    target.text += char
    index += 1
  }
  endSegment('')
  return { segments, nested, grouped }
}
