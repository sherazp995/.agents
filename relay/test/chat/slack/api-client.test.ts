import { describe, expect, it, vi } from 'vitest'
import { CONFIRM_MODAL_BLOCK_ID, CONFIRM_MODAL_CALLBACK_ID, EDIT_MODAL_BLOCK_ID, EDIT_MODAL_CALLBACK_ID } from '../../../src/approvals/blockkit.js'
import { createLiveSlackApiClient, viewFallbackErrors } from '../../../src/chat/slack/api-client.js'
import { SHELL_PASSWORD_BLOCK_ID, SHELL_PASSWORD_CALLBACK_ID, SHELL_PASSWORD_GENERIC_ERROR } from '../../../src/chat/slack/shell-password.js'

describe('viewFallbackErrors', () => {
  const approvalText = 'Something went wrong; your decision was not recorded. Please try again.'

  it.each([
    [CONFIRM_MODAL_CALLBACK_ID, CONFIRM_MODAL_BLOCK_ID, approvalText],
    [EDIT_MODAL_CALLBACK_ID, EDIT_MODAL_BLOCK_ID, approvalText],
    [SHELL_PASSWORD_CALLBACK_ID, SHELL_PASSWORD_BLOCK_ID, SHELL_PASSWORD_GENERIC_ERROR],
    ['unknown_popup', CONFIRM_MODAL_BLOCK_ID, approvalText],
  ])('puts the error for %s on its own block', (callbackId, blockId, text) => {
    expect(viewFallbackErrors(callbackId)).toEqual({ [blockId]: text })
  })
})

const sent = vi.hoisted(() => [] as unknown[])
vi.mock('@slack/web-api', async (original) => ({
  ...(await original<typeof import('@slack/web-api')>()),
  WebClient: class {
    #record = async (args: unknown) => (sent.push(args), { ok: true, ts: '1.1' })
    chat = { postMessage: this.#record, update: this.#record }
    files = { uploadV2: this.#record }
  },
}))

describe('createLiveSlackApiClient', () => {
  it('pings nobody broadly on a post, an edit or an upload comment', async () => {
    const client = createLiveSlackApiClient('xoxb-test')
    const blocks = [{ type: 'markdown', text: '<!here> <@U1>' }]
    await client.postMessage({ channel: 'C1', text: '<!channel>', blocks })
    await client.updateMessage({ channel: 'C1', ts: '1.1', text: '<!everyone>', blocks })
    await client.uploadFile({ channel: 'C1', filename: 'a.md', bytes: new Uint8Array(), comment: '<!channel>' })

    expect(JSON.stringify(sent)).not.toContain('<!')
    expect(sent).toHaveLength(3)
    expect(JSON.stringify(sent)).toContain('here <@U1>')
  })
})
