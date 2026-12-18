/**
 * Generates the Slack app manifest an operator pastes into
 * api.slack.com/apps when creating the app "from a manifest". The bot scope
 * list comes from scopes.ts rather than being written out again here, so
 * the manifest and the doctor's slack-scopes check can never disagree about
 * what Relay is allowed to ask Slack for, per FR-SLA-4 and FR-SLA-5.
 */
import { DIRECTORY_EVENTS } from './directory-sync.js'
import { SLACK_BOT_SCOPES } from './scopes.js'

export type BuildAppManifestOptions = {
  appName?: string
  description?: string
  backgroundColor?: string
}

const DEFAULT_APP_NAME = 'Relay'
const DEFAULT_DESCRIPTION = 'Chat driven computer use agent'
const DEFAULT_BACKGROUND_COLOR = '#2c2d30'

/**
 * Builds the manifest object Slack's app creation flow accepts, either as
 * JSON directly or converted to YAML by the caller. Socket Mode means no
 * request URL is ever declared, per FR-SLA-8: `event_subscriptions` names
 * only the bot events Relay listens for, with no `request_url` field at
 * all, and `socket_mode_enabled` is always true.
 *
 * No slash commands: Slack gives each command name to one app per
 * workspace, so a second Relay would take the first one's.
 */
export function buildAppManifest(opts: BuildAppManifestOptions = {}): object {
  const appName = opts.appName ?? DEFAULT_APP_NAME

  return {
    display_information: {
      name: appName,
      description: opts.description ?? DEFAULT_DESCRIPTION,
      background_color: opts.backgroundColor ?? DEFAULT_BACKGROUND_COLOR,
    },
    features: {
      bot_user: {
        display_name: appName,
        always_online: false,
      },
      // Without this block Slack defaults the Messages tab to read only,
      // which shows "Sending messages to this app has been turned off" and
      // makes DMs to the bot impossible. The bot can still post to you, so
      // the failure looks like a one way channel rather than a settings
      // problem, which is exactly the bug this block exists to prevent a
      // generated manifest from reintroducing.
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
    },
    oauth_config: {
      scopes: {
        bot: [...SLACK_BOT_SCOPES],
      },
    },
    settings: {
      event_subscriptions: {
        bot_events: ['app_mention', 'message.im', 'message.channels', 'message.groups', ...DIRECTORY_EVENTS],
      },
      interactivity: {
        is_enabled: true,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  }
}
