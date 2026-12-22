import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { superviseDaemon } from '../../src/daemon/supervisor.js'

class Child extends EventEmitter {
  readonly sent: unknown[] = []
  readonly killed: string[] = []
  constructor(readonly pid: number) {
    super()
  }
  send(message: unknown): boolean {
    this.sent.push(message)
    return true
  }
  kill(signal: string): boolean {
    this.killed.push(signal)
    return true
  }
}

function harness() {
  const children: Child[] = []
  const signals = new EventEmitter()
  const exits: number[] = []
  const state: string[] = []
  superviseDaemon({
    pid: 1,
    signals: signals as never,
    exit: (code) => exits.push(code),
    writeState: (line) => state.push(line),
    spawnChild: () => {
      const child = new Child(100 + children.length)
      children.push(child)
      return child as never
    },
  })
  return { children, signals, exits, state }
}

describe('the daemon parent', () => {
  it('starts the next daemon once the old one has left Slack, keeps the old one, and stops both on stop', () => {
    const h = harness()
    h.signals.emit('SIGHUP')
    h.signals.emit('SIGHUP')
    expect([h.children[0]?.sent, h.children.length]).toEqual([[{ type: 'retire' }], 1])

    h.children[0]?.emit('message', { type: 'left' })
    h.children[1]?.emit('message', { type: 'ready' })
    expect(h.state).toEqual(['1 0 100\n', '1 0 100 101\n', '1 101 100\n'])

    h.signals.emit('SIGTERM')
    expect(h.children.map((child) => child.killed)).toEqual([['SIGTERM'], ['SIGTERM']])
    h.children[0]?.emit('exit', 0)
    expect(h.exits).toEqual([])
    h.children[1]?.emit('exit', 0)
    expect(h.exits).toEqual([0])
  })

  it('exits as the answering daemon did when it dies on its own, and not when a retired one ends', () => {
    const h = harness()
    h.signals.emit('SIGHUP')
    h.children[0]?.emit('message', { type: 'left' })
    h.children[0]?.emit('exit', 0)
    expect(h.exits).toEqual([])
    h.children[1]?.emit('exit', 3)
    expect(h.exits).toEqual([3])
  })

  it('starts the next one when the old one dies while handing over', () => {
    const h = harness()
    h.signals.emit('SIGHUP')
    h.children[0]?.emit('exit', 1)
    expect([h.children.length, h.exits]).toEqual([2, []])
  })

  it('keeps hold of retiring daemons an earlier parent started: stops them, and tells the new one', () => {
    const signals = new EventEmitter()
    const killed: unknown[] = []
    const told: boolean[] = []
    superviseDaemon({
      pid: 1,
      signals: signals as never,
      exit: () => undefined,
      writeState: () => undefined,
      inherited: [55],
      killPid: (pid, signal) => killed.push([pid, signal]),
      spawnChild: (retiring) => {
        told.push(retiring)
        return new Child(100) as never
      },
    })
    signals.emit('SIGTERM')
    expect([told, killed]).toEqual([[true], [[55, 'SIGTERM']]])
  })

  it('forgets an inherited daemon once it has finished', () => {
    const signals = new EventEmitter()
    const told: boolean[] = []
    const state: string[] = []
    superviseDaemon({
      pid: 1,
      signals: signals as never,
      exit: () => undefined,
      writeState: (line) => state.push(line),
      inherited: [55],
      isAlive: () => false,
      spawnChild: (retiring) => {
        told.push(retiring)
        return new Child(100) as never
      },
    })
    expect([told, state]).toEqual([[false], ['1 0 100\n']])
  })
})
