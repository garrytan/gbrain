# Spend controls

GBrain's embedding-spend gates in one place: every gate, its config key, default,
whether it blocks or just informs, how to widen or disable it, and how the
`spend.posture` switch governs all of them.

The orienting idea: **GBrain itself is rounding error; the spend that matters is
downstream embedding.** These gates exist so a routine sync can't run up
an unexpected embedding bill, while never wedging an unattended cron.

**Keyless mode:** if you run with zero provider keys (`gbrain init --no-embedding`,
the keyless bootstrap posture — see `docs/guides/bootstrap.md` and
`docs/operations/headless-install.md`), nothing here can spend and none of these
gates ever fire. This doc applies once you add a key.

## `spend.posture` — one switch for "cost is not my constraint"

```bash
gbrain config set spend.posture tokenmax   # all cost gates become informational
gbrain config set spend.posture gated      # default — gates enforce
```

| Value | Effect |
|-------|--------|
| `gated` (default) | Every cost gate enforces its limit as documented below. |
| `tokenmax` | Every embedding-spend gate in the table below prints its estimate and **proceeds** — informational only. Spend is still recorded to the ledger; posture removes the *ceiling*, not the *accounting*. (Commands with their own LLM cost caps outside this doc's embedding scope — e.g. `extract-conversation-facts --max-cost-usd`, `dream retriage --max-usd` (an estimate-based soft stop), `facts relink --max-usd` (default $1.00; its free tiers and moved rows spend nothing), the automatic facts drain (`facts.drain_budget_usd` $1.00 per run, `facts.drain_daily_budget_usd` $5.00 per rolling day; [guide](../guides/facts-drain.md)) — don't resolve posture; their per-call flags govern.) |

`spend.posture` is deliberately separate from `search.mode=tokenmax` (which governs
retrieval payload size, not embedding spend). When a gate fires and
`search.mode=tokenmax` but `spend.posture` is unset, the gate prints a one-line hint
pointing at this switch.

**Precedence:** an explicit per-call cap (`--max-usd N`, `--max-cost N`) always wins
over posture. `tokenmax` only governs the default/absent case — it never overrides a
number you typed on the command line.

## Consent and caps for paid commands (agent operator contract v1)

Every command that spends money asks for authorization the
same way ([protocol](../protocol/AGENT_OPERATOR_v1.md#consent-and-preapproval)).
Without a terminal and without authorization, nothing runs: the command exits
3 with a `confirmation_required` payload whose `user_message` the agent relays
to the user, and whose `fix` is the exact command to run once they agree.
`--json` never implies consent.

What authorizes paid work, and the cap it runs under. GBrain adds no cap of its
own to a run the user started:

| Authorization | Cap | `cap_source` |
|---|---|---|
| `--max-usd <n>` / `--max-cost <n>` / `--max-cost-usd <n>` | `<n>`. An amount GBrain can't read (`1,50`, `$1`, `0`) refuses before anything is sent; it is never replaced by a larger one | `user` |
| a configured cap for the command (for example `decide.budget.daily_usd`) | that value | `user` |
| the user's preapproval `consent.preapprove.paid.max_usd_per_run <usd>` (covers runs whose estimate is at or under it; a run with an unknown cost asks) | the preapproved limit | `user` |
| `--yes` alone, or `y` at the prompt | none; the estimate is printed, or that the cost is unknown | — |
| `spend.posture=tokenmax` | none | — |
| an embedding run whose estimate is at or below `sync.cost_gate_min_usd` ([when GBrain asks first](#when-gbrain-asks-first)) | none; the estimate is printed | — |

- **A run without a cap goes to the end.** Stop it with Ctrl-C, or
  `gbrain jobs cancel --group <id>` for queued jobs. An explicit `--max-usd`
  always wins.
- **Three things keep an amount without `--max-usd`:** a held page
  (`gbrain embed --held --yes`) and MCP `run_onboard` with `yes: true` get the
  estimate × 1.5, floor $0.25; `gbrain migrate embeddings --yes` gets the
  printed worst case. Jobs queued with a cap keep it.
- **Unpriced models** (a model gbrain has no per-token rate for, for example
  a newly released one): without a cap the run
  **warns and proceeds** (`BUDGET_TRACKER_NO_PRICING` on stderr). Under a cap the user set (`--max-usd`, a configured cap
  or a preapproval) it **blocks** with `no_pricing` and nothing is spent: the
  refusal's `fix` has `inputs` telling the agent to look up the model's
  per-token rates (for example by web search on the provider's pricing page)
  and register them with `gbrain pricing set` (see
  [Registering a model price](#registering-a-model-price)), then retry the
  same command.

## Queued paid work

Paid commands that queue jobs carry the approval onto the jobs, and the
worker enforces it:

| Producer | Jobs | Basis stored | Budget the worker enforces |
|---|---|---|---|
| `book-mirror` | one `subagent` per chapter | `authorized`, one group | the approved total, shared by the chapters |
| `jobs submit subagent\|embed\|embed-backfill\|embed-catch-up` | one | `authorized` | the approved cap (embedding jobs record it only when you set the cap yourself, and stop at the first refusal; a backfill also keeps its own `embed.backfill_max_usd` cap, and the lower one stops it) |
| jobs of those commands queued before submit-time authorization | as above | `legacy_default`, one group per job | `subagent`: $5 |
| everything else (`agent run`, MCP `submit_agent`/`submit_job`, `doctor --remediate`, autopilot and dream phases, `skillopt`, `import`, `reindex`, `sync`, automatically queued embedding backfills) | various | none (`unrecorded`) | the producer's own budget: client daily budget, cycle budget, embedding caps, write-path embedding as configured, `--max-usd` for remediation |

Each provider attempt reserves its maximum cost against the group in the
durable spend meter and settles its measured usage; an attempt that never
reports usage stays charged. When other jobs' attempts are in flight the job
waits (delayed, no attempt burned, at most 6 times); when settled spend
reaches the cap the job dies with `derived_cap_exhausted` or
`cost_cap_exceeded`, the group amounts and the rerun command. Without
`--max-usd` the approval is stored uncapped: nothing is reserved and spend is
still ledgered. Group controls:
`gbrain jobs list --group <id> --json`, `gbrain jobs cancel --group <id>`.

Spend-authorized jobs need upgraded workers: an older worker cannot claim
them (and stops claiming at the first one in its queue order), so restart
every worker after upgrading. Rolling the binary back leaves those queued rows
unclaimable; cancel them first (`gbrain jobs cancel --group <id>`).

## Turning a paid step off

Each step that pays a model by itself has a switch that isn't a dollar amount:

```bash
gbrain config set maintenance.embed false     # off
gbrain config set maintenance.embed true      # on again
```

| Paid step | Off |
|---|---|
| Embedding by unattended upkeep | `maintenance.embed false` |
| Grading takes in the dream cycle | `cycle.grade_takes.enabled false` |
| Calibration profile in the dream cycle | `cycle.calibration_profile.enabled false` |
| Refreshing pinned questions in the dream cycle (question pages still sync) | `cycle.standing_questions.refresh false` |
| Atom extraction in every source: the cycle, its drains, retries and the auto-drain | `cycle.extract_atoms.enabled false` |
| Concept synthesis | `cycle.synthesize_concepts.enabled false` |
| Sorting new conversations before dream synthesis (one model call each; stored results still count) | `dream.triage.enabled false` |
| Dream synthesis, sorting included | `dream.synthesize.enabled false` |
| System One decisions for MCP clients (the owner's own still run) | `decide.remote false` |
| All System One decisions | `decide.provider none` |
| Proposing takes | `cycle.propose_takes.enabled false` |
| Edge contradictions | `dream.edge_contradictions.mode off` |
| Fact extraction from saved pages | `facts.extraction_enabled false` |
| Events from saved pages | `auto_chronicle false` |
| Open loops from messages | `loops.extraction_enabled false` |
| Fence and content repair by a model | `fences.repair.llm false` |
| Every paid call of one MCP client | [`mcp.paid_calls_off`](#paid-calls-of-one-connection) |

Drift, thin-page enrichment, the conversation-facts backfill, people synthesis,
the nightly quality probe, the takes bootstrap and Exa lookups are off until
you turn them on. A switch reads `true`, `1`, `yes` and `on` as on; anything else you
save is off.

**The old way still works.** A dollar cap saved as `0` keeps its step off. Six
switches keep that 0 in step, so a gbrain version from before the switches
keeps the step off too: turning one off also saves its cap as `0`, turning it
on removes that `0`, and both say so. While the switch is off, the cap can't be
changed or removed. One gap: the `0` of `decide.remote` stops only a
`typesafe:` provider in an older version. With an `llm:` provider or
fallback, `config set` prints what to turn off before you go back.

| Switch | Its cap |
|---|---|
| `maintenance.embed` | `maintenance.embed_daily_usd` |
| `cycle.grade_takes.enabled` | `cycle.grade_takes.budget_usd` |
| `cycle.calibration_profile.enabled` | `cycle.calibration_profile.budget_usd` |
| `cycle.standing_questions.refresh` | `cycle.standing_questions.budget_usd` |
| `cycle.extract_atoms.enabled` | `cycle.extract_atoms.budget_usd` |
| `decide.remote` | `decide.budget.remote_share` |

`dream.triage.enabled`, `cycle.synthesize_concepts.enabled` and
`mcp.paid_calls_off` have no such cap. After going back to a version that
doesn't know them, that work is paid for again. Turning on a switch that isn't
in this table changes no cap: `config set` names a saved `0` that still keeps
the step off, and you remove it yourself.

`dream.synthesize.budget_usd 0` stops synthesis but not the sorting before it.

## Paid calls of one connection

`mcp.paid_calls_off` turns every paid model call off for the MCP clients you
list, by OAuth client id or access token id, or for `all` of them. `all` also
covers the agents on this machine that connect over stdio, such as one set up
with `gbrain setup claude-code`; they have no id of their own. Use `all` too
when clients can register themselves, because a new registration gets a new id:

```bash
gbrain config set mcp.paid_calls_off <id>,<id>
gbrain config set mcp.paid_calls_off all
gbrain config unset mcp.paid_calls_off
```

An id no client has is refused, and the refusal lists the ones that exist.
`gbrain auth rescope --client <id>` with no other flag shows the switch for a listed client.
For a listed client:

- `search` and `query` match words only, and the answer says so
  (`paid_calls_off`). `think` returns the pages it found without a written answer.
- A page it saves is stored and found by its words at once. No fact or event is
  extracted from it, and its embedding is held, also for later sweeps, until you
  approve it with `gbrain embed --held --source <id> --max-usd <usd>`, or until someone who may use
  paid calls saves the page over MCP. Your own edit to the file on disk doesn't end the wait.
  A page that already waited for your yes goes back to waiting for it after that save.
- A fact it saves makes no paid call then; upkeep embeds it later with all other
  facts (a few tokens), and `maintenance.embed false` stops that.
- `synthesize`, agent jobs, sync and import jobs, `run_skillopt` and automatic
  onboarding are refused with `paid_calls_off`. So is `POST /ingest`. A question
  it pins stays inactive until you or another client activates it.
- Work it queued before you listed it is checked again before it pays: its jobs
  and the steps of its `run_onboard` are refused, and a page or `POST /ingest`
  capture still waiting is saved without paid work.
- Models that cost nothing, such as a local server, keep working.

The steps that run over the whole brain are yours, not the client's: the dream
cycle reads a listed client's pages like any other, and
[its own switches](#turning-a-paid-step-off) stop it. A value nobody can read
counts as `all`.

## Your own spending hook

`spend.hook` names one program of yours. GBrain runs it before and after every paid model call, on the command line, in
`gbrain serve`, in background jobs and for guests. Without the setting nothing runs. GBrain controls when the program
is asked and does what it answers; what the program counts, and whether its limit is right, is yours.

```bash
gbrain config set spend.hook '["/full/path/my-hook"]'   # runs it once with a "test" event, and refuses a program that fails
gbrain config unset spend.hook
```

The value is a JSON list: the full path of the program, then its arguments. No shell reads it. It is saved in this
machine's `~/.gbrain/config.json` and can't be set over MCP or from the database. If several machines share a brain,
**each machine that makes paid calls needs its own setting and sees only its own calls.**

The program gets one line of JSON on standard input:

```json
{"v":1,"event":"before","id":"c81f","feature":"propose_takes","kind":"chat","model":"anthropic:claude-sonnet-5-5","input_tokens":2500,"max_output_tokens":2048,"estimate_usd":0.025,"run":{"id":"job:4411","command":null,"job":"autopilot-cycle","source":"default","limit_usd":null},"caller":{"remote":false,"client":null}}
{"v":1,"event":"after","id":"c81f","feature":"propose_takes","kind":"chat","model":"anthropic:claude-sonnet-5-5","input_tokens":2500,"max_output_tokens":2048,"estimate_usd":0.025,"run":{"id":"job:4411","command":null,"job":"autopilot-cycle","source":"default","limit_usd":null},"caller":{"remote":false,"client":null},"outcome":"ok","usage":{"input_tokens":2391,"output_tokens":412,"cache_read_tokens":null,"cache_write_tokens":null},"cost_usd":0.0089,"ms":5120}
```

- To let a call through, print nothing and exit 0. To stop it, print `{"stop":true,"reason":"..."}`.
- Whatever GBrain doesn't know is `null`, never 0. `estimate_usd` and `cost_usd` are list prices (with your
  `pricing.overrides`), not your bill. `limit_usd` is the amount typed as `--max-usd`.
- `kind` is `chat`, `embedding`, `multimodal`, `rerank`, `decide`, `transcription` or `web_search`. `client` is the
  connection's id, as in `mcp.paid_calls_off`.
- The program never gets page text, a question or a prompt, and no API keys in its environment.
- Local models that cost nothing don't ask it.

**After "stop"** the same feature makes no more paid calls in that run (one command, job, cycle or tool call), without
asking again. Calls already sent finish, and their answers are saved.

| Where | What happens |
|---|---|
| A command | It says why, keeps what is done and exits; run it again later |
| Saving a page | Always works; its embedding and facts wait and are tried again after an hour |
| Search | Keyword results, with a notice (`spend_hook`) |
| A background job | Goes back into the queue for an hour, or a day if this attempt had already paid for a call; no attempt is used up |
| The nightly cycle | That phase is skipped, the others run |
| A guest | Reads that the owner's rule stopped it, not your reason |

**If the program fails,** is missing, prints something else or takes longer than 2 seconds, GBrain tries it once more.
If that fails too, it counts as "stop" and the message names the program and how to remove it. An "after" event that
fails is only reported. The [example program](#an-example-program-and-limits-you-had-set), as long as you haven't changed it, is
gentler: GBrain doesn't ask it about a call none of its limits covers, and when it is too slow to answer, a search goes
ahead, isn't counted, and the log says so. `gbrain doctor` (check `spend_hook`) lists what waits because of the hook, and since when.

The built-in limits below work as before, next to the hook, until they are removed.

### The built-in limits end

A release on or after January 12, 2027 removes them. Every limit you set works until then; setting or typing one says when it ends. Limits GBrain sets by itself can end sooner, each with its own notice.

| Today | After the removal |
|---|---|
| A dollar setting, such as `cycle.propose_takes.budget_usd` | Your `spend.hook` program decides. The amounts you had set were copied into the example program. Where an amount is still set and has no copy there, its paid work stops with a message until you add it or unset the setting |
| A saved amount of 0 | Still keeps its step off |
| The limit GBrain applies when you set none | Gone |
| `--max-usd <n>` | The amount goes to your program; without one, the command refuses before it spends anything |
| A guest's daily budget | Your program can limit each guest. 0 still means off |

Limits that aren't dollars, such as tokens, pages or calls a day, stay.

### An example program, and limits you had set

[examples/spend-limits](../../examples/spend-limits/README.md) is one small script with limits per call, run, day,
feature, source and guest. It is unsupported: change it, or write your own.

If you had set dollar limits in GBrain, or a daily budget for a guest, the first command on each machine copies them into
that script's `~/.gbrain/spend-limits.json`, installs the script as `spend.hook` and says once which amounts it copied.

- **Each machine counts for itself, so $10 on three machines can become $30.**
- Your settings and GBrain's own limits stay as they are until [the built-in limits end](#the-built-in-limits-end).
- The copy only adds what is missing: whatever you change in the file stays. A later `gbrain config set` of such a
  setting changes its amount there too, and `unset` removes that entry, on this machine only. Turning a step off and on
  again leaves the entry as it is.
- A program you had already set as `spend.hook` stays, and so does another file at `~/.gbrain/spend-limits.mjs`. The notice
  then only lists the amounts.
- A setting at 0 isn't copied: it turns its step off, which GBrain does itself.
- `cycle.skillopt.per_skill_cap_usd`, `embed.max_usd_per_page`, `derive.max_usd_per_page`,
  `skills.resolver.router_max_usd_per_day` and `decide.budget.remote_share` can't be copied. After the built-in limits end, the paid work they limit stops until you
  unset them.
- A copy of the script you haven't changed is brought up to date by the first command after an upgrade. One you changed
  stays as it is.
- Only calls a limit covers are counted, so a new limit starts at 0. The count is written without waiting for the disk: a
  power cut can lose the last amounts.
- `gbrain config unset spend.hook` removes the script from use, and it isn't installed again for that brain.
- The setting holds full paths. If two machines or containers share one `~/.gbrain` under different paths, the script isn't
  found on one of them and its paid calls stop: give each its own `GBRAIN_HOME`, or unset the hook.

## Off switches (`off` / `unlimited` / `none`)

The USD-limit knobs accept `off`, `unlimited`, or `none` (case-insensitive) to mean
"no limit", so no sentinel value like `100000` is needed.

On the command line, `--max-usd off` is the canonical way to run uncapped.
`brainstorm`, `lsd`, `skillopt`, `onboard` and `eval longmemeval`
parse their cap flag through one parser (`src/core/budget/cap-flag.ts`), so
the rules match everywhere:

| Command | Canonical | Legacy spellings still accepted |
|---|---|---|
| `brainstorm`, `lsd` | `--max-usd N\|off` | `--max-cost N\|off` |
| `skillopt` | `--max-usd N\|off` | `--max-cost-usd N` (`0` = uncapped, deprecated), `--no-max-cost`; with `--all`, `off` lifts the cap of each skill and the ceiling of the whole run (`--brain-wide-max-cost-usd`, default $10) stays |
| `onboard`, `eval longmemeval` | `--max-usd N\|off` | none |

A malformed value, a bare `0` (ambiguous: free or uncapped?) and two cap flags
that disagree are refused before any paid call. `eval longmemeval --max-usd 0`
keeps its meaning, a $0 judge cap. Runtime, call and token bounds stay in
force when the USD cap is off. `brainstorm`, `lsd` and `skillopt` print one
line naming the cap, its source and how to remove it, e.g.
`cap: $5.00 (default; change it with --max-usd <usd>, remove it with --max-usd off)`.

- `0` is **not** "off". On `sync.cost_gate_min_usd`, `0` means "block on any nonzero
  spend" (a real choice). On the backfill caps, `0` falls back to the default — and on
  `embed.backfill_max_usd` specifically, any present-but-invalid value (`0`, a
  negative, garbage text) is treated as a typo'd cap: the $10 default applies and is
  **never dropped**, even for unpriced models (see "Default caps vs unpriced models"
  below). Only the off tokens (`off`/`unlimited`/`none`, case-insensitive) remove
  that ceiling.
- Internally "no limit" is the string `unlimited` in any printed/JSON output and "no
  cap" inside the budget tracker — never a raw `Infinity` (which would serialize to
  `null` in ledger rows).

## When GBrain asks first

`sync.cost_gate_min_usd` is the amount above which GBrain asks before it embeds, $0.50 unless you change it. The question
shows the estimate.

| Setting | What happens |
|---|---|
| a number, such as `2` | Runs estimated at $2 or less start without a question |
| `0` | Each of these runs that costs something asks |
| `off` | None of them asks. "Yes, and don't ask again" at the question saves this |

It covers `gbrain sync`, `gbrain embed --stale` and `features --auto-fix`. `gbrain embed --stale` leaves out pages that
[stopped waiting by themselves](../guides/memory-boundaries.md#holds-that-open), long pages with an old size mark included. A run without a price asks unless the setting is
`off`. After you change the embedding model, the estimate includes everything that has to be embedded again. If a run finds
more text than it first counted, it checks the amount again before it sends anything.

Pages that an earlier GBrain or the conversation archive held for approval open by themselves when all of them together
cost no more than $5, or than this setting if you set it ([which holds open](../guides/memory-boundaries.md#holds-that-open)).

These always ask: `embed --all`, `embed --held`, embedding that goes to a queue (`jobs submit embed`, `embed --background`),
`doctor --remediate`, `onboard --auto`, and anything that deletes or rewrites data.

With nobody there to answer, nothing hangs: `embed`, `jobs submit`, `features` and `doctor --remediate` exit 3 and `onboard --auto` exits 2, with a
message that names the setting. `gbrain sync` saves the pages and leaves the embedding for later.

## The gates

| Gate | Config key | Default | Blocks? | Off switch | tokenmax |
|------|-----------|---------|---------|-----------|----------|
| Sync inline-embed cost gate | `sync.cost_gate_min_usd` | `0.50` | TTY prompt / non-TTY auto-defer | `off` (or `0` = block-on-any); [also used by other embedding runs](#when-gbrain-asks-first) | informational |
| Backfill 24h per-source spend cap | `embed.backfill_max_usd_per_source_24h` | `25` | refuses submission | `off` (`0` → default) | bypassed (still ledgered) |
| Backfill per-job budget | `embed.backfill_max_usd` | `10` | caps the job's tracker | `off` (`0`/garbage → default, fail-closed) | uncapped (still ledgered) |
| Backfill cooldown | `embed.backfill_cooldown_min` | `10` | skips re-submission inside window | — (latency knob, not spend) | **not** bypassed |
| `reindex-code` cost gate | — (preview before re-embed) | — | TTY prompt / non-TTY refuse + exit 3 (`confirmation_required`) | `--max-cost off` | runs uncapped (still ledgered) |
| `reindex --markdown` consent gate | — | — | TTY prompt / non-TTY exit 3; a queued job needs the approval stored at submit | `--dry-run`, `--no-embed` | no cap |
| `migrate embeddings` consent gate | — (plan + estimate before provider migration) | — | TTY y/N prompt / non-TTY refuse + exit 3 (`confirmation_required`) | `--yes` | estimate marked informational, but **still prompts** (guards a destructive schema rebuild, not just spend). A yes is enough: without `--max-cost-usd` it authorizes the printed worst case |
| `onboard --auto` | `--max-usd` (per-call) | — | refuses without `--yes` or `--max-usd` (exit 2); `--yes` runs without a cap; manual-only steps (pack upgrade, takes bootstrap) never run, their commands are printed | `--max-usd off` | runs uncapped (still ledgered) |
| Image-OCR per-run ceiling | `embedding_image_ocr_max_images` / `embedding_image_ocr_max_usd` | `200` images / `$1.00` (estimated) | skips OCR over-cap (import continues; skips counted in `ocr_skipped_budget`, surfaced by doctor `ocr_health`) | `0` disables that cap | **not** bypassed (per-run cap, not a tracker gate) |
| Dream `extract_atoms` phase budget | `cycle.extract_atoms.budget_usd` | `0.30` | caps the phase's budget tracker (one tracker per drain attempt, across all its batches) | `gbrain config set cycle.extract_atoms.enabled false` (`0` = spend nothing) | **not** consulted (phase budget enforces regardless) |
| Atom auto-drain daily cap | `autopilot.auto_drain.max_usd_per_day` | `2.00` | daily cap on drain **attempts** (`floor(max / 0.30)` = 6), not a dollar ledger | `gbrain config set autopilot.auto_drain.enabled false` | **not** consulted |
| `extract_atoms` batch route | `cycle.extract_atoms.route` | `sync` | `batch` sends atom extraction through Anthropic Message Batches at half the per-token price, with answers within a day; holds count against the same phase budget at the batch rate ([batch route](../guides/batch-route.md)) | `sync` | **not** consulted |
| Connector email/meeting atoms | `cycle.extract_atoms.connector_pages` | on (unset) | Gmail/Calendar `email`/`meeting` pages are extracted like other pages, under the auto-drain cap | `false` | **not** consulted |
| Life Chronicle event extraction | `chronicle.job_budget_usd` (per page) / `chronicle.auto_daily_limit` (calls per rolling 24 h) | `0.25` / `200` | caps one extraction call; past the daily limit pending pages wait for a free slot | `gbrain config set auto_chronicle false` | **not** consulted |
| [Fence model repair (Tier 3)](#fence-model-repair-tier-3) | `fences.repair.max_usd_per_page` / `fences.repair.max_usd_per_day` | `0.30` / `1.00` | refuses the call: a page whose estimate is over the per-page cap or over today's remainder in the durable USD ledger (`llm_repair`/`fences`, per UTC day across every process) waits as `budget_exhausted`, and `gbrain repair fences --apply` stops there with exit 1. `--max-usd <n>` lowers a run's cap, never raises it | `gbrain config set fences.repair.llm false` (`0` on a cap = no model spend) | **not** consulted |
| Dream `synthesize` per-run budget | `dream.synthesize.budget_usd` | `5` | defers the transcript and the rest of the run before submission (estimate: prompt size + child output cap, x `max_turns` in agentic mode) | `unlimited` (`0` = submit nothing; sorting still pays one call per new conversation, `dream.triage.enabled false` stops it) | **not** consulted |
| Dream `synthesize` daily submission cap | `dream.synthesize.max_submissions_per_source_per_day` | `0` (off) | skips whole files; a failed count query submits nothing that run | `0` | **not** consulted |
| Dream `BudgetMeter` phases (drift, propose/grade takes, calibration) | `dream.drift.budget`, `cycle.<phase>.budget_usd` | per phase | refuses the next submit past the cap | `unlimited`; [each phase's switch](#turning-a-paid-step-off) turns it off (`0` = spend nothing) | **not** consulted |
| Pinned-question refreshes (`standing_questions` phase, `questions_pin`, `questions_refresh`) | `cycle.standing_questions.budget_usd`, `cycle.standing_questions.max_per_cycle`; an MCP refresh is also capped by `consent.preapprove.paid.max_usd_per_run` | per run | refuses the refresh before any model call (`blocked_reason: budget_exhausted`) | `$1.00`, 5 pins per cycle (`0` = spend nothing) | an MCP-created pin stays inactive until the owner activates it or this preapproval exists |

Dream `BudgetMeter` phases meter a model missing from the pricing table at a
Sonnet-tier fallback rate instead of letting it run uncapped; local model
servers (Ollama, LM Studio, llama-server) count as $0. Set
`dream.budget.allow_unpriced=true` to let unpriced models bypass the meter.

The `extract_atoms` cap is enforced only for models in the pricing maps. A model
the tracker cannot price — e.g. a local Ollama model selected via
`models.dream.extract_atoms` — runs without a cost gate after a one-line stderr
warning (a USD cap cannot be enforced on an unpriced model; local models incur
no API spend).

### Fence model repair (Tier 3)

**Say to your agent:** *"How much did fence repair spend today?"* or *"Stop
paying a model to repair my facts tables."*

The maintenance run's `fence_repair` phase and `gbrain repair fences --apply`
send a malformed facts or takes fence that only a rewrite can realign to the
repair model. Only the fence header and the rows it must realign leave the
machine, never valid rows or the rest of the page. Every other fence repair
is free. The same caps and the same daily ledger govern the rest of the
content-repair lane (#6377): the tail classifier (an unclosed fence whose
trailing lines hold a pipe; the fence region and those lines leave the
machine) and the slug-conflict judgment (`content_repair` phase,
`gbrain repair slug-conflicts`; both pages' frontmatter, headings, first 60
lines and the lines mentioning the other slug leave the machine). The model
chooses among coded answers and writes no text. `models.content_repair`
overrides the slug-conflict model; unset, it follows `models.fence_repair`,
then the content-repair eval's measured list (`anthropic:claude-opus-5-5`,
`openai:gpt-6.1-sol`, `anthropic:claude-sonnet-5-5`, first with a key).

- **Model.** `models.fence_repair` when set (any model, priced or not, always
  runs). Unset, the first model the fence-repair eval measured as accurate
  enough whose provider key the brain has: `openai:gpt-6.1-sol` with an
  OpenAI key, else `anthropic:claude-opus-5-5` with an Anthropic key
  (`anthropic:claude-fable-5-1` also met the bar). With neither key, model repair is off by
  default and those fences wait as `no_measured_model`; choosing a model is
  the user's call.

- **Ledger.** Each call reserves its estimate in the durable daily USD ledger
  before it is sent and settles the measured cost after. Failed and retried
  calls settle against it too, and a call whose usage is unknown is charged
  its reserved maximum. The ledger is per UTC day and shared by every process
  on the brain (the maintenance cycle and the CLI), so concurrent runs never
  exceed the cap together. When the ledger cannot be read, no call is made
  (`ledger_unavailable`).
- **Caps.** `fences.repair.max_usd_per_page` (default $0.30) and
  `fences.repair.max_usd_per_day` (default $1.00), validated at
  `config set`; `0` means no model spend. A call's estimate is its worst
  case: the prompt plus the full output ceiling, which leaves a reasoning
  model 2,048 tokens to think before it writes the table. The per-page
  default covers the worst case of every measured model for the largest
  page in the eval (`anthropic:claude-fable-5-1`, two fences, $0.27); measured
  spend per model repair was about $0.003 (`openai:gpt-6.1-sol`), $0.008
  (`anthropic:claude-opus-5-5`) and $0.02 (`anthropic:claude-fable-5-1`). A page over either cap waits as
  `budget_exhausted`; `gbrain repair fences --apply` stops with exit 1,
  naming the spend, the cap, the reset time (next 00:00 UTC) and the pages
  waiting. Raising a cap is the user's call.
- **`--max-usd <n>`** on `gbrain repair fences` lowers the cap for that run
  below today's remainder and never raises it; `--no-llm` keeps a run to the
  free tiers. `gbrain doctor --remediate --max-usd <n>` passes what is left of
  its allowance to the fences step.
- **Off switches.** `gbrain config set fences.repair.llm false` stops model
  repair everywhere; those fences wait as `llm_disabled` while the free
  tiers keep running. `gbrain config set fences.repair.enabled false` pauses
  the maintenance phase (an explicit `gbrain repair fences --apply` still
  runs).
- **`spend.posture` is not consulted.** `tokenmax` neither lifts these caps
  nor skips the ledger.
- **Unpriced models.** Under the default caps, a repair model gbrain has no
  price for still runs: each call is metered at an estimated ceiling, the
  highest chat rate in the canonical price table, and the run carries a
  notice naming `gbrain pricing set` to make the metering exact. When the user
  set either cap, it is refused with `no_pricing` and the pricing guidance
  instead ([registering a model price](#registering-a-model-price)), and
  nothing is sent.

`gbrain doctor --only fence_integrity` shows both caps and today's spend.

### Sync inline-embed cost gate

Fires only when sync embeds **inline** (federated_v2 off, or `--serial` without
`--no-embed`). Under federated_v2 + parallel, embedding is deferred to capped backfill
jobs and the gate is informational. The estimate prices the **delta** — the files this
sync will actually import (fetched-first, so it sees commits the run is about to pull) —
not the whole tree. A busy brain with a dirty working tree but caught-up commits
estimates `$0`, because an attached-HEAD sync imports only the committed diff by
default. The `--working-tree` / `sync.include_working_tree` opt-in is the one
exception: it imports uncommitted files that the estimator deliberately does not
price (pricing dirty files on every attached repo would bring back the
phantom-cost class the delta estimate exists to kill), so the gate can
underestimate an explicit working-tree run.

Behavior above the floor:
- **TTY:** prompts `[y/N]`.
- **Non-interactive (cron/agent):** **auto-defers** embeds (rows stay stale; exits 0 —
  it never wedges the pipeline). A capped backfill job is submitted only when a
  worker-backed surface exists; otherwise the result reports
  `manual_drain_required` (`reason: no_worker_surface` on PGLite/no-worker setups, or
  `auto_submit_disabled`) with the paste-ready drain command. The backlog drains via
  the jobs worker or `gbrain embed --stale`. Pass `--yes` to embed inline instead.

Output format splits on the explicit `--json` flag: `--json` emits a structured
envelope; otherwise human text. Every gate message carries paste-ready knobs.

`--full` re-embeds the source's stale backlog inline (full sync sweeps it), so a `--full`
estimate is `delta + stale backlog`, labeled as such. A sync never embeds what other
sources wait for; `gbrain embed --stale` does. `--no-embed` embeds nothing and queues no
backfill job, with `--all` too: the result names the command that embeds each source later.

### Estimate labels

- `~N tokens (delta: changed files since last sync)` — the precise estimate.
- `<=N tokens (full-tree ceiling for K source(s): <reasons> …)` — a conservative
  over-count used only when a precise delta can't be computed: a first sync, a chunker
  version drift (forces a full re-chunk), or git being unavailable. Unchanged files
  still skip via `content_hash` at execution, so the ceiling over-states real spend.

### Atom extraction: auto-drain cap and connector pages

**Say to your agent:** *"Extract atoms from my Gmail and Calendar pages too"* or
*"Stop spending on automatic atom extraction."*

When the active schema pack does not run `extract_atoms` in the routine cycle,
autopilot (Postgres brains) submits a bounded `extract-atoms-drain` job per
source with a backlog. Each drain **attempt** runs under one BudgetTracker
capped at `cycle.extract_atoms.budget_usd` ($0.30 by default), shared by all of
its batches. The daily cap `autopilot.auto_drain.max_usd_per_day` ($2.00) is a
count of attempts at that per-attempt estimate (6 a day), so a retried job
uses one slot per attempt. A job refused before any model call (no active
canonical owner on this host, untrusted caller) dead-letters once with
`structural_refusal:` and uses no slot; autopilot also skips a source whose
writer would refuse, and logs why. Checkout-backed and connector sources take
turns for the daily slots. With a model the tracker cannot price (the
extraction chat model or the embedding route), the default dollar limit is not
enforced and the phase warns and runs; only the attempt count bounds the drain.
When you set `cycle.extract_atoms.budget_usd` yourself, an unpriced model
instead stops the run before any model call: the phase reports `warn` with
`details.no_pricing` (model, provider, kind, units, `register_command`), the
stop counts as an expected limit rather than a halt in `extract_health`, and
`gbrain doctor` names the command until you register the price with
`gbrain pricing set` (see [registering a model price](#registering-a-model-price)).

Connector pages are extracted by default. Gmail threads (`email`) and
Calendar events (`meeting`) from a Google or GitHub connector source go
through atom discovery, the backlog count, the routine cycle,
`gbrain dream --drain` and the auto-drain like any other page, under the caps
above. To keep them out:

```bash
gbrain config set cycle.extract_atoms.connector_pages false   # opt out
gbrain config unset cycle.extract_atoms.connector_pages       # back to the default (on)
gbrain config set autopilot.auto_drain.enabled false          # stop all automatic atom drains
```

Every on/off setting takes `true`, `on`, `yes` or `1` for on and `false`, `off`,
`no` or `0` for off; `gbrain config set` refuses any other word. When a paid
setting still holds an `on` that an older release did not act on, it stays off
and `gbrain doctor` names it under `config_switch_words`.

What leaves the machine while it is on: the page text of each extracted email
thread or calendar event (message bodies, subjects, participants as rendered on
the page, up to `cycle.extract_atoms.max_input_chars`) is sent to the
configured `extract_atoms` chat model (`models.dream.extract_atoms`, else
`models.tier.utility`, else the built-in utility-tier default), under the caps above. Atoms already extracted
stay; opting out only stops new extraction. A page longer than that cap is read
once up to the cap: its head atoms are kept, the phase reports it under
`input_truncated` with a stderr line, and the page is not marked complete; it
is skipped (not re-spent) until you raise the cap or the page changes.

To keep a whole source out of atom extraction (a retrieval-only mirror, for
example), turn it off per source. Its pages stay synced, indexed and
searchable; nothing from it, page or transcript, is sent to the model for
atoms; the routine cycle, `gbrain dream --drain` and the auto-drain skip it;
and `gbrain doctor`'s `extract_atoms_backlog` counts its pages apart
(`policy_excluded`) instead of
asking you to drain them:

```bash
gbrain sources set-extract-atoms <id> off --dry-run   # preview; prints the apply command
gbrain sources set-extract-atoms <id> off --expect on # apply
gbrain sources set-extract-atoms <id> on              # include it again
```

Inside an included source, a single page stays out with `extract_atoms: false`
in its frontmatter.

### Conversation facts: repeated failures

When the same section of a whole-page conversation fails on three full
runs, automatic extraction stops spending on that page. There is no timed
probe. The page stays unfinished and keeps its earlier facts. A change to
the input or effective settings can resume extraction. To preview an
operator retry without model calls, see [retry-paused pages](conversation-backfill-outcomes.md#retry-paused-pages).

### Life Chronicle: automatic event extraction

**Say to your agent:** *"How much does automatic event extraction cost?"* or
*"Turn off automatic event extraction."*

`auto_chronicle` is on by default. Each eligible new or changed meeting,
conversation or calendar page gets one chat call that turns it into timeline
events, capped at `chronicle.job_budget_usd` ($0.25) per page. At most
`chronicle.auto_daily_limit` (200) automatic calls run per rolling 24 hours;
retries count, and pages past the limit wait for a free slot. The worst case
is the product, $50 a day at the defaults, for a priced model. With a model the
tracker cannot price, the default cap is not enforced: extraction warns and
runs, bounded only by the call count. When you set `chronicle.job_budget_usd`
yourself, an unpriced model refuses with `no_pricing` until you register its
price with `gbrain pricing set`. `gbrain chronicle-backfill` (history, on
request) is exempt from the daily limit and bounded by its `--limit`;
`--max-usd` adds a hard spend bound that counts retries (an unpriced model then
refuses with `no_pricing`; see the
[chronicle guide](../guides/life-chronicle.md#bound-the-spend-with---max-usd)).

```bash
gbrain config set auto_chronicle false              # opt out
gbrain config set chronicle.auto_daily_limit 50     # fewer automatic calls per day
gbrain config set chronicle.job_budget_usd 0.10     # lower per-page cap
```

`gbrain doctor` (`auto_chronicle`) reports 24 h use of the limit, the largest
writer's share and 7-day spend. Details: [Life Chronicle](../guides/life-chronicle.md).

## Notes & limits

- **Pre-pull window:** the gate fetches before estimating, so it prices what the run
  will pull. If a fetch fails (offline), it estimates against local HEAD and labels the
  result; the bounded residual is priced on the next run.
- **Single-source `gbrain sync`** carries the same gate as `sync --all`.
- **Recovery under parallel:** `--skip-failed` / `--retry-failed` work under parallel
  sync (the failure ledger is per-source and lock-serialized), so recovery never
  requires dropping to `--serial` (which would arm the inline gate).
- **Chat-side accounting completeness:** query-expansion and image-OCR calls record
  on the ambient budget tracker like every other gateway call, including failed
  attempts (recorded pessimistically). This is record-only — these paths never
  pre-reserve, so a cap breach from them surfaces on the next reserving call.
  Practical effect: capped runs (`--max-cost` and friends) count these calls
  toward their ceiling; a run that hits its cap needs a higher cap, not a bug
  report.

## Dream paid-loop breaker (`dream.breaker.max_dead_submissions`)

Dream synthesize and patterns pay a model for each transcript or reflection set
they submit. Without a limit, an input that keeps failing would be paid for
again on every cycle. The breaker stops that: once one dream key has died 3
times within 24 hours, dream refuses to submit it again until you reset it. The refusal shows up
in the cycle summary and the autopilot log with the exact reset command, and
`gbrain doctor` reports it as `dream_paid_loop`.

**Say to your agent:** *"Is dream re-billing the same transcripts?"* or
*"Reset the dream key that keeps failing once you've fixed it."*

```bash
gbrain dream reset-key --list                    # tripped keys, counts, reset commands
gbrain dream reset-key 'dream:synth-v2:...'      # re-enable one key (persists across restarts)
gbrain config set dream.breaker.max_dead_submissions 5   # raise the limit; 0 disables
```

- A submission is one run of a key: the chunks of one transcript in one run count
  once. Only jobs that ended dead count; completed jobs, including a legitimate
  answer that wrote nothing, never do.
- The check happens before synthesis submission. Transcript triage for that run may
  already have happened, so the promise is "no synthesis submission", not "no
  model call at all".
- Patterns digests its reflection set into its key, so the key changes whenever a
  reflection does. Patterns deaths therefore count per source, under
  `dream:patterns:source:<source id>`, whatever reflections each run read. A
  patterns child cancelled at its timeout after paid work counts as a death; one
  cancelled before any work does not. A completed run resets the count, so only
  deaths in a row trip it; reset a tripped source with
  `gbrain dream reset-key 'dream:patterns:source:<source id>'`.
- A transcript that keeps growing gets a new content-hashed key each cycle, so
  synthesize deaths also count per transcript under
  `dream:synth-v2:@file:<source id>:<file>` once they span two content keys; the same
  limit applies. `gbrain dream reset-key --list` prints it, and reset it the same way.
- Not covered: patterns runs outside maintenance carry no key.
- If the count query fails, the breaker is skipped for that run with a warning, the
  same posture as the synthesize daily cap.

## Operator price overrides (`pricing.overrides`)

Under a cost cap you set (`--max-cost`, `--max-usd`, `--max-cost-usd`, or an
explicit cap in config), a model with no shipped pricing row stops the run
with `no_pricing` rather than pretend the call is free. A cap gbrain applied by
default does not: an unpriced model warns and runs, so a newly released model
always works. Proxy routes hit the explicit-cap refusal by design: a LiteLLM
endpoint can front a paid provider, so `litellm:*` models are deliberately
absent from both the pricing tables and the free-local sets.

`brainstorm` / `lsd` and `skillopt` follow the same rule. With no cap flag the
$5 default is a default cap: an unpriced model warns and runs, priced calls
in the same run stay metered, and brainstorm's estimate, mid-run and pre-judge
checks count the unpriced model at Sonnet rates so an oversized run still
stops. With `--max-usd N` a run that would call an unpriced chat, judge or
embedding model is refused before any work (skillopt: before any spend, in the
preflight). The skillopt preflight never invents a rate: an unpriced model
shows `Est. cost: unpriced (...)`. `brainstorm_health` in `gbrain doctor`
names an unpriced brainstorm chat or judge model.

Shipped rates are list rates. DeepSeek bills half its peak rate off-peak;
gbrain's DeepSeek rows are the peak rate so caps bound the worst case, and
estimates that use them say `(DeepSeek at peak rates, an upper bound)`.

Every model a recipe lists is either priced or declared in the recipe's
`unpriced_models`; `bun run check:recipe-pricing` enforces it in CI.

### Registering a model price

The `no_pricing` refusal tells the agent what to do: look up the provider's
current price for the model (for example, search the web for its pricing
page), register it, and retry. The refusal text and its JSON fields
(`model`, `provider`, `kind`, `units`, `lookup`, `register_command`,
`register_scope`, `docs`) carry the exact command:

```bash
# Chat models: USD per 1M input tokens and per 1M output tokens.
gbrain pricing set litellm:gpt-4o --input 2.5 --output 10 \
  --source https://example.com/pricing

# Embedding and reranker models: one USD-per-1M-token rate.
gbrain pricing set litellm:text-embedding-3-large --rate 0.13

gbrain pricing list            # what is registered, with source and date
gbrain pricing unset litellm:gpt-4o
```

- `pricing set` and `pricing unset` change one entry and keep every other
  entry in `pricing.overrides`. (`gbrain config set pricing.overrides '<json>'`
  still works, but it replaces the whole value.)
- Rates must be non-negative finite numbers; anything else is refused and
  nothing is written. An unreadable stored value is left unchanged and the
  command refuses rather than overwrite it.
- `--source` and the registration time are stored beside the rates
  (`source`, `set_at`) for provenance. Cost caps ignore them.
- **$0 is allowed, with a warning.** The operator decides; $0 is right for a
  local or flat-rate route. Every call to that model then counts as free
  against every cost cap.
- **Registration is trusted-local only.** `gbrain pricing` is a CLI-only
  command on the brain host, never an MCP operation, and a thin client
  refuses it. Otherwise a remote agent could register $0 and void the cap.
  An agent connected over MCP that meets `no_pricing` looks the price up and
  asks the brain's operator to run the command the refusal names.

The raw config shape, for reference:

```bash
# Scalar = one USD-per-1M-token rate for input AND output (natural for embeddings):
gbrain config set pricing.overrides '{"litellm:text-embedding-3-large": 0.13}'

# Object form for chat models with distinct input/output rates
# (pricing set also writes source and set_at beside them):
gbrain config set pricing.overrides \
  '{"litellm:gpt-4o": {"input": 2.5, "output": 10}, "litellm:text-embedding-3-large": 0.13}'
```

Semantics:

- Keys are full `provider:model` strings (case-insensitive, exact match). An
  override keyed by a model alias also prices the id the provider serves for it.
- **Provider wildcard (subscription providers only).** `<provider>:*` prices
  every model of a provider whose recipe bills by subscription, today only
  `claude-cli`: `gbrain pricing set 'claude-cli:*' --rate 0`. Precedence is
  exact model entry, then the wildcard, then the shipped tables. This is a
  cap bypass by design: at $0 every claude-cli call counts as free against
  every cap, including models gbrain ships a rate for. It is an operator
  assumption, labelled as such by `gbrain pricing list`, which also names the
  models the wildcard prices. A bare `*` and a wildcard on a per-token API
  provider (`openai:*`) are refused by `pricing set` and ignored if written
  into the config directly.
- Overrides win over shipped tables — you own your bill (negotiated rates,
  markup-charging proxies).
- The `get_usage` chat ledger uses those overrides too. Allow up to one minute
  for a running process to pick up a price change. Existing rows aren't
  repriced, and a call with no price still has no USD estimate.
- Models with neither a table row nor an override stay fail-closed under a cap.
- Invalid entries (negative, non-numeric) are dropped; those models keep the
  fail-closed behavior.
- Consumed by `createBudgetTracker` / `BudgetTracker` construction; both chat
  and embed routes, previews, and consent quotes price through it. The key is
  registered in `KNOWN_CONFIG_KEYS`, and it is loaded automatically by `gbrain
  embed`, `gbrain reindex`, `gbrain reindex-code` (which also accepts the
  canonical `--max-usd` flag alongside `--max-cost` and `--max-cost-usd`),
  `gbrain doctor --remediate`, `facts` backstop extraction, the `embed-backfill` job handler, and every
  conversation-facts entry point (`gbrain extract-conversation-facts`, the
  cycle's `conversation_facts_backfill` phase, transcript facts ingest) — an
  override declared once in config reaches previews, preflight caps, and
  queued/background lanes alike.

### Default caps vs unpriced models (embed backfill)

The `embed-backfill` job's per-job cap defaults to $10 — an IMPLICIT ceiling
nobody chose. When the configured embedding model has no shipped pricing row
and no `pricing.overrides` entry (the `isModelPriceable` contract), enforcing
that implicit cap would fail-close every job for a model that may well be
free or self-hosted. So the handler drops the DEFAULT cap and runs uncapped,
with a stderr warning naming both fixes (register its price with `gbrain pricing set`, or
set `embed.backfill_max_usd` to an explicit number). An EXPLICIT cap is a
different contract: you chose a ceiling, so an unpriced model stays
fail-closed (`no_pricing`) — register the model's rate with `gbrain pricing set`
to proceed. Spend is ledgered by the tracker either way; only the ceiling
changes.

A present-but-unparsable value is a third contract, and it is fail-closed:
when `embed.backfill_max_usd` is SET but not a positive number (`"ten"`, `0`,
a negative), the operator clearly intended a cap, so the $10 default applies
and is NEVER dropped — even for unpriced models — with a stderr warning
naming both fixes (correct the value, or set it to `off` to remove the
ceiling). A typo must not silently degrade to uncapped spend.

### Rolling 24h backfill spend cap (`embed.backfill_max_usd_per_source_24h`)

Automatic Postgres `embed-backfill` submissions enforce `embed.backfill_max_usd_per_source_24h`
(default $25) in real USD across a rolling 24-hour window per source, never by
counting job rows. Admission and worker startup serialize on the same
per-source Postgres advisory transaction lock (`embed-backfill:<sourceId>`), so
competing submissions across idempotency buckets cannot double-spend the final
cent of daily headroom.

- **Distinct exposure buckets.** Structured `spend_capped` outcomes and sync
  summaries keep **settled** 24-hour spend, active/queued **reserved** budget,
  and **unknown-cost** holds from interrupted or legacy-telemetry jobs distinct
  alongside the limit, `next_recheck_at`, whether any job started (`false`),
  and a read-only inspection command (`gbrain jobs list --finished-since … --name embed-backfill --json`).
- **Charge-time rolling window.** Each attempt writes durable spend entries to
  `minion_jobs.progress.spend_attempts` incrementally and in `finally` before
  releasing the per-source lock, so a paid failure followed by a $0 retry keeps
  the paid attempt in the rolling window and a job queued more than 24 hours
  ago but retried and charged today still counts. Unsettled reservations on
  non-terminal rows count across the 24-hour cutoff, and an interrupted worker
  leaves a bounded unknown-cost hold windowed by interruption time.
- **Free models are never capped.** When the configured embedding model costs
  $0 (local inference, or a $0 rate you registered), a daily or per-job cap that
  is already used up neither refuses the submission nor stops the worker.
- **Worker enforcement.** Submit persists `maxCostUsd = min(jobCap, remaining24hHeadroom)`
  on the job row, and the worker rechecks live headroom under the source lock
  before making any provider call. Setting `embed.backfill_max_usd_per_source_24h`
  to `off`, `unlimited`, or `none`, or setting `spend.posture=tokenmax`, lifts
  the daily ceiling while continuing to ledger spend.
- **Raising the cap requires user consent.** When automatic backfill is capped,
  no job starts; an agent inspects usage read-only or waits for `next_recheck_at`
  and asks the user before raising the cap or running a paid manual `gbrain embed --stale`.

### Prompt-cache reservations and ledger parity

`gateway.chat()` derives the effective prompt-cache policy (including top-level
and per-block Anthropic `cacheControl` TTLs) **before** calling
`BudgetTracker.reserve()`, and normalizes SDK usage once without subtracting
cached tokens twice.

- **Cache-write reservation refusal.** Calls requesting a 5-minute cache write
  reserve at the 1.25x cache-write rate and calls requesting a 1-hour cache
  write reserve at the 2x rate (or `1.6x` of an operator `cache_write`
  override), refusing before provider dispatch when cumulative spend plus the
  write reservation would exceed the cap.
- **Ledger parity.** Settled calls price uncached input, cache reads, 5-minute
  and 1-hour cache writes, `inputTokenDetails`-only payloads, long-prompt
  thresholds (evaluated on total prompt including cached tokens), and
  `pricing.overrides` identically across `BudgetTracker`, `ChatCallMeter`, and
  `chat_usage_log`.
- **Unknown usage.** When a provider response omits token counts,
  `BudgetTracker` charges the held reservation ceiling so caps stay real while
  `chat_usage_log` records `cost_usd = NULL` rather than fabricating `$0`.

### Refused chat calls under a cap

Under a dollar cap the SDK's own retries are off, because they also repeat
attempts that may have billed. `gateway.chat()` still sends a request again when
the provider refused it (429, 503 or 529), which bills nothing: as often as
without a cap, by default up to two more times, after the provider's
`retry-after` or else 2 s and then 4 s. The call keeps the one reservation it was
admitted with, and the wait ends with the call's own timeout.

Any other failure (a 500, a 504, a timeout, a lost connection) may have billed
and is not sent again. A model without a known price has no reservation and is
sent once. Automatic event extraction under its page cap makes one request per
daily slot, and a page tried again later takes a slot of its own.

### Multimodal image and OCR embed consent (`--no-images`)

When `GBRAIN_EMBEDDING_MULTIMODAL=true` (or image OCR is enabled) and a paid
image or OCR model is active, plain `gbrain embed --stale` scopes pending
stale images into the same read-only work plan used for estimates, non-TTY
exit-3 consent prompts, and preflight exit-1 `--max-usd` refusals — even when
the text embedding model is a free local provider like Ollama. Local text
providers stay approval-free when no paid image or OCR work is in scope. The
text is embedded first, then the images, inside one time budget
(`GBRAIN_EMBED_TIME_BUDGET_MS`). Pass
`--no-images` to skip the automatic image sweep on `--stale`, or `--images`
to run only the metered image sweep in the foreground.

### How a capped embedding run counts each request

Under any dollar cap (`--max-usd`, `embed.backfill_max_usd`, the
maintenance daily cap, an approved job), every request to the embedding
provider is admitted on its own before it is sent. It holds the most input
the request can bill: one token per UTF-8 byte of its text, capped per input
by the model's input limit. Character counts are not used, because dense text
such as Chinese or Vietnamese bills several times more tokens than its
character count suggests. The hold settles to the tokens the provider
reports. When the provider reports no usage, or the request failed in a way
that may still have billed, the full hold stays charged. A request the SDK
would split into several is sent as separate requests, each admitted on its
own, and the SDK's hidden retries are off; gbrain's own rate-limit retries
admit each attempt again. A run can therefore stop a little before the cap,
with the spend it kept charged shown as estimated in the ledger. Uncapped
runs are unchanged.

## Escape hatches at a glance

```bash
# Never gate this brain on cost:
gbrain config set spend.posture tokenmax

# Widen the sync inline floor to $5:
gbrain config set sync.cost_gate_min_usd 5

# Disable the sync inline floor entirely:
gbrain config set sync.cost_gate_min_usd off

# Lift the backfill 24h spend cap:
gbrain config set embed.backfill_max_usd_per_source_24h off

# Run a brainstorm uncapped non-interactively:
gbrain brainstorm "<question>" --max-usd off        # or: gbrain config set spend.posture tokenmax
```

## CRAG knobs (both default OFF)

`search.crag_think` runs `think` (an LLM call) on weak-graded LOCAL queries —
it is fail-closed for remote callers. `search.crag_escalation` triggers a
high-ceiling retrieval re-run with `expansion=true` (one LLM multi-query call)
per weak-graded query and IS reachable by remote MCP callers once the operator
enables it — attacker-shaped weak queries drive that spend. Both respect
`spend.posture`; leave them off unless you accept per-weak-query LLM cost.
