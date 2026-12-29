import type { TeamHooks } from '../../src/teams/types.js'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { closePool, createPool } from '../../src/db/pool.js'
import { applyMigrations, newestMigrationName } from '../../src/db/migrate.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import { createLogger } from '../../src/obs/logger.js'
import { processGroupAlive, spawnGated } from '../../src/process/gated-spawn.js'
import { acquireLease, addNote, intakeMention, loadTask, PAUSED_NOTE, pinReminderTask, renewLease, updateTask, type AutonomousTask } from '../../src/autonomous/store.js'
import { downloadTaskFiles, type FileFetch } from '../../src/autonomous/files.js'
import { claimRead, createScheduler, CUT_OFF_NOTE, INTERRUPTED_NOTE, pauseAutonomousTask, stopAutonomousTask, type SchedulerDeps, type SchedulerEffects, type TurnRequestContext, type TurnResult } from '../../src/autonomous/scheduler.js'
import { missingFolderText, placeTaskTurn, repositoryFallbackText } from '../../src/autonomous/runtime.js'
import type { FailoverGate } from '../../src/failover/types.js'
import type { TurnOutcome } from '../../src/autonomous/worker.js'
import { getTestDatabaseUrl } from '../support/database.js'
import { useTestRelayHome } from '../support/relay-home.js'
import { wrapUntrusted } from '../../src/agent/untrusted.js'
import { routeAutonomousEvent, type RouterDeps } from '../../src/autonomous/router.js'
import type { ChatEvent } from '../../src/chat/contract.js'
import { waitingMessages } from '../../src/live/control.js'
import { deliverSharedReply } from '../../src/live/shared-thread.js'
import { attachSessionToEngineChat, findActiveSession, findOrCreateSession, shareSession } from '../../src/sessions/store.js'

function outcome(value: TurnOutcome): TurnResult {
  return { kind: 'outcome', outcome: value, accountKey: 'claude', runId: randomUUID(), notes: [] }
}

const reply = (text = 'reply text'): TurnResult => outcome({ kind: 'reply', text, sessionId: 'sess-1' })

describe('autonomous scheduler', () => {
  let pool: Pool
  let restoreHome: () => void

  beforeAll(async () => {
    restoreHome = useTestRelayHome()
    const databaseUrl = await getTestDatabaseUrl()
    if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('refusing a non-test database')
    pool = createPool(databaseUrl)
    await applyMigrations(pool, 'src/db/migrations')
  })

  afterAll(async () => {
    restoreHome()
    await closePool(pool)
  })


  async function newTask(text = 'fix the login bug', inWorkspace?: string): Promise<{ workspaceId: string; task: AutonomousTask; say: (text: string) => Promise<void> }> {
    const workspaceId = inWorkspace ?? (await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`))
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'Requester', ['member'])
    const threadRef = `slack:C1:${randomUUID()}`
    const intake = (message: string, ts: string) =>
      intakeMention(pool, {
        workspaceId,
        principalId,
        adapter: 'slack',
        threadRef,
        event: { id: `C1:${randomUUID()}`, principalId, text: message, ref: { channel: 'C1', message: ts }, fileIds: [], receivedAt: new Date().toISOString() },
        replyRef: { channel: 'C1', thread: '1.1' },
        files: [],
      })
    const result = await intake(text, '1.1')
    if (result.kind !== 'created') throw new Error('expected a new task')
    // A later message in the same thread.
    const say = async (message: string): Promise<void> => {
      await intake(message, `1.${Date.now()}`)
    }
    return { workspaceId, task: result.task, say }
  }

  type Harness = {
    effects: SchedulerEffects
    turns: TurnRequestContext[]
    posts: string[]
    /** The `after` each post named, in order; undefined for a post that waits on nothing. */
    after: (string | undefined)[]
    /** Whether each post was sent as agent Markdown. */
    markdown: boolean[]
    cleaned: string[]
  }

  function harness(turns: ((context: TurnRequestContext) => Promise<TurnResult>)[], overrides: Partial<SchedulerEffects> = {}): Harness {
    const h: Harness = { turns: [], posts: [], after: [], markdown: [], cleaned: [], effects: undefined as never }
    h.effects = {
      async runTurn(context) {
        h.turns.push(context)
        const next = turns.shift()
        if (!next) throw new Error('no scripted turn left')
        return next(context)
      },
      downloadFiles: async () => [],
      settleApprovals: async () => undefined,
      async cleanupStopped(task) {
        h.cleaned.push(task.id)
      },
      sweep: async () => undefined,
      ...overrides,
    }
    return h
  }

  function scheduler(workspaceId: string, h: Harness, options: { engaged?: () => boolean; leaseTtlMs?: number; tickMs?: number; team?: TeamHooks } = {}) {
    return createScheduler(schedulerDeps(workspaceId, h, options))
  }

  function schedulerDeps(workspaceId: string, h: Harness, options: { engaged?: () => boolean; leaseTtlMs?: number; tickMs?: number; team?: TeamHooks } = {}): SchedulerDeps {
    return {
      pool,
      workspaceId,
      owner: `test-${randomUUID()}`,
      post: async (action) => {
        if (action.kind === 'post') h.posts.push(action.text)
        if (action.kind === 'post') h.markdown.push(action.markdown === true)
        if (action.kind === 'post') h.after.push(action.after)
        return `dispatch-${h.posts.length}`
      },
      replyRef: async () => ({ channel: 'C1', thread: '1.1' }),
      isKillSwitchEngaged: async () => options.engaged?.() ?? false,
      effects: h.effects,
      log: createLogger('fatal'),
      ...(options.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
      ...(options.tickMs !== undefined ? { tickMs: options.tickMs } : {}),
      ...(options.team !== undefined ? { team: options.team } : {}),
    }
  }

  function teamSpy(): TeamHooks & { calls: string[] } {
    const calls: string[] = []
    const record = (name: string) => async () => {
      calls.push(name)
    }
    return { calls, tick: record('tick'), killAll: record('killAll'), recover: record('recover'), stop: record('stop'), stopTask: async (taskId: string) => void calls.push(`stopTask:${taskId}`), setPaused: (paused: boolean) => void calls.push(`paused:${paused}`), busy: () => false }
  }

  it('strips the status line before posting and saves it only when no newer message waits', async () => {
    const { workspaceId, say } = await newTask()
    const status = async () => (await pool.query('SELECT state, note FROM thread_status WHERE workspace_id = $1', [workspaceId])).rows[0]
    const h = harness([
      async () => {
        await say('one more thing')
        return reply('Done.\n[[relay-status: finished]]')
      },
      async () => reply('Which branch?\n[[relay-status: needs-you | Which branch?]]'),
    ])
    const s = scheduler(workspaceId, h)

    await s.tick()
    expect(await status()).toEqual({ state: 'working', note: '' })
    await s.tick()

    expect(h.posts).toEqual(['Done.', 'Which branch?'])
    expect(await status()).toEqual({ state: 'needs_you', note: 'Which branch?' })
  })

  it('saves the chat at its start, and after Relay stops mid-turn tells the same chat to carry on', async () => {
    const { workspaceId, task } = await newTask()
    let started: () => void = () => {}
    const running = new Promise<void>((resolve) => (started = resolve))
    const h = harness([
      async (context) => {
        context.onSession?.({ sessionId: 'sess-early', accountKey: 'claude' })
        started()
        await new Promise((resolve) => context.signal.addEventListener('abort', resolve))
        return outcome({ kind: 'stopped' })
      },
      async () => reply('carried on'),
    ])
    const s = scheduler(workspaceId, h)
    void s.tick()
    await running
    await s.stop()
    expect(await loadTask(pool, task.id)).toMatchObject({ engineSessionId: 'sess-early', pendingNotes: [CUT_OFF_NOTE] })

    await scheduler(workspaceId, h).tick()
    expect(h.turns[1]?.task.engineSessionId).toBe('sess-early')
    expect(h.turns[1]?.prompt).toContain(CUT_OFF_NOTE)
    expect(h.posts).toEqual(['carried on'])
  })

  it('once retired starts nothing new, while the running turn still posts its reply', async () => {
    const { workspaceId, task } = await newTask()
    let release: () => void = () => {}
    let started: () => void = () => {}
    const running = new Promise<void>((resolve) => (started = resolve))
    const h = harness([
      async () => {
        started()
        await new Promise<void>((resolve) => (release = resolve))
        return reply('finished after the handover')
      },
    ])
    const s = scheduler(workspaceId, h)
    void s.tick()
    await running
    await s.retire()
    expect(s.busy()).toBe(true)

    // Something new for the task: only a scheduler that still starts turns would run it.
    await pool.query(`UPDATE autonomous_tasks SET pending_notes = '["later"]', next_wakeup_at = now() WHERE id = $1`, [task.id])
    release()
    while (s.busy()) await new Promise((resolve) => setTimeout(resolve, 20))
    await s.tick()
    expect([h.turns.length, h.posts]).toEqual([1, ['finished after the handover']])
  })

  it("leaves a run claimed by a live daemon alone at start, and recovers a dead one's", async () => {
    const { workspaceId, task } = await newTask()
    const other = spawn('bash', ['-c', 'exec -a relay-orchestrator sleep 30'], { stdio: 'ignore' })
    await new Promise((resolve) => setTimeout(resolve, 500))
    await pool.query(`UPDATE autonomous_tasks SET lease_owner = $2, lease_expires_at = now() + interval '1 minute', worker_pid = 999999, worker_pgid = 999999, next_wakeup_at = NULL WHERE id = $1`, [task.id, `relay-${other.pid}`])
    const startOne = async () => {
      const s = scheduler(workspaceId, harness([]))
      await s.start()
      await s.stop()
      return loadTask(pool, task.id)
    }
    expect(await startOne()).toMatchObject({ pendingNotes: [], leaseOwner: `relay-${other.pid}`, workerPgid: 999999 })

    other.kill('SIGKILL')
    await new Promise((resolve) => other.once('exit', resolve))
    await scheduler(workspaceId, harness([])).tick()
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingNotes: [CUT_OFF_NOTE], workerPgid: null })
  })

  it("calls the team's hooks: recover at start, tick each pass, killAll on the kill switch (with Stop's cleanup per task), stop at shutdown", async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([])
    const team = teamSpy()
    let engaged = false
    const s = scheduler(workspaceId, h, { team, engaged: () => engaged })
    await s.start()
    await s.tick()
    expect(team.calls).toContain('recover')
    expect(team.calls.indexOf('recover')).toBeLessThan(team.calls.indexOf('tick'))
    engaged = true
    await s.tick()
    expect(team.calls).toContain('killAll')
    expect(h.cleaned).toContain(task.id)
    await s.stop()
    expect(team.calls.at(-1)).toBe('stop')
  })

  it('runs a turn on the new message, posts the reply as is and parks', async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([async () => reply('Fixed it, *tests pass*.')])

    await scheduler(workspaceId, h).tick()

    expect(h.turns[0]?.prompt).toContain('fix the login bug')
    expect(h.posts).toEqual(['Fixed it, *tests pass*.'])
    expect(h.markdown).toEqual([true])
    expect(h.after).toEqual([undefined])
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingEvents: [], nextWakeupAt: null, engineSessionId: 'sess-1', accountKey: 'claude' })
  })

  it('posts a reply too long for one Slack message in parts, each after the one before', async () => {
    const { workspaceId } = await newTask()
    const paragraph = 'word '.repeat(1000).trim()
    const long = Array.from({ length: 6 }, () => paragraph).join('\n\n')
    const h = harness([async () => reply(long)])

    await scheduler(workspaceId, h).tick()

    expect(h.posts.length).toBeGreaterThan(1)
    expect(h.posts.join('\n\n')).toBe(long)
    expect(h.after).toEqual([undefined, ...h.posts.slice(1).map((_, index) => `dispatch-${index + 1}`)])
    expect(h.markdown.every(Boolean)).toBe(true)
  })

  it('posts each reply the running turn hands out before the turn ends, in order, and records the session with the first', async () => {
    const { workspaceId, task } = await newTask('ping the subagent')
    const midTurn: (AutonomousTask | null | undefined)[] = []
    const h = harness([
      async (context) => {
        context.onReply?.({ text: 'Started a subagent.', sessionId: 'sess-1', read: [], accountKey: 'claude' })
        const deadline = Date.now() + 3000
        while (h.posts.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
        midTurn.push(await loadTask(pool, task.id))
        context.onReply?.({ text: 'Subagent says PONG.', sessionId: 'sess-1', read: [], accountKey: 'claude' })
        return reply('')
      },
    ])

    await scheduler(workspaceId, h).tick()

    expect(midTurn[0]).toMatchObject({ pendingEvents: [], engineSessionId: 'sess-1', accountKey: 'claude' })
    expect(h.posts).toEqual(['Started a subagent.', 'Subagent says PONG.'])
    expect(h.after).toEqual([undefined, 'dispatch-1'])
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingEvents: [], nextWakeupAt: null, engineSessionId: 'sess-1' })
  })

  it("consumes the turn's notes once, so a note added after a mid-turn reply stays for the next turn", async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([
      async (context) => {
        context.onReply?.({ text: 'On it.', sessionId: 'sess-1', read: [], accountKey: 'claude' })
        const deadline = Date.now() + 3000
        while (h.posts.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
        await addNote(pool, context.lease, 'Approved. Run it again now: git push')
        return reply('Done.')
      },
    ], {
      settleApprovals: async (_task, lease) => {
        if (h.turns.length === 0) await addNote(pool, lease, 'Denied: git push --force')
      },
    })

    await scheduler(workspaceId, h).tick()

    expect(h.turns[0]?.prompt).toContain('Denied: git push --force')
    expect(h.posts).toEqual(['On it.', 'Done.'])
    expect((await loadTask(pool, task.id))?.pendingNotes).toEqual(['Approved. Run it again now: git push'])
  })

  it('keeps a mid-turn reply whose post failed and posts it, in order, with the next one', async () => {
    const { workspaceId } = await newTask()
    const h = harness([
      async (context) => {
        context.onReply?.({ text: 'First.', sessionId: 'sess-1', read: [], accountKey: 'claude' })
        context.onReply?.({ text: 'Second.', sessionId: 'sess-1', read: [], accountKey: 'claude' })
        return reply('')
      },
    ])
    const deps = schedulerDeps(workspaceId, h)
    const post = deps.post
    let calls = 0
    deps.post = async (action, executor) => {
      calls += 1
      if (calls === 1) throw new Error('outbox down')
      return post(action, executor)
    }

    await createScheduler(deps).tick()

    expect(h.posts).toEqual(['First.\n\nSecond.'])
  })

  it('still posts a kept mid-turn reply when the turn is then stopped', async () => {
    const { workspaceId } = await newTask()
    const h = harness([
      async (context) => {
        context.onReply?.({ text: 'Half done.', sessionId: 'sess-1', read: [], accountKey: 'claude' })
        return outcome({ kind: 'stopped' })
      },
    ])
    const deps = schedulerDeps(workspaceId, h)
    const post = deps.post
    let calls = 0
    deps.post = async (action, executor) => {
      calls += 1
      if (calls === 1) throw new Error('outbox down')
      return post(action, executor)
    }

    await createScheduler(deps).tick()

    expect(h.posts).toEqual(['Half done.'])
  })

  it('sends the new message into an open terminal chat and starts no headless turn', async () => {
    const { workspaceId, task } = await newTask('check the deploy')
    const h = harness([async () => reply('should not run')])
    const delivered: string[] = []
    h.effects.deliverToOpenChat = async (_task, text) => delivered.push(text) > 0

    await scheduler(workspaceId, h).tick()

    expect(h.turns).toHaveLength(0)
    expect(delivered[0]).toContain('check the deploy')
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingEvents: [], nextWakeupAt: null })
  })

  it('tells an open chat who it works for when its channel hides names', async () => {
    const { workspaceId, task } = await newTask('check the deploy')
    const channel = (await loadTask(pool, task.id))?.pendingEvents[0]?.ref.channel ?? ''
    const h = harness([])
    const delivered: string[] = []
    h.effects.deliverToOpenChat = async (_task, text) => delivered.push(text) > 0
    h.effects.names = async () => ({ people: new Map(), channels: new Map(), principals: new Map(), hidden: new Map([[channel, { callThem: 'Hassan' }]]) })

    await scheduler(workspaceId, h).tick()

    expect(delivered[0]).toContain('call that person Hassan')
  })

  it('keeps standing through a takeover and a reopened chat, hands a waiting reply over once, and starts no second turn', async () => {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const person = (name: string) => provisionPrincipal(pool, workspaceId, 'slack', `U${randomUUID().slice(0, 8)}`, name, ['member'])
    const [owner, decider, other] = [await person('Dana'), await person('Sam'), await person('Alex')]
    const threadRef = `C1:${randomUUID()}`
    const session = async () => (await findActiveSession(pool, { workspaceId, adapter: 'slack', threadRef }))!
    const { id } = await findOrCreateSession(pool, { workspaceId, principalId: owner, adapter: 'slack', threadRef })
    await attachSessionToEngineChat(pool, id, randomUUID(), '/p')
    await shareSession(pool, id, decider)

    const router: RouterDeps = { pool, outbox: { enqueue: async () => 'queued' }, chatFolder: () => '/p', reminderFolder: () => undefined, wake: () => undefined, isOwner: async () => false, log: createLogger('fatal') }
    let open = false
    const inThread = async (principalId: string, text: string): Promise<void> => {
      const message = `${Date.now()}.${Math.floor(Math.random() * 1_000_000)}`
      const event: ChatEvent & { principalId: string } = {
        kind: 'thread_reply', adapter: 'slack', workspaceId, platformTeamId: 'T', principalId,
        ref: { channel: 'C1', thread: '1.1', message }, text: wrapUntrusted(text), files: [], raw: wrapUntrusted({}),
        receivedAt: new Date().toISOString(), mentionsBot: false, platformEventId: `C1:${message}`,
      }
      await deliverSharedReply(
        {
          pool,
          log: createLogger('fatal'),
          autonomous: { route: (routed, thread, options) => routeAutonomousEvent(router, routed, thread, options) },
          courier: async () => ({ outcome: 'not_delivered', reason: 'unused' }),
          openName: async () => (open ? 'chat-1' : null),
        },
        event,
        await session(),
        { threadRef, replyRef: { channel: 'C1', thread: '1.1' } },
      )
    }
    const h = harness([async () => reply('Picked B.')])
    const delivered: string[] = []
    h.effects.deliverToOpenChat = async (_task, text) => open && delivered.push(text) > 0

    await inThread(decider, 'B')
    await scheduler(workspaceId, h).tick()
    expect(h.turns).toHaveLength(1)

    await inThread(other, 'fyi')
    open = true
    await inThread(owner, 'go on')
    await scheduler(workspaceId, h).tick()

    expect(h.turns).toHaveLength(1)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('standing: From Dana')
    expect(delivered[0]!.split('also waiting in this thread:')).toHaveLength(2)
    expect(await waitingMessages(pool, id)).toEqual([])
  })

  it("never sends a reminder's read-only task to an open terminal chat: its own limited worker answers", async () => {
    const { workspaceId, task } = await newTask('check the deploy')
    await pool.query('UPDATE autonomous_tasks SET read_only = true WHERE id = $1', [task.id])
    const h = harness([async () => reply('Deploy is green.')])
    const delivered: string[] = []
    h.effects.deliverToOpenChat = async (_task, text) => delivered.push(text) > 0

    await scheduler(workspaceId, h).tick()

    expect(delivered).toEqual([])
    expect(h.posts).toEqual(['Deploy is green.'])
  })

  it('runs the headless turn when no open chat took the message', async () => {
    const { workspaceId, task } = await newTask('check the deploy')
    const h = harness([async () => reply('Deploy is green.')])
    h.effects.deliverToOpenChat = async () => false

    await scheduler(workspaceId, h).tick()

    expect(h.posts).toEqual(['Deploy is green.'])
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingEvents: [] })
  })

  // The 2026-11-20 re-sends: a long turn killed by a daemon restart had read and answered these messages, and the next turn got them again.
  it('consumes a message sent into the running turn with the first reply after the chat read it, so a stop does not send it again; an unread one stays', async () => {
    const { workspaceId, task, say } = await newTask('build the report')
    const sent: string[] = []
    const wait = async (done: () => boolean) => {
      const deadline = Date.now() + 3000
      while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const h = harness([
      async (context) => {
        if (context.inbox) context.inbox.send = (text) => sent.push(text) > 0
        await say('what is the reply?')
        await wait(() => sent.length === 1)
        await say('and add a chart')
        await wait(() => sent.length === 2)
        context.onReply?.({ text: 'The reply is 4.', sessionId: 'sess-1', read: [sent[0] as string], accountKey: 'claude' })
        await wait(() => h.posts.length === 1)
        return outcome({ kind: 'stopped' })
      },
    ])
    const s = scheduler(workspaceId, h, { tickMs: 20 })

    await s.tick()

    expect(h.posts).toEqual(['The reply is 4.'])
    expect((await loadTask(pool, task.id))?.pendingEvents.map((event) => event.text)).toEqual(['and add a chart'])
  })

  it('consumes the messages a failed mid-turn reply answered when the stopped turn posts it', async () => {
    const { workspaceId, task, say } = await newTask('build the report')
    const sent: string[] = []
    const h = harness([
      async (context) => {
        if (context.inbox) context.inbox.send = (text) => sent.push(text) > 0
        await say('what is the reply?')
        const deadline = Date.now() + 3000
        while (sent.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
        context.onReply?.({ text: 'The reply is 4.', sessionId: 'sess-1', read: [sent[0] as string], accountKey: 'claude' })
        return outcome({ kind: 'stopped' })
      },
    ])
    const deps = schedulerDeps(workspaceId, h, { tickMs: 20 })
    const post = deps.post
    let calls = 0
    deps.post = async (action, executor) => {
      calls += 1
      if (calls === 1) throw new Error('outbox down')
      return post(action, executor)
    }

    await createScheduler(deps).tick()

    expect(h.posts).toEqual(['The reply is 4.'])
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingEvents: [] })
  })

  it("gives the turn's prompt the saved Slack names", async () => {
    const { workspaceId } = await newTask('ask <@U1>')
    const h = harness([async () => reply('ok')], {
      names: async () => ({ self: 'UBOT', people: new Map([['U1', { name: 'Ali', isBot: false }]]), channels: new Map(), principals: new Map() }),
    })

    await scheduler(workspaceId, h).tick()

    expect(h.turns[0]?.prompt).toContain('your user id is UBOT')
    expect(h.turns[0]?.prompt).toContain('ask @Ali <@U1>')
  })

  it('sends a message that arrives mid-turn into the running turn, once, and reads it with that turn', async () => {
    const { workspaceId, task, say } = await newTask('build the report')
    const sent: string[] = []
    const h = harness([
      async (context) => {
        if (context.inbox) context.inbox.send = (text) => sent.push(text) > 0
        await say('also add a chart')
        const deadline = Date.now() + 3000
        while (sent.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
        await new Promise((resolve) => setTimeout(resolve, 100))
        return reply('Report with a chart.')
      },
    ])
    const s = scheduler(workspaceId, h, { tickMs: 20 })

    await s.tick()
    await s.tick()

    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('also add a chart')
    expect(h.turns).toHaveLength(1)
    expect(h.posts).toEqual(['Report with a chart.'])
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingEvents: [], nextWakeupAt: null })
  })

  it.each([
    ['changed since the running one started', async () => true],
    ['cannot be checked', async (): Promise<boolean> => {
      throw new Error('database is down')
    }],
  ])('holds a message for the next worker when its env %s', async (_case, envChanged) => {
    const { workspaceId, task, say } = await newTask('build the report')
    const sent: string[] = []
    const h = harness([
      async (context) => {
        if (context.inbox) context.inbox.send = (text) => sent.push(text) > 0
        await say('also add a chart')
        await new Promise((resolve) => setTimeout(resolve, 200))
        return reply('Report without the chart.')
      },
      async () => reply('Chart added.'),
    ])
    const checked: string[] = []
    h.effects.envChanged = async (changed) => {
      checked.push(changed.id)
      return envChanged()
    }
    const s = scheduler(workspaceId, h, { tickMs: 20 })

    await s.tick()

    expect(checked.length).toBeGreaterThan(0)
    expect(sent).toEqual([])
    expect((await loadTask(pool, task.id))?.pendingEvents.map((event) => event.text)).toEqual(['also add a chart'])

    await s.tick()
    expect(h.turns).toHaveLength(2)
    expect(h.posts).toEqual(['Report without the chart.', 'Chart added.'])
  })

  it('still sends a message into the running worker while its env is unchanged', async () => {
    const { workspaceId, say } = await newTask('build the report')
    const sent: string[] = []
    const h = harness([
      async (context) => {
        if (context.inbox) context.inbox.send = (text) => sent.push(text) > 0
        await say('also add a chart')
        const deadline = Date.now() + 3000
        while (sent.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
        return reply('Report with a chart.')
      },
    ])
    h.effects.envChanged = async () => false

    await scheduler(workspaceId, h, { tickMs: 20 }).tick()

    expect(sent).toHaveLength(1)
  })

  it('tells the thread once when a stored env cannot be read, keeps its messages and retries in 30 seconds', async () => {
    const { workspaceId, task } = await newTask('build the report')
    const unreadable = async (): Promise<TurnResult> => outcome({ kind: 'not_started', envUnreadable: 'This laptop cannot read the env TOKEN (on zubair).' })
    const h = harness([unreadable, unreadable, async () => reply('Report built.')])
    const s = scheduler(workspaceId, h)

    await s.tick()
    const waiting = await loadTask(pool, task.id)
    expect(waiting?.pendingEvents.map((event) => event.text)).toEqual(['build the report'])
    expect(waiting?.nextWakeupAt?.getTime()).toBeGreaterThan(Date.now() + 25_000)
    await pool.query('UPDATE autonomous_tasks SET next_wakeup_at = now() WHERE id = $1', [task.id])
    await s.tick()
    expect(h.posts).toEqual(['I have not started: This laptop cannot read the env TOKEN (on zubair). Your messages wait, and I try again every 30 seconds.'])

    await pool.query('UPDATE autonomous_tasks SET next_wakeup_at = now() WHERE id = $1', [task.id])
    await s.tick()
    expect(h.turns).toHaveLength(3)
    expect(h.posts.at(-1)).toBe('Report built.')
  })

  it("keeps a message sent into a turn that then failed pending, while the turn's own message is dropped", async () => {
    const { workspaceId, task, say } = await newTask('build the report')
    const sent: string[] = []
    const h = harness([
      async (context) => {
        if (context.inbox) context.inbox.send = (text) => sent.push(text) > 0
        await say('also add a chart')
        const deadline = Date.now() + 3000
        while (sent.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
        return outcome({ kind: 'failed', reason: 'crashed', stderrTail: '' })
      },
    ])

    await scheduler(workspaceId, h, { tickMs: 20 }).tick()

    expect(sent).toHaveLength(1)
    const after = await loadTask(pool, task.id)
    expect(after?.pendingEvents.map((event) => event.text)).toEqual(['also add a chart'])
  })

  it('keeps a file a message added while the download ran', async () => {
    const { task } = await newTask('see the attached notes')
    const pendingFile = (id: string) => ({ slackFileId: id, name: `${id}.txt`, url: `https://files.slack.com/files-pri/T1-${id}/${id}.txt`, sizeBytes: 5, status: 'pending' as const })
    await pool.query('UPDATE autonomous_tasks SET files = $2 WHERE id = $1', [task.id, JSON.stringify([pendingFile('F1')])])
    const lease = await acquireLease(pool, task.id, 'test', 60_000)
    if (!lease) throw new Error('no lease')
    const fetch: FileFetch = async () => {
      await pool.query('UPDATE autonomous_tasks SET files = files || $2::jsonb WHERE id = $1', [task.id, JSON.stringify([pendingFile('F2')])])
      return { ok: true, status: 200, body: (async function* () { yield new TextEncoder().encode('hello') })() }
    }

    await downloadTaskFiles(pool, (await loadTask(pool, task.id)) as AutonomousTask, lease, { fetch, botToken: 'xoxb-test', inboxDir: mkdtempSync(join(tmpdir(), 'relay-inbox-')) })

    const files = (await loadTask(pool, task.id))?.files ?? []
    expect(files.map((file) => [file.slackFileId, file.status])).toEqual([['F1', 'downloaded'], ['F2', 'pending']])
  })

  it('leaves a mid-turn message for the next turn when the worker takes no input', async () => {
    const { workspaceId, task, say } = await newTask('build the report')
    const h = harness([
      async () => {
        await say('also add a chart')
        await new Promise((resolve) => setTimeout(resolve, 100))
        return reply('first')
      },
      async () => reply('second'),
    ])
    const s = scheduler(workspaceId, h, { tickMs: 20 })

    await s.tick()
    await s.tick()

    expect(h.turns).toHaveLength(2)
    expect(h.turns[1]?.prompt).toContain('also add a chart')
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingEvents: [] })
  })

  it('runs again with an approval note even with no new message, and parks with nothing to do', async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([async () => reply(), async () => reply('pushed')], {
      settleApprovals: async (_task, lease) => {
        if (h.turns.length === 1) await addNote(pool, lease, 'Approved. Run it again now: git push')
      },
    })
    const s = scheduler(workspaceId, h)
    await s.tick()
    await pool.query('UPDATE autonomous_tasks SET next_wakeup_at = now() WHERE id = $1', [task.id])
    await s.tick()
    expect(h.turns[1]?.prompt).toContain('Approved. Run it again now: git push')
    await pool.query('UPDATE autonomous_tasks SET next_wakeup_at = now() WHERE id = $1', [task.id])
    await s.tick()
    expect(h.turns).toHaveLength(2)
    expect(h.posts).toEqual(['reply text', 'pushed'])
  })

  it('keeps a wakeup set during the turn, so an approval given meanwhile is not parked', async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        await pool.query('UPDATE autonomous_tasks SET next_wakeup_at = now() WHERE id = $1', [task.id])
        return reply()
      },
    ])
    await scheduler(workspaceId, h).tick()
    expect((await loadTask(pool, task.id))?.nextWakeupAt).not.toBeNull()
  })

  it('posts a failed turn once, drops its messages and parks', async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([async () => outcome({ kind: 'failed', reason: 'claude exited 1 with no result', stderrTail: '' })])
    await scheduler(workspaceId, h).tick()
    expect(h.posts).toEqual(['That turn failed: claude exited 1 with no result'])
    expect(await loadTask(pool, task.id)).toMatchObject({ pendingEvents: [], nextWakeupAt: null })
  })

  it('starts fresh on the same messages after a rejected resume', async () => {
    const { workspaceId, task } = await newTask()
    await pool.query("UPDATE autonomous_tasks SET engine_session_id = 'gone' WHERE id = $1", [task.id])
    const h = harness([async () => outcome({ kind: 'resume_rejected' })])
    await scheduler(workspaceId, h).tick()
    expect(await loadTask(pool, task.id)).toMatchObject({ engineSessionId: null, pendingEvents: [expect.anything()] })
    expect(h.posts).toEqual([])
  })

  it('runs two threads concurrently', async () => {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'R', ['member'])
    for (const ts of ['2.1', '3.1']) {
      await intakeMention(pool, {
        workspaceId,
        principalId,
        adapter: 'slack',
        threadRef: `slack:C1:${ts}:${randomUUID()}`,
        event: { id: `C1:${ts}:${randomUUID()}`, principalId, text: 'go', ref: { channel: 'C1', message: ts }, fileIds: [], receivedAt: new Date().toISOString() },
        replyRef: { channel: 'C1', thread: ts },
        files: [],
      })
    }
    let inFlight = 0
    let peak = 0
    const slow = async (): Promise<TurnResult> => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 100))
      inFlight -= 1
      return reply()
    }
    await scheduler(workspaceId, harness([slow, slow])).tick()
    expect(peak).toBe(2)
  })

  it('discards the reply of a holder whose lease was taken over during the turn', async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([
      async (context) => {
        // Another holder takes the lease: the generation moves on.
        await pool.query('UPDATE autonomous_tasks SET lease_generation = lease_generation + 1, lease_owner = $2 WHERE id = $1', [context.task.id, 'other'])
        await new Promise((resolve) => setTimeout(resolve, 1300))
        return reply()
      },
    ])
    await scheduler(workspaceId, h, { leaseTtlMs: 3000 }).tick()
    expect(h.posts).toEqual([])
    expect((await loadTask(pool, task.id))?.pendingEvents).toHaveLength(1)
  })

  /** Fails only the renewals of running turns; every other query still reaches the database. */
  function failTaskRenewals(): { mockRestore(): void } {
    const query = pool.query.bind(pool) as (...args: unknown[]) => unknown
    return vi.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) =>
      String(args[0]).includes('UPDATE autonomous_tasks SET lease_expires_at = now() + ($4') ? Promise.reject(new Error('database blip')) : query(...args)) as never)
  }

  it('a turn survives failed claim renewals while its claim is still alive', async () => {
    const { workspaceId } = await newTask()
    let aborted: boolean | undefined
    const h = harness([
      async (context) => {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        aborted = context.signal.aborted
        return reply()
      },
    ])
    const spy = failTaskRenewals()
    try {
      await scheduler(workspaceId, h, { leaseTtlMs: 3000 }).tick()
      await vi.waitFor(() => expect(aborted).toBe(false), { timeout: 3000 })
    } finally {
      spy.mockRestore()
    }
  })

  it('a turn outlives its claim while renewals keep failing, and still posts its reply', async () => {
    const { workspaceId } = await newTask()
    let aborted: boolean | undefined
    const h = harness([
      async (context) => {
        // Longer than the whole claim: an outage the Claude worker underneath does not notice.
        await new Promise((resolve) => setTimeout(resolve, 4000))
        aborted = context.signal.aborted
        return reply('Finished offline.')
      },
    ])
    const spy = failTaskRenewals()
    try {
      await scheduler(workspaceId, h, { leaseTtlMs: 3000 }).tick()
    } finally {
      spy.mockRestore()
    }
    expect(aborted).toBe(false)
    expect(h.posts).toEqual(['Finished offline.'])
  }, 10_000)

  it('a turn that finishes while the database is unreachable posts its reply once it answers', async () => {
    const { workspaceId } = await newTask()
    let outageWrites = 0
    let offline = false
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown
    const spy = vi.spyOn(pool, 'connect').mockImplementation(((...args: unknown[]) => {
      if (offline && outageWrites < 1) {
        outageWrites += 1
        return Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND db.example'), { code: 'ENOTFOUND' }))
      }
      return connect(...args)
    }) as never)
    const h = harness([
      async () => {
        offline = true
        return reply('Finished during the outage.')
      },
    ])
    try {
      // One real retry wait (5 seconds) between the failed write and the one that lands.
      await scheduler(workspaceId, h).tick()
    } finally {
      spy.mockRestore()
    }
    expect(outageWrites).toBe(1)
    expect(h.posts).toEqual(['Finished during the outage.'])
  }, 15_000)

  it('kills a live recorded worker at startup before any new turn', async () => {
    const { workspaceId, task } = await newTask()
    const dir = mkdtempSync(join(tmpdir(), 'relay-sched-'))
    const bin = join(dir, 'claude')
    writeFileSync(bin, '#!/bin/sh\nsleep 30\n')
    chmodSync(bin, 0o755)
    const child = spawnGated({ bin, args: [], cwd: dir, env: process.env, timeoutMs: 60_000 })
    await pool.query('UPDATE autonomous_tasks SET worker_pid = $2, worker_pgid = $2, next_wakeup_at = NULL WHERE id = $1', [task.id, child.pgid])

    const s = scheduler(workspaceId, harness([]))
    await s.start()
    await s.stop()

    expect(processGroupAlive(child.pgid)).toBe(false)
    expect((await loadTask(pool, task.id))?.workerPgid).toBeNull()
    await child.done
  })

  it('Stop stops the task, cleans up, and no later wakeup acts', async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([async () => reply()])
    const s = scheduler(workspaceId, h)
    await s.tick()

    const stopped = await stopAutonomousTask(pool, h.effects, task.id)
    expect(stopped?.phase).toBe('stopped')
    expect(h.cleaned).toEqual([task.id])

    await pool.query('UPDATE autonomous_tasks SET next_wakeup_at = now() WHERE id = $1', [task.id])
    await s.tick()
    expect(h.turns).toHaveLength(1)

  })

  it('Stop that pauses kills the worker, refuses its late writes, and the next message runs a turn on that message only', async () => {
    const { workspaceId, task, say } = await newTask()
    const dir = mkdtempSync(join(tmpdir(), 'relay-pause-'))
    const bin = join(dir, 'claude')
    writeFileSync(bin, '#!/bin/sh\nsleep 30\n')
    chmodSync(bin, 0o755)
    const child = spawnGated({ bin, args: [], cwd: dir, env: process.env, timeoutMs: 60_000 })
    const killedTurn = await acquireLease(pool, task.id, 'killed-turn', 60_000)
    if (!killedTurn) throw new Error('expected a lease')
    await pool.query('UPDATE autonomous_tasks SET worker_pid = $2, worker_pgid = $2 WHERE id = $1', [task.id, child.pgid])
    const h = harness([async () => reply('Answered the new message.')])

    const result = await pauseAutonomousTask(pool, h.effects, task.id, new Date().toISOString())

    expect(result.kind).toBe('paused')
    expect(processGroupAlive(child.pgid)).toBe(false)
    expect(h.cleaned).toEqual([task.id])
    expect(await updateTask(pool, killedTurn, { accountKey: 'late write' })).toBeUndefined()
    const paused = await loadTask(pool, task.id)
    expect(paused?.cancelRequestedAt).toBeNull()
    expect(paused?.workerPgid).toBeNull()
    await child.done

    await say('what is the disk status?')
    await scheduler(workspaceId, h).tick()
    expect(h.turns).toHaveLength(1)
    expect(h.turns[0]?.prompt).toContain('what is the disk status?')
    expect(h.turns[0]?.prompt).toContain(PAUSED_NOTE)
    expect(h.turns[0]?.prompt).not.toContain('fix the login bug')
  })

  it('Stop that pauses leaves an ended task ended', async () => {
    const { task } = await newTask()
    const h = harness([])
    await stopAutonomousTask(pool, h.effects, task.id)

    expect(await pauseAutonomousTask(pool, h.effects, task.id, new Date().toISOString())).toEqual({ kind: 'ended' })
    expect((await loadTask(pool, task.id))?.phase).toBe('stopped')
  })

  it('stops every open task when the kill switch is engaged', async () => {
    const { workspaceId, task } = await newTask()
    const h = harness([])
    await scheduler(workspaceId, h, { engaged: () => true }).tick()
    expect((await loadTask(pool, task.id))?.phase).toBe('stopped')
    expect(h.turns).toHaveLength(0)
    expect(h.posts[0]).toContain('kill switch')
  })

  describe('with failover', () => {
    const name = (laptop: string): string => `${laptop}-${randomUUID().slice(0, 8)}`
    const laptop = async (host: string, lastSeen: 'now' | 'gone'): Promise<void> => {
      await pool.query(
        `INSERT INTO failover_hosts (name, home, build_migration, last_seen_at) VALUES ($1, $2, $3, now() - $4::interval)`,
        [host, `/Users/${host}`, newestMigrationName('src/db/migrations'), lastSeen === 'now' ? '0 seconds' : '2 minutes'],
      )
    }
    function gate(host: string, isDefault = true): FailoverGate {
      return { host, isDefault: () => isDefault }
    }
    const ownThread = async (task: AutonomousTask, host: string): Promise<void> => {
      await pool.query(
        `INSERT INTO thread_hosts (workspace_id, adapter, thread_ref, host) SELECT workspace_id, adapter, thread_ref, $2 FROM sessions WHERE id = $1`,
        [task.sessionId, host],
      )
    }
    function sleeper(): ReturnType<typeof spawnGated> {
      const dir = mkdtempSync(join(tmpdir(), 'relay-other-'))
      const bin = join(dir, 'claude')
      writeFileSync(bin, '#!/bin/sh\nsleep 30\n')
      chmodSync(bin, 0o755)
      return spawnGated({ bin, args: [], cwd: dir, env: process.env, timeoutMs: 60_000 })
    }

    it("never signals a worker another laptop recorded, and starts no turn over it, at startup, on a tick, or on Stop", async () => {
      const { workspaceId, task } = await newTask()
      const here = name('laptop-a')
      const other = name('laptop-b')
      await laptop(other, 'now')
      // A live group whose pgid the other laptop recorded: here it is some unrelated process.
      const child = sleeper()
      await pool.query('UPDATE autonomous_tasks SET worker_pid = $2, worker_pgid = $2, worker_host = $3 WHERE id = $1', [task.id, child.pgid, other])
      const h = harness([async () => reply('Done here.')])

      const s = createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(here) })
      await s.start()
      await s.tick()
      await stopAutonomousTask(pool, h.effects, task.id, here)
      await s.stop()

      // That worker may be the other laptop's turn still running: no turn here either.
      expect(h.posts).toEqual([])
      expect(processGroupAlive(child.pgid)).toBe(true)
      process.kill(-child.pgid, 'SIGKILL')
      await child.done
    })

    it('clears its own record of a worker that exited, and leaves a live one and the other laptop\'s alone', async () => {
      const here = name('laptop-a')
      const other = name('laptop-b')
      await laptop(other, 'now')
      const dead = await newTask()
      const live = await newTask()
      const elsewhere = await newTask()
      const child = sleeper()
      // A turn that ended normally: its lease is released, its worker record stays.
      await pool.query('UPDATE autonomous_tasks SET worker_pid = 999998, worker_pgid = 999998, worker_host = $2, next_wakeup_at = NULL WHERE id = $1', [dead.task.id, here])
      await pool.query('UPDATE autonomous_tasks SET worker_pid = $2, worker_pgid = $2, worker_host = $3, next_wakeup_at = NULL WHERE id = $1', [live.task.id, child.pgid, here])
      await pool.query('UPDATE autonomous_tasks SET worker_pid = 999997, worker_pgid = 999997, worker_host = $2, next_wakeup_at = NULL WHERE id = $1', [elsewhere.task.id, other])
      const h = harness([])

      for (const workspaceId of new Set([dead.workspaceId, live.workspaceId, elsewhere.workspaceId])) await createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(here) }).tick()

      expect(await loadTask(pool, dead.task.id)).toMatchObject({ workerPgid: null, workerHost: null })
      expect(await loadTask(pool, live.task.id)).toMatchObject({ workerPgid: child.pgid, workerHost: here })
      expect(await loadTask(pool, elsewhere.task.id)).toMatchObject({ workerPgid: 999997, workerHost: other })
      process.kill(-child.pgid, 'SIGKILL')
      await child.done
    })

    it('marks a turn cut off on a laptop that went quiet interrupted, and tells its thread exactly once', async () => {
      const { workspaceId, task } = await newTask()
      const here = name('laptop-a')
      const gone = name('laptop-b')
      await laptop(gone, 'gone')
      await pool.query(
        `UPDATE autonomous_tasks SET lease_owner = $2, lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [task.id, `relay-4242@${gone}`],
      )
      const h = harness([async () => reply('should not run')])

      const s = createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(here) })
      await s.start()
      await s.tick()
      await s.tick()
      await s.stop()

      expect(h.posts).toEqual([INTERRUPTED_NOTE])
      expect(h.turns).toHaveLength(0)
      // The message stays for the turn the next mention starts.
      expect(await loadTask(pool, task.id)).toMatchObject({ nextWakeupAt: null, leaseOwner: null, workerPgid: null, workerHost: null, pendingEvents: [expect.objectContaining({ text: 'fix the login bug' })] })
    })

    it('leaves a turn whose worker runs on a laptop gone offline for that laptop, until a Stop here frees the thread', async () => {
      const { workspaceId, task, say } = await newTask()
      const here = name('laptop-a')
      const gone = name('laptop-b')
      await laptop(gone, 'gone')
      // The claim expired while that laptop was offline; its Claude worker is still working there.
      await pool.query(
        `UPDATE autonomous_tasks SET lease_owner = $2, lease_expires_at = now() - interval '5 minutes', worker_pid = 999999, worker_pgid = 999999, worker_host = $3 WHERE id = $1`,
        [task.id, `relay-4242@${gone}`, gone],
      )
      await say('and the signup page')
      const h = harness([async () => reply('Carried on here.')])
      const s = createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(here) })

      await s.tick()
      await s.tick()
      expect(h.posts).toEqual([])
      expect(h.turns).toHaveLength(0)
      expect(await loadTask(pool, task.id)).toMatchObject({ leaseOwner: `relay-4242@${gone}`, workerPgid: 999999, workerHost: gone })

      const paused = await pauseAutonomousTask(pool, h.effects, task.id, new Date().toISOString(), here)
      expect(paused.kind).not.toBe('missing')
      expect(await loadTask(pool, task.id)).toMatchObject({ workerPgid: null, workerHost: null })
      // The offline laptop's claim is fenced: its renewal on reconnect finds a new generation.
      expect(await renewLease(pool, { taskId: task.id, owner: `relay-4242@${gone}`, generation: task.leaseGeneration }, 60_000)).toBe(false)
      await s.stop()
    })

    it('runs a reminder task only on the laptop it is pinned to', async () => {
      const { workspaceId, task } = await newTask('check the deploy')
      const pinned = name('laptop-b')
      // A reminder's task is read-only; pinned the way the runtime pins it after intake.
      await pool.query('UPDATE autonomous_tasks SET read_only = true WHERE id = $1', [task.id])
      const { rows } = await pool.query<{ thread_ref: string }>('SELECT thread_ref FROM sessions WHERE id = $1', [task.sessionId])
      await pinReminderTask(pool, workspaceId, rows[0]?.thread_ref ?? '', pinned)
      const h = harness([async () => reply('Deploy is green.')])

      await createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(name('laptop-a')) }).tick()
      expect(h.turns).toHaveLength(0)

      await createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(pinned) }).tick()
      expect(h.posts).toEqual(['Deploy is green.'])
    })

    it('takes a task only on its thread\'s laptop while that one is ready, and on the default laptop once it is not', async () => {
      const { workspaceId, task } = await newTask()
      const owner = name('laptop-b')
      const here = name('laptop-a')
      await laptop(owner, 'now')
      await laptop(here, 'now')
      await ownThread(task, owner)
      const h = harness([async () => reply('Answered by the default laptop.')])

      await createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(here, true) }).tick()
      expect(h.turns).toHaveLength(0)
      // The grab itself refuses too, not only the list.
      expect(await acquireLease(pool, task.id, 'other', 60_000, { host: here, isDefault: true })).toBeUndefined()

      await pool.query("UPDATE failover_hosts SET last_seen_at = now() - interval '2 minutes' WHERE name = $1", [owner])
      await createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(here, false) }).tick()
      expect(h.turns).toHaveLength(0)
      await createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(here, true) }).tick()
      expect(h.posts).toEqual(['Answered by the default laptop.'])
    })

    it('runs a guest turn only on its guest laptop, even when that laptop is gone', async () => {
      const { workspaceId, task } = await newTask()
      const guest = name('laptop-b')
      const here = name('laptop-a')
      await laptop(guest, 'gone')
      await pool.query('UPDATE sessions SET guest_host = $2 WHERE id = $1', [task.sessionId, guest])
      await laptop(here, 'now')
      await ownThread(task, here)
      const h = harness([async () => reply('Guest answer.')])

      await createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(here, true) }).tick()
      expect(h.turns).toHaveLength(0)
      await createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(guest, false) }).tick()
      // Its reply says whose thread it is, and its chat was told not to touch the owner's run.
      expect(h.posts).toEqual([`\`${guest}\`: this thread belongs to \`${here}\`; this answer is from ${guest}.\n\nGuest answer.`])
      expect(h.turns[0]?.prompt).toContain(`Do not touch ${here}'s run`)
    })

    it('a paused scheduler starts nothing new, lets the running turn post, and resumes', async () => {
      const first = await newTask('first thread')
      let release: () => void = () => undefined
      const h = harness([
        async () => {
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return reply('First answered.')
        },
        async () => reply('Second answered.'),
      ])
      const s = createScheduler({ ...schedulerDeps(first.workspaceId, h), failover: gate(name('laptop-a')) })
      s.wake()
      const deadline = Date.now() + 3000
      while (h.turns.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))

      await s.setPaused(true)
      const second = await newTask('second thread', first.workspaceId)
      // wake(), not tick(): the test tick waits for running turns, and the first one is held.
      s.wake()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(h.turns).toHaveLength(1)
      release()
      await vi.waitFor(() => expect(h.posts).toEqual(['First answered.']))
      expect((await loadTask(pool, second.task.id))?.pendingEvents).toHaveLength(1)

      await s.setPaused(false)
      await s.tick()
      expect(h.posts).toEqual(['First answered.', 'Second answered.'])
      await s.stop()
    })

    it('runs a turn whose worktree is missing here in its repository, saying so once', async () => {
      const { workspaceId, task, say } = await newTask()
      const root = mkdtempSync(join(tmpdir(), 'relay-place-'))
      const repo = join(root, 'shop')
      mkdirSync(repo)
      const worktree = join(root, 'shop-login-fix')
      await pool.query('UPDATE autonomous_tasks SET chat_cwd = $2 WHERE id = $1', [task.id, worktree])
      const h = harness([async () => reply('First.'), async () => reply('Second.')])
      h.effects.placeTurn = (placed, lease) => placeTaskTurn({ pool, home: root, repos: () => [repo], tell: async (_task, text) => void h.posts.push(text) }, placed, lease)
      const s = createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(name('laptop-a')) })

      await s.tick()
      await say('and the signup page')
      await s.tick()

      expect(h.turns.map((turn) => turn.task.chatCwd)).toEqual([repo, repo])
      expect(h.posts).toEqual([repositoryFallbackText(worktree, repo), 'First.', 'Second.'])
    })

    it('asks for a folder when neither the folder nor its repository is here, and runs where the requester then says', async () => {
      const { workspaceId, task, say } = await newTask()
      const root = mkdtempSync(join(tmpdir(), 'relay-place-'))
      const missing = join(root, 'gone', 'project')
      mkdirSync(join(root, 'answer'))
      await pool.query('UPDATE autonomous_tasks SET chat_cwd = $2 WHERE id = $1', [task.id, missing])
      const h = harness([async () => reply('Fixed it.')])
      h.effects.placeTurn = (placed, lease) => placeTaskTurn({ pool, home: root, repos: () => [], tell: async (_task, text) => void h.posts.push(text) }, placed, lease)
      const s = createScheduler({ ...schedulerDeps(workspaceId, h), failover: gate(name('laptop-a')) })

      await s.tick()
      expect(h.turns).toHaveLength(0)
      expect(h.posts).toEqual([missingFolderText(missing)])
      expect((await loadTask(pool, task.id))?.nextWakeupAt).toBeNull()

      await say('use ~/answer')
      await s.tick()
      expect(h.turns[0]?.task.chatCwd).toBe(join(root, 'answer'))
      expect(h.turns[0]?.prompt).toContain('fix the login bug')
      expect(h.posts.at(-1)).toBe('Fixed it.')
    })
  })
})

describe('claimRead', () => {
  it('takes the oldest unread write with exactly the read text, so the same text sent twice needs two reads', () => {
    const sent = { writes: [{ text: 'same', eventIds: ['e1'], read: false }, { text: 'same', eventIds: ['e2'], read: false }, { text: 'other', eventIds: ['e3', 'e4'], read: false }] }
    const unmatched: string[] = []

    expect(claimRead(sent, ['same', 'the turn prompt'], (text) => unmatched.push(text))).toEqual(['e1'])
    expect(claimRead(sent, ['other', 'same'], (text) => unmatched.push(text))).toEqual(['e3', 'e4', 'e2'])
    expect(claimRead(sent, ['same'], (text) => unmatched.push(text))).toEqual([])
    expect(unmatched).toEqual(['the turn prompt', 'same'])
  })
})
