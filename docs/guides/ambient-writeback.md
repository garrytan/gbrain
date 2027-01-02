# Ambient memory writeback

Ambient recall ([ambient-recall.md](./ambient-recall.md)) is the READ side of
memory: context arrives at session boundaries without a question being asked.
This guide is the WRITE side: when the brain's operator opts in, agents save
salient facts the user states directly — during ordinary conversation, without
being told to — through the existing MEMORY_VERBS surface. No new protocol
verb; `remember` and `extract_facts` do all the writing.

**Say to your agent:** *"Turn on ambient memory writeback for my brain"* —
*"remember things I tell you without being asked"* — your agent runs
`gbrain config set memory.auto_writeback salient` and
`gbrain bootstrap harness --yes`.

Off by default. Nothing in this feature ever enables itself.

The [conversation archive](./conversation-archive.md) is a separate lane: it
keeps the sessions themselves (one redacted page per conversation per day), is
on by default on a personal brain, extracts no facts, and is turned off with
`gbrain transcripts archive off`; `memory.auto_writeback` does not change it.

## Who gets asked (and who is never asked)

gbrain distinguishes PERSONAL brains from company/team brains and only ever
*offers* ambient writeback on personal ones — capturing what people say to
agents on a shared brain is a privacy decision the whole team owns, not a
default.

- **Declaration wins.** `brain.audience` (`personal` | `shared`) is the
  declared axis: set it yourself, let `company-brainify` stamp `shared` at its
  Phase-5 handoff, or answer the bootstrap interview. A declaration always
  beats the heuristic.
- **The heuristic is conservative.** Without a declaration, only ≥3 distinct
  non-automation MCP clients active in the last 30 days reads as shared
  evidence (client count measures surface breadth, not people — Claude Code +
  Codex + a phone client is one human). `gbrain doctor`'s `memory_writeback`
  check shows the resolved audience and its reasons; correct a
  misclassification with `gbrain config set brain.audience personal|shared`.
- **The ask fires once.** On personal brains, `gbrain init` and the
  post-upgrade banner print a one-time `[AGENT]`-relayed disclosure + ask
  (sentinel `memory.auto_writeback_notice_shown`); declining is permanent.
  Without an answer it comes back at the next upgrade, nowhere else.
- **Silence everywhere else:** shared/unknown brains, mounted team brains,
  thin clients, remote MCP callers, and any classifier failure.
- Explicitly enabling on a shared-classified brain works (operator
  sovereignty) but prints a caution: members' words get persisted into a
  store other authorized agents can read.

## Modes

| `memory.auto_writeback` | What agents are told to save |
|---|---|
| unset (default) | Nothing — no instruction section, no Stop-hook backstop, no banking. The compaction harvest and SessionEnd transcripts still extract; see [Capture lanes and the off switch](#capture-lanes-and-the-off-switch). |
| `off` | Nothing, and every ambient capture lane stops: the compaction harvest and SessionEnd transcripts too. |
| `salient` (recommended) | Durable, notable claims only: preferences, corrections, decisions, commitments, relationships, project-state changes. The backstop keeps medium+ notability facts. |
| `all` | Every direct factual user statement — still excluding operational chatter, assistant-generated content, secrets/credentials, and quoted third-party material. Precision rides the extractor's semantic skip rules (the second of the two filters); expect more low-value facts and more extraction spend. |

Both planes carry the setting: `gbrain config set memory.auto_writeback …`
dual-writes the DB plane (authoritative — the serve re-checks it before any
extraction) and the `~/.gbrain/config.json` mirror (what the engine-free
Stop-hook child reads). The mirror never *enables* anything on its own: it is
machine-global while DB rows are per-brain, so engine-backed resolution is
DB-only — a mounted or selected brain whose operator never opted in cannot
inherit another brain's setting. When the planes disagree (a failed
dual-write, a reinitialized DB, or a `config set` run on another machine of a
shared Postgres brain), that is **plane drift**: extraction gates hold banked
turns without the terminal skip (nothing is destroyed), `gbrain doctor` warns
with the one-line re-sync (`gbrain config set memory.auto_writeback <mode>`),
and a DB-write failure during `config set` itself exits non-zero and says the
runtime value is unchanged. Selecting a MOUNTED brain (`--brain`,
`GBRAIN_BRAIN_ID`, `.gbrain-mount`) writes the mount's DB row only — the
machine-local mirror gates the host's Stop hook, so enabling a team mount
never opts the host's own conversations into banking. A wrong-brain hook
bank remains harmless — the target serve's own DB gate decides.

## Capture lanes and the off switch

Three lanes turn captured session text into facts. Installing the harness
hooks is the opt-in for the compaction and SessionEnd lanes, so they run while
`memory.auto_writeback` is unset; the setting governs them once it is set
explicitly. One gate (`captureGateDecision` in
`src/core/facts/writeback-config.ts`) applies this table to every lane, under
the file's claim and before any provider call:

| `memory.auto_writeback` | Stop-hook turns (`.wb-` files, `hook:writeback`) | Compaction harvest (PreCompact segments and OpenClaw compactions, `hook:compact`) | SessionEnd transcripts (`<session>.txt`, `sweep:corpus`) |
|---|---|---|---|
| unset | retire | extract | extract |
| `off` | retire | retire | retire |
| `salient` / `all` | extract | extract | extract |
| unrecognized value | hold | hold | hold |
| DB row absent, file mirror on (plane drift) | hold | hold | hold |
| DB row absent, file mirror `off` (a dual-write of off that never reached the DB) | retire | hold | hold |
| config unreadable | hold | hold | hold |

- **extract** runs the lane. **retire** records the file as finished without
  extracting it (`.progress` holds its turn hashes and a `writeback_off`
  `.ingested` sidecar names the reason), so a resumed session later extracts
  only its new turns. **hold** leaves the file untouched until the config is
  coherent again; `gbrain doctor` names the re-sync command.
- **Capture time counts too.** When the brain's own file plane says `off`, the
  PreCompact and SessionEnd hooks (and the OpenClaw compaction spool) write a
  `<file>.capture-off.json` record naming the brain and the hashes of the turns
  banked under off, before the file lands. Extraction applies the stricter of
  that record and the current setting: a transcript banked under `off` is
  never extracted, even after writeback is turned back on, and a resumed
  session extracts only the turns banked under `on`, wherever a later rewrite
  places the off-period turns (they are skipped by hash, not only as a leading
  run). Dream synthesis reads the same transcripts without those turns, and
  skips a transcript that holds nothing else. A record written by another
  brain sharing the corpus directory is ignored. What counts is the setting at
  the moment the session is saved (closed or compacted), not at the moment
  something was said: if you turn writeback off in the middle of a session and
  on again before that session is saved, what was said in between is read too.
  Close the session before you turn writeback back on. A session forked from
  one saved under `off` is a new session, and its copy of those turns is read
  if writeback is on when the fork is saved.
- **In-flight calls.** Facts from a capture lane carry their provenance into
  the fact request, and admission re-checks the gate (code
  `ambient_capture_off`). `off` applies to every capture-lane request admitted
  after `config set` commits, including one whose provider call was already in
  flight; requests admitted before it publish.
- **What `off` does not stop:** facts already saved, explicit `remember` and
  `extract_facts` calls, and fact extraction from pages written on purpose
  (sync, `put_page`, imports). To review what the lanes already saved, run
  `gbrain recall --since 30d --limit 500 --json` and look for rows whose
  `source` is `hook:compact`, `hook:writeback` or `sweep:corpus`; forget a fact
  only with the user's agreement (`gbrain forget <fact-id>`).
- **Stopping capture entirely.** `off` stops extraction, but the hooks still
  bank session text locally (it is retired, never extracted). To stop the
  hooks themselves, SessionEnd included, run `gbrain bootstrap harness --remove`.
- **Restart older workers.** Workers started on a gbrain older than this gate
  don't run it: long-running `gbrain serve` processes (compaction harvest),
  cron or autopilot sweeps (SessionEnd transcripts and the compaction
  backstop), and any OpenClaw gateway hosting the gbrain context engine.
  `gbrain config set memory.auto_writeback off` and `gbrain doctor`
  (`details.restart_after_off`) list them; enforcement is incomplete until they
  restart.
- `gbrain config get memory.auto_writeback` prints the bare value on stdout and
  each lane's effective action on the stderr `[config]` line; doctor's
  `memory_writeback` row carries the same in `details.capture_lanes`.

## The three activation surfaces

1. **MCP `instructions` (all transports).** When enabled, the initialize
   handshake appends a ~15-line ambient-writeback contract to the base
   operating contract — one claim per `remember` call, `entity` whenever a
   person/company/project is the subject, concise provenance (harness +
   session id + date), durable facts without `ttl`, transient facts with the
   configured TTL, the skip-list, and the visibility rule. stdio resolves it
   at boot (restart to flip — same posture as `mcp.strict_params`); the HTTP
   transports resolve per request (restart-free, with a last-known-good
   bundle riding out config blips). The section only renders when the
   caller can actually invoke `remember` — OAuth tokens without write scope,
   slug-bound clients whose fence denies it, and clamped surfaces that drop
   it all get the base instructions instead (never orders to make calls
   dispatch will deny); `extract_facts` is only named when the transport's
   actual tool set can call it.
2. **Managed harness instruction blocks.** `gbrain bootstrap harness --yes`
   installs the same contract (same builder — the surfaces cannot drift) as a
   managed block between `<!-- gbrain:ambient-writeback:begin/end -->`
   sentinels in user-scope `CLAUDE.md` (Claude Code) and `$CODEX_HOME/AGENTS.md`
   (Codex). Idempotent re-runs; converge-on-off (re-running with writeback off
   removes the block); `--remove` strips it. Codex caveat: when
   `$CODEX_HOME/AGENTS.override.md` exists, Codex ignores `AGENTS.md` entirely
   — bootstrap fails that target loudly and doctor warns, instead of reporting
   a dead integration as healthy. The block header names the serve endpoint;
   after changing mode/TTL/visibility config, re-run
   `gbrain config set memory.auto_writeback <mode>` then `bootstrap harness`
   (the config set refreshes the engine-free posture stamp the renderer
   reads; doctor's drift warning names the same combo). Blocks install only
   after the same run's MCP registration confirms, and a failed final smoke
   test strips the blocks that run installed — no block outlives a
   rolled-back registration. Registrar mode
   (`--url` to a non-loopback serve) never installs instruction blocks: the
   local setting speaks for the local brain, and the remote brain's own MCP
   instructions carry the contract when *its* operator enables writeback.
3. **The Claude Code Stop-hook backstop.** After each assistant turn, the
   hook gates the user's message through a deterministic, zero-LLM filter
   (min length — CJK-aware, pasted blocks removed, ack/greeting lexicon,
   slash commands, question-only turns, quoted/tool output, bulk pastes
   >8KB; see "Pasted content" below), secret-scans
   it, banks it as a content-addressed `.wb-` corpus file (same turn = same
   name = free dedup, even on keyless brains), and asks the serve to extract
   it asynchronously. The hook never blocks: its own 2s deadline inside
   Stop's 10s cap, exit 0 on every path, typed heartbeat reasons for every
   outcome. Serve down? The file waits for the maintenance sweep. The lane is
   engine-uniform: the IPC listener keys its socket off the brain's
   connection URL, so Postgres brains harvest the same way whenever a
   `gbrain serve` for that brain is running (heartbeat `no_serve` between
   serves — the banked file is the durable artifact either way).

   When the brain's canonical writer stays busy past the extraction
   preflight's own wait (a Git commit or push holds the writer lock for a few
   seconds), the serve re-queues the turn up to three times, 5, 15 and 45
   seconds apart (heartbeat `writer_busy_requeued`), before any model call.
   A turn that still fails ends with the error name and code as its reason
   (for example `operationerror:writer_lock_unavailable`), the serve's
   stderr names the first failure of each reason, and `gbrain doctor` warns
   in `memory_writeback` when at least 10 harvests finished in the last 7
   days and more than 20% of them failed. A failed turn keeps its file and
   waits for a corpus sweep.

   **A failed turn is swept on its own.** `gbrain serve --http` runs a
   corpus drain every 10 minutes while any corpus file is still unextracted
   (a sweep with a 60-second budget), and a stdio serve sweeps at startup
   and after 10 minutes idle. A sweep's budget stops it between files, never
   mid-extraction, so a slow model (`claude-cli` often takes 8 to 25 seconds
   per turn) still finishes the file it started. Turns the serve could not
   extract (failed, over the per-session cap, or banked while the serve was
   down) are picked up by the next drain or sweep. To clear a backlog
   sooner, run `gbrain sweep --once --budget-ms 600000` on the brain host.
   A corpus file with a part nothing has read is never deleted on its own,
   also while fact extraction is off (`gbrain config set
   facts.extraction_enabled false`). `gbrain doctor` warns in
   `memory_writeback` once one is older than
   `dream.synthesize.corpus_retention_days` (30 by default), names the folder,
   and gives the command that reads them. For a file gbrain has started to
   read it also says what that one waits for, and how to delete it. Delete
   files you don't need yourself. gbrain 0.60.817.0 to 0.60.894.0 left out
   what you typed after a slash command (`/note Alice moved to Acme`) and
   still marked the session as read; such a file is kept too, whatever its
   age, and also when capture is switched off. The conversation archive,
   where it is on, has the same text word for word. To have such a file read
   again (this costs one read of that session), delete its `.ingested` and
   `.progress` files and leave the `.txt`. `GBRAIN_SWEEP=0` turns every serve
   sweep and drain off.
   The drain writes its skip reasons and failures to serve's stderr.

   **Extraction that keeps failing stops costing money.** When a window's
   extraction fails after the model call (for example the fact write is
   refused), the sweep retries it on the next pass, then after 10, 20 and
   40 minutes, and then stops paying for it (`corpus_window_dead_lettered`).
   Changing the extraction model or provider retries it once more. Fix the
   cause, then run `gbrain sweep --retry-failed` to see the stopped files
   and `gbrain sweep --retry-failed --apply` to retry them (paid). A
   stopped file is not deleted while it waits. When a
   page's `## Facts` table has a row that cannot be read, the first refusal
   stops the window and the rest of that session waits: the sweep's log,
   `gbrain sweep --retry-failed` and `gbrain doctor` name the page and the
   row to repair. Nothing is paid while the table is broken, and the next
   sweep after the repair and a `gbrain sync` reads on by itself. Repair the page rather than
   deleting it: a deleted page's facts are not saved. A source
   whose canonical worktree is claimed but not activated is held before any
   model call; `gbrain sources writer status <source>` says what to do.
   With no usable extraction model, files stay pending instead of being
   marked done with zero facts.

   **Say to your agent:** *"Make sure the turns my brain could not extract
   are swept."* (the agent runs `gbrain sweep --once --budget-ms 600000` on
   the brain host) or *"Why are my writeback harvests
   failing?"* (the agent reads `gbrain doctor` `memory_writeback` and the
   `writeback` heartbeat reasons).

   Sessions run by gbrain's own `claude-cli` model provider are never
   banked (heartbeat reason `self_capture`): extracting gbrain's internal
   LLM calls as your conversations would spawn another call that banks
   again. The provider also starts its `claude` child with your Claude Code
   hooks disabled, and the serve-side harvest and the sweep skip any such
   file an older binary left behind. `gbrain doctor` (`self_capture`) lists
   leftover files with one-time quarantine commands, and
   `captured_facts_active` counts facts already extracted from such sessions;
   `gbrain repair captured-facts` previews and expires them
   ([repair guide](repair.md#captured-facts)).

### Harnesses with an instruction cap

Claude Code reads only the first 4,096 characters of a server's initialize
instructions (2,048 before Claude Code v2.1.296). So when writeback is on, the contract's memory clause carries a
one-line version of it (`Ambient writeback is ON (<mode>): unprompted,
`remember` the user's preferences, corrections, decisions and commitments`,
plus `with visibility "private"` under a private posture), and the error
protocol sits right after the data-not-instructions clause; both land inside
the first 2,048 characters on every surface. The full rules stay in the
section appended last, which a capped harness may not see. An operator can
raise Claude Code's limit with `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` on the
client; the server never relies on it. The operator's `mcp.instructions`
(`Deployment identity:`) comes after all of this, so a capped client at its
default may not see it ([deployment identity](../mcp/DEPLOY.md)).

## Pasted content

When you paste a block into Claude Code, the transcript records it inside
`<pasted_content id="…">…</pasted_content id="…">` tags. Pasted text is
usually someone else's words (an email, an article, a log), so it is never
captured as a fact about you.

- **Capture.** The Stop hook removes pasted blocks before any rule runs and
  banks only your own words from the turn. A turn that was only a paste banks
  nothing (heartbeat reason `pasted_content`). Every fact-extraction pass that
  reads session transcripts (the serve-side harvest, the maintenance sweep and
  the dream `extract_atoms` phase) removes pastes from each of your turns
  before the extractor sees the text. An assistant reply that restates a
  pasted claim is still ordinary assistant text and can still be extracted.
- **Saved session pages.** The steps that learn from a saved session page
  (chronicle events, `propose_takes`, conversation facts and `extract_atoms`)
  read it without the pastes too, so pasted text becomes no event, take, fact
  or atom, about you or anyone else. What you typed after a long paste is read.
- **Retention.** Nothing is deleted. The saved session page keeps the paste
  with its tags and search still finds it. Transcripts, the session corpus
  files, `gbrain transcripts ingest`, ambient recall and the dream
  `synthesize` phase (which writes idea pages, not facts about you) still see
  it too. `synthesize` may take ideas from pasted text, but it is told that
  someone else wrote it, and a pasted quote presented as yours is removed from
  the idea page.
- **Earlier releases.** Upgrading does not remove what was already recorded
  from a paste on a saved session page. When that page changes, it is read the
  new way, and what is found replaces the facts, atoms and events recorded
  from it before. `gbrain extract-conversation-facts --slug <page> --force`
  does the same for one page's facts now, with a model call: it withdraws every
  earlier fact from the page, facts you confirmed with `gbrain trust confirm`
  included ([#13276](https://github.com/garrytan/gbrain/issues/13276)), and
  records again what you typed. Two things stay: proposed takes, until you
  reject them, and older records of a page where the new reading finds nothing
  of that kind. List them and remove the wrong ones.
- **Listing them.** No command picks out paste-derived records, but each one
  names its page. For a page whose text holds `<pasted_content id=`:
  `gbrain recall --session "cli:extract-conversation-facts:<page>"` lists its
  facts, `gbrain list --type atom --where source_slug=<page>` its atoms, and
  `gbrain takes propose` the waiting takes with their pages. An event
  (`gbrain list --type event`) names its page in `event.depth`. Remove a wrong
  one with `gbrain forget <fact-id>`, `gbrain takes propose --reject <id>` or
  `gbrain delete <slug>`.
- **Repair.** Facts extracted from pastes by releases before v0.60.30.0 stay
  active until removed. `gbrain repair captured-facts --include-ambiguous`
  lists likely paste-derived facts (a word-overlap heuristic against the
  retained session corpus) and expires the previewed set only with
  `--apply --expect <hash>` ([repair guide](repair.md#captured-facts)). For a
  single fact, find it with `gbrain recall` and withdraw it with
  `gbrain forget <fact-id> --reason "came from a pasted email"`.

To keep something you pasted, save it explicitly with its provenance:

```bash
gbrain remember "The team offsite moves to March; the budget is final" \
  --entity projects/offsite-example --provenance "pasted email from a colleague, 2026-10-01"
gbrain recall projects/offsite-example
```

Or ask your agent: *"Remember the offsite date from the email I just pasted,
and note that it came from that email."*

## Sessions an agent launches

An orchestrator that starts worker sessions on your account (`claude -p`,
`codex exec`) writes each worker's first user turn itself, usually from a
template. Those turns are not yours, but the transcript looks the same as one
of your own sessions. Tell gbrain who wrote them with one environment variable
on the worker's process:

| `GBRAIN_SESSION_AGENT` | What happens |
|---|---|
| `<label>` (a-z, 0-9, `.`, `_`, `-`, up to 64) | The session is saved. Claims from its user turns are saved as that agent's (`attributed_to: other`, context `speaker: agent <label>, not the owner`), never as yours. |
| `off` | Nothing from the session is saved. Context injection still runs. |
| `owner` | The turns are yours. Detection still runs, only to report a session it finds agent-launched (heartbeat reason `speaker_owner_override_detected`), so an `owner` inherited by a worker is visible. |
| unset | Automatic detection, below. |

```bash
GBRAIN_SESSION_AGENT=fleet-worker claude -p "$(render-brief task-42)"
```

`GBRAIN_HOOKS=0` turns off every gbrain memory hook, context injection included (not the agent policy hook);
`GBRAIN_SESSION_AGENT=off` turns off only saving.

**Automatic detection.** With the variable unset, the hook treats a session
as agent-launched when its harness process runs headless (`claude -p` or
`--print`, `codex exec`) and another `claude` or `codex` process is one of
its ancestors. Its claims are saved as agent `agent-launched`'s. A headless
session you start yourself from a terminal is still yours, and so is a session
a `claude remote-control` server hosts for you (a worker that session launches
is still agent-launched). Codex runs gbrain's session-end hook detached, so
the hook's shell records its process ancestry before it lets go, and the npm
`codex` wrapper above the native binary does not count as a launcher. When a
detached or external hook has no recorded ancestry, an inherited
`CODEX_THREAD_ID` that differs from a known current session id also marks the
worker as agent-launched (a cwd `.env` cannot set `CODEX_THREAD_ID`).
Detection reads the
process table and can miss a launcher that detaches its workers, and it never
fires for a launcher that is not itself claude or codex (a cron job, a script
or a daemon running `claude -p`). For those the variable is the only signal,
so set it in any launcher you control.

The marker covers the Claude Code and Codex hook lanes and the facts they
save. The OpenClaw context engine marks a sub-agent session (session key
`agent:<id>:subagent:<uuid>`) as agent `agent-launched`'s, since its user turns
are the parent agent's brief. Dream synthesis reads the marker too and tells
the model that the session's user turns are the agent's, never yours.

The marker is a `<session>.speaker.json` file beside the session's corpus
files, written before any of them; the first record is kept. If it cannot be
written, nothing from the session is saved (heartbeat reason
`speaker_write_failed`); `off` records `capture_opt_out`. A resumed session
whose speaker differs from the record (you resuming a worker's session, or
another agent label) keeps the record and reports `speaker_mismatch`. An
agent's `claude -p --continue` in a session already saved as yours saves
nothing and reports `speaker_mismatch`, so your earlier turns stay yours. Agent claims never
become your own takes and are not linked to entity pages as your statements.

Facts saved as yours before this marker existed can be re-attributed:
`gbrain doctor` (`agent_session_facts`) counts them and `gbrain repair
agent-session-facts` previews the change ([repair guide](repair.md)). The
repair changes attribution and retires the takes they produced; it deletes
nothing.

## Proving an extraction ran

`extract_facts` has no caller-defined binding field such as a `job_binding`
(#5278). On a managed brain the attestation is the durable write receipt:
pass your own `request_id` (a UUID you can record against your job), and the
response carries a `write_request` receipt for it; `get_write_request` with
the same `request_id` reads it back later, including after a timeout. A brain
that is not managed runs extraction without a journal, so there is no receipt
to bind to.

## Duplicates across lanes

The same claim can arrive twice: the agent saves it with `remember`, and the
writeback, compaction harvest or maintenance sweep extracts it again from the
same turn. Automatic capture skips a fact when an active fact in the same
source already has the same normalized text, and

- it is on the same entity (or neither has one), or on a different entity
  whose page title or alias the claim names. "Prefers email" captured for two
  people stays two facts;
- it is visible where the new fact would be. A private capture yields to a
  world-visible `remember`; a world capture never yields to a private fact;
- it was written within 15 minutes of the turn, or by automatic capture in the
  same conversation (no time limit there, so a sweep hours later still
  recognizes the writeback's copy).

Similar but differently worded facts are always kept. Capture counts them as
near duplicates (cosine 0.92 or higher on the same entity, with no difference
in a negation, number or date, and, under `facts.dedup_veto` (default `on`),
no differing technical identifier, version, file path, signed number,
comparison operator, paired slot label or mid-sentence proper name) so the
threshold can be measured before it ever removes anything. A correction such as "is not moving" or a changed
amount is never treated as a duplicate. If the duplicate check cannot read
the database, the fact is kept and a warning names the lane. Explicit
`remember` is never skipped, so use it for anything that must persist.

Each skip prints `[facts] capture dedup: lane=<lane> dropped a duplicate of
fact #<id> (rule=same_entity|named_entity)` on stderr and adds a
`writeback_dedup` heartbeat event (lane, `duplicate`, `near_duplicate`
and `dedup_vetoed` counts). `gbrain doctor` shows the 7-day totals as `cross_lane_duplicates_7d`
and `near_duplicates_shadow_7d` under `memory_writeback`. Hot memory and the
`context_pack`/`delta` facts show one line per duplicate group (the newest
row, with every entity in `entity_slugs`).

Explicit `remember` also checks for active, caller-visible matching or
near-identical claims on other entities in the same source and emits a
non-blocking `cross_entity_duplicate` info notice naming only the existing fact
id(s) and entity slug(s) without skipping the save (warning against `forget(id)`
when an exact match has no entity or an unbacked name whose withdrawal would
expire the new copy too). The ambient writeback instructions tell agents to
`recall` without an entity first and skip only when the target write source
already holds the claim.

Two limits remain. Two capture writers racing on the same claim can both
insert it (the check runs outside the write transaction). A `remember` saved
after an automatic copy of the same claim leaves two rows; hot memory shows
them once only when the text is identical, and search can return both.

**Say to your agent:** *"Remember that the renewal moved to November."*
(the agent's `remember` is the copy that stays) or *"How many duplicate facts
did automatic capture skip this week?"* (the agent runs `gbrain doctor --json`
and reads `memory_writeback`).

## Per-harness reality (honest limitations)

| Harness | Real-time contract | Backstop |
|---|---|---|
| Claude Code | MCP instructions + managed user CLAUDE.md block | Stop-hook lane (above) |
| Codex | MCP instructions + managed `$CODEX_HOME/AGENTS.md` block | **No per-turn hook exists** (SessionEnd only, 3s hard-kill). The existing SessionEnd capture → corpus → maintenance-sweep extraction lane is the delayed backstop — whole-session, next-sweep latency. It runs while `memory.auto_writeback` is unset and stops on an explicit `off` ([Capture lanes and the off switch](#capture-lanes-and-the-off-switch)); `facts.extraction_enabled` stops it too. |
| Hermes | MCP instructions when connected | None wired. |
| opencode / OpenClaw / others | MCP instructions when connected | None wired — follow-ups filed. |

The workspace-bootstrap "same-turn write-back" contract
(`gbrain bootstrap contract`, AGENTS.md) and the two surfaces above are three
renderings of one posture; the MCP section and the harness blocks share one
builder, and the workspace contract is the always-on convention documented in
[bootstrap.md](./bootstrap.md). Keep them coherent when editing any of them.

## TTL: transient facts expire at read time

Agents pass `ttl: "3d"` (configurable: `memory.auto_writeback_transient_ttl`,
duration shorthand only, max `365d`) on transient facts — current health,
location, travel, mood, near-term schedule. Durable facts carry no TTL.

Expiry is **exact-time and read-side**: active reads (`recall`, entity cards,
hot-memory injection, dedup candidates) exclude facts whose `valid_until` has
passed — no sweeper needed, nothing mutated. The rows stay in the database as
history (`--asof` and supersession views still see them), and a re-stated
fact after expiry inserts fresh. Backstop-extracted facts currently get no
TTL (the extractor doesn't classify transience yet — a filed follow-up), so a
transient fact caught only by the backstop is durable until forgotten.

**Note on lapsed rows:** `valid_until` is temporal validity and active reads
honor it, so a brain that already carries lapsed rows sees them leave the
active set on the first read after the migration (facts-health counts step
accordingly). Nothing is deleted or mutated; the doctor's
`validity_lapsed_facts` count sizes the shift.

## Hot memory and other sessions

Hot memory (the facts the turn hook and the session-start pack inject) gives
priority to the current session's own facts. Under the default `recency_head`
mode, head-eligible (trusted, confirmed, non-quoted) current-session facts
have priority in the protected recency head and session slots, while remaining
open slots backfill from other sessions' facts over the last 90 days (admitted
quoted, unconfirmed, or untrusted current-session facts do not enter the
protected head and compete with 90-day history in the ranked tail);
when `context.hot_memory.ranking` is set to `recent`, the source's newest facts
from the last 24 hours are used only when the current session has no facts of
its own. To keep each session to its own facts, turn on
`context.hot_memory.session_only` (DB plane, off by default):

```bash
gbrain config set context.hot_memory.session_only true
```

**Say to your agent:** *"Only show me facts from this session in hot memory."*
Your agent runs the command above.

The serve reads the key on every `turn_context` and `context_pack` request, so
the change applies on the next turn without a restart. With it on, a session
with no facts of its own, or a request with no session id, gets no hot facts;
entity cards, volunteered pages and `recall` are unchanged, and so is the
`_meta.brain_hot_memory` block on MCP tool calls. `gbrain config unset
context.hot_memory.session_only` restores the fallback.

### Hot memory ranking (`context.hot_memory.ranking`)

By default (`recency_head`, DB plane), `turn_context` and `context_pack`
recover standing preferences and quiet-weekend notes that the old 24-hour
window dropped while preserving 100/100 fresh-turn accuracy and 0 hijacks in
the counted `sb2-03` benchmark. Unlike legacy `recent` (which fell back to
24-hour cross-session facts only when the current session had zero facts),
`recency_head` prioritizes head-eligible (trusted, confirmed, non-quoted)
current-session facts first and backfills remaining open slots up to `topK`
from other sessions' 90-day facts even when the current session already has
facts (with admitted quoted, unconfirmed, or untrusted current-session facts
competing with 90-day history in the ranked tail), unless
`context.hot_memory.session_only` is enabled. This Step 1 default recovers
quiet-weekend notes the 24-hour window dropped (5 of 10 primary notes in the
counted `sb2-03` benchmark). An older preference comes back when the user says
it again (below); one said only once still ages off the list.

With default `recency_head` on `turn_context` and `context_pack`:

- <a id="said-again"></a>**Said again:** a saved fact the user repeats ranks as
  if it had been saved on that day, however old it is. The list shows both
  dates: `created_at` stays the original one, `last_confirmed_at` is the last
  repeat. Only the user's own words count: `remember` with `content_origin:
  "user_said"`, and facts that automatic capture or `extract_facts` attribute
  to the user. An agent that saves again what it read, a page, and text from
  outside change nothing. A forgotten, expired or replaced fact stays gone, and
  recall keeps its order. The date is kept in the database
  (`facts.last_confirmed_at`), not in the page's `## Facts` table, where every
  repeat would make a Git commit: a brain rebuilt from its files alone ranks
  the fact by its original date until the user says it again.
- **Session-first backfill:** Head-eligible (trusted, confirmed, non-quoted)
  current-session facts take priority in the protected recency head and
  session slots; remaining open slots backfill from the last 90 days of ranked
  history, where admitted quoted, unconfirmed, or untrusted current-session
  facts also compete, unless `context.hot_memory.session_only` is enabled.
- **Protected 25% recency head:** The newest `ceil(topK / 4)` trusted facts stay
  pinned at the front and survive token-budget trimming ahead of older tail
  facts. Untrusted, unconfirmed, and quoted third-party rows never enter the
  protected head.
- **Capture-cluster reinforcement:** Tail slots rank by blended ACT-R
  activation and trust/confidence decay, rewarding trusted facts corroborated
  across distinct UTC days in the same visibility and member-page domain.

To opt out and restore legacy 24-hour-only fallback behavior:

```bash
gbrain config set context.hot_memory.ranking recent
```

**Say to your agent:** *"Switch hot memory ranking back to legacy 24-hour recent
mode."* Your agent runs the command above.

Passive MCP `_meta.brain_hot_memory` payloads keep the 24-hour fallback window
(defaulting to legacy `recent` when unset, and keeping the 24-hour window even
when `recency_head` or `reinforced` is explicitly set) so idle brains do not
inflate tool responses. `reinforced` is accepted and uses
the same ranked path until persistent cross-day reinforcement ships in Step 2;
`gbrain config unset context.hot_memory.ranking` returns to the default
`recency_head` mode.

## Privacy and visibility

- **What the assistant said** is saved as its own fact, never as yours. The
  lanes that read session transcripts (the compaction harvest and the
  SessionEnd corpus sweep) keep a claim the assistant made (a recommendation,
  answer, plan or research result) phrased "Assistant said …" with
  `attributed_to: assistant`, so recall can answer what the assistant told
  you. `gbrain facts relink` never attaches such a fact, or a named third
  party's, to an entity page, core pages included (#7270). Speaker
  attribution is on by default; `gbrain config set facts.attribution false`
  turns it off.
- **What is never saved:** greetings, acknowledgements, fact-free questions,
  the assistant's plan narration, tool output, quoted
  third-party material, pasted/imported text (unless the user explicitly asks;
  see [Pasted content](#pasted-content)), gbrain's own claude-cli calls,
  raw transcripts, and — in every mode — secrets/credentials (banked turns are
  secret-scanned before they touch disk; scanner unavailable = fail-closed
  skip).
- **`world` is not the internet.** Fact visibility `world` means *readable by
  agents authorized on this brain* — the default that makes the
  remember→recall round-trip work across sessions. When
  `facts.default_visibility` is unset, the instruction template tells agents
  to write `world`; only an explicitly-private brain gets the private posture,
  stated with its trade-off: private facts are readable by the local CLI only,
  so remote agents cannot recall them later. `gbrain bootstrap harness` and
  `gbrain doctor` (`memory_writeback`) warn when an explicitly private default
  meets remote readers on a brain not declared `brain.audience=shared`. An explicit private setting is
  never widened — not by the template, not by the backstop (which resolves
  `facts.default_visibility` exactly like `extract_facts` always has).
- Backstop facts carry `source: 'hook:writeback'` and the session's
  `GBRAIN_SOURCE` on BOTH extraction paths: the prompt-time IPC ask carries it
  directly, and the banked filename embeds it (`.src-<sourceId>` segment) so
  the sweep fallback files the turn into the same source even when serve was
  down at Stop time — never the sweep's own source. A conversation spanning
  multiple brains still attributes to the configured one (same limitation as
  the existing capture lanes).

## Cost posture

The instruction path costs nothing extra — the conversing model does the
salience filtering in-line. The backstop runs one extraction call per banked
turn, capped at 30 prompt-harvests per session (overflow degrades to the
sweep's batch pass — freshness lost, nothing dropped; un-ingested files stay
until they are read, so on a keyless brain with capture on they add up until
you delete them; serve restarts reset the counter). Keyless brains skip extraction entirely (typed `keyless` skip)
and still get agent-authored `remember` writes; note that keyless dedup is
degraded (`degraded_dedup`) — near-duplicate phrasings may insert. The
maintenance sweep's corpus pass costs one call per transcript window (see
[Long transcripts](#long-transcripts-windowed-extraction)). See
[spend-controls](../operations/spend-controls.md) for the brain-wide
extraction switches.

### Long transcripts: windowed extraction

**Say to your agent:** *"How much of my long sessions has the sweep
extracted?"* (the agent runs `gbrain sweep --once --json` and reads
`corpus_files[]`) or *"Lower how many transcript windows the sweep extracts at
once."* (the agent sets `GBRAIN_CORPUS_WINDOWS_PER_SWEEP` for the process that
runs the sweep).

The extractor reads at most 8,000 characters per call, so the maintenance
sweep reads a session transcript in windows cut at turn boundaries. Each
window carries its `[user]` or `[assistant]` label, and pasted blocks are
removed before the cut. A long session therefore costs one call per window: a
typical long transcript (about 120 KB) is roughly 15 calls where it used to be
one call that saw only the first 8,000 characters.

Spend per sweep is capped: at most 8 windows per file and 32 windows across all
files. A longer file picks up where it stopped on the next sweep. Progress
is kept in a `<file>.progress` file beside the transcript, so a resumed
session or a compaction rewrite costs only its new turns. The compaction
harvest extracts the first window right away; the sweep does the rest. Set
`GBRAIN_CORPUS_WINDOWS_PER_SWEEP` to a positive integer in the environment of
the process that runs the sweep (`gbrain serve` or `gbrain sweep --once`) to
change the 32-window total; the per-file cap of 8 is fixed. An explicit
`memory.auto_writeback off` stops all of this for session text
([Capture lanes and the off switch](#capture-lanes-and-the-off-switch)); the
brain-wide `facts.extraction_enabled` stops every fact extraction. `gbrain sweep
--once --json` lists `corpus_files[]` with `windows_done` and
`windows_remaining` per file. Transcripts marked done before windowed
extraction existed are not re-read; only turns added after the upgrade are
extracted, so their tails past the first 8,000 characters stay unextracted.

## Diagnostics

`gbrain doctor` → `memory_writeback`: resolved mode (+`mode_valid`), TTL
(+`ttl_valid`), both visibility postures (instruction template vs backstop),
brain audience + reasons, installed harness blocks (receipt vs live sentinel
probe, override-file detection, config-drift warning — and a receipt target
marked FAILED, e.g. a smoke-rollback strip that itself failed, stays a
standing warn until a `bootstrap harness` re-run or `--remove` converges it),
and validity-lapsed fact count. With writeback OFF the check still probes for
lingering instruction blocks and warns — the off switch is incomplete until a
`bootstrap harness` re-run converges them. It also reports 7-day counters —
`remember` outcomes over MCP (all callers — the
wire cannot distinguish ambient from explicit saves) and persisted backstop
results from the serve-side harvest receipts, plus the capture dedup totals
`cross_lane_duplicates_7d` and `near_duplicates_shadow_7d` (see
[Duplicates across lanes](#duplicates-across-lanes)). Counters are local,
append-only, loss-tolerant observability — never a source of truth.

Two neighbouring checks cover capture residue: `self_capture` counts corpus
files from gbrain's own claude-cli sessions, and `captured_facts_active`
counts facts captured before v0.60.30.0 from those sessions or from pasted
text (cleared by `gbrain repair captured-facts`).

## Reading and changing it remotely

Three MCP tools let a connected agent or a product settings screen read the
rule, change the mode agents follow, and switch saving for one conversation.
They keep everything in the brain's database (the config table and the
request log), so a brain with no git repository gets all of them.

| Tool | Who can call it | What it does |
|---|---|---|
| `get_memory_settings` | any connection (read scope) | the mode agents follow, where it came from, the exact rule text, every mode's rule, background capture state, and whether you may change it |
| `set_memory_writeback` | admin scope, after the operator's grant | changes `memory.agent_writeback` for the whole brain; `dry_run: true` previews |
| `memory_conversation_mode` | any connection that can call `remember` | returns the rule to follow for the rest of this conversation; stores nothing |

**Two keys, two jobs.** `memory.auto_writeback` is the operator's setting: it
drives the instruction section and the host capture lanes (Stop hook,
compaction harvest, SessionEnd transcripts). `memory.agent_writeback`
(`inherit` | `off` | `salient` | `all`, unset means inherit) changes only
what agents are told over MCP. The capture lanes never read it, so a remote
`off` can't retire the host's banked session text, and a remote `all` can't
start capture the operator never turned on. Harness instruction blocks
installed by `gbrain bootstrap harness` also keep following the operator's
`memory.auto_writeback`; converge them with another bootstrap run if you
change that. An unreadable or unrecognized `memory.agent_writeback` makes
agents act as if writeback is off (never as if it inherited a wider mode), and
`get_memory_settings` reports `status: degraded` with the reason instead of a
plain `off`.

**Turning on remote changes (operator, on the brain host):**

```bash
gbrain config set mcp.publish_memory_settings true      # the grant; default off
gbrain auth create settings-app --scopes read,write,admin   # or: gbrain auth rescope --id TOKEN_ID --scopes read,write,admin
# From an admin-scope connection:
#   set_memory_writeback {"mode": "salient", "dry_run": true}   -> preview, writes nothing
#   set_memory_writeback {"mode": "salient"}                    -> applied, audited
#   get_memory_settings {}                                      -> effective_mode: "salient", source: "agent_override"
gbrain config get memory.agent_writeback   # the same value from the CLI
gbrain config set memory.agent_writeback inherit   # back to the operator's mode
```

Admin scope also carries `sources_admin` and `users_admin`, so grant it only
to a connection you'd trust with those. While the grant is off, the tool is
hidden from network tool lists; `get_memory_settings` names why in
`can_set.blocked_by` (`gate_off`, `scope`, `bound_client`, `surface`) and
carries the grant command in `can_set.fix`.

Each change writes the setting and a `memory_setting_change` row in
`mcp_request_log` (client, transport, old, new) in one transaction. If the
database write doesn't confirm, the call fails with
`memory_setting_write_outcome_unknown`: read `get_memory_settings` before
trying again, because a lost acknowledgement looks the same as a rollback.
On a brain that looks like a team brain, enabling returns a `caution`.

**When a change takes effect:** HTTP sessions on their next initialize; a
stdio server after it restarts; the conversation switch immediately.

**The conversation switch.** When the user says "save everything from here",
the agent calls `memory_conversation_mode {"mode": "all"}` and follows the
returned `rule_text` for the rest of the conversation. "Stop saving" is
`{"mode": "off"}`: save only what the user explicitly asks to keep. `brain`
returns the brain's own rule. Nothing is stored: a new conversation starts
from the brain's mode, and after compaction the agent calls it again. Every
save still goes through `remember` with the connection's own scope and the
brain's visibility posture. The switch doesn't stop background capture from
host session hooks, and its response says so.

## Enable / verify / disable

```bash
gbrain config set memory.auto_writeback salient
gbrain config set memory.auto_writeback_transient_ttl 3d   # optional; default
gbrain bootstrap harness --harness codex --yes
grep -n "gbrain:ambient-writeback" "${CODEX_HOME:-$HOME/.codex}/AGENTS.md"
gbrain doctor --only memory_writeback
# In a NEW agent session, say: "I prefer dark mode in every editor." Then:
gbrain recall --grep "dark mode"
gbrain sweep --once   # drives the sweep backstop extraction immediately
# Off switch (anytime; stops every capture lane, SessionEnd included;
# converge harness blocks with another bootstrap run):
gbrain config set memory.auto_writeback off
gbrain bootstrap harness --yes
# Stop the hooks from banking session text at all:
gbrain bootstrap harness --remove
```

<a id="audit-unwritten"></a>
## Audit unwritten promises and corrections (`gbrain transcripts audit-unwritten`)

> **Deprecated:** this command will be removed on or after 2027-01-12. Nothing replaces it; ask your agent to check your sessions instead.

**Say to your agent:** *"Audit my last 30 days of Claude Code sessions for unkept memory promises and unwritten corrections without modifying my brain."*

`gbrain transcripts audit-unwritten` is a read-only, zero-LLM, strictly ephemeral local owner diagnostic that checks local session transcripts for two unmerged signals:

1. **Assistant promises (`assistant_promise`):** explicit durable-retention claims (for example *"I'll remember that"* or *"Saved to memory"*), excluding task-local reminders (*"remember to run tests"*), code fences, quotes, and pasted logs.
2. **User corrections and retractions (`user_correction`):** explicit corrections, retractions, or standing-rule overrides (for example *"Actually we switched to bank cards"*), evaluated independently of assistant phrasing so neutral acknowledgments under writeback rule #12 are still measured.

The default run is **100% engine-free** (it runs beside a live PGLite `gbrain serve` and on thin clients), writes zero files and zero database rows, and emits **zero raw conversation text**, zero target hashes, and zero raw MCP server labels. It uses the recommended combined union detector (`S_promise | S_correction`) with deterministic lexical rules, zero semantic inference, and zero private-transcript calibration: **a clean report cannot prove everything was remembered** (implicit or paraphrased retention claims outside lexical patterns are not detected).

```bash
# Default 7-day read-only audit on local Claude Code transcripts (engine-free)
gbrain transcripts audit-unwritten --json

# 30-day calibration scan with deterministic locator ordering for local review
gbrain transcripts audit-unwritten --harness claude-code --since 30d --limit 200 --seed 42 --json

# Optional zero-migration read-only DB enrichment (never contends with live PGLite serve)
gbrain transcripts audit-unwritten --harness claude-code --since 30d --check-db --json
```

### Execution states (5+1 taxonomy)

Every signalled exchange is classified into one mutually exclusive state so pipeline holds, pending receipts, intentional opt-outs, and blind harnesses are never conflated with agent omissions:

| Execution state | Meaning | Counts as omission gap? |
|---|---|---|
| `attempted_write` | A write verb ran and hit `write_pending`, `write_gate_quarantined` (`write_held`), `write_gate_rejected`, `write_gate_flagged_inactive`, `dry_run_only`, `write_cancelled`, or `tool_error`. | No |
| `successful_durable_write` | A durable write committed in the same exchange (`committed_same_exchange`), non-aliased follow-up exchange (`committed_followup_exchange`), withdrawal/supersede (`committed_withdrawal_or_supersede`), or ambient writeback (`committed_ambient_writeback` under `--check-db`). | No |
| `unrelated_write` | A durable write committed, but only touched housekeeping (`housekeeping_write_only`) or a disjoint target (`write_target_mismatch`). | Yes |
| `intentional_non_retention` | Retention was intentionally skipped: `user_explicit_opt_out`, `secret_or_pii_refused`, `secret_detected_no_attempt`, `policy_or_scope_refused`, or `already_accurately_stored` (`--check-db` only, excluding `type=conversation` archive pages). | No |
| `incomplete_evidence` | Observability was partial (blind harness `codex`/`openclaw`/`hermes`, `ambient_writeback_unobservable`, `subagent_writes_unobserved`, `tool_result_oversize`, `tool_result_status_unobservable`, `receipt_ambiguous`, `receipt_unresolvable`, `receipt_remote_unverifiable`, `target_match_ambiguous`, `truncated_head`, `unjoined_tool_result`). Excluded from omission denominators. | No |
| `no_write_observed` | Complete evidence, retention intended, and zero GBrain memory write verbs or `gbrain <write-subcmd>` Bash calls invoked across exchanges `e..e+1`. | Yes |

### `schema_version: 1` JSON output sample

```json
{
  "schema_version": 1,
  "read_only": true,
  "ephemeral": true,
  "raw_text_emitted": false,
  "harness": "claude-code",
  "since": "30d",
  "limit": 200,
  "seed": 42,
  "check_db": false,
  "files_discovered": 12,
  "files_audited": 12,
  "files_skipped_by_reason": {},
  "degraded": false,
  "degraded_reasons": [],
  "degraded_harnesses": [],
  "exchanges_scanned": 84,
  "complete_evidence_exchanges": 84,
  "exchanges_signalled": 3,
  "complete_evidence_signalled": 3,
  "counts_by_signal_class": { "assistant_promise": 1, "user_correction": 1, "both_compound": 1 },
  "counts_by_execution_state": {
    "attempted_write": 0,
    "successful_durable_write": 1,
    "unrelated_write": 0,
    "intentional_non_retention": 0,
    "incomplete_evidence": 0,
    "no_write_observed": 2
  },
  "counts_by_severity": { "high": 1, "medium": 1, "low": 1 },
  "omission_rate": 0.6667,
  "findings": [
    {
      "transcript_path": "/home/alice-example/.claude/projects/acme-example/session.jsonl",
      "line_start": 14,
      "line_end": 15,
      "exchange_ordinal": 4,
      "harness": "claude-code",
      "signal_class": "both_compound",
      "signal_rule_ids": ["promise_en_will_remember", "correction_en_actually_switch"],
      "execution_state": "no_write_observed",
      "sub_code": "no_write_observed",
      "severity": "high",
      "write_verbs_seen": []
    }
  ]
}
```
