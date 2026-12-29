/**
 * The scheduler: a timer loop in the daemon that leases due tasks (one per
 * Slack thread) and runs one chat turn for each, with the lease renewed
 * while the turn runs. Inbound handling never runs a worker; it only wakes
 * this loop.
 *
 * Fencing: every task write names the lease it holds. A holder whose renewal
 * fails kills its own worker tree at once and discards that turn's reply.
 * Before any holder opens a start gate on a task that still records a
 * worker, it kills that process group and waits for it to exit (one
 * takeover procedure for startup and for an ordinary lease expiry), so two
 * workers never run for one task.
 *
 * Failover (README, "Failover"): both laptops tick. A tick takes a task only
 * when it may run here (src/failover/ownership.ts: its thread's own laptop,
 * or the default laptop when that one is not ready), checked inside the
 * lease grab. `setPaused(true)` stops new turns while the other laptop
 * migrates; running ones carry on. A laptop signals and waits only on its own workers;
 * a turn a gone laptop left mid-way is marked interrupted and its thread told
 * once (markInterruptedTasks).
 *
 * A message that arrives while a Claude turn runs is sent into that turn
 * (`TurnInbox`) and counted as read with it; on codex it waits for the
 * next turn.
 *
 * What a turn and its side effects do (spawning a CLI on an account,
 * downloading files, settling approvals) is injected, so this file holds
 * only the scheduling rules.
 */

import { execFileSync } from 'node:child_process'
import type { Pool, PoolClient } from 'pg'
import type { ChatAction, ChatRef } from '../chat/contract.js'
import type { Logger } from '../obs/logger.js'
import { untilDatabaseAnswers } from '../db/offline.js'
import { keepClaimRenewed } from '../failover/claim-renewal.js'
import type { Placement } from '../failover/ownership.js'
import { ALWAYS_ACTIVE, type FailoverGate } from '../failover/types.js'
import { killProcessGroup, processGroupAlive } from '../process/gated-spawn.js'
import { scrubSecrets } from '../secrets/scrubber.js'
import { hiddenNote, type Names } from '../chat/slack/directory-text.js'
import { buildTurnPrompt, renderNewMessages } from './prompt.js'
import {
  acquireLease,
  listOpenTasks,
  clearWorker,
  consumeTurnInput,
  inTransaction,
  isOwnWorker,
  listDueWakeups,
  listTasksWithWorker,
  loadTask,
  markInterruptedTasks,
  markTaskPaused,
  markTaskStopped,
  parkTask,
  recordWorker,
  releaseLease,
  noteCutOff,
  renewLease,
  requestCancel,
  updateTask,
  type AutonomousTask,
  guestNote,
  guestPlace,
  guestReplyPrefix,
  type Lease,
  type PauseResult,
  type TaskUpdate,
} from './store.js'
import { heldByLiveDaemon, leftByDeadDaemon } from '../daemon/live-claim.js'
import type { HandedReply, TurnInbox, TurnOutcome } from './worker.js'
import type { TurnSubject } from './turn-runner.js'
import type { TeamHooks } from '../teams/types.js'
import { splitForSlack } from '../chat/slack/split.js'
import { extractStatus } from '../tasks/status-marker.js'
import { reportStatus } from '../tasks/status-store.js'
import { deliverTerminalReplies, refuseTerminalReplies } from '../tasks/terminal-replies.js'

export const DEFAULT_LEASE_TTL_MS = 60_000
export const DEFAULT_TICK_MS = 2_000
const GROUP_EXIT_POLL_MS = 50
const GROUP_EXIT_TIMEOUT_MS = 10_000
const RETRY_LATER_MS = 30_000

/** The one note a thread gets when the laptop running its turn went quiet mid-turn. */
/** Relay's note to a chat whose turn was cut off by Relay stopping: its progress is in its own session. */
export const CUT_OFF_NOTE = 'Relay stopped while you were working. Your progress so far is in this chat: check where you got to and carry on, without redoing finished steps or repeating remote writes.'

export const INTERRUPTED_NOTE = 'The laptop running this went offline mid-turn; mention me to continue.'

export type TurnRequestContext = {
  task: AutonomousTask
  lease: Lease
  prompt: string
  /** The prompt for a turn that cannot resume a session: `prompt` plus the Slack thread so far. Built only when needed. */
  freshPrompt?: () => Promise<string>
  signal: AbortSignal
  /** Fenced write of the worker's pid before its gate opens. */
  recordWorker: (pid: number, pgid: number) => Promise<boolean>
  /** Whose turn this is; omitted for the task's own (taskSubject). */
  subject?: TurnSubject
  /** Set by a worker that takes input while it runs. */
  inbox?: TurnInbox
  /** The messages already sent into this turn, rendered, for an account fallback to repeat in its prompt; '' when none. */
  sentSoFar?: () => string
  /** Set by a scheduler that posts each reply as soon as the worker hands it out (worker.ts `onReply`). */
  onReply?: (reply: HandedReply & { accountKey: string }) => void
  /** The chat's session as soon as it starts, for resuming it after a cut-off. */
  onSession?: (session: { sessionId: string; accountKey: string }) => void
}

export type TurnResult =
  | { kind: 'outcome'; outcome: TurnOutcome; accountKey: string; runId: string; notes: readonly string[] }
  /** Every account is cooling down or ineligible. */
  | { kind: 'no_account'; wakeAtMs: number | null; reason: string }

/** Everything outside scheduling that a step needs. */
export interface SchedulerEffects {
  runTurn(context: TurnRequestContext): Promise<TurnResult>
  /** Downloads the task's pending files; returns lines for the thread about skipped ones. */
  downloadFiles(task: AutonomousTask, lease: Lease): Promise<readonly string[]>
  /** Applies resolved approvals and expiries; returns notes for the next turn. */
  settleApprovals(task: AutonomousTask, lease: Lease): Promise<void>
  /** Stop's cleanup: cancels requested and approved operations and expires their approvals. */
  cleanupStopped(task: AutonomousTask): Promise<void>
  /** Once per tick: expires overdue approvals and wakes the tasks that wait on them. */
  sweep(): Promise<void>
  /** The thread's messages before `beforeTs`, rendered for the worker; null when there are none or they cannot be read. */
  threadHistory?(task: AutonomousTask, beforeTs: string | null): Promise<string | null>
  /** Sends `text` into a terminal chat open on the task's session; false when none is open or it was not delivered. */
  deliverToOpenChat?(task: AutonomousTask, text: string): Promise<boolean>
  /** The saved Slack names; undefined when they cannot be read, which never stops a turn. */
  names?(): Promise<Names | undefined>
  /**
   * True when the env the running worker started with is no longer current
   * (src/worker-env/sessions.ts); its new messages then wait for the next
   * worker. A check that throws holds them too.
   */
  envChanged?(task: AutonomousTask): Promise<boolean>
  /**
   * The task as its turn runs on this laptop: its stored folder mapped to
   * this laptop's home, or moved when missing here. Null when no turn can run
   * (the thread was asked for a folder); the step then sleeps until the next
   * message. Without it the stored folder is used as is.
   */
  placeTurn?(task: AutonomousTask, lease: Lease): Promise<AutonomousTask | null>
}

export type SchedulerDeps = {
  pool: Pool
  workspaceId: string
  /** This daemon's lease owner name. */
  owner: string
  /** Queues an action, inside `executor`'s transaction when given; for a post, returns its dispatch id, which a later post can name as `after`. */
  post: (action: ChatAction, executor?: PoolClient) => Promise<string>
  /** Where the task's thread replies go. */
  replyRef: (task: AutonomousTask) => Promise<ChatRef>
  /** Re-reads the kill switch (an engage from the CLI) and answers whether it is engaged. */
  isKillSwitchEngaged: () => Promise<boolean>
  effects: SchedulerEffects
  /** The project teams' members: run each tick, stopped with the daemon, killed by the kill switch, recovered at startup. */
  team?: TeamHooks
  log: Logger
  leaseTtlMs?: number
  tickMs?: number
  /** Whether this laptop may start work, and its name on the workers it starts; ALWAYS_ACTIVE when failover is off. */
  failover?: FailoverGate
}

export type Scheduler = {
  /** Starts nothing from now on; running turns carry on (the daemon is handing over). */
  retire(): Promise<void>
  busy(): boolean
  start(): Promise<void>
  /** Runs one pass now (the router calls it through wake()). */
  wake(): void
  /** Stops (true) or resumes (false) starting new turns, for the other laptop's migration; running turns carry on. */
  setPaused(paused: boolean): Promise<void>
  /** Kills every running worker tree, then releases leases. */
  stop(): Promise<void>
  /** For tests: one pass, awaited. */
  tick(): Promise<void>
}

/**
 * Kills a recorded worker's group when it is still ours, and waits for it to
 * exit. A worker another laptop recorded is never signalled: a pgid means
 * nothing here, and holding the task's lease already shows that laptop's
 * turn is over (a cut-off one is markInterruptedTasks').
 */
export async function takeOverWorker(pool: Pool, task: Pick<AutonomousTask, 'id' | 'workerPgid' | 'workerHost'>, host: string | null = null): Promise<boolean> {
  const pgid = task.workerPgid
  if (pgid === null || !isOwnWorker(task.workerHost, host)) return true
  if (!(await killWorkerGroup(pgid))) return false
  await clearWorker(pool, task.id, pgid)
  return true
}

/** Kills a recorded worker's process group when it is still one of relay's workers, and waits for it to exit; false when it would not. */
export async function killWorkerGroup(pgid: number): Promise<boolean> {
  if (!processGroupAlive(pgid) || !looksLikeWorker(pgid)) return true
  killProcessGroup(pgid)
  const deadline = Date.now() + GROUP_EXIT_TIMEOUT_MS
  while (processGroupAlive(pgid)) {
    if (Date.now() > deadline) return false
    killProcessGroup(pgid)
    await new Promise((resolve) => setTimeout(resolve, GROUP_EXIT_POLL_MS))
  }
  return true
}

/**
 * A reused pgid that is not one of relay's gated workers is never signalled.
 * Every member of the group is checked, because the leader may have exited
 * while its children survive.
 */
function looksLikeWorker(pgid: number): boolean {
  try {
    const members = execFileSync('pgrep', ['-g', String(pgid)], { encoding: 'utf8' }).split('\n').filter((pid) => /^\d+$/.test(pid))
    if (members.length === 0) return false
    const commands = execFileSync('ps', ['-o', 'command=', '-p', members.join(',')], { encoding: 'utf8' })
    return /read -r go|claude|codex/.test(commands)
  } catch {
    return false
  }
}

/**
 * Stop for an autonomous task: durable cancel first (every later lease,
 * spawn, hook decision and dispatch checks it), then the worker tree, the
 * operations, and the final phase.
 */
export async function stopAutonomousTask(pool: Pool, effects: Pick<SchedulerEffects, 'cleanupStopped'>, taskId: string, host: string | null = null): Promise<AutonomousTask | undefined> {
  const cancelled = await requestCancel(pool, taskId)
  if (!cancelled) return undefined
  // Another laptop's worker is fenced by markTaskStopped's new generation: its own lease renewal fails (now, or once it is back online) and it kills its worker there.
  if (cancelled.workerPgid !== null && isOwnWorker(cancelled.workerHost, host)) killProcessGroup(cancelled.workerPgid)
  else if (cancelled.workerPgid !== null) await clearWorker(pool, taskId, cancelled.workerPgid, cancelled.workerHost)
  const stopped = await markTaskStopped(pool, taskId)
  if (stopped) await effects.cleanupStopped(stopped)
  return stopped
}

/**
 * Stop for an autonomous task that stays open: the same durable cancel,
 * worker kill and cleanup as stopAutonomousTask, then markTaskPaused instead
 * of the final "stopped" phase, so the thread's next message carries on.
 *
 * The cancel flag stays set until the worker group has exited and the
 * cleanup (team members, operations, approvals) is done, because clearing it
 * is what lets every later lease, spawn and dispatch through again. A worker
 * that will not exit leaves nothing safe to reopen, so the task is ended
 * instead, exactly as "relay end" would.
 */
export async function pauseAutonomousTask(pool: Pool, effects: Pick<SchedulerEffects, 'cleanupStopped'>, taskId: string, stoppedAt: string, host: string | null = null): Promise<PauseResult> {
  const existing = await loadTask(pool, taskId)
  if (!existing) return { kind: 'missing' }
  if (existing.phase === 'stopped') return { kind: 'ended' }
  const cancelled = await requestCancel(pool, taskId)
  if (!cancelled) return { kind: 'missing' }
  // Another laptop's worker is left to it: markTaskPaused's new generation fails its lease renewal (now, or once it is back online),
  // and it kills the worker there. Its record is cleared here, so this thread can carry on on this laptop meanwhile.
  if (cancelled.workerPgid !== null && !isOwnWorker(cancelled.workerHost, host)) await clearWorker(pool, taskId, cancelled.workerPgid, cancelled.workerHost)
  if (cancelled.workerPgid !== null && isOwnWorker(cancelled.workerHost, host)) {
    if (!(await killWorkerGroup(cancelled.workerPgid))) {
      await stopAutonomousTask(pool, effects, taskId, host)
      return { kind: 'ended' }
    }
    await clearWorker(pool, taskId, cancelled.workerPgid)
  }
  await effects.cleanupStopped(cancelled)
  return markTaskPaused(pool, taskId, stoppedAt)
}

export function createScheduler(deps: SchedulerDeps): Scheduler {
  const ttlMs = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS
  const tickMs = deps.tickMs ?? DEFAULT_TICK_MS
  const gate = deps.failover ?? ALWAYS_ACTIVE
  const running = new Map<string, { controller: AbortController; done: Promise<void> }>()
  let timer: NodeJS.Timeout | undefined
  let stopping = false
  let paused = false
  let retired = false
  let ticking: Promise<void> | undefined
  const placement = (): Placement => ({ host: gate.host, isDefault: gate.isDefault() })
  const terminalDeps = { pool: deps.pool, workspaceId: deps.workspaceId, post: deps.post, log: deps.log }
  // The env problem each thread was last told about, so a retry every 30 seconds does not repeat the note.
  const envNoted = new Map<string, string>()

  /** True when the running worker's env changed, or when that cannot be told: either way its new messages wait. */
  const envChanged = async (task: AutonomousTask): Promise<boolean> => {
    if (!deps.effects.envChanged) return false
    try {
      return await deps.effects.envChanged(task)
    } catch (error) {
      deps.log.warn({ err: error, taskId: task.id }, 'could not check the running worker\'s env; new messages wait for the next worker')
      return true
    }
  }

  const post = async (task: AutonomousTask, text: string): Promise<void> => {
    if (text.trim() === '') return
    await deps.post({ kind: 'post', ref: await deps.replyRef(task), text: scrubSecrets(text) })
  }

  async function tick(): Promise<void> {
    if (stopping) return
    if (await deps.isKillSwitchEngaged()) {
      for (const { controller } of running.values()) controller.abort()
      await refuseTerminalReplies(terminalDeps, placement(), 'the kill switch is engaged')
      // Members of every task, done and blocked ones included.
      await deps.team?.killAll()
      for (const task of await listOpenTasks(deps.pool, deps.workspaceId)) {
        const stopped = await stopAutonomousTask(deps.pool, deps.effects, task.id, gate.host)
        if (stopped) await post(stopped, 'Stopped: the kill switch is engaged.')
      }
      return
    }
    await sweepDeadWorkers()
    // Paused for the other laptop's migration: running turns carry on, nothing new starts.
    if (paused || retired) return
    await markInterrupted()
    await deps.effects.sweep()
    await deliverTerminalReplies(terminalDeps, placement())
    const due = await listDueWakeups(deps.pool, deps.workspaceId, placement())
    for (const task of due) {
      if (running.has(task.id) || stopping || paused || retired) continue
      const controller = new AbortController()
      const done = runStep(task.id, controller).catch((error: unknown) => {
        deps.log.error({ err: error, taskId: task.id }, 'autonomous step failed')
      })
      running.set(task.id, { controller, done: done.finally(() => running.delete(task.id)) })
    }
    if (!stopping && !paused && !retired) await deps.team?.tick()
  }

  /**
   * A turn that ends normally releases its lease but leaves its worker
   * recorded, and only a restart used to clear it, so a long-running daemon
   * piled up records of dead workers that held up migrations and failover
   * forever. Each pass clears this laptop's records whose
   * process group is gone and whose turn is not running here.
   */
  async function sweepDeadWorkers(): Promise<void> {
    for (const task of await listTasksWithWorker(deps.pool, deps.workspaceId)) {
      const pgid = task.workerPgid
      if (pgid === null || running.has(task.id) || !isOwnWorker(task.workerHost, gate.host) || processGroupAlive(pgid) || heldByLiveDaemon(task, gate.host)) continue
      // A daemon that was handing over died with this turn unfinished.
      if (leftByDeadDaemon(task, gate.host)) await noteCutOff(deps.pool, task.id, CUT_OFF_NOTE)
      await clearWorker(deps.pool, task.id, pgid, task.workerHost)
      deps.log.info({ taskId: task.id, pgid }, 'cleared the record of a worker that has exited')
    }
  }

  /** Turns a gone laptop left mid-way: fenced, parked and their thread told, each once, in one transaction. */
  async function markInterrupted(): Promise<void> {
    const host = gate.host
    if (host === null) return
    const tasks = await inTransaction(deps.pool, async (client) => {
      const interrupted = await markInterruptedTasks(client, deps.workspaceId, host)
      for (const task of interrupted) await deps.post({ kind: 'post', ref: await deps.replyRef(task), text: INTERRUPTED_NOTE }, client)
      return interrupted
    })
    for (const task of tasks) deps.log.warn({ taskId: task.id }, 'a turn was cut off on a laptop that went quiet; the thread was told')
  }

  async function runStep(taskId: string, controller: AbortController): Promise<void> {
    // A daemon that handed over still owns this turn, even where its claim has lapsed.
    const claimed = await loadTask(deps.pool, taskId)
    if (claimed && heldByLiveDaemon(claimed, gate.host)) return
    const lease = await acquireLease(deps.pool, taskId, deps.owner, ttlMs, placement())
    if (!lease) return
    let lost = false
    const stopRenewing = keepClaimRenewed({
      renew: () => renewLease(deps.pool, lease, ttlMs),
      ttlMs,
      onLost: () => {
        lost = true
        controller.abort()
      },
      onError: (error) => deps.log.warn({ err: error, taskId }, 'renewing a task claim failed; the turn carries on and renewing resumes once the database answers'),
    })
    try {
      const task = await loadTask(deps.pool, taskId)
      if (!task || task.leaseGeneration !== lease.generation) return
      if (!(await takeOverWorker(deps.pool, task, gate.host))) {
        deps.log.error({ taskId }, 'a recorded worker did not exit; not starting another')
        await updateTask(deps.pool, lease, { nextWakeupAt: new Date(Date.now() + RETRY_LATER_MS) })
        return
      }
      await step({ ...task, workerPid: null, workerPgid: null }, lease, controller.signal, () => lost)
    } finally {
      stopRenewing()
      if (!lost) await releaseLease(deps.pool, lease).catch(() => undefined)
    }
  }

  async function step(task: AutonomousTask, lease: Lease, signal: AbortSignal, isLost: () => boolean): Promise<void> {
    if (task.cancelRequestedAt !== null || task.phase === 'stopped') {
      await updateTask(deps.pool, lease, { nextWakeupAt: null })
      return
    }
    const skipped = await deps.effects.downloadFiles(task, lease)
    for (const line of skipped) await post(task, line)
    await deps.effects.settleApprovals(task, lease)
    const fresh = (await loadTask(deps.pool, task.id)) ?? task
    // The wakeup this step started on: one set after it (a message or an approval meanwhile) is kept.
    const dueAt = task.nextWakeupAt
    if (fresh.pendingEvents.length === 0 && fresh.pendingNotes.length === 0) {
      await consumeTurnInput(deps.pool, lease, { eventIds: [], notesRead: 0, dueAt })
      return
    }
    if (await deliveredToOpenChat(fresh, lease, dueAt)) return
    const placed = deps.effects.placeTurn ? await deps.effects.placeTurn(fresh, lease) : fresh
    if (placed === null) {
      await parkTask(deps.pool, lease, dueAt)
      return
    }
    await runTurn(placed, lease, dueAt, signal, isLost)
  }

  /**
   * A chat open in a terminal on this task's session gets the new messages
   * and answers them itself, so no headless worker runs on the same
   * transcript. Relay's notes stay pending for a headless turn: they are
   * about that worker's own requests.
   */
  async function deliveredToOpenChat(task: AutonomousTask, lease: Lease, dueAt: Date | null): Promise<boolean> {
    // A read-only task's messages go only to its own limited worker, never to a terminal chat without the limit.
    if (task.readOnly || !deps.effects.deliverToOpenChat || task.pendingEvents.length === 0) return false
    const fileOf = new Map(task.files.map((file) => [file.slackFileId, file]))
    const files = task.pendingEvents.flatMap((event) => event.fileIds.flatMap((id) => fileOf.get(id) ?? []))
    const names = await deps.effects.names?.()
    // An open chat gets no turn prompt, so what a channel hiding names asks of it goes with the messages.
    const note = hiddenNote(names, task.pendingEvents[0]?.ref.channel)
    const messages = renderNewMessages(task.pendingEvents, files, names)
    if (!(await deps.effects.deliverToOpenChat(task, note === null ? messages : `${note}\n\n${messages}`))) return false
    await consumeTurnInput(deps.pool, lease, { eventIds: task.pendingEvents.map((event) => event.id), notesRead: 0, dueAt })
    return true
  }

  async function runTurn(task: AutonomousTask, lease: Lease, dueAt: Date | null, signal: AbortSignal, isLost: () => boolean): Promise<void> {
    const consumed = task.pendingEvents.map((event) => event.id)
    const notesRead = task.pendingNotes.length
    const inbox: TurnInbox = { send: null }
    // Messages sent into the running turn, one write per entry: consumed by the first reply after the chat read them, or with the turn's last reply.
    const sent: SentIntoTurn = { events: [], files: [], writes: [] }
    const place = gate.host === null ? undefined : await guestPlace(deps.pool, task.sessionId)
    const notes = place === undefined ? task.pendingNotes : [guestNote(place), ...task.pendingNotes]
    const feeder = feedRunningTurn(task.id, lease, inbox, consumed, sent)
    const replies = postRepliesAsTheyCome(task, lease, { eventIds: consumed, notesRead, dueAt }, sent)
    let result: TurnResult
    let session: Promise<unknown> = Promise.resolve()
    try {
      const names = await deps.effects.names?.()
      const channel = (await deps.replyRef(task)).channel
      result = await deps.effects.runTurn({
        task,
        lease,
        prompt: buildTurnPrompt(task, notes, null, names, channel),
        freshPrompt: async () => buildTurnPrompt(task, notes, await deps.effects.threadHistory?.(task, firstPendingTs(task)) ?? null, names, channel),
        signal,
        recordWorker: (pid, pgid) => recordWorker(deps.pool, lease, pid, pgid, gate.host),
        inbox,
        sentSoFar: () => renderNewMessages(sent.events, sent.files, names),
        onReply: replies.add,
        onSession: ({ sessionId, accountKey }) => {
          session = updateTask(deps.pool, lease, { engineSessionId: sessionId, accountKey }).catch((error: unknown) => deps.log.warn({ err: error, taskId: task.id }, 'could not save the chat\'s session; a cut-off turn would start a new chat'))
        },
      })
    } finally {
      await feeder.stop()
      await replies.settled()
      await session
    }
    if (isLost()) return
    // The worker finished, maybe while the network was down: its writes wait for the database rather than lose the reply.
    let waitLogged = false
    const durably = <T>(write: () => Promise<T>): Promise<T> =>
      untilDatabaseAnswers(write, {
        giveUp: () => stopping || isLost(),
        onWait: (error) => {
          if (waitLogged) return
          waitLogged = true
          deps.log.warn({ err: error, taskId: task.id }, 'the turn finished but the database cannot be reached; its reply waits and is posted once it answers')
        },
      })
    // The turn's own messages and notes were consumed with the first reply posted; only messages sent in later are left.
    const handed = replies.consumedInput()

    if (result.kind === 'no_account') {
      await durably(() => post(task, result.reason))
      // A message that arrived during the run, say with another model, still wakes the task at once.
      await durably(() => parkTask(deps.pool, lease, dueAt, result.wakeAtMs === null ? null : new Date(result.wakeAtMs)))
      return
    }
    // Account fallbacks are relay's business, not the thread's.
    for (const note of result.notes) deps.log.info({ taskId: task.id }, note)

    const outcome = result.outcome
    if (outcome.kind !== 'not_started' || outcome.envUnreadable === undefined) envNoted.delete(task.id)
    switch (outcome.kind) {
      case 'reply':
        await durably(() => finishTurn(task, lease, { eventIds: [...consumed, ...sent.events.map((event) => event.id)], notesRead: handed ? 0 : notesRead, dueAt }, { engineSessionId: outcome.sessionId, accountKey: result.accountKey }, [...replies.unposted(), outcome.text].filter((part) => part.trim() !== '').join('\n\n'), replies.lastPostId()))
        return
      case 'resume_rejected':
        // The next turn starts a fresh session with the same pending events.
        await durably(() => updateTask(deps.pool, lease, { engineSessionId: null, nextWakeupAt: 'now' }))
        return
      case 'not_started':
      case 'account_blocked':
        // A stored env that cannot be read: the thread hears it once, the messages stay pending, and the turn is retried.
        if (outcome.kind === 'not_started' && outcome.envUnreadable !== undefined && envNoted.get(task.id) !== outcome.envUnreadable) {
          envNoted.set(task.id, outcome.envUnreadable)
          const note = envUnreadableNote(outcome.envUnreadable)
          await durably(() => post(task, note))
        }
        await durably(() => updateTask(deps.pool, lease, { nextWakeupAt: new Date(Date.now() + RETRY_LATER_MS) }))
        return
      case 'stopped':
        // A reply the chat wrote before it was stopped, whose post failed, still reaches the thread, with the messages it answered.
        await durably(() => replies.flushUnposted())
        // Stopped by Relay going down, not by anyone: the same chat carries on at the next start.
        if (stopping) await durably(() => noteCutOff(deps.pool, task.id, CUT_OFF_NOTE))
        return
      case 'failed':
        // The turn's own messages are dropped with the failure, so the next message starts clean instead of looping.
        // Messages sent into it mid-turn stay pending: the failed worker may never have read them.
        await durably(() => finishTurn(task, lease, { eventIds: consumed, notesRead, dueAt }, {}, `That turn failed: ${outcome.reason}`))
        return
    }
  }

  /**
   * While a turn runs, sends the thread's new messages into it every tick
   * and records them in `sent`. A message waits until its files are
   * downloaded. Nothing is sent while `inbox.send` is null: before the gate,
   * after the result, and for codex.
   */
  function feedRunningTurn(
    taskId: string,
    lease: Lease,
    inbox: TurnInbox,
    consumed: readonly string[],
    sent: SentIntoTurn,
  ): { stop(): Promise<void> } {
    let feeding: Promise<void> | undefined
    const feed = async (): Promise<void> => {
      if (inbox.send === null) return
      const isNew = (event: AutonomousTask['pendingEvents'][number]): boolean => !consumed.includes(event.id) && !sent.events.some((done) => done.id === event.id)
      const current = await loadTask(deps.pool, taskId)
      if (!current?.pendingEvents.some(isNew)) return
      // A changed or removed env must not reach these messages: they stay pending for a worker started with the current one.
      if (await envChanged(current)) {
        inbox.send = null
        return
      }
      if (current.files.some((file) => file.status === 'pending')) {
        for (const line of await deps.effects.downloadFiles(current, lease)) await post(current, line)
      }
      const fresh = (await loadTask(deps.pool, taskId)) ?? current
      const fileOf = new Map(fresh.files.map((file) => [file.slackFileId, file]))
      // A message that changed the model or effort, and all after it, wait for a run started with them.
      const waiting = fresh.pendingEvents.filter(isNew)
      const change = waiting.findIndex((event) => event.newSettings === true)
      // A file that arrived after the download is still pending: its message waits for the next tick.
      const events = (change === -1 ? waiting : waiting.slice(0, change)).filter((event) => event.fileIds.every((id) => fileOf.get(id)?.status !== 'pending'))
      if (events.length === 0) return
      const files = events.flatMap((event) => event.fileIds.flatMap((id) => fileOf.get(id) ?? []))
      const text = renderNewMessages(events, files, await deps.effects.names?.())
      if (!inbox.send?.(text)) return
      sent.writes.push({ text, eventIds: events.map((event) => event.id), read: false })
      sent.events.push(...events)
      sent.files.push(...files)
    }
    const timer = setInterval(() => {
      if (feeding) return
      feeding = feed()
        .catch((error: unknown) => deps.log.error({ err: error, taskId }, 'could not send a message into the running turn'))
        .finally(() => {
          feeding = undefined
        })
    }, tickMs)
    timer.unref()
    return {
      async stop() {
        clearInterval(timer)
        await feeding
      },
    }
  }

  /**
   * Records the turn, marks its input read and queues its reply in one
   * transaction, all fenced by the lease: a crash loses none of them, and a
   * holder whose lease was taken over posts nothing.
   */
  /**
   * Records the turn, consumes its input and posts its text in one
   * transaction; nothing is posted without the lease. `after` chains the post
   * behind an earlier reply of the same turn. Returns the last post's id.
   */
  async function finishTurn(task: AutonomousTask, lease: Lease, input: Parameters<typeof consumeTurnInput>[2], update: TaskUpdate, reply: string, after?: string): Promise<string | undefined> {
    const ref = await deps.replyRef(task)
    let { text, report } = extractStatus(reply)
    // A guest turn's first reply of the turn says whose thread this is (README, "Failover").
    if (after === undefined && text.trim() !== '' && gate.host !== null) {
      const place = await guestPlace(deps.pool, task.sessionId)
      if (place !== undefined) text = `${guestReplyPrefix(place)}\n\n${text}`
    }
    return inTransaction(deps.pool, async (client) => {
      if (Object.keys(update).length > 0 && !(await updateTask(client, lease, update))) return undefined
      if (!(await consumeTurnInput(client, lease, input))) return undefined
      // After the input is consumed, so a report survives only when nothing newer still waits.
      if (report !== null) await reportStatus(client, task.sessionId, report)
      if (text.trim() === '') return undefined
      // A whole turn's text can pass one Slack message's limit: post it in parts, each sent only after the one before it.
      let last = after
      for (const part of splitForSlack(scrubSecrets(text))) {
        last = await deps.post({ kind: 'post', ref, text: part, markdown: true, ...(last !== undefined ? { after: last } : {}) }, client)
      }
      return last
    })
  }

  /**
   * Posts each reply a Claude turn hands out while its process still runs
   * (a background subagent or command keeps it alive), one after another and
   * in order. The first one also records the session and consumes the turn's
   * own messages and notes, so a kill or restart later neither loses the
   * session nor answers them twice. A message sent in mid-turn is consumed by
   * the first reply after the chat read it (`reply.read`, matched to the
   * oldest write with that exact text); one it never read stays pending
   * until the turn ends. A reply whose post failed is kept (`unposted`) with
   * the messages it answered, and posted with the next one, the turn's last
   * text, or `flushUnposted` when the turn is stopped.
   */
  function postRepliesAsTheyCome(task: AutonomousTask, lease: Lease, input: Parameters<typeof consumeTurnInput>[2], sent: SentIntoTurn): { add(reply: HandedReply & { accountKey: string }): void; settled(): Promise<void>; lastPostId(): string | undefined; consumedInput(): boolean; unposted(): string[]; flushUnposted(): Promise<void> } {
    let queue: Promise<void> = Promise.resolve()
    let last: string | undefined
    let consumedOnce = false
    const failed: string[] = []
    // Messages a failed post answered: consumed with the post that finally carries it.
    let failedIds: string[] = []
    const inputNow = (readIds: readonly string[]): Parameters<typeof consumeTurnInput>[2] =>
      consumedOnce ? { eventIds: readIds, notesRead: 0, dueAt: input.dueAt } : { ...input, eventIds: [...input.eventIds, ...readIds] }
    const postKept = async (readIds: readonly string[], update: TaskUpdate, text: string): Promise<void> => {
      const ids = [...failedIds, ...readIds]
      const posted = await finishTurn(task, lease, inputNow(ids), update, text, last)
      consumedOnce = true
      failed.length = 0
      failedIds = []
      if (posted !== undefined) last = posted
    }
    return {
      add(reply) {
        // Claimed at once, in order, so a later reply never takes a write this one answered.
        const readIds = claimRead(sent, reply.read, (text) => deps.log.debug({ taskId: task.id, chars: text.length }, 'the chat read a message that was not sent into this turn'))
        queue = queue
          .then(async () => {
            // Replies that failed earlier go first, so the thread keeps their order.
            const text = [...failed, reply.text].join('\n\n')
            try {
              await postKept(readIds, { engineSessionId: reply.sessionId, accountKey: reply.accountKey }, text)
            } catch (error) {
              failed.splice(0, failed.length, text)
              failedIds = [...failedIds, ...readIds]
              deps.log.error({ err: error, taskId: task.id }, 'could not post a reply from the running turn; it goes out with the next one')
            }
          })
      },
      settled: () => queue,
      lastPostId: () => last,
      consumedInput: () => consumedOnce,
      unposted: () => [...failed],
      async flushUnposted() {
        await queue
        if (failed.length === 0) return
        await postKept([], {}, failed.join('\n\n'))
      },
    }
  }

  return {
    async start() {
      // Startup recovery: none of this laptop's recorded workers survives a restart unkilled; another laptop's are never signalled.
      for (const task of await listTasksWithWorker(deps.pool, deps.workspaceId)) {
        if (heldByLiveDaemon(task, gate.host)) continue
        // A claim never released means the last daemon died in the middle of this turn.
        const cutOff = task.leaseOwner !== null && isOwnWorker(task.workerHost, gate.host)
        if (!(await takeOverWorker(deps.pool, task, gate.host))) deps.log.error({ taskId: task.id }, 'a recorded worker did not exit at startup')
        else if (cutOff) await noteCutOff(deps.pool, task.id, CUT_OFF_NOTE)
      }
      // Taking over: turns the other laptop left mid-way when it went quiet.
      await markInterrupted()
      await deps.team?.recover()
      timer = setInterval(() => this.wake(), tickMs)
      timer.unref()
      this.wake()
    },
    wake() {
      if (ticking || stopping || retired) return
      ticking = tick()
        .catch((error: unknown) => deps.log.error({ err: error }, 'autonomous tick failed'))
        .finally(() => {
          ticking = undefined
        })
    },
    async setPaused(value) {
      paused = value
      await ticking
    },
    async retire() {
      retired = true
      if (timer) clearInterval(timer)
      deps.team?.setPaused(true)
      await ticking
    },
    busy: () => ticking !== undefined || running.size > 0 || (deps.team?.busy() ?? false),
    async stop() {
      stopping = true
      if (timer) clearInterval(timer)
      for (const { controller } of running.values()) controller.abort()
      await Promise.all([...running.values()].map((entry) => entry.done))
      await ticking
      await deps.team?.stop()
    },
    tick: async () => {
      await tick()
      await Promise.all([...running.values()].map((entry) => entry.done))
    },
  }
}

/** The one note a thread gets while a stored env its session needs cannot be read. */
export function envUnreadableNote(reason: string): string {
  return `I have not started: ${reason} Your messages wait, and I try again every 30 seconds.`
}

/** The earliest new message the worker gets anyway, so the history stops before it. */
function firstPendingTs(task: AutonomousTask): string | null {
  const stamps = task.pendingEvents.map((event) => event.ref.message ?? event.ref.thread).filter((ts): ts is string => ts !== undefined)
  return stamps.length === 0 ? null : stamps.reduce((min, ts) => (Number(ts) < Number(min) ? ts : min))
}

/** What a turn was sent while it ran: every event and file, and each write's exact text and events. */
type SentIntoTurn = {
  events: AutonomousTask['pendingEvents']
  files: AutonomousTask['files']
  writes: { text: string; eventIds: readonly string[]; read: boolean }[]
}

/**
 * The event ids of the writes the chat read: each read text takes the oldest
 * unread write with exactly that text, so the same text sent twice needs two
 * reads. A text that matches no write (the turn's own prompt, which Claude
 * replays too) is passed to `unmatched` and claims nothing.
 */
export function claimRead(sent: Pick<SentIntoTurn, 'writes'>, read: readonly string[], unmatched: (text: string) => void): string[] {
  const ids: string[] = []
  for (const text of read) {
    const write = sent.writes.find((entry) => !entry.read && entry.text === text)
    if (write === undefined) {
      unmatched(text)
      continue
    }
    write.read = true
    ids.push(...write.eventIds)
  }
  return ids
}
