/**
 * After a restart the daemon that handed over is still finishing its runs
 * (src/daemon/supervisor.ts). A claim it holds is not an interrupted turn:
 * the new daemon neither kills its worker nor runs it again.
 */
import { execFileSync } from 'node:child_process'

/** True when `pid` runs Relay's daemon: a reused pid must not hold a claim forever. */
export function isRelayDaemon(pid: number): boolean {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes('relay-orchestrator')
  } catch {
    return false
  }
}

type Claim = { leaseOwner: string | null }

/** The pid of another daemon on this laptop that `claim` names, if it names one. */
function otherDaemon(claim: Claim, host: string | null): number | undefined {
  const owner = claim.leaseOwner === null ? null : /^relay-(\d+)(?:@(.*))?$/.exec(claim.leaseOwner)
  if (owner === null || (owner[2] ?? null) !== host) return undefined
  const pid = Number(owner[1])
  return pid === process.pid ? undefined : pid
}

/**
 * True when another daemon alive on this laptop holds `claim`. Its expiry is
 * not read: a claim lapses while the database is out of reach, and the worker
 * behind it carries on.
 */
export function heldByLiveDaemon(claim: Claim, host: string | null): boolean {
  const pid = otherDaemon(claim, host)
  return pid !== undefined && isRelayDaemon(pid)
}

/** True when a daemon that has died never released `claim`. */
export function leftByDeadDaemon(claim: Claim, host: string | null): boolean {
  const pid = otherDaemon(claim, host)
  return pid !== undefined && !isRelayDaemon(pid)
}
