import { execFile, execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const run = promisify(execFile)
const wrapper = resolve(import.meta.dirname, '../../bin/relay')

/** A PATH whose launchctl records its arguments, answers `print`, and exits with `kickstartExit` on kickstart. */
function fakeLaunchctl(kickstartExit: number, daemonPid?: number): { readonly path: string; readonly calls: string } {
  const dir = mkdtempSync(join(tmpdir(), 'relay-restart-'))
  const calls = join(dir, 'calls')
  writeFileSync(calls, '')
  const stub = join(dir, 'launchctl')
  writeFileSync(stub, `#!/bin/sh\necho "$*" >> "${calls}"\necho launchctl-noise\n[ "$1" = print ] && echo "  pid = ${daemonPid ?? ''}"\n[ "$1" = kickstart ] && exit ${kickstartExit}\nexit 0\n`)
  chmodSync(stub, 0o755)
  return { path: `${dir}:/usr/bin:/bin`, calls }
}

/** An empty RELAY_HOME, so no test ever sees or signals this machine's daemon. */
const env = (path: string, home = mkdtempSync(join(tmpdir(), 'relay-home-'))) => ({ PATH: path, HOME: tmpdir(), RELAY_HOME: home })

describe('relay restart', () => {
  it('kickstarts the launchd service without building, and prints only its own line', async () => {
    const fake = fakeLaunchctl(0)
    const { stdout } = await run(wrapper, ['restart'], { env: env(fake.path) })
    expect(stdout).toBe('restarted com.relay.orchestrator\n')
    const service = `gui/${process.getuid?.()}/com.relay.orchestrator`
    expect(readFileSync(fake.calls, 'utf8').trim().split('\n')).toEqual([`print ${service}`, `print ${service}`, `print ${service}`, `kickstart -k ${service}`])
  })

  it('exits 1 and says so when launchctl refuses the restart', async () => {
    const fake = fakeLaunchctl(5)
    const failure = await run(wrapper, ['restart'], { env: env(fake.path) }).catch((error: unknown) => error as { code: number; stderr: string })
    expect(failure).toMatchObject({ code: 1, stderr: expect.stringContaining('launchctl could not restart com.relay.orchestrator') })
  })

  it('says no daemon is running when neither launchd nor systemd is on PATH', async () => {
    // Only the tools the wrapper needs, linked in: the real launchctl lives in /bin, so /bin itself must not be on PATH.
    const bin = mkdtempSync(join(tmpdir(), 'relay-restart-none-'))
    for (const tool of ['bash', 'dirname', 'readlink', 'id']) symlinkSync(execFileSync('/usr/bin/which', [tool], { encoding: 'utf8' }).trim(), join(bin, tool))
    const { stdout } = await run(wrapper, ['restart'], { env: env(bin) })
    expect(stdout).toBe('no daemon is running, so none was restarted; start it with relay start\n')
  })

  it('waits while a daemon that cannot hand over has a run, then restarts it', async () => {
    // A stand-in daemon with one child that ends on its own, as an agent run would.
    const stand = spawn('bash', ['-c', 'sleep 8 & wait; exec sleep 30'], { stdio: 'ignore' })
    const fake = fakeLaunchctl(0, stand.pid)
    const started = Date.now()
    const { stdout, stderr } = await run(wrapper, ['restart'], { env: env(fake.path) })
    stand.kill('SIGKILL')
    expect(Date.now() - started).toBeGreaterThan(2500)
    expect(stderr).toContain('restarts once they finish')
    expect(stdout).toBe('restarted com.relay.orchestrator\n')
  }, 30_000)

  it('asks the parent to hand over instead of restarting the service, and waits for the new daemon', async () => {
    const home = mkdtempSync(join(tmpdir(), 'relay-home-'))
    mkdirSync(join(home, 'run'))
    const state = join(home, 'run', 'relay-supervisor.pid')
    // A stand-in parent: its command line names relay-orchestrator, and SIGHUP records a new child.
    const script = join(home, 'relay-orchestrator.sh')
    // As the real one records it: the old child answers while the new one starts, and the file changes before it is ready.
    writeFileSync(script, `trap 'echo "$$ 111 222" > "${state}"; sleep 2; echo "$$ 222 111" > "${state}"' HUP\necho "$$ 111" > "${state}"\nwhile :; do sleep 0.1; done\n`)
    const parent = spawn('bash', [script], { stdio: 'ignore' })
    while (!existsSync(state)) await new Promise((resolve) => setTimeout(resolve, 20))
    const fake = fakeLaunchctl(0)
    const started = Date.now()
    const { stdout } = await run(wrapper, ['restart'], { env: env(fake.path, home) })
    parent.kill('SIGKILL')
    expect(Date.now() - started).toBeGreaterThan(1500)
    expect(stdout).toBe('handed over to a new daemon; runs in progress carry on\n')
    expect(readFileSync(fake.calls, 'utf8')).toBe('')
  }, 30_000)

  it('counts the run that is asking for the restart, so it is not cut', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-restart-own-'))
    const pidFile = join(dir, 'pid')
    const fake = fakeLaunchctl(0)
    writeFileSync(join(fake.path.split(':')[0] ?? '', 'launchctl'), `#!/bin/sh\necho "$*" >> "${fake.calls}"\n[ "$1" = print ] && echo "  pid = $(cat "${pidFile}")"\nexit 0\n`)
    // The stand-in daemon's only child is the restart itself, as when a run of an old daemon asks for one.
    const daemon = spawn('bash', ['-c', `echo $$ > "${pidFile}"; "$0" restart & wait`, wrapper], { env: env(fake.path), stdio: 'ignore', detached: true })
    await new Promise((resolve) => setTimeout(resolve, 3000))
    process.kill(-(daemon.pid as number), 'SIGKILL')
    expect(readFileSync(fake.calls, 'utf8')).toContain('print ')
    expect(readFileSync(fake.calls, 'utf8')).not.toContain('kickstart')
  }, 30_000)
})
