/**
 * What Relay operators (owners) wrote in a thread, kept on this laptop so the
 * plan checker (hooks/bin/plan-guard) can hold a plan's quoted answer to their
 * words, and the answers it accepts, which go to the audit log.
 *
 * Under <relay home>/run/operator-words: one folder per thread with one file per
 * message, and `accepted/`, where the checker leaves one file per answer it
 * accepted. An answer is written to the audit log only when a message file
 * holds its words and that message's author is still an owner. Relay is meant
 * to be the only writer, but nothing enforces it: a chat on this laptop runs
 * as the same user and could write these files.
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { appendAuditEntryInTransaction } from '../audit/store.js'
import { cleanName } from '../chat/slack/directory-text.js'
import { hiddenNames } from '../chat/slack/hidden-names.js'
import type { Logger } from '../obs/logger.js'
import { principalIsOwner } from '../tenancy/access.js'

const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const ACCEPTED = 'accepted'
const KIND = 'plan_answer'

type Message = { id: string; principalId: string; name: string; text: string; at: string }
type Answer = { thread: string; id: string; words: string; plan: string }

const root = (relayHome: string): string => join(relayHome, 'run', 'operator-words')
const fileName = (value: string): string => value.replace(/[^A-Za-z0-9_.-]/g, '_')
/** A name taken from a file the checker wrote must stay inside its folder. */
const isName = (value: unknown): value is string => typeof value === 'string' && value === fileName(value) && !value.startsWith('.')

export function operatorWordsDir(relayHome: string, threadRef: string): string {
  return join(root(relayHome), fileName(threadRef))
}

/** What a chat Relay starts is told: where its thread's words are. Other clients keep checking the plan's lines only. */
export function operatorWordsEnv(relayHome: string, threadRef: string, chat: { client: string; readOnly: boolean }): Record<string, string> {
  return chat.client === 'claude' && !chat.readOnly ? { RELAY_OPERATOR_WORDS: operatorWordsDir(relayHome, threadRef) } : {}
}

/** Slack's mention codes and escapes undone, so a quote matches what the operator wrote. */
function written(text: string): string {
  return text.replace(/<@[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
}

/** A channel that hides names must not learn one from a plan; a config that cannot be read hides them all. */
function hides(hidden: typeof hiddenNames, channel: string): boolean {
  try {
    return hidden().has(channel)
  } catch {
    return true
  }
}

export async function recordOperatorWords(
  pool: Pool,
  relayHome: string,
  message: { threadRef: string; channel: string; id: string; principalId: string; text: string },
  hidden: typeof hiddenNames = hiddenNames,
): Promise<void> {
  const text = written(message.text)
  if (!text) return
  const { rows } = await pool.query<{ display_name: string }>('SELECT display_name FROM principals WHERE id = $1', [message.principalId])
  // A Slack name is read by the chat, so it can never form a new line or a mention.
  const name = hides(hidden, message.channel) ? 'an operator' : cleanName(rows[0]?.display_name ?? '') || 'an operator'
  const dir = operatorWordsDir(relayHome, message.threadRef)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const kept: Message = { id: fileName(message.id), principalId: message.principalId, name, text, at: new Date().toISOString() }
  await writeFile(join(dir, `${kept.id}.json`), JSON.stringify(kept), { mode: 0o600 })
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return undefined
  }
}

const list = async (dir: string): Promise<string[]> => readdir(dir).catch(() => [])
const plain = (text: string): string => text.toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ')

async function messageOf(relayHome: string, answer: Answer | undefined): Promise<Message | undefined> {
  if (answer === undefined || !isName(answer.thread) || !isName(answer.id) || typeof answer.words !== 'string') return undefined
  const message = await readJson<Message>(join(root(relayHome), answer.thread, `${answer.id}.json`))
  return message !== undefined && plain(message.text).includes(plain(answer.words)) ? message : undefined
}

/** One entry per message, plan and words, so a retry or a plan saved again adds none. */
async function writeOnce(pool: Pool, workspaceId: string, answer: Answer, message: Message): Promise<void> {
  const key = createHash('sha256').update(JSON.stringify([answer.thread, answer.id, answer.plan, answer.words])).digest('hex')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Taken before the look, so both laptops cannot write the same answer.
    await client.query('LOCK TABLE audit_entries IN EXCLUSIVE MODE')
    const found = await client.query(`SELECT 1 FROM audit_entries WHERE workspace_id = $1 AND kind = $2 AND detail->>'key' = $3`, [workspaceId, KIND, key])
    if (found.rows.length === 0) {
      await appendAuditEntryInTransaction(client, workspaceId, {
        runId: null,
        kind: KIND,
        actor: message.principalId,
        detail: { key, words: answer.words, plan: answer.plan, thread: answer.thread, name: message.name, saidAt: message.at },
        at: new Date().toISOString(),
      })
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

/** Writes the accepted answers to the audit log, then drops messages older than a week. Never throws. */
export async function flushPlanAnswers(pool: Pool, workspaceId: string, relayHome: string, log: Logger): Promise<void> {
  const accepted = join(root(relayHome), ACCEPTED)
  for (const name of await list(accepted)) {
    if (!name.endsWith('.json')) continue
    const file = join(accepted, name)
    try {
      const answer = await readJson<Answer>(file)
      const message = await messageOf(relayHome, answer)
      if (answer !== undefined && message !== undefined && (await principalIsOwner(pool, workspaceId, message.principalId))) {
        await writeOnce(pool, workspaceId, answer, message)
      } else log.warn({ file }, 'a plan answer that matches no kept message of an owner was not recorded')
      await rm(file, { force: true })
    } catch (error) {
      log.warn({ err: error, file }, 'could not record a plan answer; trying again on the next tick')
    }
  }
  for (const thread of await list(root(relayHome))) {
    if (thread === ACCEPTED) continue
    for (const name of await list(join(root(relayHome), thread))) {
      const file = join(root(relayHome), thread, name)
      const age = await stat(file).then((found) => Date.now() - found.mtimeMs, () => 0)
      if (age > KEEP_MS) await rm(file, { force: true }).catch(() => undefined)
    }
  }
}
