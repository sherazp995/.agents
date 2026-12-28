# Profile: riven

## Match

A checkout of the Riven compiler, now Ruxen: `origin` contains `ruxen-lang/ruxen` (at `~/.projects/ruxen`), or a folder or remote named `riven`.

## Standing rules

These apply on top of `rust-engineering`, from the first command.

- Cap `rivenc` and any leak-prone process at 8 GiB RSS (macOS `ulimit -v` does not work; use a ps-polling wrapper).
- Never push, never open PRs; local commits are fine. No `Co-Authored-By` trailers.
- No `git reset --hard` to fix a regression (fix forward); no `git checkout <branch> -- file` to resolve conflicts (read both sides and edit).
- No `#[ignore]`, no `riven_noop_passthrough`, no mocked HIR, no dead-code bypasses. Every new error code needs `docs/errors/<code>.md`.
- Cache test output in `tmp/test-cache/` (rule 41).
