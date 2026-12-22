import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { intakeMention } from '../../src/autonomous/store.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'

/** A workspace with one owner and one autonomous task they started in its own thread. */
export async function ownedTask(pool: Pool, roles: string[] = ['owner']) {
  const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
  const userId = `U${randomUUID().replace(/-/g, '').toUpperCase()}`
  const principalId = await provisionPrincipal(pool, workspaceId, 'slack', userId, 'Owner', roles)
  const threadRef = `C1:${Math.floor(Math.random() * 1e9)}.1`
  const say = async (text: string) => {
    const result = await intakeMention(pool, {
      workspaceId,
      principalId,
      adapter: 'slack',
      threadRef,
      event: { id: `C1:${randomUUID()}`, principalId, text, ref: { channel: 'C1', message: '1.1' }, fileIds: [], receivedAt: new Date().toISOString() },
      replyRef: { channel: 'C1', thread: threadRef.split(':')[1] as string },
      files: [],
    })
    if (result.kind === 'not_autonomous') throw new Error('expected a task')
    return result
  }
  const { task } = await say('fix the login bug')
  return { workspaceId, userId, principalId, threadRef, sessionId: task.sessionId, taskId: task.id, say }
}

/** What the turn that read the task's input would leave behind. */
export async function consumeInput(pool: Pool, sessionId: string): Promise<void> {
  await pool.query(`UPDATE autonomous_tasks SET pending_events = '[]', pending_notes = '[]', next_wakeup_at = NULL WHERE session_id = $1`, [sessionId])
}
