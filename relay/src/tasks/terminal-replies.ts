/**
 * Answers typed from a terminal (`relay tasks reply`). The CLI only queues one; the daemon on the laptop
 * that would run the thread's task checks it again here and hands it to task intake, the same way a Slack
 * message arrives. The intake event id comes from the row, so a delivery cut off mid-way is simply run
 * again and adds nothing twice.
 */

import type { Pool } from 'pg'
import { wrapUntrusted } from '../agent/untrusted.js'
import { intakeMention, loadTaskBySession } from '../autonomous/store.js'
import { isEndInstruction, isStopInstruction, type ChatAction, type ChatRef } from '../chat/contract.js'
import { taskRunsHereSql, type Placement } from '../failover/ownership.js'
import { isLiveControlled } from '../live/control.js'
import type { CodexChatLookup } from '../live/open-codex.js'
import type { Logger } from '../obs/logger.js'
import { isOwner } from '../tenancy/roles.js'

export type TerminalReplyDeps = {
  readonly pool: Pool
  readonly workspaceId: string
  readonly post: (action: ChatAction) => Promise<unknown>
  readonly log: Logger
  readonly codexChat?: CodexChatLookup
}

type Queued = { id: string; thread_ref: string; sender_user_id: string; body: string; revision: string }
type Target = { id: string; mode: string; engine_host: string | null }

const OPEN_CHAT = 'that thread belongs to an open chat: answer in the chat or in Slack'
const STALE = 'the task moved on after you read it: look at it again'

/** A terminal answer is plain text: nothing in it may act as a Slack command. */
export function commandRefusal(body: string): string | undefined {
  const text = body.trim()
  if (text === '') return 'the answer is empty'
  const wrapped = wrapUntrusted(text)
  if (text.startsWith('!') || /^(direct|relay|shell)\b/i.test(text) || isStopInstruction(wrapped) || isEndInstruction(wrapped)) {
    return 'a terminal answer cannot be a command: type it in Slack'
  }
  return undefined
}

async function queued(deps: TerminalReplyDeps, placement: Placement): Promise<Queued[]> {
  const { rows } = await deps.pool.query<Queued>(
    `SELECT r.id, r.thread_ref, r.sender_user_id, r.body, r.revision
       FROM terminal_replies r
       LEFT JOIN LATERAL (
         SELECT s.id AS session_id, a.pinned_host FROM sessions s LEFT JOIN autonomous_tasks a ON a.session_id = s.id
          WHERE s.workspace_id = r.workspace_id AND s.adapter = r.adapter AND s.thread_ref = r.thread_ref
            AND s.state = 'active' AND s.guest_host IS NULL
       ) t ON true
      WHERE r.workspace_id = $1 AND r.state = 'queued' AND (t.session_id IS NULL OR ${taskRunsHereSql('t', '$2', '$3')})
      ORDER BY r.created_at`,
    [deps.workspaceId, placement.host, placement.isDefault],
  )
  return rows
}

function refOf(threadRef: string): ChatRef & { thread: string } {
  const at = threadRef.indexOf(':')
  return { channel: threadRef.slice(0, at), thread: threadRef.slice(at + 1) }
}

async function refuse(deps: TerminalReplyDeps, row: Queued, reason: string): Promise<void> {
  const { rowCount } = await deps.pool.query(`UPDATE terminal_replies SET state = 'refused', reason = $2, updated_at = now() WHERE id = $1 AND state = 'queued'`, [row.id, reason])
  if (rowCount === 1) await deps.post({ kind: 'post', ref: refOf(row.thread_ref), text: `That terminal answer was not delivered: ${reason}.` })
}

/** Claims the revision this answer was written for. A retry of the same row finds its own claim. */
async function acceptRevision(deps: TerminalReplyDeps, row: Queued): Promise<boolean> {
  const key = [deps.workspaceId, row.thread_ref, row.id]
  const updated = await deps.pool.query(
    `UPDATE thread_status SET accepted_reply_id = $3, revision = revision + 1, updated_at = now()
      WHERE workspace_id = $1 AND adapter = 'slack' AND thread_ref = $2 AND guest_host = '' AND revision = $4`,
    [...key, row.revision],
  )
  if (updated.rowCount === 1) return true
  if (Number(row.revision) === 0) {
    const inserted = await deps.pool.query(
      `INSERT INTO thread_status (workspace_id, adapter, thread_ref, state, source, accepted_reply_id)
       VALUES ($1, 'slack', $2, 'working', 'relay', $3) ON CONFLICT DO NOTHING`,
      key,
    )
    if (inserted.rowCount === 1) return true
  }
  const { rowCount } = await deps.pool.query(`SELECT 1 FROM thread_status WHERE workspace_id = $1 AND thread_ref = $2 AND accepted_reply_id = $3`, key)
  return rowCount === 1
}

async function deliver(deps: TerminalReplyDeps, placement: Placement, row: Queued): Promise<void> {
  const command = commandRefusal(row.body)
  if (command !== undefined) return refuse(deps, row, command)
  const { rows: senders } = await deps.pool.query<{ id: string; roles: string[] }>(
    `SELECT id, roles FROM principals WHERE workspace_id = $1 AND platform = 'slack' AND platform_user_id = $2`,
    [deps.workspaceId, row.sender_user_id],
  )
  const sender = senders[0]
  if (sender === undefined || !isOwner(sender.roles)) return refuse(deps, row, 'only an owner can answer from a terminal')
  const { rows: sessions } = await deps.pool.query<Target>(
    `SELECT id, mode, engine_host FROM sessions
      WHERE workspace_id = $1 AND adapter = 'slack' AND thread_ref = $2 AND state = 'active' AND guest_host IS NULL`,
    [deps.workspaceId, row.thread_ref],
  )
  const session = sessions[0]
  if (session === undefined) return refuse(deps, row, 'there is no task in that thread')
  if (session.mode !== 'autonomous') {
    // A thread whose attached chat has closed becomes a task, as a Slack message would make it.
    const elsewhere = session.engine_host !== null && placement.host !== null && session.engine_host !== placement.host
    if (session.mode !== 'governed' || elsewhere || (await isLiveControlled(deps.pool, session.id, deps.workspaceId, undefined, deps.codexChat))) {
      return refuse(deps, row, OPEN_CHAT)
    }
  }
  const task = await loadTaskBySession(deps.pool, session.id)
  if (task !== undefined && (task.phase === 'stopped' || task.cancelRequestedAt !== null)) return refuse(deps, row, 'that task has ended or is being stopped')
  if (!(await acceptRevision(deps, row))) return refuse(deps, row, STALE)

  const ref = refOf(row.thread_ref)
  const eventId = `terminal:${row.id}`
  const result = await intakeMention(deps.pool, {
    workspaceId: deps.workspaceId,
    principalId: sender.id,
    adapter: 'slack',
    threadRef: row.thread_ref,
    event: { id: eventId, principalId: sender.id, text: row.body, ref, fileIds: [], receivedAt: new Date().toISOString() },
    replyRef: ref,
    files: [],
    adopt: true,
  })
  if (result.kind === 'not_autonomous') return refuse(deps, row, OPEN_CHAT)
  await deps.pool.query(`UPDATE terminal_replies SET state = 'handed', updated_at = now() WHERE id = $1`, [row.id])
}

/** One pass over the queue; one answer that fails stays queued and never holds up the others. */
export async function deliverTerminalReplies(deps: TerminalReplyDeps, placement: Placement): Promise<void> {
  for (const row of await queued(deps, placement)) {
    try {
      await deliver(deps, placement, row)
    } catch (error) {
      deps.log.error({ err: error, replyId: row.id }, 'could not deliver a terminal answer; trying again')
    }
  }
}

/** The kill switch: nothing queued may start later. */
export async function refuseTerminalReplies(deps: TerminalReplyDeps, placement: Placement, reason: string): Promise<void> {
  for (const row of await queued(deps, placement)) await refuse(deps, row, reason)
}
