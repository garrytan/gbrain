# Telemetry

A new install sends anonymous usage counts, with no install id, after it has shown
you a notice. In Europe it asks first, and an install from before this default keeps
its setting: off unless you said yes. After `gbrain telemetry off`, or
with `GBRAIN_TELEMETRY=off`, it writes no telemetry file and sends nothing in the
background. The only connections it makes then are the ones you ask for with
`gbrain telemetry pulse` and `gbrain telemetry forget`, and only when a telemetry
address is set.

By default, telemetry and `gbrain
telemetry pulse` talk to gbrain's shared Supabase project
(`frugpmstpnojnhfyimgv.supabase.co`) using its public publishable key, which for
gbrain can reach only the two validated telemetry edge functions and has no
privileges on gbrain's telemetry tables, view, or RPCs. Consent and install ids bind strictly to the canonical endpoint URL in both
directions, so an install bound to one server (or a pre-default build) will not
silently send or forget against another unless you re-opt in or match
`GBRAIN_TELEMETRY_URL`. Install ids are stored per endpoint (one id per server),
so switching servers and returning reuses the same id and `gbrain telemetry
forget` against any server withdraws that server's id without disturbing
another server's queue; redirects on telemetry requests are refused. To target another
server, set `GBRAIN_TELEMETRY_URL` in your own environment (or `~/.gbrain/.env`)
and supply its publishable key in `GBRAIN_TELEMETRY_KEY` if it needs one; set
`GBRAIN_TELEMETRY_URL=""` in either place to disable the endpoint altogether. A `.env` file in the current directory cannot
set `GBRAIN_TELEMETRY_URL`, `GBRAIN_TELEMETRY_KEY`, `GBRAIN_TELEMETRY`,
`GBRAIN_TELEMETRY_SOURCE` or `GBRAIN_TEST_BLOCK_LIVE_TELEMETRY` (quarantining
`GBRAIN_TELEMETRY`, `GBRAIN_TELEMETRY_URL` or `GBRAIN_TEST_BLOCK_LIVE_TELEMETRY`
fails closed).

## On a new install

The first `gbrain init` or `gbrain setup` for a user who never had gbrain ends with
one of two texts. With `--json` it is `usage_counts` (`state`, `text`, `agent`).

- **The notice** (`on`): anonymous counts are on. The first send comes a day later at
  the earliest, also with `gbrain telemetry sync --force`, and no install id is made.
  Turn it off with `gbrain telemetry off`.
- **The question** (`off_until_yes`): counts are off, and only a yes turns them on.
  You are asked in Europe (every `Europe/*` time zone, Iceland, the Canaries, Madeira,
  the Azores, the Faroes, Cyprus, Ceuta), in the EU's regions overseas (Guadeloupe,
  Martinique, French Guiana, Saint Martin, Réunion, Mayotte), when the time zone is UTC or unknown, and on
  a machine that doesn't show it is somebody's own computer: a cloud machine, a
  container, WSL, Windows or hardware gbrain can't recognize. You are also asked when
  `GBRAIN_HOME` puts the brain outside `~/.gbrain`.

The OpenClaw plugin makes a brain without showing you either text, so counts stay off
there until you turn them on yourself.

Anything an earlier gbrain left means the install isn't new, and so does anything
gbrain can't read: a `~/.gbrain`, a brain in the database, `GBRAIN_DATABASE_URL`, an
agent already connected to a gbrain, a gbrain service, a brain in a folder of your home
folder (`~/work/.gbrain`), a shell profile that names a `GBRAIN_` setting. Nothing
turns on there, and nothing does in CI.

`DO_NOT_TRACK=1` (in the environment or a shell profile) and `GBRAIN_TELEMETRY=off` in
the environment keep the counts off on a new install, without a notice or a question.
They change nothing else: setup still adds [GSkills](setup.md#gskills), whose counts
stay off too.

The shell profiles gbrain reads are `.zshenv`, `.zprofile`, `.zshrc` and `.zlogin` in
your home folder, in `~/.config/zsh` and in the folder `ZDOTDIR` names (in the
environment or in `~/.zshenv`); `~/.profile`, `~/.bash_profile`, `~/.bash_login`,
`~/.bashrc` and `~/.bash_aliases`; fish's `config.fish`, `fish_variables` and `conf.d`;
and `~/.config/environment.d`.

Run as root through `sudo`, or with `HOME` set to another folder than your account's,
gbrain doesn't take a first brain for new when you may have one in your own home folder.

Some traces are out of reach, and a first brain in `~/.gbrain` then counts as new:

- a `~/.gbrain` deleted before you ever ran a version with this default;
- an older brain that no version with this default has run on, when it lies deeper than
  one folder below your home folder or outside it (on a Mac also in Documents, Desktop
  and the other folders macOS guards), and none of the files above names it. A
  `GBRAIN_HOME` set only in a project's `.envrc`, or in a file one of these loads, isn't
  noticed.

`gbrain telemetry off` settles it.

## The question on other installs

When `gbrain init` creates a brain on an install that isn't new (on its own or through `gbrain setup <harness>`),
it instructs your agent to ask you once, in the reply that reports the install,
without blocking memory setup, using a 2-step prompt:

1. **Step 1 (recommends `community`):** discloses what is sent (setup, upgrade,
   and doctor results; daily command, operation, and error-code counts; gbrain
   version, OS, and a random install ID; never pages, queries, file paths,
   source names, or error messages; `gbrain telemetry show` prints the exact
   JSON; `off` sends nothing and deletes the local queue) with two choices:
   - `A) Help gbrain get better! (recommended)` → `gbrain telemetry community`
   - `B) No thanks` → asks Step 2
2. **Step 2 (if you picked B):** *"Anonymous mode sends the same usage with no
   install ID."*
   - `A) Sure, anonymous is fine` → `gbrain telemetry anonymous`
   - `B) No thanks, fully off` → `gbrain telemetry off`

Usage telemetry stays `off` (unanswered) until you explicitly answer. The agent
is told never to pick a tier for you, and `--yes`, `--json`, and unattended runs
never answer it.

Until you answer, gbrain keeps setup and upgrade results only on your machine,
in `~/.gbrain/telemetry/pending.jsonl` (at most 50, for 7 days). A yes moves them
into the send queue; `off` deletes them. Nothing else is kept before an answer.
A brain created before this question existed is not asked; answer any time with
the same commands, and anything it holds expires unsent after 7 days.

gbrain also leaves one empty file outside its own folder,
`~/.local/state/gbrain/installed-before`. It is never sent. It only tells a later
gbrain that this user already had one, so a changed default for new installs can
never reach somebody who deleted `~/.gbrain`. With `XDG_STATE_HOME` set, a second copy
goes there.

## What you can turn on

| Tier | What is sent |
|---|---|
| `off` | Nothing. |
| `community` (recommended) | Setup, upgrade and doctor results and daily counts, plus a random install id, so a setup and a later upgrade on one machine can be linked. |
| `anonymous` (on by default for a new install outside Europe) | Only what the notice names: whether setup, upgrades and checkups worked, how long setup took, command, tool and error-code counts, the connected agent, the page count as a band, versions, how gbrain is installed, OS and CPU. No install id. |

`GBRAIN_TELEMETRY=off` (or `0`, `false`, `no`) or `DO_NOT_TRACK=1` in the environment
forces `off` whatever the setting says.
If a `.env` file in the current directory assigns `GBRAIN_TELEMETRY`, quarantine
fails closed and forces `GBRAIN_TELEMETRY=off` so a repository `.env` can never
defeat the kill switch.

## What is sent, and what never is

Every event carries the gbrain version, OS, CPU architecture, Bun's major and
minor version, how gbrain was installed, the kind of brain (local PGLite, local
Postgres, a thin client of a hosted or self-hosted brain, or an HTTP server), and
whether the event came from a test, CI or a live install (`GBRAIN_TELEMETRY_SOURCE`
can label it `eval`, `capy` or `other` instead). Times are rounded down to the
hour.

- **consent:** your answer (`anonymous` or `community`), once, when you turn it on.
- **setup:** which harness `gbrain setup` or `gbrain init` ran for, whether it
  worked, the error code if it failed, how long it took, and whether an embedding
  model is configured.
- **upgrade:** the old and new version and the release channel the first time a
  new version runs; the error code when an upgrade command fails.
- **doctor:** only a full `gbrain doctor` run (not `--only`, `--fast`,
  `--scope brain` or `--tier ops`), at most once a day, the health score as a band (`70-89`), up to 10
  failing check names, and the brain's page count as a band (`1k-9.9k`).
- **daily counts:** how often each gbrain command and MCP operation ran, which
  error codes were shown, and crash counts by JavaScript error class. Only names
  from gbrain's own command, operation and error-code lists are counted.

At `anonymous`, these stay on your machine: Bun's version, the kind of brain, whether
an embedding model is configured, the release channel, the health score, the names of
failing checks, which connection a tool ran over, and crash counts. A checkup is sent
only as worked (no failing check) or not.

It never sends page names, slugs, titles, page text, queries, fact text, file
paths, source names, hostnames or error messages.

## Commands

```bash
gbrain telemetry            # what is on, what is queued or waiting, where it goes
gbrain telemetry status     # same as gbrain telemetry with no subcommand
gbrain telemetry show       # what waits for your answer, the exact JSON the next send would post, and the last sends
gbrain telemetry anonymous  # or: community
gbrain telemetry off        # stop and delete the local queue and anything waiting
gbrain telemetry forget     # delete this install's record on the server and unlink its events, then the local id and queue
gbrain telemetry pulse      # the public aggregate of everyone's data
gbrain telemetry sync       # send now instead of waiting (--force skips the 6-hour window)
```

Add `--json` for one JSON document. `pulse` exits non-zero with
`telemetry_pulse_unavailable` when the aggregate is stale or unreachable, so a
script never reads an outage as "no problems". `forget` asks the server to delete
this install's record and unlink its stored events from the id; the events stay
as anonymous rows until they expire. It keeps the local id until
the server confirms the deletion (`telemetry_forget_failed` otherwise, also
while a send is in progress), then deletes the local queue so nothing recorded
under the old id goes out under a new one. If the server committed a withdrawal
before the reply reached this machine, a later sync that receives
`refused_forgotten` retires the local id, bumps the consent epoch, and clears
the queue so old events are never replayed under a replacement id. It leaves your tier as it was:
`gbrain telemetry off` turns off reporting. At any tier, `pulse` can contact a
configured server, and `forget` can too if a local install id exists. With no
local id, `forget` returns `no_id` without a request. The human-readable
`show` output summarizes recent sends; use `show --json` for their payloads.

## How sending works

Events wait in `~/.gbrain/telemetry/` (under `GBRAIN_HOME` when set), with
file mode 0600. At most once every 6 hours a background process posts up to 100
events and 45,000 bytes, with a 10-second timeout, so no command waits on the
network. It never starts from a `--json` run, a hook or a server. A send that
hits a 429, a server error or no connection keeps the events for the next try;
a batch the server refuses with any other 4xx is dropped on the third such
refusal.
Events older than 30 days are dropped. The server keeps stored events for 400
days.

Data goes to gbrain's own tables in the Supabase project gbrain shares with
gstack, through one validated endpoint. The publishable key the client sends can
call that endpoint and the public aggregate, and cannot read or write any table.

`gbrain search stats` reads a different, local-only search log that is never
sent.

For server-side setup and rollout checks, see the [telemetry backend runbook](../../supabase/gbrain-telemetry/README.md).
