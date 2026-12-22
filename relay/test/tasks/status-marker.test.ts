import { describe, expect, it } from 'vitest'
import { extractStatus } from '../../src/tasks/status-marker.js'

describe('extractStatus', () => {
  it('removes every status line of a joined reply and the last one wins', () => {
    const out = extractStatus('Started.\n[[relay-status: working]]\n\nWhich branch?\n  [[relay-status: needs-you | Which branch | main or dev?]]  ')
    expect(out).toEqual({ text: 'Started.\n\nWhich branch?', report: { state: 'needs_you', note: 'Which branch | main or dev?' } })
  })

  it('keeps a line quoted in a code block and leaves a reply with no report untouched', () => {
    const quoted = 'Write it like this:\n```\n[[relay-status: finished]]\n```\n'
    expect(extractStatus(quoted)).toEqual({ text: quoted, report: null })
    expect(extractStatus('end with [[relay-status: finished]] on its own line').report).toBeNull()
  })
})
