import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hiddenNames } from '../../../src/chat/slack/hidden-names.js'

// The shared config has a failover section, so every local file must name its laptop.
const LAPTOP = 'failover:\n  host: test\n'
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hidden-names-'))
  writeFileSync(join(dir, 'relay.config.yaml'), readFileSync('config/relay.config.yaml', 'utf8'))
  writeFileSync(join(dir, 'relay.local.yaml'), LAPTOP)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('hiddenNames', () => {
  it('reads the channels from the local config, for this laptop user', () => {
    writeFileSync(join(dir, 'relay.local.yaml'), `${LAPTOP}slack:\n  hide_names:\n    - channel: C1\n      call_me: Hassan\nlauncher:\n  dm_to: U1\n`)
    expect(hiddenNames(join(dir, 'relay.config.yaml')).get('C1')).toEqual({ callThem: 'Hassan', userId: 'U1' })
  })

  it('hides nothing without the setting or a config, and throws on a broken one', () => {
    expect(hiddenNames(join(dir, 'relay.config.yaml')).size).toBe(0)
    expect(hiddenNames(join(dir, 'absent.yaml')).size).toBe(0)
    writeFileSync(join(dir, 'relay.local.yaml'), `${LAPTOP}slack:\n  hide_names:\n    - name: C1\n`)
    expect(() => hiddenNames(join(dir, 'relay.config.yaml'))).toThrow()
  })
})
