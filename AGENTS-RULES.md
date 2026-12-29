# Development Rules — Details

The numbered rules both Claude and Codex follow: house conventions and facts about this setup. General coding practice that Claude already follows lives in [`AGENTS-CODEX.md`](AGENTS-CODEX.md), which only Codex reads. Numbers are kept stable across both files.

## ViewComponent

### 15. No constants for controller names
Use a private method that returns the string.

**Don't:** `CONTROLLER_NAME = 'components--dropdowns--select-list'` | **Do:** `private def controller_name; 'components--dropdowns--select-list'; end`

## Frontend / JavaScript

### 19. Always return a visible display value
Never return `null` or empty string for displayed text. Truncate instead.

**Don't:** `v.length > 40 ? null : v` | **Do:** `v.length > 40 ? v.slice(0, 37) + '...' : v`

### 20. Avoid hard-coded locales
Use `undefined` to respect browser locale, or the app's locale config.

**Don't:** `new Date().toLocaleDateString('en-US')` | **Do:** `new Date().toLocaleDateString(undefined)`

### 61. Every UI or UX change goes through Hallmark
Any change to what a user sees or does (layout, styling, components, copy on screen, flows) loads the `hallmark` skill by name, so it applies to existing pages too. Before handing back, run `/hallmark audit <changed paths>` and `node ~/.agents/skills/hallmark/scripts/sloplint.mjs <changed files>` (add `--render` when Chrome and puppeteer-core are available); fix every `FAIL`, and fix or waive every `REFLEX` with a reason. Use `/hallmark redesign` only when the user asks for a redesign. In a project with its own design principles (its profile in `~/.agents/skills/*/profiles/` or its own docs name them), those win where they conflict with Hallmark.

**Don't:** Ship a restyled settings page after only a browser check | **Do:** Audit the changed files with Hallmark, fix its findings, then check in the browser.

## Testing

### 30 to 34, 49 to 53. Follow the `writing-specs` skill
The rules live in the `writing-specs` skill (`~/.agents/skills/writing-specs/SKILL.md`), which keeps their numbers. Load it before writing, changing or reviewing any test. In Claude Code and Codex the `spec-guard` hook delivers it the first time a session edits a test file and reports the breaks a script can detect after every test edit; the judgment rules no script can detect are yours to apply.

## General

### 36. Don't leave TODO/FIXME without tickets
If you must leave a TODO, reference a ticket number. Otherwise fix it now.

**Don't:** `# TODO: fix this later` | **Do:** `# TODO(SCO-1234): paginate once result set exceeds 10k`

### 55. Change only what the request needs, as simply as possible
Every changed line traces to the request or the approved plan. Write the minimum code that solves it: no features, options or configurability nobody asked for, no abstraction for a single use, no error handling for cases that cannot happen. Match the surrounding style. Do not reformat, rename or refactor neighbouring code that works. If unrelated code looks wrong, mention it instead of changing it. When the task cannot be done without an adjacent fix (broken setup, a bug that blocks the test), make it and name it in the report.

Reuse before writing: code already in the repo, then the standard library, then a native platform feature (a DB constraint over app code, CSS over JS, a native input over a library), then a dependency already installed. Write new code or add a dependency only after those. Fix a bug at its root cause: grep the callers of the function you touch and fix it once in the shared function all callers route through, not only on the path the ticket names. Simplicity never shortens the reading: understand the whole flow before choosing the smallest change. Never simplify away input validation at trust boundaries, error handling that prevents data loss, security measures, accessibility basics, or anything the user asked for.

**Why:** Unrequested edits hide the real change in the diff, widen what can break, and are the most common way an agent overcomplicates a task.

**Don't:** Fix a typo and also rename three variables and reflow the file | **Do:** Fix the typo; mention the naming in the report if it matters.

### 56. Check the official docs before using an API you are not sure of
Before writing code against a library, framework or service API you have not confirmed for the version the project uses, read its official docs (context7 first, then the vendor's site). Read the version from the lockfile (`Gemfile.lock`, `package.json`/lockfile). Name the doc and version in the report when the choice was not obvious. Blog posts and memory are leads, not sources.

**Why:** APIs change between versions, and code from memory is the most common source of deprecated or invented calls.

**Don't:** Write a Rails 8 `normalizes` call from memory of a Rails 6 pattern | **Do:** Check the Rails 8 API docs for `normalizes`, then write it.

### 58. Save the lesson from every mistake, and fix the instruction when it repeats
A mistake is any of: the user corrects you, a review finds a bug you introduced, a fix fails twice, or a check you said passed actually fails. At the mistake, without being asked:

- Search memory first (`agents-hub memory show`, plus the promoted ones in `~/.agents/memory/.promotions.json`).
- No match: save a `feedback` memory with **Why:**, **How to apply:** and an `Incidents:` list (date, repo, what happened). Claude Code writes its memory file; other agents use `agents-hub memory add --type feedback`.
- A match from a different incident with the same cause (the same incident twice does not count): write the fix into the owning rule, skill or test yourself with a scoped edit, add the incident and a `Promoted: <file> <date>` line to the memory (Claude Code edits the file; other agents add a new one with `--supersedes`, carrying the incidents over), and list the edit under "Learned" in your report. The user can undo it.
- Read-only agents (reviewers, advisors, checkers) report lesson evidence to the agent that started them, which saves it. `done-check` audits that every incident in a finished turn has its lesson.

**Why:** A lesson nobody writes down is learned again at the user's expense, and one that repeats belongs in the instruction itself, not in a note.

**Don't:** Apologise for pushing to the wrong branch and move on | **Do:** Save the lesson; if it happened before, add the check to the rule that should have caught it.

### 59. Say your assumptions; never pick a reading silently
This applies mid-task as well as at planning time (`interview-me`). When a request, a code path or a result can be read more than one way, name the readings and either ask or say which one you took and why. State the assumptions the change rests on in the report. When something does not add up (code that contradicts the request, a result you cannot explain), stop and name it instead of working around it. When a simpler approach than the one asked for exists, say so before building.

**Why:** A wrong assumption carried silently through a task costs more than a question, and the user cannot correct a choice they never saw. (From Karpathy's "Think Before Coding", github.com/multica-ai/andrej-karpathy-skills.)

**Don't:** Read "add validation" as server side only and ship it without a word | **Do:** "I took this as server side validation on `email`; say if you also want it in the form."

### 60. Turn the task into a check before writing code
Every task, small ones included, gets a pass or fail check chosen before the code: a bug gets a test that reproduces it, a feature gets the test or command that proves it, a refactor keeps the same tests passing before and after. For more than one step, pair each step with its check (`1. step → check: command`). The task is done when the check passes, not when the code looks right. When no check is possible, say so and name what you verified instead.

**Why:** A clear check lets the work loop to done without asking; "make it work" needs the user to judge every attempt. (From Karpathy's "Goal-Driven Execution", same source as rule 59.)

**Don't:** Edit the date formatter and report it fixed | **Do:** Add the failing spec for the reported date first, watch it fail, fix, watch it pass.

## Forms & Turbo (Rails + Hotwire)

### 38. Default to Turbo + `form_with` for state-changing actions
For any mutation, use Rails form via Turbo (`<form_with>` in `<turbo_frame_tag>`, controller responds via `turbo_stream`). Reach for `@rails/request.js` or raw `fetch` only when no semantic form exists (AG Grid, lazy-loaded selectors, JSON read APIs).

Avoid reinventing form encoding, CSRF setup, error toasting, and DOM swap code that Turbo gives you for free.

### 40. Gate `connect()`-time analytics behind a Stimulus value when the frame is replaced
`connect()` fires on every Turbo swap. If it reports an impression, gate it on a Boolean value from the server — otherwise original → follow-up → success fires three "seen" events for one actual impression.

**Do:** Pass `data-component-track-impression-value="<%= state == :original %>"` and check it in `connect()`.

## Tooling & Workflow

### 41. Cache test/build output instead of re-running unchanged commands
Long-running commands (cargo test, rspec, jest, etc.) run once per code state; output goes to `tmp/test-cache/`. Future questions read the cache, not re-run. Re-run with a new cache filename if code changes.

**Why:** Inspecting a cached log is instant; re-running burns minutes and context.

**Do:** `mkdir -p tmp/test-cache && cargo test 2>&1 | tee tmp/test-cache/cargo-test-baseline.log`. Later: `grep "test result" tmp/test-cache/cargo-test-baseline.log`.

### 42. Prove a change with its related tests; run the whole suite only when they cannot
Run the tests that exercise the change and what it can break (its own specs and its callers', plus lint or type check on what changed). Run the whole suite only when you are not sure the related tests cover the change and its drawbacks, or when the project's instructions or the user ask for it. The same holds for a plan's check commands, and for a done check or review that reruns them.

A pass holds for the same code (rule 41): a patch tested in a throwaway copy is not tested again after it is applied unchanged.

**Why:** the whole suite costs minutes and memory, and the user waits for them.

### 43. Run git from inside the repo, never with `git -C <path>`
`cd` into the repo once, then run git there. (The `git-guard` hook enforces this in Claude Code and Codex: it denies `git -C` with the same command rewritten as `cd <dir> && git ...`, so the agent reruns it without asking the user.)

Never put a multi-line script with quotes (Python or Ruby with triple quotes) in a Bash heredoc: the Bash safety hook refuses it as unparseable. The same goes for plain text with an apostrophe or quote appended through a heredoc (`cat >> file`). Use the Edit tool for text replacements and appends, or write the script with Write to a scratch folder (the host's scratchpad, else `${TMPDIR:-/tmp}`) and run the file.

The Claude Code Bash tool runs zsh, which never word-splits a variable: `$FILES` holding a file list, or `$R` holding `mise exec --`, reaches the command as one word. Pass lists as a zsh array (`"${F[@]}"`), write the prefix out, or run the line with `bash -c '...'`. zsh also aborts the whole command on one glob that matches nothing: list files with `find` or `git ls-files`, and quote glob arguments such as `--include='*.rb'`.

A script that edits files copies each anchor from the file itself and checks every anchor, in every file, before it writes any of them. A guessed anchor that fails halfway leaves some files changed and others not.

### 44. Review every code change; the full protocol runs on request
Every code change gets one end check before it is "done": `done-check` (doing-substantial-work step 7), or its checker prompt run once by hand where the hook is not installed. The Unified Review Protocol is the `general-review` skill, sections 1 to 6 of its SKILL.md (phases P0 to P6, verdict and report template); it runs when the user asks for a review or before a PR is opened.

Review feedback from a person, Copilot or another agent is a claim to verify against the code before acting. When it is wrong, push back with the evidence; never apply a suggestion only because a reviewer made it.

**Three fix rounds, then rethink.** A round is: the reviewer reports, you fix, the reviewer rechecks. If a reviewer still reports a high or medium finding after three rounds (new or repeated), stop patching: the approach is likely wrong, not the details. Re-read the request, list what the reviewers keep finding and the cause those findings share, and weigh a simpler or different design, a narrower scope, or keeping the change with the risk named. Tell the user the open findings, the options and your recommendation, and wait. Lows and nits never extend the loop.

**Why:** A second, evidence-bound pass catches what you miss, and one written protocol cannot drift from a copy of itself.

### 54. Keep exactly one unpushed commit per branch
Before committing, count unpushed commits with `git rev-list --count HEAD --not --remotes`. If one exists and it holds this same work (git-guard's deny names its subject), fold the new work into it with `git commit --amend --no-edit` (or `--amend -m` to update the one-line message) without asking; if it holds unrelated work, do not amend: leave the change uncommitted and report that the branch already holds it; if several exist, do not commit or squash: leave the change uncommitted and tell the user the branch needs squashing first. Never rewrite a commit that is already on a remote. (The `git-guard` hook enforces this for commits and amends in Claude Code and Codex; resets, rebases and force-pushes are on you.)

**Relay team requests.** `relay team merge` can leave several unpushed commits, which blocks every repair commit: before assigning a repair round, check the count and ask the user for the squash. Right after `relay team start`, fast-forward the new request branch to the fetched base before the first assignment. Before `relay team finish`, rename the request branch to the repo's own branch format.

**Per-feature mode.** A repo whose root `.git-guard.json` says `{"commits": "per-feature"}` keeps one unpushed commit per feature instead of one per branch: four features, four commits. Start every subject with its feature tag, `git commit -m "[login] Add OTP form"`. A new tag gets a new commit; work on a feature that already has an unpushed commit goes into that commit, with `git commit --amend --no-edit` when it is HEAD, else `git commit --fixup=<sha>` then `git rebase --autosquash --autostash <sha>~1` (git-guard's deny gives the exact commands). If a merge or a pushed commit is anywhere from it to HEAD (it included), do not rebase: leave the change uncommitted and tell the user. Use one tag per feature the user named; never invent a new tag to get an extra commit. An amend keeps its commit's tag, and pushed commits are never rewritten.

## Communication Style

### 45. Never use a dash to join clauses in prose
Use commas, periods, colons, semicolons, or parentheses instead. (Intra-word hyphens like `chat-style` are fine.)

**Don't:** "The fix works — I verified it." | **Do:** "The fix works. I verified it."

### 46. Bullet-point reports: one short point per bullet
Each bullet carries one point the user can take in at a glance; a point that needs more becomes two bullets. The user skims reports, and long bullets read as unresolved (rule 47). A skill that sets its own line format (status-update) overrides this.

**Don't:** "Unified the two evaluation comment modals into one consistent chat-style layout with a title, thread, and composer"
**Do:** "Unified both evaluation comment modals into one layout"

### 47. Short messages, answer first
Lead with the answer (yes/no, "nothing to do"). Long replies read as unresolved even when settled. Detail belongs in PR descriptions or tickets, not chat.

**Don't:** Bury "no action needed" under two paragraphs of conditionals. | **Do:** "No, nothing to do. The fix is verified."

### 48. Commit messages are one line, and nothing in the repo mentions Claude
One subject line, no body, unless the user asks. The subject is at most 120 characters, a `[feature]` tag included, written literally in `-m '...'`: a message from a shell variable (`-m "$S"`) is refused, since its length cannot be checked. Name the outcome in at most two parts (aim near 100 characters); a list of three or more features, comma or semicolon separated or in parentheses, is what keeps going over. Never add AI or assistant attribution anywhere: commit messages, PR titles or descriptions, code comments or docs (no `Claude-Session:`, no `Co-Authored-By: Claude`, no "Generated with Claude Code"). Attribute to the user. (The `git-guard` hook enforces the commit-message part in Claude Code and Codex.)

### 57. Sound like a colleague talking, not a report
Answer a chat question in plain sentences, the way a sharp coworker would in Slack. Match the user's length and tone. Headers, bold and bullet lists are for content that has real structure (a plan, a list of findings), never for a quick answer. The `human-conversation` skill has the details and examples.

**Don't:** "**Status:** All tasks are complete. **Next steps:** ..." for "is it done?" | **Do:** "Yes, it's done and committed. Only the push is left."
