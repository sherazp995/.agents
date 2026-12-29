/**
 * `relay board`: keeps the task boards the Tasks page shows (README, "Task
 * boards"). `put` takes one source's cards as JSON on stdin; `add` and `move`
 * keep cards of your own; `list`, `show`, `take` and `release` work with any
 * card. Only the fields below are accepted, known secrets are hidden, and an
 * error never repeats what was sent.
 */

import type { Command } from 'commander'
import type { Pool } from 'pg'
import { z } from 'zod'
import { planAlert, type Alert } from '../board/alerts.js'
import { findCards } from '../board/search.js'
import { FINISHED, LANES, OWN_SOURCE, addCard, listBoards, moveCard, putCards, releaseCard, stampRevision, takeCard, type Lane, type OnWaiting, type PutOutcome, type StoredCard } from '../board/store.js'
import { resolveOperatorDatabaseUrl } from '../config/database-url.js'
import { loadRelayConfig } from '../config/load.js'
import type { RelayConfig } from '../config/schema.js'
import { closePool, createPool } from '../db/pool.js'
import { createSecretProvider } from '../secrets/index.js'
import { scrubSecrets } from '../secrets/scrubber.js'
import { slackWorkspaceId } from './notify.js'

export const BOARD_MAX_BYTES = 5 * 1024 * 1024
/** A board's name, and a source's. */
export const BOARD_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

export class BoardError extends Error {}

const text = (max: number) => z.string().max(max)
const link = z.string().max(500).url().startsWith('https://').nullable().default(null)

const fact = z.object({ name: text(40).default(''), value: text(200).min(1), url: z.string().max(500).url().startsWith('https://').optional() }).strict()

const cardSchema = z
  .object({
    key: text(200).min(1),
    lane: z.enum(LANES),
    title: text(300),
    label: z.string().max(200).default(''),
    link,
    facts: z.array(fact).max(12).default([]),
    stages: z.array(z.object({ title: text(300), state: text(40), key: text(200).min(1).optional() }).strict()).max(100).default([]),
    was: z.array(text(200).min(1)).max(10).default([]),
  })
  .strict()

const sendSchema = z
  .object({
    publisher: text(100).min(1).nullable().default(null),
    revision: z.number().int().positive().safe(),
    running: z.boolean().default(false),
    complete: z.boolean().default(false),
    cards: z.array(cardSchema).max(5000),
  })
  .strict()
  .refine((send) => new Set(send.cards.map((card) => card.key)).size === send.cards.length, { message: 'two cards have one key', path: ['cards'] })

/** Reads all of `input`, and stops reading once it is larger than a board may be. */
export async function readBounded(input: AsyncIterable<Buffer | string>, limit = BOARD_MAX_BYTES): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new BoardError(`The board is larger than ${limit} bytes.`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parsed(raw: string): z.infer<typeof sendSchema> {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new BoardError('The board is not JSON.')
  }
  const result = sendSchema.safeParse(value)
  if (!result.success) {
    // The path and the kind of fault only: a message could repeat what was sent.
    const faults = result.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || 'board'}: ${issue.code}`)
    throw new BoardError(`The board was not accepted (${faults.join(', ')}).`)
  }
  return result.data
}

type CardInput = z.infer<typeof cardSchema>

/** Refuses a secret where it cannot be hidden, and hides the others. */
function cleaned(cards: readonly CardInput[], publisher: string | null = null): CardInput[] {
  // These are linked or matched as sent, so one with a secret in it is refused rather than changed.
  const exact = [publisher, ...cards.flatMap((card) => [card.key, ...card.was, card.link, ...card.facts.map((one) => one.url), ...card.stages.flatMap((stage) => [stage.state, stage.key])])]
  if (exact.some((value) => typeof value === 'string' && scrubSecrets(value) !== value)) throw new BoardError('The board holds a secret where it cannot be hidden.')
  return cards.map((card) => ({
    ...card,
    title: scrubSecrets(card.title),
    label: scrubSecrets(card.label),
    facts: card.facts.map((one) => ({ ...one, name: scrubSecrets(one.name), value: scrubSecrets(one.value) })),
    stages: card.stages.map((stage) => ({ ...stage, title: scrubSecrets(stage.title) })),
  }))
}

function named(value: string, what: string): string {
  if (!BOARD_NAME.test(value)) throw new BoardError(`A ${what} name is lower-case letters, digits and dashes, up to 40.`)
  return value
}

function column(value: string): Lane {
  const lane = LANES.find((one) => one === value)
  if (lane === undefined) throw new BoardError(`A column is one of: ${LANES.join(', ')}.`)
  return lane
}

type On = { board: string; workspaceId?: string }
type Alerting = { alert?: Alert; now?: Date }

const workspaceOf = async (pool: Pool, params: { workspaceId?: string }): Promise<string> => params.workspaceId ?? (await slackWorkspaceId(pool))

async function alerting(pool: Pool, workspaceId: string, params: On & Alerting): Promise<OnWaiting | undefined> {
  return params.alert === undefined ? undefined : planAlert(pool, workspaceId, params.board, params.alert, params.now ?? new Date())
}

export async function runBoardPut(
  pool: Pool,
  params: On & Alerting & { source: string; raw: string; takeOver?: boolean; allowEmpty?: boolean },
): Promise<PutOutcome> {
  named(params.board, 'board')
  if (named(params.source, 'source') === OWN_SOURCE) throw new BoardError(`The source ${OWN_SOURCE} holds your own cards; use relay board add and move for them.`)
  const sent = parsed(params.raw)
  if (sent.complete && sent.cards.length === 0 && params.allowEmpty !== true)
    throw new BoardError(`A complete send with no cards would empty the source ${params.source}; pass --allow-empty if that is meant.`)
  const cards = cleaned(sent.cards, sent.publisher)
  const workspaceId = await workspaceOf(pool, params)
  const onWaiting = await alerting(pool, workspaceId, params)
  const outcome = await putCards(pool, workspaceId, params.board, params.source, { ...sent, cards }, params.takeOver === true, onWaiting)
  if (outcome === 'foreign') throw new BoardError(`Another machine publishes ${params.source} on the board ${params.board}; pass --take-over to replace it from this one.`)
  return outcome
}

/** `Name=value`, or a value on its own. */
function factFrom(given: string): { name?: string; value: string } {
  const at = given.indexOf('=')
  return at < 0 ? { value: given } : { name: given.slice(0, at), value: given.slice(at + 1) }
}

/** Adds a card of your own and returns its number. */
export async function runBoardAdd(pool: Pool, params: On & Alerting & { title: string; lane?: string; link?: string; facts?: readonly string[] }): Promise<string> {
  named(params.board, 'board')
  const lane = column(params.lane ?? 'todo')
  const given = cardSchema.safeParse({ key: 'new', lane, title: params.title.trim(), link: params.link ?? null, facts: (params.facts ?? []).map(factFrom) })
  if (!given.success || given.data.title === '') {
    const faults = given.success ? ['title: empty'] : given.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.')}: ${issue.code}`)
    throw new BoardError(`The card was not accepted (${faults.join(', ')}).`)
  }
  const [card] = cleaned([given.data])
  if (card === undefined) throw new BoardError('The card was not accepted.')
  const { key: _key, ...made } = card
  const workspaceId = await workspaceOf(pool, params)
  return addCard(pool, workspaceId, params.board, made, await alerting(pool, workspaceId, params))
}

export async function runBoardMove(pool: Pool, params: On & Alerting & { key: string; lane: string }): Promise<void> {
  named(params.board, 'board')
  const lane = column(params.lane)
  const workspaceId = await workspaceOf(pool, params)
  const outcome = await moveCard(pool, workspaceId, params.board, params.key, lane, await alerting(pool, workspaceId, params))
  if (outcome === 'synced') throw new BoardError(`Card ${params.key} is synced from its source, so it moves there, not here.`)
  if (outcome === 'missing') throw new BoardError(`The board ${params.board} has no card ${params.key} of your own.`)
}

/** The one card called `key`, by its number, a former number or the name the page shows. */
async function oneCard(pool: Pool, params: On & { key: string; source?: string }): Promise<{ workspaceId: string; card: StoredCard }> {
  const workspaceId = await workspaceOf(pool, params)
  const found = await findCards(pool, workspaceId, params.board, params.key, params.source)
  const [card] = found
  if (card === undefined) throw new BoardError(`The board ${params.board} has no card ${params.key}.`)
  if (found.length > 1) {
    const sources = [...new Set(found.map((one) => one.source))]
    throw new BoardError(
      sources.length > 1
        ? `More than one card is called ${params.key}; pass --source ${sources.join(' or ')}.`
        : `More than one card is called ${params.key}; give its number: ${found.map((one) => one.key).join(', ')}.`,
    )
  }
  return { workspaceId, card }
}

export async function runBoardTake(pool: Pool, params: On & { key: string; source?: string; holder: string }): Promise<'taken'> {
  const holder = scrubSecrets(params.holder.trim())
  if (holder === '' || holder.length > 100) throw new BoardError('The holder is a short name for who takes the card.')
  const { workspaceId, card } = await oneCard(pool, params)
  const took = await takeCard(pool, workspaceId, params.board, card.source, card.key, holder)
  if (took === 'finished') throw new BoardError(`Card ${params.key} is finished, so nobody takes it.`)
  if (took === 'missing') throw new BoardError(`The board ${params.board} has no card ${params.key}.`)
  if (took.holder !== holder) throw new BoardError(`Card ${params.key} is already taken by ${took.holder}.`)
  return 'taken'
}

export async function runBoardRelease(pool: Pool, params: On & { key: string; source?: string }): Promise<'released'> {
  const { workspaceId, card } = await oneCard(pool, params)
  if (!(await releaseCard(pool, workspaceId, params.board, card.source, card.key))) throw new BoardError(`Card ${params.key} is not taken.`)
  return 'released'
}

/** Ticket text on one line, with no control characters for the terminal to act on. */
const oneLine = (text: string): string => text.replace(/[\s\p{Cc}]+/gu, ' ').trim()

export async function runBoardList(pool: Pool, params: { board?: string; lane?: string; json?: boolean; workspaceId?: string }): Promise<string> {
  const lane = params.lane === undefined ? undefined : column(params.lane)
  // Finished cards are kept for good, so only a column asked for by name lists them.
  const listed = (card: StoredCard): boolean => (lane === undefined ? !FINISHED.includes(card.lane) : card.lane === lane)
  const boards = (await listBoards(pool, await workspaceOf(pool, params)))
    .filter((board) => params.board === undefined || board.name === params.board)
    .map((board) => ({ ...board, cards: board.cards.filter(listed) }))
    .filter((board) => board.cards.length > 0)
  if (params.json === true) return JSON.stringify(boards)
  if (boards.length === 0) return 'No cards.'
  const line = (card: StoredCard): string =>
    `  ${card.lane}  ${card.source} ${oneLine(card.key)}${card.label ? `  ${oneLine(card.label)}` : ''}  ${oneLine(card.title)}${card.holder === undefined ? '' : `  (taken by ${oneLine(card.holder)})`}`
  return boards
    .flatMap((board) => [board.name, ...[...board.cards].sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane)).map(line)])
    .join('\n')
}

export async function runBoardShow(pool: Pool, params: On & { key: string; source?: string }): Promise<string> {
  const { card } = await oneCard(pool, params)
  return [
    `${params.board} ${card.source} ${oneLine(card.key)}${card.label ? ` (${oneLine(card.label)})` : ''}`,
    oneLine(card.title),
    `column: ${card.lane}${card.left === true ? ' (left the list)' : ''}`,
    ...(card.holder === undefined ? [] : [`taken by: ${oneLine(card.holder)}`]),
    ...(card.link === null ? [] : [`link: ${oneLine(card.link)}`]),
    ...card.facts.map((one) => oneLine(`${one.name === '' ? '' : `${one.name}: `}${one.value}${one.url === undefined ? '' : ` ${one.url}`}`)),
    ...card.stages.map((stage) => oneLine(`sub-task: ${stage.title} (${stage.state})`)),
  ].join('\n')
}

/** Who takes a card when nothing else is said: this chat, on this laptop. Outside a chat, nobody can be told apart. */
export function chatHolder(laptop: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const chat = env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID
  // The end of the id: a Codex id starts with the time, so two chats of one minute share its start.
  return chat ? `${laptop ?? 'this laptop'}, chat ${chat.slice(-8)}` : undefined
}

type Options = { board: string; source?: string; workspaceId?: string; config: string; alert?: string }

export function registerBoardCommands(program: Command, defaultConfig: string): void {
  const run = async (name: string, configPath: string, work: (pool: Pool, config: RelayConfig) => Promise<string>): Promise<void> => {
    let pool: Pool | undefined
    try {
      const config = loadRelayConfig(configPath)
      pool = createPool(await resolveOperatorDatabaseUrl(config, createSecretProvider(config)))
      process.stdout.write(`${await work(pool, config)}\n`)
    } catch (error) {
      process.stderr.write(`relay board ${name} failed: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    } finally {
      if (pool !== undefined) await closePool(pool)
    }
  }
  const on = (options: Options): On => ({ board: options.board, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}) })
  const from = (options: Options): { source?: string } => (options.source ? { source: options.source } : {})
  const alert = (options: Options, config: RelayConfig): Alerting => (options.alert ? { alert: { channel: options.alert, ownerDm: config.launcher?.dm_to } } : {})

  const board = program.command('board').description('Task boards, shown on the Tasks page of `relay ui`')
  /** A command on one board, with the options they all share. */
  const sub = (name: string, description: string, needsBoard = true): Command => {
    const command = board.command(name).description(description)
    if (needsBoard) command.requiredOption('--board <name>', 'the board')
    else command.option('--board <name>', 'only this board')
    return command.option('--workspace-id <uuid>', 'the workspace, when more than one Slack workspace exists').option('-c, --config <path>', 'runtime config path', defaultConfig)
  }
  const ALERT: [string, string] = ['--alert <channel>', 'post in this channel when a card newly needs you']
  const SOURCE: [string, string] = ['--source <name>', 'which source, when two cards share a number']

  sub('put', 'Send the cards of one source of a board, as JSON on stdin')
    .requiredOption('--source <name>', 'where these cards come from; only its cards change')
    .option('--allow-empty', 'let a complete send with no cards empty the source')
    .option('--take-over', 'publish the source from this machine although another one did before')
    .option(...ALERT)
    .action(async (options: Options & { source: string; allowEmpty?: boolean; takeOver?: boolean }) => {
      await run('put', options.config, async (pool, config) => {
        const raw = await readBounded(process.stdin)
        const outcome = await runBoardPut(pool, {
          ...on(options),
          ...alert(options, config),
          source: options.source,
          raw,
          allowEmpty: options.allowEmpty === true,
          takeOver: options.takeOver === true,
        })
        return outcome === 'stored' ? 'board stored' : 'ignored: a newer send is already stored'
      })
    })
  board
    .command('stamp')
    .description('Print the revision a sync sends; take it before reading the source')
    .option('-c, --config <path>', 'runtime config path', defaultConfig)
    .action(async (options: { config: string }) => {
      await run('stamp', options.config, async (pool) => String(await stampRevision(pool)))
    })
  sub('add', 'Add a card of your own; prints its number')
    .argument('<title>', 'what the card says')
    .option('--column <column>', `one of ${LANES.join(', ')}`, 'todo')
    .option('--link <url>', 'an https link')
    .option('--fact <name=value>', 'something more to show; repeat for more', (value: string, all: string[]) => [...all, value], [] as string[])
    .option(...ALERT)
    .action(async (title: string, options: Options & { column: string; link?: string; fact: string[] }) => {
      await run('add', options.config, async (pool, config) =>
        runBoardAdd(pool, { ...on(options), ...alert(options, config), title, lane: options.column, facts: options.fact, ...(options.link ? { link: options.link } : {}) }))
    })
  sub('move', 'Move a card of your own to another column')
    .argument('<card>', 'its number')
    .argument('<column>', `one of ${LANES.join(', ')}`)
    .option(...ALERT)
    .action(async (key: string, lane: string, options: Options) => {
      await run('move', options.config, async (pool, config) => {
        await runBoardMove(pool, { ...on(options), ...alert(options, config), key, lane })
        return 'moved'
      })
    })
  sub('list', 'List open cards', false)
    .option('--column <column>', 'only this column; done and handed_back list their newest')
    .option('--json', 'as JSON')
    .action(async (options: Partial<Options> & { config: string; column?: string; json?: boolean }) => {
      await run('list', options.config, async (pool) =>
        runBoardList(pool, {
          json: options.json === true,
          ...(options.board ? { board: options.board } : {}),
          ...(options.column ? { lane: options.column } : {}),
          ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
        }))
    })
  sub('show', 'Show one card')
    .argument('<card>', 'its number or name')
    .option(...SOURCE)
    .action(async (key: string, options: Options) => {
      await run('show', options.config, async (pool) => runBoardShow(pool, { ...on(options), ...from(options), key }))
    })
  sub('take', 'Mark a card taken, so it shows under Working and nobody else takes it')
    .argument('<card>', 'its number or name')
    .option(...SOURCE)
    .option('--as <holder>', 'who takes it; needed outside a Claude or Codex chat')
    .action(async (key: string, options: Options & { as?: string }) => {
      await run('take', options.config, async (pool, config) => {
        const holder = options.as ?? chatHolder(config.failover?.host, process.env)
        if (holder === undefined) throw new BoardError('This is not a chat relay can name; say who takes the card with --as.')
        return runBoardTake(pool, { ...on(options), ...from(options), key, holder })
      })
    })
  sub('release', 'Give a taken card back')
    .argument('<card>', 'its number or name')
    .option(...SOURCE)
    .action(async (key: string, options: Options) => {
      await run('release', options.config, async (pool) => runBoardRelease(pool, { ...on(options), ...from(options), key }))
    })
}
