/**
 * Finding cards, finished ones included: one card by its number, a former
 * number or its name, and the search page's filtered pages. Everything is
 * filtered in the database, so the number of kept cards does not matter.
 */

import type { Pool } from 'pg'
import { CARD_COLUMNS, CARD_TABLES, SHOWN_LANE, storedCard, type CardRow, type Lane, type StoredCard } from './store.js'

export const PAGE_SIZE = 50

/** A card with where it is and when it last changed. */
export type FoundCard = StoredCard & { readonly board: string; readonly changedAt: Date }

export type Search = {
  /** Every word must be in the title, number, shown name or a fact. */
  readonly words?: string | undefined
  readonly board?: string | undefined
  readonly source?: string | undefined
  readonly lane?: Lane | undefined
  /** Changed at or after `from`, and before `until`. */
  readonly from?: Date | undefined
  readonly until?: Date | undefined
  /** 1 is the newest. */
  readonly page: number
}

const found = (row: CardRow): FoundCard => ({ ...storedCard(row), board: row.board, changedAt: row.changed_at })

async function query(pool: Pool, where: readonly string[], values: readonly unknown[], tail: string): Promise<FoundCard[]> {
  const { rows } = await pool.query<CardRow>(`SELECT ${CARD_COLUMNS} FROM ${CARD_TABLES} WHERE ${where.join(' AND ')} ${tail}`, [...values])
  return rows.map(found)
}

/** `%`, `_` and `\` are letters here, not wildcards. */
const containing = (word: string): string => `%${word.replace(/[\\%_]/g, '\\$&')}%`

export async function searchCards(pool: Pool, workspaceId: string, search: Search): Promise<{ total: number; cards: FoundCard[] }> {
  const values: unknown[] = [workspaceId]
  const where = ['card.workspace_id = $1']
  const holds = (value: unknown, condition: (at: string) => string): void => {
    values.push(value)
    where.push(condition(`$${values.length}`))
  }
  for (const word of (search.words ?? '').split(/\s+/).filter(Boolean).slice(0, 10))
    holds(
      containing(word),
      (at) => `(card.title ILIKE ${at} OR card.key ILIKE ${at} OR card.label ILIKE ${at}
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(card.facts) AS fact WHERE fact->>'name' ILIKE ${at} OR fact->>'value' ILIKE ${at}))`,
    )
  if (search.board !== undefined) holds(search.board, (at) => `card.board = ${at}`)
  if (search.source !== undefined) holds(search.source, (at) => `card.source = ${at}`)
  if (search.lane !== undefined) holds(search.lane, (at) => `${SHOWN_LANE} = ${at}`)
  if (search.from !== undefined) holds(search.from, (at) => `card.changed_at >= ${at}`)
  if (search.until !== undefined) holds(search.until, (at) => `card.changed_at < ${at}`)
  const total = await pool.query<{ count: string }>(`SELECT count(*) AS count FROM ${CARD_TABLES} WHERE ${where.join(' AND ')}`, values)
  // Capped, so a made up page number stays a number the database takes.
  const offset = (Math.min(1_000_000, Math.max(1, Math.floor(search.page) || 1)) - 1) * PAGE_SIZE
  const cards = await query(pool, where, values, `ORDER BY card.changed_at DESC, card.board, card.source, card.key LIMIT ${PAGE_SIZE} OFFSET ${offset}`)
  return { total: Number(total.rows[0]?.count ?? 0), cards }
}

/** Every source that has sent or added cards, for the search page's choices. */
export async function listSources(pool: Pool, workspaceId: string): Promise<string[]> {
  const { rows } = await pool.query<{ source: string }>('SELECT DISTINCT source FROM task_sources WHERE workspace_id = $1 ORDER BY source', [workspaceId])
  return rows.map((row) => row.source)
}

/**
 * The cards called `name` on a board: by their number; failing that by a former
 * number; failing that by the name the page shows.
 */
export async function findCards(pool: Pool, workspaceId: string, board: string, name: string, source?: string): Promise<FoundCard[]> {
  const scope = ['card.workspace_id = $1', 'card.board = $2', ...(source === undefined ? [] : ['card.source = $4'])]
  const values = [workspaceId, board, name, ...(source === undefined ? [] : [source])]
  for (const match of ['card.key = $3', '$3 = ANY(card.was)', 'card.label = $3']) {
    const cards = await query(pool, [...scope, match], values, 'ORDER BY card.source, card.position, card.key')
    if (cards.length > 0) return cards
  }
  return []
}

/** One card of a source with the task it is part of and its sub-tasks, listed by the board or not. */
export async function cardWithFamily(
  pool: Pool,
  workspaceId: string,
  board: string,
  source: string,
  name: string,
): Promise<{ card: FoundCard; parent: FoundCard | undefined; parts: FoundCard[] } | undefined> {
  const [card] = await findCards(pool, workspaceId, board, name, source)
  if (card === undefined) return undefined
  const family = ['card.workspace_id = $1', 'card.board = $2', 'card.source = $3']
  const [parent] = await query(pool, [...family, 'card.stages @> $4::jsonb'], [workspaceId, board, source, JSON.stringify([{ key: card.key }])], 'LIMIT 1')
  const made = card.stages.flatMap((stage) => (stage.key === undefined ? [] : [stage.key]))
  const parts = made.length === 0 ? [] : await query(pool, [...family, 'card.key = ANY($4::text[])'], [workspaceId, board, source, made], '')
  return { card, parent, parts }
}
