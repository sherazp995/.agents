import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { closePool, createPool } from '../../src/db/pool.js'
import { applyMigrations } from '../../src/db/migrate.js'
import { resolveWorkspaceId } from '../../src/tenancy/workspaces.js'
import { provisionPrincipal } from '../../src/tenancy/principals.js'
import type { Account, CooldownStore } from '../../src/autonomous/accounts.js'
import { acquireLease, intakeMention, type AutonomousTask } from '../../src/autonomous/store.js'
import { runTurnOnPool, taskSubject, type SpawnPlanParams, type TurnRunnerDeps } from '../../src/autonomous/turn-runner.js'
import type { TurnRequestContext } from '../../src/autonomous/scheduler.js'
import type { TurnOutcome, TurnRequest } from '../../src/autonomous/worker.js'
import { getTestDatabaseUrl } from '../support/database.js'

const CLAUDE: Account = { key: 'claude', client: 'claude', configDir: null, env: {} }
const CODEX: Account = { key: 'codex1', client: 'codex', configDir: '/h/.codex1', env: { CODEX_HOME: '/h/.codex1' } }
const REPLY: TurnOutcome = { kind: 'reply', text: 'q', sessionId: 's' }

describe('turn runner', () => {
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


  async function context(): Promise<TurnRequestContext> {
    const workspaceId = await resolveWorkspaceId(pool, 'slack', `T_${randomUUID()}`)
    const principalId = await provisionPrincipal(pool, workspaceId, 'slack', `U_${randomUUID()}`, 'R', ['member'])
    const result = await intakeMention(pool, {
      workspaceId,
      principalId,
      adapter: 'slack',
      threadRef: `slack:C1:${randomUUID()}`,
      event: { id: randomUUID(), principalId, text: 'x', ref: { channel: 'C1', message: '1.1' }, fileIds: [], receivedAt: '' },
      replyRef: { channel: 'C1', thread: '1.1' },
      files: [],
    })
    if (result.kind !== 'created') throw new Error('no task')
    const lease = await acquireLease(pool, result.task.id, 'test', 60_000)
    if (!lease) throw new Error('no lease')
    return { task: result.task as AutonomousTask, lease, prompt: 'p', signal: new AbortController().signal, recordWorker: async () => true }
  }

  function memoryCooldowns(): CooldownStore & { cooling: Map<string, number> } {
    const cooling = new Map<string, number>()
    return {
      cooling,
      async cooldownUntil(key) {
        const until = cooling.get(key)
        return until !== undefined && until > Date.now() ? until : null
      },
      async coolDown(key, until) {
        cooling.set(key, until)
      },
    }
  }

  function deps(outcomes: ((request: TurnRequest) => TurnOutcome)[], overrides: Partial<TurnRunnerDeps> = {}) {
    const plans: SpawnPlanParams[] = []
    const requests: TurnRequest[] = []
    const d: TurnRunnerDeps = {
      pool,
      readAccounts: async () => [CLAUDE, CODEX],
      cooldowns: memoryCooldowns(),
      isCodexEligible: async () => true,
      turnTimeoutMs: 10_000,
      issueToken: () => 'token',
      revokeToken: () => undefined,
      async spawnPlan(params) {
        plans.push(params)
        return { bin: 'x', args: [], cwd: '/', env: {} }
      },
      async runTurn(request) {
        requests.push(request)
        const next = outcomes.shift()
        if (!next) throw new Error('no scripted outcome')
        return next(request)
      },
      ...overrides,
    }
    return { d, plans, requests }
  }

  async function runStates(taskId: string): Promise<string[]> {
    const { rows } = await pool.query<{ state: string }>(
      `SELECT r.state FROM runs r JOIN autonomous_tasks t ON t.session_id = r.session_id WHERE t.id = $1 ORDER BY r.created_at`,
      [taskId],
    )
    return rows.map((row) => row.state)
  }

  it('falls back from a usage-limited claude to codex, cools claude down, notes it, and records each turn as a run', async () => {
    const ctx = await context()
    const { d } = deps([() => ({ kind: 'account_blocked', reason: 'usage_limit', stderrTail: '' }), () => REPLY])

    const result = await runTurnOnPool(d, ctx)

    expect(result).toMatchObject({ kind: 'outcome', accountKey: 'codex1', notes: [expect.stringContaining('claude is blocked (usage limit)')] })
    expect(await d.cooldowns.cooldownUntil('claude')).not.toBeNull()
    expect(await runStates(ctx.task.id)).toEqual(['failed', 'succeeded'])
  })

  it('limits only the turn that falls back to a free login, and never uses a free codex one', async () => {
    const free: Account = { key: 'free', client: 'claude', configDir: '/h/.claude-free', env: {} }
    const issued: unknown[] = []
    const { d, plans } = deps([() => ({ kind: 'account_blocked', reason: 'usage_limit', stderrTail: '' }), () => REPLY], {
      readAccounts: async () => [CLAUDE, free, CODEX],
      freeAccounts: ['free', 'codex1'],
      issueToken: (context) => (issued.push(context.freeModel), 'token'),
    })

    const result = await runTurnOnPool(d, await context())

    expect(result).toMatchObject({ accountKey: 'free' })
    expect(issued).toEqual([undefined, true])
    expect(plans.map((plan) => plan.freeModel)).toEqual([undefined, true])
    d.cooldowns.coolDown('free', Date.now() + 60_000)
    expect(await runTurnOnPool(d, await context())).toMatchObject({ kind: 'no_account' })
  })

  it("repeats the messages sent into a blocked attempt in the fallback account's prompt", async () => {
    const ctx = await context()
    let sent = ''
    const { d, plans } = deps([
      () => {
        sent = 'New messages in the thread:\n- also add a chart'
        return { kind: 'account_blocked', reason: 'usage_limit', stderrTail: '' }
      },
      () => REPLY,
    ])

    await runTurnOnPool(d, { ...ctx, prompt: 'build the report', sentSoFar: () => sent })

    expect(plans.map((plan) => plan.context.prompt)).toEqual(['build the report', 'build the report\n\nNew messages in the thread:\n- also add a chart'])
  })

  it('gives a fresh session the thread so far, and a resumed one only the new prompt', async () => {
    const ctx = await context()
    const fresh = { ...ctx, prompt: 'new', freshPrompt: async () => 'thread + new' }
    const { d, plans } = deps([() => REPLY, () => REPLY])

    await runTurnOnPool(d, fresh)
    await runTurnOnPool(d, { ...fresh, task: { ...fresh.task, engineSessionId: 'sess-1', accountKey: 'claude' } })

    expect(plans.map((plan) => [plan.resume, plan.context.prompt])).toEqual([[undefined, 'thread + new'], ['sess-1', 'new']])
  })

  it('starts fresh with the thread when the transcript is over the limit, and resumes when under it, missing, or the limit is 0', async () => {
    const ctx = await context()
    const projects = await mkdtemp(join(tmpdir(), 'relay-rotate-'))
    await mkdir(join(projects, '-p'))
    await writeFile(join(projects, '-p', 'big.jsonl'), 'x'.repeat(101))
    await writeFile(join(projects, '-p', 'small.jsonl'), 'x'.repeat(100))
    const base = { ...ctx, prompt: 'new', freshPrompt: async () => 'thread + new' }
    const turn = (engineSessionId: string) => ({ ...base, task: { ...ctx.task, chatCwd: '/p', engineSessionId, accountKey: 'claude' } })
    const projectsDir = async () => projects
    const limited = deps([() => REPLY, () => REPLY, () => REPLY], { maxResumeTranscriptBytes: 100, projectsDir })
    const off = deps([() => REPLY], { maxResumeTranscriptBytes: 0, projectsDir })

    await runTurnOnPool(limited.d, turn('big'))
    await runTurnOnPool(limited.d, turn('small'))
    await runTurnOnPool(limited.d, turn('missing'))
    await runTurnOnPool(off.d, turn('big'))

    expect([...limited.plans, ...off.plans].map((plan) => [plan.resume, plan.context.prompt])).toEqual([
      [undefined, expect.stringMatching(/^This is a fresh session continuing this thread[^]*\n\nthread \+ new$/)],
      ['small', 'new'],
      ['missing', 'new'],
      ['big', 'new'],
    ])
  })

  it('resumes a taken-over chat on any Claude login sharing its projects folder, and points codex at its transcript', async () => {
    const ctx = await context()
    const taken = { ...ctx, prompt: 'new', freshPrompt: async () => 'transcript + thread + new', task: { ...ctx.task, chatSessionId: 'chat-1', chatCwd: '/p', engineSessionId: 'chat-1', accountKey: null } }
    const claude2: Account = { key: 'claude2', client: 'claude', configDir: '/h/.claude2', env: {} }
    const shared = async (account: Account) => (account.client === 'claude' ? '/h/.claude/projects' : null)
    const { d, plans } = deps([() => REPLY, () => REPLY], { readAccounts: async () => [claude2, CODEX], projectsDir: shared })

    await runTurnOnPool(d, taken)
    await runTurnOnPool(d, { ...taken, task: { ...taken.task, agentPreference: 'codex' } })

    expect(plans.map((plan) => [plan.account.key, plan.resume, plan.context.prompt])).toEqual([
      ['claude2', 'chat-1', 'new'],
      ['codex1', undefined, 'transcript + thread + new'],
    ])
  })

  it('goes back to the taken-over chat after a codex turn, with the thread, but never retries a rejected resume', async () => {
    const ctx = await context()
    const base = { ...ctx, prompt: 'new', freshPrompt: async () => 'thread + new' }
    const claude2: Account = { key: 'claude2', client: 'claude', configDir: '/h/.claude2', env: {} }
    const shared = async (account: Account) => (account.client === 'claude' ? '/h/.claude/projects' : null)
    // Codex, the owner, is unavailable, so Claude takes the next turn.
    const { d, plans } = deps([() => REPLY, () => REPLY], { readAccounts: async () => [claude2], projectsDir: shared })

    await runTurnOnPool(d, { ...base, task: { ...ctx.task, chatSessionId: 'chat-1', chatCwd: '/p', engineSessionId: 'codex-sess', accountKey: 'codex1' } })
    await runTurnOnPool(d, { ...base, task: { ...ctx.task, chatSessionId: 'chat-1', chatCwd: '/p', engineSessionId: null, accountKey: null } })

    expect(plans.map((plan) => [plan.resume, plan.context.prompt])).toEqual([['chat-1', 'thread + new'], [undefined, 'thread + new']])
  })

  it("passes each mid-turn reply up with its login, and saves the chat for the other laptop after each one and at the end, in order", async () => {
    const ctx = await context()
    const posted: unknown[] = []
    const saved: string[] = []
    const { d } = deps(
      [
        (request) => {
          request.onReply?.({ text: 'Started a subagent.', sessionId: 's-mid', read: [] })
          return REPLY
        },
      ],
      {
        readAccounts: async () => [CLAUDE],
        projectsDir: async () => '/projects',
        chats: { restore: async () => 'none', save: async (place) => void saved.push(place.sessionId) },
      },
    )

    await runTurnOnPool(d, { ...ctx, onReply: (reply) => posted.push(reply) })

    expect(posted).toEqual([{ text: 'Started a subagent.', sessionId: 's-mid', read: [], accountKey: 'claude' }])
    expect(saved).toEqual(['s-mid', REPLY.kind === 'reply' ? REPLY.sessionId : ''])
  })

  it('closes the run when the spawn throws', async () => {
    const ctx = await context()
    const { d } = deps([], { spawnPlan: async () => { throw new Error('no settings file') } })
    await expect(runTurnOnPool(d, ctx)).rejects.toThrow('no settings file')
    expect(await runStates(ctx.task.id)).toEqual(['failed'])
  })

  it('starts nothing and cancels the run when a stored env cannot be read, naming the env', async () => {
    const ctx = await context()
    const { d, requests } = deps([], { spawnPlan: async () => ({ kind: 'env_unreadable', reason: 'This laptop cannot read the env TOKEN (default).' }) })
    const result = await runTurnOnPool(d, ctx)
    expect(result).toMatchObject({ kind: 'outcome', outcome: { kind: 'not_started', envUnreadable: 'This laptop cannot read the env TOKEN (default).' } })
    expect(requests).toEqual([])
    expect(await runStates(ctx.task.id)).toEqual(['cancelled'])
  })

  it('a subject bound to one client never picks the other client, waits when its logins are out, and carries its assignment in the token', async () => {
    const ctx = await context()
    const contexts: unknown[] = []
    const subject = { ...taskSubject(ctx.task), client: 'codex' as const, engineSessionId: null, accountKey: null, cwd: '/wt', brief: 'member', noMcp: true, assignment: { id: 'a1', leaseGeneration: 4 } }
    const { d, plans } = deps([() => REPLY], { issueToken: (invocation) => (contexts.push(invocation), 'token') })
    const result = await runTurnOnPool(d, { ...ctx, subject })
    expect(result).toMatchObject({ kind: 'outcome', accountKey: 'codex1' })
    expect(plans[0]?.subject).toBe(subject)
    expect(contexts[0]).toMatchObject({ taskId: ctx.task.id, assignment: { id: 'a1', leaseGeneration: 4 } })

    const cooling = memoryCooldowns()
    cooling.cooling.set('codex1', Date.now() + 60_000)
    const out = deps([], { cooldowns: cooling })
    const waiting = await runTurnOnPool(out.d, { ...ctx, subject })
    expect(waiting.kind).toBe('no_account')
    expect(out.plans).toHaveLength(0)
  })

  it("an unbound task subject crosses over as today and its token names no assignment", async () => {
    const ctx = await context()
    const contexts: Record<string, unknown>[] = []
    const cooling = memoryCooldowns()
    cooling.cooling.set('claude', Date.now() + 60_000)
    const { d } = deps([() => REPLY], { cooldowns: cooling, issueToken: (invocation) => (contexts.push(invocation as Record<string, unknown>), 'token') })
    expect(await runTurnOnPool(d, ctx)).toMatchObject({ kind: 'outcome', accountKey: 'codex1' })
    expect(contexts[0]).not.toHaveProperty('assignment')
  })

  it("binds a reminder's read-only task to Claude with no MCP servers, even when a project lead's subject would pick Codex", async () => {
    const ctx = await context()
    const readOnly = { ...ctx, task: { ...ctx.task, readOnly: true, agentModel: 'astra' }, subject: { ...taskSubject(ctx.task), client: 'codex' as const, noMcp: false, brief: 'You lead the team.' } }
    const { d, plans } = deps([() => REPLY])

    await runTurnOnPool(d, readOnly)

    expect(plans.map((plan) => [plan.account.client, plan.subject.client, plan.subject.noMcp, plan.subject.brief])).toEqual([['claude', 'claude', true, null]])
    expect(plans[0]?.subject.choice).toEqual({ model: null, effort: null })
  })

  describe("a thread's own model and effort", () => {
    const CLAUDE2: Account = { key: 'claude2', client: 'claude', configDir: '/h/.claude2', env: {} }
    const BLOCKED = (reason: 'usage_limit' | 'model_unsupported') => () => ({ kind: 'account_blocked' as const, reason, stderrTail: '' })
    const asking = (ctx: TurnRequestContext, model: string | null, effort: string | null = null) => ({ ...taskSubject(ctx.task), choice: { model, effort } })

    it("picks the asked model's client, over a team lead's own", async () => {
      const ctx = await context()
      const { d } = deps([() => REPLY])

      const result = await runTurnOnPool(d, { ...ctx, subject: { ...asking(ctx, 'opus'), client: 'codex', model: 'gpt-6' } })

      expect(result).toMatchObject({ kind: 'outcome', accountKey: 'claude' })
    })

    it('waits for the first of every login to free up, the ones blocked in this run too', async () => {
      const ctx = await context()
      const cooldowns = memoryCooldowns()
      cooldowns.cooling.set('claude2', Date.now() + 3 * 60 * 60_000)
      const { d } = deps([BLOCKED('usage_limit')], { readAccounts: async () => [CLAUDE, CLAUDE2, CODEX], cooldowns })

      const result = await runTurnOnPool(d, { ...ctx, subject: asking(ctx, 'opus') })

      expect(result).toMatchObject({ kind: 'no_account', wakeAtMs: cooldowns.cooling.get('claude'), reason: expect.stringContaining('Every claude login') })
    })

    it('passes over a login that cannot run it, cools none down, and says so when none can', async () => {
      const ctx = await context()
      const { d, requests } = deps([BLOCKED('model_unsupported')], {
        async spawnPlan(params) {
          return params.account.key === 'codex1' ? { kind: 'model_unavailable' } : { bin: 'x', args: [], cwd: '/', env: {} }
        },
        readAccounts: async () => [CODEX, { ...CODEX, key: 'codex2' }],
      })

      const result = await runTurnOnPool(d, { ...ctx, subject: asking(ctx, 'astra') })

      expect(result).toMatchObject({ kind: 'no_account', wakeAtMs: null, reason: expect.stringContaining('No login could run astra just now. Write again to retry') })
      expect(requests.map((request) => request.account.key)).toEqual(['codex2'])
      expect([await d.cooldowns.cooldownUntil('codex1'), await d.cooldowns.cooldownUntil('codex2')]).toEqual([null, null])
    })

    it('skips a free login, which cannot honour settings', async () => {
      const ctx = await context()
      const { d } = deps([() => REPLY], { readAccounts: async () => [CLAUDE, CLAUDE2], freeAccounts: ['claude'] })

      expect(await runTurnOnPool(d, { ...ctx, subject: asking(ctx, null, 'high') })).toMatchObject({ kind: 'outcome', accountKey: 'claude2' })
    })
  })
})
