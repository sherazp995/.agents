import { describe, expect, it } from 'vitest'
import { mergeChoice, modelNames, parseChoice } from '../../src/autonomous/model-choice.js'

// The repo's own policy file: the names a user can type are the ones it lists.
describe('model and effort asked at the start of a message', () => {
  it.each([
    ['a channel mention', '<@U0RELAY> model: opus effort: high fix the tests', { model: 'opus', effort: 'high' }],
    ['a DM', 'Model: Sol, Effort: low\nreview PR 12', { model: 'sol', effort: 'low' }],
    ['a labelled mention with one setting', '<@U0RELAY|relay> effort: xhigh.', { effort: 'xhigh' }],
    ['a reset', 'model: default effort: default', { model: null, effort: null }],
    ['a full name and an alias', 'model: claude-opus-5-6 effort: max', { model: 'claude-opus-5-6', effort: 'max' }],
    ['an alias', 'model: best', { model: 'best' }],
  ])('reads %s', (_case, text, change) => {
    expect(parseChoice(text)).toEqual({ change })
  })

  it.each([
    ['text further down', 'fix the ticket\nEffort: High'],
    ['a quoted line', '&gt; model: opus'],
    ['a code block', '```model: opus```'],
    ['a key with no value', 'model: '],
    ['an ordinary request', 'review PR 12'],
  ])('leaves %s alone', (_case, text) => {
    expect(parseChoice(text)).toBeNull()
  })

  it('says why an unknown name or effort changes nothing', () => {
    expect(parseChoice('model: Loan has a bug')).toEqual({ refused: expect.stringContaining('I do not know the model "loan"') })
    expect(parseChoice('model: opus effort: huge')).toEqual({ refused: expect.stringContaining('I do not know the effort "huge"') })
  })

  it('keeps the half a message does not name, and allows ultra only with a Codex model', () => {
    const codex = { model: 'astra', effort: null }

    expect(mergeChoice(codex, { effort: 'ultra' })).toEqual({ choice: { model: 'astra', effort: 'ultra' } })
    expect(mergeChoice({ model: 'astra', effort: 'ultra' }, { model: 'opus' })).toEqual({ refused: expect.stringContaining('ultra') })
    expect(mergeChoice({ model: 'astra', effort: 'ultra' }, { model: null })).toEqual({ refused: expect.stringContaining('ultra') })
  })

  it('names nothing from a policy file that cannot be read, and still takes a full name', () => {
    const names = modelNames('/nonexistent/policy.json')

    expect(parseChoice('model: opus', names)).toEqual({ refused: expect.stringContaining('full claude- or gpt- name') })
    expect(parseChoice('model: gpt-6.2-sol', names)).toEqual({ change: { model: 'gpt-6.2-sol' } })
  })
})
