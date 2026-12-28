import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { listTasks, replyToTask } from '../../src/cli/tasks.js'
import type { ChatAction } from '../../src/chat/contract.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { createLogger } from '../../src/obs/logger.js'
import { commandRefusal, deliverTerminalReplies, refuseTerminalReplies, type TerminalReplyDeps } from '../../src/tasks/terminal-replies.js'
import { reportStatus } from '../../src/tasks/status-store.js'
import { getTestDatabaseUrl } from '../support/database.js'
import { consumeInput, ownedTask } from './support.js'
import { useTestRelayHome } from '../support/relay-home.js'

const HERE = { host: null, isDefault: true }

describe('terminal answers', () => {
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

  async function asked(roles?: string[]) {
    const t = await ownedTask(pool, roles)
    await consumeInput(pool, t.sessionId)
    await reportStatus(pool, t.sessionId, { state: 'needs_you', note: 'Which branch?' })
    const viewer = { userId: t.userId, host: null }
    const [task] = await listTasks(pool, t.workspaceId, viewer)
    if (!task) throw new Error('expected the task to be listed')
    const posts: ChatAction[] = []
    const deps: TerminalReplyDeps = { pool, workspaceId: t.workspaceId, log: createLogger('fatal'), post: async (action) => void posts.push(action) }
    const answer = async () =>
      (await pool.query('SELECT state, reason FROM terminal_replies WHERE workspace_id = $1', [t.workspaceId])).rows[0]
    const events = async () =>
      (await pool.query('SELECT pending_events AS e FROM autonomous_tasks WHERE id = $1', [t.taskId])).rows[0].e
    return { ...t, viewer, task, posts, deps, answer, events }
  }

  it('posts the answer in the thread when queued and hands it to the task once, even when delivery runs twice', async () => {
    const t = await asked()
    await replyToTask(pool, t.workspaceId, t.viewer, t.task, { revision: t.task.revision, text: 'use main' })
    const outbox = await pool.query(`SELECT action->>'text' AS text FROM outbox WHERE workspace_id = $1`, [t.workspaceId])
    expect(outbox.rows).toEqual([{ text: `**${t.userId}, from the terminal:** use main` }])

    await deliverTerminalReplies(t.deps, HERE)
    // Cut off after intake and before the row was marked: the next pass runs it again.
    await pool.query(`UPDATE terminal_replies SET state = 'queued' WHERE workspace_id = $1`, [t.workspaceId])
    await deliverTerminalReplies(t.deps, HERE)

    expect(await t.answer()).toEqual({ state: 'handed', reason: '' })
    expect(await t.events()).toMatchObject([{ text: 'use main', principalId: t.principalId }])
    expect(t.posts).toEqual([])
  })

  it('posts and lists no real name in a channel that hides them', async () => {
    const t = await asked()
    const home = mkdtempSync(join(tmpdir(), 'relay-hide-'))
    const before = process.env.RELAY_HOME
    mkdirSync(join(home, 'config'))
    writeFileSync(join(home, 'config', 'relay.config.yaml'), readFileSync('config/relay.config.yaml', 'utf8'))
    writeFileSync(join(home, 'config', 'relay.local.yaml'), `failover:\n  host: test\nlauncher:\n  dm_to: ${t.userId}\nslack:\n  hide_names:\n    - channel: C1\n      call_me: Hassan\n`)
    process.env.RELAY_HOME = home
    try {
      const [listed] = await listTasks(pool, t.workspaceId, t.viewer)
      expect(listed?.person).toBe('Hassan')
      await replyToTask(pool, t.workspaceId, t.viewer, t.task, { revision: t.task.revision, text: 'use main' })
      const outbox = await pool.query(`SELECT action->>'text' AS text FROM outbox WHERE workspace_id = $1`, [t.workspaceId])
      expect(outbox.rows).toEqual([{ text: '**Hassan, from the terminal:** use main' }])
    } finally {
      if (before === undefined) delete process.env.RELAY_HOME
      else process.env.RELAY_HOME = before
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('leaves an answer for the laptop that runs the task, and keeps who asked for it', async () => {
    const t = await asked()
    await replyToTask(pool, t.workspaceId, t.viewer, t.task, { revision: t.task.revision, text: 'use main' })
    await deliverTerminalReplies(t.deps, { host: 'laptop-b', isDefault: false })
    expect(await t.answer()).toMatchObject({ state: 'queued' })
    await deliverTerminalReplies(t.deps, { host: 'laptop-a', isDefault: true })
    expect(await t.answer()).toMatchObject({ state: 'handed' })
    const { rows } = await pool.query('SELECT requester_principal_id AS who, read_only FROM autonomous_tasks WHERE id = $1', [t.taskId])
    expect(rows[0]).toEqual({ who: t.principalId, read_only: false })
  })

  it('refuses an answer the thread has moved past, and says so in the thread', async () => {
    const t = await asked()
    await replyToTask(pool, t.workspaceId, t.viewer, t.task, { revision: t.task.revision, text: 'use main' })
    await t.say('never mind')
    await deliverTerminalReplies(t.deps, HERE)

    expect(await t.answer()).toMatchObject({ state: 'refused', reason: expect.stringContaining('moved on') })
    expect(await t.events()).toMatchObject([{ text: 'never mind' }])
    expect(t.posts).toHaveLength(1)
  })

  it('refuses at delivery a command, an open chat and the kill switch, each on its own', async () => {
    const queued = async () => {
      const t = await asked()
      await replyToTask(pool, t.workspaceId, t.viewer, t.task, { revision: t.task.revision, text: 'use main' })
      return t
    }
    const command = await queued()
    await pool.query(`UPDATE terminal_replies SET body = 'stop' WHERE workspace_id = $1`, [command.workspaceId])
    await deliverTerminalReplies(command.deps, HERE)
    expect(await command.answer()).toMatchObject({ reason: expect.stringContaining('command') })

    const chat = await queued()
    await pool.query(`UPDATE sessions SET mode = 'governed', live_control_claimed_at = now() WHERE id = $1`, [chat.sessionId])
    await deliverTerminalReplies(chat.deps, HERE)
    expect(await chat.answer()).toMatchObject({ reason: expect.stringContaining('open chat') })

    const killed = await queued()
    await refuseTerminalReplies(killed.deps, HERE, 'the kill switch is engaged')
    expect(await killed.answer()).toEqual({ state: 'refused', reason: 'the kill switch is engaged' })
  })

  it('refuses at delivery when the sender is no longer an owner or the task was stopped', async () => {
    const demoted = await asked()
    await replyToTask(pool, demoted.workspaceId, demoted.viewer, demoted.task, { revision: demoted.task.revision, text: 'use main' })
    await pool.query(`UPDATE principals SET roles = ARRAY['member'] WHERE id = $1`, [demoted.principalId])
    await deliverTerminalReplies(demoted.deps, HERE)
    expect(await demoted.answer()).toMatchObject({ state: 'refused', reason: expect.stringContaining('owner') })

    const stopped = await asked()
    await replyToTask(pool, stopped.workspaceId, stopped.viewer, stopped.task, { revision: stopped.task.revision, text: 'use main' })
    await pool.query(`UPDATE autonomous_tasks SET phase = 'stopped' WHERE id = $1`, [stopped.taskId])
    await deliverTerminalReplies(stopped.deps, HERE)
    expect(await stopped.answer()).toMatchObject({ state: 'refused', reason: expect.stringContaining('ended') })
    expect(await stopped.events()).toEqual([])
  })

  it('queues nothing without a configured user, for an older revision, or for a command', async () => {
    const t = await asked()
    const send = (viewer: { userId: string | undefined; host: null; answers?: boolean }, revision: number, text: string) =>
      replyToTask(pool, t.workspaceId, viewer, t.task, { revision, text })
    await expect(send({ userId: undefined, host: null }, t.task.revision, 'ok')).rejects.toThrow('launcher.dm_to')
    await expect(send(t.viewer, t.task.revision - 1, 'ok')).rejects.toThrow('moved on')
    await expect(send(t.viewer, t.task.revision, 'stop')).rejects.toThrow('command')
    await expect(send({ ...t.viewer, answers: false }, t.task.revision, 'ok')).rejects.toThrow('autonomous.enabled')
    await pool.query(`UPDATE principals SET roles = ARRAY['member'] WHERE id = $1`, [t.principalId])
    await expect(send(t.viewer, t.task.revision, 'ok')).rejects.toThrow('not an owner')
    expect(await t.answer()).toBeUndefined()
    expect(['!rm -rf .', 'direct deploy', 'relay end'].map((text) => commandRefusal(text) !== undefined)).toEqual([true, true, true])
    expect(commandRefusal('yes, push it')).toBeUndefined()
  })
})
