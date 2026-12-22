/**
 * The one line a reply ends with to say where its task stands:
 * `[[relay-status: needs-you | Which branch should I push?]]`. Every such line is removed before the reply
 * is posted and the last one wins, because a turn's replies can arrive joined together. A line inside a
 * ``` fence is a quotation, not a report, and stays.
 */

export type ReportedState = 'working' | 'needs_you' | 'waiting' | 'finished'
export type StatusReport = { readonly state: ReportedState; readonly note: string }

/** What an open chat is told, beside its reply command. */
export const STATUS_HINT = 'When you answer, add --needs "<question>", --waiting "<who>" or --done, so the task shows where it stands.'

const MARKER = /^[ \t]*\[\[relay-status:[ \t]*(working|needs-you|waiting|finished)[ \t]*(?:\|[ \t]*(.*?))?[ \t]*\]\][ \t]*$/
const FENCE = /^[ \t]*```/
const NOTE_LIMIT = 500

export function extractStatus(text: string): { readonly text: string; readonly report: StatusReport | null } {
  let report: StatusReport | null = null
  let fenced = false
  const kept: string[] = []
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced
    const match = fenced ? null : MARKER.exec(line)
    if (match === null) {
      kept.push(line)
      continue
    }
    report = { state: match[1] === 'needs-you' ? 'needs_you' : (match[1] as ReportedState), note: (match[2] ?? '').slice(0, NOTE_LIMIT) }
  }
  return report === null ? { text, report } : { text: kept.join('\n').trim(), report }
}
