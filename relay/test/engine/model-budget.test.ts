import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The resolver lives under the home folder, so a fake home stands in for it, on CI too.
describe("Codex's model is asked for per login", () => {
  const home = process.env.HOME
  const dirs: string[] = []
  afterEach(() => {
    process.env.HOME = home
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function withResolver(script: string) {
    const dir = mkdtempSync(join(tmpdir(), 'relay-home-'))
    dirs.push(dir)
    const scripts = join(dir, '.agents', 'skills', 'model-budget', 'scripts')
    mkdirSync(scripts, { recursive: true })
    writeFileSync(join(scripts, 'models.py'), script)
    process.env.HOME = dir
    vi.resetModules()
    return (await import('../../src/engine/model-budget.js')).codexModel
  }

  it("asks for the tier with the login's own folder", async () => {
    const codexModel = await withResolver('import os, sys\nprint("-".join(sys.argv[1:]) + "@" + os.environ["CODEX_HOME"])\n')

    expect(await codexModel('small', { CODEX_HOME: '/logins/two' })).toBe('resolve-codex-small@/logins/two')
  })

  it('asks for a family a thread names', async () => {
    const codexModel = await withResolver('import sys\nprint("-".join(sys.argv[1:]))\n')

    expect(await codexModel('astra', {})).toBe('resolve-codex-astra')
  })

  it('names nothing when the resolver cannot tell', async () => {
    const codexModel = await withResolver('raise SystemExit(1)\n')

    expect(await codexModel('middle', {})).toBeUndefined()
  })
})
