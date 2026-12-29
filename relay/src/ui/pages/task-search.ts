/**
 * The search page: every card of every board, finished ones included, filtered
 * by words, board, source, column and the day it last changed. A plain GET
 * form, so a search can be kept as an address.
 */

import { arranged, readColumns, type Column } from '../../board/columns.js'
import { PAGE_SIZE, listSources, searchCards, type FoundCard, type Search } from '../../board/search.js'
import { LANES } from '../../board/store.js'
import { pageResult, type HandlerResult, type RequestContext } from '../context.js'
import { html, page, type Safe } from '../html.js'
import { cardHref, cardState, columnName, details, named } from './tasks.js'

const DAY = /^(\d{4})-(\d\d)-(\d\d)$/

/** Midnight here that begins the day given as YYYY-MM-DD, `after` days later; nothing for anything else. */
function midnight(text: string, after = 0): Date | undefined {
  const [, year, month, day] = DAY.exec(text) ?? []
  return year === undefined ? undefined : new Date(Number(year), Number(month) - 1, Number(day) + after)
}

const FILTERS = ['words', 'board', 'source', 'column', 'from', 'to'] as const
type Asked = Readonly<Record<(typeof FILTERS)[number], string>>

function search(asked: Asked, page_: number): Search {
  return {
    words: asked.words,
    board: asked.board || undefined,
    source: asked.source || undefined,
    lane: LANES.find((lane) => lane === asked.column),
    from: midnight(asked.from),
    until: midnight(asked.to, 1),
    page: page_,
  }
}

function choice(name: string, label: string, chosen: string, options: readonly { readonly value: string; readonly text: string }[]): Safe {
  return html`<div><label for="${name}">${label}</label><select id="${name}" name="${name}"><option value="">All</option>${options.map(
    (option) => html`<option value="${option.value}"${option.value === chosen ? html` selected` : ''}>${option.text}</option>`,
  )}</select></div>`
}

function filterForm(asked: Asked, boards: readonly string[], sources: readonly string[], columns: readonly Column[]): Safe {
  const same = (values: readonly string[]) => values.map((value) => ({ value, text: value }))
  return html`<form class="row-form search-form" method="get" action="/tasks/search">
    <div><label for="words">Words</label><input type="text" id="words" name="words" value="${asked.words}"></div>
    ${choice('board', 'Board', asked.board, same(boards))}
    ${choice('source', 'Source', asked.source, same(sources))}
    ${choice('column', 'Column', asked.column, columns.map((one) => ({ value: one.lane, text: one.name })))}
    <div><label for="from">Changed from</label><input type="date" id="from" name="from" value="${asked.from}"></div>
    <div><label for="to">Changed to</label><input type="date" id="to" name="to" value="${asked.to}"></div>
    <div><button type="submit" class="button button-primary">Search</button></div>
  </form>`
}

function result(card: FoundCard, columns: readonly Column[]): Safe {
  return html`<li><a href="${cardHref(card.board, card)}">${card.title}</a>
    <p class="muted task-where"><span>${card.board}</span><span>${columnName(columns, card.lane)}</span><span>${card.source}</span><span>${named(card)}</span><span>changed ${card.changedAt.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</span>${cardState(card)}</p>
    ${details(card)}</li>`
}

function pager(asked: Asked, current: number, pages: number): Safe {
  if (pages <= 1) return html``
  const to = (number: number, label: string): Safe => {
    const query = new URLSearchParams(Object.entries(asked).filter(([, value]) => value !== ''))
    query.set('page', String(number))
    return html`<a href="/tasks/search?${query.toString()}">${label}</a>`
  }
  return html`<nav class="actions-row" aria-label="Pages">${current > 1 ? to(current - 1, 'Newer') : ''}<span class="muted">Page ${current} of ${pages}</span>${current < pages ? to(current + 1, 'Older') : ''}</nav>`
}

export async function taskSearchPage(ctx: RequestContext): Promise<HandlerResult> {
  const asked = Object.fromEntries(FILTERS.map((name) => [name, (ctx.query.get(name) ?? '').replace(/\0/g, '').trim().slice(0, 200)])) as Asked
  const current = Math.max(1, Math.floor(Number(ctx.query.get('page'))) || 1)
  const [layouts, sources, found] = await Promise.all([
    readColumns(ctx.pool, ctx.workspaceId),
    listSources(ctx.pool, ctx.workspaceId),
    searchCards(ctx.pool, ctx.workspaceId, search(asked, current)),
  ])
  const columnsOf = (board: string): Column[] => arranged(layouts.get(board) ?? [])
  const list = found.cards.length === 0
    ? html`<p class="muted">No cards match.</p>`
    : html`<ul class="task-list">${found.cards.map((card) => result(card, columnsOf(card.board)))}</ul>`
  const body = html`${filterForm(asked, [...layouts.keys()], sources, columnsOf(asked.board))}
    <h2>${found.total} ${found.total === 1 ? 'card' : 'cards'}</h2>${list}${pager(asked, current, Math.ceil(found.total / PAGE_SIZE))}`
  return pageResult(page({ title: 'Search cards', csrf: ctx.csrf, crumbs: [{ href: '/tasks', label: 'Tasks' }] }, body))
}
