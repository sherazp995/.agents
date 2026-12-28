import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { loadNames, publishChannel, saveMembership, databaseNow } from '../../../src/chat/slack/directory-store.js'
import { createSlackDirectory, type DirectoryClient } from '../../../src/chat/slack/directory-sync.js'
import { runLiveWho } from '../../../src/cli/live-who.js'
import { runLiveDrain, runLiveWait } from '../../../src/cli/live.js'
import { claimLiveControl, enqueueLiveControlMessage } from '../../../src/live/control.js'
import { findOrCreateSession } from '../../../src/sessions/store.js'
import { provisionPrincipal } from '../../../src/tenancy/principals.js'
import { resolvePrincipal } from '../../../src/chat/principals.js'
import { randomUUID } from 'node:crypto'
import { applyMigrations } from '../../../src/db/migrate.js'
import { closePool, createPool } from '../../../src/db/pool.js'
import { resolveWorkspaceId } from '../../../src/tenancy/workspaces.js'
import { getTestDatabaseUrl } from '../../support/database.js'
import { useTestRelayHome } from '../../support/relay-home.js'

const channel = { id: 'C1', name: 'cohabit', purpose: 'work', isPrivate: true }
const users: Record<string, string> = { UBOT: 'Relay', U1: 'Ali', U2: 'Sara' }

/** A Slack that answers from the fields, each of which a test may break. */
function fakeSlack() {
  const state = { channels: [channel], members: ['UBOT', 'U1'], namesDenied: false, listFails: false, membersFail: false }
  const client: DirectoryClient = {
    listChannels: async () => (state.listFails ? Promise.reject(new Error('half a list')) : state.channels),
    channel: async () => channel,
    members: async () => (state.membersFail ? Promise.reject(new Error('half the members')) : state.members),
    person: async (id) => {
      if (state.namesDenied) throw Object.assign(new Error('missing_scope'), { data: { error: 'missing_scope' } })
      return { id, name: users[id] ?? id, isBot: id === 'UBOT' }
    },
  }
  return { state, client }
}

describe('Slack directory', () => {
  let pool: Pool
  let restoreHome: () => void
  let workspaceId: string

  beforeAll(async () => {
    restoreHome = useTestRelayHome()
    pool = createPool(await getTestDatabaseUrl())
    await applyMigrations(pool, 'src/db/migrations')
  })
  afterAll(async () => {
    restoreHome()
    await closePool(pool)
  })
  beforeEach(async () => {
    workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
  })

  const directory = (client: DirectoryClient) => createSlackDirectory({ pool, workspaceId, botUserId: 'UBOT', client })
  const members = async () => (await loadNames(pool, workspaceId)).channels.get('C1')?.members

  it('backfills the channels Relay is already in, with names, without giving anyone access', async () => {
    const slack = fakeSlack()
    await directory(slack.client).refresh()
    await directory(slack.client).refresh()

    const names = await loadNames(pool, workspaceId)
    expect(names.self).toBe('UBOT')
    expect([...names.channels.keys()]).toEqual(['C1'])
    expect(await members()).toEqual(['U1', 'UBOT'])
    expect(names.people.get('U1')).toEqual({ name: 'Ali', isBot: false })
    expect(await resolvePrincipal(pool, workspaceId, 'slack', 'U1')).toBeNull()
  })

  it('keeps channels and members without users:read, and fills the names once it is granted', async () => {
    const slack = fakeSlack()
    slack.state.namesDenied = true
    const sync = directory(slack.client)
    await sync.refresh()
    expect(await members()).toEqual(['U1', 'UBOT'])
    expect((await loadNames(pool, workspaceId)).self).toBe('UBOT')
    expect((await loadNames(pool, workspaceId)).people.has('U1')).toBe(false)

    slack.state.namesDenied = false
    await sync.refresh()
    expect((await loadNames(pool, workspaceId)).people.get('U1')?.name).toBe('Ali')
  })

  it('follows joins and leaves, and drops a channel Relay left', async () => {
    const sync = directory(fakeSlack().client)
    await sync.refresh()

    await sync.onEvent('member_joined_channel', { channel: 'C1', user: 'U2' })
    expect(await members()).toEqual(['U1', 'U2', 'UBOT'])
    await sync.onEvent('member_left_channel', { channel: 'C1', user: 'U1' })
    expect(await members()).toEqual(['U2', 'UBOT'])
    await sync.onEvent('member_left_channel', { channel: 'C1', user: 'UBOT' })
    expect((await loadNames(pool, workspaceId)).channels.size).toBe(0)
  })

  it('keeps the last good list when a read fails part way', async () => {
    const slack = fakeSlack()
    const sync = directory(slack.client)
    await sync.refresh()

    slack.state.listFails = true
    await sync.refresh()
    slack.state.listFails = false
    slack.state.membersFail = true
    await sync.refresh()

    expect(await members()).toEqual(['U1', 'UBOT'])
  })

  it('never lets an older read undo a newer leave', async () => {
    const readAt = await databaseNow(pool)
    await saveMembership(pool, workspaceId, 'C1', 'U1', false, await databaseNow(pool))
    await publishChannel(pool, workspaceId, channel, ['U1', 'UBOT'], readAt)
    expect(await members()).toEqual(['UBOT'])
  })

  it('answers `relay live who` by name or id, and says so for an unknown or ambiguous name, in this workspace only', async () => {
    await directory(fakeSlack().client).refresh()
    const who = (wanted?: string, workspace = workspaceId) => runLiveWho({ pool, workspaceId: workspace, ...(wanted ? { channel: wanted } : {}) })

    const block = (text: string) => `<relay:untrusted-data>${JSON.stringify(text)}</relay:untrusted-data>`
    expect(await who()).toBe(block('#cohabit <#C1> (2 members)'))
    expect(await who('#Cohabit')).toBe(block('#cohabit <#C1> (private)\nDescription: work\nFolder: none\nMembers: @Ali <@U1>, @Relay (you) <@UBOT>'))
    expect(await who('<#C1|cohabit>')).toBe(await who('C1'))
    expect(await who('#nope')).toContain('Relay is in no channel called #nope')
    await publishChannel(pool, workspaceId, { ...channel, id: 'C2' }, [], await databaseNow(pool))
    const several = await who('cohabit')
    expect(several).toContain('More than one channel matches')
    expect(several.replace(/<relay:untrusted-data>.*?<\/relay:untrusted-data>/gs, '')).not.toContain('#cohabit')
    expect(await who('cohabit', await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`))).toContain('no channel called')
  })

  it('lists the names after the message `relay live wait` and `drain` print, inside untrusted data', async () => {
    await directory(fakeSlack().client).refresh()
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', 'U1', 'Ali', ['operator'])
    const session = await findOrCreateSession(pool, { workspaceId, principalId, adapter: 'slack', threadRef: 'C1:1.1' })
    await claimLiveControl(pool, workspaceId, session.id)
    await enqueueLiveControlMessage(pool, { workspaceId, sessionId: session.id, principalId, body: '<@UBOT> ask <@U1>', replyRef: '{"channel":"C1","thread":"1.1"}' })

    const printed = /<@UBOT> ask <@U1>\n=== END ===\nSlack names: <relay:untrusted-data>"mentions @Relay \(you\) <@UBOT>, @Ali <@U1>"<\/relay:untrusted-data>/
    expect(await runLiveDrain(pool, workspaceId)).toMatch(printed)
    await enqueueLiveControlMessage(pool, { workspaceId, sessionId: session.id, principalId, body: '<@UBOT> ask <@U1>', replyRef: '{}' })
    expect(await runLiveWait({ pool, workspaceId, channel: 'C1', thread: '1.1', timeoutSeconds: 5 })).toMatch(printed)
  })

  it('looks up an unsaved channel and sender before a message is delivered', async () => {
    await directory(fakeSlack().client).ensure('C1', ['U2'])
    const names = await loadNames(pool, workspaceId)
    expect(names.channels.get('C1')?.name).toBe('cohabit')
    expect(names.people.get('U2')?.name).toBe('Sara')
  })
})
