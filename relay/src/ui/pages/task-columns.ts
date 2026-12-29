/**
 * A board's columns: rename them, show each on the board or only as a link,
 * and move them up or down. One form and no scripts: a move button saves the
 * whole form with that one move.
 */

import { COLUMN_NAME_MAX, DEFAULT_COLUMNS, ON_OWNER, arranged, readColumns, saveColumns, type Column } from '../../board/columns.js'
import { scrubSecrets } from '../../secrets/scrubber.js'
import { notFound, pageResult, type HandlerResult, type RequestContext } from '../context.js'
import { csrfField, html, page, type Flash, type Safe } from '../html.js'

const href = (board: string): string => `/tasks/columns?board=${encodeURIComponent(board)}`

function row(column: Column, at: number, count: number): Safe {
  const { lane, name } = column
  const move = (way: 'up' | 'down', label: string): Safe =>
    html`<button type="submit" class="button" name="move" value="${way}:${lane}">${label}<span class="visually-hidden"> ${name}</span></button>`
  const onBoard = ON_OWNER.includes(lane)
    ? html`<input type="hidden" name="shown_${lane}" value="1"><span class="muted">Always on the board</span>`
    : html`<input type="checkbox" id="shown_${lane}" name="shown_${lane}" value="1"${column.shown ? html` checked` : ''}> <label class="inline" for="shown_${lane}">On the board<span class="visually-hidden">: ${name}</span></label>`
  return html`<li class="column-row"><input type="hidden" name="lane" value="${lane}">
    <label class="visually-hidden" for="name_${lane}">Name of ${DEFAULT_COLUMNS.find((one) => one.lane === lane)?.name ?? lane}</label>
    <input type="text" id="name_${lane}" name="name_${lane}" value="${name}" maxlength="${COLUMN_NAME_MAX}">
    <span class="column-shown">${onBoard}</span>
    <span class="column-moves">${at > 0 ? move('up', 'Up') : ''}${at < count - 1 ? move('down', 'Down') : ''}</span></li>`
}

/** The form, or nothing for a board that does not exist. */
async function view(ctx: RequestContext, board: string, status = 200, flash?: Flash): Promise<HandlerResult> {
  const stored = (await readColumns(ctx.pool, ctx.workspaceId)).get(board)
  const crumbs = [{ href: '/tasks', label: 'Tasks' }]
  if (stored === undefined) return notFound(page({ title: 'No such board', csrf: ctx.csrf, crumbs }, html`<p>Go back to <a href="/tasks">Tasks</a>.</p>`))
  const columns = arranged(stored)
  // The first button of a form is the one Enter presses, so Save comes before any move.
  const save = html`<div class="actions-row"><button type="submit" class="button button-primary">Save</button></div>`
  const body = html`<form method="post" action="/tasks/columns">${csrfField(ctx.csrf)}
    <input type="hidden" name="board" value="${board}"><input type="hidden" name="seen" value="${JSON.stringify(stored)}">
    ${save}<ul class="task-list">${columns.map((one, at) => row(one, at, columns.length))}</ul></form>`
  return pageResult(page({ title: `Columns of ${board}`, csrf: ctx.csrf, crumbs, ...(flash ? { flash } : {}) }, body), status === 200 ? 'shown' : 'refused', status)
}

export async function taskColumnsPage(ctx: RequestContext): Promise<HandlerResult> {
  return view(ctx, ctx.query.get('board') ?? '')
}

/** The columns as the form has them, or nothing unless it names each of the eight once. */
function sent(form: URLSearchParams): Column[] | undefined {
  const lanes = form.getAll('lane')
  if (lanes.length !== DEFAULT_COLUMNS.length) return undefined
  const columns = lanes.flatMap((lane) => {
    const known = DEFAULT_COLUMNS.find((one) => one.lane === lane)
    if (known === undefined) return []
    const name = scrubSecrets((form.get(`name_${lane}`) ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, COLUMN_NAME_MAX)
    return [{ lane: known.lane, name: name || known.name, shown: form.get(`shown_${lane}`) === '1' }]
  })
  return new Set(columns.map((one) => one.lane)).size === DEFAULT_COLUMNS.length ? columns : undefined
}

/** `up:<lane>` or `down:<lane>` swaps that column with its neighbour. */
function moved(columns: readonly Column[], move: string): Column[] {
  const [way, lane] = move.split(':')
  const at = columns.findIndex((one) => one.lane === lane)
  const to = way === 'up' ? at - 1 : at + 1
  const next = [...columns]
  const [one, other] = [next[at], next[to]]
  if (one !== undefined && other !== undefined) [next[at], next[to]] = [other, one]
  return next
}

/** The layout the form was drawn from; anything unreadable counts as outdated. */
function seenColumns(text: string): Column[] | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) ? (value as Column[]) : undefined
  } catch {
    return undefined
  }
}

export async function saveTaskColumnsAction(ctx: RequestContext): Promise<HandlerResult> {
  const board = ctx.form.get('board') ?? ''
  const columns = sent(ctx.form)
  const error = (status: number, text: string): Promise<HandlerResult> => view(ctx, board, status, { kind: 'error', text })
  if (columns === undefined) return error(400, 'The form was not complete. Nothing was saved.')
  if (columns.some((one) => ON_OWNER.includes(one.lane) && !one.shown)) return error(400, 'Needs you and Ready for you are always on the board. Nothing was saved.')
  const seen = seenColumns(ctx.form.get('seen') ?? '')
  const move = ctx.form.get('move')
  const next = move === null ? columns : moved(columns, move)
  if (seen === undefined || (await saveColumns(ctx.pool, ctx.workspaceId, board, next, seen)) === 'stale')
    return error(409, 'These columns changed since this page was opened. Nothing was saved. Make your change again.')
  return { kind: 'redirect', location: move === null ? '/tasks' : href(board), outcome: 'columns saved' }
}
