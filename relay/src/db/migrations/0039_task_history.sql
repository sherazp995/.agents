-- Task boards keep every card (README, "Task boards"). A complete send moves
-- an open card it leaves out to Done instead of deleting it, a card may take a
-- new number, and each board keeps its own column names, order and hiding.
ALTER TABLE task_boards ADD COLUMN columns jsonb NOT NULL DEFAULT '[]';  -- [{lane, name, shown}], in order

ALTER TABLE task_cards ADD COLUMN left_list  boolean     NOT NULL DEFAULT false;  -- relay moved it to Done
ALTER TABLE task_cards ADD COLUMN changed_at timestamptz NOT NULL DEFAULT now();  -- its content or shown column
ALTER TABLE task_cards ADD COLUMN was        text[]      NOT NULL DEFAULT '{}';   -- the numbers it had before

CREATE INDEX task_cards_changed ON task_cards (workspace_id, changed_at DESC);
