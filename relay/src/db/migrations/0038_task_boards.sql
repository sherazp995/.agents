-- Task boards (README, "Task boards"). Each source of a board (a program, a
-- synced tracker, the user's own cards) sends or adds its own cards, and the
-- Tasks page shows them together. A card holds short facts only: no task text,
-- code or command output, and no project's settings.
CREATE TABLE task_boards (
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name          text        NOT NULL,
  -- Alerts post in one thread a day: the day, the channel and the queued
  -- message that opens it.
  alert_day     date,
  alert_channel text,
  alert_post    uuid,
  PRIMARY KEY (workspace_id, name)
);

CREATE TABLE task_sources (
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  board         text        NOT NULL,
  source        text        NOT NULL,
  -- Set by a sender that is the only machine allowed to write this source;
  -- NULL when either laptop may.
  publisher     text,
  -- Grows with each send, so a late one never replaces a newer one.
  revision      bigint      NOT NULL,
  running       boolean     NOT NULL DEFAULT false,
  received_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, board, source),
  FOREIGN KEY (workspace_id, board) REFERENCES task_boards(workspace_id, name) ON DELETE CASCADE
);

-- Numbers a sync takes before it reads its source (`relay board stamp`).
CREATE SEQUENCE task_board_stamps;

CREATE TABLE task_cards (
  workspace_id  uuid    NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  board         text    NOT NULL,
  source        text    NOT NULL,
  key           text    NOT NULL,
  position      integer NOT NULL,
  lane          text    NOT NULL CHECK (lane IN ('todo', 'needs_you', 'working', 'ci', 'waiting', 'ready', 'done', 'handed_back')),
  title         text    NOT NULL,
  label         text    NOT NULL DEFAULT '',  -- what people call it; the key when empty
  link          text    CHECK (link LIKE 'https://%'),
  -- Whatever else its project shows: [{name, value, url?}].
  facts         jsonb   NOT NULL DEFAULT '[]',
  stages        jsonb   NOT NULL DEFAULT '[]',
  PRIMARY KEY (workspace_id, board, source, key),
  FOREIGN KEY (workspace_id, board, source) REFERENCES task_sources(workspace_id, board, source) ON DELETE CASCADE
);

-- Who took a card. Kept apart from the cards, so it outlives a sync that
-- drops a card and later brings it back.
CREATE TABLE task_claims (
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  board         text        NOT NULL,
  source        text        NOT NULL,
  key           text        NOT NULL,
  holder        text        NOT NULL,
  claimed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, board, source, key),
  FOREIGN KEY (workspace_id, board) REFERENCES task_boards(workspace_id, name) ON DELETE CASCADE
);
