/**
 * The name a task is known by: the ticket it was given (SCRUM-395), else its pull request
 * (`repo#12`, or `PR#12` when only the number was said). Threads with one name are subtasks of one task.
 */

const TICKET = /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})(?![A-Za-z0-9])/g
/** Uppercase words with a number that are not tickets. */
const NOT_A_PROJECT = new Set(['UTF', 'UTC', 'GMT', 'SHA', 'MD', 'AES', 'RSA', 'ISO', 'RFC', 'HTTP', 'TLS', 'GPT', 'COVID', 'CVE', 'ES', 'PR'])
const PR_URL = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/([0-9]{1,6})/
const PR_WORD = /\bPR[ ]?#?([0-9]{1,6})\b/i

export function taskKey(text: string): string | null {
  for (const match of text.matchAll(TICKET)) {
    if (!NOT_A_PROJECT.has(match[1] as string)) return `${match[1]}-${match[2]}`
  }
  const url = PR_URL.exec(text)
  if (url) return `${url[1]}#${url[2]}`
  const word = PR_WORD.exec(text)
  return word ? `PR#${word[1]}` : null
}

const TAKEOVER = /\b(continue|continuing|take[ -]?over|taking over|pick(?:ing)?[ -](?:this |it )?up|resume|carry on)\b/i

/** A message asking to carry a named task on, such as "continue SCRUM-395". */
export function asksToTakeOver(text: string): boolean {
  return TAKEOVER.test(text) && taskKey(text) !== null
}
