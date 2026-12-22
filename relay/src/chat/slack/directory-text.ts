/**
 * How Slack ids are written for a chat, and what a chat's text may ping.
 * Names come from Slack users and channel settings, so they are untrusted:
 * they are cleaned here and only ever shown inside untrusted-data blocks.
 */

import { renderForModel, wrapUntrusted } from '../../agent/untrusted.js'

export type Channel = { readonly id: string; readonly name: string; readonly purpose: string; readonly isPrivate: boolean; readonly members: readonly string[] }

export type Names = {
  /** Relay's own user id, once a sync has saved it. */
  readonly self?: string
  readonly people: ReadonlyMap<string, { readonly name: string; readonly isBot: boolean }>
  readonly channels: ReadonlyMap<string, Channel>
  /** Relay principal id to Slack user id. */
  readonly principals: ReadonlyMap<string, string>
  /** Channels whose chats see no names, by channel id. */
  readonly hidden?: ReadonlyMap<string, HiddenChannel>
}

/** `userId` is the person the chat works for there, called `callThem` when that is set. */
export type HiddenChannel = { readonly userId?: string; readonly callThem?: string }

/** The names as a chat in this channel may see them: unchanged unless the channel hides names. */
export function inChannel(names: Names, channelId: string | undefined): Names
export function inChannel(names: Names | undefined, channelId: string | undefined): Names | undefined
export function inChannel(names: Names | undefined, channelId: string | undefined): Names | undefined {
  const rule = channelId === undefined ? undefined : names?.hidden?.get(channelId)
  if (names === undefined || rule === undefined) return names
  const people = new Map([...names.people].map(([id, person]) => [id, id === names.self || person.isBot ? person : { name: 'teammate', isBot: false }]))
  if (rule.userId !== undefined && rule.callThem !== undefined) people.set(rule.userId, { name: rule.callThem, isBot: false })
  return { ...names, people }
}

const MAX_NAME = 80
const MAX_MEMBERS = 50

/** A name can never form a mention or a new line. */
export function cleanName(name: string): string {
  return name.replace(/[<>@|\s]+/g, ' ').trim().slice(0, MAX_NAME)
}

/** "@Ali <@U2>": the name to read, then the code that mentions them. */
export function personLabel(names: Names, userId: string): string {
  const person = names.people.get(userId)
  if (person === undefined) return `<@${userId}>`
  const note = userId === names.self ? ' (you)' : person.isBot ? ' (bot)' : ''
  return `@${cleanName(person.name)}${note} <@${userId}>`
}

export function channelLabel(names: Names, channelId: string, fallback?: string): string {
  const name = names.channels.get(channelId)?.name ?? fallback
  return name === undefined || name === '' ? `<#${channelId}>` : `#${cleanName(name)} <#${channelId}>`
}

/** Who a pending message is from; the principal id when their Slack name is unknown. */
export function senderLabel(names: Names | undefined, principalId: string): string {
  const userId = names?.principals.get(principalId)
  return names === undefined || userId === undefined || !names.people.has(userId) ? principalId : personLabel(names, userId)
}

/** Every user and channel mention in a Slack message, written with its name. */
export function withNames(text: string, names: Names | undefined): string {
  if (names === undefined) return text
  return text
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => personLabel(names, id))
    .replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, label: string | undefined) => channelLabel(names, id, label))
}

/**
 * For a chat that gets a message as plain text (an open terminal chat): who
 * the sender and the codes are, inside an untrusted-data block, so a Slack
 * name never reads as part of the message. Null when nothing is known.
 */
export function nameLegend(text: string, names: Names | undefined, senderPrincipalId?: string): string | null {
  if (names === undefined) return null
  const lines: string[] = []
  const sender = senderPrincipalId === undefined ? undefined : senderLabel(names, senderPrincipalId)
  if (sender !== undefined && sender !== senderPrincipalId) lines.push(`sent by ${sender}`)
  const codes = [...new Set(text.match(/<[@#][A-Z0-9]+(?:\|[^>]*)?>/g) ?? [])]
  const known = codes.map((code) => withNames(code, names)).filter((label, index) => label !== codes[index])
  if (known.length > 0) lines.push(`mentions ${known.join(', ')}`)
  return lines.length === 0 ? null : `Slack names: ${renderForModel(wrapUntrusted(lines.join('; ')))}`
}

/** A thread message as an open terminal chat gets it: as sent, with the names it refers to listed after it. */
export function withNameLegend(text: string, names: Names | undefined, senderPrincipalId?: string): string {
  const legend = nameLegend(text, names, senderPrincipalId)
  return legend === null ? text : `${text}\n\n${legend}`
}

/** What any chat answering a channel that hides names is told; null for every other channel. */
export function hiddenNote(names: Names | undefined, channelId: string | undefined): string | null {
  const rule = channelId === undefined ? undefined : names?.hidden?.get(channelId)
  if (rule === undefined) return null
  const code = rule.userId === undefined ? '' : ` (<@${rule.userId}>)`
  const called = rule.callThem === undefined ? undefined : cleanName(rule.callThem)
  const mine = called === undefined ? '' : ` You work for ${called}${code}: call that person ${called}, and write and sign the work under that name only.`
  return `Nobody's Slack name is shown in this channel.${mine} Never use any other name for a person here, even one you have seen elsewhere.`
}

/** What a chat is told about itself and the channel it is answering in. */
export function slackContext(all: Names | undefined, channelId: string | undefined, senderPrincipalId?: string): string | null {
  const names = inChannel(all, channelId)
  const lines: string[] = []
  if (names?.self !== undefined) {
    lines.push(
      `In this Slack workspace you are Relay and your user id is ${names.self}: a message containing <@${names.self}> is addressed to you.`,
      'To mention a person write <@USER_ID>, and a channel <#CHANNEL_ID>, exactly in that form; a typed "@name" notifies nobody. Mention someone when you need them to see or answer something. `relay live who` lists your channels and their members.',
    )
  }
  // A DM has no member list to save, so say what it is, saved names or not: asked about "this channel", a chat must not pick one.
  if (channelId?.startsWith('D')) {
    const sender = senderPrincipalId === undefined ? undefined : senderLabel(names, senderPrincipalId)
    const who = sender === undefined || sender === senderPrincipalId ? '' : `\nThe person in it: ${renderForModel(wrapUntrusted(sender))}`
    lines.push(`This conversation is a direct message, not a channel: only you and the person writing to you are in it.${who}`)
  }
  const channel = channelId === undefined ? undefined : names?.channels.get(channelId)
  if (names !== undefined && channel !== undefined) {
    const shown = channel.members.slice(0, MAX_MEMBERS).map((id) => personLabel(names, id))
    const more = channel.members.length > shown.length ? ` and ${channel.members.length - shown.length} more` : ''
    lines.push(`This conversation is in the channel below, with these members:\n${renderForModel(wrapUntrusted(`${channelLabel(names, channel.id)}: ${shown.join(', ')}${more}`))}`)
  }
  const note = hiddenNote(all, channelId)
  if (note !== null) lines.push(note)
  return lines.length === 0 ? null : lines.join('\n')
}

/** `<!channel>`, `<!here>`, `<!everyone>` and user groups become plain words that ping nobody. */
export function withoutBroadcasts(text: string): string {
  return text
    .replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/g, '$1')
    .replace(/<!subteam\^[A-Z0-9]+(?:\|@?([^>]*))?>/g, (_, label: string | undefined) => label ?? 'group')
}

/** withoutBroadcasts on every string in a value, for Block Kit blocks. */
export function withoutBroadcastsDeep<T>(value: T): T {
  if (typeof value === 'string') return withoutBroadcasts(value) as T
  if (Array.isArray(value)) return value.map((item) => withoutBroadcastsDeep(item as unknown)) as T
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutBroadcastsDeep(item as unknown)])) as T
}
