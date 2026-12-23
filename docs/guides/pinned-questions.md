# Pinned questions

A pinned question is a question gbrain keeps answered. You pin it once; gbrain
answers it from your notes with a citation behind every sentence, checks those
citations on every read, and refreshes the answer when its evidence changes.
A sentence whose evidence was edited, deleted, forgotten, superseded or has
expired is flagged stale the moment you read it, and `context_pack` leaves it
out.

Pinned questions are private to the brain owner. Answers are paid model calls;
reads are free.

## Quick start

```bash
gbrain questions pin "Who leads acme-example engineering now?" --entity companies/acme-example
gbrain questions status default:questions/who-leads-acme-example-engineering-now-1a2b3c4d
gbrain questions refresh default:questions/who-leads-acme-example-engineering-now-1a2b3c4d
gbrain questions list
gbrain questions unpin default:questions/who-leads-acme-example-engineering-now-1a2b3c4d
```

`pin` prints the first answer (it waits up to 30 seconds; `--defer` skips it)
and the question's id. Every subcommand takes `--json`, which returns the
receipt described below. The command exits 1 when the answer is blocked.

The same operations exist over MCP: `questions_pin`, `questions_list`,
`questions_status`, `questions_refresh` and `questions_unpin`. They are on the
full tool surface, the one gbrain's MCP registrations use; a harness narrowed
to `starter` finds them through `request_tools`.

| Tool | Scope | What it does |
|---|---|---|
| `questions_pin` | write | Pins `question` (or re-pins / activates `id`); returns the first answer or `awaiting_refresh` with the next step |
| `questions_list` | read | Every pin with freshness and blocked reason, plus fresh / stale / pending counts |
| `questions_status` | read | One pin: answer sentences with stale flags, watermark, last refresh, next action |
| `questions_refresh` | write | Refreshes now (`full: true` recomputes) |
| `questions_unpin` | write | Stops refreshes and archives the page |

## Ids and scope

An id is source-qualified: `<source>:questions/<slug>`. The slug comes from
the question and its scope, so pinning the same question with the same scope
again returns the existing pin (`created: false`) and spends nothing.

The scope says where evidence comes from. Over MCP it is an object:

```json
{ "question": "Where does acme-example build widgets?", "scope": { "source": "default", "entity": "companies/acme-example" } }
```

| Field | CLI flag | Meaning |
|---|---|---|
| `source` | `--source <id>` | The source the pin lives in and reads evidence from; default: the current source |
| `slug_prefix` | `--prefix <p>` | Only pages under this prefix, for example `projects/` |
| `entity` | `--entity <slug>` | The entity page the question is about; `context_pack` for that entity carries the answer |

The same question in two sources is two pins with two ids.

### Questions about a period

gbrain doesn't read dates out of the question. Say the period when you pin it:

```bash
gbrain questions pin "What did we ship?" --since 30d
gbrain questions pin "What did we ship in March?" --since 2026-03-01 --until 2026-03-31
```

Only pages dated inside the period are evidence, and facts from those pages.
A fact without a page counts from the day it became true, or was saved. `30d`,
`2w` or `1y` is kept as written and counted back from now, so "the last month"
keeps moving. Over MCP, `questions_pin` takes the same `since` and `until`.

To set or change the period of an existing pin, pass it with the id. `none`
clears it. This refreshes the answer, which is a paid model call; `--defer`
leaves it to the next cycle.

```bash
gbrain questions pin --id <id> --since 30d
```

## What a receipt says

Every pin, list, status and refresh returns the same fields:

| Field | Meaning |
|---|---|
| `freshness` | `fresh`, `stale` (at least one sentence's evidence changed), `awaiting_refresh` (no answer yet), `refreshing` (a refresh holds the lease), `archived` |
| `answer` | Sentences with `stale` and `reasons`, and `origin` (`model` or `owner`) |
| `evidence_watermark` | The page-generation clock and newest fact id the answer was built from |
| `new_evidence_since_watermark` | Pages or facts in scope changed after the answer; the next cycle refreshes it |
| `last_refresh_at` | The last successful refresh |
| `blocked_reason` | Why the answer cannot be refreshed right now (below), or null |
| `fix` | The step that fixes it: `argv`, `mcp`, `consent`, `actor`, `why` and a read-only `verify` |
| `verify` | `gbrain questions status <id> --json` / `questions_status {id}` |

| `blocked_reason` | Meaning | Next action |
|---|---|---|
| `awaiting_consent` | The pin was made over MCP (or imported from `dream.auto_think`) and is not active | The owner runs `gbrain questions pin --id <id>` |
| `no_model_key` | No chat-model key is configured | The user adds a chat provider key (`PARTICLE_API_KEY` covers full refreshes; Anthropic or OpenAI covers incremental refreshes too; `gbrain providers list` shows how) |
| `budget_exhausted` | This run's refresh budget is spent | Raise `cycle.standing_questions.budget_usd`, or wait for the next run |
| `answer_too_long` | The answer did not fit the refresh output cap, so the last refresh failed (a full refresh fails the same way); scheduled refreshes skip the pin until the cap is raised | The owner raises `cycle.standing_questions.max_output_tokens`, or narrows the question |
| `refresh_failed` | The last refresh failed; the previous answer is kept with its stale flags | `questions_refresh {id, full: true}` |
| `no_worker` | Nothing runs scheduled refreshes (no `standing_questions` phase in two days, no autopilot) | `questions_refresh {id}`; recurring refreshes need autopilot, which a pin never installs |

A stale or blocked answer also adds a `pinned_answer_stale` notice to the
response.

## Freshness

Staleness is computed when you read, not when something writes. Each answer
sentence records what it cites, which is a paragraph of a page, a fact, a timeline
entry or a take. On every read gbrain checks those against the current brain.
A sentence is stale when its evidence:

- was edited, renamed away or made private, so the cited paragraph is no longer
  in the page, or the page's frontmatter, type or slug changed. An edit to
  another paragraph of the same page leaves the sentence fresh. Answers
  written before paragraph citations cite the whole page, so any edit to it
  stales them until the next refresh;
- was soft-deleted or hard-deleted, or its source was archived;
- was forgotten, superseded, or expired because its `valid_until` passed;
- is a fact whose source page the content-quality gate has since quarantined;
- is a take that was deactivated or changed, or a timeline entry that was removed;
- is dated outside the question's period (`outside_period`), because the period
  was changed or a period such as `30d` moved on;
- can't be found or verified (a sentence with no citation is always stale);
- is contradicted (`contradicted`): its evidence is unchanged, but a page in
  the pin's scope changed after the answer, or a fact newer than it, states
  another value for something the sentence states. See below.

### Contradicted sentences

A sentence about an entity reads stale with reason `contradicted` when newer
evidence gives another value for the same attribute. "Acme example builds
widgets in Lisbon" is contradicted by a later note saying "Acme example
builds widgets in Porto", or by a newer fact with the same typed slot
(`dimension`) or typed claim (metric, unit, period) and another value. The
check is deterministic and makes no model call. An attribute is the words in
front of a capitalized or numeric value in a sentence that names the entity.
A newer note that repeats the cited value, or says something unrelated, flags
nothing. Notes about other entities never count.

The sentence carries `conflicts[]`, up to three, each with `kind`
(`paragraph` or `fact`), `page_slug`, `paragraph_id`, `anchor`
(`<page>#<paragraph id>`), `fact_id`, `event_ts`, `entity`,
`attribute`, `value` and `quote`. The receipt counts these sentences in
`sentences.contradicted` (they are counted in `sentences.stale` too). A
contradicted answer refreshes in full rather than by editing. To see every
value the brain holds for an entity, use `gbrain conflicts <slug>`
([entity views](entity-views.md)).

`context_pack` returns only the fresh sentences of pinned answers for the
entities you asked about, in an optional `pinned_questions` field, and counts
the left-out sentences in an optional `withheld` field (with the refresh
command). Both fields are outside `text` and the token budget:
`pinned_questions[]` is `{ id, question, answer[], freshness }` and `withheld`
is `{ stale_sentences, question_ids[], refresh_command }`. Owner-capable
callers get them: the local CLI, or a connection that reads private pages and
is not slug-fenced. Every other caller gets neither.

Refreshing re-retrieves evidence from the current brain and edits the
previous answer. After a deletion, a withdrawal, a conflicting correction, or
for a question about the latest or current state, it recomputes the answer
from scratch. A refresh publishes only if nothing it cited changed while it
ran; otherwise the previous answer stays, still flagged, and the next refresh
tries again. A model reply with no parseable answer is retried once with a
JSON-only reminder (both calls count toward spend); if that also fails, the
refresh fails with `refresh_failed:model_output_not_json`. A reply cut off at
the output cap is not retried: the refresh fails with
`refresh_failed:answer_too_long:<cap>`, and the cycle does not try that pin
again until `cycle.standing_questions.max_output_tokens` is raised. A failed
refresh never removes the previous answer.

Question pages, synthesis pages, pages that copy a published answer, and
quarantined pages (with the facts extracted from them) are never used as
evidence.

## Your own notes

Each pin has a page, `questions/<slug>`, holding the question. Write your own
claims on it, below the heading. Every sentence you write there is part of the
answer as your claim (`origin: owner`). When you edit the page, your claims
read stale until the next refresh picks up the new text. The generated answer
is never stored in the page or its file; read it with `gbrain questions
status`.

## Who can see pinned questions

Pinned questions are owner-private:

- The question page is private, and it never appears in search, query,
  recall or think results, for anyone.
- Answers are never written to pages, chunks, page history, exports or git.
- The `questions_*` tools and the `context_pack` fields answer only the local
  CLI and MCP connections that can read private pages (the operator set
  `search.remote_private_pages=visible`) and are not slug-fenced. Any other
  connection gets `question_owner_only` with the command the owner runs
  instead, and `context_pack` shows it nothing.
- Where private pages stay hidden from MCP, one more connection can read
  pins: a credential bound to the brain owner
  (`gbrain access owner set <member>`, then `gbrain auth rescope --token
  <name> --member <member>`) can call `questions_list` and
  `questions_status` over MCP. It must not be slug-fenced or a delegated
  agent run, and it must speak for itself (no audience of other people). It
  sees only pins whose question page it can read under its source grant and
  [reader rules](access-designations.md), and the answer leaves out every
  sentence whose evidence has gone stale or that it cannot read
  (`sentences.stale` and `sentences.withheld` count them). A fact whose page
  is in the trash counts as unreadable. Every answer sentence is withheld
  when the credential reads only some take holders (any `takes_holders`
  grant short of every holder), or when the pin's scope (its source, under
  its slug prefix if it has one) holds a page, fact or timeline row the
  credential cannot read. The refresh writes the answer from the whole
  scope, takes included, and a citation doesn't prove which input a
  sentence came from. To read answers over MCP, pin under a slug prefix
  the credential reads in full. Pinning, refreshing and
  unpinning stay on the brain host for this credential, and its
  `context_pack` shows no pinned answers.

## Paid refresh and consent

A pin made on the CLI is active: it answers now and refreshes when its
evidence changes. A pin made over MCP is created inactive and spends nothing
until the owner activates it with `gbrain questions pin --id <id>`, unless the
owner has set a paid preapproval (`gbrain config set
consent.preapprove.paid.max_usd_per_run <usd>`), which also caps each MCP
refresh. Pinning never installs a scheduler.

Scheduled refreshes run in the `standing_questions` cycle phase (part of
`gbrain dream` and autopilot). Settings:

| Key | Default | Meaning |
|---|---|---|
| `cycle.standing_questions.budget_usd` | `1.00` | Spend cap per run (`0` spends nothing) |
| `cycle.standing_questions.max_per_cycle` | `5` | Refreshes per run |
| `cycle.standing_questions.cooldown_days` | `1` | Minimum days between scheduled refreshes of one pin |
| `cycle.standing_questions.max_output_tokens` | `8192` | Output cap of one refresh call (also reserved up front by the budget meter, fitting ~5 Opus 5.5 refreshes or ~95 `particle:particle-1` full refreshes per $1.00 run; raise `consent.preapprove.paid.max_usd_per_run` if below the reserved estimate or lower this cap); an answer longer than this fails `answer_too_long` |
| `cycle.standing_questions.allow_unpriced` | `false` | Let a model with no known price run uncapped |
| `cycle.standing_questions.enabled` | `true` | `false` stops the phase |
| `models.standing_questions` | `particle:particle-1` on full refreshes when `PARTICLE_API_KEY` is set, else deep tier | The answer model (explicit config, per-pin model, `models.tier.deep`, `models.default`, `GBRAIN_MODEL`, and a servable `chat_model` pin in `~/.gbrain/config.json` when no Anthropic or OpenAI key is set always win; incremental refreshes stay on the deep tier) |

A draft-only pin (`publish_mode: draft`) is refreshed but not served by
`context_pack`; `gbrain questions pin --id <id> --publish` publishes it.

## Coming from dream.auto_think

The `dream.auto_think` settings became pins when this brain upgraded. Each
saved question is a pin in the `default` source. Every migrated pin starts
inactive, whatever `dream.auto_think.enabled` said, because auto_think never
ran in the dream cycle and the upgrade starts no paid refresh. Turn one on
with `gbrain questions pin --id <id>` (`gbrain questions list` shows the ids);
from then on the dream cycle refreshes it under the migrated budget.

| Old key | Now |
|---|---|
| `dream.auto_think.questions` | One inactive pin per question (`origin: auto_think`) |
| `dream.auto_think.enabled` | Recorded as the pin's `inactive_reason`: `migrated_disabled` when it was off, `migrated_enabled` when it was on |
| `dream.auto_think.budget` | `cycle.standing_questions.budget_usd`; a zero budget is recorded as `migrated_zero_budget` |
| `dream.auto_think.auto_commit=false` | The pins are draft-only |
| `dream.auto_think.cooldown_days` | Each pin's cooldown |
| `dream.auto_think.max_per_cycle` | `cycle.standing_questions.max_per_cycle` |
| `models.auto_think` / `dream.auto_think.model` | Each pin's model |

The upgrade made no model call. `gbrain config get` or `set` on an old key
prints its replacement, and `gbrain dream --phase auto_think` points to
`gbrain questions list`.
