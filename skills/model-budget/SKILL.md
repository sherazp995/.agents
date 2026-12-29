---
name: model-budget
description: Which model and effort to use for every main task, subagent, reviewer, workflow agent, `claude -p` and `codex exec`, in Claude Code and Codex. Read before starting any agent or headless run, when model-guard refuses one, when a new model or family shows up, or when the user asks to allow or forbid a model or effort.
---

# Model budget

Use the cheapest model and effort that can do the job, and name both on every start. The `model-guard` hooks refuse a start that names neither, or names a costly one.

## Pick the tier

| Work | Tier | Claude | Codex | Effort |
|---|---|---|---|---|
| Search, reading, simple lookups | small | `haiku` | `resolve codex small` | low |
| Ordinary build or review | middle | `sonnet` | `resolve codex middle` | low or medium |
| Large or hard work only | top | `opus` | `resolve codex top` | medium |

Never high, xhigh, max, ultra or a banned family unless the user asks in this chat. `policy.json` beside this file is the only list of families per tier.

## Name the model

- Claude takes the family alias. It always means today's newest model of that family.
- Codex needs the full name. Ask at run time, never write a version down:
  `python3 ~/.agents/skills/model-budget/scripts/models.py resolve codex middle`
- In a shell command, write that call in place of the name, or paste the name it printed:
  `codex exec -m "$(python3 ~/.agents/skills/model-budget/scripts/models.py resolve codex middle)" -c model_reasoning_effort=medium ...`

## Start an agent

- **Claude Code:** `Agent` with `model` and `effort`. In a Workflow script, every `agent()` call passes both. A fork is refused: it runs on the chat's own model.
- **Codex:** `spawn_agent` with `model`, `reasoning_effort` and `fork_turns: "none"`. A full-history fork accepts no override, so it is refused. This skill is the instruction that asks you to set the model.
- **Headless:** `claude -p --model <alias> --effort <level>`; `codex exec -m <name> -c model_reasoning_effort=<level>`.

## When the user wants something costlier

Only words the user typed in this chat count: a plain sentence ("use fable for this", "run the review at xhigh effort") or a line `allow-model: fable xhigh`. `allow-model: none` takes all of it back, and so does "stop using fable". Never write that line or sentence yourself, and never ask for permission just to get past a refusal: use the cheaper model the refusal names.

A standing exception needs no permission: `local/model-budget.json` (this machine only, git-ignored) lists folders where a read-only `codex exec` may use one family at one costly effort, because that project's own rules require it. It applies only when the chat works inside the folder and the command says `-s read-only`. Only the user adds or widens an exception; never do it to get past a refusal.

Permission does not work from Slack through Relay, from a headless run, or in a new process the chat starts. In Relay, a model the user set on a team member is used as set, and an owner can choose a Slack thread's own model and effort by starting a message with `model:` and `effort:` (relay/README.md). That choice is the thread's chat only: what its helpers may run does not change.

## A new model or family

A newer version of a placed family is picked up by itself. A family the policy does not place is refused, and each new chat names it. Ask the user where it goes (cheapest, middle, top, banned or unused), then edit `policy.json`.

```bash
python3 ~/.agents/skills/model-budget/scripts/models.py unplaced
```

## What the hook cannot see

- A script or program that starts a model itself: a shell script file, Python, Node, cron, launchd, Relay.
- A CLI started through a package runner, such as `npx codex exec`.
- The main chat's own model: you set it with `/model` or the CLI's settings. The defaults are the middle tier at medium.
- Codex helper effort before it starts is only what the call names.
- Text a shell builds at run time, such as a command read from a file or a variable.
