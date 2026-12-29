import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { closePool, createPool } from '../../src/db/pool.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import { findActiveSession, findOrCreateSession } from '../../src/sessions/store.js'
import {
  acquireLease,
  intakeMention,
  loadTask,
  markTaskPaused,
  markTaskStopped,
  PAUSED_NOTE,
  renewLease,
  requestCancel,
  updateTask,
  type IntakeMentionParams,
} from '../../src/autonomous/store.js'
import { getTestDatabaseUrl } from '../support/database.js'

describe('autonomous store', () => {
  let pool: Pool

  beforeAll(async () => {
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl)
    await applyMigrations(pool, 'src/db/migrations')
  })

  afterAll(async () => {
    await closePool(pool)
  })

  async function setup(): Promise<{ workspaceId: string; principalId: string }> {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Requester', ['member'])
    return { workspaceId, principalId }
  }

  /** The test pool, except its clients fail any query containing `match`. */
  function failingPool(match: string): Pool {
    const connect = async (): Promise<PoolClient> => {
      const client = await pool.connect()
      const query = (text: unknown, ...rest: unknown[]) =>
        typeof text === 'string' && text.includes(match)
          ? Promise.reject(new Error(`injected failure on ${match}`))
          : (client.query as (...args: unknown[]) => Promise<unknown>).call(client, text, ...rest)
      return Object.assign(Object.create(client) as PoolClient, { query, release: () => client.release() })
    }
    return { connect } as unknown as Pool
  }

  /** Records queued actions in the caller's transaction, like Outbox.enqueue. */

  function intakeParams(workspaceId: string, principalId: string, threadRef: string, eventId: string): IntakeMentionParams {
    return {
      workspaceId,
      principalId,
      adapter: 'slack',
      threadRef,
      event: { id: eventId, principalId, text: 'review PR 12', ref: { channel: 'C1', message: '1.1' }, fileIds: [], receivedAt: new Date().toISOString() },
      replyRef: { channel: 'C1', thread: '1.1' },
      files: [],
    }
  }

  async function count(table: string, workspaceId: string): Promise<number> {
    const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE workspace_id = $1`, [workspaceId])
    return Number(rows[0]?.n)
  }

  it('creates the session as autonomous and the task in one transaction, and queues no reaction', async () => {
    const { workspaceId, principalId } = await setup()

    const result = await intakeMention(pool, intakeParams(workspaceId, principalId, 'C1:1.1', 'C1:1.1'))

    expect(result.kind).toBe('created')
    const session = await findActiveSession(pool, { workspaceId, adapter: 'slack', threadRef: 'C1:1.1' })
    expect(session?.mode).toBe('autonomous')
    const reread = await findOrCreateSession(pool, { workspaceId, principalId, adapter: 'slack', threadRef: 'C1:1.1' })
    expect(reread.mode).toBe('autonomous')
    expect(await count('outbox', workspaceId)).toBe(0)
  })

  it("gives a guest laptop its own session and task in the thread, continues it on the next named message, and leaves the owner's task unchanged", async () => {
    const { workspaceId, principalId } = await setup()
    const owner = await intakeMention(pool, intakeParams(workspaceId, principalId, 'C1:9.1', 'C1:9.1'))
    if (owner.kind !== 'created') throw new Error('expected a new task')
    const ownerBefore = await loadTask(pool, owner.task.id)

    const guest = { ...intakeParams(workspaceId, principalId, 'C1:9.1', 'C1:9.2'), guestHost: 'zubair-mbp' }
    const first = await intakeMention(pool, guest)
    const second = await intakeMention(pool, { ...guest, event: { ...guest.event, id: 'C1:9.3', text: 'and 3+3' } })

    expect(first.kind).toBe('created')
    expect(second.kind).toBe('appended')
    if (first.kind !== 'created' || second.kind !== 'appended') throw new Error('unexpected intake')
    expect(second.task.id).toBe(first.task.id)
    expect(first.task.id).not.toBe(owner.task.id)
    expect(first.session.guestHost).toBe('zubair-mbp')
    expect(await loadTask(pool, owner.task.id)).toEqual(ownerBefore)
  })

  it('rolls back the session and task when a failure hits after the session insert, and a retry yields one of each', async () => {
    const { workspaceId, principalId } = await setup()
    const params = intakeParams(workspaceId, principalId, 'C1:2.1', 'C1:2.1')

    await expect(intakeMention(failingPool('INSERT INTO autonomous_tasks'), params)).rejects.toThrow('injected failure')
    expect(await count('sessions', workspaceId)).toBe(0)
    expect(await count('autonomous_tasks', workspaceId)).toBe(0)
    expect(await count('outbox', workspaceId)).toBe(0)

    await intakeMention(pool, params)
    const again = await intakeMention(pool, params)

    expect(again).toMatchObject({ kind: 'appended', duplicate: true })
    expect(await count('sessions', workspaceId)).toBe(1)
    expect(await count('autonomous_tasks', workspaceId)).toBe(1)
  })

  it('appends a new event to an autonomous task once per event id', async () => {
    const { workspaceId, principalId } = await setup()
    await intakeMention(pool, intakeParams(workspaceId, principalId, 'C1:3.1', 'C1:3.1'))

    const reply = intakeParams(workspaceId, principalId, 'C1:3.1', 'C1:3.2')
    const first = await intakeMention(pool, reply)
    const second = await intakeMention(pool, reply)

    expect(first).toMatchObject({ kind: 'appended', duplicate: false })
    expect(second).toMatchObject({ kind: 'appended', duplicate: true })
    if (second.kind !== 'appended') throw new Error('unreachable')
    expect(second.task.pendingEvents.map((event) => event.id)).toEqual(['C1:3.1', 'C1:3.2'])
  })

  it('adopts an attached governed session as the thread\'s autonomous task, in the same session', async () => {
    const { workspaceId, principalId } = await setup()
    const governed = await findOrCreateSession(pool, { workspaceId, principalId, adapter: 'slack', threadRef: 'C1:5.1' })
    await pool.query(`UPDATE sessions SET engine_cwd = '/p', engine_session_id = 'chat-1', courier_target = 'agents-39 [a1a227]', live_control_claimed_at = now() WHERE id = $1`, [governed.id])

    const result = await intakeMention(pool, { ...intakeParams(workspaceId, principalId, 'C1:5.1', 'C1:5.2'), adopt: true })

    expect(result).toMatchObject({ kind: 'created', session: { id: governed.id, mode: 'autonomous' } })
    // The task carries the chat on: its turns resume chat-1 in /p.
    expect(result).toMatchObject({ task: { chatSessionId: 'chat-1', chatCwd: '/p', engineSessionId: 'chat-1', accountKey: null } })
    // The attachment ends with the chat, so the next message routes to the task instead of parking again.
    expect(await findActiveSession(pool, { workspaceId, adapter: 'slack', threadRef: 'C1:5.1' })).toMatchObject({ mode: 'autonomous', engineCwd: null, engineSessionId: null, courierTarget: null })
    const { rows } = await pool.query('SELECT 1 FROM sessions WHERE id = $1 AND live_control_claimed_at IS NULL', [governed.id])
    expect(rows).toHaveLength(1)
    expect(await count('sessions', workspaceId)).toBe(1)
  })

  it('adopts a closed Codex chat\'s thread as a task in its folder with no chat id, for a new task and an existing one', async () => {
    const { workspaceId, principalId } = await setup()
    const linked = await findOrCreateSession(pool, { workspaceId, principalId, adapter: 'slack', threadRef: 'C1:6.1' })
    await pool.query(`UPDATE sessions SET engine_cwd = '/p', engine_session_id = 'codex-chat', engine_kind = 'codex' WHERE id = $1`, [linked.id])

    const result = await intakeMention(pool, { ...intakeParams(workspaceId, principalId, 'C1:6.1', 'C1:6.2'), adopt: true })

    expect(result).toMatchObject({ kind: 'created', session: { id: linked.id, mode: 'autonomous' }, task: { chatSessionId: null, chatCwd: '/p', engineSessionId: null } })
    expect(await findActiveSession(pool, { workspaceId, adapter: 'slack', threadRef: 'C1:6.1' })).toMatchObject({ engineKind: 'claude', engineSessionId: null })

    // A thread whose task already exists (Relay answered it earlier) is relinked to a Codex chat, then adopted again.
    await pool.query(`UPDATE sessions SET mode = 'governed', engine_cwd = '/q', engine_session_id = 'codex-chat-2', engine_kind = 'codex' WHERE id = $1`, [linked.id])
    await pool.query(`UPDATE autonomous_tasks SET chat_session_id = 'old-claude', engine_session_id = 'old-claude' WHERE session_id = $1`, [linked.id])
    const again = await intakeMention(pool, { ...intakeParams(workspaceId, principalId, 'C1:6.1', 'C1:6.3'), adopt: true })

    expect(again).toMatchObject({ kind: 'appended', task: { chatSessionId: null, chatCwd: '/q', engineSessionId: null } })
  })

  it('changes nothing in a thread that already has a governed session', async () => {
    const { workspaceId, principalId } = await setup()
    const governed = await findOrCreateSession(pool, { workspaceId, principalId, adapter: 'slack', threadRef: 'C1:4.1' })

    const result = await intakeMention(pool, intakeParams(workspaceId, principalId, 'C1:4.1', 'C1:4.2'))

    expect(result).toEqual({ kind: 'not_autonomous' })
    expect(governed.mode).toBe('governed')
    expect(await count('autonomous_tasks', workspaceId)).toBe(0)
    expect(await count('outbox', workspaceId)).toBe(0)
  })

  it('fences writes by lease generation and refuses to lease a cancelled task', async () => {
    const { workspaceId, principalId } = await setup()
    const created = await intakeMention(pool, intakeParams(workspaceId, principalId, 'C1:5.1', 'C1:5.1'))
    if (created.kind !== 'created') throw new Error('expected a new task')
    const taskId = created.task.id

    const first = await acquireLease(pool, taskId, 'daemon-a', 60_000)
    if (!first) throw new Error('expected a lease')
    expect(await renewLease(pool, first, 60_000)).toBe(true)
    expect(await acquireLease(pool, taskId, 'daemon-b', 60_000)).toBeUndefined()

    // Expire it, let another holder take it, and the first holder's write is dropped.
    await pool.query(`UPDATE autonomous_tasks SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [taskId])
    const second = await acquireLease(pool, taskId, 'daemon-b', 60_000)
    if (!second) throw new Error('expected the expired lease to be taken')
    expect(second.generation).toBe(first.generation + 1)
    expect(await updateTask(pool, first, { accountKey: 'claude' })).toBeUndefined()
    expect(await renewLease(pool, first, 60_000)).toBe(false)
    expect((await updateTask(pool, second, { accountKey: 'claude2' }))?.accountKey).toBe('claude2')

    await requestCancel(pool, taskId)
    await pool.query(`UPDATE autonomous_tasks SET lease_expires_at = NULL WHERE id = $1`, [taskId])
    expect(await acquireLease(pool, taskId, 'daemon-c', 60_000)).toBeUndefined()
    expect((await loadTask(pool, taskId))?.cancelRequestedAt).not.toBeNull()
  })

  describe('markTaskPaused', () => {
    const file = (slackFileId: string) => ({ slackFileId, name: `${slackFileId}.txt`, url: `https://files.slack.com/${slackFileId}`, sizeBytes: 1, status: 'pending' as const })

    it('drops the messages and files up to the stop, keeps later ones, leaves one stopped note and fences the old lease', async () => {
      const { workspaceId, principalId } = await setup()
      const before = intakeParams(workspaceId, principalId, 'C1:7.1', 'C1:7.1')
      const created = await intakeMention(pool, { ...before, event: { ...before.event, fileIds: ['F_OLD'], receivedAt: '2026-11-07T06:00:00.000Z' }, files: [file('F_OLD')] })
      if (created.kind !== 'created') throw new Error('expected a new task')
      const taskId = created.task.id
      const after = intakeParams(workspaceId, principalId, 'C1:7.1', 'C1:7.3')
      await intakeMention(pool, { ...after, event: { ...after.event, fileIds: ['F_NEW'], receivedAt: '2026-11-07T06:00:02.000Z' }, files: [file('F_NEW')] })
      await pool.query(`UPDATE autonomous_tasks SET pending_notes = '["an old relay note"]'::jsonb WHERE id = $1`, [taskId])
      const held = await acquireLease(pool, taskId, 'daemon-a', 60_000)
      if (!held) throw new Error('expected a lease')
      await requestCancel(pool, taskId)

      const result = await markTaskPaused(pool, taskId, '2026-11-07T06:00:01.000Z')

      if (result.kind !== 'paused') throw new Error(`expected paused, got ${result.kind}`)
      const task = result.task
      expect(task.cancelRequestedAt).toBeNull()
      expect(task.phase).toBe(created.task.phase)
      expect(task.pendingEvents.map((event) => event.id)).toEqual(['C1:7.3'])
      expect(task.files.map((kept) => kept.slackFileId)).toEqual(['F_NEW'])
      expect(task.pendingNotes).toEqual([PAUSED_NOTE])
      expect(task.nextWakeupAt).not.toBeNull()
      expect(task.leaseGeneration).toBe(held.generation + 1)
      expect(await updateTask(pool, held, { accountKey: 'claude' })).toBeUndefined()
      expect(await acquireLease(pool, taskId, 'daemon-b', 60_000)).toBeDefined()
    })

    it('leaves no wakeup when nothing was sent after the stop', async () => {
      const { workspaceId, principalId } = await setup()
      const created = await intakeMention(pool, intakeParams(workspaceId, principalId, 'C1:8.1', 'C1:8.1'))
      if (created.kind !== 'created') throw new Error('expected a new task')

      const result = await markTaskPaused(pool, created.task.id, new Date(Date.now() + 1_000).toISOString())

      if (result.kind !== 'paused') throw new Error(`expected paused, got ${result.kind}`)
      expect(result.task.pendingEvents).toEqual([])
      expect(result.task.nextWakeupAt).toBeNull()
    })

    it('never reopens an ended task', async () => {
      const { workspaceId, principalId } = await setup()
      const created = await intakeMention(pool, intakeParams(workspaceId, principalId, 'C1:9.1', 'C1:9.1'))
      if (created.kind !== 'created') throw new Error('expected a new task')
      await markTaskStopped(pool, created.task.id)

      expect(await markTaskPaused(pool, created.task.id, new Date().toISOString())).toEqual({ kind: 'ended' })
      const task = await loadTask(pool, created.task.id)
      expect(task?.phase).toBe('stopped')
      expect(task?.cancelRequestedAt).not.toBeNull()
    })
  })

  describe('model and effort asked in the thread', () => {
    async function ask(workspaceId: string, principalId: string, eventId: string, change: Record<string, string | null>, extra: Partial<IntakeMentionParams> = {}) {
      const outbox = {
        async enqueue(action: { kind: string; text?: string }, workspace: string, executor?: PoolClient) {
          await (executor ?? pool).query(`INSERT INTO outbox (workspace_id, adapter, action, next_attempt_at) VALUES ($1, 'test', $2, now())`, [workspace, action])
          return ''
        },
      }
      const result = await intakeMention(pool, { ...intakeParams(workspaceId, principalId, 'C1:20.1', eventId), settings: { ask: { change }, outbox }, ...extra })
      if (result.kind === 'not_autonomous') throw new Error('expected a task')
      return result.task
    }
    async function answers(workspaceId: string): Promise<string[]> {
      const { rows } = await pool.query<{ text: string }>(`SELECT action->>'text' AS text FROM outbox WHERE workspace_id = $1 ORDER BY created_at, id`, [workspaceId])
      return rows.map((row) => row.text)
    }

    it('saves it with the message, keeps the half not named, resets on default, and answers once per message', async () => {
      const { workspaceId, principalId } = await setup()

      expect(await ask(workspaceId, principalId, 'C1:20.1', { model: 'opus', effort: 'high' })).toMatchObject({ agentModel: 'opus', agentEffort: 'high' })
      await ask(workspaceId, principalId, 'C1:20.2', { effort: 'low' })
      const redelivered = await ask(workspaceId, principalId, 'C1:20.2', { effort: 'max' })
      expect(redelivered).toMatchObject({ agentModel: 'opus', agentEffort: 'low' })
      const same = await ask(workspaceId, principalId, 'C1:20.3', { effort: 'low' })
      const reset = await ask(workspaceId, principalId, 'C1:20.4', { model: null, effort: null })

      expect(reset).toMatchObject({ agentModel: null, agentEffort: null })
      // Only a message that changed something waits for a new run.
      expect(same.pendingEvents.map((event) => event.newSettings ?? false)).toEqual([true, true, false])
      expect(await answers(workspaceId)).toEqual([
        'This thread now runs on opus at high effort.',
        'This thread now runs on opus at low effort.',
        'This thread now runs on opus at low effort.',
        'This thread now runs on the default model and effort.',
      ])
    })

    it('refuses a pair that cannot run and leaves the settings alone', async () => {
      const { workspaceId, principalId } = await setup()
      await ask(workspaceId, principalId, 'C1:20.1', { model: 'astra', effort: 'ultra' })

      const task = await ask(workspaceId, principalId, 'C1:20.2', { model: 'opus' })

      expect(task).toMatchObject({ agentModel: 'astra', agentEffort: 'ultra' })
      expect((await answers(workspaceId)).at(-1)).toContain('ultra effort works with a Codex model only')
    })

    it('takes none for a reminder, a stopped task or a failed intake', async () => {
      const { workspaceId, principalId } = await setup()

      await expect(
        intakeMention(failingPool('UPDATE autonomous_tasks SET agent_model'), {
          ...intakeParams(workspaceId, principalId, 'C1:20.1', 'C1:20.1'),
          settings: { ask: { change: { model: 'opus' } }, outbox: { enqueue: async () => '' } },
        }),
      ).rejects.toThrow('injected failure')
      expect(await count('autonomous_tasks', workspaceId)).toBe(0)

      const reminder = await ask(workspaceId, principalId, 'C1:20.1', {}, { readOnly: true })
      const reply = await ask(workspaceId, principalId, 'C1:20.2', { model: 'opus' })
      expect([reminder.agentModel, reply.agentModel]).toEqual([null, null])
      expect((await answers(workspaceId)).at(-1)).toContain('a reminder task')

      await markTaskStopped(pool, reply.id)
      const before = await answers(workspaceId)
      const stopped = await ask(workspaceId, principalId, 'C1:20.3', { model: 'opus' })
      expect(stopped.agentModel).toBeNull()
      expect(await answers(workspaceId)).toEqual(before)
    })
  })

  it('leaves existing approval rows readable with a null receipt and the standard kind', async () => {
    const { rows } = await pool.query<{ column_name: string; column_default: string | null }>(
      `SELECT column_name, column_default FROM information_schema.columns
       WHERE table_name = 'approvals' AND column_name IN ('receipt', 'kind', 'allowed_principal_ids', 'operation_id')
       ORDER BY column_name`,
    )
    expect(rows.map((row) => row.column_name)).toEqual(['allowed_principal_ids', 'kind', 'operation_id', 'receipt'])
    expect(rows.find((row) => row.column_name === 'kind')?.column_default).toContain('standard')
  })
})
