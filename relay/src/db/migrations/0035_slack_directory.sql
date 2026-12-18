-- Who is who in Slack (src/chat/slack/directory-store.ts): the channels Relay
-- is in, the people in them, and who is a member of which. Names only, never
-- email. Being listed here gives nobody access: that stays with principals.
--
-- seen_at is when the fact was read from Slack, on the database clock. A write
-- applies only when it is newer, so two laptops refreshing at once, or a slow
-- refresh finishing after a leave event, never bring old facts back. Leaving
-- marks a row present = false instead of deleting it, for the same reason.

CREATE TABLE slack_people (
  workspace_id  uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id       text        NOT NULL,
  name          text        NOT NULL,
  is_bot        boolean     NOT NULL DEFAULT false,
  is_self       boolean     NOT NULL DEFAULT false,
  seen_at       timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE slack_channels (
  workspace_id  uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  channel_id    text        NOT NULL,
  name          text        NOT NULL,
  purpose       text        NOT NULL DEFAULT '',
  is_private    boolean     NOT NULL DEFAULT false,
  present       boolean     NOT NULL,
  seen_at       timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_id)
);

CREATE TABLE slack_channel_members (
  workspace_id  uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  channel_id    text        NOT NULL,
  user_id       text        NOT NULL,
  present       boolean     NOT NULL,
  seen_at       timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_id, user_id)
);
