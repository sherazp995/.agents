import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { allReminderChannels, importReminders, loadReminders, reminderAccess, removeReminder, setReminder } from '../../src/reminders/store.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'

const entry = (channel: string, temp_files = false) => ({ channel, act_as: 'U0123456789', temp_files })

describe('saved reminder channels', () => {
  let pool: Pool

  beforeAll(async () => {
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl, { max: 4 })
    await applyMigrations(pool, 'src/db/migrations')
  })

  afterAll(async () => {
    await closePool(pool)
  })

  const workspace = () => resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
  const channels = async (ws: string) => (await loadReminders(pool, ws)).map((kept) => kept.channel).sort()

  it('keeps one of two lists imported at once, leaves other settings alone, and never refills an emptied list', async () => {
    const ws = await workspace()
    await pool.query(`UPDATE workspaces SET settings = '{"other": 1}' WHERE id = $1`, [ws])
    expect(await importReminders(pool, ws, [])).toBe(false)

    const imported = await Promise.all([importReminders(pool, ws, [entry('C1')]), importReminders(pool, ws, [entry('C2')])])

    expect(imported.filter(Boolean)).toHaveLength(1)
    expect(await channels(ws)).toEqual(imported[0] ? ['C1'] : ['C2'])
    await removeReminder(pool, ws, imported[0] ? 'C1' : 'C2')
    expect(await importReminders(pool, ws, [entry('C3')])).toBe(false)
    expect(await channels(ws)).toEqual([])
    expect((await pool.query('SELECT settings ->> \'other\' AS other FROM workspaces WHERE id = $1', [ws])).rows[0]).toEqual({ other: '1' })
  })

  it('loses no edit made at once with another edit or an import, and keeps workspaces apart', async () => {
    const ws = await workspace()
    const other = await workspace()

    await importReminders(pool, ws, [entry('C1')])
    await Promise.all([setReminder(pool, ws, entry('C2')), setReminder(pool, ws, entry('C3')), importReminders(pool, ws, [entry('C9')])])

    expect(await channels(ws)).toEqual(['C1', 'C2', 'C3'])
    expect(await channels(other)).toEqual([])
    expect(await allReminderChannels(pool)).toEqual(expect.arrayContaining(['C1', 'C2', 'C3']))
  })

  it('republishes the list on every laptop when it changes, so a running one is steered the new channel', async () => {
    const ws = await workspace()
    await pool.query("INSERT INTO failover_hosts (name, home, build_migration) VALUES ('mbp-a', '/a', 'x'), ('mbp-b', '/b', 'x')")
    const published = async () => (await pool.query<{ reminder_channels: string[] }>("SELECT reminder_channels FROM failover_hosts WHERE name IN ('mbp-a', 'mbp-b')")).rows

    await setReminder(pool, ws, entry('C_PUB'))
    for (const row of await published()) expect(row.reminder_channels).toContain('C_PUB')
    await removeReminder(pool, ws, 'C_PUB')
    for (const row of await published()) expect(row.reminder_channels).not.toContain('C_PUB')
  })

  it('answers the daemon from the list as it is now, grants nothing when it cannot be read, and warns when the file differs', async () => {
    const ws = await workspace()
    const warnings: string[] = []
    const log = { warn: (_: unknown, message?: string) => void warnings.push(message ?? '') }
    const access = reminderAccess(pool, ws, log as never)

    await access.importFrom([entry('C1')])
    expect(await access.channels()).toEqual(new Map([['C1', 'U0123456789']]))
    expect(await access.allowsTempFiles('C1')).toBe(false)
    await setReminder(pool, ws, entry('C1', true))
    expect(await access.allowsTempFiles('C1')).toBe(true)
    await removeReminder(pool, ws, 'C1')
    expect([await access.channels(), await access.allowsTempFiles('C1')]).toEqual([new Map(), false])

    expect(warnings).toEqual([])
    await access.importFrom([entry('C1')])
    expect(warnings).toEqual([expect.stringContaining('differs from the saved list')])

    const broken = reminderAccess({ query: () => Promise.reject(new Error('down')) } as never, ws, log as never)
    expect([await broken.channels(), await broken.allowsTempFiles('C1')]).toEqual([new Map(), false])
  })
})
