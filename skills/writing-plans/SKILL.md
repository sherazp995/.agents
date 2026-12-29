---
name: writing-plans
description: The one format for every implementation plan, written so the user or a junior developer can read it top to bottom and understand what changes, why, and what they must decide. Plain-language summary first, decisions for the user near the top, text-box flowcharts of how the flow works today and how it will work after the change, a Today/After table, a checklist of steps, tests in plain words, and technical proof (file:line, advisor opinions, commands) in an appendix. Use whenever a plan is written or rewritten: doing-substantial-work step 2, rethink drafts, planner subagents, plan mode, or when the user says a plan is unclear or hard to read.
---

# Writing plans

A plan is read by people before it is read by agents. The user, or a junior developer who has never seen the ticket, must be able to answer three questions from the first screen: what is wrong or missing, what will be different afterwards, and what do I need to decide. Proof for reviewers and builders goes lower down, in the appendix.

Write every plan to its plan file (`~/.agents/tmp/plans/`, or plan mode's own plans folder) and show the user its summary and path, asking its open decisions, never a plan only in chat. The `plan-guard` hook delivers this skill the first time a session writes a plan, gives the planning steps for each new plan file, and sends back missing or out-of-order sections; once the status says `Waiting for`, it also refuses a plan without its follow-up list, its Log, and its archify diagram.

This skill sets the shape only. How a plan is made (interview, advisor opinions, approval, the plan file path) stays with `doing-substantial-work`, `rethink` and `interview-me`.

## The sections, in order

Copy [references/template.md](references/template.md). A filled example is in [references/example.md](references/example.md).

1. **Title and status lines.** `# <ticket>: <what changes, in plain words>`, then the ticket link, branch, plan file path, and a `Status:` line: `Waiting for your decisions`, `Waiting for approval`, `Approved <date>`, `Building`, `Done`. A plan made with `rethink` adds an `Advisor status:` line with its result (`agreed`, `open points` or `advisor unavailable`).
2. **`## In short`.** One paragraph, at most five sentences: what is broken or missing today, what we will do, who notices the difference. No file names, no class names.
3. **`## Decisions for you`.** Only questions the user must answer: product or business choices the ticket, the user's earlier answers and the code don't settle, or a change to screens or data the ticket doesn't name. Each as a short heading, then the options, our recommendation and what the build does if the plan is approved without a choice. A straightforward choice (the plain reading of the ticket, the repo's existing pattern, a dependency order, a safe default) is not a question: list it under `Settled in the plan:` in this section, one line each with its reason. `None` when nothing is left for the user. Questions go here, never only in the appendix. Once the user replies, each question gets `- Answer: "<their words>"` under its `###` heading.
4. **`## How it works today`** and **`## How it will work`.** Text-box flowcharts (below). One chart per flow the ticket touches.
5. **`## What changes`.** A table with one row per behaviour: `| Area | Today | After | Why |`. Write what a user sees or what the system does, not what the code does.
6. **`## Confirmed intent`.** The six `interview-me` restate lines (Outcome, User, Why now, Success, Constraint, Out of scope), then `- Your yes: "<their words>"`, the reply that confirmed them. `plan-guard` sends back a plan marked `Waiting for approval` that lacks this line or an answer, or quotes words the user never typed or picked in this chat (a quote starts at the beginning of a line or sentence of theirs). In a Claude chat Relay started for a Slack thread the words may be a Relay operator's: write their name after the quote, `- Answer: "<their words>" (<name>, Slack)`, and the answer goes to Relay's audit log. Any other chat that records no words of theirs (a headless run) is checked for the lines only.
7. **`## Steps`.** A checklist. Each step: one plain sentence, then `Files:` and `Done when:` lines. Steps are ordered so each one can be checked on its own. `Done when:` states the behaviour itself, never "the specs below": the approval stamp covers only Confirmed intent, Steps and Checks.
8. **`## Tests`.** One line per test in plain words ("an account holder with an empty card sees the family loans"), with the spec file at the end of the line.
9. **`## Checks`.** The exact commands that prove the work, in a code block.
10. **`## Risks and not doing`.** Three short lists: what could go wrong and how we guard it; what is deliberately out of scope; `Follow-up ticket suggestions:` for pre-existing issues and out-of-scope improvements found while planning or reviewing, one line each with its evidence.
11. **`## Appendix`.** Everything the builder or reviewer needs as proof: `### Root cause` with `file:line`, `### Overlap with open PRs`, `### Request (verbatim)` with the ticket text and screenshots, and any separate ticket suggestions.
12. **Sections other skills own**, when they apply: `## Advisor opinions` and `## Review pre-check` (rethink), then `## Log` last.

Keep the headings `## Confirmed intent`, `## Steps`, `## Checks` and `## Log` exactly as written: other tools read those sections by name.

## Scope

Steps cover the task and what it depends on, nothing else. A step belongs in the plan only when the ticket's text asks for it, or the ticket's change would break, lose data, send twice or miss its "Done when" without it. Pre-existing issues, hardening of neighbouring code, extra filters or fallbacks and refactors go to `Follow-up ticket suggestions`, not to Steps. The same test applies to every suggestion from an advisor or a plan review: take it when it passes, otherwise list it as a follow-up.

## Text-box flowcharts

Plain characters only, so a chart looks the same in the chat, a terminal, an editor and GitHub. Put each chart in a ```text block.

```text
( Start or end )          [ A step the user or system takes ]
< A question? >           --yes-->   arrows, labelled when they branch
```

- Draw the flow as the user experiences it: pages, buttons, what they see. Use the screen's own words ("No loans", "Renew"), not method names. When there is no user-facing flow (a job, an import, a refactor), draw the data flow the same way.
- Draw today's flow and the planned flow as two charts with the same starting box, so the reader can compare them line by line.
- Tag each box that differs. In the after chart: `NEW:` or `CHANGED:` at the start of the box text. In the today chart: `BUG:` on the box that goes wrong, `REMOVED:` on a box that will go away.
- Keep charts narrow (about 72 characters) and short (about 12 boxes). Split a longer flow into several charts, each with a one-line caption.
- Skip the charts only for a change with no flow at all (a copy fix, a config value). Say so in one line under the heading.
- When the `archify` skill is installed (`~/.agents/skills/archify`), every plan also gets an archify diagram: of the same flows, today and after, or for a plan with no flow, of what it changes, made with that skill (run with `ARCHIFY_UPDATE_CHECK_DISABLED=1`) in `~/.agents/tmp/plans/.archify/`. Link its HTML from the Appendix under `### Diagram` and give the link when the plan is shown. The text charts stay: they read in any terminal and are what the plan is checked against.

Example:

```text
TODAY
( Account holder opens My loans )
              |
              v
< Books on their own card? >--no-->[ BUG: "No loans" ]
              | yes
              v
[ List from own card only ]

AFTER
( Account holder opens My loans )
              |
              v
[ CHANGED: List from every card in the family ]
              |
              v
[ Title, due date and card holder shown ]
```

## Writing rules

- Plain words. Explain a term the first time it appears ("ISBN, the number on the back of a book"). Use the names the user sees in the app.
- No `file:line`, class or method names above `## Steps`. Inside Steps, file paths only. Line numbers and code detail live in the appendix.
- Short sentences, one point per bullet, no dashes in prose (rule 45).
- Every claim in the appendix carries its proof: `path:line`, a command and its output, or a ticket quote.
- Recommendations are stated, not hedged: "We recommend X because Y."
- Nothing is called agreed, approved or verified unless it was.

## Showing the plan in chat

Show, in this order: the status line, `In short`, both flowcharts, the steps one line each, and the plan file's full path. Show no table in chat: `What changes` stays in the file. Then ask every open decision as `interview-me` "Plan decisions" says, with a recommended answer, instead of listing it. With none left, ask for approval. The rest stays in the file. When the plan is only a rewrite of an earlier one, say what changed in one line first.
