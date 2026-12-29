/**
 * The columns of a board: the eight fixed places a card can stand, each with
 * the name a board gives it, its order, and whether the board shows it as a
 * column or only as a link. Cards keep the fixed ids, so syncs and alerts do
 * not care how a board reads.
 */

import type { Pool } from 'pg'
import type { Lane } from './store.js'

export type Column = { readonly lane: Lane; readonly name: string; readonly shown: boolean }

export const DEFAULT_COLUMNS: readonly Column[] = [
  { lane: 'needs_you', name: 'Needs you', shown: true },
  { lane: 'working', name: 'Working', shown: true },
  { lane: 'ci', name: 'Waiting for CI', shown: true },
  { lane: 'waiting', name: 'Waiting', shown: true },
  { lane: 'ready', name: 'Ready for you', shown: true },
  { lane: 'todo', name: 'To do', shown: false },
  { lane: 'done', name: 'Done', shown: false },
  { lane: 'handed_back', name: 'Handed back', shown: false },
]
/** These wait on the owner, so they are never hidden and never cut off. */
export const ON_OWNER: readonly Lane[] = ['needs_you', 'ready']
export const COLUMN_NAME_MAX = 30

/** A stored layout as all eight columns: what it leaves out keeps the default name and comes last. */
export function arranged(stored: readonly Column[]): Column[] {
  const known = stored.filter((one) => DEFAULT_COLUMNS.some((column) => column.lane === one.lane))
  return [...known, ...DEFAULT_COLUMNS.filter((column) => !known.some((one) => one.lane === column.lane))].map((one) =>
    ON_OWNER.includes(one.lane) ? { ...one, shown: true } : one,
  )
}

/** Each board's layout as stored, by the board's name; `arranged` makes it all eight columns. */
export async function readColumns(pool: Pool, workspaceId: string): Promise<Map<string, Column[]>> {
  const { rows } = await pool.query<{ name: string; columns: Column[] }>('SELECT name, columns FROM task_boards WHERE workspace_id = $1 ORDER BY name', [workspaceId])
  return new Map(rows.map((row) => [row.name, row.columns]))
}

/** `stale`: the board's columns changed since `seen` was read, so nothing is written. */
export async function saveColumns(pool: Pool, workspaceId: string, board: string, columns: readonly Column[], seen: readonly Column[]): Promise<'saved' | 'stale'> {
  const { rowCount } = await pool.query(
    'UPDATE task_boards SET columns = $3::jsonb WHERE workspace_id = $1 AND name = $2 AND columns = $4::jsonb',
    [workspaceId, board, JSON.stringify(columns), JSON.stringify(seen)],
  )
  return rowCount === 1 ? 'saved' : 'stale'
}
