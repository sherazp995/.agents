import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { databaseNow, publishChannel, savePerson } from '../../src/chat/slack/directory-store.js'
import { runLiveWho } from '../../src/cli/live-who.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'

describe('relay live who with a channel that hides names', () => {
  let pool: Pool
  let home: string
  const before = process.env.RELAY_HOME

  beforeAll(async () => {
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl)
    await applyMigrations(pool, 'src/db/migrations')
    home = mkdtempSync(join(tmpdir(), 'relay-who-'))
    mkdirSync(join(home, 'config'))
    writeFileSync(join(home, 'config', 'relay.config.yaml'), readFileSync('config/relay.config.yaml', 'utf8'))
    writeFileSync(join(home, 'config', 'relay.local.yaml'), 'failover:\n  host: test\nslack:\n  hide_names:\n    - channel: CHIDE\n')
    process.env.RELAY_HOME = home
  })

  afterAll(async () => {
    if (before === undefined) delete process.env.RELAY_HOME
    else process.env.RELAY_HOME = before
    rmSync(home, { recursive: true, force: true })
    await closePool(pool)
  })

  it('hides them when that channel is asked about, or asks about another', async () => {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const readAt = await databaseNow(pool)
    await savePerson(pool, workspaceId, { id: 'U1', name: 'Real Person', isBot: false }, readAt)
    for (const id of ['CHIDE', 'COPEN']) await publishChannel(pool, workspaceId, { id, name: id.toLowerCase(), purpose: '', isPrivate: false }, ['U1'], readAt)
    const who = (channel: string, from?: string) => runLiveWho({ pool, workspaceId, channel, from })

    expect(await who('CHIDE')).not.toContain('Real Person')
    expect(await who('COPEN', 'CHIDE')).not.toContain('Real Person')
    expect(await who('COPEN', 'COPEN')).toContain('Real Person')
  })
})
