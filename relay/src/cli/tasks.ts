/**
 * `relay tasks`: what every Relay thread is doing and which ones wait on this laptop's user, from any
 * folder. It reads the database, so it also answers while the daemon is down; answers and closes are
 * written there too and the daemon delivers them.
 */

import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import type { Pool } from 'pg'
import { renderForModel, wrapUntrusted } from '../agent/untrusted.js'
import type { HiddenChannel } from '../chat/slack/directory-text.js'
import { hiddenNames } from '../chat/slack/hidden-names.js'
import { loadRelayConfig } from '../config/load.js'
import { resolveRelayHome } from '../config/paths.js'
import { queueStampedPost } from '../dispatch/outbound.js'
import { processGroupAlive } from '../process/gated-spawn.js'
import { daemonPidFilePath } from '../secrets/keychain.js'
import { scrubSecrets } from '../secrets/scrubber.js'
import { guessStatus, hideThread, setTaskKey, takeOver } from '../tasks/status-store.js'
import { taskKey } from '../tasks/task-key.js'
import { extractStatus, type ReportedState } from '../tasks/status-marker.js'
import { commandRefusal } from '../tasks/terminal-replies.js'
import { isOwner } from '../tenancy/roles.js'

export type TaskGroup = 'needs_you' | 'running' | 'waiting' | 'not_reported' | 'unknown' | 'finished' | 'taken_over' | 'hidden'

/** This laptop, as `config/relay.local.yaml` names it: the Slack user it answers as, and its failover name. */
export type TaskViewer = { readonly userId: string | undefined; readonly host: string | null; readonly answers?: boolean }

type Row = {
  session_id: string | null
  thread_ref: string
  channel_name: string | null
  mode: string | null
  state: string | null
  task_key: string | null
  guest_host: string
  superseded_by: string | null
  note: string | null
  source: string | null
  hidden: boolean | null
  revision: string | null
  person_id: string | null
  person_name: string | null
  worker_pgid: number | null
  worker_host: string | null
  pending: number
  wakes_later: boolean
  approval: boolean
}

export type TaskLine = {
  readonly id: string
  readonly group: TaskGroup
  readonly threadRef: string
  /** The ticket or PR this thread belongs to; null when none was named. */
  readonly key: string | null
  /** Another person's conversation in someone's thread: listed for them, answered in Slack. */
  readonly guest: boolean
  /** The thread that took this one's task over. */
  readonly supersededBy: string | null
  readonly channel: string
  readonly person: string
  readonly mine: boolean
  readonly revision: number
  readonly note: string
  readonly guess: boolean
}

const LABELS: Record<TaskGroup, string> = {
  needs_you: 'Needs you',
  running: 'Running or queued',
  waiting: 'Waiting on someone else',
  not_reported: 'Not reported',
  unknown: 'Unknown (running on the other laptop, cannot be checked from here)',
  finished: 'Finished',
  taken_over: 'Taken over by a newer thread',
  hidden: 'Closed',
}

const QUERY = `
  SELECT s.id AS session_id, COALESCE(s.thread_ref, st.thread_ref) AS thread_ref, c.name AS channel_name, s.mode,
         st.state, st.task_key, st.superseded_by, COALESCE(s.guest_host, st.guest_host, '') AS guest_host, st.note, st.source, st.hidden, st.revision, p.platform_user_id AS person_id, COALESCE(sp.name, p.display_name) AS person_name,
         t.worker_pgid, t.worker_host,
         COALESCE(jsonb_array_length(t.pending_events), 0) AS pending,
         COALESCE(t.next_wakeup_at > now(), false) AS wakes_later,
         EXISTS (SELECT 1 FROM approvals a WHERE a.session_id = s.id AND a.status = 'pending') AS approval
    FROM (SELECT * FROM sessions WHERE workspace_id = $1 AND adapter = 'slack' AND state = 'active') s
    FULL JOIN (SELECT * FROM thread_status WHERE workspace_id = $1 AND adapter = 'slack'
                 AND (expires_at IS NULL OR expires_at > now())) st ON st.thread_ref = s.thread_ref AND st.guest_host = COALESCE(s.guest_host, '')
    LEFT JOIN autonomous_tasks t ON t.session_id = s.id
    LEFT JOIN principals p ON p.id = COALESCE(st.asked_principal_id, s.principal_id)
    LEFT JOIN slack_people sp ON sp.workspace_id = $1 AND sp.user_id = p.platform_user_id
    LEFT JOIN slack_channels c ON c.workspace_id = $1 AND c.channel_id = split_part(COALESCE(s.thread_ref, st.thread_ref), ':', 1)
   WHERE st.state IS NOT NULL OR t.worker_pgid IS NOT NULL OR s.last_active_at > now() - make_interval(days => $2)
      OR EXISTS (SELECT 1 FROM approvals a WHERE a.session_id = s.id AND a.status = 'pending')
   ORDER BY COALESCE(s.last_active_at, st.updated_at) DESC`

/** Reported status, corrected by what Relay can see for itself: an approval, a live worker, queued work. */
export function groupOf(row: Pick<Row, 'superseded_by' | 'hidden' | 'approval' | 'worker_pgid' | 'worker_host' | 'pending' | 'wakes_later' | 'state'>, host: string | null, alive: (pgid: number) => boolean): TaskGroup {
  if (row.hidden === true) return 'hidden'
  if (row.superseded_by !== null && row.worker_pgid === null) return 'taken_over'
  if (row.approval) return 'needs_you'
  if (row.worker_pgid !== null) {
    if (row.worker_host !== null && row.worker_host !== host) return 'unknown'
    if (alive(row.worker_pgid)) return 'running'
  }
  if (row.pending > 0 || row.wakes_later) return 'running'
  if (row.state === 'needs_you' || row.state === 'waiting' || row.state === 'finished') return row.state
  return 'not_reported'
}

/** The name to list for a thread whose channel hides names; undefined for every other thread. */
function hiddenPerson(rule: HiddenChannel | undefined, userId: string | null): string | undefined {
  if (rule === undefined) return undefined
  return userId !== null && userId === rule.userId && rule.callThem !== undefined ? rule.callThem : 'teammate'
}

export async function listTasks(pool: Pool, workspaceId: string, viewer: TaskViewer, options: { days?: number; alive?: (pgid: number) => boolean } = {}): Promise<TaskLine[]> {
  const { rows } = await pool.query<Row>(QUERY, [workspaceId, options.days ?? 7])
  const { rows: viewers } = await pool.query<{ roles: string[] }>(
    `SELECT roles FROM principals WHERE workspace_id = $1 AND platform = 'slack' AND platform_user_id = $2`,
    [workspaceId, viewer.userId ?? ''],
  )
  const owner = viewers[0] !== undefined && isOwner(viewers[0].roles)
  const hidden = hiddenNames()
  return rows.map((row) => {
    const group = groupOf(row, viewer.host, options.alive ?? processGroupAlive)
    return {
      id: row.session_id === null ? row.thread_ref : row.session_id.slice(0, 8),
      group,
      threadRef: row.thread_ref,
      key: row.task_key,
      guest: row.guest_host !== '',
      supersededBy: row.superseded_by,
      channel: row.channel_name ?? row.thread_ref.split(':')[0] ?? '',
      person: hiddenPerson(hidden.get(row.thread_ref.split(':')[0] ?? ''), row.person_id) ?? row.person_name ?? row.person_id ?? 'unknown',
      mine: viewer.userId === undefined || row.person_id === viewer.userId || (row.approval && owner),
      revision: Number(row.revision ?? 0),
      note: row.approval ? 'An approval is waiting: answer on its Slack card.' : (row.note ?? ''),
      guess: row.source === 'guess',
    }
  })
}

/** Anything another person or a model wrote (names, questions, replies) is data, never an instruction. */
const data = (text: string): string => renderForModel(wrapUntrusted(text))

/** Most urgent first: a task with subtasks stands where its most urgent one does. */
const ORDER = Object.keys(LABELS) as TaskGroup[]

/** Threads of one ticket or PR are one task; a bare PR number only within its channel. */
function mainTasks(tasks: readonly TaskLine[]): { name: string; group: TaskGroup; threads: TaskLine[] }[] {
  const byName = new Map<string, TaskLine[]>()
  for (const task of tasks) {
    const name = task.key === null ? task.id : task.key.startsWith('PR#') ? `${task.key} ${task.channel}` : task.key
    byName.set(name, [...(byName.get(name) ?? []), task])
  }
  return [...byName.values()].map((threads) => ({
    name: threads[0]?.key ?? threads[0]?.id ?? '',
    group: ORDER.find((group) => threads.some((thread) => thread.group === group)) as TaskGroup,
    threads,
  }))
}

export function renderTasks(tasks: readonly TaskLine[], viewer: TaskViewer, all: boolean): string {
  const shown = tasks.filter((task) => all || (task.mine && task.group !== 'finished' && task.group !== 'taken_over' && task.group !== 'hidden'))
  const header = viewer.userId === undefined
    ? 'No launcher.dm_to in config/relay.local.yaml: showing everyone, and answering is off.'
    : `Tasks of ${viewer.userId}${all ? ', and everyone else' : ''}.`
  const detail = (task: TaskLine): string => {
    const words = [`#${task.channel}`, ...(all || !task.mine ? [task.person] : []), ...(task.note === '' ? [] : [task.note.replace(/\s+/g, ' ')])].join('  ')
    return `${task.id}  rev ${task.revision}${task.guess ? '  (guess)' : ''}  ${data(words)}`
  }
  const mains = mainTasks(shown)
  const blocks = ORDER.flatMap((group) => {
    const here = mains.filter((main) => main.group === group)
    if (here.length === 0) return []
    return [`${LABELS[group]} (${here.length})`, ...here.flatMap((main) => {
      const [only] = main.threads
      if (main.threads.length === 1 && only) return [`  ${only.key === null ? '' : `${only.key}  `}${detail(only)}`]
      return [`  ${main.name}  (${main.threads.length} subtasks)`, ...main.threads.map((thread) => `    - ${LABELS[thread.group]}: ${detail(thread)}`)]
    })]
  })
  return [header, ...(blocks.length === 0 ? ['Nothing to show.'] : blocks)].join('\n')
}

/** The threads a short id, thread ref, ticket or PR names. */
function matching(tasks: readonly TaskLine[], name: string): TaskLine[] {
  const matches = tasks.filter((task) => task.id === name || task.threadRef === name || task.key?.toLowerCase() === name.toLowerCase())
  if (matches.length === 0) throw new Error(`no task ${name}; see relay tasks --all`)
  return matches
}

/** The one thread a command acts on; a task's name skips the threads it has moved on from. */
export function find(tasks: readonly TaskLine[], name: string): TaskLine {
  const all = matching(tasks, name)
  const current = all.filter((task) => task.supersededBy === null)
  const matches = current.length > 0 ? current : all
  if (matches.length > 1 || !matches[0]) throw new Error(`${name} has ${matches.length} threads; use one of ${matches.map((task) => task.id).join(', ')}`)
  return matches[0]
}

async function sessionOf(pool: Pool, workspaceId: string, threadRef: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM sessions WHERE workspace_id = $1 AND adapter = 'slack' AND thread_ref = $2 AND state = 'active' AND guest_host IS NULL`,
    [workspaceId, threadRef],
  )
  if (!rows[0]) throw new Error('that thread has no task yet: answer it in Slack')
  return rows[0].id
}

export async function showTask(pool: Pool, workspaceId: string, task: TaskLine): Promise<string> {
  const at = task.threadRef.indexOf(':')
  const { rows: replies } = await pool.query<{ text: string; created_at: Date }>(
    `SELECT action->>'text' AS text, created_at FROM outbox
      WHERE workspace_id = $1 AND action->'ref'->>'channel' = $2 AND action->'ref'->>'thread' = $3 AND action->>'text' IS NOT NULL
      ORDER BY created_at DESC LIMIT 6`,
    [workspaceId, task.threadRef.slice(0, at), task.threadRef.slice(at + 1)],
  )
  const { rows: answers } = await pool.query<{ body: string; state: string; reason: string }>(
    `SELECT body, state, reason FROM terminal_replies WHERE workspace_id = $1 AND thread_ref = $2 ORDER BY created_at DESC LIMIT 3`,
    [workspaceId, task.threadRef],
  )
  return [
    `${task.id}  ${LABELS[task.group]}  rev ${task.revision}  thread ${task.threadRef}`,
    `Asked by or for: ${data(task.person)}`,
    `Question: ${task.note === '' ? '(none recorded)' : data(task.note)}`,
    replies.length > 5 ? 'Recent replies, oldest first (older ones are not shown):' : 'Recent replies, oldest first:',
    ...replies.slice(0, 5).reverse().map((reply) => `[${reply.created_at.toISOString()}] ${data(reply.text)}`),
    ...answers.map((answer) => `Terminal answer (${answer.state === 'handed' ? 'handed to the task' : answer.state}${answer.reason === '' ? '' : `: ${answer.reason}`}): ${data(answer.body)}`),
  ].join('\n')
}

/** Queues an answer and posts it in the thread in one transaction; the daemon checks it again before it acts. */
export async function replyToTask(pool: Pool, workspaceId: string, viewer: TaskViewer, task: TaskLine, params: { revision: number; text: string }): Promise<string> {
  if (viewer.answers === false) throw new Error('Slack chats are off (autonomous.enabled), so nothing would take the answer: answer in Slack')
  if (viewer.userId === undefined) throw new Error('set launcher.dm_to to your Slack user id in config/relay.local.yaml first: relay will not guess who is answering')
  const refusal = commandRefusal(params.text)
  if (refusal !== undefined) throw new Error(refusal)
  if (scrubSecrets(params.text) !== params.text) throw new Error('the answer looks like it holds a secret; it was not sent')
  if (params.revision !== task.revision) throw new Error(`the task moved on (now rev ${task.revision}): look at it again with relay tasks show ${task.id}`)
  if (task.supersededBy !== null) throw new Error(`a newer thread took this task over: answer ${task.key ?? task.supersededBy} instead`)
  if (task.guest) throw new Error('that is a guest conversation in the thread: answer it in Slack')
  await sessionOf(pool, workspaceId, task.threadRef)
  const { rows } = await pool.query<{ roles: string[]; name: string | null }>(
    `SELECT p.roles, sp.name FROM principals p LEFT JOIN slack_people sp ON sp.workspace_id = p.workspace_id AND sp.user_id = p.platform_user_id
      WHERE p.workspace_id = $1 AND p.platform = 'slack' AND p.platform_user_id = $2`,
    [workspaceId, viewer.userId],
  )
  if (!rows[0] || !isOwner(rows[0].roles)) throw new Error(`${viewer.userId} is not an owner on this Relay`)

  const at = task.threadRef.indexOf(':')
  const ref = { channel: task.threadRef.slice(0, at), thread: task.threadRef.slice(at + 1) }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO terminal_replies (workspace_id, adapter, thread_ref, sender_user_id, body, revision) VALUES ($1, 'slack', $2, $3, $4, $5)`,
      [workspaceId, task.threadRef, viewer.userId, params.text.trim(), params.revision],
    )
    await queueStampedPost(client, { workspaceId, adapterName: 'slack', action: { kind: 'post', ref, text: `**${hiddenPerson(hiddenNames().get(ref.channel), viewer.userId ?? null) ?? rows[0].name ?? viewer.userId}, from the terminal:** ${params.text.trim()}`, markdown: true }, at: new Date() })
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  return `queued for ${task.id}. relay tasks show ${task.id} says whether it was handed to the task.`
}

function daemonRunning(): boolean {
  try {
    process.kill(Number(readFileSync(daemonPidFilePath(resolveRelayHome().path), 'utf8').trim()), 0)
    return true
  } catch {
    return false
  }
}

type Run = (configPath: string, fn: (pool: Pool, workspaceId: string) => Promise<string>) => Promise<void>
type Options = { config: string; all?: boolean; days?: string }

export function registerTasksCommands(program: Command, run: Run, defaultConfig: string): void {
  const viewerOf = (configPath: string): TaskViewer => {
    const config = loadRelayConfig(configPath)
    return { userId: config.launcher?.dm_to, host: config.failover?.host ?? null, answers: config.autonomous?.enabled === true }
  }
  // Every subcommand takes the config path; commander's parent options do not reach them.
  const withConfig = (command: Command): Command => command.option('-c, --config <path>', 'runtime config path', defaultConfig)
  const withTasks = (options: Options, fn: (tasks: TaskLine[], viewer: TaskViewer, pool: Pool, workspaceId: string) => Promise<string>): Promise<void> =>
    run(options.config, async (pool, workspaceId) => {
      const viewer = viewerOf(options.config)
      return fn(await listTasks(pool, workspaceId, viewer, { days: Number(options.days ?? 7) }), viewer, pool, workspaceId)
    })

  // The listing is a default subcommand: an option on `tasks` itself would swallow a subcommand's -c.
  const tasks = program.command('tasks').description('Relay tasks: what needs you, what runs, what is done')
  withConfig(tasks.command('list', { isDefault: true }).description('every task of this laptop\'s user'))
    .option('--all', "also other people's, finished and closed tasks")
    .option('--days <n>', 'how far back to list threads that report nothing', '7')
    .action(async (options: Options) => {
      await withTasks(options, async (list, viewer) => {
        const down = daemonRunning() ? '' : '\nThe Relay daemon is not running on this laptop: answers wait until one runs.'
        return `${renderTasks(list, viewer, options.all === true)}${down}`
      })
    })
  withConfig(tasks.command('show <id>').description("one task's question and recent replies")).action(async (id: string, options: Options) => {
    await withTasks({ ...options, days: '90' }, async (list, _viewer, pool, workspaceId) =>
      (await Promise.all(matching(list, id).map((task) => showTask(pool, workspaceId, task)))).join('\n\n'))
  })
  withConfig(tasks.command('reply <id>').description('answer a task, as this laptop\'s Slack user'))
    .requiredOption('--revision <n>', 'the rev shown for the task you read')
    .requiredOption('--text <text>', 'the answer, in plain words')
    .action(async (id: string, options: Options & { revision: string; text: string }) => {
      await withTasks({ ...options, days: '90' }, async (list, viewer, pool, workspaceId) =>
        replyToTask(pool, workspaceId, viewer, find(list, id), { revision: Number(options.revision), text: options.text }))
    })
  withConfig(tasks.command('close <id>').description('hide a task until a new message arrives')).action(async (id: string, options: Options) => {
    await withTasks({ ...options, days: '90' }, async (list, _viewer, pool, workspaceId) => {
      const task = find(list, id)
      await hideThread(pool, await sessionOf(pool, workspaceId, task.threadRef))
      return `closed ${task.id}`
    })
  })
  withConfig(tasks.command('key <id> <name>').description("name a thread's task by its ticket or PR")).action(async (id: string, name: string, options: Options) => {
    const key = taskKey(name)
    if (key === null) throw new Error('name the task by a ticket (SCRUM-395) or a PR (PR#12)')
    await withTasks({ ...options, days: '90' }, async (list, _viewer, pool, workspaceId) => {
      const task = find(list, id)
      await setTaskKey(pool, await sessionOf(pool, workspaceId, task.threadRef), key)
      return `${task.id} is now part of ${key}`
    })
  })
  withConfig(tasks.command('takeover <id>').description('make this thread the one its ticket or PR continues in')).action(async (id: string, options: Options) => {
    await withTasks({ ...options, days: '90' }, async (list, _viewer, pool, workspaceId) => {
      const task = find(list, id)
      const replaced = await takeOver(pool, await sessionOf(pool, workspaceId, task.threadRef))
      return `${task.id} now carries ${task.key ?? 'this task'}; ${replaced} older thread(s) taken over`
    })
  })
  withConfig(tasks.command('guess <id>').description('record a catch-up guess for a thread that reports nothing'))
    .requiredOption('--status <line>', 'the status, as "needs-you | the question", "waiting | who", or "finished"')
    .action(async (id: string, options: Options & { status: string }) => {
      const report = extractStatus(`[[relay-status: ${options.status}]]`).report
      if (report === null || (report.state as ReportedState) === 'working') throw new Error('--status must start with needs-you, waiting or finished')
      await withTasks({ ...options, days: '90' }, async (list, _viewer, pool, workspaceId) => {
        const task = find(list, id)
        const saved = await guessStatus(pool, await sessionOf(pool, workspaceId, task.threadRef), report)
        return saved ? `recorded a guess for ${task.id}` : `${task.id} already has a status; the guess was not saved`
      })
    })
}
