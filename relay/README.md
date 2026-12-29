# Relay

Message Slack from your phone. Relay runs the work on your Mac, under policy,
and answers in the same thread.

It drives **Claude Code** as a subprocess on your own authenticated session.
There is no API key to supply, and adding one is not a supported shortcut.

```
you (Slack)  ──▶  Relay daemon  ──▶  claude -p (headless)
                       │                    │
                       │                    └── shell, git, files
                       └──▶  policy, approvals, budget, audit
```

---

## Before you start

**macOS is the fully supported platform.** Linux runs Slack and approvals,
with `secrets.provider: libsecret` (the Secret Service, through
`secret-tool`), and `relay setup` works the same there. Coding runs
(`shell`, `code`, a repository's tests) are confined by macOS `sandbox-exec`
on a Mac, and on Linux by bubblewrap and pasta, which you install yourself
(`sudo dnf install bubblewrap passt`, or `sudo apt install bubblewrap passt`).
Without them, or on a processor other than x86_64 and arm64, those runs fail
closed rather than running unconfined (FR-SH-7); `relay doctor` says why.
Windows is unsupported.

Tokens live in an OS keystore on both platforms and never in an environment
variable, which is FR-SLA-6 and is why the environment-backed secret provider
is deliberately unreachable from configuration.

You need:

| | |
|---|---|
| macOS | Keychain is the only supported secret store |
| Node 22+ | `node --version` |
| pnpm | `npm i -g pnpm` |
| Postgres 17 and Redis | the system services (Homebrew), see below |
| Claude Code CLI | signed in; Relay spawns it |

---

## Install

```bash
git clone <this repo> relay && cd relay
pnpm install
pnpm build
```

Relay uses the system's own Postgres 17 and Redis, not containers. With
Homebrew they run as login services and come back after a reboot:

```bash
brew install postgresql@17 redis
brew services start postgresql@17
brew services start redis
psql -d postgres -c "CREATE ROLE relay LOGIN CREATEDB CREATEROLE PASSWORD 'relay'"
psql -d postgres -c "CREATE DATABASE relay OWNER relay"
psql -d postgres -c "CREATE DATABASE relay_test OWNER relay"   # tests only; never the dev database
```

Relay's config points at Postgres on 5432 and Redis database 13 on 6379;
the tests use `relay_test` and Redis database 8, so neither touches other
apps' data on the same servers.

Or install the package and keep your configuration somewhere of your own:

```bash
npm install -g relay
relay init                    # writes config into ~/.relay
relay doctor
```

Relay looks for its configuration in this order: `RELAY_HOME` if you set it,
then the current directory if it actually contains
`config/relay.config.yaml`, then `~/.relay`. The current directory is checked
first so that working inside a checkout never silently picks up an installed
copy's configuration. `relay doctor` tells you which one it chose.

Postgres and Redis are still needed either way, set up as above.

### Set it up with one command

Inside `~/.agents`, `python3 ~/.agents/install.py` puts `relay` on your PATH
(`~/.local/bin/relay`, next to `agents-hub`); run `relay update` once to
build it. After that, when agents-sync pulls commits that touch `relay/`,
Relay rebuilds itself in the background and restarts a running daemon only
if the build passed. A failed build keeps the old one and every session
start says so until `relay update` passes. Its log is `relay/tmp/update.log`.
`relay restart` restarts the daemon without rebuilding.

**A restart or an update stops no running agent.** The process launchd or
systemd runs is a small parent; on restart it tells the daemon to retire and
starts a new one. The retiring daemon leaves Slack, starts nothing new,
keeps answering approval checks for its runs, and exits once they have
replied. What it cannot keep:

- `stop` in a thread does not reach a `direct` or governed run, or a shell
  line, that a retiring daemon holds; those end on their own, and
  `relay stop` still ends them.
- A shell password popup opened before the restart cannot be answered after.
- A new message in a `direct` thread while the retiring daemon is still
  running that thread starts a second run of the same chat.
- `relay install-service --replace` reinstalls the service and does stop
  runs; use it when nothing is running.
- Migrations only add (a test checks it), since the retiring daemon still
  runs against the new schema.
- A change to the parent itself takes effect at the next `relay stop` and
  `relay start`.

A daemon from before this cannot retire: `relay restart` waits until it has
no run, then restarts it. A thread's autonomous run or a team member that is
cut off anyway (`relay stop`, a crash) resumes its chat and is told to carry
on from where it got to; `direct` and governed runs, shell lines and team
proposals are not resumed.
`relay stop` stops the daemon and waits until it has exited, and `relay start`
starts it again (it never restarts a running one). Both work on macOS
(launchd) and Linux (systemd), even without a build. A stopped daemon starts
again at the next login, because it stays installed; `relay uninstall-service`
removes it. A stop drops held replies, and on the laptop
that is the default it hands that role to the other laptop at once.
`relay status` says whether the daemon is running and how often launchd or
systemd has started it (so a crash loop shows), whether it answers Slack,
is the default laptop, is off Slack without the database, or is paused
for the other laptop's migration, the last log line and last error of its
current run, whether the database answers (one connection, 10 s limit), and
the log's path; it exits 1 when the daemon is not running.

Create the Slack app first (below; it needs a browser), then:

```bash
relay setup                   # or: node dist/src/cli.js setup
```

It runs each step below in order and skips what is already done, so it is
safe to run again. It asks only for the two Slack tokens (hidden), the
repository Relay may work in, and, on Linux, your sudo password when it
creates the Postgres role. Each step is also its own command:

| Step | Command |
|---|---|
| Config | `relay init` |
| Postgres role and database | `relay db create` (Linux: `sudo -u postgres psql`; macOS: `psql` as you) |
| Secrets helper (macOS only) | `relay install-service` |
| Receipt key, database URL into the keystore | `relay secrets migrate` |
| Slack tokens | `relay secrets set relay-slack-bot-token`, `relay secrets set relay-slack-app-token` |
| A repository | `relay repos add <path>` |
| Supervisor | `relay install-service --start` (launchd on macOS, a systemd user unit on Linux) |
| Check | `relay doctor` |

On Linux the unit starts at login, once the login keyring is unlocked; at
boot the keyring is locked and Relay could not read its secrets.

### Create the Slack app

1. Go to <https://api.slack.com/apps>, choose **Create New App → From a
   manifest**, and paste `docs/slack-app-manifest.yaml`.

   The manifest encodes exactly the scopes the code declares. If you widen
   them, `relay doctor` fails on purpose: Relay sees only the channels it is
   invited to plus its own DMs, and a scope set that exceeds that is a
   difference you should have to acknowledge.

2. Install it to your workspace, then collect two tokens:
   - **Bot token**, `xoxb-…`, from *OAuth & Permissions*
   - **App-level token**, `xapp-…`, from *Basic Information → App-Level
     Tokens*, with the `connections:write` scope. Socket Mode needs this, so
     Relay never accepts an inbound webhook and needs no public URL.

3. Store both. `relay setup` asks for them, hidden. By hand, the value goes
   in on stdin rather than as an argument, because process arguments are
   readable by any user on the machine:

   ```bash
   # macOS: the Keychain
   security add-generic-password -s relay-slack-bot-token -a "$USER" -w
   security add-generic-password -s relay-slack-app-token -a "$USER" -w
   # Linux: the Secret Service
   printf %s "$TOKEN" | relay secrets set relay-slack-bot-token
   printf %s "$TOKEN" | relay secrets set relay-slack-app-token
   ```

   On macOS, `relay secrets migrate` (below) recreates both so only Relay's
   helper can read them. If a reinstall gives the app a new bot token, store
   it again with `--replace` and restart the supervisor.

4. **Already installed the app before autonomous tasks?** Reinstall it from
   `docs/slack-app-manifest.yaml`: the bot now needs `reactions:write` so the
   agent can react to a message (`relay live react`). `relay doctor` fails until the token has it.
   It also needs `channels:read` and `groups:read` to read a channel's
   description (see "A folder per channel" below); until then Relay refuses
   to start sessions in channels and says why.
   It also needs `users:read` and the join and leave events to know people by
   name ("Who is who" below). Until then chats see ids and everything else works.

### Install the supervisor and lock down Relay's own secrets

On Linux there is no helper to build:

```bash
relay secrets migrate         # database URL into the Secret Service, relay_app role, receipt key
relay install-service --start # writes ~/.config/systemd/user/relay.service, enables and starts it
systemctl --user restart relay   # after a config or token change
```

The unit restarts Relay when it fails and starts it at login (install it
again after updating from a build without `KillMode=process`). For it to
start at boot before you log in, run `loginctl enable-linger "$USER"` once.

On macOS:

```bash
relay install-service         # builds relay-secrets, stops the daemon
relay secrets migrate         # database URL into the Keychain, relay_app role, receipt key
relay install-service --start # writes the launchd agent with a PATH for claude/codex/node/gh, loads it
```

Building the helper and starting the daemon are separate on purpose: a
fresh helper build is on no Keychain item's access list until `migrate`
recreates them, and a daemon started before that would raise Keychain
dialogs from launchd.

`install-service` refuses, naming the binary, when claude (or, with
autonomous tasks on, gh) cannot be found: launchd and systemd have no shell
PATH, so the service carries one. Codex is optional; without it every chat
runs on Claude. It also compiles `native/relay-secrets` into
`<RELAY_HOME>/bin/relay-secrets` and signs it ad hoc. That helper is the only
program on the access list of Relay's Keychain items, and it answers only
the running daemon.

`secrets migrate` is safe to run again; it skips finished steps and never
prints a value. It:

- creates a `relay_app` Postgres role with a generated password, makes it the
  owner of Relay's tables (so startup migrations still run), stores its URL
  in the Keychain as `relay-database-url`, keeps the old URL as
  `relay-database-admin-url`, and rewrites `database.url` in
  `config/relay.config.yaml` to `keystore:relay-database-url`;
- creates the approval receipt key, `relay-approval-receipt-key`;
- recreates any Relay item that `/usr/bin/security` can still read.

Run it after every `install-service` (the Keychain trusts the exact helper
build), then `relay install-service --start`. The helper also answers only a
parent running the node binary it was built against, so a node upgrade that
moves that binary means running all three again.

Values a worker needs at spawn (the MCP `env_vars` named in
`~/.agents/mcp/servers.json`, the read-only and write GitHub tokens) go in
through stdin, never an argument:

```bash
printf %s "$VALUE" | relay secrets set <name>      # --replace to overwrite
```

**When macOS asks whether a program may use a `relay-…` Keychain item:**
click *Allow* for a `relay` command you just ran yourself, and *Deny* for
anything else. Never click *Always Allow*: it adds that program to the
item's access list, which is exactly what a worker's shell would need to read
Relay's database password or receipt key.

### Stop everything

```bash
relay kill engage "reason"    # a running daemon stops all work within one tick
relay kill clear
```

In a Slack thread, reply with exactly one of these:

- `stop` halts the work running now (within seconds) and keeps the thread
  open. Messages sent before it are dropped, so the stopped work is not
  redone; the next message carries on.
- `relay end` halts the work and closes the thread's task for good. Later
  replies there are refused; start a new message for new work.

### Check it

```bash
relay init --yes    # writes starter config and policy (relay setup does this too)
relay doctor        # every dependency, truthfully
```

`doctor` reports what is actually true rather than what is configured.
Checks run side by side, one aligned line each, ending with the counts
and run time. `relay doctor --verbose` adds each check's long detail (the
egress audit). The codex hook proof runs a real codex turn per login, so a
passing proof for the same codex version, hook command and codex home is
reused; `relay doctor --recheck` proves every login again (do that after
logging a codex login out or in).

### Run it

Under the supervisor it is already running, and its log is
`relay/tmp/relay.log`. To run it in the foreground instead:

```bash
node dist/scripts/relay-orchestrator.js
```

In the log or the terminal, watch for this line, and do not settle for the process merely existing:

```
orchestrator is running: Socket Mode is connected
```

A running process is not evidence. Relay has shipped a bug where the daemon
stayed alive having never completed the Socket Mode handshake.

Then mention Relay in a channel it is in, or DM it.

### Database connections

The hosted pooler caps each database login at a fixed number of clients
(15 on the current plan), and each laptop has its own login. The daemon
holds at most `database.pool_max` connections (default 5, allowed 2 to 15);
each command you or a session runs (`relay doctor`, `relay live`, ...)
holds at most 2. Idle connections close after ten seconds and carry TCP
keepalives, so one left behind by a sleeping laptop does not keep a slot.

```yaml
database:
  url: keystore:relay-database-url
  pool_max: 5
```

### Failover

Two laptops can run the same Relay, so it keeps answering when one of them
is closed, asleep or offline. Both keep Relay's memory (allowed people,
projects, personas, teams, tasks, approvals, the audit log, queued replies
and saved chats) in one cloud Postgres database instead of on one laptop.

How it behaves:

- Both laptops stay connected to Slack and both answer. Slack hands each
  message, button click or popup to one of them; that laptop saves it to the
  database before telling Slack it arrived, then decides which laptop it is
  for and passes it on through the database when it is the other one.
- `@relay <laptop> ...` (for example `@relay zubair-mbp check the build`)
  goes to that laptop, whichever one Slack handed it to. The laptop's name
  is taken out, so the request is what follows it. When that laptop is
  offline, Relay replies "`<laptop>` is offline right now". In a DM with
  Relay the name may also start the message with no mention: `zubair-mbp`,
  then `! git status` on the next line, runs on zubair-mbp. Outside a DM a
  name counts only right after the mention.
- A plain `@relay ...` goes to the default laptop. The default is the laptop
  holding a record in the database that it renews every 15 seconds. One
  laptop is preferred (Hassan's): when it is back, it becomes the default
  again within about 30 seconds. When the default laptop goes quiet, its
  record expires after 60 seconds and the other laptop becomes the default,
  so a plain mention is answered again within about 75 seconds.
- A thread belongs to the laptop that handled its first message. Plain
  replies in it go to that laptop while it is online, and to the default
  laptop when it is not.
- Naming the other laptop in a thread (`@relay zubair-mbp what is 2+2` in a
  thread that belongs to hassan-mbp) is a guest turn on zubair-mbp. It has
  its own chat, folder and task in that thread, reads the thread for
  context, and never touches the owner's run, worktree or queued messages.
  Its replies start with "`zubair-mbp`: this thread's run is working on
  `hassan-mbp`; this answer is from zubair-mbp." The thread stays with its
  owner; later named messages continue the guest chat, plain ones go to the
  owner. `@relay zubair-mbp stop` stops only the guest turn.
- A button goes to the laptop that posted it, and a popup to the laptop
  that opened it. A popup the other laptop receives waits up to 2.5 seconds
  for the answer, so an error in what you typed still shows; a slower answer
  closes the popup and the outcome is posted in the thread. A shell password
  typed into a popup is sealed with the `relay-forward-key` keychain item
  before it is saved, and erased once read: set the same value on both
  laptops (`relay secrets set relay-forward-key`), or a password popup is
  answered only by the laptop Slack hands it to.
- A Slackbot reminder in a saved reminder channel goes to a laptop that publishes that channel.
- Running work keeps running when the network drops. A turn is stopped only
  when its claim is confirmed gone (a Stop), never because the database was
  unreachable; the Claude or Codex worker underneath carries on, and its
  reply is posted once the database answers again. Meanwhile the other
  laptop leaves that task alone: a plain message in its thread is queued for
  it, with one note that the run is still going on the offline laptop. Say
  stop to end it there and carry on with the other laptop.
- A laptop that cannot reach the database for 40 seconds leaves Slack, so
  Slack sends everything to the other laptop, and reconnects as soon as the
  database answers.
- A laptop with migrations to apply stays off Slack until they are applied.
  It asks the other laptop to pause; that laptop keeps saving messages but
  starts nothing until the migrations are done, then handles what it saved.
  A laptop whose build is older than the database stays off Slack and
  answers nothing until it is updated.
- After each turn the Claude chat of a Slack thread is saved to the
  database (compressed, kept 7 days after the thread's last turn, 300 MB in
  total), so whichever laptop picks up the thread continues the same
  conversation.
- The kill switch lives in the database, so `relay kill engage` on either
  laptop stops work on whichever laptop is answering.
- `relay doctor` shows which laptop is the default, how long ago it
  renewed the record, this laptop's name and whether it is preferred, and
  whether either laptop runs a build too old to answer. `relay status` says
  whether this laptop is the default, off Slack without the database, or
  paused for the other laptop's migration.

First rollout of this version (migration 0034): the older build cannot
pause, so update one laptop at a time in this order. Stop Relay on
zubair-mbp (`relay stop`). Update and start hassan-mbp; it applies 0034.
Then update and start zubair-mbp. While an older build is online, the new
one waits and logs "stop Relay on zubair-mbp or update it first".

What is not shared:

- Files on disk: uncommitted changes and worktrees stay on the laptop that
  made them. A task whose worktree is missing runs in the same repository
  on the other laptop and says so in the thread.
- Codex chats: a Codex thread continues on the other laptop as a new chat
  that reads the Slack thread.
- Logins: each laptop runs work with its own Claude, Codex and GitHub
  logins, so commits and pushes come from that laptop owner's accounts.
- Reminders set to run as a person, chats attached to a terminal session,
  and usage limit cooldowns (Redis) stay on their own laptop.

#### 1. Create the cloud database

1. Sign up at [supabase.com](https://supabase.com) with Hassan's account
   and create a project on the free plan. Save the database password it
   shows you somewhere safe.
2. Open the project's SQL editor and run this, with two long passwords of
   your own. `relay_owner` owns every Relay table; each laptop logs in as
   its own role, which is a member of it, so either laptop can run
   migrations and either login can be revoked on its own.

   ```sql
   CREATE ROLE relay_owner NOLOGIN;
   GRANT USAGE, CREATE ON SCHEMA public TO relay_owner;
   CREATE ROLE relay_hassan LOGIN PASSWORD 'first long password' IN ROLE relay_owner;
   CREATE ROLE relay_second LOGIN PASSWORD 'second long password' IN ROLE relay_owner;
   -- Each session starts as the owner, so new tables belong to relay_owner.
   ALTER ROLE relay_hassan SET role = 'relay_owner';
   ALTER ROLE relay_second SET role = 'relay_owner';
   ```

3. Click *Connect* and copy the **Direct connection** string. Relay's live
   messages use Postgres notifications, which need a whole session, so the
   **Transaction pooler** (port 6543) does not work. If your network has no
   IPv6, use the **Session pooler** string instead (also port 5432).
4. Put each laptop's login into that string in place of `postgres` and the
   password. With the session pooler the user name keeps its project
   suffix, for example `relay_hassan.abcdefghijkl`.
5. So the connection is encrypted and goes to the real server, download
   the project's CA certificate (*Project Settings*, *Database*, *SSL
   Configuration*) to the same path on each laptop, for example
   `~/.relay/supabase-ca.crt`, and add it to the URL with its full path.
   You now have two URLs:

   ```
   postgresql://relay_hassan:<first password>@db.<project>.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=/Users/<you>/.relay/supabase-ca.crt
   postgresql://relay_second:<second password>@db.<project>.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=/Users/<you>/.relay/supabase-ca.crt
   ```

#### 2. Move Hassan's database into it

On Hassan's laptop, stop the daemon, so nothing writes while the rows are
copied:

```bash
relay stop
relay db move   # paste relay_hassan's URL, then Enter and Ctrl-D
```

`relay db move` refuses while the daemon runs or anything else is
connected to the local database, and refuses a target that already has
Relay rows. It applies Relay's migrations to the cloud database, copies
every table in one transaction, checks each table's row count, and only
then stores the new URL in the Keychain as `relay-database-url` (the old one
is kept as `relay-database-local-url`), sets `database.url` to
`keystore:relay-database-url`, and removes `database.operator_url`, which
named the local database. A failed move changes nothing on this laptop. It
prints each table and its row count, never a password. Reading the URL from
the paste prompt keeps its password out of your shell history; `relay db
move <url>` also works.

Then name this laptop in `config/relay.local.yaml` and start the daemon
again. That file holds only this laptop's settings and is kept out of git,
so updates never conflict with it. Any key in it overrides the same key in
the shared `config/relay.config.yaml`, which turns failover on for both
laptops with `failover: {}`:

```yaml
failover:
  host: hassan-mbp     # this laptop's name: letters, digits, dot, dash, underscore
  preferred: true      # only on Hassan's laptop
```

```bash
relay install-service --start
relay doctor          # failover: hassan-mbp answers, renewed 3s ago ...
```

#### 3. Set up the second laptop

1. Install everything in [Before you start](#before-you-start) and
   [Install](#install), clone the repository, then run `pnpm install`,
   `pnpm build` and `relay setup`. Paste the **same** Slack bot and app
   tokens Hassan's laptop uses; both laptops are the same Slack app.
2. Copy Hassan's two signing keys. On Hassan's laptop, read each one
   (macOS asks; click *Allow*, never *Always Allow*) and pass it to the
   second laptop by a channel you trust, never Slack:

   ```bash
   security find-generic-password -s relay-approval-receipt-key -w
   security find-generic-password -s relay-audit-signing-key -w
   ```

   On the second laptop, store each one, pasting it at the prompt:

   ```bash
   relay secrets set relay-approval-receipt-key --replace
   relay secrets set relay-audit-signing-key --replace
   ```

3. Store the second laptop's own database URL (the `relay_second` one),
   again at the prompt:

   ```bash
   relay secrets set relay-database-url --replace
   ```

4. In its `config/relay.config.yaml`, make sure `database.url` is
   `keystore:relay-database-url` and there is no `database.operator_url`
   line. Then name the laptop in its own `config/relay.local.yaml` (kept out
   of git; Relay refuses to start with failover on and no name):

   ```yaml
   failover:
     host: second-mbp
     preferred: false
   ```

   A laptop that had its name in `config/relay.config.yaml` before this file
   existed drops that edit with `git checkout -- config/relay.config.yaml`
   before pulling, then writes its `relay.local.yaml`.

5. Clone the repositories Relay works in at the same place under your home
   folder as on Hassan's laptop (`~/Documents/project` on one is
   `~/Documents/project` on the other, whatever the user names are), and
   register each with `relay repos add <path>`.
6. Restart the daemon (`relay install-service --start`) and run `relay
   doctor`. It should say Hassan's laptop answers and this one is not
   preferred. Stop Hassan's daemon for a minute (`relay stop`) to see this
   laptop take over, then start it again (`relay start`) to see it hand back.

Good to know:

- Give each laptop its own Playwright extension token with
  `relay env add PLAYWRIGHT_MCP_EXTENSION_TOKEN --host <name>`
  ([below](#envs-for-relays-sessions)). A token in a channel description
  belongs to one laptop's Chrome, so used alone it only works while that
  laptop answers.
- Without `database.operator_url`, commands you run yourself (`relay live`,
  `relay notify`, `relay doctor`) read the database login from the
  Keychain, so macOS may ask once per command; click *Allow*.
- Update both laptops together. A laptop whose build is older than the
  database refuses to answer, and `relay doctor` on both laptops says so.

### Who can use your Relay

Relay ignores anyone you have not added. Add yourself as the owner, and
anyone else as a member:

```bash
node dist/src/cli.js principals add --platform slack --user U0123ABC --display-name "Sheraz" --role owner
node dist/src/cli.js principals add --platform slack --user U0456DEF --display-name "Ahsan"
```

`--role` defaults to `member`. An ignored sender's Slack user id is in the
daemon log. A principal added before roles existed holds `operator`, which
counts as owner. Re-running the command keeps the role a person already has.

| | Owner | Member |
|---|---|---|
| Start work by mentioning or DMing Relay | yes | yes |
| Reply in, or Stop, a thread | any thread | only threads they started, and shared threads (below) |
| Approve a push or a GitHub write | yes | no (policy.yaml `approvals` decides per risk tier) |
| "direct", a live chat thread, "sessions", Attach | yes | no |

### Messaging someone from a chat

`relay notify`, run from a Claude Code chat, opens a Slack thread linked to
that chat:

```bash
relay notify "Specs pass, one commit, not pushed."        # a DM to you (launcher.dm_to)
relay notify --to Sam --ask Sam "Option A or B?"          # a DM to one person, who decides
relay notify --channel releases --ask Alex "Ship today?"  # a channel post; Alex decides
```

A person or channel is named by name or Slack id; a first name works when only
one person added to Relay has it. The person must be added to
Relay, Relay must be in the channel, and whoever `--ask` names must be there.

A thread to anyone but you is a **shared thread**. Everyone you added may
reply in it, members too, and nothing they write is a command (`stop`, `end`,
`!`), apart from the single word `sessions`, which Relay still answers itself. Each reply reaches the chat marked with who sent it:

- yours, and the person named with `--ask`, are instructions; they are
  followed even beyond the question you asked;
- everyone else's are information, unless the person asked hands the decision
  to them;
- you always overrule.

While the chat is closed, a reply from you or the person asked makes Relay
carry that chat on as the thread's task, with no sandbox: pushes and GitHub
writes still wait for an owner's approval, and everything else runs. Other
replies wait and go with the next one. With autonomous mode off, all of them
wait. Open the chat again and new replies go into it.

Whoever you name can therefore have the chat delete or change anything it
can, including things that cannot be undone. Name people you would give your
keyboard to.

Relay has no slash commands, because Slack gives each command name to one
app per workspace and a second Relay would take the first one's. Two words
do the same job as plain messages, in a DM or after a mention:

- `sessions` lists your Claude Code sessions to attach the thread to.
- `direct [directory] [message]` starts a plain Claude Code session in that
  message's thread, for example `@Relay direct ~/project fix the build`.

A program that reports a lot can keep it in one thread:
`relay notify --no-attach --channel <channel> --show-thread "..."` prints
`thread: <id>`, and `--thread <id>` replies there. Add `--mention-me` so a
reply in a thread still reaches you.

### Who is who

Relay keeps its own list, in its database, of the channels it is in, their
members and everyone's Slack name (never email). It reads every channel it is
already in when it starts, again each hour, and when it is added to one, someone
joins or leaves, or a message names someone it does not know. Both laptops share
the list. Being on it gives nobody access.

Chats see names beside the mention codes, know which code is Relay itself, and
get the current channel's members, so they can mention a person (`<@U…>`) or a
channel (`<#C…>`). Relay never pings `@channel`, `@here`, `@everyone` or a user
group. To look a channel up, from any session:

```sh
relay live who                       # the channels Relay is in
relay live who --channel "#cohabit"  # description, folder and members
```

A channel can hide names from its chats. In `config/relay.local.yaml`:

```yaml
slack:
  hide_names:
    - channel: C0123456789
      call_me: Alex
```

Chats in that channel see everyone as "teammate". With `call_me` (optional),
this laptop's user (`launcher.dm_to`) shows as that name instead, and the chat
is told to write the work under it. Mentions still work. The thread history, `relay live who` and `relay tasks`
follow it. It does not rewrite names typed inside a message, saved in an
earlier chat or written in files, and Slack itself still shows real names. The
setting is per laptop. It is read on each message, so a change needs no restart.

### A folder per channel

Store it in the database, so both laptops use it:

```sh
relay channel folder C0123ABC ~/Documents/project   # set (the folder must exist here)
relay channel folder C0123ABC                       # show
relay channel folder C0123ABC --clear               # remove
```

The channel id is in Slack's channel details, at the bottom. This writes
the folder on the channel's project (the same one the setup page edits),
or makes a project named after the id. `--clear` deletes only a project
it made itself (no repos, no team, still named after the id); any other
project keeps its folder and the command points you to `relay ui`.

A channel without a project folder falls back to its description: put a
folder path in it, for example
`this should start sessions only from ~/Documents/project`, and every new
thread in that channel starts its session there, mentions (with autonomous
mode on) and `direct` alike, even when the message names another folder.
Relay reads the description for each new thread, so an edit applies to the
next one; threads already running keep their folder. The first `~/` or
absolute path in the description counts (quote it if it has spaces); an
absolute path is not reinterpreted, so write `~/Documents/...`, not
`/Documents/...`.

If that folder is not on this machine, Relay asks in the thread. Reply
there with a folder that exists (no mention needed) and your original
request starts in it, in the mode you asked for; reply "stop" to drop it.
The waiting request lives in memory, so after a Relay restart send it
again. A channel whose description names no folder, and a DM, work as
before.

### Shell from Slack

Start every line of a message with `!` and Relay runs those lines in your
own login shell on the laptop that is answering, with no Claude or Codex
turn and no login used:

```text
! git status
! git add .
! git commit -m "fix the thing"
```

- **Where to send it.** In a DM, or in a channel by mentioning Relay
  (`@Relay ! pwd`), like any new Relay thread. Replies in that thread then
  need no mention.
- **One reply per message.** Each command shows as `` `$ git status` ``
  with its output in a bash block. The first line that fails (any exit
  other than 0) marks the rest `skipped`, and they do not run.
- **Owner only.** A member's `!` message is refused, and so is a reminder:
  it acts as the owner without the owner typing it. Lines before the first
  `!` line are a note (`@Ahsan look at this`) and never run; from the first
  `!` line on, every line must start with `!`, or nothing runs. Relay undoes
  Slack's own escaping once (`&amp;` back to `&`, a link Slack added
  around a URL you typed back to that text), refuses a line where Slack
  turned text into a link with another label or a mention, and otherwise
  runs exactly what you typed (curly quotes too).
- **The thread remembers its folder**, like a terminal tab: after
  `! cd ~/Documents/insitu`, later `!` messages in that thread start
  there. That folder is the only thing stored (table `shell_folders`); no
  commands, output or passwords are. A thread starts in its Claude or
  Codex chat's folder (an autonomous task's own folder included), else
  the channel's project or described folder, else your home folder. `! cd` alone goes back there. Moving the shell
  never moves the thread's Claude or Codex chat, which keeps its own
  folder; the reply names both when they differ. If the saved folder no
  longer exists, the message is refused until you send `! cd`.
- **Only the folder carries over.** Each line is its own shell, so
  exports and variables do not reach the next line. The shell is a login
  shell (`$SHELL -l -c`): `.zprofile` paths work, `.zshrc` aliases do not.
  Lines get the Relay daemon's environment, so anything set there (its
  launchd or systemd env) is readable by the commands you run.
  There is no terminal, so interactive programs (vim, `git rebase -i`, a
  password prompt other than sudo's) fail instead of waiting.
- **Limits.** Each line may run 5 minutes, waiting for a sudo password
  included; long output keeps its start and end. Messages in one thread
  run one after another (at most 3 waiting).
- **`stop`** in the thread kills the running line (SIGTERM, then SIGKILL
  after 3 seconds) and drops the waiting messages; only the owner who ran
  them can stop them. The kill switch (`relay kill`) must be available for
  `!` lines to run, and engaging it, even from the CLI, kills a running
  line within a few seconds. A handover to the other laptop or a Relay
  stop kills running lines first. Nothing is replayed after a crash; the
  reply may stay at its last edit, so send the message again.
- **Replies in a shell thread.** A thread that ran `!` lines takes your
  next `!` message and `stop` without a mention. A plain reply without a
  mention there is ignored, as in any thread without a session; mention
  Relay to start agent work in it.

**sudo.** A line that runs `sudo` gets a password prompt on its reply: an
**Enter password** button opens a Slack popup with one field, and what you
send goes straight to sudo. Only the owner who ran the line can answer,
each prompt is used once, and it ends after 2 minutes without an answer
(sudo then fails and the rest is skipped). Two trade-offs: Slack popups
have no masked field, so the password is visible while you type it (it
never appears in the thread), and it passes through Slack's servers on its
way to Relay. Relay never logs, stores or queues it. `/usr/bin/sudo` called
by its full path skips Relay's prompt and fails, since there is no
terminal.

For commands you run often, skip the password entirely with a sudoers rule
for just those commands (`sudo visudo -f /etc/sudoers.d/relay`):

```text
yourname ALL=(root) NOPASSWD: /bin/launchctl kickstart -k system/com.example.service
```

### Envs for Relay's sessions

`relay env` keeps envs for the sessions Relay starts in the shared
database, so each laptop gets its own:

```sh
relay env add NAME                                  # every laptop, every folder
relay env add NAME --host zubair                    # only on that laptop
relay env add NAME --folder ~/Documents/project     # only in that folder
relay env add NAME --host zubair --folder ~/Documents/project
relay env list [--host <name>] [--folder <path>]    # values are never shown
relay env remove NAME [--host <name>] [--folder <path>]
```

`add` asks for the value with hidden typing, or reads it from a pipe
(`printf %s "$TOKEN" | relay env add NAME`). It never takes the value as
an argument, so it stays out of shell history. Adding at the same place
replaces the value. Pass `--workspace-id` when the database holds more
than one workspace.

Which value a session gets, per name, lowest first: the daemon's own env,
the channel description (below), every laptop, this laptop, the folder,
the folder on this laptop. Inside the folder layers the deepest folder
wins. A folder entry covers its subfolders, and for a repository
registered with `relay repos add` also its `<repo>-<name>` worktrees next
to it. Removing an entry falls back to the next layer down.

- `--host` takes a laptop's failover name (`failover.host`). Without
  failover, machine entries are ignored and only the others apply.
- Names Relay or the login pool set are refused: `HOME`,
  `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `RELAY_HOOK_URL`, `RELAY_HOOK_TOKEN`,
  any `RELAY_SECRET_*`, and the login tokens (`ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`).
- Values are locked per laptop. Each laptop makes a key pair the first
  time it starts with this build: the private half stays in its own
  keystore (`relay-worker-env-key`), the public half goes in the database.
  `add` locks the value for every laptop allowed to read it, so Zubair's
  values only open on Zubair's laptop and no key is ever copied. A laptop
  that joins later gets the shared values within a minute. Start Relay
  once on each laptop before adding envs for it. The locks protect against
  reading the database or a backup, not against someone who can write to
  it.
- If a value a session needs cannot be opened, the session does not
  start: the thread gets one note naming the env, the messages wait, and
  Relay tries again every 30 seconds. Entries that do not match the
  session are never opened.
- When the envs a running session started with change, new messages wait
  for a new session; the running turn finishes.
- Team members get the envs for their worktree. Read-only reminder tasks
  get none. Attached CLI chats are not covered: they run on your own
  environment.
- Values are scrubbed from what Relay posts and logs, but not from the
  session's own transcript. A value shorter than 8 characters cannot be
  scrubbed, and `add` warns about it.
- Update both laptops together: the other laptop's older build refuses to
  answer once this one has added the env tables, and `relay env` says so
  until the database is updated.

### Model and effort from Slack

A Relay owner picks a thread's model and effort by **starting** a message with
them, in a mention, a DM or a reply:

```
@Relay model: opus effort: high fix the flaky spec
```

- `model:` takes a family name from `skills/model-budget/policy.json`
  (`haiku`, `sonnet`, `opus`, `fable`, `luna`, `sol`, `astra`, and its other
  names) or a full `claude-` or `gpt-` name. The name picks Claude or Codex.
- `effort:` takes `low`, `medium`, `high`, `xhigh`, `max`, or `ultra` for a
  Codex model.
- One alone keeps the other. `default` goes back to Relay's own, or to the
  lead's in a team thread.
- The thread keeps them until changed, and Relay confirms each change in one
  line. A change made while a turn runs applies from the next one.
- A wrong family name, or `ultra` without a Codex model, changes nothing and
  the message says why. A full name that does not exist fails when it runs.
- A thread with a model waits for that client's logins rather than cross over,
  and free logins are never used for a thread with its own settings.
- Only owners: a member's words, a reminder and `relay tasks reply` change
  nothing. An open terminal chat keeps what it was started with, and team
  members keep their own.

### Terminal chats: `relay claude` and `relay codex`

Run `relay claude` or `relay codex` instead of `claude` or `codex`, with the
same arguments. The chat starts the way Relay starts its Slack sessions:

- on the first login in `~/.agents/accounts.toml` that is not cooling down
  (Codex: also proven by `relay doctor`), whatever alias the shell set;
- with the envs `relay env` stores for this laptop and folder. Commands read
  this laptop's env key through `security`, so macOS asks the first time a
  folder with stored envs is opened. Channel description envs are not used;
- told the folder's project (folder, a folder inside it, or a worktree next to
  a registered repo), its linked repos and its team. It cannot run
  `relay team`: team requests only run in a thread Relay itself runs;
- with a Slack thread: in the project's channel, otherwise in the laptop
  owner's DM. The owner is `launcher.dm_to` in `relay.local.yaml`, or the
  workspace's only owner; with several owners and no setting no thread is
  opened. When the daemon does not post within 5 seconds the chat starts
  without one.

```yaml
launcher:
  dm_to: U0123ABC   # your Slack user id
```

A Claude chat is attached to its thread: replies there are pushed into the
open chat, and go to Relay's own loop once it closes. When a Claude chat
ends on a usage limit or an expired login, quit it and it reopens with
`--resume` on the next free login, provided that login keeps its chats in the
same folder. With `--continue`, a bare `--resume` or `--print` the chat id is
not known in advance, so the thread is opened but not attached.

A Codex chat is linked to its thread once Codex saves it, which is after its
first message (the launcher finds it by a marker in its instructions, and
`relay codex resume <id>` links at once). While it is open, replies there are
handed to the chat with `codex queue`, and it answers with `relay live say`.
Before the link, after the chat closes, or when `codex queue` refuses a
message, Relay's own loop answers it at once, with a fresh session that reads
the thread (a Codex chat is never resumed by Relay's Claude turns). When a
Codex chat hits a usage limit, an expired login or a model its ChatGPT plan
lacks, the thread says so at once;
quit it and it resumes with `codex resume <id>` on the next free login. The
launcher keeps a record of each open Codex chat under `run/codex-chats/` in the
Relay home, removed when the chat exits.

Nothing holds a database connection while the chat runs.

### A Playwright extension token in a channel description

As a fallback, a line `PLAYWRIGHT_MCP_EXTENSION_TOKEN=<token>` (and
`PLAYWRIGHT_MCP_PROFILE_DIR_NAME="Profile N"`) in a channel's description
still gives that channel's sessions the token, on every laptop, unless a
stored env sets the same name. The first such line counts; quotes or
backticks around the value are dropped.

- Relay reads the description when a worker starts and again before a new
  message joins a running worker. Remove or change the line, and the next
  message waits for a new worker started with the current description.
- A channel without the line, or a description Relay cannot read, starts
  without it.
- Read-only reminder tasks never get it.
- The token is scrubbed from what Relay posts and logs, but not from the
  worker's own transcript (`~/.claude*/projects/`).
- Anyone who can see the channel can read its description, and so the
  token. Use a private channel for it.

**In a DM**, which has no description, put the lines in a message of the
thread instead, for example
`Start at ~/.agents PLAYWRIGHT_MCP_EXTENSION_TOKEN=<token> PLAYWRIGHT_MCP_PROFILE_DIR_NAME="Profile 3"`.

- Only the workspace owner's messages set them. They count for that DM
  thread only: a new DM thread starts without them.
- A later message with either line replaces both values (a token alone
  clears the profile), and the next message waits for a new worker started
  with them. A message without the lines keeps them.
- They live in Relay's memory: after a Relay restart, or on the other
  laptop after a failover, the thread runs without them until you send the
  lines again. `relay end` drops them; `stop` keeps them.
- Relay takes the lines out of the message before storing it and out of
  the thread history a new session reads, in every channel. A message that
  held only the lines is stored as a short note. They stay visible in the
  Slack DM itself and in the worker's transcript.

### Projects, personas and teams (setup page)

The daemon serves a setup page on `http://127.0.0.1:7766` (the `ui` block
in `config/relay.config.yaml`: `enabled`, `port`). Run `relay ui` in a
terminal for a one-time login link (it opens the browser on macOS; pass
`--as <slack user id>` when the workspace has more than one owner). The
link works once, for ten minutes; it cannot be run from inside an agent's
turn.

- **Projects** tie a Slack channel the bot is in to a folder and registry
  repos. A new thread in that channel starts in the project's folder, ahead
  of the channel description. If the folder is gone, Relay asks in the
  thread, as it does for a described folder.
- **Personas** are one library for the whole workspace, each a Markdown
  file in `~/.agents/relay/personas/` (git-ignored). Editing one changes it
  on every team that uses it; one still on a team cannot be removed, and a
  removed one is moved to `personas/.removed/`.
- **Teams** belong to a project and pick members from the persona library,
  with one lead. "Start from template" adds Lead, Developer, Reviewer and QA
  personas if missing and a five-member roster. Each member runs on Claude
  or Codex (with an optional model), and the team has a member limit (1 to
  6, default 3). Each project has one hub page: its facts, the roster
  (edit, make lead, remove), add member, the team proposal and the last
  team request.
- **Proposed teams.** "Propose team" on a project's hub (or asking Relay in
  the project's Slack channel, which runs `relay team propose`) starts one
  read-only Claude run in the project folder: read tools only, the repos'
  off-limits paths denied, no hooks or MCP servers, ten minutes at most.
  Relay then shows each proposed member as Add, Change, Keep or Remove
  with its reason. Nothing changes until an owner approves: in the page,
  where rows can be unticked or edited and new personas are shown in full
  (and marked "written by Relay"), or from the Slack card when the
  proposal adds no new persona. An approval is refused if the team, its
  repos or a persona's text changed since Relay proposed.

### Task boards

The **Tasks** page of `relay ui` shows boards: cards in columns by where they
stand, reloaded every 30 seconds, with To do, Done and Handed back one click
away. A column shows three cards and links to the rest, except **Needs you**
and **Ready for you**, which show all. Its own reloads are not logged and do
not keep you signed in. Each card has its own page with its facts, sub-tasks
and the task it is part of. A board holds cards from one or more sources (a
program, a tracker, your own cards), and each source changes only its own.

No card is deleted. **Search all cards** filters every one, finished too, by
words, board, source, column and the day it last changed, newest change first.
**Columns** on a board renames its eight columns, orders them and shows each on
the board or only as a link; Needs you and Ready for you always show. The
layout is kept in Relay's database, so both laptops show the same one. The
commands keep the fixed ids below.

A project says where its tasks come from in its own `BOARD.md`, which the
`board` skill (`skills/board/SKILL.md`) reads: any chat can then sync the
board, take a card, or make a task out of a thread. Relay itself holds no
project settings.

Your own cards, and taking one:

```bash
relay board add --board work 'Write the notes' --link https://example.test/notes --fact 'Due=Friday'
relay board move --board work 1 done          # your own cards only
relay board list --board work                 # open cards; --column done shows the newest 50
relay board show --board work 1
relay board take --board work 42              # shows under Working; another chat is refused
                                              # (--as <name> outside a Claude or Codex chat)
relay board release --board work 42
```

`--alert <channel>` on `put`, `add` and `move` posts one message there when
cards newly need you, mentioning you, in one thread a day for each board.
Without it nothing is posted.

A program sends its cards, or a chat syncs them:

```bash
relay board put --board work --source tracker < cards.json
```

```json
{ "revision": 41, "complete": true,
  "cards": [ { "key": "42", "lane": "todo", "title": "Fix the header",
               "link": "https://tracker.example/42",
               "facts": [ { "name": "Sprint", "value": "7" } ] } ] }
```

- `lane` is `todo`, `needs_you`, `working`, `ci`, `waiting`, `ready`, `done`
  or `handed_back`.
- A card has a `key`, a `title`, an optional `label` (what people call it,
  shown in place of the key), an optional `link`, up to 12 `facts`
  (`value`, optional `name` and `url`) and optional `stages` (`title`,
  `state`, and the `key` of the sub-task's own card). `running`
  at the top says the source is at work.
- A card sent under a new number lists the old ones in `was` (10 at most). It
  stays one card, with its claim, and its old address still opens it. An old
  number goes to the first card that names it; sent again as a `key`, it is a
  card of its own.
- Without `"complete": true`, a send only adds and updates cards. A complete
  one also moves the open cards it leaves out to Done, marked "left the list",
  since Relay cannot know they were finished. One that comes back returns to
  its column. An empty complete send needs `--allow-empty`.
- A send with a `revision` no higher than the last one is ignored. A program
  numbers its own sends. A sync takes `relay board stamp` before it reads its
  source, so a slow read never replaces a newer one.
- A source sent with a `publisher` belongs to that machine. Another one is
  refused unless it passes `--take-over`.
- The source `own` holds the cards added by hand, so a send cannot name it.
- A taken card shows under Working while its source has it in To do or Waiting;
  a column that says more (Needs you, Ready for you, Done) wins. A claim ends
  when the card is Done or Handed back (also when a complete send leaves it
  out), and when you move your own card to To do or Waiting. A finished card
  cannot be taken.
- Cards hold short facts only: send no secrets. Links must be `https` and the
  input is limited to 5 MB. Only secrets the command itself has loaded (such as
  the database password) are hidden.

### A team runs a request

In a project channel whose team has a lead, the thread's agent is the
lead. It answers questions and small asks itself; a large task (build a
ticket, create a PR, review a PR) becomes a team request:

- The lead posts the task list, then runs `relay team start` (with
  `--repo <name>` only when the message named another linked repo, or
  `--pr <number>` for a review). A build gets a request worktree next to
  the repo, `<repo>-<title>-<id>` on branch `relay/<id>-<title>`, from the
  local default branch's head. Unnamed, the repo is the project folder's
  own git repo, even when it is not linked. A PR review checks the PR's head and merges
  nothing.
- The lead hands out work with `relay team assign`. Each member works in
  its own worktree under `~/.agents/relay/worktrees/`, on its own client's
  logins only (it waits when they are all out, and the lead is told), with
  no MCP servers. At most the team's limit of members run at once, and 6
  across the machine; the lead never waits for a slot.
- A stuck member runs `relay team ask-lead` and waits; the lead answers
  with `relay team answer`, asking you only for product calls.
- Members never post in Slack: their reports reach the lead as notes. The
  lead merges each build with `relay team merge` (a recorded operation, so
  a retry or a restart never merges twice), then has the reviewer and QA
  check the merged commit, with two repair rounds at most.
- Commits stay local. Members cannot push or open PRs at all; the lead's
  push or PR still shows you the approval card.
- Stop, `relay end` and the kill switch stop the lead and every member.
  After a Stop the team run is cancelled, not paused: the thread stays
  open, and a team has to be proposed again. A daemon
  shutdown stops running members and queues them again; after a restart,
  a member that was working runs once more, then is marked failed. The guard is a speed bump, not a sandbox: members have
  the same machine rights as the single agent.

A team with no lead, an empty team and a channel with no project keep the
single agent.

Each person who wants their own assistant runs their own Relay with their
own Slack app and tokens. Two machines sharing one app split its events
between them. An app made from an older manifest still has `/relay`,
`/sessions` and `/direct` and the `commands` permission: paste
`docs/slack-app-manifest.yaml` into its settings and reinstall it, or
`relay doctor`'s scope check fails.

---

## Tasks

`relay tasks`, from any folder, lists what each thread is doing: needs you, running or queued, waiting, not reported, unknown (on the other laptop), finished. The `/unblock` skill goes through it with you.

- A task is named by its ticket (`SCRUM-395`), else its pull request (`web#12`, `PR#12`), else a short id. Threads sharing a name are subtasks of one task; `relay tasks key <id> <name>` names one by hand.
- A new thread that names a ticket or PR and says to continue it takes the task over: answers by that name go there, and older threads show only with `--all`. `relay tasks takeover <id>` does it by hand; a new message in an old thread brings it back.
- Each reply ends with a hidden `[[relay-status: ...]]` line that Relay removes before posting. Open chats pass `relay live say --needs`, `--waiting` or `--done` instead, or the same line.
- `relay tasks reply <id> --revision <n> --text "..."` answers as `launcher.dm_to`, which must be set and be an owner. The thread shows the answer at once; the daemon then checks it again and hands it to the task. Commands, open chats, guest conversations and ended tasks are refused. Answering needs Slack chats on (`autonomous.enabled`), which is what delivers them.
- `relay tasks close <id>` hides a thread until a new message. `relay tasks guess` records a catch-up guess.
- A task cleans up its own temporary files and pushed checkouts before it reports finished.
- The list reads the database, so it works with the daemon down; answers wait for it.

## Reminders

A Slack channel reminder that mentions Relay (`/remind #channel "@Relay give me today's status update" every weekday at 7:45am`) fires as a Slackbot message. Relay takes it only in a saved reminder channel, each with the owner it runs as. Autonomous mode must be on. It answers in a thread on the reminder, like a mention.

The list is kept in the shared database, so every laptop on it uses the same one, and a change applies at once:

```bash
relay channel reminder                                    # the saved channels
relay channel reminder C0123456789 --as U0123456789       # add one, or change its owner
relay channel reminder C0123456789 --temp-files           # its tasks may write in the temp folders (--no-temp-files)
relay channel reminder C0123456789 --remove
```

`slack.reminders` in `config/relay.local.yaml` fills the list only the first time; after that the saved list is used and Relay warns if the file differs.

The reminder must be posted by Slackbot, start with "Reminder: " and carry Relay's real mention. Edits, thread replies and Slackbot auto-responses are ignored. It runs in the folder the channel's project or description names, or a repository the text names; if neither is set, it replies that it could not pick a folder. It never asks.

A reminder carries no author, so **anyone who can set a reminder in a listed channel makes Relay run as that owner**. That is why the task it starts is read-only for its whole life, including later replies in its thread:

- Claude only, with no MCP servers. Only reading tools are allowed (Read, Glob, Grep, Bash, Skill, Task and similar); Edit, Write and every MCP tool are refused. The one exception is a channel saved with `--temp-files`: its tasks, follow-ups included, may also use Write and Edit on files inside the temp folders (`/tmp` and the system temp folder), links followed. Nothing else changes, and a change to the setting applies at once.
- Pushes, GitHub writes and every `relay` command are refused with no approval card. Relay's team and team-proposal routes refuse the task too.
- The thread can't be attached to a terminal chat, and its messages never go to one.

This is a guard, not a sandbox. Bash is allowed so the task can read GitHub and git, so a script it runs could still change files, write to a database it can reach or use your GitHub login, with or without `temp_files`. List only channels you trust.

---

## Free models

`autonomous.free_accounts` names the logins that run on a free or untrusted model, by account key (`claude`, `codex` or an `accounts.toml` alias). It is absent by default, which changes nothing. It is read per turn from the login actually chosen, so a fallback to a free login is limited and a normal login is not:

```yaml
autonomous:
  enabled: true
  free_accounts: [claude]
```

- Every shell command, file write and edit waits for an approval card and runs once.
- Keys, credentials and env files are refused with no card. For shell commands this reads the command text, so check the card.
- Read, Glob and one-file Grep run unasked; subagents, skills and MCP tools are off; team members and reminders only read.
- A free Codex login is never used, and direct sessions are off when the default Claude login is free.
- A name that no login has limits every login.

---

## What is actually enforced

Worth reading before you trust it with anything.

- **Capability output reaching the model is treated as untrusted** and
  wrapped so instructions inside it are data, not directions.
- **The secret scrubber only redacts values Relay itself brokered.** It
  cannot catch a key you pasted into a prompt.
- **Commands run under OS-level confinement.** Every `shell` call goes through
  a generated `sandbox-exec` profile on macOS, or pasta and bubblewrap on
  Linux: it may write only inside the working directory you name, and the
  kernel denies it any direct network. On Linux a kernel filter also refuses
  to open any new local (Unix) socket, and your login files (`~/.ssh`, `~/.config/gh`,
  Claude's `.credentials.json` and others) are hidden from it. Its only
  route out is Relay's own loopback proxy, which terminates a connection to
  any host outside the run's declared list and logs every attempt.
  `relay doctor` proves this on your machine rather than reporting that it is
  configured, by attempting a forbidden write and a forbidden connection.
  If confinement is unavailable, commands are refused rather than run
  unconfined.
- **The confinement is about writes and network, not reads.** A run can read
  what your user account can read. It is not a complete jail.
- **Relay's own secrets are narrowed, not walled off.** After
  `relay secrets migrate`, no database password sits in a file, the daemon
  connects as `relay_app`, every resolved approval carries a receipt signed
  with a key only the daemon reads, and Relay's Keychain items answer only
  its helper. A same-user process that rewrites Relay's source, its plist,
  the helper or its pid file can still get past that. The `relay` owner
  role's password (`relay`, in the test suite's defaults) is unchanged by the
  migration; that role is not a superuser.

---

## Not built yet

Stated plainly so nobody discovers it the hard way.

- **The repository and coding capability.** `shell` runs one command at a
  time. The worktree-per-run isolation, the publish-for-review gate, and the
  mandatory Codex review are specified and not built, so Relay cannot yet be
  handed a repository and asked to open a pull request.
- **The filesystem capability.** `shell` deliberately refuses `rm`, pointing
  at a preview-and-trash path (FR-SH-3, FR-SH-4) that does not exist yet.
- **The Linux keystore has not been run on a real Linux machine.** Its logic
  is covered by tests to the same standard as the macOS one, but nobody has
  watched it work against a live Secret Service.
- Cron and webhook triggers, recipes, memory, document parsing.

---

## Developing

```bash
pnpm test         # full suite
pnpm typecheck
node dist/src/cli.js smoke        # readiness; --run-agent spends real money
```

`docs/HANDOVER.md` is the orientation document for anyone picking this up:
current state, what is done, what is next, and a list of things that are true
and non-obvious that each cost real time to discover.

## Plan answers from Slack

In a Claude chat Relay starts for a thread, a plan may quote what a Relay operator (owner) wrote there: the
quote names them, `plan-guard` checks it, and Relay writes it to the audit log (kind `plan_answer`) on its
next tick. Relay keeps operators' messages for seven days under `<relay home>/run/operator-words/`. Members'
replies and reminders do not count. Direct starts, read-only turns, open terminal chats and Codex chats are
not covered. The log shows what those files held: a chat on the laptop runs as the same user and could write
them, so it is a record of answers, not proof against a chat that sets out to forge one.
Audit entries cannot be edited, so whatever an answer quotes stays there.
