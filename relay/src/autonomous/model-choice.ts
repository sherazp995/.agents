/**
 * The model and effort an owner asks for by starting a Slack message with
 * `model: <name>` and `effort: <level>` (README, "Model and effort from
 * Slack"). Model names come from the model policy (skills/model-budget), so a
 * family added there works here with no change.
 */

import { readFileSync } from 'node:fs'
import { MODEL_POLICY } from '../engine/model-budget.js'
import type { AccountClient } from './accounts.js'

/** A thread's own settings; null is Relay's own. */
export type ThreadChoice = { readonly model: string | null; readonly effort: string | null }

/** What one message asks: a named field changes, a null one goes back to Relay's own. */
export type ChoiceAsk = { readonly change: Partial<ThreadChoice> } | { readonly refused: string }

/** The names each client's model may be called by. */
export type ModelNames = Readonly<Record<AccountClient, readonly string[]>>

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
/** A full model name is passed to its CLI as written. */
const FULL_NAME: Record<AccountClient, RegExp> = { claude: /^claude-[a-z0-9.\-[\]]+$/, codex: /^gpt-[a-z0-9.-]+$/ }
const LEADING_MENTIONS = /^(?:\s*<@[^>]*>)+/
/** One setting at the start of what is left of the message. */
const SETTING = /^[\s,]*(model|effort)[ \t]*:[ \t]*([^\s,]+)/i

type PolicyClient = { small: string; middle: string; top: string; banned: string[]; unused: string[]; aliases: Record<string, string> }

/** Read at each use, so a family placed in the policy works without a restart. Empty when it cannot be read. */
export function modelNames(path: string = MODEL_POLICY): ModelNames {
  const names = (rules: PolicyClient): string[] => [rules.small, rules.middle, rules.top, ...rules.banned, ...rules.unused, ...Object.keys(rules.aliases)]
  try {
    const policy = JSON.parse(readFileSync(path, 'utf8')) as Record<AccountClient, PolicyClient>
    return { claude: names(policy.claude), codex: names(policy.codex) }
  } catch {
    return { claude: [], codex: [] }
  }
}

/** The CLI that runs `model`, or null when the name is neither a known one nor a full one. */
export function modelClient(model: string, names: ModelNames = modelNames()): AccountClient | null {
  return (['claude', 'codex'] as const).find((client) => names[client].includes(model) || FULL_NAME[client].test(model)) ?? null
}

/** The settings the start of `text` asks for, or null when it does not start with any. */
export function parseChoice(text: string, names: ModelNames = modelNames()): ChoiceAsk | null {
  let rest = text.replace(LEADING_MENTIONS, '')
  const change: { model?: string | null; effort?: string | null } = {}
  for (let match = SETTING.exec(rest); match !== null; match = SETTING.exec(rest)) {
    rest = rest.slice(match[0].length)
    const key = (match[1] as string).toLowerCase() as 'model' | 'effort'
    const value = (match[2] as string).toLowerCase().replace(/[.;:!]+$/, '')
    if (value === 'default') change[key] = null
    else if (key === 'effort' && !EFFORTS.includes(value)) return { refused: `I do not know the effort "${value}". Use low, medium, high, xhigh, max, ultra (Codex only) or default.` }
    else if (key === 'model' && modelClient(value, names) === null) {
      const known = [...names.claude, ...names.codex].join(', ')
      return { refused: `I do not know the model "${value}". Use ${known === '' ? '' : `${known}, `}a full claude- or gpt- name, or default.` }
    } else change[key] = value
  }
  return Object.keys(change).length === 0 ? null : { change }
}

/** The thread's settings after `change`, or why the two cannot run together. */
export function mergeChoice(current: ThreadChoice, change: Partial<ThreadChoice>, names: ModelNames = modelNames()): { choice: ThreadChoice } | { refused: string } {
  const choice = { ...current, ...change }
  if (choice.effort === 'ultra' && (choice.model === null || modelClient(choice.model, names) !== 'codex')) return { refused: 'ultra effort works with a Codex model only.' }
  return { choice }
}

export function choiceConfirmation({ model, effort }: ThreadChoice): string {
  if (model === null && effort === null) return 'This thread now runs on the default model and effort.'
  return `This thread now runs on ${model ?? 'the default model'} at ${effort ?? 'the default'} effort.`
}

export function choiceRefusal(reason: string): string {
  return `I did not change the model or effort: ${reason} This runs on the current settings.`
}
