import type { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { databaseNow, publishChannel } from '../../src/chat/slack/directory-store.js'
import { runBoardAdd, runBoardMove, runBoardPut } from '../../src/cli/board.js'
import { listBoards } from '../../src/board/store.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'
import { useTestRelayHome } from '../support/relay-home.js'

type Post = { ref: { channel: string; thread?: string }; text: string }

describe('task board alerts', () => {
  let pool: Pool
  let restoreHome: () => void

  beforeAll(async () => {
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl)
    await applyMigrations(pool, 'src/db/migrations')
    restoreHome = useTestRelayHome()
  })

  afterAll(async () => {
    restoreHome()
    await closePool(pool)
  })

  async function setup() {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const owner = `U_${randomUUID().replaceAll('-', '')}`
    await provisionPrincipal(pool, workspaceId, 'slack', owner, 'Operator', ['operator'])
    await publishChannel(pool, workspaceId, { id: 'C_WORK', name: 'project', purpose: '', isPrivate: false }, [owner], await databaseNow(pool))
    const alert = { channel: 'project', ownerDm: owner }
    const posts = async (): Promise<Post[]> =>
      (await pool.query<{ action: Post }>('SELECT action FROM outbox WHERE workspace_id = $1 ORDER BY created_at', [workspaceId])).rows.map((row) => row.action)
    const sent = (ts: string) => pool.query(`UPDATE outbox SET status = 'sent', sent_ref = jsonb_build_object('channel', 'C_WORK', 'message', $2::text) WHERE workspace_id = $1 AND sent_ref IS NULL`, [workspaceId, ts])
    let revision = 0
    const put = (cards: { key: string; lane: string; title?: string; link?: string }[], extra: Record<string, unknown> = { alert }, now?: Date) =>
      runBoardPut(pool, { board: 'work', source: 'jira', workspaceId, raw: JSON.stringify({ revision: ++revision, complete: true, cards: cards.map((c) => ({ title: `Title ${c.key}`, ...c })) }), ...extra, ...(now === undefined ? {} : { now }) })
    return { workspaceId, owner, alert, posts, sent, put }
  }

  it('posts once for each newly waiting card, in one thread a day, mentioning the owner', async () => {
    const { owner, alert, posts, sent, put } = await setup()
    const day = new Date('2026-03-02T09:00:00')
    await put([{ key: 'A-1', lane: 'needs_you', link: 'https://example.test/1' }, { key: 'A-2', lane: 'needs_you' }, { key: 'A-3', lane: 'working' }], { alert }, day)
    expect(await posts()).toEqual([
      { kind: 'post', ref: { channel: 'C_WORK' }, text: `<@${owner}> Board work: 2 cards need you\n• A-1 Title A-1 https://example.test/1\n• A-2 Title A-2` },
    ])

    // Still waiting, so nothing new to say; a send before the thread exists goes to the channel.
    await put([{ key: 'A-1', lane: 'needs_you' }, { key: 'A-2', lane: 'needs_you' }, { key: 'A-3', lane: 'needs_you' }], { alert }, day)
    expect((await posts()).at(-1)).toMatchObject({ ref: { channel: 'C_WORK' }, text: `<@${owner}> Board work: 1 card needs you\n• A-3 Title A-3` })
    expect(await posts()).toHaveLength(2)

    await sent('111.000100')
    await put([{ key: 'A-4', lane: 'needs_you' }], { alert }, day)
    expect((await posts()).at(-1)?.ref).toEqual({ channel: 'C_WORK', thread: '111.000100' })

    await put([{ key: 'A-5', lane: 'needs_you' }], { alert }, new Date('2026-03-03T09:00:00'))
    expect((await posts()).at(-1)?.ref).toEqual({ channel: 'C_WORK' })
  })

  it('says nothing without a channel, and keeps mention codes from a ticket out of the message', async () => {
    const { posts, put, alert } = await setup()
    await put([{ key: 'A-1', lane: 'needs_you' }], {})
    expect(await posts()).toEqual([])
    await put([{ key: 'A-2', lane: 'needs_you', title: '<!channel> ping <@U1>\nsecond line' }], { alert })
    const [post] = await posts()
    expect(post?.text).toContain('• A-2 ‹!channel› ping ‹@U1› second line')
    expect(post?.text).not.toContain('<!channel>')
  })

  it('keeps a long list within one short message', async () => {
    const { posts, put } = await setup()
    await put(Array.from({ length: 30 }, (_, n) => ({ key: `A-${n}`, lane: 'needs_you', title: 'A long title '.repeat(5) })))
    const [post] = await posts()
    expect(post?.text.length).toBeLessThanOrEqual(500)
    expect(post?.text).toMatch(/30 cards need you[\s\S]*and \d+ more$/)
  })

  it('alerts for your own card when it is added or moved to Needs you, and stores nothing when the channel is unknown', async () => {
    const { workspaceId, alert, posts } = await setup()
    const at = { board: 'work', workspaceId, alert }
    await runBoardAdd(pool, { ...at, title: 'Later' })
    expect(await posts()).toEqual([])
    await runBoardMove(pool, { ...at, key: '1', lane: 'needs_you' })
    await runBoardMove(pool, { ...at, key: '1', lane: 'needs_you' })
    await runBoardAdd(pool, { ...at, title: 'Now', lane: 'needs_you' })
    expect((await posts()).map((post) => post.text.split('\n')[1])).toEqual(['• 1 Later', '• 2 Now'])
    await expect(runBoardAdd(pool, { board: 'other', workspaceId, title: 'x', alert: { channel: 'nowhere', ownerDm: alert.ownerDm } })).rejects.toThrow(/no channel called nowhere/)
    expect((await listBoards(pool, workspaceId)).map((board) => board.name)).toEqual(['work'])
  })
})
