// One-time move for a laptop set up before these settings left the shared
// config: copies `launcher` from the last committed
// config/relay.config.yaml that had them into this laptop's
// config/relay.local.yaml. `relay update` runs it before the restart.
//
// It reads only commits this checkout has had checked out (its reflog), so a
// later clone never picks up someone else's channels. It does nothing without
// relay.local.yaml, and nothing after its first run, so a setting removed
// later stays removed.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

// Reminder channels moved to the database instead (src/reminders/store.ts).
const KEYS = ['launcher']
const root = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..')
const local = join(root, 'config', 'relay.local.yaml')
const done = join(root, 'tmp', 'local-settings-moved')

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })

/** The top-level block of `key`, with the comment lines right above it. */
function block(text, key) {
  const lines = text.split('\n')
  let start = lines.findIndex((line) => line.startsWith(`${key}:`))
  let end = start + 1
  while (end < lines.length && /^(\s|$)/.test(lines[end])) end += 1
  while (start > 0 && lines[start - 1].startsWith('#')) start -= 1
  return lines.slice(start, end).join('\n').trimEnd()
}

function lastCommitted(key) {
  for (const commit of new Set(git('log', '-g', '--format=%H', 'HEAD').split('\n').filter(Boolean))) {
    let text
    try {
      text = git('show', `${commit}:./config/relay.config.yaml`)
    } catch {
      continue // a commit from before the file existed
    }
    if (parse(text)?.[key] !== undefined) return text
  }
  return undefined
}

if (existsSync(local) && !existsSync(done)) {
  const have = parse(readFileSync(local, 'utf8')) ?? {}
  const shared = parse(readFileSync(join(root, 'config', 'relay.config.yaml'), 'utf8')) ?? {}
  const moved = []
  let text = readFileSync(local, 'utf8')
  for (const key of KEYS) {
    if (have[key] !== undefined || shared[key] !== undefined) continue
    const source = lastCommitted(key)
    if (source === undefined) continue
    text += `\n${block(source, key)}\n`
    moved.push(key)
  }
  if (moved.length > 0) {
    // Throws, writing neither the file nor the marker, when the file's shape cannot take an appended block.
    parse(text)
    writeFileSync(local, text)
    console.log(`Moved ${moved.join(' and ')} from the shared config to ${local}; check them there.`)
  }
  mkdirSync(dirname(done), { recursive: true })
  writeFileSync(done, '')
}
