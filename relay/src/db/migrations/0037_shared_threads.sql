-- A thread `relay notify` opened from a chat to another person or a channel
-- (src/cli/notify.ts). Its session is the laptop owner's; everyone added to
-- Relay may reply, and each reply reaches the chat marked with the sender's
-- standing (src/live/shared-thread.ts). decider_principal_id is the person
-- the message asked to decide, null when nobody else was asked.

ALTER TABLE sessions ADD COLUMN shared boolean NOT NULL DEFAULT false;
ALTER TABLE sessions ADD COLUMN decider_principal_id text;
ALTER TABLE sessions
  ADD CONSTRAINT sessions_decider_workspace_fkey
  FOREIGN KEY (decider_principal_id, workspace_id) REFERENCES principals (id, workspace_id);
