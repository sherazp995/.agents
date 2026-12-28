/**
 * `relay live who [--channel <name or id>]`: the channels Relay is in, or one
 * channel with its description, folder and members, from the saved directory.
 */

import type { Pool } from 'pg'
import { renderForModel, wrapUntrusted } from '../agent/untrusted.js'
import { firstFolderPath } from '../chat/slack/channel-folder.js'
import { loadNames } from '../chat/slack/directory-store.js'
import { channelLabel, inChannel, personLabel, type Channel } from '../chat/slack/directory-text.js'
import { storedChannelFolder } from '../projects/store.js'

export async function runLiveWho(params: { pool: Pool; workspaceId: string; channel?: string; from?: string | undefined }): Promise<string> {
  const names = await loadNames(params.pool, params.workspaceId)
  const channels = [...names.channels.values()]
  if (params.channel === undefined) {
    if (channels.length === 0) return 'No channels saved yet. Relay saves them when it starts and when it is added to one.'
    return fromSlack(channels.map((channel) => `${channelLabel(names, channel.id)} (${channel.members.length} members)`))
  }

  const matches = matchingChannels(channels, params.channel)
  const [channel] = matches
  if (channel === undefined) return `Relay is in no channel called ${params.channel}. Run \`relay live who\` for the list.`
  if (matches.length > 1) return `More than one channel matches ${params.channel}; use an id:\n${fromSlack(matches.map((match) => channelLabel(names, match.id)))}`

  const project = await storedChannelFolder(params.pool, params.workspaceId, channel.id)
  const folder = project?.folder ?? firstFolderPath(channel.purpose)
  // Hidden by the channel asked about, or by the channel of the chat that asks.
  const seen = inChannel(inChannel(names, params.from ?? process.env.RELAY_CHANNEL), channel.id)
  return fromSlack([
    `${channelLabel(names, channel.id)}${channel.isPrivate ? ' (private)' : ''}`,
    `Description: ${channel.purpose === '' ? 'none' : channel.purpose}`,
    `Folder: ${folder ?? 'none'}`,
    `Members: ${channel.members.map((id) => personLabel(seen, id)).join(', ') || 'none saved'}`,
  ])
}

/** Names and descriptions are set by anyone in Slack, and a chat reads this output. */
function fromSlack(lines: readonly string[]): string {
  return renderForModel(wrapUntrusted(lines.join('\n')))
}

/** By id, `<#id>` or name, with or without the leading "#". */
export function matchingChannels(channels: readonly Channel[], wanted: string): Channel[] {
  const key = /^<#([A-Z0-9]+)/.exec(wanted)?.[1] ?? wanted.replace(/^#/, '')
  const byId = channels.filter((channel) => channel.id === key)
  return byId.length > 0 ? byId : channels.filter((channel) => channel.name.toLowerCase() === key.toLowerCase())
}
