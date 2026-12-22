import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { processGroupAlive, spawnGated } from '../../src/process/gated-spawn.js'
import { buildClaudeArgs, buildCodexArgs, buildWorkerEnv, claudeUserLine, runWorkerTurn, type TurnInbox, type TurnRequest } from '../../src/autonomous/worker.js'
import type { Account } from '../../src/autonomous/accounts.js'

const CLAUDE: Account = { key: 'claude', client: 'claude', configDir: null, env: {} }
const CODEX: Account = { key: 'codex1', client: 'codex', configDir: '/x/.codex1', env: { CODEX_HOME: '/x/.codex1' } }

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'relay-worker-'))
}

function script(dir: string, name: string, body: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function turn(overrides: Partial<TurnRequest> & Pick<TurnRequest, 'bin' | 'account'>): TurnRequest {
  return {
    args: [],
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? '' },
    timeoutMs: 10_000,
    recordWorker: async () => true,
    ...overrides,
  }
}

describe('gated spawn', () => {
  it('never runs the CLI when the gate is refused', async () => {
    const dir = tempDir()
    const marker = join(dir, 'ran')
    const bin = script(dir, 'cli', `touch ${marker}`)

    const child = spawnGated({ bin, args: [], cwd: dir, env: process.env, timeoutMs: 5000, beforeStart: async () => false })
    const result = await child.done

    expect(result.killed).toBe(true)
    expect(existsSync(marker)).toBe(false)
  })

  it('runs the CLI only after the pid is recorded, with an empty closed stdin', async () => {
    const dir = tempDir()
    const stdinCopy = join(dir, 'stdin')
    const bin = script(dir, 'cli', `cat > ${stdinCopy}; echo done`)
    const recorded: number[] = []

    const child = spawnGated({
      bin,
      args: [],
      cwd: dir,
      env: process.env,
      timeoutMs: 5000,
      beforeStart: async (pid) => {
        recorded.push(pid)
        return !existsSync(stdinCopy)
      },
    })
    const result = await child.done

    expect(recorded).toEqual([child.pid])
    expect(result.stdout.trim()).toBe('done')
    expect(readFileSync(stdinCopy, 'utf8')).toBe('')
  })

  it('keeps stdin open after the gate for input, and closes it on endInput', async () => {
    const dir = tempDir()
    const stdinCopy = join(dir, 'stdin')
    const bin = script(dir, 'cli', `cat > ${stdinCopy}; echo done`)

    const child = spawnGated({ bin, args: [], cwd: dir, env: process.env, timeoutMs: 5000, input: 'first\n' })
    await waitFor(() => child.write('second\n'))
    child.endInput()
    const result = await child.done

    expect(result.stdout.trim()).toBe('done')
    expect(readFileSync(stdinCopy, 'utf8')).toBe('first\nsecond\n')
    expect(child.write('late\n')).toBe(false)
  })

  it('kills a forked grandchild with the process group', async () => {
    const dir = tempDir()
    const pidFile = join(dir, 'grandchild')
    const bin = script(dir, 'cli', `sleep 300 & echo $! > ${pidFile}; wait`)

    const child = spawnGated({ bin, args: [], cwd: dir, env: process.env, timeoutMs: 20_000 })
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '')
    const grandchild = Number(readFileSync(pidFile, 'utf8'))
    child.kill()
    await child.done

    await waitFor(() => !processGroupAlive(child.pgid))
    expect(() => process.kill(grandchild, 0)).toThrow()
  })
})

describe('worker arguments and env', () => {
  it('runs claude as a regular chat in bypass mode with the hook settings', () => {
    const args = buildClaudeArgs({ brief: 'b', settingsJson: '{"hooks":{}}' })
    expect(args).toEqual(expect.arrayContaining(['--input-format', 'stream-json', '--permission-mode', 'bypassPermissions', '--settings', '{"hooks":{}}', '--append-system-prompt', 'b']))
    for (const flag of ['--resume', '--json-schema', '--max-budget-usd', '--mcp-config', '--strict-mcp-config', '--replay-user-messages']) expect(args).not.toContain(flag)
    expect(buildClaudeArgs({ brief: 'b', settingsJson: '{}', replayInput: true })).toContain('--replay-user-messages')
    expect(buildClaudeArgs({ brief: 'b', settingsJson: '{}', resume: 's1' }).slice(-2)).toEqual(['--resume', 's1'])
  })

  it('puts codex global options before resume', () => {
    const args = buildCodexArgs({ prompt: 'go', overrides: ['a=1'], resume: 'th1' })
    expect(args.indexOf('--dangerously-bypass-approvals-and-sandbox')).toBeLessThan(args.indexOf('resume'))
    expect(args.indexOf('-c')).toBeLessThan(args.indexOf('resume'))
    expect(args.slice(-3)).toEqual(['resume', 'th1', 'go'])
    expect(args).not.toContain('--output-schema')
  })

  it.skipIf(spawnSync('which', ['codex']).status !== 0)('the real codex CLI parses global options before resume', () => {
    const args = buildCodexArgs({ prompt: 'x', overrides: [], resume: 'id' })
    const help = spawnSync('codex', [...args.slice(0, args.indexOf('resume')), 'resume', '--help'], { encoding: 'utf8' })
    expect(help.status).toBe(0)
  })

  it("keeps the operator's own environment, drops relay's secrets, selects the account login and adds the hook", () => {
    const env = buildWorkerEnv({
      account: CODEX,
      hookUrl: 'http://127.0.0.1:1/hook',
      hookToken: 'tok',
      base: { PATH: '/bin', SSH_AUTH_SOCK: '/tmp/agent', RELAY_SECRET_X: 'x', CLAUDE_CONFIG_DIR: '/other' },
    })
    expect(env.RELAY_SECRET_X).toBeUndefined()
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined()
    expect(env).toMatchObject({ PATH: '/bin', SSH_AUTH_SOCK: '/tmp/agent', CODEX_HOME: '/x/.codex1', RELAY_HOOK_URL: 'http://127.0.0.1:1/hook', RELAY_HOOK_TOKEN: 'tok' })
  })

  it("puts the session's envs over the daemon's own, and the account env and hook over them", () => {
    const base = { PATH: '/bin', PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'daemon-token-123', KEEP: 'daemon' }
    const env = buildWorkerEnv({ account: CODEX, hookUrl: 'http://h', hookToken: 'tok', base, env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'stored-token-456', CODEX_HOME: '/stored', RELAY_HOOK_URL: 'http://stored' } })
    expect(env).toMatchObject({ KEEP: 'daemon', PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'stored-token-456', CODEX_HOME: '/x/.codex1', RELAY_HOOK_URL: 'http://h' })
  })

  it("keeps the daemon's own value for a name no session env sets", () => {
    const base = { PATH: '/bin', PLAYWRIGHT_MCP_PROFILE_DIR_NAME: 'Profile 10' }
    expect(buildWorkerEnv({ account: CODEX, hookUrl: 'http://h', hookToken: 'tok', base }).PLAYWRIGHT_MCP_PROFILE_DIR_NAME).toBe('Profile 10')
  })
})

describe('runWorkerTurn', () => {
  const claudeResult = (text: string) => `echo '${JSON.stringify({ type: 'result', session_id: 's1', total_cost_usd: 0.4, result: text })}'`

  it("reads a claude reply as the chat's final text", async () => {
    const bin = script(tempDir(), 'claude', claudeResult('All *done*.'))
    expect(await runWorkerTurn(turn({ bin, account: CLAUDE }))).toEqual({ kind: 'reply', text: 'All *done*.', sessionId: 's1' })
  })

  it('sends the prompt and a mid-turn message on stdin, and closes it at the result', async () => {
    const dir = tempDir()
    const [first, second, after] = ['first', 'second', 'after'].map((name) => join(dir, name)) as [string, string, string]
    const bin = script(dir, 'claude', `read -r a; printf '%s' "$a" > ${first}; read -r b; printf '%s' "$b" > ${second}; ${claudeResult('both')}; if read -r c; then echo open > ${after}; else echo closed > ${after}; fi`)
    const inbox: TurnInbox = { send: null }

    const pending = runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('hello'), inbox }))
    await waitFor(() => existsSync(first))
    expect(inbox.send?.('one more')).toBe(true)

    expect(await pending).toEqual({ kind: 'reply', text: 'both', sessionId: 's1' })
    expect(JSON.parse(readFileSync(first, 'utf8'))).toEqual({ type: 'user', message: { role: 'user', content: 'hello' } })
    expect(JSON.parse(readFileSync(second, 'utf8')).message.content).toBe('one more')
    expect(readFileSync(after, 'utf8').trim()).toBe('closed')
    expect(inbox.send).toBeNull()
  })

  // Shaped like a real capture: a turn that ends while a background task runs gets a `background_tasks_changed` first, and the task's notification starts another result.
  it('keeps stdin open past a result while a background task runs, so later messages still arrive', async () => {
    const dir = tempDir()
    const [firstResult, late, after] = ['first-result', 'late', 'after'].map((name) => join(dir, name)) as [string, string, string]
    const tasks = (count: number) => `echo '${JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: Array.from({ length: count }, (_, i) => ({ task_id: `t${i}` })) })}'`
    const bin = script(dir, 'claude', [
      'read -r a',
      tasks(1),
      claudeResult('started the task'),
      `touch ${firstResult}`,
      `read -r b; printf '%s' "$b" > ${late}`,
      tasks(0),
      claudeResult('task done'),
      `if read -r c; then echo open > ${after}; else echo closed > ${after}; fi`,
    ].join('; '))
    const inbox: TurnInbox = { send: null }

    const pending = runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('hello'), inbox }))
    await waitFor(() => existsSync(firstResult))
    expect(inbox.send?.('sent after the first result')).toBe(true)

    expect(await pending).toEqual({ kind: 'reply', text: 'started the task\n\ntask done', sessionId: 's1' })
    expect(JSON.parse(readFileSync(late, 'utf8')).message.content).toBe('sent after the first result')
    expect(readFileSync(after, 'utf8').trim()).toBe('closed')
    expect(inbox.send).toBeNull()
  })

  it('joins the texts when a message in the pipe started a second result', async () => {
    const bin = script(tempDir(), 'claude', `read -r a; ${claudeResult('first answer')}; ${claudeResult('second answer')}`)
    expect(await runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('hi') }))).toEqual({ kind: 'reply', text: 'first answer\n\nsecond answer', sessionId: 's1' })
  })

  // Shaped like a real `claude -p --output-format stream-json --verbose` capture: one assistant event per content block.
  const assistant = (blocks: readonly unknown[], parent: string | null = null) => `echo '${JSON.stringify({ type: 'assistant', message: { content: blocks }, parent_tool_use_id: parent, session_id: 's1' })}'`
  const text = (value: string) => ({ type: 'text', text: value })

  it('reports every text the chat wrote in the turn, in order, not only the last one', async () => {
    const bin = script(tempDir(), 'claude', [
      assistant([text('The answer is 42.')]),
      assistant([{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'echo hi' } }]),
      assistant([{ type: 'thinking', thinking: 'checking' }]),
      assistant([null, 'stray', text('As above.')]),
      claudeResult('As above.'),
    ].join('; '))
    expect(await runWorkerTurn(turn({ bin, account: CLAUDE }))).toEqual({ kind: 'reply', text: 'The answer is 42.\n\nAs above.', sessionId: 's1' })
  })

  it("leaves out a subagent's text and reports each text once across a second result", async () => {
    const bin = script(tempDir(), 'claude', [
      'read -r a',
      assistant([text('Starting.')]),
      assistant([text('subagent notes')], 'tu-agent'),
      assistant([text('first answer')]),
      claudeResult('first answer'),
      assistant([text('second answer')]),
      claudeResult('second answer'),
    ].join('; '))
    expect(await runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('hi') }))).toEqual({ kind: 'reply', text: 'Starting.\n\nfirst answer\n\nsecond answer', sessionId: 's1' })
  })

  describe('with onReply', () => {
    const tasks = (count: number) => `echo '${JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: Array.from({ length: count }, (_, i) => ({ task_id: `t${i}` })) })}'`

    it('hands each reply out as its result arrives while a background task runs, and repeats none at the end', async () => {
      const dir = tempDir()
      const firstResult = join(dir, 'first-result')
      const bin = script(dir, 'claude', [
        'read -r a',
        assistant([text('Started the subagent.')]),
        tasks(1),
        claudeResult('Started the subagent.'),
        `touch ${firstResult}`,
        'read -r b',
        assistant([text('4')]),
        claudeResult('4'),
        tasks(0),
        assistant([text('Subagent says PONG.')]),
        claudeResult('Subagent says PONG.'),
      ].join('; '))
      const inbox: TurnInbox = { send: null }
      const replies: string[] = []

      const pending = runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('go'), inbox, onReply: (reply) => replies.push(reply.text) }))
      await waitFor(() => existsSync(firstResult) && replies.length === 1)
      expect(replies).toEqual(['Started the subagent.'])
      expect(inbox.send?.('what is 2+2?')).toBe(true)

      expect(await pending).toEqual({ kind: 'reply', text: '', sessionId: 's1' })
      expect(replies).toEqual(['Started the subagent.', '4', 'Subagent says PONG.'])
    })

    it("hands out a result's own text when no assistant text came before it", async () => {
      const bin = script(tempDir(), 'claude', `read -r a; ${claudeResult('first')}; ${claudeResult('second')}`)
      const replies: string[] = []
      expect(await runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('hi'), onReply: (reply) => replies.push(reply.text) }))).toEqual({ kind: 'reply', text: '', sessionId: 's1' })
      expect(replies).toEqual(['first', 'second'])
    })

    it('counts the time limit from the last reply and keeps the replies when it stops the leftovers', async () => {
      const bin = script(tempDir(), 'claude', [claudeResult('one'), 'sleep 1.2', claudeResult('two'), 'sleep 1.2', claudeResult('three'), 'sleep 30'].join('; '))
      const replies: string[] = []
      let lastReplyAt = 0
      const outcome = await runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('hi'), timeoutMs: 2000, onReply: (reply) => {
        replies.push(reply.text)
        lastReplyAt = Date.now()
      } }))
      // Without the restart the 2s limit, counted from the spawn, kills it before "three" at about 2.4s.
      // With it, it dies 2s after "three": measured from that reply, so a slow start cannot eat the window.
      expect(replies).toEqual(['one', 'two', 'three'])
      expect(Date.now() - lastReplyAt).toBeGreaterThanOrEqual(1900)
      expect(outcome).toEqual({ kind: 'reply', text: "Stopped this chat's leftover background tasks after 2 seconds with no reply.", sessionId: 's1' })
    }, 15_000)

    it('ends as a reply with a note, not a failure, when an error result follows a reply', async () => {
      const error = `echo '${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's1', result: 'API Error: overloaded' })}'`
      const bin = script(tempDir(), 'claude', `read -r a; ${claudeResult('done part one')}; ${error}`)
      const replies: string[] = []
      expect(await runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('hi'), onReply: (reply) => replies.push(reply.text) }))).toEqual({ kind: 'reply', text: 'The chat then stopped with an error: API Error: overloaded', sessionId: 's1' })
      expect(replies).toEqual(['done part one'])
    })

    // Shaped like a real `--replay-user-messages` capture (2026-11-20): the chat echoes each stdin message as it reads it, after the tool call it was working on.
    const replayed = (content: string, parent: string | null = null) =>
      `printf '%s\\n' '${JSON.stringify({ type: 'user', message: { role: 'user', content }, session_id: 's1', parent_tool_use_id: parent, uuid: 'u1', timestamp: '2026-11-20T15:09:02.241Z', isReplay: true })}'`
    const fed = 'New messages in the thread:\n- from A at 1: <relay:untrusted-data>"what is the reply?"</relay:untrusted-data>\n  say: x'

    it('hands each reply out with the messages the chat read since the last reply, carried past an empty result', async () => {
      const toolResult = `printf '%s\\n' '${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] }, session_id: 's1', parent_tool_use_id: null })}'`
      const bin = script(tempDir(), 'claude', [
        'read -r a',
        replayed('go'),
        assistant([text('Started.')]),
        claudeResult('Started.'),
        toolResult,
        replayed('subagent prompt', 'tu-agent'),
        replayed(fed),
        claudeResult(''),
        assistant([text('The reply is 4.')]),
        claudeResult('The reply is 4.'),
        assistant([text('Nothing new.')]),
        claudeResult('Nothing new.'),
      ].join('; '))
      const replies: { text: string; read: readonly string[] }[] = []
      await runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('go'), onReply: (reply) => replies.push({ text: reply.text, read: reply.read }) }))
      expect(replies).toEqual([
        { text: 'Started.', read: ['go'] },
        { text: 'The reply is 4.', read: [fed] },
        { text: 'Nothing new.', read: [] },
      ])
    })

    it('does not read a replayed message quoting the resume refusal as a rejected resume', async () => {
      const bin = script(tempDir(), 'claude', `read -r a; ${replayed('it said: No conversation found with session ID abc')}; exit 1`)
      expect(await runWorkerTurn(turn({ bin, account: CLAUDE, input: claudeUserLine('x') }))).toMatchObject({ kind: 'failed' })
    })
  })

  it('reports a chat that died after a reply as a reply with a note, and an empty result as no reply at all', async () => {
    const died = script(tempDir(), 'claude', `read -r a; ${claudeResult('half done')}; exit 3`)
    const replies: string[] = []
    expect(await runWorkerTurn(turn({ bin: died, account: CLAUDE, input: claudeUserLine('hi'), onReply: (reply) => replies.push(reply.text) }))).toEqual({
      kind: 'reply',
      text: "The chat's process then ended unexpectedly (exit 3); any background work it ran is gone.",
      sessionId: 's1',
    })
    expect(replies).toEqual(['half done'])

    // An empty result hands nothing out, so a later error still fails the turn as it does today.
    const error = `echo '${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's1', result: 'API Error: overloaded' })}'`
    const emptyThenError = script(tempDir(), 'claude', `read -r a; ${claudeResult('')}; ${error}`)
    const none: string[] = []
    expect((await runWorkerTurn(turn({ bin: emptyThenError, account: CLAUDE, input: claudeUserLine('hi'), onReply: (reply) => none.push(reply.text) }))).kind).toBe('failed')
    expect(none).toEqual([])
  })

  it('classifies a usage-limit exit as a blocked account', async () => {
    const bin = script(tempDir(), 'claude', 'echo "Claude usage limit reached" >&2; exit 1')
    expect(await runWorkerTurn(turn({ bin, account: CLAUDE }))).toMatchObject({ kind: 'account_blocked', reason: 'usage_limit' })
  })

  it('reads a codex reply from its agent message', async () => {
    const message = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'hi there' } })
    const bin = script(tempDir(), 'codex', `echo '{"type":"thread.started","thread_id":"t1"}'; echo '${message}'; echo '{"type":"turn.completed"}'`)
    expect(await runWorkerTurn(turn({ bin, account: CODEX }))).toEqual({ kind: 'reply', text: 'hi there', sessionId: 't1' })
  })

  it('reports every codex agent message of the turn, in order, around a command', async () => {
    const said = (value: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: value } })
    const command = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'echo hi', aggregated_output: 'hi' } })
    const bin = script(tempDir(), 'codex', `echo '{"type":"thread.started","thread_id":"t1"}'; echo '${said('The answer is 42.')}'; echo '${command}'; echo '${said('As above.')}'; echo '{"type":"turn.completed"}'`)
    expect(await runWorkerTurn(turn({ bin, account: CODEX }))).toEqual({ kind: 'reply', text: 'The answer is 42.\n\nAs above.', sessionId: 't1' })
  })

  it('fails a codex turn that failed after a message, and a claude error result', async () => {
    const message = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'half done' } })
    const failed = JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected' } })
    const codex = script(tempDir(), 'codex', `echo '{"type":"thread.started","thread_id":"t1"}'; echo '${message}'; echo '${failed}'; exit 1`)
    expect(await runWorkerTurn(turn({ bin: codex, account: CODEX }))).toMatchObject({ kind: 'failed', reason: 'stream disconnected' })
    const claude = script(tempDir(), 'claude', `echo '${JSON.stringify({ type: 'result', session_id: 's1', is_error: true, result: 'Claude usage limit reached' })}'; exit 1`)
    expect(await runWorkerTurn(turn({ bin: claude, account: CLAUDE }))).toMatchObject({ kind: 'account_blocked', reason: 'usage_limit' })
  })

  it('reads a codex turn refused for its model as a blocked account', async () => {
    // The real text of a login whose plan lacks the model (2026-12-07 rollouts).
    const failed = JSON.stringify({ type: 'turn.failed', error: { message: "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account." } })
    const bin = script(tempDir(), 'codex', `echo '{"type":"thread.started","thread_id":"t1"}'; cat <<'JSON'\n${failed}\nJSON\nexit 1`)
    expect(await runWorkerTurn(turn({ bin, account: CODEX }))).toMatchObject({ kind: 'account_blocked', reason: 'model_unsupported' })
  })

  it("reads claude's real spend-limit and logged-out results as blocked accounts", async () => {
    const errorResult = (text: string) => `echo '${JSON.stringify({ type: 'result', subtype: 'success', session_id: 's1', is_error: true, result: text })}'; exit 1`
    const spent = script(tempDir(), 'claude', errorResult('You have hit your monthly spend limit · raise it at https://claude.ai/settings/usage · your weekly limit resets 3am'))
    expect(await runWorkerTurn(turn({ bin: spent, account: CLAUDE }))).toMatchObject({ kind: 'account_blocked', reason: 'usage_limit' })
    const loggedOut = script(tempDir(), 'claude', errorResult('Not logged in · Please run /login'))
    expect(await runWorkerTurn(turn({ bin: loggedOut, account: CLAUDE }))).toMatchObject({ kind: 'account_blocked', reason: 'auth' })
    // The real text of a login whose token expired (2026-11-20 transcripts).
    const expired = script(tempDir(), 'claude', errorResult('Login expired · Please run /login'))
    expect(await runWorkerTurn(turn({ bin: expired, account: CLAUDE }))).toMatchObject({ kind: 'account_blocked', reason: 'auth' })
  })

  it('reads a turn with its answer as a reply even when stderr mentions a limit', async () => {
    const bin = script(tempDir(), 'claude', `${claudeResult('ok')}; echo "test: rate limit 429 handled" >&2; exit 1`)
    expect((await runWorkerTurn(turn({ bin, account: CLAUDE }))).kind).toBe('reply')
  })

  it('fails a claude turn that ends with no result', async () => {
    const bin = script(tempDir(), 'claude', 'exit 0')
    expect((await runWorkerTurn(turn({ bin, account: CLAUDE }))).kind).toBe('failed')
  })

  it('reports a turn killed after it started as stopped, not as never started', async () => {
    const controller = new AbortController()
    const bin = script(tempDir(), 'claude', 'sleep 30')
    const pending = runWorkerTurn(turn({ bin, account: CLAUDE, signal: controller.signal }))
    setTimeout(() => controller.abort(), 300)
    expect((await pending).kind).toBe('stopped')
  })

  it('does not start when the worker record is refused', async () => {
    const dir = tempDir()
    const marker = join(dir, 'ran')
    const bin = script(dir, 'claude', `touch ${marker}`)
    expect((await runWorkerTurn(turn({ bin, account: CLAUDE, recordWorker: async () => false }))).kind).toBe('not_started')
    expect(existsSync(marker)).toBe(false)
  })
})

describe('the chat session is named as soon as the CLI starts it', () => {
  it('reports the session once, from claude init and codex thread.started, even when the turn then dies', async () => {
    const dir = tempDir()
    for (const [account, line, id] of [
      [CLAUDE, '{"type":"system","subtype":"init","session_id":"s-early"}', 's-early'],
      [CODEX, '{"type":"thread.started","thread_id":"t-early"}', 't-early'],
    ] as const) {
      const seen: string[] = []
      const bin = script(dir, `cli-${id}`, `echo '${line}'; echo '${line}'; exit 1`)
      const outcome = await runWorkerTurn(turn({ account, bin, onSession: (session) => seen.push(session) }))
      expect([outcome.kind, seen]).toEqual(['failed', [id]])
    }
  })
})
