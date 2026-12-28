import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { listTasks } from '../../src/cli/tasks.js'
import { enqueueLiveControlMessage } from '../../src/live/control.js'
import { dropFolderQuestions, guessStatus, hideThread, recordFolderQuestion, reportStatus } from '../../src/tasks/status-store.js'
import { getTestDatabaseUrl } from '../support/database.js'
import { consumeInput, ownedTask } from './support.js'
import { useTestRelayHome } from '../support/relay-home.js'

describe('thread status', () => {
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

  const row = async (workspaceId: string) =>
    (await pool.query(`SELECT state, note, source, hidden, revision::int AS revision FROM thread_status WHERE workspace_id = $1`, [workspaceId])).rows[0]

  it('saves a report only once no newer message waits, and a new message makes it working again', async () => {
    const t = await ownedTask(pool)
    expect(await row(t.workspaceId)).toMatchObject({ state: 'working', revision: 1 })

    await reportStatus(pool, t.sessionId, { state: 'finished', note: 'late' })
    expect(await row(t.workspaceId)).toMatchObject({ state: 'working', revision: 1 })

    await consumeInput(pool, t.sessionId)
    await reportStatus(pool, t.sessionId, { state: 'needs_you', note: 'Which branch?' })
    await hideThread(pool, t.sessionId)
    expect(await row(t.workspaceId)).toMatchObject({ state: 'needs_you', note: 'Which branch?', hidden: true, revision: 2 })

    await t.say('main')
    expect(await row(t.workspaceId)).toMatchObject({ state: 'working', note: '', hidden: false, revision: 3 })
  })

  it('drops a report while a message waits for an open chat', async () => {
    const t = await ownedTask(pool)
    await consumeInput(pool, t.sessionId)
    await enqueueLiveControlMessage(pool, { workspaceId: t.workspaceId, sessionId: t.sessionId, principalId: t.principalId, body: 'and this', replyRef: '{}' })
    await reportStatus(pool, t.sessionId, { state: 'finished', note: '' })
    expect(await row(t.workspaceId)).toMatchObject({ state: 'working' })
  })

  it('guesses a thread that reported nothing, and never replaces what a reply reported', async () => {
    const t = await ownedTask(pool)
    await consumeInput(pool, t.sessionId)
    expect(await guessStatus(pool, t.sessionId, { state: 'waiting', note: 'review' })).toBe(true)
    expect(await row(t.workspaceId)).toMatchObject({ state: 'waiting', source: 'guess' })
    await reportStatus(pool, t.sessionId, { state: 'finished', note: '' })
    expect(await guessStatus(pool, t.sessionId, { state: 'waiting', note: 'x' })).toBe(false)
  })

  it("drops only this laptop's folder questions at start, lists none past its time, and leaves statuses alone", async () => {
    const t = await ownedTask(pool)
    await recordFolderQuestion(pool, { workspaceId: t.workspaceId, threadRef: 'C9:9.9', principalId: t.principalId, note: 'Which folder?', ttlMs: 60_000 })
    await recordFolderQuestion(pool, { workspaceId: t.workspaceId, threadRef: 'C9:8.8', principalId: t.principalId, note: 'Which folder?', ttlMs: -1000, host: 'laptop-b' })
    await dropFolderQuestions(pool, t.workspaceId, undefined, '')
    const listed = await listTasks(pool, t.workspaceId, { userId: undefined, host: null })
    expect(listed.map((task) => task.threadRef)).toEqual([t.threadRef])
    await dropFolderQuestions(pool, t.workspaceId, undefined, 'laptop-b')
    expect((await pool.query('SELECT thread_ref FROM thread_status WHERE workspace_id = $1', [t.workspaceId])).rows).toEqual([{ thread_ref: t.threadRef }])
  })
})
