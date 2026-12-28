import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Points RELAY_HOME at a copy of the committed config with a laptop name, so a
 * test that loads the runtime config needs no relay.local.yaml on the machine.
 * Returns the function that puts the environment back.
 */
export function useTestRelayHome(local = 'failover:\n  host: test\n'): () => void {
  const before = process.env.RELAY_HOME
  const home = mkdtempSync(join(tmpdir(), 'relay-home-'))
  mkdirSync(join(home, 'config'))
  writeFileSync(join(home, 'config', 'relay.config.yaml'), readFileSync('config/relay.config.yaml', 'utf8'))
  writeFileSync(join(home, 'config', 'relay.local.yaml'), local)
  process.env.RELAY_HOME = home
  return () => {
    if (before === undefined) delete process.env.RELAY_HOME
    else process.env.RELAY_HOME = before
    rmSync(home, { recursive: true, force: true })
  }
}
