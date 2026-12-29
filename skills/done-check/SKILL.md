---
name: done-check
description: How to run the done check that the done-check Stop hook asks for. Use when the hook says to read a done-check data file, or when asked how the done check works. The hook writes only this turn's data (request, change, incidents) to a file; the rules live here.
---

# Done check

The Stop hook found a finished-looking task and wants it verified once. It does not repeat the instructions; it points at a data file (`~/.agents/tmp/done-check/<id>.md`) holding only this turn's facts. Read that file, then follow this skill.

## 1. Pick who checks

The data file's `Mode` line says which.
- `code`: start one fresh read-only subagent on the middle tier at medium effort, named on the call (`model-budget`; Claude Code: the Agent tool, general-purpose; Codex: a new subagent with `fork_turns: "none"`, or if you have none, redo the check yourself from scratch). Tell it to read the data file and this skill itself; do not paste either into its prompt. It gets only the data file's contents: the request, the change, the check commands from the plan, and the incidents.
- `prose-only`: the change touches only prose files, so do the check yourself from the data file rather than from what you remember intending: reread the request, read the whole change and rerun the check commands.

## 2. What the check reports

Read-only. It reports:
- COMPLETION: each part of the request as DONE or MISSING, with file:line evidence.
- CORRECTNESS: each check command rerun with its exit code; bugs or wrong files in the full diff; any claim the diff contradicts; changes no request or plan covers.
- RULES (59 and 60 in `~/.agents/AGENTS-RULES.md`): a code change with behaviour and no test or command that proves it, unless the final message says no check was possible and what was verified instead; a request part open to more than one reading that was built one way while the final message never names the reading taken.
- MEMORY: run the `agents-hub memory show --cwd <repo>` command from the data file and read only the memories whose one-line hook touches this request or change; each one that applies, FOLLOWED or BROKEN with file:line evidence.
- LESSONS (only when the data file lists incidents; otherwise skip it): each real incident (the user correcting the agent, a failure the agent caused, a fix after a review found its bug; not an expected failure such as a test run red before its fix) with the memory file that holds its lesson (under `~/.claude/projects/*/memory/` or `~/.agents/memory/`), or MISSING.

## 3. What to do with the report

Fix every MISSING item, every real correctness finding, every RULES finding (add the missing check and run it, or name the reading taken) and every BROKEN memory. Rerun the affected checks and keep the commit rules (amend when git-guard says so). Save each MISSING lesson as a memory following rule 58 in `~/.agents/AGENTS-RULES.md`, as you fix a MISSING request part, before the DONE-CHECK line. If a fix needs the user's decision, do not guess: end with OPEN and name it.

If the data file has an autonomous-run section, follow its disposition policy for every finding and delete only temp files: keep the run directory and its deliverables.

## 4. Ending

Only when you will end with PASS: first follow the storage-cleanup skill (`~/.agents/skills/storage-cleanup/SKILL.md`) in its end-of-task mode, and write its one-line result just above the DONE-CHECK line. Ending with OPEN skips it, so the open work keeps its files.

Your final message is the one the user sees, and this check turn replaces the answer they asked for. So first write the full answer to the user's request again, in the final message itself, never only "see above" or a note about the check. Then end with exactly one line:
DONE-CHECK: PASS
or
DONE-CHECK: OPEN: <what is still open, one line>
