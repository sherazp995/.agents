/**
 * The channels whose chats see no Slack names, from this laptop's config
 * (`slack.hide_names`). Read where names are loaded, so the daemon and every
 * `relay` command apply the same setting.
 */

import { existsSync } from 'node:fs'
import { loadRelayConfig } from '../../config/load.js'
import { defaultConfigPath } from '../../config/paths.js'
import type { HiddenChannel } from './directory-text.js'

/** A config that cannot be read throws, so names are then not loaded at all rather than shown. */
export function hiddenNames(configPath: string = defaultConfigPath()): ReadonlyMap<string, HiddenChannel> {
  if (!existsSync(configPath)) return new Map()
  const config = loadRelayConfig(configPath)
  const userId = config.launcher?.dm_to
  return new Map((config.slack?.hide_names ?? []).map((entry) => [entry.channel, { ...(entry.call_me !== undefined ? { callThem: entry.call_me } : {}), ...(userId !== undefined ? { userId } : {}) }]))
}
