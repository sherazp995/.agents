/**
 * Writes to `thread_status`. A thread with no row, or a row still 'working' with nothing running and
 * nothing queued, is "not reported": a reply that says nothing about its status writes nothing here.
 */

import type { Pool, PoolClient } from 'pg'
import type { Logger } from '../obs/logger.js'
import { scrubSecrets } from '../secrets/scrubber.js'
import type { StatusReport } from './status-marker.js'
import { asksToTakeOver, taskKey } from './task-key.js'

type Db = Pool | PoolClient

const KEY = '(workspace_id, adapter, thread_ref, guest_host)'
const FROM_SESSION = `s.workspace_id, s.adapter, s.thread_ref, COALESCE(s.guest_host, '')`

/** True when no newer message of session `s` still waits, for its task or for an open chat. */
const NOTHING_WAITS = `NOT EXISTS (SELECT 1 FROM autonomous_tasks t WHERE t.session_id = s.id AND jsonb_array_length(t.pending_events) > 0)
  AND (s.shared OR NOT EXISTS (SELECT 1 FROM live_control_messages m WHERE m.session_id = s.id AND m.claimed_at IS NULL))`

/** A new message reached the session: whatever the thread reported is out of date. */
export async function noteNewInput(db: Db, sessionId: string, text: string): Promise<void> {
  const { rows } = await db.query<{ first: boolean }>(
    // The first name given sticks; only a ticket replaces a pull request's name.
    `INSERT INTO thread_status (workspace_id, adapter, thread_ref, guest_host, state, source, task_key)
     SELECT ${FROM_SESSION}, 'working', 'relay', $2 FROM sessions s WHERE s.id = $1
     ON CONFLICT ${KEY} DO UPDATE SET state = 'working', source = 'relay', note = '', hidden = false,
       task_key = CASE WHEN thread_status.task_key IS NULL OR (thread_status.task_key LIKE '%#%' AND EXCLUDED.task_key NOT LIKE '%#%')
                       THEN COALESCE(EXCLUDED.task_key, thread_status.task_key) ELSE thread_status.task_key END,
       superseded_by = NULL, expires_at = NULL, revision = thread_status.revision + 1, updated_at = now()
     RETURNING revision = 1 AS first`,
    [sessionId, taskKey(text)],
  )
  // Only a new thread takes over: "continue" in an existing subtask leaves its siblings alone.
  if (rows[0]?.first === true && asksToTakeOver(text)) await takeOver(db, sessionId)
}

/** Makes this session's thread the one its task continues in; returns how many older threads it replaced. */
export async function takeOver(db: Db, sessionId: string): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE thread_status old SET superseded_by = s.thread_ref, updated_at = now()
       FROM sessions s JOIN thread_status mine ON mine.workspace_id = s.workspace_id AND mine.adapter = s.adapter
         AND mine.thread_ref = s.thread_ref AND mine.guest_host = COALESCE(s.guest_host, '')
      WHERE s.id = $1 AND old.workspace_id = s.workspace_id AND old.adapter = s.adapter AND old.task_key = mine.task_key
        AND old.thread_ref <> s.thread_ref`,
    [sessionId],
  )
  // The thread named here is current, whatever took it over before.
  await db.query(
    `UPDATE thread_status st SET superseded_by = NULL FROM sessions s WHERE s.id = $1 AND st.workspace_id = s.workspace_id
       AND st.adapter = s.adapter AND st.thread_ref = s.thread_ref AND st.guest_host = COALESCE(s.guest_host, '')`,
    [sessionId],
  )
  return rowCount ?? 0
}

/** `relay tasks key`: names a thread's task by hand. */
export async function setTaskKey(db: Db, sessionId: string, key: string): Promise<void> {
  await db.query(
    `INSERT INTO thread_status (workspace_id, adapter, thread_ref, guest_host, state, source, task_key)
     SELECT ${FROM_SESSION}, 'working', 'relay', $2 FROM sessions s WHERE s.id = $1
     ON CONFLICT ${KEY} DO UPDATE SET task_key = EXCLUDED.task_key, updated_at = now()`,
    [sessionId, key],
  )
}

/**
 * Saves what a reply said about itself. While a newer message is still unanswered the report is dropped,
 * so a late reply never overwrites "working". `evenWithPending` is for a question that waits on that very
 * input (which folder should this run in?).
 */
export async function reportStatus(db: Db, sessionId: string, report: StatusReport, options: { evenWithPending?: boolean } = {}): Promise<void> {
  await db.query(
    `INSERT INTO thread_status (workspace_id, adapter, thread_ref, guest_host, state, note, asked_principal_id, source)
     SELECT ${FROM_SESSION}, $2, $3, s.principal_id, 'reported' FROM sessions s
      WHERE s.id = $1 AND ($4::boolean OR (${NOTHING_WAITS}))
     ON CONFLICT ${KEY} DO UPDATE SET state = EXCLUDED.state, note = EXCLUDED.note, source = 'reported',
       asked_principal_id = EXCLUDED.asked_principal_id, expires_at = NULL,
       revision = thread_status.revision + 1, updated_at = now()`,
    [sessionId, report.state, scrubSecrets(report.note), options.evenWithPending === true],
  )
}

/** A catch-up guess: written only where nothing was reported (or over an earlier guess) and no message waits. */
export async function guessStatus(db: Db, sessionId: string, report: StatusReport): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO thread_status (workspace_id, adapter, thread_ref, guest_host, state, note, asked_principal_id, source)
     SELECT ${FROM_SESSION}, $2, $3, s.principal_id, 'guess' FROM sessions s WHERE s.id = $1 AND ${NOTHING_WAITS}
     ON CONFLICT ${KEY} DO UPDATE SET state = EXCLUDED.state, note = EXCLUDED.note, source = 'guess',
       asked_principal_id = EXCLUDED.asked_principal_id, revision = thread_status.revision + 1, updated_at = now()
     WHERE thread_status.source = 'guess' OR (thread_status.source = 'relay' AND thread_status.state = 'working')`,
    [sessionId, report.state, scrubSecrets(report.note)],
  )
  return rowCount === 1
}

/** Hides a thread from the list until a new message arrives. */
export async function hideThread(db: Db, sessionId: string): Promise<void> {
  await db.query(
    `INSERT INTO thread_status (workspace_id, adapter, thread_ref, guest_host, state, source, hidden)
     SELECT ${FROM_SESSION}, 'finished', 'relay', true FROM sessions s WHERE s.id = $1
     ON CONFLICT ${KEY} DO UPDATE SET hidden = true, updated_at = now()`,
    [sessionId],
  )
}

/** A folder question asked before any task exists. It dies with the daemon's memory, so it carries a deadline. */
export async function recordFolderQuestion(db: Db, params: { workspaceId: string; threadRef: string; principalId: string; note: string; ttlMs: number; host?: string | null }): Promise<void> {
  await db.query(
    `INSERT INTO thread_status (workspace_id, adapter, thread_ref, state, note, asked_principal_id, source, expires_at, asked_host)
     VALUES ($1, 'slack', $2, 'needs_you', $3, $4, 'relay', now() + make_interval(secs => $5), $6)
     ON CONFLICT ${KEY} DO UPDATE SET state = 'needs_you', note = EXCLUDED.note, asked_principal_id = EXCLUDED.asked_principal_id,
       expires_at = EXCLUDED.expires_at, asked_host = EXCLUDED.asked_host, hidden = false, revision = thread_status.revision + 1, updated_at = now()`,
    [params.workspaceId, params.threadRef, params.note, params.principalId, params.ttlMs / 1000, params.host ?? ''],
  )
}

/** Removes one answered question, or at daemon start every one this laptop asked (their requests are gone with the old process). */
export async function dropFolderQuestions(db: Db, workspaceId?: string, threadRef?: string, host?: string): Promise<void> {
  await db.query(
    `DELETE FROM thread_status WHERE expires_at IS NOT NULL
       AND ($1::uuid IS NULL OR workspace_id = $1) AND ($2::text IS NULL OR thread_ref = $2)
       AND ($3::text IS NULL OR asked_host = $3)`,
    [workspaceId ?? null, threadRef ?? null, host ?? null],
  )
}

/** The folder questions' hooks: a failed write only costs the listing, never the question itself. */
export function folderQuestionRecords(pool: Pool, workspaceId: () => string | undefined, log: Logger, host: string) {
  const warn = (error: unknown): void => log.warn({ err: error }, 'could not record a folder question for relay tasks')
  return {
    onAsked: (threadRef: string, principalId: string, note: string, ttlMs: number): void => {
      const id = workspaceId()
      if (id !== undefined) void recordFolderQuestion(pool, { workspaceId: id, threadRef, principalId, note, ttlMs, host }).catch(warn)
    },
    onClosed: (threadRef: string): void => {
      void dropFolderQuestions(pool, workspaceId(), threadRef).catch(warn)
    },
  }
}
