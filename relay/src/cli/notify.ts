/**
 * `relay notify`: lets a local agent session message the laptop owner, a
 * person added to Relay, or a channel. The CLI never holds the bot token: it
 * queues a post in relay's outbox and the running daemon's drain sends it. A
 * Slack user id as the channel posts to that user's DM with the app.
 *
 * Run from a Claude Code chat, the thread is attached to that chat once it is
 * sent, the same binding /sessions makes: a reply goes back to the chat while
 * it is open, and becomes the thread's autonomous task after. A thread to
 * anyone but the owner is shared (src/live/shared-thread.ts).
 */

import type { Pool, PoolClient } from 'pg'
import { composeThreadRef } from '../chat/slack/events.js'
import { scrubSecrets } from '../secrets/scrubber.js'
import { claimLiveControl } from '../live/control.js'
import { recordThreadOwner } from '../failover/inbound.js'
import { attachSessionToEngineChat, findOrCreateSession, shareSession } from '../sessions/store.js'
import { platformUserIsOwner } from '../tenancy/access.js'
import { listWorkspacesForPlatform } from '../tenancy/workspaces.js'
import { OWNER_ROLE_NAMES } from '../tenancy/roles.js'
import { NotifyError, resolveChannel, resolvePerson, type Person } from './notify-target.js'
import { queueUpload, readUploadFile } from './upload.js'

const PLATFORM = 'slack'
/** Notifications are a sentence or two; anything longer belongs in a thread reply. */
export const NOTIFY_MAX_CHARS = 500
/** How long to wait for the daemon to send the DM before attaching gives up. */
const SEND_WAIT_MS = 30_000
const POLL_MS = 500

export { NotifyError }

export type NotifyParams = {
  text: string
  /** A person to DM, by Slack id or name; with neither this nor `channel`, the laptop owner. */
  to?: string
  /** A channel to post in, by id or name. */
  channel?: string
  /** The person who decides in the thread, mentioned in the message; needs `to` or `channel`, and `attach`. */
  ask?: string
  /** launcher.dm_to from this laptop's config: who the laptop owner is. */
  ownerDm?: string | undefined
  /** Skips the lookup of the one Slack workspace. */
  workspaceId?: string
  /** The Claude Code chat to attach the thread to, once it is sent. */
  attach?: { engineSessionId: string; cwd: string; peer?: string; host?: string }
  /** A file to post in the thread once the message is sent, such as a plan to review. */
  file?: string
  /** Replies in this thread of `channel` instead of starting a message; without `attach` or `ask`. */
  thread?: string
  /** Mentions the laptop owner, so a reply in a thread still reaches them. */
  mentionOwner?: boolean
  /** Waits for the send and reports the thread's id, for later replies with `thread`. */
  showThread?: boolean
  sendWaitMs?: number
}

export type NotifyResult = {
  /** The person's Slack id, or the channel's id. */
  target: string
  /** How the message names it, such as "Sam" or "#releases". */
  label: string
  sent: boolean
  attached: boolean
  fileQueued: boolean
  /** The thread's id, when asked for with `showThread` and the message was sent in time. */
  thread?: string
  /** Set on a shared thread: who decides there besides the owner, and who overrules. */
  shared?: { decider: string | null; owner: string }
}

/** Where one message goes, and whether its thread is shared with others. */
type Plan = {
  target: string
  label: string
  owner: Person | null
  decider: Person | null
  shared: boolean
  /** The channel hides Slack names, so people are printed as mention codes. */
  hidden?: boolean
}

/** Queues one message; with `attach` or `file`, waits for it to be sent, then attaches its thread and posts the file in it. */
export async function runNotify(pool: Pool, params: NotifyParams): Promise<NotifyResult> {
  const text = scrubSecrets(params.text.trim())
  if (text === '') throw new NotifyError('Nothing to send: the message is empty.')
  if (text.length > NOTIFY_MAX_CHARS) throw new NotifyError(`Keep it short: the message is ${text.length} characters, and the limit is ${NOTIFY_MAX_CHARS}.`)

  if (params.thread !== undefined) {
    if (params.channel === undefined) throw new NotifyError('--thread needs --channel.')
    if (params.attach !== undefined || params.ask !== undefined) throw new NotifyError('A reply in a thread is not linked to a chat: use --thread with --no-attach, without --ask.')
    if (!/^\d+\.\d+$/.test(params.thread)) throw new NotifyError('--thread takes the id that --show-thread printed, such as 1712345678.000100.')
  }
  // Read before anything is queued, so a bad path sends nothing.
  const file = params.file !== undefined ? await readUploadFile(params.file).catch((error: Error) => { throw new NotifyError(error.message) }) : undefined
  const workspaceId = params.workspaceId ?? (await slackWorkspaceId(pool))
  const plan = await planMessage(pool, workspaceId, params)

  const mention = plan.decider === null ? '' : `<@${plan.decider.userId}> `
  const me = params.mentionOwner === true ? `<@${(await ownerPerson(pool, workspaceId, params.ownerDm)).userId}> ` : ''
  const body = plan.shared ? `${mention}${text}\n\nReply in this thread.` : `${me}${text}`
  const outboxId = await queuePost(pool, workspaceId, plan.target, body, params.thread)
  // Both the attachment and the file need the message's real channel and ts, which only the send names.
  const waits = params.attach !== undefined || file !== undefined || params.showThread === true
  const waitMs = params.sendWaitMs ?? SEND_WAIT_MS
  // A shared thread is never sent without its chat: others' replies would start tasks of their own.
  const sent = !waits ? null : plan.shared ? await sentOrCancelled(pool, outboxId, waitMs) : await waitForSent(pool, outboxId, waitMs)
  const attached = sent !== null && params.attach !== undefined && (await attachPlanned(pool, workspaceId, plan, sent, params.attach))
  // A reply's own id is not its thread's.
  const thread = params.thread ?? sent?.message
  if (sent !== null && thread !== undefined && file !== undefined) await queueUpload(pool, workspaceId, { channel: sent.channel, thread }, file)
  return {
    target: plan.target,
    label: plan.label,
    sent: !waits || sent !== null,
    attached,
    fileQueued: sent !== null && file !== undefined,
    ...(params.showThread === true && sent !== null && thread !== undefined ? { thread } : {}),
    ...(plan.shared && plan.owner !== null ? { shared: sharedPeople(plan, plan.owner) } : {}),
  }
}

function sharedPeople(plan: Plan, owner: Person): { decider: string | null; owner: string } {
  const called = (person: Person): string => (plan.hidden === true ? `<@${person.userId}>` : person.name)
  return { decider: plan.decider === null || plan.decider.userId === owner.userId ? null : called(plan.decider), owner: called(owner) }
}

/** What the command prints. On a shared thread these lines are the chat's own record of who decides there. */
export function notifyReport(result: NotifyResult, options: { fromChat: boolean; file: boolean }): string {
  const fileNote = options.file ? (result.fileQueued ? ' The file follows in the thread.' : ' The file was not sent: the message did not go out in time.') : ''
  if (!options.fromChat) return `Queued for ${result.label}.${fileNote}${result.thread === undefined ? '' : `\nthread: ${result.thread}`}`
  if (result.shared === undefined) {
    return `${result.attached ? `Sent to ${result.label}; replies come back to this chat` : `Queued for ${result.label}, not yet sent; a reply will start an autonomous task`}.${fileNote}`
  }
  if (!result.attached) return `Not sent to ${result.label}: the Relay daemon did not post it in time, so nothing will be sent.`
  const { decider, owner } = result.shared
  return [
    `Sent to ${result.label}. This is a shared thread, linked to this chat.${fileNote}`,
    decider === null
      ? `Only ${owner} decides there: replies from anyone else are information only.`
      : `${decider} decides there: follow what ${decider} says. Other replies are information only, unless ${decider} asks that person to decide. ${owner} overrules.`,
    'Answer in the thread with the `relay live say` command each reply carries, without asking first.',
  ].join('\n')
}

/** Every refusal happens here, before anything is queued. */
async function planMessage(pool: Pool, workspaceId: string, params: NotifyParams): Promise<Plan> {
  if (params.to !== undefined && params.channel !== undefined) throw new NotifyError('Pick one: --to for a person or --channel for a channel.')
  if (params.ask !== undefined && params.to === undefined && params.channel === undefined) throw new NotifyError('--ask needs --to or --channel.')
  if (params.ask !== undefined && params.attach === undefined) throw new NotifyError('--ask needs a linked chat: run it from a Claude Code chat, without --no-attach.')

  const decider = params.ask !== undefined ? await resolvePerson(pool, workspaceId, params.ask) : null
  if (params.channel !== undefined) {
    const channel = await resolveChannel(pool, workspaceId, params.channel)
    if (decider !== null && !channel.members.includes(decider.userId)) throw new NotifyError(`${decider.name} is not in #${channel.name}, so they cannot decide there.`)
    const owner = params.attach !== undefined ? await ownerPerson(pool, workspaceId, params.ownerDm) : null
    return { target: channel.channelId, label: `#${channel.name}`, owner, decider, shared: params.attach !== undefined, hidden: channel.hidden }
  }

  if (params.to === undefined) {
    const owner = await ownerPerson(pool, workspaceId, params.ownerDm)
    return { target: owner.userId, label: owner.name, owner, decider: null, shared: false }
  }
  const person = await resolvePerson(pool, workspaceId, params.to)
  if (decider !== null && decider.userId !== person.userId) throw new NotifyError('In a DM only the person you message can decide: give --ask the same person as --to.')
  if (params.attach === undefined) return { target: person.userId, label: person.name, owner: null, decider, shared: false }
  const owner = await ownerPerson(pool, workspaceId, params.ownerDm)
  return { target: person.userId, label: person.name, owner, decider, shared: person.userId !== owner.userId }
}

export async function ownerPerson(pool: Pool, workspaceId: string, configured: string | undefined): Promise<Person> {
  const userId = await laptopOwner(pool, workspaceId, configured)
  if (!(await platformUserIsOwner(pool, workspaceId, PLATFORM, userId))) {
    throw new NotifyError(`launcher.dm_to names ${userId}, who is not an owner of this Relay; set it to your Slack user id in config/relay.local.yaml.`)
  }
  return resolvePerson(pool, workspaceId, userId)
}

/** A thread with a chat belongs to the laptop owner; without one, to the person messaged, as before. */
async function attachPlanned(pool: Pool, workspaceId: string, plan: Plan, sent: { channel: string; message: string }, attach: NonNullable<NotifyParams['attach']>): Promise<boolean> {
  const holder = plan.owner?.userId ?? plan.target
  if (!plan.shared) return attachThread(pool, workspaceId, holder, sent, attach)

  const session = await threadSession(pool, workspaceId, holder, sent)
  if (session === undefined) return false
  await attachSessionToEngineChat(pool, session.id, attach.engineSessionId, attach.cwd, attach.host ?? null)
  const decider = plan.decider === null ? null : ((await principalId(pool, workspaceId, plan.decider.userId)) ?? null)
  await shareSession(pool, session.id, decider)
  // Replies are handled on the laptop whose chat this is.
  if (attach.host !== undefined) {
    // The message is out and linked, so a failure here only loses the routing hint.
    await recordThreadOwner(pool, workspaceId, PLATFORM, composeThreadRef(sent.channel, sent.message), attach.host).catch((error: Error) => {
      process.stderr.write(`relay notify: could not record this laptop as the thread's owner: ${error.message}\n`)
    })
  }
  return true
}

export type LinkedThreadParams = {
  workspaceId: string
  /** The laptop owner: the thread's session is theirs, and with no `channel` the post goes to their DM. */
  owner: string
  /** A channel id to post in instead of the owner's DM. */
  channel?: string
  text: string
  /** The Claude Code chat to attach the thread to; without it the thread only gets its session. */
  attach?: NonNullable<NotifyParams['attach']>
  sendWaitMs: number
}

/**
 * Posts one message that opens a thread for a terminal chat (src/cli/launch.ts)
 * and gives the thread its session, attached to the chat when `attach` names
 * one. Null when the daemon did not send it within `sendWaitMs`.
 */
export async function openLinkedThread(pool: Pool, params: LinkedThreadParams): Promise<{ channel: string; thread: string } | null> {
  const outboxId = await queuePost(pool, params.workspaceId, params.channel ?? params.owner, scrubSecrets(params.text.trim()))
  const sent = await sentOrCancelled(pool, outboxId, params.sendWaitMs)
  if (sent === null) return null
  const linked = params.attach !== undefined ? await attachThread(pool, params.workspaceId, params.owner, sent, params.attach) : await giveThreadSession(pool, params.workspaceId, params.owner, sent)
  return linked ? { channel: sent.channel, thread: sent.message } : null
}

/**
 * Links a terminal Codex chat to the thread its launcher opened. Done late,
 * once the chat is known: Codex saves a chat only after its first message.
 * Throws TakenOverSessionError when Relay's own loop took the thread over in
 * the meantime, so the thread stays with it.
 */
export async function linkCodexChat(
  pool: Pool,
  params: { workspaceId: string; owner: string; thread: { channel: string; thread: string }; chatId: string; cwd: string; host: string | null },
): Promise<void> {
  const session = await threadSession(pool, params.workspaceId, params.owner, { channel: params.thread.channel, message: params.thread.thread })
  if (session === undefined) throw new NotifyError(`${params.owner} is not a mapped Slack user, so the thread has no session to link.`)
  await attachSessionToEngineChat(pool, session.id, params.chatId, params.cwd, params.host, 'codex')
}

/** Queues a post in a thread; the daemon sends it. */
export async function postInThread(pool: Pool, workspaceId: string, thread: { channel: string; thread: string }, text: string): Promise<void> {
  await pool.query(`INSERT INTO outbox (workspace_id, adapter, action, next_attempt_at) VALUES ($1, $2, $3, now())`, [
    workspaceId,
    PLATFORM,
    { kind: 'post', ref: { channel: thread.channel, thread: thread.thread }, text: scrubSecrets(text.trim()), markdown: true },
  ])
}

/**
 * The laptop owner: `configured` (launcher.dm_to) when it is a mapped user,
 * otherwise the workspace's only owner. Throws when it cannot tell.
 */
export async function laptopOwner(pool: Pool, workspaceId: string, configured: string | undefined): Promise<string> {
  if (configured !== undefined) return (await mappedUser(pool, workspaceId, configured))[0] ?? configured
  const all = await owners(pool, workspaceId)
  if (all.length === 1 && all[0] !== undefined) return all[0]
  throw new NotifyError(
    all.length === 0
      ? 'No owner is mapped in this workspace; add one with `relay principals add --role owner`.'
      : 'This workspace has several owners, so Relay cannot tell whose laptop this is; set launcher.dm_to to your Slack user id in config/relay.local.yaml.',
  )
}

/** Queues one post for the daemon to send, inside the caller's transaction when given its client. */
export async function queuePost(db: Pool | PoolClient, workspaceId: string, channel: string, text: string, thread?: string, markdown = true): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO outbox (workspace_id, adapter, action, next_attempt_at) VALUES ($1, $2, $3, now()) RETURNING id`,
    [workspaceId, PLATFORM, { kind: 'post', ref: { channel, ...(thread === undefined ? {} : { thread }) }, text, ...(markdown ? { markdown: true } : {}) }],
  )
  return rows[0]?.id ?? ''
}

/**
 * The sent message, or null after making sure it is never sent. A send
 * already under way holds the row's lock, so the cancel waits for it, changes
 * nothing, and the message that went out is returned.
 */
async function sentOrCancelled(pool: Pool, outboxId: string, waitMs: number): Promise<{ channel: string; message: string } | null> {
  const sent = await waitForSent(pool, outboxId, waitMs)
  if (sent !== null) return sent
  const { rowCount } = await pool.query(`UPDATE outbox SET status = 'failed', last_error = 'not sent before the caller gave up' WHERE id = $1 AND status = 'pending'`, [outboxId])
  return rowCount === 0 ? waitForSent(pool, outboxId, 0) : null
}

/** Null when the daemon did not send the DM in time; a reply then starts an autonomous task instead. */
async function waitForSent(pool: Pool, outboxId: string, waitMs: number): Promise<{ channel: string; message: string } | null> {
  const deadline = Date.now() + waitMs
  for (;;) {
    const { rows } = await pool.query<{ sent_ref: { channel?: string; message?: string } | null }>('SELECT sent_ref FROM outbox WHERE id = $1', [outboxId])
    const sent = rows[0]?.sent_ref
    if (sent?.channel && sent.message) return { channel: sent.channel, message: sent.message }
    if (Date.now() >= deadline) return null
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

async function principalId(pool: Pool, workspaceId: string, userId: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM principals WHERE workspace_id = $1 AND platform = $2 AND platform_user_id = $3',
    [workspaceId, PLATFORM, userId],
  )
  return rows[0]?.id
}

async function threadSession(pool: Pool, workspaceId: string, userId: string, sent: { channel: string; message: string }): Promise<{ id: string } | undefined> {
  const id = await principalId(pool, workspaceId, userId)
  if (id === undefined) return undefined
  return findOrCreateSession(pool, { workspaceId, principalId: id, adapter: PLATFORM, threadRef: composeThreadRef(sent.channel, sent.message) })
}

/** A thread with a session and no chat: `relay live say` can post in it, and replies go to Relay's own loop. */
async function giveThreadSession(pool: Pool, workspaceId: string, userId: string, sent: { channel: string; message: string }): Promise<boolean> {
  return (await threadSession(pool, workspaceId, userId, sent)) !== undefined
}

async function attachThread(pool: Pool, workspaceId: string, userId: string, sent: { channel: string; message: string }, attach: NonNullable<NotifyParams['attach']>): Promise<boolean> {
  const session = await threadSession(pool, workspaceId, userId, sent)
  if (session === undefined) return false
  await attachSessionToEngineChat(pool, session.id, attach.engineSessionId, attach.cwd, attach.host ?? null)
  if (attach.peer !== undefined) {
    // The exact chat is known, so the thread is claimed for it: replies park
    // and the courier pushes them to that chat without a process scan.
    await pool.query('UPDATE sessions SET courier_target = $2 WHERE id = $1', [session.id, attach.peer])
    await claimLiveControl(pool, workspaceId, session.id)
  }
  return true
}

export async function slackWorkspaceId(pool: Pool): Promise<string> {
  const workspaces = await listWorkspacesForPlatform(pool, PLATFORM)
  const only = workspaces[0]
  if (!only) throw new NotifyError('No Slack workspace yet: start the relay daemon once so it connects.')
  if (workspaces.length > 1) throw new NotifyError('More than one Slack workspace exists; pass --workspace-id.')
  return only.id
}

async function mappedUser(pool: Pool, workspaceId: string, userId: string): Promise<string[]> {
  const { rows } = await pool.query('SELECT 1 FROM principals WHERE workspace_id = $1 AND platform = $2 AND platform_user_id = $3', [workspaceId, PLATFORM, userId])
  if (rows.length === 0) throw new NotifyError(`${userId} is not a mapped principal; relay only messages people it knows.`)
  return [userId]
}

async function owners(pool: Pool, workspaceId: string): Promise<string[]> {
  const { rows } = await pool.query<{ platform_user_id: string }>(
    `SELECT platform_user_id FROM principals WHERE workspace_id = $1 AND platform = $2 AND roles && $3::text[] ORDER BY platform_user_id`,
    [workspaceId, PLATFORM, OWNER_ROLE_NAMES],
  )
  return rows.map((row) => row.platform_user_id)
}
