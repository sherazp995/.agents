import type { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { Command } from 'commander'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listBoards, putCards, takeCard, type Card } from '../../src/board/store.js'
import { BoardError, chatHolder, registerBoardCommands, runBoardAdd, runBoardList, runBoardMove, runBoardPut, runBoardRelease, runBoardShow, runBoardTake } from '../../src/cli/board.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { registerSecretValue, resetSecretScrubberForTests } from '../../src/secrets/scrubber.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'

const synced = (key: string, extra: Partial<Card> = {}): Card => ({ key, lane: 'todo', title: `Synced ${key}`, link: null, facts: [], stages: [], ...extra })
const refusal = (run: Promise<unknown>): Promise<string> => run.then(() => 'accepted', (error: unknown) => (error instanceof BoardError ? error.message : `not a BoardError: ${String(error)}`))

describe('your own cards and taking a card', () => {
  let pool: Pool

  beforeAll(async () => {
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl)
    await applyMigrations(pool, 'src/db/migrations')
  })

  afterAll(async () => {
    resetSecretScrubberForTests()
    await closePool(pool)
  })

  const workspace = (): Promise<string> => resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
  const cardsOf = async (id: string) => (await listBoards(pool, id))[0]?.cards ?? []
  const sync = (workspaceId: string, revision: number, cards: Card[], source = 'jira') =>
    putCards(pool, workspaceId, 'work', source, { publisher: null, revision, running: false, complete: true, cards })

  it('adds cards with numbers of their own, a link and facts, hiding secrets and refusing one that cannot be hidden', async () => {
    const workspaceId = await workspace()
    const at = { board: 'work', workspaceId }
    const secret = 'sk-test-9f8e7d6c5b4a'
    registerSecretValue(secret)
    await sync(workspaceId, 1, [synced('7')])
    expect(await runBoardAdd(pool, { ...at, title: 'Write the notes' })).toBe('1')
    expect(await runBoardAdd(pool, { ...at, title: `Fix ${secret}`, lane: 'needs_you', link: 'https://example.test/9', facts: ['Owner=Sam', 'urgent', 'Eq=a=b'] })).toBe('2')
    const [, one, two] = await cardsOf(workspaceId)
    expect(one).toEqual({ key: '1', source: 'own', lane: 'todo', title: 'Write the notes', label: '', link: null, facts: [], stages: [] })
    expect(two).toMatchObject({ key: '2', lane: 'needs_you', link: 'https://example.test/9', facts: [{ name: 'Owner', value: 'Sam' }, { name: '', value: 'urgent' }, { name: 'Eq', value: 'a=b' }] })
    expect(two?.title).not.toContain(secret)
    for (const bad of [{ title: '' }, { title: 'x', link: 'http://example.test' }, { title: 'x', lane: 'later' }, { title: 'x', link: `https://example.test/${secret}` }])
      expect(await refusal(runBoardAdd(pool, { ...at, ...bad }))).not.toContain(secret)
    expect(await cardsOf(workspaceId)).toHaveLength(3)
  })

  it('moves only your own cards, and keeps the own source for add', async () => {
    const workspaceId = await workspace()
    const at = { board: 'work', workspaceId }
    await sync(workspaceId, 1, [synced('A-1')])
    await runBoardAdd(pool, { ...at, title: 'Mine' })
    await runBoardMove(pool, { ...at, key: '1', lane: 'done' })
    expect((await cardsOf(workspaceId)).map((c) => c.lane)).toEqual(['todo', 'done'])
    expect(await refusal(runBoardMove(pool, { ...at, key: 'A-1', lane: 'done' }))).toMatch(/synced/)
    expect(await refusal(runBoardMove(pool, { ...at, key: '99', lane: 'done' }))).toMatch(/no card 99/)
    expect(await refusal(runBoardMove(pool, { ...at, key: '1', lane: 'later' }))).toMatch(/column/)
    expect(await refusal(runBoardPut(pool, { board: 'work', source: 'own', raw: '{"revision":1,"cards":[]}', workspaceId }))).toMatch(/your own cards/)
  })

  it('writes nothing for a move it refuses', async () => {
    const workspaceId = await workspace()
    const at = { workspaceId, key: '1', lane: 'done' }
    expect(await refusal(runBoardMove(pool, { ...at, board: 'typo' }))).toMatch(/no card 1/)
    expect(await listBoards(pool, workspaceId)).toEqual([])
    await sync(workspaceId, 1, [synced('1')])
    const before = await listBoards(pool, workspaceId)
    expect(await refusal(runBoardMove(pool, { ...at, board: 'work' }))).toMatch(/synced/)
    expect(await listBoards(pool, workspaceId)).toEqual(before)
  })

  it('tells chats apart, also ones started in the same minute, and names none when there is no chat', () => {
    const one = chatHolder('mac', { CODEX_THREAD_ID: '0199a1b2-0000-7000-8000-00000000aaaa' })
    expect(one).toBe('mac, chat 0000aaaa')
    expect(chatHolder('mac', { CODEX_THREAD_ID: '0199a1b2-0000-7000-8000-00000000bbbb' })).not.toBe(one)
    expect(chatHolder(undefined, { CLAUDE_CODE_SESSION_ID: '6d13caf4-9944-4219-b70b-0f4d24ce3b51' })).toBe('this laptop, chat 24ce3b51')
    expect(chatHolder('mac', {})).toBeUndefined()
  })

  it('takes a card once, shows it under Working through later syncs, and can give it back', async () => {
    const workspaceId = await workspace()
    const at = { board: 'work', workspaceId }
    await sync(workspaceId, 1, [synced('42')])
    expect(await runBoardTake(pool, { ...at, key: '42', holder: 'mac one' })).toBe('taken')
    expect((await cardsOf(workspaceId))[0]).toMatchObject({ lane: 'working', holder: 'mac one' })
    expect(await refusal(runBoardTake(pool, { ...at, key: '42', holder: 'mac two' }))).toMatch(/taken by mac one/)
    expect(await runBoardTake(pool, { ...at, key: '42', holder: 'mac one' })).toBe('taken')

    await sync(workspaceId, 2, [synced('42', { lane: 'waiting' })])
    expect((await cardsOf(workspaceId))[0]).toMatchObject({ lane: 'working', holder: 'mac one' })
    // A send too old to be stored ends nothing.
    await sync(workspaceId, 1, [synced('42', { lane: 'done' })])
    expect((await cardsOf(workspaceId))[0]?.holder).toBe('mac one')

    expect(await runBoardRelease(pool, { ...at, key: '42' })).toBe('released')
    expect((await cardsOf(workspaceId))[0]?.lane).toBe('waiting')
    expect((await cardsOf(workspaceId))[0]).not.toHaveProperty('holder')
    expect(await refusal(runBoardRelease(pool, { ...at, key: '42' }))).toMatch(/not taken/)
  })

  it('ends the claim of a card a sync leaves out, and lets nobody take a finished one', async () => {
    const workspaceId = await workspace()
    const at = { board: 'work', workspaceId, key: '42' }
    await sync(workspaceId, 1, [synced('42')])
    await runBoardTake(pool, { ...at, holder: 'me' })
    await sync(workspaceId, 2, [])
    expect((await cardsOf(workspaceId))[0]).toMatchObject({ lane: 'done', left: true })
    expect((await cardsOf(workspaceId))[0]).not.toHaveProperty('holder')
    expect(await refusal(runBoardTake(pool, { ...at, holder: 'me' }))).toMatch(/finished/)
    expect(await refusal(runBoardRelease(pool, at))).toMatch(/not taken/)
    expect(await runBoardShow(pool, at)).toContain('column: done (left the list)')
    await sync(workspaceId, 3, [synced('42')])
    expect(await runBoardTake(pool, { ...at, holder: 'someone else' })).toBe('taken')
  })

  it('never leaves a claim on a finished card when a take and a sync run together', async () => {
    const workspaceId = await workspace()
    const claims = async (): Promise<number> => (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM task_claims WHERE workspace_id = $1', [workspaceId])).rows[0]!.n
    for (let round = 0; round < 10; round += 1) {
      await sync(workspaceId, round * 2 + 1, [synced('42')])
      const finish = () => sync(workspaceId, round * 2 + 2, [])
      const take = () => takeCard(pool, workspaceId, 'work', 'jira', '42', 'me')
      // Started in each order, so both get to go first.
      await Promise.all(round % 2 === 0 ? [take(), finish()] : [finish(), take()])
      expect(await claims()).toBe(0)
    }
  })

  it('ends a claim when the source finishes the card, so a reopened one is free', async () => {
    for (const lane of ['done', 'handed_back'] as const) {
      const workspaceId = await workspace()
      const at = { board: 'work', workspaceId, key: '42' }
      await sync(workspaceId, 1, [synced('42'), synced('43')])
      await runBoardTake(pool, { ...at, holder: 'me' })
      await runBoardTake(pool, { ...at, key: '43', holder: 'me' })
      await sync(workspaceId, 2, [synced('42', { lane }), synced('43')])
      const card = async (key: string) => (await cardsOf(workspaceId)).find((one) => one.key === key)
      expect(await card('42')).not.toHaveProperty('holder')
      expect((await card('43'))?.holder).toBe('me')
      await sync(workspaceId, 3, [synced('42'), synced('43')])
      expect((await card('42'))?.lane).toBe('todo')
      expect(await runBoardTake(pool, { ...at, holder: 'someone else' })).toBe('taken')
    }
  })

  it('gives a card of your own back when it moves where nobody is on it, and finds a card by the name the page shows', async () => {
    const workspaceId = await workspace()
    const at = { board: 'work', workspaceId }
    await runBoardAdd(pool, { ...at, title: 'Mine' })
    await runBoardTake(pool, { ...at, key: '1', holder: 'me' })
    for (const lane of ['needs_you', 'ci', 'ready', 'working']) {
      await runBoardMove(pool, { ...at, key: '1', lane })
      expect((await cardsOf(workspaceId))[0]).toMatchObject({ lane, holder: 'me' })
    }
    // Anywhere nobody is on it, the card must show where it was moved.
    for (const lane of ['todo', 'waiting', 'done', 'handed_back']) {
      await runBoardMove(pool, { ...at, key: '1', lane: 'working' })
      await runBoardTake(pool, { ...at, key: '1', holder: 'me' })
      await runBoardMove(pool, { ...at, key: '1', lane })
      expect((await cardsOf(workspaceId))[0]).toMatchObject({ lane })
      expect((await cardsOf(workspaceId))[0]).not.toHaveProperty('holder')
    }
    await sync(workspaceId, 1, [synced('a', { label: 'repo#2' }), synced('b', { label: 'repo#2' }), synced('c', { label: 'repo#3' })])
    expect(await runBoardShow(pool, { ...at, key: 'repo#3' })).toMatch(/^work jira c \(repo#3\)/)
    expect(await refusal(runBoardShow(pool, { ...at, key: 'repo#2' }))).toMatch(/give its number: a, b/)
  })

  it('numbers two cards added at once differently', async () => {
    const workspaceId = await workspace()
    const at = { board: 'work', workspaceId }
    const keys = await Promise.all(['one', 'two', 'three'].map((title) => runBoardAdd(pool, { ...at, title })))
    expect([...keys].sort()).toEqual(['1', '2', '3'])
  })

  it('asks for the source when two cards share a number', async () => {
    const workspaceId = await workspace()
    const at = { board: 'work', workspaceId }
    await sync(workspaceId, 1, [synced('1')])
    await runBoardAdd(pool, { ...at, title: 'Mine' })
    expect(await refusal(runBoardTake(pool, { ...at, key: '1', holder: 'me' }))).toMatch(/--source jira or own/)
    expect(await refusal(runBoardShow(pool, { ...at, key: '1' }))).toMatch(/--source jira or own/)
    expect(await runBoardTake(pool, { ...at, key: '1', source: 'own', holder: 'me' })).toBe('taken')
    expect((await cardsOf(workspaceId)).map((c) => [c.source, c.lane])).toEqual([['jira', 'todo'], ['own', 'working']])
    expect(await refusal(runBoardTake(pool, { ...at, key: '9', holder: 'me' }))).toMatch(/no card 9/)
    expect(await refusal(runBoardTake(pool, { ...at, key: '1', source: 'jira', holder: ' ' }))).toMatch(/holder/)
  })

  it('lists and shows cards as text, on one line each whatever a ticket holds', async () => {
    const workspaceId = await workspace()
    const at = { board: 'work', workspaceId }
    await sync(workspaceId, 1, [synced('A-1', { title: 'Two\nlines', label: 'PROJ-1', link: 'https://example.test/1', facts: [{ name: 'Sprint', value: '7' }] }), synced('A-2', { lane: 'done' })])
    await runBoardTake(pool, { ...at, key: 'A-1', holder: 'me' })
    expect(await runBoardList(pool, at)).toBe('work\n  working  jira A-1  PROJ-1  Two lines  (taken by me)')
    expect(await runBoardList(pool, { ...at, lane: 'done' })).toBe('work\n  done  jira A-2  Synced A-2')
    expect(JSON.parse(await runBoardList(pool, { ...at, json: true }))[0].cards).toHaveLength(1)
    expect(await runBoardShow(pool, { ...at, key: 'A-1' })).toBe(
      'work jira A-1 (PROJ-1)\nTwo lines\ncolumn: working\ntaken by: me\nlink: https://example.test/1\nSprint: 7',
    )
    expect(await runBoardList(pool, { workspaceId, board: 'none' })).toBe('No cards.')
  })

  it('has a command for each', () => {
    const program = new Command()
    registerBoardCommands(program, 'relay.config.yaml')
    expect(program.commands[0]?.commands.map((c) => c.name())).toEqual(['put', 'stamp', 'add', 'move', 'list', 'show', 'take', 'release'])
  })
})
