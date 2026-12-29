import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { flushPlanAnswers, operatorWordsDir, operatorWordsEnv, recordOperatorWords } from '../../src/autonomous/operator-words.js'
import { readAuditChain } from '../../src/audit/store.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { createLogger } from '../../src/obs/logger.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'

const THREAD = 'C1:1700.1'
const log = createLogger('error', new Writable({ write: (_chunk, _encoding, done) => done() }))

describe("operators' words for plan answers", () => {
  let pool: Pool
  let home: string
  let workspaceId: string
  let owner: string

  beforeAll(async () => {
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl)
    await applyMigrations(pool, 'src/db/migrations')
  })

  afterAll(async () => {
    await closePool(pool)
  })

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'operator-words-'))
    workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    owner = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Sam', ['owner'])
  })

  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const dir = () => operatorWordsDir(home, THREAD)
  const say = (text: string, id = '1700.2', hidden = new Map<string, object>()) =>
    recordOperatorWords(pool, home, { threadRef: THREAD, channel: 'C1', id, principalId: owner, text }, () => hidden as never)
  const kept = (id = '1700.2') => JSON.parse(readFileSync(join(dir(), `${id}.json`), 'utf8')) as { name: string; text: string }
  const queue = (answer: object, name = 'a') => {
    mkdirSync(join(dir(), '..', 'accepted'), { recursive: true })
    writeFileSync(join(dir(), '..', 'accepted', `${name}.json`), JSON.stringify({ thread: 'C1_1700.1', id: '1700.2', plan: '/p.md', ...answer }))
  }
  const queued = () => readdirSync(join(dir(), '..', 'accepted'))
  const audited = async () => (await readAuditChain(pool, workspaceId)).filter((entry) => entry.kind === 'plan_answer')

  it('keeps what an operator wrote, without Slack codes, under their name', async () => {
    await say('<@U0BOT> yes, keep A &amp; B\n&gt; quoted')

    expect(kept()).toMatchObject({ name: 'Sam', text: 'yes, keep A & B\n> quoted' })
  })

  it('keeps a name that cannot form a new line or a mention', async () => {
    owner = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Sam\n<@U1> | Ops', ['owner'])

    await say('yes')

    expect(kept().name).toBe('Sam U1 Ops')
  })

  it('writes nothing under someone who is no longer an owner', async () => {
    await say('yes')
    queue({ words: 'yes' })
    await pool.query(`UPDATE principals SET roles = $1 WHERE id = $2`, [['member'], owner])

    await flushPlanAnswers(pool, workspaceId, home, log)

    expect(await audited()).toEqual([])
    expect(queued()).toEqual([])
  })

  it('names nobody in a channel that hides names', async () => {
    await say('yes', '1700.2', new Map([['C1', {}]]))
    await recordOperatorWords(pool, home, { threadRef: THREAD, channel: 'C2', id: '1700.3', principalId: owner, text: 'yes' }, () => {
      throw new Error('unreadable config')
    })

    expect([kept().name, kept('1700.3').name]).toEqual(['an operator', 'an operator'])
  })

  it('tells only a Claude chat where its own thread words are', () => {
    expect(operatorWordsEnv(home, THREAD, { client: 'claude', readOnly: false })).toEqual({ RELAY_OPERATOR_WORDS: dir() })
    expect(operatorWordsEnv(home, THREAD, { client: 'codex', readOnly: false })).toEqual({})
    expect(operatorWordsEnv(home, THREAD, { client: 'claude', readOnly: true })).toEqual({})
  })

  it('writes an accepted answer to the audit log once, under the operator who said it', async () => {
    await say('Yes  to all')
    queue({ words: 'yes to all' })
    await flushPlanAnswers(pool, workspaceId, home, log)
    queue({ words: 'yes to all' })
    await flushPlanAnswers(pool, workspaceId, home, log)

    const entries = await audited()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ actor: owner, detail: { words: 'yes to all', plan: '/p.md', thread: 'C1_1700.1', name: 'Sam' } })
    expect(queued()).toEqual([])
  })

  it('writes nothing for words no operator message holds', async () => {
    await say('yes')
    queue({ words: 'ship it' }, 'other-words')
    // A message-shaped file outside the words folder, which a path in the answer could reach.
    writeFileSync(join(home, 'run', 'bait.json'), JSON.stringify({ id: 'bait', principalId: owner, name: 'Sam', text: 'yes', at: '' }))
    queue({ words: 'yes', thread: '..', id: 'bait' }, 'outside')
    writeFileSync(join(dir(), '..', 'accepted', 'broken.json'), '{')

    await flushPlanAnswers(pool, workspaceId, home, log)

    expect(await audited()).toEqual([])
    expect(queued()).toEqual([])
  })

  it('keeps an answer it could not write, for the next tick', async () => {
    await say('yes')
    queue({ words: 'yes' })

    await flushPlanAnswers({ connect: async () => Promise.reject(new Error('down')) } as unknown as Pool, workspaceId, home, log)

    expect(queued()).toEqual(['a.json'])
  })

  it('removes operator messages older than seven days, after writing the answers that quote them', async () => {
    await say('yes')
    await say('later', '1700.3')
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    utimesSync(join(dir(), '1700.2.json'), old, old)
    queue({ words: 'yes' })

    await flushPlanAnswers(pool, workspaceId, home, log)

    expect(await audited()).toHaveLength(1)
    expect(existsSync(join(dir(), '1700.2.json'))).toBe(false)
    expect(existsSync(join(dir(), '1700.3.json'))).toBe(true)
  })
})
