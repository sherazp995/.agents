import type { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { Command } from 'commander'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listBoards } from '../../src/board/store.js'
import { BOARD_MAX_BYTES, BoardError, readBounded, registerBoardCommands, runBoardPut } from '../../src/cli/board.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { registerSecretValue, resetSecretScrubberForTests } from '../../src/secrets/scrubber.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { dropSiblingDatabase, freshSiblingDatabase, getTestDatabaseUrl } from '../support/database.js'

const card = { key: 'x', lane: 'ci', title: 'T' }
const sent = (cards: unknown[] = [card], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ publisher: 'mbp', revision: 1, running: true, cards, ...extra })
const refusal = (run: Promise<unknown>): Promise<unknown> => run.then(() => 'accepted', (error: unknown) => error)

describe('relay board put', () => {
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
  const put = (workspaceId: string, raw: string, extra: { takeOver?: boolean; allowEmpty?: boolean } = {}) =>
    runBoardPut(pool, { board: 'work', source: 'run', raw, workspaceId, ...extra })

  it('refuses input it cannot trust, without repeating it, and stores nothing', async () => {
    const workspaceId = await workspace()
    const fact = { name: 'n', value: 'v' }
    const refused = [
      'not json SENT-VALUE',
      sent([card], { note: 'SENT-VALUE' }),
      sent([{ ...card, body: 'SENT-VALUE' }]),
      sent([{ ...card, link: 'http://example.test/SENT-VALUE' }]),
      sent([{ ...card, link: 'javascript:SENT-VALUE' }]),
      sent([{ ...card, lane: 'SENT-VALUE' }]),
      sent([{ ...card, key: 'SENT-VALUE' }, { ...card, key: 'SENT-VALUE' }]),
      sent([{ ...card, facts: [{ ...fact, url: 'http://example.test/SENT-VALUE' }] }]),
      sent([{ ...card, facts: [{ ...fact, body: 'SENT-VALUE' }] }]),
      sent([{ ...card, facts: [{ name: 'SENT-VALUE', value: '' }] }]),
      sent([{ ...card, facts: [{ name: 'SENT-VALUE'.padEnd(41, '.'), value: 'v' }] }]),
      sent([{ ...card, facts: [{ name: 'n', value: 'SENT-VALUE'.padEnd(201, '.') }] }]),
      sent([{ ...card, facts: Array.from({ length: 13 }, () => ({ name: 'n', value: 'SENT-VALUE' })) }]),
    ]
    for (const raw of refused) {
      const error = await refusal(put(workspaceId, raw))
      expect(error).toBeInstanceOf(BoardError)
      expect(String(error)).not.toContain('SENT-VALUE')
    }
    for (const names of [{ board: '../x', source: 'run' }, { board: 'work', source: 'Run' }])
      expect(await refusal(runBoardPut(pool, { ...names, raw: sent(), workspaceId }))).toBeInstanceOf(BoardError)
    expect(await listBoards(pool, workspaceId)).toEqual([])
  })

  it('stops reading input over 5 MB', async () => {
    const input = async function* (size: number) { yield Buffer.alloc(size - 1, 'x'); yield 'x' }
    await expect(readBounded(input(BOARD_MAX_BYTES))).resolves.toHaveLength(BOARD_MAX_BYTES)
    await expect(readBounded(input(BOARD_MAX_BYTES + 1))).rejects.toThrow(BoardError)
    expect(BOARD_MAX_BYTES).toBe(5 * 1024 * 1024)
  })

  it('keeps a card with its link and facts, as partial unless the sender says complete', async () => {
    const workspaceId = await workspace()
    const full = { ...card, link: 'https://example.test/1', facts: [{ name: 'Sprint', value: '7' }, { name: '', value: '#2', url: 'https://example.test/2' }] }
    await put(workspaceId, sent([full]))
    await put(workspaceId, sent([{ ...card, key: 'y' }], { revision: 2 }))
    const [board] = await listBoards(pool, workspaceId)
    expect(board?.cards).toEqual([
      { ...full, source: 'run', label: '', stages: [] },
      { ...card, key: 'y', source: 'run', label: '', link: null, facts: [], stages: [] },
    ])
  })

  it('takes former numbers with a card, and refuses one holding a secret', async () => {
    const workspaceId = await workspace()
    await put(workspaceId, sent())
    await put(workspaceId, sent([{ ...card, key: 'y', was: [card.key] }], { revision: 2 }))
    expect((await listBoards(pool, workspaceId))[0]?.cards.map((one) => one.key)).toEqual(['y'])
    const secret = 'sk-test-9f8e7d6c5b4a'
    registerSecretValue(secret)
    await expect(put(workspaceId, sent([{ ...card, key: 'z', was: [secret] }], { revision: 3 }))).rejects.toThrow(/secret/)
  })

  it('empties a source only when asked by name', async () => {
    const workspaceId = await workspace()
    await put(workspaceId, sent())
    const empty = sent([], { revision: 2, complete: true })
    await expect(put(workspaceId, empty)).rejects.toThrow(/--allow-empty/)
    expect((await listBoards(pool, workspaceId))[0]?.cards).toHaveLength(1)
    expect(await put(workspaceId, empty, { allowEmpty: true })).toBe('stored')
    expect((await listBoards(pool, workspaceId))[0]?.cards).toMatchObject([{ lane: 'done', left: true }])
  })

  it('stores a secret in a title, label, fact or stage title hidden', async () => {
    const workspaceId = await workspace()
    const secret = 'sk-test-9f8e7d6c5b4a'
    registerSecretValue(secret)
    await put(workspaceId, sent([{ ...card, title: `T ${secret}`, label: `L ${secret}`, facts: [{ name: secret, value: secret }], stages: [{ title: secret, state: 'queued', key: 'part' }] }]))
    const stored = JSON.stringify(await listBoards(pool, workspaceId))
    expect(stored).not.toContain(secret)
    expect(stored).toContain('T ')
    expect(stored).toContain('L ')
    expect((await listBoards(pool, workspaceId))[0]?.cards[0]?.stages[0]?.key).toBe('part')
  })

  it('refuses a secret where it cannot be hidden, without repeating it', async () => {
    const workspaceId = await workspace()
    const secret = 'sk-test-9f8e7d6c5b4a'
    registerSecretValue(secret)
    const url = `https://example.test/${secret}`
    const refused = [
      sent([{ ...card, key: secret }]),
      sent([{ ...card, link: url }]),
      sent([{ ...card, facts: [{ name: 'n', value: 'v', url }] }]),
      sent([{ ...card, stages: [{ title: 't', state: secret }] }]),
      sent([{ ...card, stages: [{ title: 't', state: 'queued', key: secret }] }]),
      sent([card], { publisher: secret }),
    ]
    for (const raw of refused) {
      const error = await refusal(put(workspaceId, raw))
      expect(error).toBeInstanceOf(BoardError)
      expect(String(error)).not.toContain(secret)
    }
    expect(await listBoards(pool, workspaceId)).toEqual([])
  })

  it('refuses a second machine unless it takes over', async () => {
    const workspaceId = await workspace()
    const from = (publisher: string, revision: number) => sent([card], { publisher, revision })
    expect(await put(workspaceId, from('one', 5))).toBe('stored')
    await expect(put(workspaceId, from('two', 9))).rejects.toThrow(/--take-over/)
    expect(await put(workspaceId, from('two', 1), { takeOver: true })).toBe('stored')
    expect((await listBoards(pool, workspaceId))[0]?.sources).toEqual([{ name: 'run', publisher: 'two', revision: 1 }])
  })

  it('takes board and source on the command line, and stamps a sync', async () => {
    const program = new Command()
    registerBoardCommands(program, 'relay.config.yaml')
    const [put, stamp] = program.commands[0]?.commands ?? []
    expect([put?.name(), stamp?.name()]).toEqual(['put', 'stamp'])
    expect(put?.options.map((option) => option.long)).toEqual(['--board', '--workspace-id', '--config', '--source', '--allow-empty', '--take-over', '--alert'])
    expect(put?.options.filter((option) => option.mandatory).map((option) => option.long)).toEqual(['--board', '--source'])
  })

  it('without a workspace id, needs exactly one Slack workspace', async () => {
    const url = await freshSiblingDatabase('board')
    const alone = createPool(url)
    try {
      await applyMigrations(alone, 'src/db/migrations')
      const putAlone = () => runBoardPut(alone, { board: 'work', source: 'run', raw: sent() })
      await expect(putAlone()).rejects.toThrow(/No Slack workspace/)
      const only = await resolveWorkspaceId(alone, 'slack', 'T_one')
      expect(await putAlone()).toBe('stored')
      expect(await listBoards(alone, only)).toHaveLength(1)
      await resolveWorkspaceId(alone, 'slack', 'T_two')
      await expect(putAlone()).rejects.toThrow(/More than one/)
    } finally {
      await closePool(alone)
      await dropSiblingDatabase(url)
    }
  }, 30_000) // builds a database of its own, which is slow while the other files run
})
