/**
 * Who or where `relay notify` sends to: a person Relay knows, or a channel
 * it is in, each named by Slack id or name. Nothing is queued when a name is
 * unknown or matches more than one.
 */

import type { Pool } from 'pg'
import { loadNames } from '../chat/slack/directory-store.js'
import { matchingChannels } from './live-who.js'

export class NotifyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotifyError'
  }
}

export type Person = { userId: string; name: string }
export type Channel = { channelId: string; name: string; members: readonly string[]; hidden: boolean }

/** `U123`, `<@U123>`, a full name, or a first name only one person has: a person added to Relay. */
export async function resolvePerson(pool: Pool, workspaceId: string, wanted: string): Promise<Person> {
  const key = /^<@([A-Z0-9]+)/.exec(wanted)?.[1] ?? wanted.replace(/^@/, '')
  const { rows } = await pool.query<{ platform_user_id: string; display_name: string }>(
    `SELECT platform_user_id, display_name FROM principals
     WHERE workspace_id = $1 AND platform = 'slack' AND (platform_user_id = $2 OR lower(display_name) = lower($2) OR lower(split_part(display_name, ' ', 1)) = lower($2))
     ORDER BY platform_user_id`,
    [workspaceId, key],
  )
  // The closest match wins: the id, then the whole name, then the first name.
  const byId = rows.filter((row) => row.platform_user_id === key)
  const byName = rows.filter((row) => row.display_name.toLowerCase() === key.toLowerCase())
  const found = byId.length > 0 ? byId : byName.length > 0 ? byName : rows
  const [person] = found
  if (person === undefined) throw new NotifyError(`${wanted} is not a mapped principal; relay only messages people it knows.`)
  if (found.length > 1) throw new NotifyError(`More than one person is called ${wanted}; use an id: ${found.map((row) => row.platform_user_id).join(', ')}`)
  return { userId: person.platform_user_id, name: person.display_name }
}

/** `C123`, `#releases` or `releases`: a channel Relay has been added to. */
export async function resolveChannel(pool: Pool, workspaceId: string, wanted: string): Promise<Channel> {
  const names = await loadNames(pool, workspaceId)
  const matches = matchingChannels([...names.channels.values()], wanted)
  const [channel] = matches
  if (channel === undefined) throw new NotifyError(`Relay is in no channel called ${wanted}; add it to the channel first. \`relay live who\` lists its channels.`)
  if (matches.length > 1) throw new NotifyError(`More than one channel matches ${wanted}; use an id: ${matches.map((match) => match.id).join(', ')}`)
  return { channelId: channel.id, name: channel.name, members: channel.members, hidden: names.hidden?.has(channel.id) === true }
}
