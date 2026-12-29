/**
 * One chat turn end to end: choose an account, open a run, issue the hook
 * token, spawn behind the start gate, and fall through to the next account
 * when one is blocked (usage limit, rate limit, login, missing CLI).
 *
 * How the CLI is configured (hook settings, codex overrides, folder) is
 * injected as `spawnPlan`, so this file holds the account rules only.
 *
 * With failover on (`chats`), a task's Claude chat is restored from the
 * shared database before the turn when this laptop's copy is older, and
 * saved after a reply, before the scheduler records the turn
 * (src/failover/chats.ts).
 */

import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import type { InvocationContext } from '../engine/hook-bridge.js'
import type { ChatSync, RestoreResult } from '../failover/chats.js'
import { createRun, finishRun, startRun } from '../runs/store.js'
import { chooseAccount, COOLDOWN_MS, orderForSubject, type Account, type AccountClient, type CooldownStore } from './accounts.js'
import { modelClient, type ThreadChoice } from './model-choice.js'
import { isFreeAccount } from './free-model.js'
import { chatTranscriptPath } from './prompt.js'
import type { TurnRequestContext, TurnResult } from './scheduler.js'
import { runWorkerTurn, type HandedReply, type TurnOutcome, type TurnRequest } from './worker.js'

/** codex's own default home, used when the chosen codex account is the default login. */
export const DEFAULT_CODEX_HOME = join(homedir(), '.codex')

/** What the CLI needs for one spawn on one account: binary, args, env, cwd. Built per account and per invocation token. */
export type SpawnPlan = Pick<TurnRequest, 'bin' | 'args' | 'cwd' | 'env' | 'input'> & {
  /** Cleanup after the turn (temp files, the per-task proxy stays). */
  dispose?: () => Promise<void>
}

/**
 * A turn that must not start on this login: a stored env it needs cannot be
 * read here (src/worker-env/sessions.ts), or the login cannot name the model
 * the thread asks for.
 */
export type SpawnRefusal = { kind: 'env_unreadable'; reason: string } | { kind: 'model_unavailable' }

/**
 * Whose turn this is: the session, login and client binding it uses, and
 * what its CLI is started with. A task is one subject (taskSubject); a team
 * member's assignment is another, with its own session, login and lease.
 */
export type TurnSubject = {
  engineSessionId: string | null
  accountKey: string | null
  /** The Claude Code chat a task took over; a member has none. */
  chatSessionId: string | null
  /** A client asked for in the thread: its logins go first, the others after. */
  preference: AccountClient | null
  /** Only this client's logins are used; when all are out, the turn waits. */
  client: AccountClient | null
  model: string | null
  /** What an owner asked for in the thread, over the model above; a team member and a reminder have none. */
  choice?: ThreadChoice
  /** The folder the CLI runs in; null for the task's own. */
  cwd: string | null
  /** The appended system prompt; null for the thread agent's brief. */
  brief: string | null
  /** Starts the CLI with no MCP servers. */
  noMcp: boolean
  /** A member's assignment, carried in its hook token. */
  assignment?: { id: string; leaseGeneration: number }
}

/** Today's single agent: the task's own session and login, any client, its own folder and brief. */
export function taskSubject(task: TurnRequestContext['task']): TurnSubject {
  return {
    engineSessionId: task.engineSessionId,
    accountKey: task.accountKey,
    chatSessionId: task.chatSessionId,
    preference: preferenceOf(task.agentPreference),
    client: null,
    model: null,
    choice: { model: task.agentModel, effort: task.agentEffort },
    cwd: null,
    brief: null,
    noMcp: false,
  }
}

/**
 * A reminder's read-only task: the task's own session, on Claude logins only,
 * with no MCP servers, whatever a project's lead would otherwise make it.
 * The tool limits (the guard and the all-tools hook) are built for Claude.
 */
export function readOnlySubject(task: TurnRequestContext['task']): TurnSubject {
  return { ...taskSubject(task), preference: null, client: 'claude', choice: { model: null, effort: null }, noMcp: true }
}

export type SpawnPlanParams = {
  /** Today's Codex model for this login, when the subject names none. */
  codexModel?: string
  context: TurnRequestContext
  subject: TurnSubject
  account: Account
  hookToken: string
  resume: string | undefined
  /** The chosen login is a free one: Claude only, no MCP servers, every tool guarded. */
  freeModel?: boolean
}

export type TurnRunnerDeps = {
  pool: Pool
  readAccounts: () => Promise<Account[]>
  cooldowns: CooldownStore
  isCodexEligible: (account: Account) => Promise<boolean>
  turnTimeoutMs: number
  /** `autonomous.free_accounts`: turns on these logins are limited. */
  freeAccounts?: readonly string[]
  maxResumeTranscriptBytes?: number
  issueToken: (context: InvocationContext) => string
  revokeToken: (token: string) => void
  spawnPlan: (params: SpawnPlanParams) => Promise<SpawnPlan | SpawnRefusal>
  /** Injected for tests; production runs the real CLI. */
  runTurn?: (request: TurnRequest) => Promise<TurnOutcome>
  /** Injected for tests; production reads the account's real projects folder. */
  projectsDir?: (account: Account) => Promise<string | null>
  /** Saves and restores a task's Claude chat for the other laptop; absent with failover off. */
  chats?: ChatSync
}

/** The folder a turn's CLI runs in: a member's worktree, the task's chat folder, or the home folder for a task made before chat folders. */
export function turnCwd(context: TurnRequestContext, subject: TurnSubject): string {
  return subject.cwd ?? context.task.chatCwd ?? (process.env.HOME ?? '/')
}

/** The default Claude login, whose projects folder holds a chat relay took over. */
const DEFAULT_CLAUDE: Account = { key: 'claude', client: 'claude', configDir: null, env: {} }

/** The real folder a Claude login keeps its chats in; logins that share it can resume each other's chats. */
async function claudeProjects(account: Account): Promise<string | null> {
  if (account.client !== 'claude') return null
  return realpath(join(account.configDir ?? join(homedir(), '.claude'), 'projects')).catch(() => null)
}

/**
 * Resumes on the account that owns the session, on any Claude login sharing
 * its projects folder, or on any Claude login the saved chat was just
 * restored into (`restored`), whichever laptop's login made it; anything
 * else starts fresh.
 */
async function resumeFor(deps: TurnRunnerDeps, subject: TurnSubject, account: Account, restored: boolean): Promise<string | undefined> {
  const { engineSessionId, accountKey, chatSessionId } = subject
  if (engineSessionId === null) return undefined
  if (accountKey === account.key || restored) return engineSessionId
  const projectsDir = deps.projectsDir ?? claudeProjects
  const mine = await projectsDir(account)
  if (mine === null) return undefined
  // A taken-over chat has no owning account until its first turn here.
  const owner = accountKey === null ? (engineSessionId === chatSessionId ? DEFAULT_CLAUDE : undefined) : (await deps.readAccounts()).find((candidate) => candidate.key === accountKey)
  if (owner !== undefined && (await projectsDir(owner)) === mine) return engineSessionId
  // After a codex turn, Claude goes back to the taken-over chat. A rejected resume clears engineSessionId, so this never retries it.
  if (chatSessionId !== null && (await projectsDir(DEFAULT_CLAUDE)) === mine) return chatSessionId
  return undefined
}

function preferenceOf(value: string | null): AccountClient | null {
  return value === 'claude' || value === 'codex' ? value : null
}

export async function runTurnOnPool(deps: TurnRunnerDeps, context: TurnRequestContext): Promise<TurnResult> {
  // Bound here, where every turn passes, so no caller's subject can lift a read-only task's limits.
  const own = context.task.readOnly ? readOnlySubject(context.task) : (context.subject ?? taskSubject(context.task))
  // A model the thread asks for picks the client, over a team's own.
  const wanted = own.choice?.model ?? null
  const subject = wanted === null ? own : { ...own, client: modelClient(wanted) }
  const noLogin = (name: string): TurnResult => ({ kind: 'no_account', wakeAtMs: null, reason: `No login could run ${name} just now. Write again to retry, or name another, like \`model: sonnet\` or \`model: default\`.` })
  // A name the policy no longer places must not run on either client's default.
  if (wanted !== null && subject.client === null) return noLogin(wanted)
  const chosen = wanted !== null || (own.choice?.effort ?? null) !== null
  const pool = await deps.readAccounts()
  // The account holding the session goes first, so a resume stays possible.
  const ordered = orderForSubject(pool, subject)
  const owner = ordered.find((account) => account.key === subject.accountKey)
  const free = (account: Account): boolean => isFreeAccount(account.key, pool, deps.freeAccounts)
  // The guard only covers Claude, so a free Codex login is never used; no free login can honour settings a thread asks for.
  const accounts = (owner ? [owner, ...ordered.filter((account) => account !== owner)] : ordered).filter((account) => !(free(account) && (account.client === 'codex' || chosen)))
  /** Logins that cannot run the asked model. */
  const unable = new Set<string>()
  const notes: string[] = []
  const tried: string[] = []

  for (;;) {
    const choice = await chooseAccount(accounts, { cooldowns: deps.cooldowns, isCodexEligible: deps.isCodexEligible, exclude: tried })
    if (choice.kind === 'none') {
      // From every login, the ones blocked in this run too, which chooseAccount leaves out.
      const wakeAtMs = await earliestFree(deps.cooldowns, accounts.filter((account) => !unable.has(account.key)))
      if (wakeAtMs === null && wanted !== null) return noLogin(wanted)
      const when = wakeAtMs === null ? 'no account is usable' : `the next account frees up at ${new Date(wakeAtMs).toISOString()}`
      const which = subject.client === null ? 'agent account' : `${subject.client} login`
      return { kind: 'no_account', wakeAtMs, reason: `Every ${which} is cooling down or unavailable; ${when}. I will continue then.` }
    }
    const account = choice.account
    tried.push(account.key)
    if (subject.accountKey !== null && subject.accountKey !== account.key && tried.length === 1) {
      notes.push(`Continuing on ${account.key} (${account.client}); ${subject.accountKey} is not available.`)
    }

    const result = await invokeOnce(deps, withSentSoFar(context), subject, account, free(account))
    if (result.outcome.kind === 'account_blocked') {
      // A login that lacks the asked model is still fine for every other thread.
      if (wanted !== null && result.outcome.reason === 'model_unsupported') unable.add(account.key)
      else await deps.cooldowns.coolDown(account.key, Date.now() + COOLDOWN_MS[result.outcome.reason])
      notes.push(`${account.key} is blocked (${result.outcome.reason.replace('_', ' ')}); trying the next account.`)
      continue
    }
    return { kind: 'outcome', outcome: result.outcome, accountKey: account.key, runId: result.runId, notes }
  }
}

/** When the first of `accounts` that is cooling down frees up, or null when none is. */
async function earliestFree(cooldowns: CooldownStore, accounts: readonly Account[]): Promise<number | null> {
  const waits = (await Promise.all(accounts.map((account) => cooldowns.cooldownUntil(account.key)))).filter((until) => until !== null)
  return waits.length === 0 ? null : Math.min(...waits)
}

/** A fallback account repeats what an earlier attempt was sent mid-turn, so those messages are not lost with it. */
function withSentSoFar(context: TurnRequestContext): TurnRequestContext {
  const sent = context.sentSoFar?.() ?? ''
  if (sent === '') return context
  const freshPrompt = context.freshPrompt
  return { ...context, prompt: `${context.prompt}\n\n${sent}`, ...(freshPrompt ? { freshPrompt: async () => `${await freshPrompt()}\n\n${sent}` } : {}) }
}

type InvokeResult = { outcome: TurnOutcome; runId: string }

/** One turn on one account, recorded as a run. */
async function invokeOnce(deps: TurnRunnerDeps, context: TurnRequestContext, subject: TurnSubject, account: Account, freeModel: boolean): Promise<InvokeResult> {
  const { task } = context
  const run = await createRun(deps.pool, { workspaceId: task.workspaceId, sessionId: task.sessionId, principalId: task.requesterPrincipalId })
  const token = deps.issueToken({
    workspaceId: task.workspaceId,
    taskId: task.id,
    runId: run.id,
    leaseGeneration: context.lease.generation,
    ...(subject.assignment ? { assignment: { ...subject.assignment } } : {}),
    ...(freeModel ? { freeModel } : {}),
  })
  let outcome: TurnOutcome
  let plan: SpawnPlan | undefined
  // Chat saves for the other laptop, one after another: one per reply handed out mid-turn, then the end-of-turn one.
  let saves: Promise<void> = Promise.resolve()
  try {
    await startRun(deps.pool, run.id)
    const restored = await restoreChat(deps, context, subject, account)
    // A newer chat is stored but could not be put in place: resuming this laptop's older copy would drop the other laptop's turns.
    const resumable = restored === 'failed' ? undefined : await resumeFor(deps, subject, account, restored === 'current')
    const rotated = resumable !== undefined && context.freshPrompt !== undefined && (await transcriptTooLarge(deps, context, subject, account, resumable))
    const resume = rotated ? undefined : resumable
    // A turn that cannot resume its own session needs the thread so far: a fresh session, or the taken-over chat after another session's turns.
    const fresh = resume !== subject.engineSessionId && context.freshPrompt ? { ...context, prompt: `${rotated ? `${ROTATED_NOTE}\n\n` : ''}${await context.freshPrompt()}` } : context
    const planned = await deps.spawnPlan({ context: fresh, subject, account, hookToken: token, ...(freeModel ? { freeModel } : {}), resume })
    if ('kind' in planned) {
      // Nothing ran; the messages stay pending and the scheduler retries (README, "Envs for Relay's sessions").
      await finishRun(deps.pool, run.id, 'cancel').catch(() => undefined)
      if (planned.kind === 'model_unavailable') return { outcome: { kind: 'account_blocked', reason: 'model_unsupported', stderrTail: '' }, runId: run.id }
      return { outcome: { kind: 'not_started', envUnreadable: planned.reason }, runId: run.id }
    }
    plan = planned
    const cwd = plan.cwd
    // A reply already in the thread is saved for the other laptop too, so a long-running chat is not hours stale there.
    const handOutReply = (post: NonNullable<TurnRequestContext['onReply']>) => (reply: HandedReply): void => {
      post({ ...reply, accountKey: account.key })
      saves = saves.then(() => saveChat(deps, context, subject, account, reply.sessionId, cwd))
    }
    outcome = await (deps.runTurn ?? runWorkerTurn)({
      account,
      bin: plan.bin,
      args: plan.args,
      cwd: plan.cwd,
      env: plan.env,
      ...(plan.input !== undefined ? { input: plan.input } : {}),
      ...(context.inbox ? { inbox: context.inbox } : {}),
      ...(context.onReply ? { onReply: handOutReply(context.onReply) } : {}),
      ...(context.onSession ? { onSession: (sessionId: string) => context.onSession?.({ sessionId, accountKey: account.key }) } : {}),
      timeoutMs: deps.turnTimeoutMs,
      signal: context.signal,
      recordWorker: context.recordWorker,
    })
  } catch (error) {
    await finishRun(deps.pool, run.id, 'fail').catch(() => undefined)
    throw error
  } finally {
    deps.revokeToken(token)
    await plan?.dispose?.()
  }
  await saves
  if (outcome.kind === 'reply' && plan !== undefined) await saveChat(deps, context, subject, account, outcome.sessionId, plan.cwd)
  const runOutcome = outcome.kind === 'reply' ? 'succeed' : outcome.kind === 'stopped' || outcome.kind === 'not_started' ? 'cancel' : 'fail'
  await finishRun(deps.pool, run.id, runOutcome).catch(() => undefined)
  return { outcome, runId: run.id }
}

const ROTATED_NOTE = "This is a fresh session continuing this thread: the earlier chat grew too large to resume. Read your memory and the thread below for context; search an earlier transcript with grep if you need a detail, never read it whole."

async function transcriptTooLarge(deps: Pick<TurnRunnerDeps, 'maxResumeTranscriptBytes' | 'projectsDir'>, context: TurnRequestContext, subject: TurnSubject, account: Account, sessionId: string): Promise<boolean> {
  const limit = deps.maxResumeTranscriptBytes ?? 0
  if (limit <= 0) return false
  const projectsDir = await (deps.projectsDir ?? claudeProjects)(account)
  if (projectsDir === null) return false
  const size = await stat(chatTranscriptPath(sessionId, turnCwd(context, subject), projectsDir)).then((info) => info.size, () => 0)
  return size > limit
}

/** Only a task's own Claude chat is shared: a member's session and a Codex chat stay on their laptop. */
async function sharedChatDir(deps: TurnRunnerDeps, subject: TurnSubject, account: Account): Promise<string | null> {
  if (deps.chats === undefined || subject.assignment !== undefined || account.client !== 'claude') return null
  return (deps.projectsDir ?? claudeProjects)(account)
}

async function restoreChat(deps: TurnRunnerDeps, context: TurnRequestContext, subject: TurnSubject, account: Account): Promise<RestoreResult> {
  if (subject.engineSessionId === null) return 'none'
  const projectsDir = await sharedChatDir(deps, subject, account)
  if (projectsDir === null || deps.chats === undefined) return 'none'
  return deps.chats.restore({ taskId: context.task.id, sessionId: subject.engineSessionId, cwd: turnCwd(context, subject), projectsDir })
}

async function saveChat(deps: TurnRunnerDeps, context: TurnRequestContext, subject: TurnSubject, account: Account, sessionId: string, cwd: string): Promise<void> {
  const projectsDir = await sharedChatDir(deps, subject, account)
  if (projectsDir === null || deps.chats === undefined) return
  await deps.chats.save({ taskId: context.task.id, workspaceId: context.task.workspaceId, sessionId, cwd, projectsDir })
}
