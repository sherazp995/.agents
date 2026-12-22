/**
 * The saved Slack directory (0035_slack_directory.sql). Every write carries
 * `readAt`, the database time the fact was read from Slack, and applies only
 * when it is newer than what is saved.
 */

import type { Pool, PoolClient } from 'pg'
import type { Names } from './directory-text.js'
import { hiddenNames } from './hidden-names.js'

export type ChannelInfo = { readonly id: string; readonly name: string; readonly purpose: string; readonly isPrivate: boolean }
export type PersonInfo = { readonly id: string; readonly name: string; readonly isBot: boolean; readonly isSelf?: boolean }

type Db = Pool | PoolClient

export async function databaseNow(db: Db): Promise<string> {
  const { rows } = await db.query<{ now: string }>('SELECT clock_timestamp()::text AS now')
  return rows[0]?.now ?? new Date().toISOString()
}

export async function savePerson(db: Db, workspaceId: string, person: PersonInfo, readAt: string): Promise<void> {
  await db.query(
    `INSERT INTO slack_people (workspace_id, user_id, name, is_bot, is_self, seen_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET name = EXCLUDED.name, is_bot = EXCLUDED.is_bot, is_self = EXCLUDED.is_self, seen_at = EXCLUDED.seen_at
     WHERE slack_people.seen_at < EXCLUDED.seen_at`,
    [workspaceId, person.id, person.name, person.isBot, person.isSelf === true, readAt],
  )
}

/** The ids among `userIds` with no saved name, or one read more than a day ago. */
export async function peopleToRead(db: Db, workspaceId: string, userIds: readonly string[]): Promise<string[]> {
  const { rows } = await db.query<{ user_id: string }>(
    `SELECT user_id FROM slack_people WHERE workspace_id = $1 AND user_id = ANY($2) AND seen_at > now() - interval '1 day'`,
    [workspaceId, userIds],
  )
  const fresh = new Set(rows.map((row) => row.user_id))
  return [...new Set(userIds)].filter((id) => !fresh.has(id))
}

export async function saveMembership(db: Db, workspaceId: string, channelId: string, userId: string, present: boolean, readAt: string): Promise<void> {
  await db.query(
    `INSERT INTO slack_channel_members (workspace_id, channel_id, user_id, present, seen_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workspace_id, channel_id, user_id) DO UPDATE SET present = EXCLUDED.present, seen_at = EXCLUDED.seen_at
     WHERE slack_channel_members.seen_at < EXCLUDED.seen_at`,
    [workspaceId, channelId, userId, present, readAt],
  )
}

/** One fully read channel and its whole member list, in one transaction. */
export async function publishChannel(pool: Pool, workspaceId: string, channel: ChannelInfo, memberIds: readonly string[], readAt: string): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO slack_channels (workspace_id, channel_id, name, purpose, is_private, present, seen_at) VALUES ($1, $2, $3, $4, $5, true, $6)
       ON CONFLICT (workspace_id, channel_id) DO UPDATE SET name = EXCLUDED.name, purpose = EXCLUDED.purpose, is_private = EXCLUDED.is_private, present = true, seen_at = EXCLUDED.seen_at
       WHERE slack_channels.seen_at < EXCLUDED.seen_at`,
      [workspaceId, channel.id, channel.name, channel.purpose, channel.isPrivate, readAt],
    )
    for (const userId of memberIds) await saveMembership(client, workspaceId, channel.id, userId, true, readAt)
    await client.query(
      `UPDATE slack_channel_members SET present = false, seen_at = $4
       WHERE workspace_id = $1 AND channel_id = $2 AND NOT (user_id = ANY($3)) AND seen_at < $4`,
      [workspaceId, channel.id, memberIds, readAt],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export async function markChannelGone(db: Db, workspaceId: string, channelId: string, readAt: string): Promise<void> {
  await db.query(
    `INSERT INTO slack_channels (workspace_id, channel_id, name, present, seen_at) VALUES ($1, $2, $2, false, $3)
     ON CONFLICT (workspace_id, channel_id) DO UPDATE SET present = false, seen_at = EXCLUDED.seen_at
     WHERE slack_channels.seen_at < EXCLUDED.seen_at`,
    [workspaceId, channelId, readAt],
  )
}

/** After a complete channel list: every saved channel not on it is one Relay has left. */
export async function markUnlistedChannelsGone(db: Db, workspaceId: string, listed: readonly string[], readAt: string): Promise<void> {
  await db.query(
    'UPDATE slack_channels SET present = false, seen_at = $3 WHERE workspace_id = $1 AND NOT (channel_id = ANY($2)) AND seen_at < $3',
    [workspaceId, listed, readAt],
  )
}

export async function hasChannel(db: Db, workspaceId: string, channelId: string): Promise<boolean> {
  const { rows } = await db.query('SELECT 1 FROM slack_channels WHERE workspace_id = $1 AND channel_id = $2 AND present', [workspaceId, channelId])
  return rows.length > 0
}

/** Everything saved for the workspace: a few channels and their people, so read whole. */
export async function loadNames(db: Db, workspaceId: string, hidden = hiddenNames): Promise<Names> {
  const rules = hidden()
  const [people, channels, members, principals] = await Promise.all([
    db.query<{ user_id: string; name: string; is_bot: boolean; is_self: boolean }>('SELECT user_id, name, is_bot, is_self FROM slack_people WHERE workspace_id = $1', [workspaceId]),
    db.query<{ channel_id: string; name: string; purpose: string; is_private: boolean }>(
      'SELECT channel_id, name, purpose, is_private FROM slack_channels WHERE workspace_id = $1 AND present ORDER BY name',
      [workspaceId],
    ),
    db.query<{ channel_id: string; user_id: string }>('SELECT channel_id, user_id FROM slack_channel_members WHERE workspace_id = $1 AND present ORDER BY user_id', [workspaceId]),
    db.query<{ id: string; platform_user_id: string }>("SELECT id, platform_user_id FROM principals WHERE workspace_id = $1 AND platform = 'slack'", [workspaceId]),
  ])
  const byChannel = new Map<string, string[]>()
  for (const row of members.rows) byChannel.set(row.channel_id, [...(byChannel.get(row.channel_id) ?? []), row.user_id])
  const self = people.rows.find((row) => row.is_self)?.user_id
  return {
    ...(self !== undefined ? { self } : {}),
    people: new Map(people.rows.map((row) => [row.user_id, { name: row.name, isBot: row.is_bot }])),
    channels: new Map(
      channels.rows.map((row) => [row.channel_id, { id: row.channel_id, name: row.name, purpose: row.purpose, isPrivate: row.is_private, members: byChannel.get(row.channel_id) ?? [] }]),
    ),
    principals: new Map(principals.rows.map((row) => [row.id, row.platform_user_id])),
    hidden: rules,
  }
}
