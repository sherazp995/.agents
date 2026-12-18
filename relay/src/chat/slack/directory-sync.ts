/**
 * Keeps the saved Slack directory current: a refresh of every channel Relay
 * is in at start and hourly, the join and leave events, and a lookup when a
 * message names a channel or person not saved yet. A read that fails or stops
 * half way leaves what was saved. None of this may stop or delay Relay's
 * answers, so every failure ends in a log line.
 */

import { WebClient } from '@slack/web-api'
import type { Pool } from 'pg'
import type { Logger } from '../../obs/logger.js'
import { databaseNow, hasChannel, markChannelGone, markUnlistedChannelsGone, peopleToRead, publishChannel, saveMembership, savePerson, type ChannelInfo, type PersonInfo } from './directory-store.js'
import type { SlackRawEvent } from './types.js'

export type DirectoryClient = {
  /** Every channel the bot is in; rejects rather than return part of the list. */
  listChannels(): Promise<ChannelInfo[]>
  channel(id: string): Promise<ChannelInfo>
  /** Every member; rejects rather than return part of the list. */
  members(channelId: string): Promise<string[]>
  person(userId: string): Promise<PersonInfo>
}

export const DIRECTORY_EVENTS = ['member_joined_channel', 'member_left_channel', 'channel_left', 'group_left'] as const

export type SlackDirectory = {
  /** Starts the first refresh in the background and the hourly one. */
  start(): void
  stop(): void
  refresh(): Promise<void>
  /** Saves the channel and people a message refers to, waiting at most a few seconds. */
  ensure(channelId: string, userIds: readonly string[]): Promise<void>
  onEvent(type: string, event: SlackRawEvent): Promise<void>
}

const REFRESH_MS = 60 * 60 * 1000
const ENSURE_WAIT_MS = 5_000

export function createSlackDirectory(deps: {
  pool: Pool
  workspaceId: string
  botUserId: string
  client: DirectoryClient
  log?: Logger | undefined
}): SlackDirectory {
  const { pool, workspaceId, botUserId, client, log } = deps
  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> | undefined
  let stopped = false
  /** Set when Slack refuses users:read, so one refresh warns once instead of once per person. */
  let noNames = false

  const warn = (error: unknown, message: string): void => log?.warn({ err: error }, `Slack directory: ${message}`)

  async function readPeople(userIds: readonly string[]): Promise<void> {
    for (const userId of await peopleToRead(pool, workspaceId, userIds)) {
      if (noNames || stopped) return
      try {
        const readAt = await databaseNow(pool)
        await savePerson(pool, workspaceId, { ...(await client.person(userId)), isSelf: userId === botUserId }, readAt)
      } catch (error) {
        if (slackErrorCode(error) === 'missing_scope') {
          noNames = true
          warn(error, 'names need the users:read scope; reinstall the Slack app from docs/slack-app-manifest.yaml')
        } else warn(error, `could not read user ${userId}`)
      }
    }
  }

  async function refreshChannel(channel: ChannelInfo, readAt: string): Promise<void> {
    const members = await client.members(channel.id)
    await publishChannel(pool, workspaceId, channel, members, readAt)
    await readPeople(members)
  }

  async function readChannel(channelId: string): Promise<void> {
    const readAt = await databaseNow(pool)
    await refreshChannel(await client.channel(channelId), readAt)
  }

  async function refreshAll(): Promise<void> {
    noNames = false
    // Saved first and even without users:read, so chats always know which id is Relay's own.
    const selfAt = await databaseNow(pool)
    const self = await client.person(botUserId).catch(() => ({ id: botUserId, name: 'Relay', isBot: true }))
    await savePerson(pool, workspaceId, { ...self, isSelf: true }, selfAt)

    const readAt = await databaseNow(pool)
    const channels = await client.listChannels()
    for (const channel of channels) {
      if (stopped) return
      await refreshChannel(channel, readAt).catch((error: unknown) => warn(error, `could not refresh channel ${channel.id}`))
    }
    await markUnlistedChannelsGone(pool, workspaceId, channels.map((channel) => channel.id), readAt)
  }

  const refresh = (): Promise<void> => {
    running ??= refreshAll()
      .catch((error: unknown) => warn(error, 'refresh failed; keeping what was saved'))
      .finally(() => {
        running = undefined
      })
    return running
  }

  return {
    refresh,
    start() {
      stopped = false
      void refresh()
      timer = setInterval(() => void refresh(), REFRESH_MS)
      timer.unref()
    },
    stop() {
      stopped = true
      clearInterval(timer)
    },
    async ensure(channelId, userIds) {
      const work = (async () => {
        if (!channelId.startsWith('D') && !(await hasChannel(pool, workspaceId, channelId))) await readChannel(channelId)
        await readPeople(userIds)
      })().catch((error: unknown) => warn(error, `could not look up channel ${channelId}`))
      let wait: NodeJS.Timeout | undefined
      await Promise.race([work, new Promise<void>((resolve) => (wait = setTimeout(resolve, ENSURE_WAIT_MS)))])
      clearTimeout(wait)
    },
    async onEvent(type, event) {
      const channelId = typeof event.channel === 'string' ? event.channel : undefined
      const userId = typeof event.user === 'string' ? event.user : undefined
      if (channelId === undefined) return
      try {
        const readAt = await databaseNow(pool)
        if (type === 'channel_left' || type === 'group_left' || (type === 'member_left_channel' && userId === botUserId)) {
          await markChannelGone(pool, workspaceId, channelId, readAt)
          return
        }
        if (userId === undefined) return
        if (type === 'member_left_channel') await saveMembership(pool, workspaceId, channelId, userId, false, readAt)
        if (type !== 'member_joined_channel') return
        if (userId === botUserId || !(await hasChannel(pool, workspaceId, channelId))) await readChannel(channelId)
        else {
          await saveMembership(pool, workspaceId, channelId, userId, true, readAt)
          await readPeople([userId])
        }
      } catch (error) {
        warn(error, `could not handle ${type} for ${channelId}`)
      }
    },
  }
}

const CHANNEL_TYPES = 'public_channel,private_channel'
const PAGE_LIMIT = 200

export function slackDirectoryClient(botToken: () => Promise<string>): DirectoryClient {
  let client: WebClient | undefined
  const api = async (): Promise<WebClient> => (client ??= new WebClient(await botToken(), { timeout: 10_000, retryConfig: { retries: 2 } }))
  type RawChannel = { id?: string; name?: string; is_private?: boolean; purpose?: { value?: string } }
  const toChannel = (raw: RawChannel | undefined): ChannelInfo[] =>
    raw?.id && raw.name ? [{ id: raw.id, name: raw.name, purpose: raw.purpose?.value ?? '', isPrivate: raw.is_private === true }] : []

  return {
    async listChannels() {
      const channels: ChannelInfo[] = []
      let cursor: string | undefined
      do {
        const page = await (await api()).users.conversations({ types: CHANNEL_TYPES, exclude_archived: true, limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) })
        channels.push(...(page.channels ?? []).flatMap((raw) => toChannel(raw as RawChannel)))
        cursor = page.response_metadata?.next_cursor || undefined
      } while (cursor)
      return channels
    },
    async channel(id) {
      const [channel] = toChannel((await (await api()).conversations.info({ channel: id })).channel as RawChannel | undefined)
      if (!channel) throw new Error(`conversations.info returned no channel for ${id}`)
      return channel
    },
    async members(channelId) {
      const members: string[] = []
      let cursor: string | undefined
      do {
        const page = await (await api()).conversations.members({ channel: channelId, limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) })
        members.push(...(page.members ?? []))
        cursor = page.response_metadata?.next_cursor || undefined
      } while (cursor)
      return members
    },
    async person(userId) {
      const user = (await (await api()).users.info({ user: userId })).user
      const name = user?.profile?.display_name || user?.real_name || user?.name || userId
      return { id: userId, name, isBot: user?.is_bot === true }
    },
  }
}

function slackErrorCode(error: unknown): unknown {
  return (error as { data?: { error?: unknown } } | null)?.data?.error
}
