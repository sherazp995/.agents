import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { closePool, createPool } from '../../src/db/pool.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import { createLogger } from '../../src/obs/logger.js'
import { createScheduler, type TurnRequestContext, type TurnResult } from '../../src/autonomous/scheduler.js'
import { intakeMention, loadTask, type TaskFile } from '../../src/autonomous/store.js'
import type { ThreadChoice } from '../../src/autonomous/model-choice.js'
import { getTestDatabaseUrl } from '../support/database.js'
import { useTestRelayHome } from '../support/relay-home.js'

describe('the scheduler with a thread whose model or effort changes', () => {
  let pool: Pool
  let restoreHome: () => void

  beforeAll(async () => {
    restoreHome = useTestRelayHome()
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl)
    await applyMigrations(pool, 'src/db/migrations')
  })

  afterAll(async () => {
    restoreHome()
    await closePool(pool)
  })

  async function thread() {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Owner', ['member'])
    const threadRef = `slack:C1:${randomUUID()}`
    const say = async (text: string, change?: Partial<ThreadChoice>, files: TaskFile[] = []) => {
      const result = await intakeMention(pool, {
        workspaceId,
        principalId,
        adapter: 'slack',
        threadRef,
        event: { id: `C1:${randomUUID()}`, principalId, text, ref: { channel: 'C1', message: '1.1' }, fileIds: files.map((file) => file.slackFileId), receivedAt: new Date().toISOString() },
        replyRef: { channel: 'C1', thread: '1.1' },
        files,
        ...(change !== undefined ? { settings: { ask: { change }, outbox: { enqueue: async () => '' } } } : {}),
      })
      if (result.kind === 'not_autonomous') throw new Error('expected a task')
      return result.task
    }
    return { workspaceId, task: await say('build the report'), say }
  }

  function scheduler(workspaceId: string, runTurn: (context: TurnRequestContext) => Promise<TurnResult>) {
    return createScheduler({
      pool,
      workspaceId,
      owner: `test-${randomUUID()}`,
      post: async () => 'dispatch',
      replyRef: async () => ({ channel: 'C1', thread: '1.1' }),
      isKillSwitchEngaged: async () => false,
      effects: { runTurn, downloadFiles: async () => [], settleApprovals: async () => undefined, cleanupStopped: async () => undefined, sweep: async () => undefined },
      log: createLogger('fatal'),
      tickMs: 20,
    })
  }

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const reply: TurnResult = { kind: 'outcome', outcome: { kind: 'reply', text: 'done', sessionId: 's' }, accountKey: 'claude', runId: randomUUID(), notes: [] }

  it('keeps a change, and everything after it, out of the running turn, even while its file downloads', async () => {
    const { workspaceId, task, say } = await thread()
    const file: TaskFile = { slackFileId: 'F1', name: 'a.png', url: 'https://files.slack.com/a.png', sizeBytes: 1, status: 'pending' }
    const sent: string[] = []

    await scheduler(workspaceId, async (context) => {
      if (context.inbox) context.inbox.send = (text) => sent.push(text) > 0
      await say('also add a chart')
      while (sent.length === 0) await pause(20)
      await say('model: opus', { model: 'opus' }, [file])
      await say('and a table')
      await pause(150)
      return reply
    }).tick()

    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('also add a chart')
    expect((await loadTask(pool, task.id))?.pendingEvents.map((event) => event.text)).toEqual(['model: opus', 'and a table'])
  })

  it.each([
    ['sleeps until a login frees up', false],
    ['wakes at once for a message that arrived meanwhile', true],
  ])('with no login free, %s', async (_case, spoke) => {
    const { workspaceId, task, say } = await thread()
    const wakeAtMs = Date.now() + 3_600_000

    await scheduler(workspaceId, async () => {
      await pause(5)
      if (spoke) await say('model: sonnet', { model: 'sonnet' })
      return { kind: 'no_account', wakeAtMs, reason: 'all cooling' }
    }).tick()

    const next = (await loadTask(pool, task.id))?.nextWakeupAt?.getTime() ?? 0
    expect(next === wakeAtMs).toBe(!spoke)
    expect(next < Date.now() + 1_000).toBe(spoke)
  })
})
