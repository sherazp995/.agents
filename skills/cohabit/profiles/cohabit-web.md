# Profile: cohabit-web

## Match

A checkout counts when `cd <dir> && git remote get-url origin` contains `cohabitplatforms/cohabit-web`, and so do its worktrees. Every section below applies to it.

PR batch mode and the ledger fill the lead prompt's placeholders from "Repo" and "TEST_SETUP".

## Repo

- GH_REPO: `cohabitplatforms/cohabit-web`
- Usual checkout locations to offer: `~/cohabitplatforms/cohabit-web`, `~/cohabit-web`, `~/code/cohabit-web` (only the ones that exist and pass the match).
- Base branches to offer for a branch with no PR: `staging` (Recommended), `develop`, `master`.
- Stack: Rails app with Postgres, Redis, Pundit, Stimulus, RSpec.

## Branch visual QA (branch-visual-qa)

- Default base when there is no PR target: `origin/develop`. Offer the base branches above when the user names none and develop does not fit.
- The QA manifest must include the `review` object and a code review coverage row, even when the review lane is blocked or skipped.
- Review lane: general-review single mode on the pinned snapshot. Use PR batch mode instead when the user asks for findings proven with tests.

## TEST_SETUP

```
Right after step 1, build `{WORKDIR}/ruby-env.sh` once. Prefix every ruby/bundle/rails/rspec/rubocop command with `source {WORKDIR}/ruby-env.sh;`.
- Read the wanted version from the worktree's `.ruby-version` (drop any `ruby-` prefix).
- Find a Ruby manager that gives exactly that version. Test each in a fresh shell, in this order, and keep the first where `ruby -v` matches:
  1. Ruby already on PATH: nothing to add.
  2. mise: `eval "$(mise activate bash --shims)"`
  3. rbenv: `eval "$(rbenv init - bash)"`
  4. asdf: `. "$(brew --prefix asdf 2>/dev/null || echo ~/.asdf)/libexec/asdf.sh" 2>/dev/null || export PATH="$HOME/.asdf/shims:$PATH"`
  5. chruby: `for f in "$(brew --prefix 2>/dev/null)/opt/chruby/share/chruby/chruby.sh" /usr/local/share/chruby/chruby.sh /usr/share/chruby/chruby.sh; do [ -f "$f" ] && . "$f" && break; done; chruby <version>`
  6. rvm: `source ~/.rvm/scripts/rvm && rvm use <version>`
- Write the lines that worked into `ruby-env.sh`, plus `export RAILS_ENV=test TEST_ENV_NUMBER={TEST_ENV_NUMBER}`.
- If no manager has that version, stop and report: "Ruby <version> is not installed (checked: <managers found>). Install it and run again." Do not guess another version.
- This gives a private test DB, `cohabit_test{TEST_ENV_NUMBER}`. Postgres (user postgres) and Redis are running.
- Run `bundle check || bundle install` first. Then `bin/rails db:create db:schema:load`, plus `db:migrate` if the change adds migrations.
- Tests: `bundle exec rspec <files>`. Lint: `bundle exec rubocop <changed ruby files>`; eslint and the JS tests when JS changed.
- Ignore DEPRECATION noise.
- Sprockets "not declared to be precompiled" or missing-asset errors are a local setup problem, not a finding: run `yarn install --ignore-engines && yarn build` in the worktree.
- Drop the database at cleanup: `dropdb -U postgres --if-exists cohabit_test{TEST_ENV_NUMBER}`.
```

## PROOF_DIR

`spec/review_verify/` (request specs preferred; use the existing factories).

## STUBS

Payment providers, Sentry, mailers and background workers.

## STACK_HINTS

Pundit policies and scopes (`BuildingScopedPolicy`, `policy_scope`), service objects, decorators, form objects, Stimulus controllers. Callers live in `app/`, `lib/`, `config/`, `spec/` and `app/javascript`. Authorization is scoped by company and building; users can belong to several companies.

## Typical FOCUS risks

- payments → double charge, webhooks, CSRF, retries;
- access scoping → IDOR on ids in params, cross-company leaks, users in several companies;
- forms and JS → values carried over from a previous selection, older browsers;
- type or state changes → orphaned or deleted history, notifications.

## Branches and worktrees

Both local checkouts share one `origin`, so the folder picks the base. A base the user names wins.

- Under `~/Documents/zubair549/`: branch from `origin/develop`.
- Under `~/Documents/cohabitplatforms/`: branch from `origin/staging` (memory `cohabit-base-branch-staging`).
- Worktrees go next to the checkout, for example `~/Documents/zubair549/cohabit-web-ci-326`.
- Earlier, in the cohabitplatforms checkout, the user stopped a `.claude/worktrees/` setup: "/Users/hassan/Documents/cohabitplatforms/cohabit-web-*** you need this dir for the worktree."

## Review

`cohabit_pr_review` is this repo's own PR review skill. "cohabit pr review" runs it, not `general-review`. It writes its ledger records under `~/.claude/pr-review-ledger/cohabit-web/`.

## Dual review

For `dual-pr-review`.

- Request: `cohabit pr review of current branch with <base>`
- Set BRANCH_KEY to `branch-<branch name with / replaced by __>`. Find this branch's KEY, the PR number from `gh pr list --repo cohabitplatforms/cohabit-web --head <branch> --state all --limit 1 --json number -q '.[0].number'`, else BRANCH_KEY. Check both `~/.claude/pr-review-ledger/cohabit-web/agents/{claude,codex}/<KEY>.lock/` and `~/.claude/pr-review-ledger/cohabit-web/agents/{claude,codex}/<BRANCH_KEY>.lock/` (once when the keys match). If any checked lock directory exists, stop and tell the user its path and the run ID from its `run_id` file; if that file is not yet available, say so and still stop. Never remove an existing lock. Locks of unrelated targets, cleanup locks, and the old per-runner `agents/{claude,codex}.lock/` do not block this target.
- Each review's ledger record: `~/.claude/pr-review-ledger/cohabit-web/agents/{claude,codex}/<PR number or branch>.md`.

## Browser QA behind a sign-in

A flow behind staff or IdP sign-in (admin, super admin, impersonation) is not blocked: start the version with this repo's server-tunnel project skill (`.claude/skills/server-tunnel/` in the repo), which brings up the portal and IdP, and tear it down afterwards (see the `cohabit-local-browser-testing` skill).

## Servers

Stop a worktree's servers with `tunnels.sh down --keep-shared`, run from that worktree.

## Learned from

_Learned from `-Users-hassan-Documents-cohabitplatforms-cohabit-web/cohabit-worktree-location.md` on 2026-10-13._
_Learned from `-Users-hassan-Documents-cohabitplatforms-cohabit-web/branch-upstream-push-trap.md` on 2026-10-13._
_Learned from `-Users-hassan-Documents-cohabitplatforms-cohabit-web/review-runs-max-two-parallel.md` on 2026-11-24._
