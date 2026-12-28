/**
 * FR-ATT-40's operator-facing half: the three commands a running Claude Code
 * session uses to take control of a Slack thread, wait for work, and answer.
 *
 * `relay live claim`  marks a thread live-controlled by this session.
 * `relay live wait`   blocks until a message arrives, prints it, exits.
 * `relay live say`    posts an answer back into the thread.
 * `relay live edit`   rewrites a message say posted, in place.
 * `relay live release` hands the thread back to Relay's own loop.
 *
 * `wait` exiting on arrival is the whole design. A blocked command that
 * finishes is an event the surrounding session notices, which is what makes
 * this work without Relay injecting anything into a live process.
 */

import type { Pool } from 'pg'

import type { ChatRef } from '../chat/contract.js'

import {
  buildEditCommand,
  buildReplyCommand,
  claimAllWorkspaceMessages,
  claimLiveControl,
  releaseLiveControl,
  waitForMessage,
} from '../live/control.js'
import { loadNames } from '../chat/slack/directory-store.js'
import { hiddenNote, inChannel, nameLegend, type Names } from '../chat/slack/directory-text.js'
import { queueStampedPost } from '../dispatch/outbound.js'
import { findActiveSession, isSharedThread } from '../sessions/store.js'
import { MARKDOWN_BLOCK_MAX_CHARS } from '../chat/slack/adapter.js'
import { composeThreadRef } from '../chat/slack/events.js'
import { scrubSecrets } from '../secrets/scrubber.js'
import { queueUpload, readUploadFile } from './upload.js'
import { extractStatus, STATUS_HINT, type StatusReport } from '../tasks/status-marker.js'
import { reportStatus } from '../tasks/status-store.js'

/** How long `wait` blocks before reporting nothing arrived. Bounded rather than infinite so the caller regains control and can decide whether to wait again. */
export const DEFAULT_WAIT_SECONDS = 1500

export type LiveClaimParams = {
  readonly pool: Pool
  readonly workspaceId: string
  readonly channel: string
  readonly thread: string
}

/** The names behind a message's codes, printed after it; nothing when none are known. */
function legendLines(body: string, names: Names | undefined, channelId: string | undefined): string[] {
  const legend = nameLegend(body, inChannel(names, channelId))
  return [legend, hiddenNote(names, channelId)].filter((line) => line !== null)
}

async function resolveSessionId(params: LiveClaimParams): Promise<string> {
  const threadRef = composeThreadRef(params.channel, params.thread)
  const session = await findActiveSession(params.pool, {
    workspaceId: params.workspaceId,
    adapter: 'slack',
    threadRef,
  })
  if (!session) {
    throw new Error(
      `no active Relay session for thread ${threadRef}. Send one message to the bot in that thread first, ` +
        'so the session exists, then claim it.',
    )
  }
  return session.id
}

export async function runLiveClaim(params: LiveClaimParams): Promise<string> {
  const sessionId = await resolveSessionId(params)
  await claimLiveControl(params.pool, params.workspaceId, sessionId)
  return (
    `claimed ${composeThreadRef(params.channel, params.thread)} for live control (session ${sessionId}).\n` +
    'Relay will park messages from this thread instead of running its own loop.'
  )
}

export async function runLiveRelease(params: LiveClaimParams): Promise<string> {
  const sessionId = await resolveSessionId(params)
  await releaseLiveControl(params.pool, params.workspaceId, sessionId)
  return `released session ${sessionId}. Relay's own loop answers this thread again.`
}

export type LiveWaitParams = LiveClaimParams & { readonly timeoutSeconds?: number }

/**
 * Blocks until a message arrives. Prints the operator's own text, plus the
 * reply ref needed to answer it.
 *
 * The message body is printed to stdout and nowhere else. It is never
 * logged, per FR-SEC-1: this is the one place Relay handles inbound text
 * deliberately, and the whole point is to hand it to one consumer rather
 * than to leave copies behind.
 */
export async function runLiveWait(params: LiveWaitParams): Promise<string> {
  const sessionId = await resolveSessionId(params)
  if (await isSharedThread(params.pool, params.workspaceId, 'slack', composeThreadRef(params.channel, params.thread))) {
    return 'replies in this shared thread are pushed into its own chat, so there is nothing to wait for here. Nothing was claimed.'
  }
  const timeoutMs = (params.timeoutSeconds ?? DEFAULT_WAIT_SECONDS) * 1000
  const message = await waitForMessage(params.pool, sessionId, timeoutMs)

  if (!message) {
    return `no message arrived within ${Math.round(timeoutMs / 1000)}s. Nothing was claimed.`
  }

  return [
    '=== SLACK MESSAGE ===',
    message.body,
    '=== END ===',
    ...legendLines(message.body, await loadNames(params.pool, params.workspaceId).catch(() => undefined), params.channel),
    `reply with: ${buildReplyCommand({ channel: params.channel, thread: params.thread })}`,
    STATUS_HINT,
  ].join('\n')
}

/**
 * Takes every message waiting for this workspace and returns immediately.
 *
 * The non-blocking counterpart to `wait`, and the better mechanism of the
 * two. `wait` exists because nothing can push into a running Claude Code
 * session, so it converts an arrival into a background command completing.
 * That works, but it costs a whole Node process per session, measured at
 * 102 MB, and it has to be re-armed after every message.
 *
 * A Stop hook has neither problem: it already runs at the end of every turn
 * and its output is already injected into the session. So a hook calling
 * this needs no resident process and no re-arming, and a message that
 * arrives while the session is mid-turn is delivered the moment that turn
 * ends rather than waiting for someone to re-arm a waiter.
 *
 * Returns empty output when nothing is waiting, so a hook can call it every
 * turn and stay silent, which is what makes it cheap enough to always run.
 */
/**
 * Which workspace a drain should take messages from.
 *
 * THE OUTAGE THIS EXISTS FOR, because the previous rule was defensible and
 * still broke live control completely and silently for over a day.
 *
 * The rule was: count the workspaces; if there is more than one, refuse
 * rather than guess. The reasoning was sound, and is kept below: draining
 * the wrong workspace hands one operator's messages to another operator's
 * session, which is worse than not draining.
 *
 * What it did not anticipate is that a workspace row can exist which could
 * never hold a live-control message at all. `relay smoke` provisions its
 * own workspace under a deliberately non-chat platform, precisely so it can
 * "never collide with, or be mistaken for, a real one" (src/cli/smoke.ts).
 * It succeeded at not colliding, and still broke everything: it made the
 * COUNT two, so every drain refused, and the operator's Stop hook ended in
 * `|| true`, so the refusal went to stderr and vanished. Messages were
 * parked, the thread said "queued for the attached session", and the
 * session never received one. Nothing reported it.
 *
 * So ambiguity is now judged by what is actually WAITING rather than by how
 * many workspaces happen to exist. A workspace with no parked message for a
 * live-controlled session cannot be the one this drain wants, whatever its
 * platform is, so it cannot make the answer ambiguous. Two real chat
 * workspaces that both have messages waiting still refuse, which is the
 * case the original rule was written for.
 */
export type DrainWorkspaceResolution =
  | { readonly outcome: 'resolved'; readonly workspaceId: string }
  /** Nothing is parked anywhere. The overwhelmingly common case, and it must stay silent: this runs at the end of every turn. */
  | { readonly outcome: 'nothing_waiting' }
  | { readonly outcome: 'ambiguous'; readonly candidates: readonly string[]; readonly reason: string }

export async function resolveDrainWorkspace(
  pool: Pool,
  explicitWorkspaceId?: string,
): Promise<DrainWorkspaceResolution> {
  if (explicitWorkspaceId !== undefined) return { outcome: 'resolved', workspaceId: explicitWorkspaceId }

  // The same predicate claimAllWorkspaceMessages uses to decide what it
  // would actually claim, so this can never resolve to a workspace that
  // then turns out to have nothing for us.
  const { rows } = await pool.query<{ workspace_id: string }>(
    `SELECT DISTINCT lcm.workspace_id
       FROM live_control_messages lcm
       JOIN sessions s ON s.id = lcm.session_id
      WHERE lcm.claimed_at IS NULL
        AND s.state = 'active'
        AND (s.live_control_claimed_at IS NOT NULL OR s.engine_cwd IS NOT NULL)
        AND s.engine_kind <> 'codex'
        AND NOT s.shared`,
  )

  if (rows.length === 0) return { outcome: 'nothing_waiting' }
  const only = rows[0]
  if (rows.length === 1 && only !== undefined) return { outcome: 'resolved', workspaceId: only.workspace_id }

  const candidates = rows.map((row) => row.workspace_id)
  return {
    outcome: 'ambiguous',
    candidates,
    reason:
      `${candidates.length} workspaces have messages waiting for an attached session, so which one this session ` +
      'should take is ambiguous. Draining the wrong one would hand another operator\'s messages to this session. ' +
      `Pass --workspace-id to name it: ${candidates.join(', ')}`,
  }
}

export async function runLiveDrain(pool: Pool, workspaceId: string): Promise<string> {
  const messages = await claimAllWorkspaceMessages(pool, workspaceId)
  if (messages.length === 0) return ''
  // Read after the claim has erased the bodies, so a failure here must still print them.
  const names = await loadNames(pool, workspaceId).catch(() => undefined)

  const blocks = messages.map((message) => {
    // Guarded, because by the time this runs the row is already claimed and
    // its body erased. An unguarded parse that throws here would destroy the
    // operator's message permanently: it is gone from the database and has
    // not reached anyone. A ref we cannot read costs the reply instructions,
    // which is recoverable, so the text is printed either way.
    let ref: { channel?: string; thread?: string } = {}
    try {
      const parsed: unknown = JSON.parse(message.replyRef)
      if (typeof parsed === 'object' && parsed !== null) ref = parsed as typeof ref
    } catch {
      // Deliberately swallowed: see above. The message itself still gets out.
    }
    return [
      '=== SLACK MESSAGE ===',
      message.body,
      '=== END ===',
      ...legendLines(message.body, names, ref.channel),
      `reply with: ${buildReplyCommand(ref)}`,
      STATUS_HINT,
    ].join('\n')
  })

  return blocks.join('\n\n')
}

/**
 * Queues a text post stamped the way the daemon's own posts are (one
 * transaction, through queueStampedPost), so the daemon records the Slack ts
 * against its dispatch id and a later `relay live edit` can name it. Returns
 * the outbox row id, which say prints as the status id.
 */
async function queueStatusPost(pool: Pool, workspaceId: string, ref: { channel: string; thread: string }, text: string): Promise<string> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { outboxId } = await queueStampedPost(client, { workspaceId, adapterName: 'slack', action: { kind: 'post', ref, text, markdown: true }, at: new Date() })
    await client.query('COMMIT')
    return outboxId
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export type LiveSayParams = LiveClaimParams & { readonly text: string; readonly file?: string; readonly status?: StatusReport }

/**
 * Posts an answer back into the thread, and attaches a file when one is
 * given, through relay's outbox: the running daemon sends it within
 * seconds. The CLI never reads the bot token, so a reply raises no Keychain
 * prompt.
 */
export async function runLiveSay(params: LiveSayParams): Promise<string> {
  const sessionId = await resolveSessionId(params)
  const reply = extractStatus(params.text.trim())
  const text = scrubSecrets(reply.text)
  if (text === '' && params.file === undefined) throw new Error('nothing to post: give --text, --file, or both')
  // Read before anything is queued, so a bad path posts nothing.
  const file = params.file !== undefined ? await readUploadFile(params.file) : undefined
  const ref = { channel: params.channel, thread: params.thread }
  const statusId = text === '' ? undefined : await queueStatusPost(params.pool, params.workspaceId, ref, text)
  if (file) await queueUpload(params.pool, params.workspaceId, ref, file)
  const threadRef = composeThreadRef(params.channel, params.thread)
  // After the post is queued: a failed status write must not lose the reply.
  const status = params.status ?? reply.report
  if (status) {
    await reportStatus(params.pool, sessionId, status).catch((error: unknown) => {
      process.stderr.write(`relay: the status was not recorded: ${error instanceof Error ? error.message : String(error)}\n`)
    })
  }
  // A file alone gets no id: only a text post can be edited later.
  if (statusId === undefined) return `queued for ${threadRef}; the relay daemon posts it.`
  return `queued ${statusId} for ${threadRef}; the relay daemon posts it. Edit it later with: ${buildEditCommand(ref, statusId)}`
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type LiveEditParams = LiveClaimParams & { readonly id: string; readonly text: string }

type StatusRow = {
  workspace_id: string
  adapter: string
  action: { kind?: string; ref?: { channel?: string; thread?: string; message?: string } }
  status: string
}

/**
 * Rewrites, in place, a message `relay live say` posted, through the outbox
 * like say. Only relay's own text posts in this same thread and workspace
 * can be edited, so a worker can never reach another thread's messages.
 * The id is the post's outbox row; the edit names the post's dispatch id,
 * which the daemon resolves to the Slack ts once the post is sent, and
 * defers the edit until then (src/dispatch/outbound.ts).
 */
export async function runLiveEdit(params: LiveEditParams): Promise<string> {
  await resolveSessionId(params)
  const text = scrubSecrets(params.text.trim())
  if (text === '') throw new Error('nothing to edit to: give --text')
  // A Markdown edit past the block limit would go out as text only, and Slack would keep showing the old block.
  if (text.length > MARKDOWN_BLOCK_MAX_CHARS) throw new Error(`--text is over ${MARKDOWN_BLOCK_MAX_CHARS} characters, too long to edit in place; post it with relay live say instead`)
  const threadRef = composeThreadRef(params.channel, params.thread)
  const notEditable = new Error(`${params.id} is not a message relay posted in ${threadRef}; edit only an id relay live say printed for this thread`)
  if (!UUID_PATTERN.test(params.id)) throw notEditable

  const { rows } = await params.pool.query<StatusRow>('SELECT workspace_id, adapter, action, status FROM outbox WHERE id = $1', [params.id])
  const row = rows[0]
  const ownPost =
    row !== undefined &&
    row.workspace_id === params.workspaceId &&
    row.adapter === 'slack' &&
    row.action.kind === 'post' &&
    row.action.ref?.channel === params.channel &&
    row.action.ref.thread === params.thread
  if (!ownPost) throw notEditable
  if (row.status === 'failed') throw new Error(`${params.id} was never posted: its delivery failed, so there is nothing to edit; post a new message with relay live say`)
  const dispatchId = row.action.ref?.message
  if (dispatchId === undefined || !UUID_PATTERN.test(dispatchId)) {
    throw new Error(`${params.id} was posted by an older relay that cannot edit it; post a new message with relay live say`)
  }
  const ref = { channel: params.channel, thread: params.thread, message: dispatchId }
  await params.pool.query(`INSERT INTO outbox (workspace_id, adapter, action, next_attempt_at) VALUES ($1, 'slack', $2, now())`, [params.workspaceId, { kind: 'edit', ref, text, markdown: true }])
  return `queued an edit of ${params.id} in ${threadRef}; the relay daemon updates it.`
}

export type LiveReactParams = LiveClaimParams & { readonly message: string; readonly name: string }

/** Adds an emoji reaction to one message in the thread, through the outbox like runLiveSay. */
export async function runLiveReact(params: LiveReactParams): Promise<string> {
  await resolveSessionId(params)
  const name = params.name.trim().replace(/:/g, '')
  if (name === '') throw new Error('nothing to react with: give --name, for example eyes')
  const ref = { channel: params.channel, thread: params.thread, message: params.message }
  await params.pool.query(`INSERT INTO outbox (workspace_id, adapter, action, next_attempt_at) VALUES ($1, 'slack', $2, now())`, [params.workspaceId, { kind: 'react', ref, name }])
  return `queued :${name}: on ${params.message} in ${composeThreadRef(params.channel, params.thread)}; the relay daemon adds it.`
}
