/**
 * The Slack thread a task lives in, read when a turn starts a fresh Claude
 * session (a new task, a rejected resume, an account switch). Without it a
 * mention halfway down a thread, or a reply under a `relay notify` DM,
 * reaches a worker that has only the one new message.
 *
 * Read with the bot token through conversations.replies, which needs the
 * channels/groups/im history scopes relay already requests.
 */

import { WebClient } from '@slack/web-api'
import { inChannel, personLabel, withNames, type Names } from '../chat/slack/directory-text.js'
import { withoutExtensionLines } from './extension-token.js'

export type ThreadMessage = { ts: string; text: string; user?: string; bot: boolean }
export type FetchThreadReplies = (channel: string, thread: string) => Promise<ThreadMessage[]>

/** Enough to give the worker the conversation without flooding its first turn. */
const MAX_MESSAGES = 50
const MAX_CHARS = 20_000

export function slackThreadReplies(botToken: string): FetchThreadReplies {
  const client = new WebClient(botToken, { rejectRateLimitedCalls: true })
  return async (channel, thread) => {
    const messages: ThreadMessage[] = []
    let cursor: string | undefined
    do {
      const page = await client.conversations.replies({ channel, ts: thread, limit: 200, ...(cursor ? { cursor } : {}) })
      for (const message of page.messages ?? []) {
        if (typeof message.ts !== 'string') continue
        messages.push({ ts: message.ts, text: message.text ?? '', bot: message.bot_id !== undefined, ...(message.user ? { user: message.user } : {}) })
      }
      cursor = page.response_metadata?.next_cursor || undefined
    } while (cursor)
    return messages
  }
}

/** The messages before `beforeTs` (the first one the worker gets anyway), newest kept when trimmed with a first line saying how many were left out, without extension token or profile words; null when there are none. */
export function renderThreadHistory(messages: readonly ThreadMessage[], beforeTs: string | null, all?: Names, channelId?: string): string | null {
  const names = inChannel(all, channelId)
  const earlier = messages.filter((message) => beforeTs === null || Number(message.ts) < Number(beforeTs))
  const lines = earlier.slice(-MAX_MESSAGES).map((message) => `- ${author(message, names)}: ${withNames(withoutExtensionLines(message.text), names)}`)
  while (lines.length > 1 && lines.join('\n').length > MAX_CHARS) lines.shift()
  const left = earlier.length - lines.length
  if (left > 0) lines.unshift(`(${left} earlier message${left === 1 ? '' : 's'} in this thread not shown)`)
  return lines.length === 0 ? null : lines.join('\n')
}

/** Relay itself, another bot, or the person, by name when the directory has one. */
function author(message: ThreadMessage, names: Names | undefined): string {
  if (names?.self === undefined) return message.bot ? 'relay (you)' : (message.user ?? 'someone')
  if (message.user === names.self) return 'relay (you)'
  if (message.user !== undefined) return personLabel(names, message.user)
  return message.bot ? 'another bot' : 'someone'
}
