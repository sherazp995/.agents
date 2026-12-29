/**
 * The Tasks page: each board's cards in the columns the board shows, links to
 * the others, and a page for each card. Read only; the board is reloaded every
 * 30 seconds because the page runs no scripts.
 */

import { ON_OWNER, arranged, readColumns, type Column } from '../../board/columns.js'
import { cardWithFamily } from '../../board/search.js'
import { listBoards, type Fact, type Lane, type Stage, type StoredBoard, type StoredCard } from '../../board/store.js'
import { pageResult, type HandlerResult, type RequestContext } from '../context.js'
import { html, page, type Safe } from '../html.js'

export const REFRESH_SECONDS = 30
/** The address the board reloads itself at, which does not count as the owner being there. */
export const RELOAD_URL = '/tasks?auto=1'
/** Cards a column shows before the rest go behind a link, so the board stays one screen. Cards waiting on the owner all show. */
export const COLUMN_SHOWS = 3

export const columnName = (columns: readonly Column[], lane: Lane): string => columns.find((one) => one.lane === lane)?.name ?? lane
export const named = (card: StoredCard): string => card.label || card.key
export const cardState = (card: StoredCard): Safe =>
  html`${card.holder === undefined ? '' : html`<span>taken by ${card.holder}</span>`}${card.left === true ? html`<span>left the list</span>` : ''}`

function ago(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000))
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

/** A link only for an https address; anything else stored is left out. */
function link(href: string | null, label: string, title: string): Safe {
  if (href === null || !href.startsWith('https://')) return html``
  return html`<a href="${href}" rel="noreferrer">${label}<span class="visually-hidden"> for ${title}</span></a>`
}

const laneHref = (board: string, lane: Lane): string => `/tasks/search?board=${board}&column=${lane}`
export const cardHref = (board: string, card: StoredCard): string =>
  `/tasks?board=${board}&source=${encodeURIComponent(card.source)}&card=${encodeURIComponent(card.key)}`

/** One thing the project shows about a card, as a link when it has one. */
function fact(one: Fact, title: string): Safe {
  const value = one.url === undefined || !one.url.startsWith('https://') ? html`${one.value}` : link(one.url, one.value, title)
  return html`<li>${one.name === '' ? '' : html`<span class="muted">${one.name}</span> `}${value}</li>`
}

/** The card's facts and its ticket, side by side so a card stays short. */
export function details(card: StoredCard): Safe {
  if (card.facts.length === 0 && card.link === null) return html``
  return html`<ul class="card-facts">${card.facts.map((one) => fact(one, card.title))}${card.link === null ? '' : html`<li>${link(card.link, 'Ticket', card.title)}</li>`}</ul>`
}

/** The source is named only where a board has more than one, to tell two cards with one key apart. */
function tile(board: StoredBoard, card: StoredCard): Safe {
  const href = cardHref(board.name, card)
  const count = card.stages.length
  return html`<li class="task">
    <h3><a href="${href}">${card.title}</a></h3>
    <p class="muted task-where">${board.sources.length > 1 ? html`<span>${card.source}</span>` : ''}<span>${named(card)}</span>${cardState(card)}</p>
    ${details(card)}
    ${count === 0 ? '' : html`<p class="task-stages"><a href="${href}">${count} sub-${count === 1 ? 'task' : 'tasks'}<span class="visually-hidden"> of ${card.title}</span></a></p>`}
  </li>`
}

function column(board: StoredBoard, { lane, name }: Column): Safe {
  const total = board.counts[lane]
  if (total === 0) return html``
  const cards = board.cards.filter((card) => card.lane === lane)
  const shown = ON_OWNER.includes(lane) ? cards : cards.slice(0, COLUMN_SHOWS)
  const rest = total - shown.length
  return html`<section class="column"><h2>${name} <span class="muted">${total}</span></h2><ul class="tasks">${shown.map((card) => tile(board, card))}</ul>${rest === 0 ? '' : html`<p class="task-stages"><a href="${laneHref(board.name, lane)}">${rest} more<span class="visually-hidden"> in ${name}</span></a></p>`}</section>`
}

/** The columns the board does not show are one click away, so it stays one screen. */
function laneLinks(board: StoredBoard): Safe {
  const found = board.columns.filter((one) => !one.shown && board.counts[one.lane] > 0)
  if (found.length === 0) return html``
  return html`<ul class="list-links">${found.map((one) => html`<li><a href="${laneHref(board.name, one.lane)}">${one.name} <span class="muted">${board.counts[one.lane]}</span></a></li>`)}</ul>`
}

/** Only a program that publishes its own source has a run to report. */
function runBadge(board: StoredBoard): Safe {
  if (board.running) return html`<span class="badge badge-ok">run on</span>`
  return board.sources.some((source) => source.publisher !== null) ? html`<span class="badge">run off</span>` : html``
}

function boardView(board: StoredBoard, now: Date): Safe {
  const shown = board.columns.filter((one) => one.shown)
  const active = shown.some(({ lane }) => board.counts[lane] > 0)
  return html`<section><p class="board-facts"><strong>${board.name}</strong> ${runBadge(board)} <span class="muted">updated ${ago(board.receivedAt, now)}</span> <a href="/tasks/columns?board=${board.name}">Columns<span class="visually-hidden"> of ${board.name}</span></a></p>
    ${active ? html`<div class="columns">${shown.map((one) => column(board, one))}</div>` : html`<p class="muted">Nothing is in progress.</p>`}
    ${laneLinks(board)}</section>`
}

type Family = NonNullable<Awaited<ReturnType<typeof cardWithFamily>>>

/** One card with all the board holds about it: its sub-tasks, and the task it is part of. */
function cardView(board: string, columns: readonly Column[], { card, parent, parts }: Family): Safe {
  const stageTitle = (stage: Stage): Safe => {
    const made = parts.find((one) => one.key === stage.key)
    return made === undefined ? html`<span>${stage.title}</span>` : html`<a href="${cardHref(board, made)}">${stage.title}</a>`
  }
  return html`<p class="muted task-where"><span>${columnName(columns, card.lane)}</span><span>${card.source}</span><span>${named(card)}</span>${cardState(card)}</p>
    ${details(card)}
    ${parent === undefined ? '' : html`<p>Part of <a href="${cardHref(board, parent)}">${parent.title}</a></p>`}
    ${card.stages.length === 0 ? '' : html`<section><h2>Sub-tasks</h2><ul class="task-list">${card.stages.map((stage) => html`<li>${stageTitle(stage)} <span class="badge">${stage.state}</span></li>`)}</ul></section>`}`
}

export async function tasksPage(ctx: RequestContext): Promise<HandlerResult> {
  const asked = { board: ctx.query.get('board'), source: ctx.query.get('source'), card: ctx.query.get('card') }
  if (asked.board !== null && asked.source !== null && asked.card !== null) {
    const family = await cardWithFamily(ctx.pool, ctx.workspaceId, asked.board, asked.source, asked.card)
    if (family !== undefined) {
      const columns = arranged((await readColumns(ctx.pool, ctx.workspaceId)).get(asked.board) ?? [])
      const crumbs = [{ href: '/tasks', label: 'Tasks' }]
      return pageResult(page({ title: family.card.title, csrf: ctx.csrf, crumbs }, cardView(asked.board, columns, family)))
    }
  }
  const boards = await listBoards(ctx.pool, ctx.workspaceId, COLUMN_SHOWS)
  const now = ctx.deps.now()
  const gone = asked.card === null ? '' : html`<p role="status">That card is no longer on the board.</p>`
  const views = boards.length === 0
    ? html`<div class="empty"><h2>No task board yet</h2><p>Cards added with <code>relay board add</code> or sent with <code>relay board put</code> show here.</p></div>`
    : html`<p><a href="/tasks/search">Search all cards</a></p>${boards.map((one) => boardView(one, now))}`
  const body = html`${gone}${views}`
  return pageResult(page({ title: 'Tasks', csrf: ctx.csrf, refreshSeconds: REFRESH_SECONDS, reloadUrl: RELOAD_URL }, body))
}
