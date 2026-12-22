#!/usr/bin/env node
/**
 * The real end-to-end path Task 8's brief asks for: a runnable process that
 * connects to a real Slack workspace, resolves workspace and principal
 * identity, fails closed on an unmapped sender, finds or creates a session
 * per thread, runs the agent loop, and posts progress and a final report
 * into the thread, all through the durable outbox with a real drain
 * schedule behind it.
 *
 * This is intentionally a THIN wrapper: every real decision lives in
 * src/orchestrator.ts, so this script is just what makes that module a
 * running process rather than a library nothing calls, closing PRE-1 for
 * good (see src/orchestrator.ts's scheduleOutboxDrain).
 *
 * scripts/slack-smoke.ts still exists and still proves ProgressReporter
 * posts and edits against a real workspace end to end. This script is a
 * sibling, not a replacement: it proves the FULL pipeline, workspace and
 * principal resolution, session and run persistence, the agent loop, and
 * the final report, none of which slack-smoke.ts exercises.
 *
 * Usage: pnpm orchestrator:live
 *
 * THE LIVE CRITERION IS NOT THIS SCRIPT'S TO CLAIM. Running this script
 * against a real workspace and sending it a real DM is the operator's own
 * verification step; see the task report for the exact command and what to
 * watch for. This file only has to run correctly when asked; it does not
 * run itself as part of `pnpm test`.
 */
import { fork } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { allReminderChannels } from '../src/reminders/store.js'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPolicy, loadRelayConfig } from '../src/config/load.js'
import type { RelayConfig } from '../src/config/schema.js'
import { isRelayDaemon } from '../src/daemon/live-claim.js'
import { DAEMON_ROLE_ENV, type DaemonMessage, superviseDaemon } from '../src/daemon/supervisor.js'
import { createDaemonSecretProvider } from '../src/secrets/daemon.js'
import { resolveDatabaseUrl } from '../src/config/database-url.js'
import { defaultReposPath, resolveRelayHome } from '../src/config/paths.js'
import { defaultPersonasDir } from '../src/projects/persona-files.js'
import { DEFAULT_UI_PORT } from '../src/config/schema.js'
import { createLogger, type Logger } from '../src/obs/logger.js'
import { createRotatingLogDestination } from '../src/obs/rotation.js'
import { createPool, closePool, connectListenConnection, DAEMON_POOL_MAX } from '../src/db/pool.js'
import { applyMigrations, newestMigrationName, pendingMigrations } from '../src/db/migrate.js'
import { failoverTablesExist, newerAppliedMigration, otherFreshHosts, otherHostsHaveRunningWorkers, othersPaused, pauseSupported, setPauseRequest } from '../src/failover/lease.js'
import { InboundRouter } from '../src/failover/route.js'
import { FailoverRunner } from '../src/failover/run.js'
import { startOrchestrator, type OrchestratorHandle, type StartOrchestratorOptions } from '../src/orchestrator.js'
import { createRedis } from '../src/redis/client.js'
import { APPROVAL_RECEIPT_KEY_SECRET, FORWARD_KEY_SECRET, relaySecretsHelperPath } from '../src/secrets/keychain.js'
import { runSecretsSet } from '../src/cli/secrets.js'
import { loadReaderKey, startReaderKeySync } from '../src/worker-env/keys.js'
import type { ReaderKey } from '../src/worker-env/seal.js'
import type { SecretProvider } from '../src/secrets/provider.js'

const CONFIG_PATH = process.env.RELAY_CONFIG_PATH ?? 'config/relay.config.yaml'
const POLICY_PATH = process.env.RELAY_POLICY_PATH ?? 'config/policy.yaml'
const MIGRATIONS_DIR = 'src/db/migrations'

/**
 * How long startup may take before the process gives up and exits.
 *
 * Generous, because a cold start applies migrations and negotiates a
 * websocket, and a supervisor restarting a healthy-but-slow process is its
 * own kind of outage. The point is not to be tight, it is to be finite.
 */
const STARTUP_DEADLINE_MS = 90_000

/**
 * Rejects if `pending` has not settled within `deadlineMs`.
 *
 * The timer is unref'd so it cannot itself hold the process open, and it is
 * cleared on both paths so a fast startup does not leave one pending.
 */
export async function withStartupDeadline<T>(
  pending: Promise<T>,
  deadlineMs: number,
  log: Logger,
  /**
   * Tears down a startup that finishes AFTER the deadline has already been
   * given up on. See this function's own comment on the orphan.
   */
  disposeLate: (value: T) => Promise<void> | void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  let expiredAlready = false
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expiredAlready = true
      log.error(
        { deadlineMs },
        'the orchestrator did not finish starting within its deadline. Slack Socket Mode may be reachable ' +
          'over REST while its websocket never completes, which leaves the process alive and unable to ' +
          'receive anything. Exiting so a supervisor can retry.',
      )
      reject(new Error(`startup did not complete within ${deadlineMs}ms`))
    }, deadlineMs)
    timer.unref()
  })

  /**
   * THE ORPHAN THIS EXISTS FOR, observed in production rather than
   * imagined.
   *
   * Racing a pending startup against a deadline abandons the startup; it
   * does not cancel it. When Slack's websocket eventually completed, two
   * minutes after the deadline had already fired, `startOrchestrator`
   * resolved into a process that had given up on it: the pool was closed,
   * the failure had been logged, and the exit code was set. The handle it
   * returned then installed its outbound-drain timer on that closed pool,
   * which threw every two seconds forever AND kept the event loop alive, so
   * the process never exited.
   *
   * The result was the worst available state, and precisely the one the
   * deadline was added to prevent: a daemon that is running, is listed by
   * `pgrep`, has never connected to Slack, and cannot ever serve a message.
   * It looked alive.
   *
   * So a late arrival is adopted and stopped. `void`ed deliberately: this
   * runs long after the caller has moved on, and its only job is to stop
   * the orphan doing damage.
   */
  void pending.then(
    (value) => {
      if (!expiredAlready) return
      log.warn(
        'the orchestrator finished starting after its deadline had already been given up on; stopping the ' +
          'orphaned startup so it cannot install timers on torn-down resources',
      )
      void Promise.resolve(disposeLate(value)).catch((error: unknown) => {
        log.error({ err: error }, 'the orphaned startup could not be stopped cleanly')
      })
    },
    () => {
      // A startup that failed on its own needs no disposal, and its
      // rejection is already the caller's via the race below.
    },
  )

  try {
    return await Promise.race([pending, expired])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** How often Slack connectivity is proved rather than assumed. Frequent enough that a deaf socket is caught in under a minute, rare enough to be free. */
const HEALTH_CHECK_INTERVAL_MS = 30_000
/** Consecutive failures before exiting. More than one, so a single blip or a brief network drop does not restart a healthy process. */
const MAX_HEALTH_FAILURES = 3

/**
 * Waits for the destination `rotating-file-stream` builds to actually open
 * before this process trusts it, rather than assuming it opened because
 * construction did not throw: `createRotatingLogDestination` opens the file
 * lazily on its first write, not at construction, so a bad path or a
 * permissions problem only ever surfaces as an 'error' event on that first
 * write, confirmed empirically against a nonexistent directory. The probe
 * write is an empty string precisely so it forces that lazy open without
 * emitting a real, premature log line ahead of the caller's first one.
 */
function probeOpens(destination: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      destination.off('open', onOpen)
      reject(error)
    }
    const onOpen = (): void => {
      destination.off('error', onError)
      resolve()
    }
    destination.once('error', onError)
    destination.once('open', onOpen)
    destination.write('')
  })
}

/**
 * Chooses the daemon's log destination, per FR-OBS-1. A configured
 * `logging.file` gets the rotating, size-capped destination
 * src/obs/rotation.ts already implements; an unconfigured one keeps today's
 * plain stdout behaviour unchanged, since `createLogger`'s own default
 * destination parameter already is `process.stdout`.
 *
 * A file that cannot be opened is a startup failure: this rejects rather
 * than falling back to stdout, matching how `loadPolicy` and
 * `loadRelayConfig` already refuse to let the process start on a bad config
 * file instead of continuing on a guessed default. An operator who asked for
 * file logging and silently got stdout instead, or silently got nothing,
 * would not find out until they went looking for a log file that was never
 * there, which is exactly the failure mode this project spent P0.1 through
 * P0.4 eliminating. A startup failure surfaces immediately in `main`'s own
 * `catch` below, on stderr, with a non-zero exit, where an operator or
 * supervisor cannot miss it.
 *
 * A failure that happens after startup (disk fills, the file is deleted out
 * from under the process) is reported the same way this file's own Slack
 * health check already handles a dead connection: written to stderr as
 * loudly as possible, then the process exits so a supervisor restarts it,
 * rather than the daemon continuing to run with logging it can no longer
 * prove is happening.
 */
export async function createDaemonLogger(config: RelayConfig): Promise<Logger> {
  const file = config.logging.file
  if (file === undefined) return createLogger(config.logging.level)

  // Built conditionally, not as a literal with possibly-undefined values,
  // because tsconfig's `exactOptionalPropertyTypes` treats `{ foo: undefined
  // }` as distinct from omitting `foo` entirely, and RotationOptions' own
  // fields are typed as absent-or-number, never explicitly undefined.
  const rotationOptions: Parameters<typeof createRotatingLogDestination>[1] = {}
  if (config.logging.max_size_bytes !== undefined) rotationOptions.maxSizeBytes = config.logging.max_size_bytes
  if (config.logging.max_files !== undefined) rotationOptions.maxFiles = config.logging.max_files

  const destination = createRotatingLogDestination(file, rotationOptions)

  try {
    await probeOpens(destination)
  } catch (error) {
    throw new Error(`could not open configured log file ${file}: ${(error as Error).message}`)
  }

  destination.on('error', (error: Error) => {
    process.stderr.write(`log destination ${file} failed after startup: ${error.message}\n`)
    process.exit(1)
  })

  return createLogger(config.logging.level, destination)
}

/** What autonomous mode needs beyond the config, read only when it is enabled. */
async function autonomousRuntimeOptions(config: RelayConfig, secrets: SecretProvider, workerEnvKey: ReaderKey | null): Promise<StartOrchestratorOptions['autonomousRuntime']> {
  if (config.autonomous?.enabled !== true) return undefined
  const receiptKeyHex = await secrets.get(APPROVAL_RECEIPT_KEY_SECRET)
  if (!/^(?:[0-9a-f]{2}){32,}$/i.test(receiptKeyHex)) throw new Error(`${APPROVAL_RECEIPT_KEY_SECRET} must be at least 32 bytes of hex; run \`relay secrets migrate\``)
  return {
    // Owned by the runtime, which closes it on stop.
    redis: createRedis(config.redis.url),
    relayHome: resolveRelayHome().path,
    receiptKey: Buffer.from(receiptKeyHex, 'hex'),
    repoRegistryPath: process.env.RELAY_REPOS_PATH ?? defaultReposPath(),
    // This file runs as dist/scripts/relay-orchestrator.js; the hook entry sits beside it.
    distRoot: join(dirname(fileURLToPath(import.meta.url)), '..'),
    workerEnvKey,
  }
}

/** The daemons the last parent's record names that still run: they are retiring, and this parent stops them too. */
function retiringFrom(path: string): number[] {
  try {
    return readFileSync(path, 'utf8').trim().split(' ').slice(1).map(Number).filter((pid) => pid > 0 && isRelayDaemon(pid))
  } catch {
    return []
  }
}

function writeStateFile(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, line, { mode: 0o600 })
}

function tellParent(message: DaemonMessage): void {
  // No parent when run by hand, or gone.
  if (process.connected) process.send?.(message)
}

/** The first migration whose pause request an older laptop understands (README, "Failover"). */
export const PAUSE_MIGRATION = '0034'
/** How often a laptop with migrations to apply rechecks the other laptop. */
const MIGRATION_WAIT_MS = 15_000

export type MigrationSteps = {
  pending: () => Promise<number>
  pauseSupported: () => Promise<boolean>
  others: () => Promise<{ name: string; buildMigration: string }[]>
  setPauseRequest: (requested: boolean) => Promise<void>
  othersPaused: () => Promise<boolean>
  othersRunning: () => Promise<boolean>
  apply: () => Promise<unknown>
  log: Pick<Logger, 'info' | 'warn'>
  sleep?: (ms: number) => Promise<void>
}

/**
 * Applies pending migrations without pulling the schema out from under the
 * other laptop (README, "Failover"). This laptop stays off Slack meanwhile.
 * It asks the other laptop to pause; that laptop keeps saving envelopes but
 * starts nothing, and says so. Migrations run once it has paused and its
 * running turns have ended, or once it is offline. A laptop on a build from
 * before the pause request cannot pause, so while one is online this one
 * waits and asks for it to be stopped or updated.
 */
export async function migrateWithFailover(steps: MigrationSteps): Promise<void> {
  const sleep = steps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  if ((await steps.pending()) === 0) return
  let told = ''
  const tell = (line: string): void => {
    if (line === told) return
    told = line
    steps.log.info(line)
  }
  try {
    for (;;) {
      const others = await steps.others()
      const old = (await steps.pauseSupported()) ? others.filter((other) => other.buildMigration < PAUSE_MIGRATION) : others
      if (old.length > 0) {
        steps.log.warn({ laptops: old.map((other) => other.name) }, `failover: stop Relay on ${old.map((other) => other.name).join(', ')} or update it first; this laptop applies its migrations once that one is offline`)
        await sleep(MIGRATION_WAIT_MS)
        continue
      }
      if (others.length === 0) break
      await steps.setPauseRequest(true)
      if ((await steps.othersPaused()) && !(await steps.othersRunning())) break
      tell(`failover: waiting for ${others.map((other) => other.name).join(', ')} to pause and finish its running turns before applying migrations`)
      await sleep(MIGRATION_WAIT_MS)
    }
    await steps.apply()
  } finally {
    if (await steps.pauseSupported().catch(() => false)) await steps.setPauseRequest(false).catch(() => undefined)
  }
}

/**
 * A build older than the database never connects or starts work (README,
 * "Failover"): it idles, still seen by the other laptop, until it is
 * updated. True when it idles.
 */
export async function idleIfBehind(
  pool: Parameters<typeof newerAppliedMigration>[0],
  build: string,
  failover: Pick<FailoverRunner, 'host' | 'attach'>,
  log: Pick<Logger, 'error'>,
): Promise<boolean> {
  const newer = await newerAppliedMigration(pool, build)
  if (newer === null) return false
  log.error({ host: failover.host, database: newer }, 'failover: the database has a migration this build does not know; staying off Slack and taking no work until Relay here is updated')
  failover.attach({ setSlack: async () => undefined, setPaused: async () => undefined })
  return true
}

async function main(): Promise<void> {
  const config = loadRelayConfig(CONFIG_PATH)
  // AP-1 / FR-POL-2, Task 3: loaded, and validated, before anything else
  // this process does. loadPolicy throws ConfigError for a missing or
  // invalid policy file (src/config/load.ts's loadValidated), which
  // propagates straight out of main() below and exits the process before a
  // pool is opened, a migration is applied, or the orchestrator starts:
  // this is what makes "an invalid policy prevents startup" true of the
  // real binary, not only of a unit test.
  // The parent asks this daemon to retire (src/daemon/supervisor.ts). Until the start begins nothing runs here, so it just goes.
  let onRetire = (): void => {
    tellParent({ type: 'left' })
    process.exit(0)
  }
  let retireRequested = false
  process.on('message', (message: DaemonMessage) => {
    if (message.type === 'retire') onRetire()
  })
  // A daemon whose parent is gone would answer Slack beside the next one; a retiring one finishes first.
  let onOrphaned = (): void => process.exit(1)
  process.on('disconnect', () => onOrphaned())
  const policy = loadPolicy(POLICY_PATH)
  const log = await createDaemonLogger(config)
  const secrets = createDaemonSecretProvider(config, resolveRelayHome().path)
  const databaseUrl = await resolveDatabaseUrl(config, secrets)
  const pool = createPool(databaseUrl, { max: config.database.pool_max ?? DAEMON_POOL_MAX })
  // This laptop's env key: published now and on a timer, also while standing by, so the answering laptop seals envs for it (README, "Envs for Relay's sessions").
  const workerEnvKey = await loadReaderKey({
    secrets,
    storeSecret: (name, value) => runSecretsSet({ name, value, replace: false }, { helperPath: relaySecretsHelperPath(resolveRelayHome().path) }),
    log,
  })
  const keySync = workerEnvKey === null ? undefined : startReaderKeySync({ pool, key: workerEnvKey, host: config.failover?.host ?? '', log })
  const failover = config.failover
    ? new FailoverRunner({
        pool,
        log,
        name: config.failover.host,
        home: homedir(),
        buildMigration: newestMigrationName(MIGRATIONS_DIR),
        preferred: config.failover.preferred,
        reminderChannels: () => allReminderChannels(pool),
      })
    : undefined
  // Password popups pass between the laptops sealed with this shared key; without it they are answered only where they land.
  const forwardKey = failover ? await secrets.get(FORWARD_KEY_SECRET).catch(() => undefined) : undefined
  if (failover && forwardKey === undefined) log.warn(`failover: the ${FORWARD_KEY_SECRET} keychain item is not set; a shell password popup is answered only by the laptop Slack hands it to`)
  const inbound = failover
    ? new InboundRouter({
        pool,
        host: failover.host,
        log,
        ...(forwardKey !== undefined ? { forwardKey } : {}),
        connectListener: () => connectListenConnection(databaseUrl),
      })
    : undefined
  // A laptop waiting to migrate may wait a while, so a stop must work before startup finishes.
  const stopWaiting = (): void => {
    keySync?.stop()
    void failover?.stop().finally(() => {
      closePool(pool)
        .catch(() => {})
        .finally(() => process.exit(0))
    })
  }
  if (failover) {
    process.once('SIGINT', stopWaiting)
    process.once('SIGTERM', stopWaiting)
  }

  try {
    // Bounded, because startOrchestrator can hang rather than fail. Observed:
    // Slack's REST API answered normally while the Socket Mode websocket
    // never completed its handshake, so the process sat alive and silent,
    // logging only Bolt's own pong warnings, and never became ready.
    //
    // The connectivity check below cannot catch this: it is only armed AFTER
    // startup returns, so a startup that never returns is exactly the case it
    // does not cover. Exiting non-zero hands the problem to a supervisor,
    // which is the same posture as the health check itself, and a loud exit
    // beats an alive process that will never answer a message.
    const start = async (): Promise<OrchestratorHandle> => {
      // Turns can start before this returns, so a retire from here on waits for the handle.
      onRetire = () => {
        retireRequested = true
      }
      // After migrations: the env tables exist, and this laptop's key and copies are in place before the first session.
      await keySync?.sync()
      const autonomousRuntime = await autonomousRuntimeOptions(config, secrets, workerEnvKey)
      log.info('starting the orchestrator against the configured Slack workspace')
      return withStartupDeadline(
        startOrchestrator(pool, secrets, log, {
          policy,
          ...(config.autonomous ? { autonomous: config.autonomous } : {}),
          ...(config.slack ? { slack: config.slack } : {}),
          ...(autonomousRuntime ? { autonomousRuntime } : {}),
          ...(failover ? { failover } : {}),
          ...(inbound ? { inbound } : {}),
          ui: {
            enabled: config.ui?.enabled ?? true,
            port: config.ui?.port ?? DEFAULT_UI_PORT,
            personasDir: defaultPersonasDir(),
            reposPath: process.env.RELAY_REPOS_PATH ?? defaultReposPath(),
            ...(config.autonomous ? { claudeBin: config.autonomous.claude_bin } : {}),
          },
        }),
        STARTUP_DEADLINE_MS,
        log,
        (late) => late.stop(),
      )
    }

    let handle: OrchestratorHandle
    if (failover) {
      if (!(await failoverTablesExist(pool))) await applyMigrations(pool, MIGRATIONS_DIR, { log })
      await failover.register()
      await migrateWithFailover({
        pending: async () => (await pendingMigrations(pool, MIGRATIONS_DIR)).length,
        pauseSupported: () => pauseSupported(pool),
        others: () => otherFreshHosts(pool, failover.host),
        setPauseRequest: (requested) => setPauseRequest(pool, failover.host, requested),
        othersPaused: () => othersPaused(pool, failover.host),
        othersRunning: () => otherHostsHaveRunningWorkers(pool, failover.host),
        apply: () => applyMigrations(pool, MIGRATIONS_DIR, { log }),
        log,
      })
      if (await idleIfBehind(pool, newestMigrationName(MIGRATIONS_DIR), failover, log)) {
        tellParent({ type: 'ready' })
        return
      }
      log.info({ host: failover.host }, 'failover is on: connecting to Slack; both laptops answer, and the default laptop takes what is not meant for another one')
      handle = await start()
      // After the start, which imports this laptop's list the first time.
      await failover.publish()
      process.off('SIGINT', stopWaiting)
      process.off('SIGTERM', stopWaiting)
    } else {
      log.info('applying any pending migrations before starting the orchestrator')
      await applyMigrations(pool, MIGRATIONS_DIR, { log })
      handle = await start()
    }
    log.info(
      'orchestrator is running: Socket Mode is connected, the outbox drain is scheduled. ' +
        'Mention Relay, DM it, or reply in an existing Relay thread. Press Ctrl+C to stop.',
    )

    // Socket Mode can die while the process stays alive and healthy looking:
    // observed in production, where Slack kept accepting messages, Relay
    // logged no error, and every inbound event was silently dropped. Nothing
    // in the process notices, because a websocket that has stopped
    // delivering looks exactly like a quiet workspace.
    //
    // So liveness is proved rather than assumed, by calling Slack on a
    // schedule. On repeated failure the process EXITS non-zero rather than
    // trying to reconnect in place: a supervisor restarting a fresh process
    // is a mechanism that is known to work, whereas in-process recovery is
    // one more thing that can itself fail silently. Exiting loudly beats
    // running deaf.
    let consecutiveHealthFailures = 0
    const healthTimer = setInterval(() => {
      void (async () => {
        try {
          await handle.checkConnectivity()
          if (consecutiveHealthFailures > 0) {
            log.info({ after: consecutiveHealthFailures }, 'Slack connectivity recovered')
          }
          consecutiveHealthFailures = 0
        } catch (error) {
          consecutiveHealthFailures += 1
          log.error(
            { err: error, consecutiveHealthFailures },
            'Slack connectivity check failed; inbound messages may be silently dropped',
          )
          if (consecutiveHealthFailures >= MAX_HEALTH_FAILURES) {
            log.error(
              { consecutiveHealthFailures },
              'exiting so a supervisor can restart with a fresh Socket Mode connection',
            )
            process.exit(1)
          }
        }
      })()
    }, HEALTH_CHECK_INTERVAL_MS)
    healthTimer.unref()

    let shuttingDown = false
    const shutdown = (signal: string, code = 0): void => {
      clearInterval(healthTimer)
      keySync?.stop()
      if (shuttingDown) return
      shuttingDown = true
      log.info({ signal }, 'shutting down')
      handle
        .stop()
        .catch((error: unknown) => {
          log.error({ err: error }, 'error while stopping the orchestrator')
        })
        // Hands the record over at once on a clean stop.
        .then(() => (signal === 'retired' ? undefined : failover?.stop()))
        .finally(() => {
          closePool(pool)
            .catch(() => {
              // The pool may already be in a bad state on the way out; a
              // failed close here must not mask the shutdown itself.
            })
            .finally(() => {
              process.exit(code)
            })
        })
    }
    // The default laptop role, the build check, the pause, and leaving Slack while the database is out of reach.
    failover?.attach({ setSlack: (connected) => handle.setSlack(connected), setPaused: (paused) => handle.setPaused(paused) })
    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))
    let retiring = false
    const retire = async (): Promise<void> => {
      if (retiring || shuttingDown) return
      retiring = true
      clearInterval(healthTimer)
      keySync?.stop()
      log.info('restarting: handing over to a new daemon; runs started here carry on to their end')
      // First, so the failover loop cannot reconnect Slack here.
      await failover?.stop()
      const left = await handle.retire()
      tellParent({ type: 'left' })
      await left.finished
      shutdown('retired')
    }
    onRetire = () => void retire()
    onOrphaned = () => {
      if (!retiring) shutdown('parent gone', 1)
    }
    tellParent({ type: 'ready' })
    if (retireRequested) void retire()
  } catch (error) {
    await closePool(pool)
    throw error
  }
}

// Guarded so importing this module (as the test for createDaemonLogger
// above does) never starts the real daemon: process.argv[1] is only the
// path to this file when it is run directly, e.g. `node
// dist/scripts/relay-orchestrator.js`, not when a test file imports it.
const isEntryPoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]
if (isEntryPoint && process.env[DAEMON_ROLE_ENV] !== 'daemon') {
  const stateFile = join(resolveRelayHome().path, 'run', 'relay-supervisor.pid')
  const script = fileURLToPath(import.meta.url)
  superviseDaemon({
    spawnChild: (retiring) => fork(script, [], { env: { ...process.env, [DAEMON_ROLE_ENV]: 'daemon', ...(retiring ? { RELAY_RETIRING: '1' } : {}) }, detached: true, stdio: 'inherit' }),
    inherited: retiringFrom(stateFile),
    isAlive: isRelayDaemon,
    killPid: (pid, signal) => {
      if (isRelayDaemon(pid)) process.kill(pid, signal)
    },
    signals: process,
    // The record stays: after a crash the next parent reads which daemons are still retiring.
    exit: (code) => process.exit(code),
    writeState: (line) => writeStateFile(stateFile, line),
    pid: process.pid,
  })
} else if (isEntryPoint) {
  // Nothing this daemon starts is a daemon.
  delete process.env[DAEMON_ROLE_ENV]
  main().catch((error: unknown) => {
    // Never a secret: nothing on this path interpolates a token into an
    // error message, matching scripts/slack-smoke.ts's own guarantee.
    process.stderr.write(`relay-orchestrator failed: ${error instanceof Error ? error.message : String(error)}\n`)
    // `process.exit`, not `process.exitCode`. Setting the code alone asks
    // Node to exit once the event loop drains, and the whole reason this
    // path is reached is that something has gone wrong during startup, which
    // is exactly when a stray timer is most likely to be holding the loop
    // open. That is not hypothetical: an orphaned outbound-drain timer kept
    // a failed daemon alive indefinitely, erroring every two seconds. A
    // daemon that has failed to start must die so a supervisor can replace
    // it, not linger looking healthy.
    process.exit(1)
  })
}
