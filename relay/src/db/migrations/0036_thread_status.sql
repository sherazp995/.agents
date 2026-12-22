-- Where each thread's work stands (src/tasks/status-store.ts), for `relay tasks`, and the answers typed
-- from a terminal that the daemon still has to deliver (src/tasks/terminal-replies.ts). Both only add
-- tables, but like any migration this one makes a laptop on an older build ineligible until it updates.
--
-- revision rises on every new message, every reply report and every accepted terminal answer, so an
-- answer to an older question is refused. guest_host is '' for the owner's own conversation in a thread.

CREATE TABLE thread_status (
  workspace_id        uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  adapter             text        NOT NULL,
  thread_ref          text        NOT NULL,
  guest_host          text        NOT NULL DEFAULT '',
  state               text        NOT NULL CHECK (state IN ('working', 'needs_you', 'waiting', 'finished')),
  note                text        NOT NULL DEFAULT '',
  asked_principal_id  text,
  source              text        NOT NULL CHECK (source IN ('relay', 'reported', 'guess')),
  hidden              boolean     NOT NULL DEFAULT false,
  -- The ticket or PR the thread works on (src/tasks/task-key.ts); threads sharing one are subtasks of it.
  task_key            text,
  -- The newer thread that took this one's task over; a new message here clears it.
  superseded_by       text,
  revision            bigint      NOT NULL DEFAULT 1,
  accepted_reply_id   uuid,
  -- Set only on a folder question asked before any task exists; it lives in the memory of one laptop's
  -- daemon, named here ('' with failover off).
  expires_at          timestamptz,
  asked_host          text        NOT NULL DEFAULT '',
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, adapter, thread_ref, guest_host)
);

CREATE TABLE terminal_replies (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  adapter         text        NOT NULL,
  thread_ref      text        NOT NULL,
  sender_user_id  text        NOT NULL,
  body            text        NOT NULL,
  revision        bigint      NOT NULL,
  state           text        NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'handed', 'refused')),
  reason          text        NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX terminal_replies_queued_idx ON terminal_replies (workspace_id, created_at) WHERE state = 'queued';
