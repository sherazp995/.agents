import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { databaseNow, publishChannel } from '../../src/chat/slack/directory-store.js'
import { laptopOwner, NOTIFY_MAX_CHARS, notifyReport, openLinkedThread, runNotify } from '../../src/cli/notify.js'
import { threadOwner } from '../../src/failover/inbound.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { registerSecretValue } from '../../src/secrets/scrubber.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { findActiveSession } from '../../src/sessions/store.js'
import { getTestDatabaseUrl } from '../support/database.js'
import { useTestRelayHome } from '../support/relay-home.js'
import { resolvePerson } from '../../src/cli/notify-target.js'

describe('relay notify', () => {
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

  async function setup(): Promise<{ workspaceId: string; operator: string; member: string }> {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const operator = `U_${randomUUID()}`
    const member = `U_${randomUUID()}`
    await provisionPrincipal(pool, workspaceId, 'slack', operator, 'Operator', ['operator'])
    await provisionPrincipal(pool, workspaceId, 'slack', member, 'Member', ['member'])
    return { workspaceId, operator, member }
  }

  async function addChannel(workspaceId: string, id: string, name: string, members: string[]): Promise<void> {
    await publishChannel(pool, workspaceId, { id, name, purpose: '', isPrivate: false }, members, await databaseNow(pool))
  }

  async function idOf(workspaceId: string, userId: string): Promise<string | undefined> {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM principals WHERE workspace_id = $1 AND platform_user_id = $2', [workspaceId, userId])
    return rows[0]?.id
  }

  /** Runs `send` while standing in for the daemon's drain, which marks the queued row sent. */
  async function sentAs<T>(workspaceId: string, channel: string, ts: string, send: () => Promise<T>): Promise<T> {
    await pool.query('DELETE FROM outbox WHERE workspace_id = $1 AND sent_ref IS NOT NULL', [workspaceId])
    const drain = setInterval(() => {
      void pool.query(`UPDATE outbox SET status = 'sent', sent_ref = jsonb_build_object('channel', $2::text, 'message', $3::text) WHERE workspace_id = $1 AND sent_ref IS NULL AND status = 'pending'`, [workspaceId, channel, ts])
    }, 100)
    try {
      return await send()
    } finally {
      clearInterval(drain)
    }
  }

  async function queued(workspaceId: string): Promise<unknown[]> {
    const { rows } = await pool.query<{ action: unknown }>('SELECT action FROM outbox WHERE workspace_id = $1 ORDER BY created_at', [workspaceId])
    return rows.map((row) => row.action)
  }

  it('replies in a channel thread with the owner mentioned, and prints a thread id for later replies', async () => {
    const { workspaceId, operator } = await setup()
    const owner = `U_${randomUUID()}`
    await provisionPrincipal(pool, workspaceId, 'slack', owner, 'Owner', ['owner'])
    await addChannel(workspaceId, 'C_RUN', 'run', [owner, operator])
    const run = { workspaceId, channel: 'run', ownerDm: owner }

    const first = await sentAs(workspaceId, 'C_RUN', '111.000100', () => runNotify(pool, { ...run, text: 'header', showThread: true }))
    expect(first.thread).toBe('111.000100')
    expect(notifyReport(first, { fromChat: false, file: false })).toContain('\nthread: 111.000100')

    const reply = await sentAs(workspaceId, 'C_RUN', '222.000200', () => runNotify(pool, { ...run, text: 'question', thread: '111.000100', mentionOwner: true, showThread: true }))
    expect(reply.thread).toBe('111.000100')
    expect((await queued(workspaceId)).at(-1)).toMatchObject({ ref: { channel: 'C_RUN', thread: '111.000100' }, text: `<@${owner}> question` })

    await expect(runNotify(pool, { workspaceId, text: 'x', thread: '111.000100' })).rejects.toThrow(/--channel/)
    await expect(runNotify(pool, { ...run, text: 'x', thread: 'not-an-id' })).rejects.toThrow(/--thread takes/)
    await expect(runNotify(pool, { ...run, text: 'x', thread: '111.000100', attach: { engineSessionId: 'e', cwd: '/x' } })).rejects.toThrow(/--no-attach/)
  })

  it('sends a plain message to the laptop owner only, never to every owner', async () => {
    const { workspaceId, operator } = await setup()
    await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Second owner', ['owner'])

    await expect(runNotify(pool, { workspaceId, text: 'Done' })).rejects.toThrow('set launcher.dm_to')
    expect(await queued(workspaceId)).toEqual([])
    expect(await runNotify(pool, { workspaceId, text: 'Done', ownerDm: operator })).toMatchObject({ target: operator })
    expect(await queued(workspaceId)).toHaveLength(1)
  })

  it('queues a scrubbed DM to the owner by default', async () => {
    const { workspaceId, operator } = await setup()
    const secret = `sk-notify-${randomUUID()}`
    registerSecretValue(secret)

    expect(await runNotify(pool, { workspaceId, text: ` Done, token ${secret} ` })).toEqual({ target: operator, label: 'Operator', sent: true, attached: false, fileQueued: false })
    const [action] = await queued(workspaceId)
    expect(action).toMatchObject({ kind: 'post', ref: { channel: operator }, markdown: true })
    expect(JSON.stringify(action)).not.toContain(secret)
  })

  it('reaches one person or one channel by name or id', async () => {
    const { workspaceId, member } = await setup()
    await addChannel(workspaceId, 'C1', 'releases', [member])

    expect(await runNotify(pool, { workspaceId, to: member, text: 'hi' })).toMatchObject({ target: member })
    expect(await runNotify(pool, { workspaceId, to: '@member', text: 'hi' })).toMatchObject({ target: member })
    expect(await runNotify(pool, { workspaceId, channel: '#releases', text: 'hi' })).toMatchObject({ target: 'C1', label: '#releases' })
    expect(await queued(workspaceId)).toHaveLength(3)
  })

  it('takes a first name only one person has, and a whole name over a first name', async () => {
    const { workspaceId } = await setup()
    const person = async (name: string) => {
      const userId = `U${randomUUID().slice(0, 8)}`
      await provisionPrincipal(pool, workspaceId, 'slack', userId, name, ['member'])
      return userId
    }
    const [lee, ng, alex] = [await person('Sam Lee'), await person('Sam Ng'), await person('Alex Roe')]

    await expect(runNotify(pool, { workspaceId, to: 'Sam', text: 'hi' })).rejects.toThrow('More than one person is called Sam')
    expect(await queued(workspaceId)).toEqual([])
    expect((await resolvePerson(pool, workspaceId, 'alex')).userId).toBe(alex)
    expect((await resolvePerson(pool, workspaceId, 'sam ng')).userId).toBe(ng)
    const whole = await person('Sam')
    expect((await resolvePerson(pool, workspaceId, 'Sam')).userId).toBe(whole)
    expect((await resolvePerson(pool, workspaceId, lee)).name).toBe('Sam Lee')
  })

  it('queues nothing for a target or a decider it cannot send to', async () => {
    const { workspaceId, operator, member } = await setup()
    const other = `U_${randomUUID()}`
    await provisionPrincipal(pool, workspaceId, 'slack', other, 'Other', ['member'])
    await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Twin', ['member'])
    await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'twin', ['member'])
    await addChannel(workspaceId, 'C1', 'releases', [member])
    const attach = { engineSessionId: randomUUID(), cwd: '/p' }

    for (const [params, message] of [
      [{ to: 'U_STRANGER' }, 'not a mapped principal'],
      [{ to: 'Twin' }, 'More than one person'],
      [{ channel: '#elsewhere' }, 'Relay is in no channel'],
      [{ to: member, channel: 'C1' }, 'Pick one'],
      [{ ask: member, attach }, '--ask needs --to or --channel'],
      [{ to: member, ask: member }, '--ask needs a linked chat'],
      [{ to: member, ask: other, attach }, 'only the person you message'],
      [{ channel: 'C1', ask: other, attach }, 'is not in #releases'],
      [{ ownerDm: member }, 'not an owner'],
      [{ to: operator, ownerDm: member, attach }, 'not an owner'],
    ] as const) {
      await expect(runNotify(pool, { workspaceId, text: 'hi', ...params })).rejects.toThrow(message)
    }
    expect(await queued(workspaceId)).toEqual([])
  })

  it('opens a shared thread owned by the laptop owner, linked to the chat and marked with its decider', async () => {
    const { workspaceId, operator, member } = await setup()
    await addChannel(workspaceId, 'C1', 'releases', [member])
    const host = `laptop-${randomUUID().slice(0, 8)}`
    await pool.query("INSERT INTO failover_hosts (name, home, build_migration) VALUES ($1, '/a', 'x')", [host])
    const attach = { engineSessionId: randomUUID(), cwd: '/p', host }
    const ts = `${Date.now()}.7`

    const sent = await sentAs(workspaceId, 'C1', ts, () => runNotify(pool, { workspaceId, channel: 'releases', ask: 'Member', text: 'A or B?', attach }))
    expect(sent).toMatchObject({ attached: true, shared: { decider: 'Member', owner: 'Operator' } })
    expect(notifyReport(sent, { fromChat: true, file: false })).toContain('Member decides there')
    expect(await queued(workspaceId)).toEqual([{ kind: 'post', ref: { channel: 'C1' }, text: `<@${member}> A or B?\n\nReply in this thread.`, markdown: true }])
    const session = await findActiveSession(pool, { workspaceId, adapter: 'slack', threadRef: `C1:${ts}` })
    expect(session).toMatchObject({ shared: true, principalId: await idOf(workspaceId, operator), deciderPrincipalId: await idOf(workspaceId, member), engineSessionId: attach.engineSessionId })
    expect(await threadOwner(pool, workspaceId, `C1:${ts}`)).toBe(host)

    const info = await sentAs(workspaceId, 'D5', `${ts}1`, () => runNotify(pool, { workspaceId, to: member, text: 'FYI', attach }))
    expect(info.shared).toEqual({ decider: null, owner: 'Operator' })
    expect(notifyReport(info, { fromChat: true, file: false })).toContain('Only Operator decides there')
  })

  it('prints mention codes, not names, for a channel that hides them', async () => {
    const { workspaceId, member, operator } = await setup()
    await addChannel(workspaceId, 'CHIDE1', 'quiet', [member])
    const restore = useTestRelayHome('failover:\n  host: test\nslack:\n  hide_names:\n    - channel: CHIDE1\n')
    try {
      const sent = await sentAs(workspaceId, 'CHIDE1', `${Date.now()}.9`, () => runNotify(pool, { workspaceId, channel: 'quiet', ask: member, text: 'A or B?', attach: { engineSessionId: randomUUID(), cwd: '/p' } }))
      expect(sent.shared).toEqual({ decider: `<@${member}>`, owner: `<@${operator}>` })
    } finally {
      restore()
    }
  })

  it('never sends a shared thread late, and links one that went out while the wait was ending', async () => {
    const { workspaceId, member } = await setup()
    const attach = { engineSessionId: randomUUID(), cwd: '/p' }

    const unsent = await runNotify(pool, { workspaceId, to: member, text: 'late', attach, sendWaitMs: 0 })
    expect(unsent).toMatchObject({ sent: false, attached: false })
    expect(notifyReport(unsent, { fromChat: true, file: false })).toContain('nothing will be sent')
    const { rows } = await pool.query<{ status: string }>('SELECT status FROM outbox WHERE workspace_id = $1', [workspaceId])
    expect(rows).toEqual([{ status: 'failed' }])

    // The daemon holds the row's lock while it sends, and commits after.
    const daemon = await pool.connect()
    const ts = `${Date.now()}.8`
    try {
      const sending = runNotify(pool, { workspaceId, to: member, text: 'in flight', attach, sendWaitMs: 600 })
      await expect.poll(async () => (await queued(workspaceId)).length).toBe(2)
      await daemon.query('BEGIN')
      await daemon.query(`SELECT id FROM outbox WHERE workspace_id = $1 AND status = 'pending' FOR UPDATE`, [workspaceId])
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      await daemon.query(`UPDATE outbox SET status = 'sent', sent_ref = jsonb_build_object('channel', 'D6', 'message', $2::text) WHERE workspace_id = $1 AND status = 'pending'`, [workspaceId, ts])
      await daemon.query('COMMIT')
      expect(await sending).toMatchObject({ sent: true, attached: true })
    } finally {
      daemon.release()
    }
    expect(await findActiveSession(pool, { workspaceId, adapter: 'slack', threadRef: `D6:${ts}` })).toMatchObject({ shared: true })
  })

  it('attaches the sent DM thread to the calling chat, and gives up when the daemon does not send it', async () => {
    const { workspaceId, operator } = await setup()
    const attach = { engineSessionId: randomUUID(), cwd: '/Users/someone/project' }
    const ts = `${Date.now()}.1`
    // Stands in for the daemon's drain: marks each queued row sent, as the Slack DM channel.
    const drain = setInterval(() => {
      void pool.query(`UPDATE outbox SET status = 'sent', sent_ref = jsonb_build_object('channel', 'D1', 'message', $2::text) WHERE workspace_id = $1 AND sent_ref IS NULL`, [workspaceId, ts])
    }, 100)
    try {
      expect(await runNotify(pool, { workspaceId, text: 'done', attach })).toMatchObject({ target: operator, attached: true, fileQueued: false })
    } finally {
      clearInterval(drain)
    }
    const session = await findActiveSession(pool, { workspaceId, adapter: 'slack', threadRef: `D1:${ts}` })
    expect(session).toMatchObject({ engineSessionId: attach.engineSessionId, engineCwd: attach.cwd, courierTarget: null })

    expect(await runNotify(pool, { workspaceId, text: 'unsent', attach, sendWaitMs: 0 })).toMatchObject({ target: operator, attached: false, fileQueued: false })
  })

  it('opens a launcher thread in a channel, attached to the chat; unsent in time, it is cancelled and gives no thread', async () => {
    const { workspaceId, operator } = await setup()
    const engineSessionId = randomUUID()
    const ts = `${Date.now()}.5`
    const drain = setInterval(() => {
      void pool.query(`UPDATE outbox SET status = 'sent', sent_ref = jsonb_build_object('channel', 'C9', 'message', $2::text) WHERE workspace_id = $1 AND sent_ref IS NULL AND status = 'pending'`, [workspaceId, ts])
    }, 100)
    try {
      const thread = await openLinkedThread(pool, { workspaceId, owner: operator, channel: 'C9', text: 'Started', attach: { engineSessionId, cwd: '/p' }, sendWaitMs: 5_000 })
      expect(thread).toEqual({ channel: 'C9', thread: ts })
    } finally {
      clearInterval(drain)
    }
    expect(await queued(workspaceId)).toEqual([{ kind: 'post', ref: { channel: 'C9' }, text: 'Started', markdown: true }])
    expect(await findActiveSession(pool, { workspaceId, adapter: 'slack', threadRef: `C9:${ts}` })).toMatchObject({ engineSessionId, engineCwd: '/p' })

    expect(await openLinkedThread(pool, { workspaceId, owner: operator, text: 'late', sendWaitMs: 0 })).toBeNull()
    const { rows } = await pool.query<{ status: string }>(`SELECT status FROM outbox WHERE workspace_id = $1 AND action->>'text' = 'late'`, [workspaceId])
    expect(rows).toEqual([{ status: 'failed' }])
  })

  it('names the laptop owner from launcher.dm_to, else the only owner, and refuses with several', async () => {
    const { workspaceId, operator } = await setup()
    expect(await laptopOwner(pool, workspaceId, undefined)).toBe(operator)
    expect(await laptopOwner(pool, workspaceId, operator)).toBe(operator)
    await expect(laptopOwner(pool, workspaceId, 'U_UNKNOWN')).rejects.toThrow('not a mapped principal')
    await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID().slice(0, 8)}`, 'Second owner', ['owner'])
    await expect(laptopOwner(pool, workspaceId, undefined)).rejects.toThrow('set launcher.dm_to')
  })

  it('with --peer, claims the thread for that exact chat so replies skip the process scan', async () => {
    const { workspaceId } = await setup()
    const ts = `${Date.now()}.2`
    const drain = setInterval(() => {
      void pool.query(`UPDATE outbox SET status = 'sent', sent_ref = jsonb_build_object('channel', 'D2', 'message', $2::text) WHERE workspace_id = $1 AND sent_ref IS NULL`, [workspaceId, ts])
    }, 100)
    try {
      await runNotify(pool, { workspaceId, text: 'done', attach: { engineSessionId: randomUUID(), cwd: '/p', peer: 'agents-39 [a1a227]' } })
    } finally {
      clearInterval(drain)
    }
    const { rows } = await pool.query<{ courier_target: string; claimed: boolean }>(
      `SELECT courier_target, live_control_claimed_at IS NOT NULL AS claimed FROM sessions WHERE workspace_id = $1 AND thread_ref = $2`,
      [workspaceId, `D2:${ts}`],
    )
    expect(rows).toEqual([{ courier_target: 'agents-39 [a1a227]', claimed: true }])
  })

  it('posts a file in the DM thread once the DM is sent, and refuses a missing file before queueing anything', async () => {
    const { workspaceId } = await setup()
    const ts = `${Date.now()}.3`
    const dir = mkdtempSync(join(tmpdir(), 'relay-notify-'))
    const plan = join(dir, 'plan.md')
    writeFileSync(plan, '# Plan\n')
    const drain = setInterval(() => {
      void pool.query(`UPDATE outbox SET status = 'sent', sent_ref = jsonb_build_object('channel', 'D3', 'message', $2::text) WHERE workspace_id = $1 AND sent_ref IS NULL AND action->>'kind' = 'post'`, [workspaceId, ts])
    }, 100)
    try {
      expect(await runNotify(pool, { workspaceId, text: 'Plan to review', file: plan })).toMatchObject({ fileQueued: true })
    } finally {
      clearInterval(drain)
    }
    const upload = (await queued(workspaceId)).find((action) => (action as { kind: string }).kind === 'upload')
    expect(upload).toMatchObject({ kind: 'upload', ref: { channel: 'D3', thread: ts }, filename: 'plan.md', file_id: expect.any(String) })

    const before = (await queued(workspaceId)).length
    await expect(runNotify(pool, { workspaceId, text: 'x', file: join(dir, 'missing.md') })).rejects.toThrow('is not a file')
    expect(await queued(workspaceId)).toHaveLength(before)
  })

  it('refuses an empty or long message and queues nothing', async () => {
    const { workspaceId } = await setup()

    await expect(runNotify(pool, { workspaceId, text: '  ' })).rejects.toThrow('empty')
    await expect(runNotify(pool, { workspaceId, text: 'x'.repeat(NOTIFY_MAX_CHARS + 1) })).rejects.toThrow('Keep it short')
    expect(await queued(workspaceId)).toEqual([])
  })
})
