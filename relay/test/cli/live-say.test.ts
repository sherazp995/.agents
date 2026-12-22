import { randomUUID } from 'node:crypto'
import { mkdtempSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runLiveSay } from '../../src/cli/live.js'
import { UPLOAD_MAX_BYTES } from '../../src/cli/upload.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { findOrCreateSession } from '../../src/sessions/store.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../support/database.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe('relay live say', () => {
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

  it('queues the answer in the thread for the daemon, without the bot token', async () => {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Operator', ['operator'])
    await findOrCreateSession(pool, { workspaceId, principalId, adapter: 'slack', threadRef: 'D1:1.1' })

    const out = await runLiveSay({ pool, workspaceId, channel: 'D1', thread: '1.1', text: ' Done. ' })

    const { rows } = await pool.query<{ id: string; action: unknown }>('SELECT id, action FROM outbox WHERE workspace_id = $1', [workspaceId])
    expect(rows.map((row) => row.action)).toEqual([{ kind: 'post', ref: { channel: 'D1', thread: '1.1', message: expect.stringMatching(UUID) }, text: 'Done.', markdown: true }])
    // The dispatch id on the post has its placeholder, so the daemon records the Slack ts against it and an edit can name it.
    const { rows: placeholders } = await pool.query('SELECT 1 FROM outbound_dispatch_refs WHERE dispatch_id = $1 AND workspace_id = $2', [(rows[0]?.action as { ref: { message: string } }).ref.message, workspaceId])
    expect(placeholders).toHaveLength(1)
    // The printed status id is the post's outbox row, which relay live edit resolves.
    expect(out).toBe(
      `queued ${rows[0]?.id} for D1:1.1; the relay daemon posts it. Edit it later with: relay live edit --channel D1 --thread 1.1 --id ${rows[0]?.id} --text "<new status>"`,
    )
  })

  it('records the status an open chat reports, by flag or by line, and posts no status line', async () => {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Operator', ['operator'])
    await findOrCreateSession(pool, { workspaceId, principalId, adapter: 'slack', threadRef: 'D1:3.1' })
    const say = (text: string, status?: { state: 'waiting'; note: string }) => runLiveSay({ pool, workspaceId, channel: 'D1', thread: '3.1', text, ...(status ? { status } : {}) })
    const saved = async () => (await pool.query('SELECT state, note FROM thread_status WHERE workspace_id = $1', [workspaceId])).rows[0]

    await say('Which one?\n[[relay-status: needs-you | Which one?]]')
    expect(await saved()).toEqual({ state: 'needs_you', note: 'Which one?' })
    await say('Asked the reviewer.', { state: 'waiting', note: 'reviewer' })
    expect(await saved()).toEqual({ state: 'waiting', note: 'reviewer' })
    const { rows } = await pool.query(`SELECT action->>'text' AS text FROM outbox WHERE workspace_id = $1 ORDER BY created_at`, [workspaceId])
    expect(rows).toEqual([{ text: 'Which one?' }, { text: 'Asked the reviewer.' }])
  })

  it('attaches a file after the text, and refuses one over the size limit', async () => {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Operator', ['operator'])
    await findOrCreateSession(pool, { workspaceId, principalId, adapter: 'slack', threadRef: 'D1:2.1' })
    const dir = mkdtempSync(join(tmpdir(), 'relay-say-'))
    writeFileSync(join(dir, 'plan.md'), '# Plan\n')
    writeFileSync(join(dir, 'big.md'), '')
    // Sparse, so the over-limit file costs no real disk.
    truncateSync(join(dir, 'big.md'), 0)
    truncateSync(join(dir, 'big.md'), UPLOAD_MAX_BYTES + 1)

    await runLiveSay({ pool, workspaceId, channel: 'D1', thread: '2.1', text: 'Plan attached.', file: join(dir, 'plan.md') })
    await expect(runLiveSay({ pool, workspaceId, channel: 'D1', thread: '2.1', text: '', file: join(dir, 'big.md') })).rejects.toThrow('relay stores files up to 100 MB')
    // A file alone has no text post to edit, so no status id is printed.
    expect(await runLiveSay({ pool, workspaceId, channel: 'D1', thread: '2.1', text: '', file: join(dir, 'plan.md') })).toBe('queued for D1:2.1; the relay daemon posts it.')

    // The bytes are stored with the row, so a daemon on another laptop can post them.
    const { rows } = await pool.query<{ kind: string; filename: string | null; content: string | null }>(
      `SELECT o.action->>'kind' AS kind, o.action->>'filename' AS filename, convert_from(f.content, 'UTF8') AS content
       FROM outbox o LEFT JOIN outbox_files f ON f.id = (o.action->>'file_id')::uuid
       WHERE o.workspace_id = $1 ORDER BY o.created_at`,
      [workspaceId],
    )
    expect(rows.map((row) => [row.kind, row.filename, row.content])).toEqual([['post', null, null], ['upload', 'plan.md', '# Plan\n'], ['upload', 'plan.md', '# Plan\n']])
  })
})
