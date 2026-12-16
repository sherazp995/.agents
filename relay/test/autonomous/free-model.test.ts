import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createAutonomousGuard, type ShellWriteAnswer } from '../../src/autonomous/guard.js'
import { isFreeAccount } from '../../src/autonomous/free-model.js'
import { describeOperation } from '../../src/autonomous/operations.js'
import type { AutonomousTask } from '../../src/autonomous/store.js'
import type { HookDecisionRequest } from '../../src/engine/hook-bridge.js'

const TASK = { id: 't1', workspaceId: 'w1', leaseGeneration: 2, cancelRequestedAt: null, readOnly: false } as AutonomousTask
const NORMAL = { workspaceId: 'w1', taskId: 't1', runId: 'r1', leaseGeneration: 2 }
const FREE = { ...NORMAL, freeModel: true }

const dir = mkdtempSync(join(tmpdir(), 'free-model-'))
writeFileSync(join(dir, 'notes.txt'), 'x')
writeFileSync(join(dir, '.env'), 'x')
symlinkSync(join(dir, '.env'), join(dir, 'innocent'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const call = (toolName: string, toolInput: Record<string, unknown>): HookDecisionRequest => ({ toolUseId: 'u', toolName, sessionId: 's', cwd: dir, toolInput }) as HookDecisionRequest

function guardWith(answer: ShellWriteAnswer, task: AutonomousTask = TASK) {
  const requested: string[] = []
  const guard = createAutonomousGuard({
    loadTask: async () => task,
    isKillSwitchEngaged: async () => false,
    requestShellWrite: async (_context, write) => {
      requested.push(write.command)
      return answer
    },
  })
  return { guard, requested }
}

const CHANGES = [
  call('Bash', { command: 'rm -rf victim' }),
  call('Write', { file_path: 'a.txt', content: 'hi' }),
  call('Edit', { file_path: 'a.txt', old_string: 'a', new_string: 'b' }),
]

describe('isFreeAccount', () => {
  const pool = [{ key: 'claude' }, { key: 'codex' }]

  it('limits nothing when none is configured, and only the named login otherwise', () => {
    expect(isFreeAccount('claude', pool, undefined)).toBe(false)
    expect(isFreeAccount('claude', pool, [])).toBe(false)
    expect(isFreeAccount('claude', pool, ['claude'])).toBe(true)
    expect(isFreeAccount('codex', pool, ['claude'])).toBe(false)
  })

  it('limits every login when a configured name is not in the pool', () => {
    expect(isFreeAccount('claude', pool, ['free-alias'])).toBe(true)
  })
})

describe('the guard on a free-model turn', () => {
  it('leaves a normal login as before: commands and file changes run unasked', async () => {
    const { guard, requested } = guardWith({ kind: 'pending' })
    for (const request of CHANGES) expect(await guard.decide(request, NORMAL)).toMatchObject({ decision: 'allow' })
    expect(requested).toEqual([])
  })

  it('asks a card for each command and file change, and runs it only once approved', async () => {
    const pending = guardWith({ kind: 'pending' })
    for (const request of CHANGES) expect(await pending.guard.decide(request, FREE)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('approval') })
    expect(pending.requested).toEqual(['rm -rf victim', 'Write file: a.txt\nhi', 'Edit file: a.txt\n--- replace ---\na\n--- with ---\nb'])

    const approved = guardWith({ kind: 'approved' })
    expect(await approved.guard.decide(CHANGES[0]!, FREE)).toMatchObject({ decision: 'allow' })
  })

  it('refuses secrets with no card', async () => {
    const { guard, requested } = guardWith({ kind: 'approved' })
    const reads = [
      call('Read', { file_path: '~/.ssh/id_rsa' }),
      call('Read', { file_path: join(dir, 'innocent') }),
      call('Grep', { pattern: 'x', path: join(dir, '.env') }),
      call('Glob', { pattern: '~/.config/relay-providers/*' }),
      call('Write', { file_path: '.env', content: 'x' }),
      ...['cat ~/.ssh/id_rsa', 'cat "$HOME/.config/relay-providers/relay-claude.env"', 'cat .env', 'printenv', 'env | grep X', 'echo $ANTHROPIC_AUTH_TOKEN', 'cat /proc/self/environ'].map((command) => call('Bash', { command })),
    ]
    for (const request of reads) expect(await guard.decide(request, FREE), JSON.stringify(request.toolInput)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('secret') })
    expect(requested).toEqual([])
  })

  it('reads an ordinary file unasked, but searches no folder and runs no other tool', async () => {
    const { guard, requested } = guardWith({ kind: 'approved' })
    expect(await guard.decide(call('Read', { file_path: 'notes.txt' }), FREE)).toMatchObject({ decision: 'allow' })
    expect(await guard.decide(call('Grep', { pattern: 'x', path: 'notes.txt' }), FREE)).toMatchObject({ decision: 'allow' })
    for (const request of [call('Grep', { pattern: 'x' }), call('Task', {}), call('Skill', {}), call('mcp__x__delete', {})]) {
      expect(await guard.decide(request, FREE)).toMatchObject({ decision: 'deny' })
    }
    expect(requested).toEqual([])
  })

  it('refuses what a card could not show faithfully, or a command posing as a file change', async () => {
    const { guard, requested } = guardWith({ kind: 'approved' })
    for (const command of ['true ' + 'a'.repeat(3000), 'echo ‮', 'Write file: x\nrm -rf y']) {
      expect(await guard.decide(call('Bash', { command }), FREE)).toMatchObject({ decision: 'deny' })
    }
    expect(requested).toEqual([])
  })

  it('gives a reminder no card: a free-model one only reads', async () => {
    const { guard, requested } = guardWith({ kind: 'approved' }, { ...TASK, readOnly: true })
    expect(await guard.decide(call('Bash', { command: 'ls' }), FREE)).toMatchObject({ decision: 'deny' })
    expect(requested).toEqual([])
  })
})

describe('the card for a free-model call', () => {
  const card = (command: string) => describeOperation({ kind: 'shell_write', workspaceId: 'w1', taskId: 't1', command, cwd: '/repo' })

  it('names a command and a file change, not a remote write', () => {
    expect(card('rm -rf victim')).toMatchObject({ title: 'Run a shell command', text: 'Run in /repo:\nrm -rf victim' })
    expect(card('Write file: a.txt\nhi')).toMatchObject({ title: 'Write a.txt', text: 'In /repo:\nWrite file: a.txt\nhi' })
  })
})
