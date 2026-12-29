/**
 * Alerts for a task board: one message when cards newly need the owner, in one
 * thread a day for each board. It is queued with the card change, and the
 * thread is read from that day's first queued message, so nothing waits on Slack.
 */

import type { Pool } from 'pg'
import { NOTIFY_MAX_CHARS, ownerPerson, queuePost } from '../cli/notify.js'
import { resolveChannel } from '../cli/notify-target.js'
import type { Card, OnWaiting } from './store.js'

/** The channel to post in, by id or name, and launcher.dm_to, which says whom to mention. */
export type Alert = { readonly channel: string; readonly ownerDm: string | undefined }

/** On one line, with no Slack control sequence, so a ticket's text can mention nobody and disguise no link. */
function plain(text: string, max = Number.POSITIVE_INFINITY): string {
  const flat = text.replace(/[\s\p{Cc}]+/gu, ' ').trim().replaceAll('<', '‹').replaceAll('>', '›')
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function alertText(owner: string, board: string, cards: readonly Card[]): string {
  const count = cards.length === 1 ? '1 card needs you' : `${cards.length} cards need you`
  let text = `<@${owner}> Board ${board}: ${count}`
  for (const [at, card] of cards.entries()) {
    const after = cards.length - at - 1
    const room = NOTIFY_MAX_CHARS - text.length - (after === 0 ? 0 : `\nand ${after} more`.length)
    const short = `\n• ${plain(card.label || card.key, 40)} ${plain(card.title, 80)}`
    const full = card.link === null ? short : `${short} ${plain(card.link)}`
    // A cut link leads nowhere, so a line too long with its link goes without it.
    const line = [full, short].find((one) => one.length <= room)
    if (line === undefined) return `${text}\nand ${cards.length - at} more`
    text += line
  }
  return text
}

const localDay = (now: Date): string => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

/** Finds the channel and the owner before anything is stored, so a wrong name stores nothing. */
export async function planAlert(pool: Pool, workspaceId: string, board: string, alert: Alert, now: Date): Promise<OnWaiting> {
  const { channelId } = await resolveChannel(pool, workspaceId, alert.channel)
  const { userId } = await ownerPerson(pool, workspaceId, alert.ownerDm)
  return async (client, cards) => {
    const where = [workspaceId, board]
    const today = [localDay(now), channelId]
    const found = await client.query<{ alert_post: string | null; today: boolean | null }>(
      'SELECT alert_post, alert_day = $3::date AND alert_channel = $4 AS today FROM task_boards WHERE workspace_id = $1 AND name = $2 FOR UPDATE',
      [...where, ...today],
    )
    const opener = found.rows[0]?.today === true ? found.rows[0].alert_post : null
    const { rows } = opener === null
      ? { rows: [] }
      : await client.query<{ sent_ref: { message?: string } | null }>("SELECT sent_ref FROM outbox WHERE id = $1 AND status <> 'failed'", [opener])
    const post = await queuePost(client, workspaceId, channelId, alertText(userId, board, cards), rows[0]?.sent_ref?.message, false)
    // The day's first message opens its thread; one that failed or is gone is replaced.
    if (rows.length === 0) await client.query('UPDATE task_boards SET alert_day = $3, alert_channel = $4, alert_post = $5 WHERE workspace_id = $1 AND name = $2', [...where, ...today, post])
  }
}
