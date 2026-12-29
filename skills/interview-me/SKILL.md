---
name: interview-me
description: Find out what the user actually wants, and get their decisions, before any plan exists. By default it runs the short form, restating the intent in six lines to get an explicit yes. When the intent is unclear (or the user asks), grill them. Map the decisions as a tree and ask every one that is ready, in rounds, each with a recommended answer, until none are left. Also asks a written plan's open decisions, each with a recommended answer. Runs before a plan is written (doing-substantial-work step 2, plan mode, work-council, any "plan this" request). Also use when the user says "interview me", "grill me", "are we sure?" or "stress-test my thinking". Skipped for mechanical asks (rename, typo, file move) and pure questions.
---

# Interview me

What people ask for and what they want differ. "A dashboard" may mean "a list". "Make it faster" has no number. The cheapest moment to find the gap is before the plan, so this runs first in every planning phase, as cheaply as the request allows.

The interview method is adapted from `grilling`, the skill behind `grill-me`, in [mattpocock/skills](https://github.com/mattpocock/skills) (MIT, © 2026 Matt Pocock).

## When it runs

- **Before a plan is written:** `doing-substantial-work` step 2, plan mode, `work-council`, `llm-council` questions about what to build, and any "plan this" request.
- **Short form (the default):** read the code first, then go straight to the restate and ask for a yes. The user's corrections refine it.
- **Full interview** only when the intent is unclear (you could not fill a restate line with a confident guess) or the user asks ("interview me", "grill me").
- **Skip it** only when nothing will be planned: mechanical work (rename, typo, format, file move) or pure information questions. A request that already answers all six restate lines still gets the restate when a plan will be written: the plan quotes the user's yes.
- **Never** in non-interactive runs (CI, `/loop`, scheduled or autonomous runs, subagents). There, write the open questions into the report as blockers instead of guessing.

## The full interview

Interview the user relentlessly until you reach a shared understanding. Map the subject as a **design tree**: every decision branches into the decisions that hang off it.

### Rounds

The **frontier** is every decision whose prerequisites are already settled: the questions you can ask now without guessing at answers you have not heard yet. Ask the whole frontier in one round, number each question, give your recommended answer, then wait.

```
❓ **Q1**: **<question title>**
<question body, including the choices>

➡️ <your recommended answer, and why>

---

❓ **Q2**: **<question title>**
<question body>

➡️ <your recommended answer, and why>
```

- Word each question so "yes" accepts your recommendation.
- A question that depends on another one still open in this round belongs to a later round.
- Each answer reshapes the tree. Recompute the frontier and ask the next round.
- If the user asks for one question at a time, do that.

### Facts and decisions

- **Facts are your job.** Read the code and context; never ask what you can find out yourself.
- **Decisions are the user's.** Put each one to them and wait. Never answer one for them.
- **Some questions cannot be settled by talking** (how a screen should look or feel). Offer a throwaway version to react to, then carry on.
- **"I don't know" is a real answer.** Offer a throwaway version, or take your recommendation and list it as an assumption.
- **Listen for "should want".** When an answer sounds like best practice ("scalable", "the standard way", "I should probably..."), ask: "If you didn't have to justify this to anyone, what would you want?"

The interview ends when the frontier is empty: every branch visited, nothing silently assumed. If the rounds keep widening instead of narrowing, say the scope is too big and offer to split it.

## Plan decisions

A plan's open decisions ("Decisions for you") are asked, never just listed or put in a table. When the plan file is written, ask them in the round format above: every decision that is ready, numbered, each with your recommendation. This applies after a short form or a skipped interview too. Write each answer back into the plan, quoting the user's words as `- Answer: "..."` under its question, then ask for approval. In a non-interactive run they stay in the plan as blockers.

## Restate the intent

Write it back in their words:

```
- Outcome:      <one line>
- User:         <who benefits>
- Why now:      <what changed>
- Success:      <how we know it worked>
- Constraint:   <the binding limit: time, scope, compatibility, cost>
- Out of scope: <what we are not doing>

Yes, no, or refine?
```

"Out of scope" is never left out; half of all misalignment is about what is not being built. After a full interview, list the decisions taken under the six lines, one line each.

## Get an explicit yes

These are not yes: "whatever you think" (offer two concrete options as a choice), "sounds good" (ask "anything you'd refine?"), "sure, let's go" or silence (ask whether something was missed). Fold each correction in and restate.

## Hand off

After the yes, the confirmed intent is the plan's `## Confirmed intent` section (`writing-plans` sets where it sits), with `- Your yes: "<their words>"` under it; `plan-guard` checks that line before the plan can wait for approval. Carry every decision from the interview into the plan. In `doing-substantial-work`, write the plan from it and show it for approval as usual. Do not start building on the interview's yes alone: the plan still needs its own approval.
