import pg, { type Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { addCard, listBoards, moveCard, OWN_SOURCE, putCards, releaseCard, stampRevision, takeCard, type Send, type SentCard } from '../../src/board/store.js'
import { cardWithFamily } from '../../src/board/search.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'

const card = (key: string, extra: Partial<SentCard> = {}): SentCard => ({ key, lane: 'working', title: key, link: null, facts: [], stages: [], ...extra })
const send = (revision: number, cards: SentCard[], extra: Partial<Send> = {}): Send => ({ publisher: null, revision, running: true, complete: true, cards, ...extra })

describe('task boards', () => {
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
  const keys = async (id: string): Promise<string[]> => (await listBoards(pool, id)).flatMap((board) => board.cards.map((c) => `${c.source}:${c.key}`))
  const columnsOf = async (id: string): Promise<string[]> =>
    (await listBoards(pool, id)).flatMap((board) => board.cards.map((c) => `${c.source}:${c.key} ${c.lane}${c.left ? ' left' : ''}`))
  /** Puts every change date back an hour, so a new one can be told apart. */
  const age = (id: string) => pool.query("UPDATE task_cards SET changed_at = changed_at - interval '1 hour' WHERE workspace_id = $1", [id])
  const changed = async (id: string): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await pool.query<{ key: string; changed_at: Date }>('SELECT key, changed_at FROM task_cards WHERE workspace_id = $1', [id])).rows.map((row) => [row.key, row.changed_at.getTime()]),
    )

  it('moves what a complete send leaves out to Done, only in its source, and nothing on a partial one', async () => {
    const id = await workspace()
    await putCards(pool, id, 'work', 'jira', send(1, [card('42')]))
    await putCards(pool, id, 'work', 'run', send(1, [card('b'), card('42')]))
    expect(await keys(id)).toEqual(['jira:42', 'run:b', 'run:42'])

    expect(await putCards(pool, id, 'work', 'run', send(2, [card('c'), card('b', { title: 'B again' })], { complete: false, running: false }))).toBe('stored')
    expect(await keys(id)).toEqual(['jira:42', 'run:c', 'run:42', 'run:b'])
    expect((await listBoards(pool, id))[0]?.cards.find((c) => c.key === 'b')?.title).toBe('B again')

    expect(await putCards(pool, id, 'work', 'run', send(3, [card('c')]))).toBe('stored')
    expect(await columnsOf(id)).toEqual(['jira:42 working', 'run:c working', 'run:42 done left', 'run:b done left'])
    expect(await keys(await workspace())).toEqual([])
  })

  it('ignores a send older than the last one stored, partial or complete', async () => {
    const id = await workspace()
    await putCards(pool, id, 'work', 'jira', send(10, [card('a')]))
    await putCards(pool, id, 'work', 'jira', send(12, [card('b')], { complete: false }))
    for (const revision of [11, 12]) expect(await putCards(pool, id, 'work', 'jira', send(revision, [card('old')]))).toBe('stale')
    expect(await keys(id)).toEqual(['jira:a', 'jira:b'])
  })

  it('lets only its publisher write a source that has one, until another machine takes over', async () => {
    const id = await workspace()
    await putCards(pool, id, 'work', 'run', send(5, [card('one')], { publisher: 'mac-one' }))
    for (const publisher of ['mac-two', null]) expect(await putCards(pool, id, 'work', 'run', send(9, [card('other')], { publisher }))).toBe('foreign')
    expect(await putCards(pool, id, 'work', 'run', send(1, [card('two')], { publisher: 'mac-two' }), true)).toBe('stored')
    expect(await putCards(pool, id, 'work', 'run', send(99, [card('late')], { publisher: 'mac-one' }))).toBe('foreign')
    // Taking over is from another machine: the publisher's own older send stays refused.
    expect(await putCards(pool, id, 'work', 'run', send(1, [card('again')], { publisher: 'mac-two' }), true)).toBe('stale')
    expect(await columnsOf(id)).toEqual(['run:two working', 'run:one done left'])
  })

  it('leaves a finished card as it was when it is left out, and brings a returned one back', async () => {
    const id = await workspace()
    await putCards(pool, id, 'work', 'jira', send(1, [card('open'), card('back', { lane: 'handed_back' }), card('done', { lane: 'done' })]))
    await age(id)
    const before = await changed(id)
    await putCards(pool, id, 'work', 'jira', send(2, []))
    expect((await columnsOf(id)).sort()).toEqual(['jira:back handed_back', 'jira:done done', 'jira:open done left'])
    const after = await changed(id)
    expect([after.done, after.back]).toEqual([before.done, before.back])
    expect(after.open).toBeGreaterThan(before.open!)
    // Left out again, it has already moved, so nothing more happens.
    await age(id)
    const moved = await changed(id)
    await putCards(pool, id, 'work', 'jira', send(3, []))
    expect(await changed(id)).toEqual(moved)

    await putCards(pool, id, 'work', 'jira', send(4, [card('open')]))
    expect(await columnsOf(id)).toContain('jira:open working')
  })

  it('moves the change date only when a card changes', async () => {
    const id = await workspace()
    await putCards(pool, id, 'work', 'jira', send(1, [card('a'), card('b', { lane: 'todo' })]))
    await age(id)
    const before = await changed(id)
    await putCards(pool, id, 'work', 'jira', send(2, [card('a', { facts: [] }), card('b', { lane: 'todo' })]))
    expect(await changed(id)).toEqual(before)
    await putCards(pool, id, 'work', 'jira', send(3, [card('a', { title: 'A again' }), card('b', { lane: 'todo' })]))
    const after = await changed(id)
    expect(after.a).toBeGreaterThan(before.a!)
    expect(after.b).toBe(before.b)
  })

  it('moves the change date when a take, a release or a move changes the column a card shows in, and not otherwise', async () => {
    const id = await workspace()
    await putCards(pool, id, 'work', 'jira', send(1, [card('t', { lane: 'todo' }), card('c', { lane: 'ci' })]))
    const own = await addCard(pool, id, 'work', { lane: 'todo', title: 'mine', link: null, facts: [], stages: [] })
    /** Which cards' change date moves while `act` runs. */
    const bumped = async (act: () => Promise<unknown>): Promise<string[]> => {
      await age(id)
      const before = await changed(id)
      await act()
      const after = await changed(id)
      return Object.keys(before).filter((key) => after[key] !== before[key]).sort()
    }

    expect(await bumped(() => takeCard(pool, id, 'work', 'jira', 't', 'me'))).toEqual(['t'])
    expect(await bumped(() => takeCard(pool, id, 'work', 'jira', 'c', 'me'))).toEqual([])
    // Taken, it shows under Working already: its source saying so, or waiting, changes no column.
    expect(await bumped(() => putCards(pool, id, 'work', 'jira', send(2, [card('t', { lane: 'waiting' }), card('c', { lane: 'ci' })])))).toEqual([])
    expect(await bumped(() => putCards(pool, id, 'work', 'jira', send(3, [card('t'), card('c', { lane: 'ci' })])))).toEqual([])
    expect(await bumped(() => putCards(pool, id, 'work', 'jira', send(4, [card('t', { lane: 'todo' }), card('c', { lane: 'ci' })])))).toEqual([])
    expect(await bumped(() => releaseCard(pool, id, 'work', 'jira', 't'))).toEqual(['t'])
    expect(await bumped(() => releaseCard(pool, id, 'work', 'jira', 'c'))).toEqual([])

    await takeCard(pool, id, 'work', OWN_SOURCE, own, 'me')
    expect(await bumped(() => moveCard(pool, id, 'work', own, 'working'))).toEqual([])
    expect(await bumped(() => moveCard(pool, id, 'work', own, 'todo'))).toEqual([own])
    expect(await bumped(() => moveCard(pool, id, 'work', own, 'todo'))).toEqual([])
  })

  // Each question to a hosted database is a round trip: a send that asked one per card outlived its caller.
  it('asks the database no more for a send of many cards with former numbers than for a few', async () => {
    const asked = async (count: number): Promise<number> => {
      const id = await workspace()
      const cards = Array.from({ length: count }, (_, at) => card(`task-${at}`, { was: [`card-${at}`, `o/r#${at}`] }))
      await putCards(pool, id, 'work', 'run', send(1, [card('card-0', { lane: 'todo' })]))
      const spy = vi.spyOn(pg.Client.prototype, 'query')
      try {
        await putCards(pool, id, 'work', 'run', send(2, cards))
        return spy.mock.calls.length
      } finally {
        spy.mockRestore()
        expect((await listBoards(pool, id))[0]?.cards.map((one) => one.key)).toEqual(cards.map((one) => one.key))
        const { rows } = await pool.query<{ was: string[] }>("SELECT was FROM task_cards WHERE workspace_id = $1 AND key = $2", [id, `task-${count - 1}`])
        expect(rows[0]?.was.sort()).toEqual([`card-${count - 1}`, `o/r#${count - 1}`])
      }
    }

    expect(await asked(30)).toBe(await asked(3))
  })

  it('keeps a card one card when it is sent under a new number, with its claim and its old address', async () => {
    const id = await workspace()
    await putCards(pool, id, 'work', 'run', send(1, [card('card-7', { lane: 'todo' })]))
    await takeCard(pool, id, 'work', 'run', 'card-7', 'me')
    await putCards(pool, id, 'work', 'run', send(2, [card('task-1', { was: ['card-7'] }), card('task-2', { was: ['card-7', 'card-8'] })]))
    const [board] = await listBoards(pool, id)
    expect(board?.cards.map((c) => [c.key, c.holder, c.left])).toEqual([['task-1', 'me', undefined], ['task-2', undefined, undefined]])
    expect((await cardWithFamily(pool, id, 'work', 'run', 'card-7'))?.card.key).toBe('task-1')
    // A later card cannot claim the same former number.
    await putCards(pool, id, 'work', 'run', send(3, [card('task-1'), card('task-2'), card('task-3', { was: ['card-7'] })]))
    expect((await cardWithFamily(pool, id, 'work', 'run', 'card-7'))?.card.key).toBe('task-1')
    // Sent again as a number of its own, it is a card of its own and nobody's former one.
    await putCards(pool, id, 'work', 'run', send(4, [card('card-7'), card('task-1', { was: ['card-7'] })]))
    expect((await cardWithFamily(pool, id, 'work', 'run', 'card-7'))?.card.key).toBe('card-7')
    expect((await listBoards(pool, id))[0]?.cards.map((c) => c.key).sort()).toEqual(['card-7', 'task-1', 'task-2', 'task-3'])
  })

  it('merges the leftover of an old number into the card that has the new one, which keeps its own claim', async () => {
    for (const [takenAlready, holder] of [[true, 'new holder'], [false, 'old holder']] as const) {
      const id = await workspace()
      await putCards(pool, id, 'work', 'run', send(1, [card('old'), card('new')]))
      await takeCard(pool, id, 'work', 'run', 'old', 'old holder')
      if (takenAlready) await takeCard(pool, id, 'work', 'run', 'new', 'new holder')
      await putCards(pool, id, 'work', 'run', send(2, [card('new', { was: ['old'] })]))
      expect((await listBoards(pool, id))[0]?.cards.map((c) => [c.key, c.holder])).toEqual([['new', holder]])
    }
  })

  it('stamps each sync above the one before', async () => {
    const [first, second] = [await stampRevision(pool), await stampRevision(pool)]
    expect(second).toBeGreaterThan(first)
  })

  it('shows a board as running while any of its sources is', async () => {
    const id = await workspace()
    await putCards(pool, id, 'work', 'run', send(1, [], { running: true }))
    await putCards(pool, id, 'work', 'jira', send(1, [], { running: false }))
    expect((await listBoards(pool, id))[0]).toMatchObject({ name: 'work', running: true, sources: [{ name: 'jira' }, { name: 'run' }] })
  })
})
