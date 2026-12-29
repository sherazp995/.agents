import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { putCards, takeCard, type Card } from '../../src/board/store.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { closePool, createPool } from '../../src/db/pool.js'
import { getTestDatabaseUrl } from '../support/database.js'
import { uiHarness } from './harness.js'

const card = (key: string, extra: Partial<Card>): Card => ({ key, lane: 'working', title: `Title ${key}`, link: null, facts: [], stages: [], ...extra })

describe('the Tasks page', () => {
  let pool: Pool

  beforeAll(async () => {
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl)
    await applyMigrations(pool, 'src/db/migrations')
  })

  afterAll(async () => {
    await closePool(pool)
  })

  it('shows open cards in columns, needs you first, the long lists one click away, with only https links and escaped text', async () => {
    const h = await uiHarness(pool)
    try {
      const { cookie } = await h.login()
      expect((await h.send('GET', '/tasks', { cookie })).body).toContain('No task board yet')
      await putCards(pool, h.workspaceId, 'work', 'run', {
        publisher: 'mbp', revision: 1, running: true, complete: true,
        cards: [
          card('building', { facts: [{ name: 'Why', value: '<b>being built</b>' }, { name: 'Bad', value: 'plain', url: 'javascript:alert(1)' }, { name: '', value: 'bare' }] }),
          card('split', { lane: 'needs_you', stages: [{ title: 'first stage', state: 'question' }], link: 'https://example.test/1' }),
          card('old', { lane: 'done', facts: [{ name: 'PR', value: '#2', url: 'https://example.test/2' }] }),
          card('later', { lane: 'todo' }),
        ],
      })
      const reply = await h.send('GET', '/tasks', { cookie })
      const headings = [...reply.body.matchAll(/<h2>([^<]+) <span/g)].map((found) => found[1])
      expect(headings).toEqual(['Needs you', 'Working'])
      for (const key of ['building', 'split']) expect(reply.body).toContain(`<h3><a href="/tasks?board=work&amp;source=run&amp;card=${key}">Title ${key}</a></h3>`)
      expect(reply.body).toContain('>1 sub-task<')
      expect(reply.body).not.toContain('first stage')
      expect(reply.body).not.toContain('Title old')
      expect([...reply.body.matchAll(/href="\/tasks\/search\?board=work&amp;column=(\w+)"/g)].map((found) => found[1])).toEqual(['todo', 'done'])
      expect(reply.body).toContain('<a href="/tasks/columns?board=work">Columns')
      expect(reply.body).toContain('&lt;b&gt;being built')
      expect(reply.body).toContain('<span class="muted">Bad</span> plain')
      expect(reply.body).toContain('<li>bare</li>')
      expect(reply.body).toContain('<p class="muted task-where"><span>building</span></p>')
      expect(reply.body).not.toContain('javascript:')
      expect(reply.body).toContain('<a href="https://example.test/1" rel="noreferrer">Ticket')
      expect(reply.body).toContain('<meta http-equiv="refresh" content="30;url=/tasks?auto=1">')
      expect(reply.body).toContain('run on')
      const done = await h.send('GET', '/tasks/search?board=work&column=done', { cookie })
      expect(done.body).toContain('Title old')
      expect(done.body).toContain('<a href="https://example.test/2" rel="noreferrer">#2')
      expect(done.body).not.toContain('Title later')
      expect(done.body).not.toContain('http-equiv="refresh"')
      await putCards(pool, h.workspaceId, 'work', 'hand', { publisher: null, revision: 1, running: false, complete: false, cards: [card('building', { title: 'Mine' })] })
      expect((await h.send('GET', '/tasks', { cookie })).body).toContain('<span>hand</span><span>building</span>')
    } finally {
      await h.server.close()
    }
  })

  it('gives each card a page, with links to its sub-tasks and back to the task it is part of', async () => {
    const h = await uiHarness(pool)
    try {
      const { cookie } = await h.login()
      await putCards(pool, h.workspaceId, 'work', 'run', {
        publisher: null, revision: 1, running: false, complete: true,
        cards: [
          card('whole', { lane: 'needs_you', facts: [{ name: '', value: 'two parts' }], stages: [{ title: 'first', state: 'done', key: 'part one/a' }, { title: 'second', state: 'not made yet' }] }),
          card('part one/a', { lane: 'done', label: 'repo#7' }),
        ],
      })
      await putCards(pool, h.workspaceId, 'work', 'other', { publisher: null, revision: 1, running: false, complete: true, cards: [card('part one/a', { title: 'Another source' })] })
      const whole = (await h.send('GET', '/tasks?board=work&source=run&card=whole', { cookie })).body
      expect(whole).toContain('<h1>Title whole</h1>')
      expect(whole).toContain('<li>two parts</li>')
      expect(whole).toContain('<span>Needs you</span><span>run</span><span>whole</span>')
      expect(whole).toContain('<a href="/tasks?board=work&amp;source=run&amp;card=part%20one%2Fa">first</a>')
      expect(whole).toContain('<span>second</span>')
      expect(whole).not.toContain('http-equiv="refresh"')
      const part = (await h.send('GET', '/tasks?board=work&source=run&card=part%20one%2Fa', { cookie })).body
      expect(part).toContain('<h1>Title part one/a</h1>')
      expect(part).toContain('<span>run</span><span>repo#7</span>')
      expect(part).toContain('Part of <a href="/tasks?board=work&amp;source=run&amp;card=whole">Title whole</a>')
      const gone = (await h.send('GET', '/tasks?board=work&source=run&card=gone', { cookie })).body
      expect(gone).toContain('<p role="status">That card is no longer on the board.</p>')
      expect(gone).toContain('<h2>Needs you')
      expect((await h.send('GET', '/tasks', { cookie })).body).not.toContain('no longer on the board')
    } finally {
      await h.server.close()
    }
  })

  it('shows three cards in a column and the rest behind a link, but every card that waits on the owner', async () => {
    const h = await uiHarness(pool)
    try {
      const { cookie } = await h.login()
      const cards = [...Array.from({ length: 7 }, (_, n) => card(`w${n}`, {})), ...Array.from({ length: 7 }, (_, n) => card(`n${n}`, { lane: 'needs_you' })), ...Array.from({ length: 7 }, (_, n) => card(`r${n}`, { lane: 'ready' }))]
      await putCards(pool, h.workspaceId, 'work', 'run', { publisher: null, revision: 1, running: true, complete: true, cards })
      const board = (await h.send('GET', '/tasks', { cookie })).body
      expect([...board.matchAll(/>Title n\d</g)]).toHaveLength(7)
      expect([...board.matchAll(/>Title r\d</g)]).toHaveLength(7)
      expect([...board.matchAll(/>Title w\d</g)]).toHaveLength(3)
      expect(board).toContain('<a href="/tasks/search?board=work&amp;column=working">4 more')
      const rest = (await h.send('GET', '/tasks/search?board=work&column=working', { cookie })).body
      expect([...rest.matchAll(/>Title w\d</g)]).toHaveLength(7)
      expect(rest).toContain('aria-label="Breadcrumb"')
    } finally {
      await h.server.close()
    }
  })

  it('lists every kept card on the search page, filtered by its address, with pages that keep the filters', async () => {
    const h = await uiHarness(pool)
    try {
      const { cookie } = await h.login()
      expect((await h.send('GET', '/tasks/search', {})).status).toBe(401)
      const many = Array.from({ length: 51 }, (_, n) => card(`old${n}`, { lane: 'done', title: `<i>Old</i> ${n}` }))
      await putCards(pool, h.workspaceId, 'work', 'run', { publisher: null, revision: 1, running: false, complete: true, cards: [...many, card('live', {})] })
      await putCards(pool, h.workspaceId, 'work', 'run', { publisher: null, revision: 2, running: false, complete: true, cards: many })
      const all = (await h.send('GET', '/tasks/search', { cookie })).body
      expect(all).toContain('<h2>52 cards</h2>')
      expect(all).toContain('<span>left the list</span>')
      expect(all).toContain('&lt;i&gt;Old&lt;/i&gt;')
      expect(all).not.toContain('<i>Old')
      expect(all).toContain('<a href="/tasks/search?page=2">Older</a>')
      const second = (await h.send('GET', '/tasks/search?board=work&column=done&words=old&page=2', { cookie })).body
      expect(second).toContain('<h2>51 cards</h2>')
      expect(second).toContain('<a href="/tasks/search?words=old&amp;board=work&amp;column=done&amp;page=1">Newer</a>')
      expect(second).toContain('<option value="done" selected>Done</option>')
      const none = (await h.send('GET', '/tasks/search?from=2000-01-01&to=2000-01-02', { cookie })).body
      expect(none).toContain('No cards match.')
      const odd = await h.send('GET', '/tasks/search?page=1e300&words=old%00', { cookie })
      expect([odd.status, odd.body.includes('No cards match.')]).toEqual([200, true])
      // A card the board no longer lists still has its page.
      expect((await h.send('GET', '/tasks?board=work&source=run&card=live', { cookie })).body).toContain('<h1>Title live</h1>')
    } finally {
      await h.server.close()
    }
  })

  it('renames, hides and moves a board\'s columns, and refuses an unsigned, unprotected, outdated or locked change', async () => {
    const h = await uiHarness(pool)
    try {
      const { cookie, csrf } = await h.login()
      await putCards(pool, h.workspaceId, 'work', 'run', { publisher: null, revision: 1, running: false, complete: true, cards: [card('a', { lane: 'done' })] })
      const lanes = ['needs_you', 'working', 'ci', 'waiting', 'ready', 'todo', 'done', 'handed_back']
      const form = (extra: Record<string, string> = {}, seen = '[]'): Record<string, string | string[]> => ({
        csrf, board: 'work', seen, lane: lanes,
        ...Object.fromEntries(lanes.map((lane) => [`name_${lane}`, ''])),
        ...Object.fromEntries(['needs_you', 'working', 'ci', 'waiting', 'ready'].map((lane) => [`shown_${lane}`, '1'])),
        ...extra,
      })
      const open = (await h.send('GET', '/tasks/columns?board=work', { cookie })).body
      expect(open).toContain('name="seen" value="[]"')
      expect(open).toContain('<input type="text" id="name_done" name="name_done" value="Done" maxlength="30">')
      expect(open).not.toContain('id="shown_needs_you"')
      expect((await h.send('GET', '/tasks/columns?board=none', { cookie })).status).toBe(404)
      expect((await h.send('POST', '/tasks/columns', { form: form() })).status).toBe(401)
      expect((await h.send('POST', '/tasks/columns', { cookie, form: { ...form(), csrf: 'wrong' } })).status).toBe(403)
      expect((await h.send('POST', '/tasks/columns', { cookie, origin: 'http://elsewhere.test', form: form() })).status).toBe(403)
      const hidden = await h.send('POST', '/tasks/columns', { cookie, form: form({ shown_needs_you: '0' }) })
      expect([hidden.status, hidden.body.includes('always on the board')]).toEqual([400, true])
      expect((await h.send('POST', '/tasks/columns', { cookie, form: { ...form(), lane: lanes.slice(1) } })).status).toBe(400)

      const saved = await h.send('POST', '/tasks/columns', { cookie, form: form({ name_done: '<Shipped>', shown_done: '1', move: 'up:done' }) })
      expect([saved.status, saved.headers.location]).toEqual([303, '/tasks/columns?board=work'])
      const board = (await h.send('GET', '/tasks', { cookie })).body
      expect(board).toContain('<h2>&lt;Shipped&gt; <span class="muted">1</span></h2>')
      expect((await h.send('GET', '/tasks/columns?board=work', { cookie })).body.indexOf('name_done')).toBeLessThan(
        (await h.send('GET', '/tasks/columns?board=work', { cookie })).body.indexOf('name_todo'),
      )
      // The page opened before that save is outdated now.
      const late = await h.send('POST', '/tasks/columns', { cookie, form: form({ name_done: 'Late' }) })
      expect([late.status, late.body.includes('changed since')]).toEqual([409, true])
      expect((await h.send('GET', '/tasks', { cookie })).body).not.toContain('Late')
    } finally {
      await h.server.close()
    }
  })

  it('does not count or log its own reload as the owner being there', async () => {
    const h = await uiHarness(pool)
    try {
      const { cookie } = await h.login()
      const idle = async (): Promise<number> =>
        (await pool.query<{ at: Date }>('SELECT idle_expires_at AS at FROM web_sessions WHERE workspace_id = $1', [h.workspaceId])).rows[0]!.at.getTime()
      const age = () => pool.query("UPDATE web_sessions SET idle_expires_at = idle_expires_at - interval '1 hour' WHERE workspace_id = $1", [h.workspaceId])
      await age()
      const before = await idle()
      const logged = async (): Promise<number> =>
        (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_entries WHERE workspace_id = $1', [h.workspaceId])).rows[0]!.n
      const count = await logged()
      expect((await h.send('GET', '/tasks?auto=1', { cookie })).status).toBe(200)
      expect([await idle(), await logged()]).toEqual([before, count])
      await h.send('GET', '/tasks', { cookie })
      expect(await idle()).toBeGreaterThan(before)
      expect(await logged()).toBe(count + 1)
      // Only the board's own reload: the mark on any other address changes nothing.
      for (const url of ['/projects?auto=1', '/tasks?board=work&auto=1']) await h.send('GET', url, { cookie })
      expect(await logged()).toBe(count + 3)
    } finally {
      await h.server.close()
    }
  })

  it('shows a taken card under Working with who took it, and a run badge only where a program publishes', async () => {
    const h = await uiHarness(pool)
    try {
      const { cookie } = await h.login()
      await putCards(pool, h.workspaceId, 'work', 'jira', { publisher: null, revision: 1, running: false, complete: true, cards: [card('A-1', { lane: 'todo' })] })
      await takeCard(pool, h.workspaceId, 'work', 'jira', 'A-1', 'the other mac')
      const board = (await h.send('GET', '/tasks', { cookie })).body
      expect(board).toMatch(/<h2>Working[\s\S]*Title A-1[\s\S]*taken by the other mac/)
      expect(board).not.toContain('list=todo')
      expect(board).not.toMatch(/run (on|off)/)
      expect((await h.send('GET', '/tasks?board=work&source=jira&card=A-1', { cookie })).body).toContain('taken by the other mac')
    } finally {
      await h.server.close()
    }
  })

  it('needs a signed-in owner', async () => {
    const h = await uiHarness(pool)
    try {
      expect((await h.send('GET', '/tasks')).status).toBe(401)
    } finally {
      await h.server.close()
    }
  })
})
