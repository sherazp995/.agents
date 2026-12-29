/**
 * Task boards in Postgres. A board holds cards from one or more sources. A
 * send replaces or updates only its own source, in one transaction, and only
 * with a newer revision. Cards added by hand are the `own` source. Who took a
 * card is kept apart from the cards, so a later send does not undo it.
 *
 * No send deletes work. A complete one moves the open cards it leaves out to
 * Done; a card sent under a new number takes it over (`was`). Every write
 * locks the card's source first, so a take and a sync cannot cross.
 */

import type { Pool, PoolClient } from 'pg'
import { inTransaction } from '../autonomous/store.js'
import { arranged, type Column } from './columns.js'

export const LANES = ['todo', 'needs_you', 'working', 'ci', 'waiting', 'ready', 'done', 'handed_back'] as const
export type Lane = (typeof LANES)[number]

/** `key` is the sub-task's own card, when it has one. */
export type Stage = { readonly title: string; readonly state: string; readonly key?: string | undefined }
/** Anything else a project shows on its cards; with no name, only the value shows. */
export type Fact = { readonly name: string; readonly value: string; readonly url?: string | undefined }

export type Card = {
  readonly key: string
  readonly lane: Lane
  readonly title: string
  /** What people call it, when that is not its key. */
  readonly label?: string | undefined
  readonly link: string | null
  readonly facts: readonly Fact[]
  readonly stages: readonly Stage[]
}

/** A card as sent: `was` lists the numbers it had before, so it stays one card. */
export type SentCard = Card & { readonly was?: readonly string[] | undefined }

export type Send = {
  /** The only machine that may write this source, or null when any may. */
  readonly publisher: string | null
  readonly revision: number
  readonly running: boolean
  /** Every card of the source is here, so the open ones left out are finished. */
  readonly complete: boolean
  readonly cards: readonly SentCard[]
}

export type StoredSource = { readonly name: string; readonly publisher: string | null; readonly revision: number }
/** `holder` says who took the card; `left` that it dropped off its source's list and relay moved it to Done. */
export type StoredCard = Card & { readonly source: string; readonly holder?: string; readonly left?: true }
export type StoredBoard = {
  readonly name: string
  /** Any source says it is at work. */
  readonly running: boolean
  readonly receivedAt: Date
  readonly sources: readonly StoredSource[]
  readonly columns: readonly Column[]
  /** How many cards stand in each column, whether or not `cards` holds them all. */
  readonly counts: Readonly<Record<Lane, number>>
  /** Every open card, and the newest of the finished ones. */
  readonly cards: readonly StoredCard[]
}

/** The source of cards added by hand; no send may write it. */
export const OWN_SOURCE = 'own'
/** Told, inside the same transaction, of the cards that newly need the owner. */
export type OnWaiting = (client: PoolClient, cards: readonly Card[]) => Promise<void>

/** A finished card is nobody's any more, so one that is reopened can be taken. */
export const FINISHED: readonly Lane[] = ['done', 'handed_back']
/** How many finished cards of a column are read unless told otherwise. */
const FINISHED_READ = 50
/** Not started: a claim shows a card from one of these under Working. */
const MOVED_BY_CLAIM: readonly Lane[] = ['todo', 'waiting']
/** A taken card shows under Working while its source still has it not started; a column that says more wins. */
const shownLane = (lane: string, taken: string): string =>
  `CASE WHEN ${taken} AND ${lane} IN (${MOVED_BY_CLAIM.map((one) => `'${one}'`).join(', ')}) THEN 'working' ELSE ${lane} END`
export const SHOWN_LANE = shownLane('card.lane', 'claim.holder IS NOT NULL')
/** For a write of `task_cards card`, which cannot join the claim. */
const TAKEN = 'EXISTS (SELECT 1 FROM task_claims claim WHERE (claim.workspace_id, claim.board, claim.source, claim.key) = (card.workspace_id, card.board, card.source, card.key))'
const OF_SOURCE = 'workspace_id = $1 AND board = $2 AND source = $3'
const OF_CARD = `${OF_SOURCE} AND key = $4`
/** Columns where nobody is on a card: moving your own card to one gives it back. */
const NOT_HELD: readonly Lane[] = [...MOVED_BY_CLAIM, ...FINISHED]

/** `stale`: a newer one is already stored. `foreign`: another machine publishes this source. */
export type PutOutcome = 'stored' | 'stale' | 'foreign'

/** A number above every one given before, for a sync to send with what it reads next. */
export async function stampRevision(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ stamp: string }>("SELECT nextval('task_board_stamps') AS stamp")
  return Number(rows[0]?.stamp)
}

/** Holds every other write of this source back until the transaction ends. */
async function lockSource(client: PoolClient, where: readonly string[]): Promise<{ publisher: string | null; revision: string } | undefined> {
  const { rows } = await client.query<{ publisher: string | null; revision: string }>(`SELECT publisher, revision FROM task_sources WHERE ${OF_SOURCE} FOR UPDATE`, [...where])
  return rows[0]
}

/** Gives the card numbered `from` the number `to`; when `to` exists, `from` is its leftover and is merged into it. */
async function renumber(client: PoolClient, where: readonly string[], from: string, to: string): Promise<void> {
  const taken = await client.query(`SELECT 1 FROM task_cards WHERE ${OF_CARD}`, [...where, to])
  if (taken.rows.length === 0) await client.query(`UPDATE task_cards SET key = $5 WHERE ${OF_CARD}`, [...where, from, to])
  else {
    await client.query(`UPDATE task_cards SET was = was || (SELECT was FROM task_cards WHERE ${OF_CARD}) WHERE ${OF_SOURCE} AND key = $5`, [...where, from, to])
    await client.query(`DELETE FROM task_cards WHERE ${OF_CARD}`, [...where, from])
  }
  // The card under the new number keeps its own claim.
  await client.query(`UPDATE task_claims SET key = $5 WHERE ${OF_CARD} AND NOT EXISTS (SELECT 1 FROM task_claims WHERE ${OF_SOURCE} AND key = $5)`, [...where, from, to])
  await client.query(`DELETE FROM task_claims WHERE ${OF_CARD}`, [...where, from])
}

/** Moves cards to the numbers they are sent under. -> each card's former numbers, to store with it. */
async function takeOverNumbers(client: PoolClient, where: readonly string[], cards: readonly SentCard[]): Promise<Map<string, string[]>> {
  const current = new Set(cards.map((card) => card.key))
  // A number in use again is its own card, and nobody's former one.
  await client.query(
    `UPDATE task_cards SET was = ARRAY(SELECT unnest(was) EXCEPT SELECT unnest($4::text[])) WHERE ${OF_SOURCE} AND was && $4::text[]`,
    [...where, [...current]],
  )
  const named = cards.flatMap((card) => card.was ?? [])
  if (named.length === 0) return new Map()
  const { rows } = await client.query<{ key: string; was: string[] }>(`SELECT key, was FROM task_cards WHERE ${OF_SOURCE} AND was && $4::text[]`, [...where, named])
  const holders = new Map(rows.flatMap((row) => row.was.map((old) => [old, row.key] as const)))
  // Asked once: a hundred cards name hundreds of former numbers, and few still have a card.
  const stored = await client.query<{ key: string }>(`SELECT key FROM task_cards WHERE ${OF_SOURCE} AND key = ANY($4::text[])`, [...where, named])
  const present = new Set(stored.rows.map((row) => row.key))
  const given = new Map<string, string[]>()
  const spoken = new Set<string>()
  for (const card of cards) {
    // A former number goes to the first card that names it.
    const mine = (card.was ?? []).filter((old) => !current.has(old) && !spoken.has(old) && (holders.get(old) ?? card.key) === card.key)
    for (const old of mine) {
      spoken.add(old)
      if (present.has(old)) await renumber(client, where, old, card.key)
    }
    if (mine.length > 0) given.set(card.key, mine)
  }
  return given
}

/** Writes down the former numbers of many cards at once. */
async function addFormer(client: PoolClient, where: readonly string[], former: ReadonlyMap<string, readonly string[]>): Promise<void> {
  await client.query(
    `UPDATE task_cards card SET was = ARRAY(SELECT unnest(card.was) UNION SELECT jsonb_array_elements_text(given.value))
       FROM jsonb_each($4::jsonb) given WHERE ${OF_SOURCE} AND card.key = given.key`,
    [...where, JSON.stringify(Object.fromEntries(former))],
  )
}

const INSERT_CARDS = `INSERT INTO task_cards AS card (workspace_id, board, source, key, position, lane, title, label, link, facts, stages)
  SELECT $1, $2, $3, sent->>'key', at, sent->>'lane', sent->>'title', coalesce(sent->>'label', ''), sent->>'link', sent->'facts', sent->'stages'
    FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY AS listed(sent, at)
  ON CONFLICT (workspace_id, board, source, key) DO UPDATE
    SET position = excluded.position, lane = excluded.lane, title = excluded.title, label = excluded.label, link = excluded.link,
        facts = excluded.facts, stages = excluded.stages, left_list = false,
        changed_at = CASE WHEN (${shownLane('card.lane', TAKEN)}, card.title, card.label, card.link, card.facts, card.stages)
          IS DISTINCT FROM (${shownLane('excluded.lane', TAKEN)}, excluded.title, excluded.label, excluded.link, excluded.facts, excluded.stages) THEN now() ELSE card.changed_at END`

export async function putCards(pool: Pool, workspaceId: string, board: string, source: string, send: Send, takeOver = false, onWaiting?: OnWaiting): Promise<PutOutcome> {
  const where = [workspaceId, board, source]
  return inTransaction(pool, async (client) => {
    // Made first, so that two first sends lock the same row.
    await client.query('INSERT INTO task_boards (workspace_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [workspaceId, board])
    await client.query(
      'INSERT INTO task_sources (workspace_id, board, source, publisher, revision) VALUES ($1, $2, $3, $4, 0) ON CONFLICT DO NOTHING',
      [...where, send.publisher],
    )
    const current = await lockSource(client, where)
    if (current !== undefined) {
      // Taking over is for another machine's source: one's own older send stays refused.
      const foreign = current.publisher !== null && current.publisher !== send.publisher
      const older = Number(current.revision) >= send.revision
      const refused: PutOutcome | undefined = foreign ? (takeOver ? undefined : 'foreign') : older ? 'stale' : undefined
      if (refused !== undefined) return refused
    }
    await client.query(`UPDATE task_sources SET publisher = $4, revision = $5, running = $6, received_at = now() WHERE ${OF_SOURCE}`, [
      ...where,
      send.publisher,
      send.revision,
      send.running,
    ])
    const former = await takeOverNumbers(client, where, send.cards)
    const waited = await client.query<{ key: string }>(`SELECT key FROM task_cards WHERE ${OF_SOURCE} AND lane = 'needs_you'`, where)
    const keys = send.cards.map((card) => card.key)
    const left = send.complete
      ? await client.query<{ key: string }>(
          `UPDATE task_cards SET lane = 'done', left_list = true, changed_at = now() WHERE ${OF_SOURCE} AND lane <> ALL($4::text[]) AND key <> ALL($5::text[]) RETURNING key`,
          [...where, FINISHED, keys],
        )
      : { rows: [] }
    await client.query(INSERT_CARDS, [...where, JSON.stringify(send.cards)])
    if (former.size > 0) await addFormer(client, where, former)
    const finished = [...send.cards.filter((card) => FINISHED.includes(card.lane)).map((card) => card.key), ...left.rows.map((row) => row.key)]
    await client.query(`DELETE FROM task_claims WHERE ${OF_SOURCE} AND key = ANY($4::text[])`, [...where, finished])
    const known = new Set(waited.rows.map((row) => row.key))
    const newly = send.cards.filter((card) => card.lane === 'needs_you' && !known.has(card.key))
    if (newly.length > 0) await onWaiting?.(client, newly)
    return 'stored'
  })
}

/** Makes the source of hand-added cards, and locks it so two adds cannot pick one number. */
async function touchOwn(client: PoolClient, workspaceId: string, board: string): Promise<void> {
  await client.query('INSERT INTO task_boards (workspace_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [workspaceId, board])
  await client.query(
    `INSERT INTO task_sources (workspace_id, board, source, revision) VALUES ($1, $2, $3, 0)
     ON CONFLICT (workspace_id, board, source) DO UPDATE SET received_at = now()`,
    [workspaceId, board, OWN_SOURCE],
  )
}

/** Adds a card by hand and returns its number. */
export async function addCard(pool: Pool, workspaceId: string, board: string, card: Omit<Card, 'key'>, onWaiting?: OnWaiting): Promise<string> {
  return inTransaction(pool, async (client) => {
    await touchOwn(client, workspaceId, board)
    const { rows } = await client.query<{ next: string }>(
      'SELECT coalesce(max(key::bigint), 0) + 1 AS next FROM task_cards WHERE workspace_id = $1 AND board = $2 AND source = $3',
      [workspaceId, board, OWN_SOURCE],
    )
    const made = { ...card, key: String(rows[0]?.next) }
    await client.query(
      `INSERT INTO task_cards (workspace_id, board, source, key, position, lane, title, label, link, facts, stages)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [workspaceId, board, OWN_SOURCE, made.key, Number(made.key), made.lane, made.title, made.label ?? '', made.link, JSON.stringify(made.facts), JSON.stringify(made.stages)],
    )
    if (made.lane === 'needs_you') await onWaiting?.(client, [made])
    return made.key
  })
}

/** `synced`: the number is another source's, which only that source moves. */
export async function moveCard(pool: Pool, workspaceId: string, board: string, key: string, lane: Lane, onWaiting?: OnWaiting): Promise<'moved' | 'synced' | 'missing'> {
  const where = [workspaceId, board, OWN_SOURCE, key]
  return inTransaction(pool, async (client) => {
    await lockSource(client, where.slice(0, 3))
    // Looked up first, so a refused move writes nothing.
    const { rows } = await client.query<Card>(`SELECT key, lane, title, label, link, facts, stages FROM task_cards WHERE ${OF_CARD}`, where)
    const card = rows[0]
    if (card === undefined) {
      const other = await client.query('SELECT 1 FROM task_cards WHERE workspace_id = $1 AND board = $2 AND (key = $3 OR $3 = ANY(was)) LIMIT 1', [workspaceId, board, key])
      return other.rows.length === 0 ? 'missing' : 'synced'
    }
    await touchOwn(client, workspaceId, board)
    // Its claim ends below wherever one would show it elsewhere, so it will show under `lane`.
    await client.query(`UPDATE task_cards card SET lane = $5, changed_at = CASE WHEN ${shownLane('card.lane', TAKEN)} = $5 THEN card.changed_at ELSE now() END WHERE ${OF_CARD}`, [...where, lane])
    if (NOT_HELD.includes(lane)) await client.query(`DELETE FROM task_claims WHERE ${OF_CARD}`, where)
    if (lane === 'needs_you' && card.lane !== 'needs_you') await onWaiting?.(client, [{ ...card, lane }])
    return 'moved'
  })
}

/** A claim or its end moves a not started card in or out of Working. */
async function touchClaimed(client: PoolClient, where: readonly string[]): Promise<void> {
  await client.query(`UPDATE task_cards SET changed_at = now() WHERE ${OF_CARD} AND lane = ANY($5::text[])`, [...where, MOVED_BY_CLAIM])
}

/** Marks a card taken. `holder` is who has it, which is the asker when the take stands. */
export async function takeCard(pool: Pool, workspaceId: string, board: string, source: string, key: string, holder: string): Promise<{ holder: string } | 'finished' | 'missing'> {
  return inTransaction(pool, async (client) => {
    await lockSource(client, [workspaceId, board, source])
    // By its number or a former one: a sync may have renumbered it since it was looked up.
    const { rows } = await client.query<{ key: string; lane: Lane }>(
      `SELECT key, lane FROM task_cards WHERE ${OF_SOURCE} AND (key = $4 OR $4 = ANY(was)) ORDER BY (key = $4) DESC LIMIT 1`,
      [workspaceId, board, source, key],
    )
    const card = rows[0]
    if (card === undefined) return 'missing'
    if (FINISHED.includes(card.lane)) return 'finished'
    const where = [workspaceId, board, source, card.key]
    const made = await client.query(`INSERT INTO task_claims (workspace_id, board, source, key, holder) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [...where, holder])
    if (made.rowCount === 1) await touchClaimed(client, where)
    const has = await client.query<{ holder: string }>(`SELECT holder FROM task_claims WHERE ${OF_CARD}`, where)
    return { holder: has.rows[0]?.holder ?? holder }
  })
}

export async function releaseCard(pool: Pool, workspaceId: string, board: string, source: string, key: string): Promise<boolean> {
  return inTransaction(pool, async (client) => {
    const where = [workspaceId, board, source, key]
    await lockSource(client, where.slice(0, 3))
    const { rowCount } = await client.query(`DELETE FROM task_claims WHERE ${OF_CARD}`, where)
    if (rowCount !== 1) return false
    await touchClaimed(client, where)
    return true
  })
}

/** The columns every reader of a card asks for, with `card` and `claim` joined. */
export const CARD_COLUMNS = `card.board, card.source, card.key, ${SHOWN_LANE} AS lane, card.title, card.label, card.link, card.facts, card.stages, card.left_list, card.changed_at, claim.holder`
export const CARD_TABLES = 'task_cards card LEFT JOIN task_claims claim USING (workspace_id, board, source, key)'
export type CardRow = Card & { board: string; source: string; holder: string | null; left_list: boolean; changed_at: Date }

export const storedCard = (row: CardRow): StoredCard => ({
  key: row.key,
  source: row.source,
  lane: row.lane,
  title: row.title,
  label: row.label,
  link: row.link,
  facts: row.facts,
  stages: row.stages,
  ...(row.holder === null ? {} : { holder: row.holder }),
  ...(row.left_list ? { left: true as const } : {}),
})

/** Every board, with its open cards and up to `finished` of the newest in each finished column. */
export async function listBoards(pool: Pool, workspaceId: string, finished = FINISHED_READ): Promise<StoredBoard[]> {
  const sources = await pool.query<{ board: string; source: string; publisher: string | null; revision: string; running: boolean; received_at: Date; columns: Column[] }>(
    `SELECT source.board, source.source, source.publisher, source.revision, source.running, source.received_at, board.columns
       FROM task_sources source JOIN task_boards board ON board.workspace_id = source.workspace_id AND board.name = source.board
      WHERE source.workspace_id = $1 ORDER BY source.board, source.source`,
    [workspaceId],
  )
  // Finished columns are newest first; the others keep their source's order.
  const cards = await pool.query<CardRow>(
    `SELECT * FROM (
       SELECT ${CARD_COLUMNS}, card.position,
              row_number() OVER (PARTITION BY card.board, ${SHOWN_LANE} ORDER BY card.changed_at DESC, card.source, card.key) AS newest
         FROM ${CARD_TABLES}
        WHERE card.workspace_id = $1
     ) AS found
     WHERE lane <> ALL($2::text[]) OR newest <= $3
     ORDER BY board, CASE WHEN lane = ANY($2::text[]) THEN newest END NULLS FIRST, source, position, key`,
    [workspaceId, FINISHED, finished],
  )
  const counts = await pool.query<{ board: string; lane: Lane; count: string }>(
    `SELECT card.board, ${SHOWN_LANE} AS lane, count(*) AS count FROM ${CARD_TABLES} WHERE card.workspace_id = $1 GROUP BY 1, 2`,
    [workspaceId],
  )
  return [...new Set(sources.rows.map((row) => row.board))].map((name) => {
    const own = sources.rows.filter((row) => row.board === name)
    return {
      name,
      running: own.some((row) => row.running),
      receivedAt: new Date(Math.max(...own.map((row) => row.received_at.getTime()))),
      sources: own.map((row) => ({ name: row.source, publisher: row.publisher, revision: Number(row.revision) })),
      columns: arranged(own[0]?.columns ?? []),
      counts: Object.fromEntries(
        LANES.map((lane) => [lane, Number(counts.rows.find((row) => row.board === name && row.lane === lane)?.count ?? 0)]),
      ) as Record<Lane, number>,
      cards: cards.rows.filter((row) => row.board === name).map(storedCard),
    }
  })
}
