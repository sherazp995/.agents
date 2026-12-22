/**
 * The process launchd or systemd runs. It keeps one daemon child answering
 * Slack and, on SIGHUP (`relay restart`), tells that child to retire and
 * starts the next one. A retiring child leaves Slack, finishes the runs it
 * started and exits, so a restart or an update never stops a running agent.
 * A stop signal still stops every child.
 */
import type { ChildProcess } from 'node:child_process'

/** What the parent and a daemon child say to each other. */
export type DaemonMessage = { type: 'retire' } | { type: 'ready' } | { type: 'left' }

/** Set on a child, which runs the daemon itself. */
export const DAEMON_ROLE_ENV = 'RELAY_DAEMON_ROLE'

export type SupervisorDependencies = {
  /** `retiring` is true while an older daemon is still finishing its runs. */
  readonly spawnChild: (retiring: boolean) => Pick<ChildProcess, 'pid' | 'send' | 'kill' | 'on'>
  /** Retiring daemons a parent before this one started, still alive. */
  readonly inherited?: readonly number[]
  readonly killPid?: (pid: number, signal: NodeJS.Signals) => void
  readonly isAlive?: (pid: number) => boolean
  readonly signals: Pick<NodeJS.Process, 'on'>
  readonly exit: (code: number) => void
  /** Records the parent's pid, the answering child's (0 before one is ready) and the others'. */
  readonly writeState: (line: string) => void
  readonly pid: number
}

export function superviseDaemon(deps: SupervisorDependencies): void {
  const children = new Set<ReturnType<SupervisorDependencies['spawnChild']>>()
  // Read each time: one that has finished is forgotten.
  const inherited = (): number[] => (deps.inherited ?? []).filter((pid) => deps.isAlive?.(pid) ?? true)
  let answering: number | undefined
  const record = (): void => {
    const retired = [...children].filter((child) => child.pid !== answering).map((child) => child.pid)
    deps.writeState(`${[deps.pid, answering ?? 0, ...retired, ...inherited()].join(' ')}\n`)
  }
  let current: ReturnType<SupervisorDependencies['spawnChild']>
  let retiring = false
  let stopping = false

  const start = (): void => {
    const child = deps.spawnChild(children.size > 0 || inherited().length > 0)
    current = child
    retiring = false
    children.add(child)
    // Recorded before it is ready, so a restart never mistakes a starting daemon for one that cannot hand over.
    record()
    let replaced = false
    const replace = (): void => {
      if (replaced || stopping) return
      replaced = true
      start()
    }
    child.on('message', (message: DaemonMessage) => {
      if (child !== current) return
      if (message.type === 'ready') {
        answering = child.pid
        record()
      }
      // It is off Slack; the next one can take over while it finishes its runs.
      if (message.type === 'left' && retiring) replace()
    })
    child.on('exit', (code: number | null) => {
      children.delete(child)
      if (!stopping && child !== current) record()
      if (stopping) {
        if (children.size === 0) deps.exit(0)
      } else if (child === current) {
        // Gone while handing over: start the next. Gone on its own: exit as it did, so the service manager restarts us.
        if (retiring) replace()
        else deps.exit(code ?? 1)
      }
    })
  }

  deps.signals.on('SIGHUP', () => {
    if (stopping || retiring) return
    retiring = true
    current.send({ type: 'retire' })
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    deps.signals.on(signal, () => {
      stopping = true
      if (children.size === 0) deps.exit(0)
      for (const child of children) child.kill(signal)
      for (const pid of inherited()) deps.killPid?.(pid, signal)
    })
  }
  start()
}
