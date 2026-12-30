# Connect an agent with `gbrain setup`

`gbrain setup claude-code` and `gbrain setup codex` give Claude Code or Codex memory in one command: a brain (existing or new keyless local), a stdio MCP entry, read-context hooks, and a [brain-first instruction block](#brain-first-instructions), verified with the `harness_wiring` smoke. Setup changes only what it records; `--remove` undoes it.

**Say to your agent:** *"set up gbrain memory for Claude Code"* (or *"for Codex"*) — *"preview what gbrain setup would change"* — *"remove the gbrain setup from Codex"*.

```bash
bun install -g github:garrytan/gbrain
gbrain setup codex --dry-run   # preview target and steps; writes nothing
gbrain setup codex             # wire and verify (or: gbrain setup claude-code)
gbrain setup verify            # re-verify brain, round-trip, surface, wiring and hook
gbrain setup codex --remove    # remove only what setup wrote
```

On a thin client (a remote brain), `gbrain setup verify` probes the remote `/health` and skips the local engine, embedding and round-trip checks.

## Target first

Before it writes anything, setup resolves and prints:

| Part | How it is chosen |
|---|---|
| Brain | This install's config (`GBRAIN_HOME`). With none, a new keyless PGLite brain from `gbrain init --pglite --no-embedding`. |
| Source | `--source`, else `GBRAIN_SOURCE`, else unpinned (the server uses the brain's default source). |
| Transport | Local stdio: the harness starts `<launcher> serve --surface <surface>`, plus `--advertise verbs` on a new Claude Code registration that chose no surface. |
| Launcher | `--gbrain-bin`, else the absolute `gbrain` on `PATH` (GUI-launched hosts inherit no `PATH`, so a bare name is never written). |
| Surface | `--surface` (with `--advertise` to narrow its listing), else `GBRAIN_SURFACE`, else the surface already registered, else the harness default: Claude Code `starter` (`--advertise verbs`); Codex `core` (25 pure memory tools, <5K tokens), listed whole because Codex does not reload its tool list. An explicit `--surface` pins `surface_origin: explicit`; a `default`-origin Codex entry moves with the default on re-run and prints a restore line. `gbrain config set mcp.default_surface_<claude_code\|codex\|hermes> core\|starter\|full` overrides a harness default (`config unset` restores the shipped default). |
| Owner | Who owns the MCP name now: nobody, this setup (its receipt), or the gbrain Claude Code or Codex plugin (setup then adds hooks only). |

It refuses with a coded error, before any write, when the target is not safe:
a hosted brain is already connected (`setup_hosted_connection`: setup never
creates a second, local brain), or another owner holds the target
(`setup_owner_conflict`: a live PGLite server it did not register, an entry it
did not write (a plain `<gbrain> serve` entry of this install, as
`claude mcp add gbrain -- <gbrain> serve` writes, is adopted instead and kept on `--remove`; on Codex, valid `[mcp_servers.<name>.env]` user env overrides and `[mcp_servers.<name>.tools.*]` tool-policy subtables are preserved verbatim instead of conflicting), another install's receipt, or the `bootstrap harness` lane;
for Codex also the bootstrap Codex hook lane on an event setup would wire).
Each code's fix is in [setup refusals](repair.md#setup-refusals).

## Three decisions

Setup records three separate decisions in its receipt. Running it again keeps
the recorded answers; a flag changes one.

| Decision | Default | Change it |
|---|---|---|
| Wiring scope | User scope (every session), read-context hooks `SessionStart` and `UserPromptSubmit` | `--scope project` (Claude Code only: sessions in this directory), `--no-hooks` (MCP only; `GBRAIN_HOOKS=0` counts as the same opt-out) |
| Automatic capture | Declined: no capture hook (Claude Code `Stop` and `SessionEnd`, Codex `SessionEnd`), so no transcript capture | `--capture`. An existing `memory.auto_writeback: off` wins over `--capture`. |
| Provider use | Declined: a new brain is keyless, and setup configures no paid provider | `--providers` (a new brain is then created with embeddings) |

Provider keys in the environment do not change these defaults.

### Provider use declined

A declined provider decision holds even when provider keys sit in the
environment: gbrain sends no request to a model provider it was not asked to
use. OpenAI model discovery (`GET /v1/models`, which otherwise runs only before
the first OpenAI-routed call) is skipped,
and `gbrain doctor --probe` does not probe the embedding provider. `gbrain
doctor` reports the decision as `provider_consent` ("skipped by consent").
Only the user changes it: `gbrain setup claude-code --providers` records
provider use as accepted for this install. A decline in any of this install's
setup receipts wins.

## First-run settings

When setup creates the brain, it prints init's first-run settings once, after
the wiring and its check (an `[AGENT]` block at the end of the output, or
`notices` in `--json`): the search mode init applied, with the cost matrix,
and automatic saving (`memory.auto_writeback`, off until the user turns it
on). Setup leaves out init's wiring question and its copy-paste quickstart,
because it has just done both. Memory works without an answer, so the agent
relays these settings in the reply that reports the install, as the settings
in effect and how to change them, and applies a choice whenever the user makes
one. Automatic saving is separate from the capture decision above; while
unanswered it comes back in a later session until the user answers or mutes
it.

A new personal brain that `gbrain setup claude-code` or `gbrain setup codex`
created also gets the [first-session suggestion](first-session-suggestion.md):
for the first 3 sessions within 14 days, the session-start context tells the
agent to offer one thing it found in the brain, then one more import.
`--no-suggestion` turns it off at install time (`gbrain onboarding off` later),
and `--json` reports it as the `suggestion` marker next to `history`.

## GSkills

[GSkills](https://github.com/garrytan/gskills) is a set of skills an agent runs
when you ask: research, fact checks, saved web pages, book and meeting notes. On
a new install, once gbrain is connected and checked, `gbrain setup claude-code`
or `codex` adds them for that one program. They start nothing by themselves and
block nothing. `gskills more` lists further ones to add.

- **It can't break setup.** Download and install together get 60 seconds, and
  Ctrl-C skips them. When it doesn't work, setup still succeeds and one line says
  why and how to try again.
- **Only one checked release.** gbrain names a GSkills release and its SHA-256 in
  its own source and runs nothing else.
- **An existing install** gets one line, once, after an upgrade or a setup run.
  Add them with `gbrain setup claude-code --gskills` (or `codex`), which changes
  nothing else about your setup.
- **`--no-hooks` or `--skill-loading off`** gets that line too instead of the
  skills, because GSkills adds a hook of its own that finds the right skill.
- **Leave them out for good:** `--no-gskills`, or later
  `gbrain config set gskills.install off`. For one run: `GBRAIN_NO_GSKILLS=1`.
- **Not added** in CI, on Windows, with `--scope project`, or when GSkills is
  already on the computer.
- **Removed with `gskills uninstall`:** setup doesn't add them again. It says so
  and names the command that does.
- **Usage counts** of GSkills start only on a really new gbrain install and
  follow the same rule as [gbrain's own](telemetry.md); its notice is shown
  after gbrain's. Everybody else's stay off. With `DO_NOT_TRACK=1` the skills are
  added and the counts stay off.

`--json` reports it as `gskills`: `status` (`installed`, `current`, `skipped`,
`failed`, `offered`, `planned`), `reason`, `message`, and `command` to add them.
Remove them with `gskills uninstall`.

## States

Setup reports how far the wiring is proven:

1. `configured`: the MCP entry and hooks are written.
2. `connection-verified`: the registered command answered initialize,
   tools/list and a `recall` (the `harness_wiring` smoke), or the live stdio
   server this registration started holds the brain.
3. `native-pending`: no observed event has shown gbrain context reaching a
   fresh session of this harness yet. Open a new session (the harness reads
   its config at session start) and check that `/mcp` lists gbrain.

In a new Claude Code or Codex session (SessionStart `startup` or `resume`)
the SessionStart hook waits up to 4 seconds for the stdio serve the harness
starts alongside it, then prints the context pack (recent world-visible facts; private
facts are never pushed). Without the wait a fresh session got nothing, because
the serve binds its socket about 2 seconds after spawn.
4. `native-verified`: the capability table records an observed push for the
   harness, and setup wired and trusted that event. Codex reaches it when
   setup owns the trusted `UserPromptSubmit` hook (observed on codex-cli
   0.162.1, see the table below); Claude Code stays `native-pending`.

## Ownership and removal

Setup owns entries by exact hash, recorded in the connection receipt
`~/.gbrain-connection-claude-code-<name>.json` (the receipt `gbrain connect
--install` uses, with `connection: "local-stdio"`). The write order is
receipt (decisions and pending hashes), brain, MCP entry, hooks, receipt
`installed`; a run interrupted at any step resumes from the receipt without
duplicating an entry. A second run on an unchanged install writes nothing.

### Codex

Codex keeps its MCP table and the hook trust entries in
`$CODEX_HOME/config.toml` and the hooks in `$CODEX_HOME/hooks.json`; a user hook
runs only when config.toml carries a `[hooks.state."<hooks.json>:<event>:<index>:0"]`
table with its `trusted_hash`, otherwise Codex lists it and silently skips it.
`gbrain setup codex` writes:

- `[mcp_servers.<name>]` with `command` (the hook launcher), `args` (`<launcher> serve …`) and
  `env` (`GBRAIN_HOME`, `GBRAIN_SOURCE` and `GBRAIN_BRAIN_ID` when set): Codex starts stdio servers in
  the session's directory, so serve starts through the hook launcher too (#8426);
- one hooks.json group per event, running
  `env GBRAIN_HOOK_LANE=setup … <hook launcher> <launcher> hook session-start|user-prompt --harness codex`
  (the hook launcher, `<gbrain config dir>/hook-launcher/gbrain-hook`, starts
  gbrain from its own directory so the session directory's `bunfig.toml` and
  `.env` never load, and on a `bun install -g` install puts the Bun setup ran
  under first on PATH, so the Codex app starts gbrain without bun on its PATH;
  SECURITY.md)
  (15 s), plus the detached `hook session-end --harness codex` capture command
  (3 s) only after `--capture`;
- one trust table per group;
- the top-level `mcp_optional_startup_grace_ms = 0`, only when the key is
  unset, so Codex 0.151 and newer wait for gbrain to start instead of leaving
  its tools out of the session after one second ([Codex guide](../mcp/CODEX.md)).
  A value you set is kept, and `--remove` deletes the key only while it is still setup's `0`;
- `mcp_lazy_stdio_startup = false` under `[features]`, by the same rules, so
  Codex 0.180 and newer start gbrain with the session and its hooks can answer
  the first prompt. Setup asks the installed `codex` for its version first:
  Codex before 0.169 doesn't know the setting, so setup leaves it out there and
  takes its own line out again.

Each of these entries is owned by its sha256 fingerprint (canonical JSON of the
exact parsed entry), stored per entry in
`$CODEX_HOME/.gbrain-connection-codex-<name>.json` (`setup_receipt_version: 2`:
the version 1 fields plus `hooks_path` and the per-event `trust` map). The write
order is: receipt `prepared` (the three decisions and pending fingerprints,
before anything else), brain, MCP table, hooks.json groups (inert until
trusted), trust tables (activation, last), receipt `installed`. `--remove` runs
it backwards: trust, hooks, MCP table, receipt. A crash at any point resumes
from the receipt without a duplicate, and a hook that is not yet trusted never
runs.

The trust key carries the group's index. When a group is inserted before
setup's (or setup's group moves), the next run removes setup's stale trust table
and trusts the group at its new index; trust entries setup did not write are
never touched. Removing setup's groups shifts groups that sat after them, so
Codex treats their trust entries as stale; setup prints a note, and running
setup again for another install re-trusts its own groups.

`--remove` deletes only entries whose hash it recorded. An entry you edited
after setup wrote it stays where it is and is reported, and a later setup
leaves it alone. The brain, its notes, unrelated MCP servers and hooks stay.
Two installs on one machine (different `GBRAIN_HOME`) each use their own
`--name` and remove only their own entries.

## A brain that serves several people

A brain serves several people when config `access.serves` is `several`, or when it is
unset and the brain has two or more enabled members (`gbrain access serves` shows which).
One bot reading for all of them with one unbound key pulls one person's notes into
another person's answers, so setup labels each person instead:

```bash
gbrain setup claude-code --members alice-example,bob-example
# or --members-file people.txt (one id per line); naming people implies --serves several
```

For each person this adds a member (existing ones are kept), a folder rule
`people/<member>/` that only that member reads (repo brain: committed to
`.gbrain/access.yml` through `gbrain git commit-push`; repo-less brain: the
database rule log), and one key bound to that member, written to
`~/.gbrain/member-keys/<member>.key` (mode 0600, never inside a git checkout; the
receipt prints the path, never the key). It sets `access.serves = several` last,
then proves the labels by reading every other member's folder as each member
(`gbrain find people/<other>/ --as <member>`): none may return a page.
The receipt also lists any other `people/<name>/` folder that no rule covers, since
every member reads it, and the run is not OK until it has a rule. It then counts the
other pages no rule or `readable_by` restricts, which every member's key still reads,
by folder, with the commands that label them; `--labelled-only` keeps each member to
the pages labelled for it instead (never the owner). See
[pages every member's key can read](access-designations.md#pages-every-members-key-can-read).
When the brain serves one person and already holds such pages (a journal, DMs, chat,
mail, the conversation archive), setup asks for that choice before it writes anything:
it refuses with `setup_history_choice_required`, naming the count, how many are DMs,
chat or mail and how many are in the conversation archive, until you pass
`--labelled-only` (keep that history private) or `--open-history` (every member reads
it). It also refuses when it could not count them, and the `--labelled-only` command it
suggests leaves the owner out of `--members`, since the owner reads the whole brain. When the brain has the `company` source (`--shape company`), a `--labelled-only` run
also adds one folder rule, `company/` in source `company`, readable by the owner, the
run's members and every member who is not labelled-only, so the members still read the
company pages and imported calls; only keys bound to those members read pages under
`company/`. A re-run adds new members to that rule and never removes one; because that
widens it, the new readers wait for `gbrain access apply --source company` (preview, then
the `--yes --expect` line it prints). A run without `--labelled-only` adds no such rule. A
new brain, one with no such pages and one that already serves several people are not asked.
On a brain with no owner, setup also names one: `--owner <id>`, or by default your
login name as a member id. It adds that member and runs `gbrain access owner set`;
the preview shows it first, and an owner that is already set is kept. No key is
rebound: the receipt lists each live token or OAuth client bound to no member with
the `gbrain auth rescope --token|--client <name> --member <owner>` command that
binds it, so you bind your own keys on purpose.
Each key setup mints writes to the run's source (the source the harness is pinned to:
`--source`, `GBRAIN_SOURCE` or a Codex setup receipt; otherwise `sources.default`) and reads a fixed list: that source,
the `company` source when it exists (`--shape company`), and every source federated
when the key is minted. The preview names the list and how many pages `company` holds,
how many of them are imported calls, and that every member reads them all, calls they
did not attend included. A source federated later reaches these keys only when you run
setup again: a re-run adds sources to a key setup minted with a list and never removes
one, but only while the key's list is still the one setup gave it. A key you changed by
hand (`gbrain auth rescope`) is skipped: the receipt names it, with `action: skipped` on
its `keys` row under `--json`, and the rescope command that adds the new sources. A
source archived since the key was minted is dropped from its list; when that source is
the key's write source, setup blocks the key instead and names the commands that repoint
or revoke it. Unfederating a source does not take it away from these keys either:
`gbrain sources unfederate <id>` lists each member key that still reads it, with the
`gbrain auth rescope --token <name> --sources <ids>` command that drops it.
A re-run on another source moves a key setup minted with a list to write there and
keeps its secret; a key setup did not mint that way, or whose list was changed by hand,
is skipped with the `gbrain auth rescope` command that moves it and keeps what it reads.
The people are labelled on the brain this run opens (`--brain`, `GBRAIN_BRAIN_ID`, else
the one setup's directory resolves, a `.gbrain-mount` included), and the Claude Code or
Codex entry pins that brain with `GBRAIN_BRAIN_ID`, so a session started in any other
directory opens the same brain through MCP. The hooks still read the install's own config,
and an entry the gbrain plugin owns is not pinned. A later run and `gbrain post-upgrade` keep the pin; an entry that labels nobody
and names no brain stays unpinned, and its sessions' directory picks the brain.
Keys minted before this (the default grant) are never changed. When the same run
adds the `company` source (`--shape company`), setup labels the people first and then
gives their new keys `company`; `company` itself stays out of default search.
Setup leaves the stdio server unbound: stdio sessions read only pages no rule
restricts, and the harness's instructions keep the one-person scoping lines.
The one exception is a company brain (`--shape company` or `both`): there setup
ties the Claude Code or Codex entry it installs to the brain owner
(`serve --stdio-member <owner>`), so your own assistant reads every page and every
imported call, and calls can be kept to the people on them
([calls not scoped](repair.md#calls-not-scoped)). It never ties an entry that
already names a member, one a plugin serves, or one on a host running OpenClaw or
Hermes; `--no-stdio-member` leaves the entry unbound. With `--transcripts`, setup
prints one line per imported call with its readers, and each name it could not
match with the `gbrain repair visibility` command that adds a reader.
<a id="own-agent"></a>
**On a brain only you use, your agent reads what is marked private.** When setup creates the brain, it
names you the owner (your login name as a member id) and ties the entry to you, so your agent finds
private pages, also the ones it saved itself. A harness you add later on that brain is tied too. On a
brain you already have, setup changes nothing by itself and prints a note:
`gbrain setup claude-code --as-owner` (or `codex`) is your yes. Setup never does this where OpenClaw,
Hermes or a Claude Code chat-channel plugin runs, where a gbrain plugin serves the harness, or on a brain
with other members; `--no-stdio-member` leaves the entry bound to nobody. If you let other people talk to
that harness later, for example through a chat channel, run setup again with `--no-stdio-member`. A tied entry always opens the
brain it was set up for, so if you later mount other brains, name one with `--brain` to reach it.

For a Claude Code or Codex install only one person uses, bind that harness alone:
`gbrain setup claude-code --stdio-member <member>` (or `codex`) writes
`serve --stdio-member <member>` into that harness's MCP entry, so its sessions read
as that member, including pages only that member may read. Other harnesses on the
machine, and other machines that open the same brain (PGLite or Postgres), are
unchanged. The member must be enabled (or one of `--members` in the same run).
Re-runs, `gbrain post-upgrade` and doctor fixes keep the entry's member and never
add one outside these cases; `--no-stdio-member` removes it, also on a brain that serves several
people. Setup refuses `--stdio-member` where OpenClaw or Hermes is installed,
because those harnesses serve several people, and `gbrain serve` refuses to start
with the flag there too: a bot that answers several people runs
`gbrain serve --http` with each member's key. Setup also refuses it when a gbrain
plugin serves the harness, since setup does not write the plugin's launch arguments.
Setup never writes config `mcp.stdio_member`; set by hand, it still binds every
stdio session on the brain that starts without `--stdio-member`.

The preview runs first, and a BLOCKED line (a disabled member, an existing rule on
`people/<member>/` that someone else also reads, a key whose file is gone or holds
another key) stops the whole run with nothing written. Every step is idempotent on
the member id, so a re-run after a failure finishes the rest; a key whose file could
not be written is revoked on the spot. A key whose file is gone is never replaced on
its own: revoke it (`gbrain auth revoke member-<id>`) and run setup again. An
empty roster refuses.
`--serves one` (the default) changes nothing, but on a brain that already serves
several people a plain setup refuses (`setup_serves_several`) rather than write a
connection bound to nobody, unless the harness's entry (`--stdio-member`) or
`mcp.stdio_member` already binds it, and
a brain setup cannot read refuses (`setup_serves_unreadable`).
`gbrain doctor` fails `unlabeled_people_folders` when such a brain has a
`people/<name>/` folder with pages and no rule naming its readers.
`gbrain access serves several --members ...` does the labelling alone (preview, then
`--yes`); without `--source` it labels `GBRAIN_SOURCE`, then `sources.default`, and the
directory it runs from never decides where member keys write.

### A brand-new brain for a team

To start a new brain for a team, let setup lay it out in one run:

```bash
gbrain setup claude-code --template team --members alice-example,bob-example --groups eng:alice-example
# preview first; add --yes to apply. Works on codex too.
```

It works the same on a repo-less brain (the default keyless one: rules live in the
database) and on a repo-backed one (rules are committed to `.gbrain/access.yml`).
With `--yes` it adds the owner (`--owner`, default your login name) and each
member, marks each member labelled-only, adds group `team` (everyone) and one
`team-<name>` group per `--groups` entry, writes these folder rules, wires your own
Claude Code or Codex as the owner (below), and issues one key per member last:

| Folder | Who reads it |
|---|---|
| `people/<id>/` | that person only, the owner included |
| `team/` | everyone on the team |
| `groups/<name>/` | the owner and that group |
| anything else | the owner, plus the members a page names in `readable_by` |

A page a member writes into a folder whose rule lists them (`team/`, their group's
folder, their own) is read by everyone that rule names, and keeps no label of its own:
if you later remove or narrow that rule, those pages follow what is left. A labelled-only
member cannot create a page under a rule that leaves them out. Anywhere else the page
is labelled for its writer, so it stays theirs until they name more readers. The brain
host's own CLI still reads every page. The run ends with who reads what and the next
steps: hand each key over (below), and check a key with
`gbrain access check --token member-<id>`.

A team brain is one always-on server. On the keyless PGLite brain, only one process
can hold the brain, so setup also issues the owner a key
(`member-keys/<owner>.key`) and wires your Claude Code or Codex over HTTP with it
(`gbrain bootstrap harness --token-file`). Start `gbrain serve --http` (or
`gbrain mcp expose`) on this computer and keep it running: your agent and every
member connect to it. When a second computer will run gbrain on this brain, move it
to Postgres first (`gbrain migrate --to postgres`). On a Postgres brain setup ties
your harness entry to the owner over stdio instead. Where OpenClaw or Hermes is
installed, or a Claude Code chat-channel plugin is enabled, setup refuses the HTTP wiring (`setup_team_unbound`), because the sessions
they start for other people would inherit the owner's key. An earlier `gbrain setup`
connection of this install under the same name, hooks included, is removed and replaced
by the HTTP one, and `--no-instructions` carries through to it. A brain chosen with
`--brain` or `GBRAIN_BRAIN_ID` keeps the stdio wiring.

It only sets up brand-new brains. Before it writes anything it checks that the brain
holds no pages (soft-deleted ones count), no facts or page history, that no source
folder holds notes a sync would import, and that no member, group, owner, folder rule
or credential bound to no member exists beyond its own. Any of these refuses with
`team_template_not_fresh`, lists every problem and writes nothing, not even the
harness entry. To share a brain that already holds notes, label it with `--members`
as above. `--guests`, `--transcripts`, `--shape` and `--history` are refused
with `--template team`, and so is a `--source` other than `default` on a brand-new
brain, or a source that is neither `default` nor federated. `gbrain access team` runs the brain part alone (`--owner-key` adds the
owner's key).

### A member's key into their harness

A member key (`member-keys/<member>.key`) is a plain bearer key for
`gbrain serve --http`. Hand the file to its member privately; on their machine they
put it into Claude Code, Codex or opencode with the bearer-token form of
`gbrain connect`, which reads the key from `GBRAIN_REMOTE_TOKEN` so it never lands in
shell history:

```bash
GBRAIN_REMOTE_TOKEN="$(cat alice-example.key)" \
  gbrain connect https://brain.example.com/mcp --agent claude-code --install
# --agent codex or --agent opencode for those harnesses
```

`gbrain whoami` over that connection names the member. `--harness` and
`--credentials-file` take only the credential handoff that `gbrain mcp grant`
writes, never a member key; given one, `gbrain connect` refuses and prints the
command above.

On such a brain every remote read must say whom it reads for. A token, OAuth
client or stdio server bound to no member is refused with
[`requester_scope_required`](write-refusals.md#requester_scope_required) before
any work, and `gbrain auth create` / `register-client` refuse to create one
(`credential_scope_required`). A connection that existed when the brain started
serving several people (config `access.serves_since`, or the upgrade that added
the refusal) keeps reading for 14 days, with `_meta.access.requester_scope` on
every answer naming the date and the fix; `gbrain doctor` fails
`unscoped_shared_reads` and `gbrain post-upgrade` lists each one with its
command. Bind each connection to its person
(`gbrain auth rescope --token <name> --member <id>`). A stdio harness only one
person uses is bound with `gbrain setup claude-code|codex --stdio-member <id>`,
which writes the member into that one harness entry on that machine, on PGLite
or Postgres. For a harness several people talk to, give each person a key over
HTTP instead (`gbrain serve --http` with `gbrain auth create <name> --member <id>`
keys). A brain pinned `access.serves one` never refuses, however many members
it has.
Nothing binds stdio on its own: upgrade, post-upgrade and doctor never write
`mcp.stdio_member`, and `gbrain doctor` fails `shared_stdio_binding` when it is
set on a host where OpenClaw or Hermes is installed and the brain serves several
people (its fix is
`gbrain config unset mcp.stdio_member`). A team that shares everything may
mark one credential `gbrain auth rescope --token <name> --reads-unscoped --yes`
(`--reads-unscoped none` takes it back); every change is recorded in the
`access-reads-unscoped` audit file. Hosted brains keep
`access.requester_scope_enforce false` until their control plane binds each
connection to a member, so they see the notice and no refusal. Writes are not
affected, and a one-person brain sees no change.

## Brain-first instructions

Registering MCP makes the tools available; it does not make agents use them.
Without a line in the harness's own instructions, sessions rarely call the
brain. So setup also writes one short marked block (`<!-- gbrain:brain-first:begin -->`
… `<!-- gbrain:brain-first:end -->`) into the file the harness loads every
session: before answering any turn, search the brain first (a message that needs no
knowledge, like thanks, needs no search), read the best hit,
fill gaps with other tools, apply your own access rules (`source_ids` narrows a
search to what the current requester may see), then finish the task. On a brain
that serves several people, once this harness's stdio server is bound to a member,
the access line says instead that the connection reads only what the person asking
may read (see below).

| Harness | File |
|---|---|
| claude-code | `~/.claude/CLAUDE.md` (`--scope project`: `./CLAUDE.local.md`) |
| codex | `$CODEX_HOME/AGENTS.md`, or a non-empty `AGENTS.override.md` (the file Codex loads) |
| opencode | `~/.config/opencode/AGENTS.md` |
| openclaw | `<workspace>/AGENTS.md` (`agents.defaults.workspace`, else `~/.openclaw/workspace`, under `$OPENCLAW_HOME` when set; several agents need `--workspace`) |
| hermes | `$HERMES_HOME/SOUL.md`, after the identity text; never created, since a SOUL.md replaces Hermes's default identity |
| cursor | `./.cursor/rules/gbrain-brain-first.mdc` (an always-applied project rule) |

Text outside the markers is never touched, and a re-run upgrades the block in
place. `--dry-run` previews it, `--no-instructions` (or
`GBRAIN_AGENT_INSTRUCTIONS=0`) removes it and remembers the opt-out,
`--instructions` opts back in, `--instructions-only` manages only the block,
and `--remove` takes it out with the rest. A hand-edited block with damaged
markers is left alone and reported. A file that is not UTF-8 text (saved as
Windows-1252 or UTF-16, for example by an older editor or `>` in Windows
PowerShell 5.1) keeps every byte: setup, `gbrain connect --install` and
`gbrain bootstrap harness` stop before they change anything and name it. Save it as UTF-8 and run the same command again, or pass
`--no-instructions` to set up without the block. Clients with no instruction file gbrain can
write (Claude Desktop, ChatGPT, Perplexity, Grok Build, Grok Bot, Muse) get the
block printed to paste. `gbrain connect --install` and
`gbrain bootstrap harness` write the same block beside the connection they
install, and the thin-client `GBRAIN-INSTRUCTIONS.md` starts with it.
`gbrain doctor` (`harness_wiring`) warns when a registered harness's block is
missing, stale or damaged, with a fix that rewrites only the block.

**Owner card.** Beside the block, `gbrain setup` writes a short owner card with
its own markers: the brain owner's name, aliases, email addresses and owner
page, as `gbrain identity --card` reads them from the brain, so the agent
knows whom it works for. It tells the agent that only an exact match on one of
those email addresses identifies the owner, never a name alone. It never carries phone numbers, never goes into a
project file (`--scope project`, Cursor), and is removed (or never written) for
a hosted or remote brain (a Claude Code or Codex entry with a URL counts), for a
brain that serves several people, and for a file that resolves (through
symlinks) into a git repository. It is read from the brain setup pinned
(`--brain` or an earlier setup), through the running serve when a session holds
the brain open. Setup prints one `owner`
line naming the file it wrote, so a file you keep in public dotfiles is never a
surprise. `--no-owner-card` removes the card and remembers the opt-out,
`--owner-card` opts back in, and `--no-instructions` and `--remove` take it out
with the block. Edit the owner's page to change what it says; a re-run of setup
rewrites the card from the page.

A rule in the system prompt is easy for a model to pass over, so the same rule
also rides each turn where the harness has a per-turn hook: Claude Code and
Codex get it from setup's UserPromptSubmit hook while the block is installed,
OpenClaw from a hook-only plugin (`gbrain-turn-rule`, `before_prompt_build`)
that `gbrain setup openclaw` installs with the openclaw CLI, and Hermes from a
marked, self-contained `pre_llm_call` hook that `gbrain setup hermes` adds to its
config.yaml. Cursor's rule is always applied; opencode reads its AGENTS.md on
every request. QM has no per-turn hook an install can set: its gateway's
`instructions` are per turn but belong to the surface that posts the turn. The
opt-out turns the per-turn rule off with the block.

## Skill loading (opt-in)

GBrain ships step-by-step skills (meeting ingestion, fact-checking, the
bulk-delete gate, filing rules, …). By default no install lane hands them to
the agent. `--skill-loading spring` adds a second marked block
(`<!-- gbrain:skills:begin -->` … `<!-- gbrain:skills:end -->`) right after
the brain-first block in the same file: a compact index of the bundled skills,
one line per skill with its trigger phrases (about 1.5k tokens, capped at
6,144 bytes). The full skill is loaded only when a task matches, with

    <launcher> bundled-skill <name>                 # the SKILL.md, then the files it names
    <launcher> bundled-skill <name> --asset <path>  # one of those files

`gbrain bundled-skill` reads the skills built into gbrain itself: it opens no
brain and needs no MCP server or skill publication, so it works on a thin
client and from a compiled binary. The index names the absolute launcher the
install recorded, so the index and the skills it loads come from the same
gbrain. MCP `get_skill` is unchanged.

A tool that reads gbrain's skill files from disk (for example `skills/conventions/`)
can ask `gbrain bundled-skill --json` for `skills_root`, the skills folder of
the gbrain that is running, instead of walking up from the binary. It is
`null` for a single-file binary, whose skills are read with `--asset`.

| | |
|---|---|
| Select | `--skill-loading off\|spring` on `gbrain setup <harness>` (`resolve` on `setup claude-code\|codex` turns on the per-turn skill resolver instead: [skill-resolver guide](skill-resolver.md#hook-lane-claude-code-and-codex); on `setup openclaw`, `resolve\|shadow` installs the [skill-resolver plugin](skill-resolver.md#openclaw-plugin)), `gbrain connect --install`, `gbrain connect --harness … --install` and `gbrain bootstrap harness`; or `GBRAIN_SKILL_LOADING`. Flag, then env, then the recorded choice, then `off`. |
| Default | `off`: no index is written, and `off` removes one an earlier run wrote. |
| Which skills | Host installs (`setup`, `bootstrap harness`) list all bundled skills; hosted and thin-client connections leave out the host-maintenance ones. |
| Opt out | `--skill-loading off`; `--no-instructions` removes both blocks; `--remove` takes both out and deletes a file only gbrain created once nothing else is in it. On Codex, `--skill-loading off`, `--no-instructions` and `GBRAIN_SKILL_LOADING=off` also strip an index gbrain recorded in the other global instruction file of the same `CODEX_HOME` (`AGENTS.md` or `AGENTS.override.md`) and print it as a second skills line (`paired` in `--json`, in `--dry-run` too), so the index cannot return when the override file goes. |
| After an upgrade | The block records the skill catalog it indexes. `gbrain doctor` (`harness_wiring`) names a stale index and the refresh command (`gbrain setup <harness> --skills-index-only`, which rewrites only the skills block, keeping its recorded file, launcher and skill set). It never warns on a stale index alone, and nothing rewrites the file during an upgrade. |
| Launcher check | Before writing, setup runs `<launcher> bundled-skill --json` and refuses (nothing written, exit 1) when the launcher is not an absolute path, does not run, or serves other skills than the ones indexed. Pass `--gbrain-bin <absolute path>` to name another gbrain. `gbrain doctor` reports an index whose recorded launcher is gone. |
| Claude Code permission | Claude Code asks before each Bash command it has no rule for (and headless runs deny it), so on Claude Code spring also adds one rule, `Bash(<launcher> bundled-skill:*)`, to `~/.claude/settings.json`. gbrain records that it added it and takes it out with the last index that uses it; a rule you had before is left alone. If you delete the rule, gbrain doesn't add it back until you run with `--skill-loading spring` again. |
| Choice record | `~/.gbrain/skill-loading.json` (harness, file, mode, launcher, audience, catalog, and the Claude Code rule and whether gbrain added it). It and the brain-first record (`agent-instructions.json`) share one lock, `~/.gbrain/agent-instructions.lock`, held for each install step, so two installs at once cannot drop each other's entry. An install that cannot take the lock within 10 seconds changes nothing and says why (`ledger_locked` in `--json`); re-run it once the other install finishes. A dry run takes no lock. |

## Harness capability table

The table is data (`src/core/setup/capabilities.ts`, version 2). Push is never
claimed from documentation alone.

| Harness | Transport | Setup | Push |
|---|---|---|---|
| claude-code | local stdio | supported | native-pending |
| codex | local stdio | supported | native-verified: on codex-cli 0.162.1, after a fresh `gbrain setup codex`, the `UserPromptSubmit` hook put a randomized brain item into a fresh native `codex exec` session, which answered it with no tool call (3 of 3 installs); a `--no-hooks` control answered NONE |
| openclaw | local context engine | instruction block; MCP per [its guide](../mcp/OPENCLAW.md) | native-pending |
| openclaw | thin client | instruction block; MCP per [its guide](../mcp/OPENCLAW.md) | unsupported |
| hermes | local stdio | instruction block and turn hook; MCP through `hermes mcp add` ([its guide](../mcp/HERMES.md)) | unsupported |

## How setup relates to the other entry points

- `gbrain init`: setup runs `gbrain init --pglite --no-embedding` when no brain
  exists, and nothing when one does.
- `claude mcp add`, `codex mcp add` and `gbrain bootstrap hooks`: setup writes
  the same stdio entry and the same `gbrain hook` commands, without the
  personal-agent workspace, and owns them by hash instead of a marker.
- `gbrain connect <url> --install`: the path for a hosted brain; setup refuses
  rather than replace it.
- `gbrain bootstrap harness`: the path for a shared `gbrain serve --http`; setup
  points to it when a live HTTP server owns the brain.
- `gbrain mcp expose` and `gbrain agent register`: host-side steps that publish
  a brain to other devices or mint scoped clients; setup does not run them.
- `gbrain onboard`: improves an existing brain's content (link and timeline
  coverage, embeddings) after setup has connected it.
