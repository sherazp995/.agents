import { describe, expect, it } from 'vitest'
import { hiddenNote, inChannel, senderLabel, slackContext, withNameLegend, withNames, withoutBroadcasts, withoutBroadcastsDeep, type Names } from '../../../src/chat/slack/directory-text.js'
import { buildTurnPrompt, renderNewMessages } from '../../../src/autonomous/prompt.js'
import { renderThreadHistory } from '../../../src/autonomous/thread-history.js'

const names: Names = {
  self: 'UBOT',
  people: new Map([
    ['UBOT', { name: 'Relay', isBot: true }],
    ['U1', { name: 'Ali <@U9>', isBot: false }],
    ['U2', { name: 'Deploys', isBot: true }],
  ]),
  channels: new Map([['C1', { id: 'C1', name: 'cohabit', purpose: '', isPrivate: false, members: ['U1', 'UBOT'] }]]),
  principals: new Map([['prn_1', 'U1']]),
}

const event = { id: 'e1', principalId: 'prn_1', text: '<@UBOT> ask <@U1> in <#C1|old>', ref: { channel: 'C1', message: '1.1' }, fileIds: [], receivedAt: '2026-12-18' }

describe('Slack names in a chat', () => {
  it('writes mentions and the sender by name, marks Relay as "you", and keeps unknown ids', () => {
    expect(withNames('<@UBOT> <@U2> <@U404> <#C1>', names)).toBe('@Relay (you) <@UBOT> @Deploys (bot) <@U2> <@U404> #cohabit <#C1>')
    // A name cannot forge a second mention.
    expect(senderLabel(names, 'prn_1')).toBe('@Ali U9 <@U1>')
    expect(senderLabel(names, 'prn_2')).toBe('prn_2')
  })

  it('tells a chat its own id and the channel members, with names inside untrusted data', () => {
    const prompt = buildTurnPrompt({ pendingEvents: [event], files: [], chatSessionId: null, chatCwd: null }, [], null, names)
    expect(prompt).toContain('your user id is UBOT')
    expect(prompt).toMatch(/relay:untrusted-data[^]*#cohabit <#C1>: @Ali U9 <@U1>, @Relay \(you\) <@UBOT>/)
    expect(prompt).toContain('from @Ali U9 <@U1>')
    expect(prompt).not.toContain('prn_1')
    expect(slackContext(undefined, 'C1')).toBeNull()
  })

  it('tells a chat it is in a DM and with whom, instead of leaving it to pick a channel', () => {
    const dm = { ...event, ref: { channel: 'D1', message: '1.1' } }
    const prompt = buildTurnPrompt({ pendingEvents: [dm], files: [], chatSessionId: null, chatCwd: null }, [], null, names)
    expect(prompt).toContain('a direct message, not a channel: only you and the person writing to you are in it.\nThe person in it: <relay:untrusted-data>"@Ali U9 <@U1>"')
    expect(prompt).not.toContain('with these members')
    expect(slackContext(names, 'D1', 'prn_1')?.replace(/<relay:untrusted-data>.*?<\/relay:untrusted-data>/gs, '')).not.toContain('Ali')
  })

  it('keeps the DM note when the saved names cannot be read', () => {
    expect(slackContext(undefined, 'D1', 'prn_1')).toContain('a direct message, not a channel')
  })

  it('gives an open chat the message as sent and every Slack name only inside untrusted data', () => {
    const text = withNameLegend('<@UBOT> ask <@U1> in <#C1>', names, 'prn_1')
    expect(text.startsWith('<@UBOT> ask <@U1> in <#C1>\n\nSlack names: <relay:untrusted-data>')).toBe(true)
    expect(text).toContain('sent by @Ali U9 <@U1>')
    expect(text.replace(/<relay:untrusted-data>.*?<\/relay:untrusted-data>/gs, '')).not.toMatch(/Ali|cohabit/)
    expect(withNameLegend('hello', undefined)).toBe('hello')
  })

  it('names a message sent into a running turn', () => {
    expect(renderNewMessages([event], [], names)).toContain('@Relay (you) <@UBOT> ask @Ali U9 <@U1> in #cohabit <#C1>')
  })

  it('shows a chat no Slack name in a channel that hides them', () => {
    const hiding: Names = { ...names, hidden: new Map([['C1', { userId: 'U1', callThem: 'Hassan' }]]) }
    const prompt = buildTurnPrompt({ pendingEvents: [event], files: [], chatSessionId: null, chatCwd: null }, [], renderThreadHistory([{ ts: '1.0', text: 'hi <@U1|Ali>', bot: false, user: 'U1' }], null, hiding, 'C1'), hiding)
    expect(prompt).toContain('You work for Hassan (<@U1>)')
    expect(prompt).toContain('from @Hassan <@U1>')
    expect(prompt).toContain('- @Hassan <@U1>: hi @Hassan <@U1>')
    expect(prompt).not.toContain('Ali')
    // Without a configured user nobody is called by a name.
    const nobody: Names = { ...names, hidden: new Map([['C1', { callThem: 'Hassan' }]]) }
    expect(senderLabel(inChannel(nobody, 'C1'), 'prn_1')).toBe('@teammate <@U1>')
    const bare = buildTurnPrompt({ pendingEvents: [event], files: [], chatSessionId: null, chatCwd: null }, [], null, { ...names, hidden: new Map([['C1', { userId: 'U1' }]]) })
    expect(bare).toContain('from @teammate <@U1>')
    expect(bare).not.toContain('Ali')
    // A wake-up has no new message: the thread's channel still applies.
    expect(buildTurnPrompt({ pendingEvents: [], files: [], chatSessionId: null, chatCwd: null }, ['check again'], null, hiding, 'C1')).toContain('call that person Hassan')
    // Open chats get no turn prompt, so the same note goes with their messages.
    expect(hiddenNote(hiding, 'C1')).toContain('call that person Hassan')
    expect(hiddenNote(hiding, 'C2')).toBeNull()
    // Other channels are unchanged.
    expect(senderLabel(inChannel(hiding, 'C2'), 'prn_1')).toBe('@Ali U9 <@U1>')
  })

  it('does not pass another bot off as Relay in thread history', () => {
    const history = renderThreadHistory(
      [
        { ts: '1.0', text: 'done', user: 'UBOT', bot: true },
        { ts: '1.1', text: 'deployed', user: 'U2', bot: true },
        { ts: '1.2', text: 'webhook', bot: true },
        { ts: '1.3', text: 'thanks <@U1>', user: 'U1', bot: false },
      ],
      null,
      names,
    )
    expect(history).toBe('- relay (you): done\n- @Deploys (bot) <@U2>: deployed\n- another bot: webhook\n- @Ali U9 <@U1>: thanks @Ali U9 <@U1>')
  })

  it('makes channel, here, everyone and group pings harmless, and leaves person mentions', () => {
    expect(withoutBroadcasts('<!channel> <!here|here> <!everyone> <!subteam^S1|@devs> <@U1>')).toBe('channel here everyone devs <@U1>')
    expect(withoutBroadcastsDeep([{ type: 'section', text: { type: 'mrkdwn', text: '<!channel>' }, n: 1 }])).toEqual([{ type: 'section', text: { type: 'mrkdwn', text: 'channel' }, n: 1 }])
  })
})
