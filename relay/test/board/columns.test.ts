import type { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_COLUMNS, arranged, readColumns, saveColumns, type Column } from '../../src/board/columns.js'
import { listBoards, putCards } from '../../src/board/store.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'

describe('the columns of a board', () => {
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

  it('keeps each board its own names, order and hiding, and refuses a save from an outdated layout', async () => {
    const id = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    for (const board of ['work', 'home']) await putCards(pool, id, board, 'jira', { publisher: null, revision: 1, running: false, complete: true, cards: [] })
    const mine: Column[] = [{ lane: 'done', name: 'Shipped', shown: true }, ...DEFAULT_COLUMNS.filter((one) => one.lane !== 'done')]
    const stored = async (board: string) => (await readColumns(pool, id)).get(board) ?? []
    expect(await saveColumns(pool, id, 'work', mine, await stored('work'))).toBe('saved')
    // The other laptop's page still holds the layout from before that save.
    expect(await saveColumns(pool, id, 'work', DEFAULT_COLUMNS, [])).toBe('stale')
    expect(await saveColumns(pool, id, 'gone', DEFAULT_COLUMNS, [])).toBe('stale')
    const boards = await listBoards(pool, id)
    expect(boards.map((board) => [board.name, board.columns[0]?.name])).toEqual([['home', 'Needs you'], ['work', 'Shipped']])
  })

  it('always gives all eight columns, with the ones waiting on the owner shown', () => {
    const columns = arranged([{ lane: 'ready', name: 'Look at these', shown: false }, { lane: 'nonsense' as Column['lane'], name: 'x', shown: true }])
    expect(columns).toHaveLength(8)
    expect(columns[0]).toEqual({ lane: 'ready', name: 'Look at these', shown: true })
    expect(columns.find((one) => one.lane === 'needs_you')?.shown).toBe(true)
  })
})
