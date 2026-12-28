---
name: insitu-dev-stack
description: Serve an InSitu ticket's BUILT web app on dev4 in seconds for QA, videos and Simon's reviews, then remove everything it started. Use before any InSitu page Hassan or Simon will click, or any QA video; never hand over the Vite dev server.
---

# insitu-dev-stack

Three commands on dev4 (`~/insitu-built/bin/`). All InSitu code is on dev4; nothing is cloned to the Mac. Quote the whole remote command when using ssh. Rule behind it: serve the built bundle, Vite dev only while editing frontend code.

## The cycle (all of this ran on SCRUM-276, 2026-11-25)

```bash
ssh insitu-dev4 '~/insitu-built/bin/insitu-build ~/laktattest-scrum276'   # 10-13 s, once per commit
ssh insitu-dev4 '~/insitu-built/bin/insitu-up scrum276'                   # ~8 s, prints the tunnel line
# on the Mac, the line up printed:
mkdir -p ~/Documents/insitu/tmp/tunnels && ssh -f -N -M -S ~/Documents/insitu/tmp/tunnels/scrum276.sock -o ExitOnForwardFailure=yes -L 5400:127.0.0.1:5400 insitu-dev4
# open http://localhost:5400
ssh insitu-dev4 '~/insitu-built/bin/insitu-down scrum276'                 # 0.5 s, keeps the bundle
ssh -S ~/Documents/insitu/tmp/tunnels/scrum276.sock -O exit insitu-dev4   # closes the Mac side
ssh insitu-dev4 '~/insitu-built/bin/insitu-down scrum276 --purge'         # also deletes the bundle
```

The ticket name is the worktree folder without `laktattest-` (`~/laktattest-scrum276` is `scrum276`). Port numbers in the tunnel line change per run; copy what `up` prints.

- `insitu-build <worktree>`: builds into `~/insitu-built/<ticket>/dist`, stamped with the commit. Skips when the commit is unchanged. Uncommitted changes in `frontend/` or `packages/` always rebuild. Refuses if another `insitu-build` holds its lock or any frontend build runs (two at once caused an OOM on dev4). Refuses the main checkout `~/laktattest`. Log: `~/insitu-built/<ticket>/build.log`.
- `insitu-up <ticket>`: refuses unless the bundle matches the worktree's current commit and edits (then run `insitu-build`). Starts `vite preview` (no compile) and a second Flask (`~/insitu-built/built_flask.py`, copied from the dev stack Flask on :8000, override with `INSITU_DEV_FLASK_PORT`) in parallel, on free ports from 5400-5499 and 8400-8499 (checked with `ss -ltn`). Checks the preview port really is `vite preview` of this bundle, and that the proxy reaches Flask. Does not use the shadow slot (its Vite dev is slow and killing it takes the launcher down). Calling it again while up just reprints the lines.
- `insitu-down <ticket> [--purge]`: kills by PID, only when the command line still matches, then deletes exactly what `up` listed in `run/manifest` (logs, symlinks, scratch dir). The `node_modules` link is left alone if another process uses it. `--purge` also deletes the bundle. Bundles of merged branches (clean stamps only) are purged automatically by build, up and down.

## Measured (SCRUM-276, dev4)

| Step | Time |
|---|---|
| build from scratch | 10.8 s, 13.3 s |
| up | 7.9 s, 8.3 s (preview listening after ~1 s, second Flask after ~8 s) |
| down | 0.5 s |
| page through the Mac tunnel | `/` 0.6 s, main JS 0.9 s, 1.5 MB vendor chunk 1.9 s |

The second Flask is the slow part of `up`. If seconds matter more, keep one warm Flask and only restart the preview; not needed so far.

## Before and after checks

`up` and `build` check by themselves: /tmp free at least 1 GB (the tmpfs was 100% full on 2026-11-25 and crashed the preview, and telemetry returned 500), home free, memory (8 GB to build, 2 GB to serve). Logs and scratch go under `~/insitu-built/<ticket>/`, never /tmp. Afterwards prove it is clean:

```bash
ssh insitu-dev4 'ss -ltn | grep -E ":(5400|8400) "; ls ~/insitu-built/scrum276; ls ~/laktattest-scrum276/frontend | grep node_modules'
```

Empty output means clean. Never `pkill -f` over ssh (it kills its own shell). Never `rm` with wildcards, never touch other people's /tmp, lanes or `~/insitu-built/*` folders that are not yours (`h276` there belongs to someone else). Never check out or switch branches in `~/laktattest`. `ps | grep <ticket>` also shows other agents' previews on the same worktree: do not kill them.

## Traps

- POSTs from the preview get 403 `bad_origin` unless the second Flask trusts the preview port. `up` does that; a hand-started preview does not.
- Login (recipe from earlier tickets, not re-run in the SCRUM-276 cycle): mint a fresh dev-switch session right before each recording with `context.request.post('/api/debug/dev-switch-user', {data:{user_id:830}, headers:{Origin:'http://localhost:<preview port>'}})`. 830 is the test coach, 831 the test athlete. Cookies are per host, not port; a session used before goes stale.
- Calendar videos: viewport 1280x900.
- The second Flask and shadow stacks run no Celery or relay, so some events never fire (calendar edits can stay invisible on reload).
- Socket events only reach a viewer for message rows that exist and that viewer can read. Made-up ids are dropped.
- The second Flask runs whatever code the dev stack's Flask runs (today that can be another worktree, check `readlink /proc/<pid>/cwd`). Fine for frontend-only fixes; a backend change needs that stack on your branch.
- Videos for InSitu: after only, no captions, one stack, about 15 minutes. The finished video stays in `~/Documents/insitu/tmp/video-qa/<run>-<ticket>` on the Mac.
- The Playwright MCP browser can be busy in another session ("Browser is already in use"); use a different one or check the assets with curl through the tunnel.
- A build guard like `pgrep -f "[v]ite build" || npm run build` typed into ssh matches itself and skips the build with exit 0. Put it in a script file.
- Never leave the tunnel open after `down`: run the `-O exit` line on the Mac.
