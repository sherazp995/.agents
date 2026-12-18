import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const SCRIPT = resolve('scripts/move-local-settings.mjs')
const OLD = `logging:
  level: info
slack:
  # who may set reminders
  reminders:
    - channel: C0123456789
      act_as: U0123456789

failover: {}

# whose DM
launcher:
  dm_to: U0123456789
`
const NEW = 'logging:\n  level: info\nfailover: {}\n'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

/** A checkout whose history once held the settings in the shared config. */
function checkout(local?: string) {
  const root = mkdtempSync(join(tmpdir(), 'relay-move-'))
  roots.push(root)
  mkdirSync(join(root, 'config'))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root })
  git('init', '-q')
  for (const shared of [OLD, NEW]) {
    writeFileSync(join(root, 'config', 'relay.config.yaml'), shared)
    git('add', '-A')
    git('commit', '-qm', 'config')
  }
  const path = join(root, 'config', 'relay.local.yaml')
  if (local !== undefined) writeFileSync(path, local)
  return { root, path, run: () => execFileSync('node', [SCRIPT, root]), read: () => readFileSync(path, 'utf8') }
}

describe('move-local-settings', () => {
  it('copies the removed settings into the local config once, so a later removal stays', () => {
    const laptop = checkout('failover:\n  host: laptop\n')

    laptop.run()
    expect(parse(laptop.read())).toEqual({
      failover: { host: 'laptop' },
      launcher: { dm_to: 'U0123456789' },
    })
    expect(laptop.read()).toContain('# whose DM\nlauncher:')

    writeFileSync(laptop.path, 'failover:\n  host: laptop\n')
    laptop.run()
    expect(laptop.read()).toBe('failover:\n  host: laptop\n')
  })

  it('keeps a setting the laptop already has', () => {
    const laptop = checkout('launcher:\n  dm_to: U9999999999\n')

    laptop.run()

    expect(parse(laptop.read()).launcher).toEqual({ dm_to: 'U9999999999' })
  })

  it('gives a fresh install nothing from history', () => {
    const fresh = checkout()

    fresh.run()

    expect(existsSync(fresh.path)).toBe(false)
  })

  it('gives a later clone nothing, even once it names itself', () => {
    const source = checkout()
    const clone = `${source.root}-clone`
    roots.push(clone)
    execFileSync('git', ['clone', '-q', source.root, clone])
    const local = join(clone, 'config', 'relay.local.yaml')
    writeFileSync(local, 'failover:\n  host: new\n')

    execFileSync('node', [SCRIPT, clone])

    expect(readFileSync(local, 'utf8')).toBe('failover:\n  host: new\n')
  })

  it('fails and leaves a local file it cannot append to as it was', () => {
    const laptop = checkout('{failover: {host: laptop}}\n')

    expect(() => laptop.run()).toThrow()

    expect(laptop.read()).toBe('{failover: {host: laptop}}\n')
    expect(existsSync(join(laptop.root, 'tmp', 'local-settings-moved'))).toBe(false)
  })
})
