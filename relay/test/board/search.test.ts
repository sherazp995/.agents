import type { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PAGE_SIZE, listSources, searchCards, type Search } from '../../src/board/search.js'
import { listBoards, putCards, takeCard, type Card } from '../../src/board/store.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'

const card = (key: string, extra: Partial<Card> = {}): Card => ({ key, lane: 'working', title: `Title ${key}`, link: null, facts: [], stages: [], ...extra })

describe('searching cards', () => {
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

  const workspace = (): Promise<string> => resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
  const put = (id: string, board: string, source: string, cards: Card[], revision = 1) =>
    putCards(pool, id, board, source, { publisher: null, revision, running: false, complete: true, cards })

  it('filters by words, board, source, column and change date, alone and together', async () => {
    const id = await workspace()
    await put(id, 'work', 'jira', [
      card('PROJ-1', { title: 'Fix the login page', label: 'repo#7', facts: [{ name: 'Sprint', value: 'Blue 12' }] }),
      card('PROJ-2', { title: 'Write the notes', lane: 'done' }),
      card('PROJ-3', { title: 'Login redirects', lane: 'todo' }),
      card('PROJ-4', { title: '100% sure_thing' }),
    ])
    await put(id, 'home', 'own', [card('1', { title: 'Buy a login token' })])
    await takeCard(pool, id, 'work', 'jira', 'PROJ-3', 'me')
    const keys = async (search: Partial<Search>): Promise<string[]> => (await searchCards(pool, id, { page: 1, ...search })).cards.map((c) => c.key).sort()

    expect(await keys({})).toEqual(['1', 'PROJ-1', 'PROJ-2', 'PROJ-3', 'PROJ-4'])
    expect(await keys({ words: 'LOGIN' })).toEqual(['1', 'PROJ-1', 'PROJ-3'])
    expect(await keys({ words: 'login page' })).toEqual(['PROJ-1'])
    for (const words of ['repo#7', 'blue', 'sprint', 'proj-1']) expect(await keys({ words })).toEqual(['PROJ-1'])
    // Letters, not wildcards, and the names inside a stored fact are not words of the card.
    for (const [words, found] of [['%', ['PROJ-4']], ['_', ['PROJ-4']], ['\\', []], ['value', []]] as const) expect(await keys({ words })).toEqual(found)
    expect(await keys({ board: 'home' })).toEqual(['1'])
    expect(await keys({ source: 'jira', words: 'login' })).toEqual(['PROJ-1', 'PROJ-3'])
    // The column a card shows in: a taken to do card is under Working.
    expect(await keys({ lane: 'working', board: 'work' })).toEqual(['PROJ-1', 'PROJ-3', 'PROJ-4'])
    expect(await keys({ lane: 'todo' })).toEqual([])
    expect(await keys({ lane: 'done' })).toEqual(['PROJ-2'])

    await pool.query("UPDATE task_cards SET changed_at = '2026-03-10T12:00:00Z' WHERE workspace_id = $1 AND key = 'PROJ-2'", [id])
    expect(await keys({ until: new Date('2026-03-11T00:00:00Z') })).toEqual(['PROJ-2'])
    expect(await keys({ from: new Date('2026-03-11T00:00:00Z') })).not.toContain('PROJ-2')
    expect(await keys({ from: new Date('2026-03-10T00:00:00Z'), until: new Date('2026-03-11T00:00:00Z'), lane: 'done' })).toEqual(['PROJ-2'])
    expect(await listSources(pool, id)).toEqual(['jira', 'own'])
  })

  it('gives fifty a page, newest change first and in a fixed order between equals, and counts them all', async () => {
    const id = await workspace()
    await put(id, 'work', 'jira', Array.from({ length: PAGE_SIZE + 3 }, (_, n) => card(`k${String(n).padStart(2, '0')}`, { lane: 'done' })))
    await pool.query("UPDATE task_cards SET changed_at = now() + interval '1 minute' WHERE workspace_id = $1 AND key = 'k40'", [id])
    const [first, second] = [await searchCards(pool, id, { page: 1 }), await searchCards(pool, id, { page: 2 })]
    expect([first.total, first.cards.length, second.cards.length]).toEqual([PAGE_SIZE + 3, PAGE_SIZE, 3])
    expect(first.cards.slice(0, 3).map((c) => c.key)).toEqual(['k40', 'k00', 'k01'])
    expect(second.cards.map((c) => c.key)).toEqual(['k50', 'k51', 'k52'])
  })

  it('reads only the newest finished cards onto a board, and still counts every one', async () => {
    const id = await workspace()
    await put(id, 'work', 'jira', [card('open'), ...Array.from({ length: 5 }, (_, n) => card(`d${n}`, { lane: 'done' }))])
    await pool.query("UPDATE task_cards SET changed_at = changed_at + interval '1 minute' WHERE workspace_id = $1 AND key = 'd4'", [id])
    const [board] = await listBoards(pool, id, 2)
    expect(board?.cards.map((c) => c.key)).toEqual(['open', 'd4', 'd0'])
    expect([board?.counts.done, board?.counts.working, board?.counts.todo]).toEqual([5, 1, 0])
  })
})
