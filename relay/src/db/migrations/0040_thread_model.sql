-- The model and effort an owner asked for in the thread (src/autonomous/model-choice.ts);
-- null runs on Relay's own.
ALTER TABLE autonomous_tasks ADD COLUMN agent_model text;
ALTER TABLE autonomous_tasks ADD COLUMN agent_effort text;
