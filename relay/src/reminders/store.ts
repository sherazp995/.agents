/**
 * The Slack channels whose reminders Relay takes, each with the owner they run
 * as, kept per workspace in `workspaces.settings.reminders` so every laptop on
 * the database uses one list. `slack.reminders` in a config file only fills it
 * the first time. A missing key means never filled; an empty array means none.
 * A reminder runs as its owner, so only `relay channel reminder` and that
 * first import write here.
 */

import type { Pool } from 'pg'
import type { ReminderChannels } from '../chat/slack/reminder.js'
import type { createLogger } from '../obs/logger.js'

export type ReminderChannel = { readonly channel: string; readonly act_as: string; readonly temp_files?: boolean | undefined }

type Db = Pick<Pool, 'query'>

async function stored(db: Db, workspaceId: string, lock = ''): Promise<readonly ReminderChannel[] | undefined> {
  const { rows } = await db.query<{ reminders: ReminderChannel[] | null }>(`SELECT settings -> 'reminders' AS reminders FROM workspaces WHERE id = $1 ${lock}`, [workspaceId])
  return rows[0]?.reminders ?? undefined
}

export async function loadReminders(db: Db, workspaceId: string): Promise<readonly ReminderChannel[]> {
  return (await stored(db, workspaceId)) ?? []
}

/** Fills a never-filled list from a config file's entries; true when it did. No entries fill nothing, so another laptop still can. */
export async function importReminders(db: Db, workspaceId: string, entries: readonly ReminderChannel[]): Promise<boolean> {
  if (entries.length === 0) return false
  const { rowCount } = await db.query(
    "UPDATE workspaces SET settings = jsonb_set(settings, '{reminders}', $2::jsonb) WHERE id = $1 AND NOT settings ? 'reminders'",
    [workspaceId, JSON.stringify(entries)],
  )
  return (rowCount ?? 0) > 0
}

const ALL_CHANNELS = "SELECT DISTINCT entry ->> 'channel' AS channel FROM workspaces, jsonb_array_elements(COALESCE(settings -> 'reminders', '[]')) AS entry ORDER BY 1"

/**
 * Rewrites the list under a row lock, so edits made at once all survive, and
 * republishes it on every laptop's failover row: a running daemon publishes only
 * at start, so without this a new channel's reminder would not be steered.
 */
async function edit(pool: Pool, workspaceId: string, change: (list: readonly ReminderChannel[]) => readonly ReminderChannel[]): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const next = change((await stored(client, workspaceId, 'FOR UPDATE')) ?? [])
    await client.query("UPDATE workspaces SET settings = jsonb_set(settings, '{reminders}', $2::jsonb) WHERE id = $1", [workspaceId, JSON.stringify(next)])
    await client.query(`UPDATE failover_hosts SET reminder_channels = ARRAY(${ALL_CHANNELS})`)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export async function setReminder(pool: Pool, workspaceId: string, entry: ReminderChannel): Promise<void> {
  await edit(pool, workspaceId, (list) => [...list.filter((kept) => kept.channel !== entry.channel), entry])
}

export async function removeReminder(pool: Pool, workspaceId: string, channel: string): Promise<void> {
  await edit(pool, workspaceId, (list) => list.filter((kept) => kept.channel !== channel))
}

/** Every saved reminder channel, for the steering between laptops, which is not per workspace. */
export async function allReminderChannels(db: Db): Promise<string[]> {
  const { rows } = await db.query<{ channel: string }>(ALL_CHANNELS)
  return rows.map((row) => row.channel)
}

/**
 * What the running daemon asks, read at the moment of use so a change applies
 * without a restart. A list that cannot be read grants nothing.
 */
export function reminderAccess(db: Db, workspaceId: string, log: Pick<ReturnType<typeof createLogger>, 'warn'>) {
  const read = async (): Promise<readonly ReminderChannel[]> => {
    try {
      return await loadReminders(db, workspaceId)
    } catch (error) {
      log.warn({ err: error }, 'could not read the saved reminder channels; refusing the reminder or temp file write')
      return []
    }
  }
  return {
    channels: async (): Promise<ReminderChannels> => new Map((await read()).map((entry) => [entry.channel, entry.act_as])),
    allowsTempFiles: async (channel: string): Promise<boolean> => (await read()).some((entry) => entry.channel === channel && entry.temp_files === true),
    /** At daemon start: fills the list once, and says so when the config file no longer matches it. */
    async importFrom(entries: readonly ReminderChannel[]): Promise<void> {
      if (await importReminders(db, workspaceId, entries)) return
      const saved = await loadReminders(db, workspaceId)
      // No entries in the file is the normal state, not a difference.
      const differs = entries.length > 0 && (entries.length !== saved.length || entries.some((entry) => !saved.some((kept) => kept.channel === entry.channel && kept.act_as === entry.act_as && !!kept.temp_files === !!entry.temp_files)))
      if (differs) log.warn({}, 'slack.reminders in the config differs from the saved list, which is used; change it with: relay channel reminder')
    },
  }
}
