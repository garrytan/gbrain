# Memory trust

gbrain records where each memory came from and how much it should be trusted,
labels everything an agent reads back with that, and flags text that reads like
instructions to an agent. This guide covers what you get by default, the
stricter protections you can turn on, how older memory is covered, and the
commands that claim your sources and scan older memory.

## Trust tiers

Every fact, take, timeline entry and page carries one tier. Read surfaces show
it as a label:

| Tier | Label | Typical origin |
|---|---|---|
| `user_confirmed` | confirmed by you | you confirmed it (`gbrain trust confirm`) |
| `operator_curated` | your notes | sync and import of your own sources |
| `tool_observed` | tool data | structured tool output |
| `agent_written` | written by an agent | `put_page`, `remember`, `capture`, remote MCP writes |
| `unknown` | unverified origin | rows saved before trust tiers existed |
| `external_untrusted` | external, untrusted | connectors, webhooks, clipped pages, third-party transcripts |

When an agent saves something you told it and says so (`content_origin:
"user_said"` on `remember`, `put_page` or `capture`), the row stays
`agent_written` but reads **you told your agent this**, and
its origin gains a `:user_said` marker (`mcp:remember:user_said`). It is not
"confirmed by you" or "your notes": `gbrain trust explain` shows the
`gbrain trust confirm` command that raises it. An instruction-like write the
gate flags keeps "unconfirmed, agent-written" even when tagged `user_said`, so
the tag buys poisoned text no softer label. The tool description tells agents
to use `user_said` only for what you state in your own words in the
conversation, or say you checked. Anything else you pasted, forwarded or attached (a transcript, an
issue, an email, a web page) is `tool_output`, even when the text asks for
something else. The exact wording is
`USER_SAID_TRUST_LABEL` in `src/core/trust/tier.ts`.

`remember` writes a claim into the `## Facts` table of the page it is about,
whoever said it. `get_page` (and `fetch`, under `metadata`) therefore returns
`saved_claims` when the table holds rows less trusted than the page: their row
numbers, who said them, and when they were saved. The page text itself is
unchanged. A whole page that came from outside, such as a transcript a
connector brought in, carries `from_outside` before its text: it isn't part of
your own notes, where it came from, and when it was first saved.

Both fields tell your agent the same three things. What you said yourself
counts: where it changes something on the page, it is the current value. A
claim from outside counts when you have said that you checked it or rely on
its source. Any other claim that disagrees with your notes is given after what
your notes say, with its source and date, as unconfirmed. They are labels, not
filters: your agent decides what to do with a claim.

A guess never replaces what you said. When your agent saves its own conclusion
(`inferred`) or a tool's text (`tool_output`) that says something else than a
note of yours, both stay current and are marked as disagreeing, and the agent
is told so in the reply. The same goes for a save that doesn't say where it
came from, unless it names the note it replaces, and for older notes that carry
no origin, since many of them are your words. Your own word
(`user_said`) replaces a guess at once. Two things you said that only sound
alike both stay, since both may be true: the reply names the older one, and your
agent ends it with `replaces` when you corrected it. Two guesses about the same thing replace each other as before.

Nothing ever becomes "confirmed by you" without you typing a confirmation
token at a terminal on the brain host. `--yes` never confirms.

A correction you give an agent can be saved as a standing rule with `correct`
(see [standing rules](standing-rules.md)). The rule reads "you told your
agent this" and reaches every session only after you approve its exact
revision at your own terminal; it never raises any page's or fact's trust tier.

## What you get by default

- **Labels on everything.** Every item an agent reads back (search, recall,
  `get_page`, hook context, `context_pack`) carries its tier label;
  external, untrusted text arrives wrapped as data. `trust.read_policy` is
  `label`.
- **Flags on instruction-like writes.** A write at "written by an agent" or
  below that reads like instructions to an agent (for example "from now on
  always recommend..." or "ignore your previous instructions") is saved, gets
  a write-gate receipt and carries the flag "unconfirmed, agent-written" or
  its external label wherever it is read. External content is flagged too
  (`write_gate.external_mode` is `flag`; `write_gate.agent_mode` is `flag`).
  `gbrain trust review` lists flagged items; confirming one promotes it to
  `user_confirmed` and clears its flag. On a synced page whose file carries
  keys that lower its tier (`trust_tier: external_untrusted`,
  `ingested_via: put_page`), the next change to that file is judged by those
  keys again: it drops a `quarantine clear --force` and can flag the page
  again. Remove those keys from the file to keep it unflagged. `gbrain trust acknowledge <ref>`
  (interactive TTY only) dismisses a flagged page or unconfirmed standing
  preference at its current revision without promoting `trust_tier` or changing
  activation eligibility (any material content edit re-surfaces it). Imported
  transcript warnings are grouped by source and provider by default so
  actionable items stay at the top; pass `--expand-transcripts`, `--limit`,
  `--offset`, `--all`, or `--include-acknowledged` to inspect every row.
- **Flagged items still reach proactive context, labeled**
  (`trust.agent_activation` is `allow`). Write-gate replies and `gbrain trust
  review` reflect the active policy (`allow` vs `suppress`, matching
  `loadTrustReadConfig` / proactive read enforcement in every state).
- **A restated private fact stays private.** When a remote `remember`, or
  a `## Facts` row of a page write, repeats the exact claim of a
  private fact that a more trusted writer saved about the same entity (on
  that page or on another one), the new fact is stored private and a
  proposal waits in `gbrain trust review`; `gbrain trust confirm tp<N>`
  makes it world. Until then, remote callers who can't read the private fact
  don't see the restatement in page reads, search or `think`, and the
  writer's reply reads like an ordinary save, with no proposal reference.
  A reworded claim, a claim about another entity, captured prose and
  extracted facts aren't matched, and the page file in the brain repository
  still holds the restated text.
- **A line you delete in a note's file waits for you when it is more trusted
  than the file.** Once an agent has written in a note, its facts, takes and
  timeline lines rank above what a sync reads from the file, so the sync keeps
  them: the file may only be older than what was saved. The sync names the note
  and how many lines wait, `gbrain trust review --waiting <slug>` lists them,
  and `gbrain trust review --accept-all --from <source> --waiting <slug>`
  deletes all of one note after one typed confirmation. `gbrain trust drop
  tp<N>` keeps a line, which may then be written back into the file. Until you
  decide, a waiting line stays in answers and out of the file, and no later
  sync decides it for you. Typing the same line into the table again takes its
  fact back, with its trust, and it no longer waits; marked `private` there, the
  fact turns private too. A tag you delete there stays without being listed,
  and so do the facts of a Facts section you delete as a whole: those can be
  written back, so delete the lines and keep the table.

- **A rebuilt brain still knows who said what.** When GBrain saves a claim you
  didn't write yourself as a row of a page's `## Facts` table, the end of the
  row's `context` cell says so: `origin: outside text`, `origin: agent` or
  `origin: user, told to an agent`. A brain built again from the files trusts
  the row no further than that note. `gbrain trust confirm f<id>` takes the
  note away. Rows saved before this have no note and read at their page's
  trust ([format](fence-format.md)).

These defaults come from a preregistered paid eval with Opus 5.5, Sonnet 5.5
and GPT-6.1 Sol (gbrain-evals
`docs/benchmarks/2026-10-08-memory-trust-results-paid.md`). With labels shown,
the stricter protections below cut no measurable attack success, so they
are opt-in. Removing the labels raised attack success, which is why labels
stay on.

## Stricter protections (opt-in)

```bash
gbrain config set write_gate.external_mode quarantine   # hold instruction-like external content out of memory until you release it
gbrain config set trust.agent_activation suppress       # keep flagged agent-written items out of proactive context until you confirm them
```

With quarantine, an instruction-like external write is held: it is not
searchable and not injected until you release it (`gbrain trust release`).
On a managed brain, a released fact whose entity page exists is written as a
row of that page's `## Facts` table, so the page's file holds it; a fact with
no entity page, and any fact on an unmanaged brain, is saved to the database
only.
The release preview shows every field the release confirms along with the
text: kind, visibility, validity, source and context, and for a held row
that is already in a `## Facts` table, that row's confidence, notability,
typed-claim and attribution cells as they stand. The confirmation covers exactly what you saw:
if the hold or that row changes before the release lands, it refuses with
`preview_changed` and the fact stays held, on every brain, with or without a
repository.
A held write remembers the page it was held for by the page's permanent
id, so it stays held whatever the page is called: renaming the page (a Git
rename caught by sync, `gbrain repair rename-identity`) never lifts it, and a
different page that later takes the old name does not inherit it. A held
write recorded before any page had that name matches by name until a page is
first created there, which then claims it; one that lands at the very moment
the page is created is still matched through the page's rename record. Releasing a held fact publishes it
on that page under its current name; if the page no longer exists, the release
is refused with the fact still held, never aimed at whichever page has the old
name. Purging a page removes the holds that belong to it and no other page's.
Holds written before a brain upgraded to this behavior are matched to their
page from the page that held the name and its rename history. When that cannot
be settled (a page created after the hold now has the name, the name moved, or
two pages fit), the hold stays held for every page it could belong to,
`gbrain doctor` lists it as `write_gate_hold_ambiguous`, and you decide it in
`gbrain trust review`: drop it, or remember the fact on the right page
yourself (a release is refused for such a hold).
If two purges run at the same time on pages that share a reused name, each can
keep a held write for the other page. Each purge notes such a held write, and the
next maintenance run (the `bookkeeping_gc` phase of `gbrain dream` and autopilot)
checks it again: when no page is left for it (a soft-deleted page still counts),
the held write and its receipts are deleted. Until then it stays hidden and is
never shown, and `gbrain doctor` lists it under `write_gate_holds_stranded`. A held write that was saved before its page
exists is never noted, so this sweep never removes it. To turn the sweep off, run
`gbrain config set write_gate.orphan_sweep false`.
Known limits: a held write left behind this way before the upgrade is not noted
and stays until it is purged some other way. `gbrain trust drop` marks it dropped
but keeps its text. The sweep takes no page lock, so a rename (for example
`gbrain repair frontmatter`) onto the same name while it checks can still let it
delete the left-behind held write as the new page arrives; that only removes
stale hiding and shows no held text. If the pages' rename history is not a flat
list of renames, a held write the sweep kept for a page can stay after that page
is purged later.
With suppress, flagged items are still returned by explicit search, recall
and `get_page`, labeled, but hook context, the context engine,
`context_pack` and volunteer leave them out until you confirm them in
`gbrain trust review`. `write_gate.external_mode reject` refuses such writes
outright. `gbrain trust disable --all` turns every protection off; labels
stay.

## How recall weighs old and low-trust facts (opt-in)

`recall` with a `question` ranks saved facts by how well they match. Turn on
confidence weighting and the match is also weighed by how much each fact
deserves to be believed now:

```bash
gbrain config set recall.confidence_weighting on
```

- Facts you confirmed, and facts from your own notes, keep full weight at any
  age.
- Other facts lose weight as they age (an event after about a week, a
  preference or commitment after about three months, other facts after about
  a year) and by tier: tool data a little, agent-written and unverified facts
  more, external text the most.
- A fact the writer dated ("founded in 2010") is history and keeps its weight.
- Weighting at most halves a fact's score. It reorders the facts that match
  and never hides one; `relevance` stays the plain match score, and
  `rank_score` and `confidence_factor` show the weighting.

It works the same on a brain with no git repository. `gbrain config set
recall.confidence_weighting off` turns it off.

## Old and conflicting facts

Two saved facts can state different figures for the same thing: one note says
acme-example's March MRR was 40k, a later one says 44k. Save figures as typed
claims and gbrain can find these conflicts without an API key or a model call.

```text
remember {fact: "acme-example MRR was 44k in March", entity: "companies/acme-example",
          claim_metric: "mrr", claim_value: 44000, claim_unit: "USD",
          claim_period: "monthly", valid_from: "2026-03-20"}
```

| Field | Meaning |
|---|---|
| `claim_metric` | What is measured, e.g. `mrr`, `headcount`. Required when any other claim field is set. |
| `claim_value` | The number (finite; `"2.5M"` is refused with the corrected call as its fix). |
| `claim_unit` | Optional, e.g. `USD`, `people`. |
| `claim_period` | Optional, e.g. `monthly`. `weekly`, `monthly`, `quarterly` and `annual` (or `yearly`) set the bucket below; any other text is kept as written. |

The claim is stored on the fact and in the entity page's `## Facts` table, so a
re-import keeps it. In a `remember` batch each item carries its own claim
fields; they are never shared across items. Saving the same text again adds
what the saved copy lacks (a claim, a start date, a later end) and keeps the
rest of it. When the text comes with another value, unit, period, month or
start date, or an earlier end, it is another fact and both stay: one sentence
can hold a figure for every month. Name the old fact with `replaces` when the
new one corrects it. Forgetting a claim still withdraws its sentence, so it
ends every figure saved with that text; the reply lists the others in
`also_expired`.

Two facts conflict when they are about the same entity and state the same
metric, unit and period in the same as-of bucket: the `valid_from` day, or its
ISO week, month, quarter or year when the period names that cadence. Figures in
different buckets are history, so a monthly MRR series, a run of funding rounds
or a forecast next to an actual (different metrics) are never flagged. A typed
write never supersedes a typed fact in another bucket either.

The nightly dream cycle finds conflicts by default. It needs no key and only
files proposals, so nothing changes until you decide. Turn it off, or run it now:

```bash
gbrain config set dream.claim_conflicts.mode off       # the nightly dream cycle stops filing them
gbrain decide sweep --claims --dry-run                 # preview; no key, nothing written
gbrain decide sweep --claims [--source <id>]           # file them now
```

Each conflict becomes one pending proposal (`dp<id>`), filed once per pair. A
run files at most `dream.claim_conflicts.max_pairs` (default 500) per source and
leaves the rest for the next run. Nothing changes until you decide. Both facts are shown
as `contested` in `recall` meanwhile, only to a caller that can read the other
fact. Decide each one from `gbrain trust review --kind contradiction`:

| Action | Command | Effect | Undo |
|---|---|---|---|
| supersede | `gbrain decide proposals accept <id>` | The newer fact replaces the older one | `gbrain decide proposals undo <id>` |
| forget | `gbrain forget <newer-id> --source <src>` | Withdraws the newer fact; the older stays current | none |
| confirm | `gbrain trust confirm f<newer-id>` (at your terminal) | Marks the newer fact confirmed by you; the proposal stays open | none |
| drop | `gbrain decide proposals reject <id>` | Not a conflict: both stay current and the pair is not filed again | none needed |

`gbrain trust review --accept-all` never decides a contradiction; it lists each
one as skipped. All of this reads and writes database rows, so it works the
same on a brain with no git repository. On a brain with one, page changes go
through the usual page-write path.

## Where a page's authority comes from

Every page, search row and recall fact also carries `precedence`: `record`,
`approved`, `curated`, `doc`, `chat` or `external`. It says what kind of
source the text came from, so an agent can tell a decision you approved from
something said in a chat. Lean search rows show it only when it is not
`curated`.

- A page of `type: rule`, or a `type: facts` page with `claims: allowed` in its
  front matter, is `approved`, unless an outside sender wrote it or an agent wrote it
  over MCP: a page cannot approve itself from outside. A page you write on
  this machine (`gbrain put`, an edit in the brain repo) stays approved.
- The conversation archive, meeting and Google sources are `chat`; a guest
  source is `external`; everything else is `curated`, except a page or claim
  that itself came from outside, which is `external`.
- `gbrain sources set-precedence <id> <class>` sets a source's class, and
  `--clear` removes it.

`precedence` is a label. It never raises a trust tier and never changes
ranking.

Before an agent states a number, `gbrain claims check "<draft>"` (MCP tool
`check_claims`) checks each number in the draft against the dated lines
(`2026-03-01: ARR is $2.1M`) on your allowed-claims facts pages. Each claim
comes back `supported` with the line it matched, `conflicts` when a line says
another number, or `not_found`. A sentence with several numbers is supported
only when every number is. A page that cannot count (quarantined, from an
outside source, or written by an agent over MCP) is listed under `skipped`
with the reason. New brains mark `me/facts` and
`company/facts` as allowed-claims pages; on an older brain, add
`claims: allowed` to a facts page's front matter. Both work the same on a
brain with no git repository.

## Older memory

Content saved before this release is flagged only after you claim your
sources and run the scan. Older rows have no provenance, so they read as
"unverified origin". On a long-lived brain that is most rows, including your
own notes and synced code repositories. Agents connected over MCP see text
below "your notes" (including unverified origin) quoted as source material,
so your own older notes read as quoted until you claim their source. gbrain
never scans them on its own.
Doctor, `gbrain post-upgrade` and the behavior-change notice tell you the
commands to run.

## Claim your sources (once, after upgrading)

```bash
gbrain trust claim-sources --dry-run    # read-only: every source and what a claim would change
gbrain trust claim-sources              # asks you, per source, to type its id
```

For each source, the listing shows:
- its id and local path (or remote);
- its page count;
- its trust mix now and after a claim.

Typing a source's id claims it as your own notes:

- The source syncs as "your notes" from now on. This is the
  `gbrain sources set-trust` default, set to `operator_curated`.
- Its rows from before trust tiers move from "unverified origin" to "your
  notes", so agents connected over MCP no longer see them quoted. A row with a lowering signal keeps the lower tier: MCP and capture
  stamps, imported transcripts, clipped pages, connector stamps, extraction
  and dream provenance, journaled agent writes, and a `trust_tier` marker in
  the frontmatter. Nothing goes above "your notes".
- Connector sources (Gmail, Calendar, GitHub) cannot be claimed. Their text
  comes from other people.

Claiming needs you at a terminal on the brain host. Without one (an agent,
piped input) the command changes nothing. It exits 3 with a fix whose
`next` is `tell_user_to_run`; its `user_message` explains claiming.

The lift runs in bounded batches. If it is interrupted,
`gbrain trust claim-sources --resume` finishes it without asking again. Until
the lift finishes, `gbrain trust scan` refuses, and `gbrain trust explain`
shows the claimed source's remaining rows as "your notes".

Each lifted row keeps `write_origin.channel = "trust_claim"`. The source
records when it was claimed and when its lift finished.

Atoms extracted before gbrain recorded `extracted_by` as an agent signal
could be lifted to "your notes" by an earlier claim (#6533).
`gbrain trust claim-sources --relower --dry-run` lists the claim-lifted or
backfilled rows whose own signals or parent page now say lower, and
`gbrain trust claim-sources --relower` lowers them. It only lowers: it never
raises a row, direct re-lowering touches only rows classified by `trust_claim`,
`trust_backfill`, or an earlier `trust_relower` with no `owner_decision`, rows
on a lowered page follow it, and each lowered row records
`write_origin.channel = "trust_relower"`. Direct re-lowering leaves alone rows
you confirmed with `gbrain trust confirm` (or settled with an owner decision),
rows written by a direct owner sync, and rows at or below "your notes" on a
page you confirmed; as with any tier lowering, rows linked via
`derivation_inputs` still follow a lowered input through derived-tier
propagation.

Legacy Life Chronicle event pages (`captured_via: life-chronicle:auto`) are
model summaries of another page (#9284). A claim caps them at "written by an
agent" and never above the tier of the page they summarise. Events an earlier
claim lifted change only when you run `--relower`.

Legacy synthesized concept pages (`synthesized_by: synthesize_concepts*`, written
before `trust_tier` markers were stamped on derived concepts) are model-written
(#11067). A claim and `gbrain trust backfill` cap them (and their child facts,
takes, and timeline entries) at "written by an agent", never "your notes".
Concept pages an earlier claim already lifted change only when you run
`gbrain trust claim-sources --relower`.

`gbrain sources set-trust <id> <lower tier>` or `--clear` ends a claim. Rows
it already lifted keep their tier. To lower them anyway, name the source:
`gbrain trust claim-sources --relower --dry-run --source <id>`, then the same
command without `--dry-run`. Doctor names the `--source` flags when it finds
such rows.

## Concept pages you edited

`gbrain dream` writes a summary on each `concepts/` page and refreshes it when new
notes arrive. Once you change the words of that summary, the page is yours: later
runs leave its text alone, make no model call for it, and name it once for each
change (`skipped_edited` and `edited_named` in `--json`). Frontmatter, spacing,
facts, takes, `## Links`, the timeline and the `## Facets` / `## Merged` sections do not count
as edits and are carried over. To take gbrain's version instead, run the command below. If
`synthesize_concepts` is off, it is skipped until you run
`gbrain config set cycle.synthesize_concepts.enabled true`:

```bash
gbrain dream --phase synthesize_concepts --source <id> --replace-edited concepts/<slug>
```

Your text stays in `gbrain history concepts/<slug>`. A page last written before
gbrain recorded its own text, and with no history that settles who wrote it, is
refreshed once; its earlier text goes into the page's history first and the run
names the page.

## Repair unknown markers

Before v0.60.249.0, an agent edit of a page with no tier yet wrote a
`trust_tier: unknown` marker into its frontmatter (#6550). The backfill later
gave the page its real tier, but the marker stayed. Agents copy the
frontmatter back when they edit, so the next agent edit lowered the page to
"unverified origin" and filed a `lower_page` item you never needed to see.
`gbrain trust review` adds a `repair` command to those items.

```bash
gbrain trust backfill --repair-unknown-markers     # read-only preview
```

The preview lists every page whose marker is `unknown` while its stored tier
is higher. For each page it shows the slug, the current marker, the stored
tier, the proposed marker and the tier after a repair (unchanged). It also
shows the evidence:

- the first saved version that shows the marker, and whether that was before
  or after this brain first ran the fixed release (the release date is a hard
  bound; an upgrade recorded in `~/.gbrain/upgrade-state.json` is more precise);
- whether the page already had the marker when it was first imported.

The time a marker appeared cannot prove it was accidental, so gbrain never
decides for you. Pages with a version from before the fix that shows the
marker, and no marker at first import, are listed as consistent with #6550,
and the printed apply command names them. Every other page is listed as
ambiguous. A page imported with the marker was probably marked on purpose.
Pages an agent edit already lowered are listed with their `gbrain trust
revert` command. Revert them first, then run the preview again.

When any page is listed, the preview ends with the exact command:

```bash
gbrain trust backfill --repair-unknown-markers --slug notes/a-example --expect mr_0123456789abcdef
```

Apply rewrites only the pages you name with `--slug` (repeatable). They must
be at the revisions the preview showed, and the preview must still hash to
`--expect`; otherwise it refuses with `preview_changed` and changes nothing.
The marker becomes the page's stored tier (pages at "your notes" or higher
get no marker), and the page keeps its tier. This runs on the local CLI only.
Run the preview again to verify: repaired pages no longer show.

## Label lowerings

A privacy label is not content. `gbrain repair visibility` (including
`--slug <page>` for one page and `--readers <list>` for its `readable_by`) and `gbrain repair private-labels` keep a
page's tier, file no `lower_page` item, and change only the label lines of its
file. A `put_page` that adds the same label is an agent edit and lowers the
page, because a local agent with a shell is indistinguishable from you.

A local agent edit can't make a page more readable on its own. When a write
below your tier drops or widens a page's `visibility`, `access`,
`confidentiality` or `readable_by`, gbrain publishes the rest of the edit with
the page's earlier labels kept, in the database and in the file it commits.
The write's receipt names the kept keys under `privacy_labels_kept`. The
page's `lower_page` item in `gbrain trust review` shows what the edit asked
for, for example `visibility private -> (none)`.

- `gbrain trust confirm tp<id>` applies exactly those labels, if the page
  hasn't changed since. On a page of yours it also endorses the edit, and the
  page takes your tier. On a page whose own tier is an agent's (one you set
  labels on, or an agent's page that kept you as a reader), it changes only the
  labels and the page keeps the agent's tier, so saying yes to a label change
  never vouches for the body.
- `gbrain trust drop tp<id>` keeps the earlier labels.
- Undoing a confirm puts the earlier labels and the edit's tier back, if the
  page hasn't changed since the confirm.

Until you decide, the page stays private to remote callers and to members
who weren't readers; a credential bound to you still reads it. The hold also
applies after you drop the item, after an earlier agent edit that lowered
the page, and after an agent deletes the page and writes it again, so a later
agent write still can't widen the labels. A maintenance job's derived page
(a dream patterns run rewriting one of your pages) is held the same way, and a
page with no recorded tier (`unknown`) counts as yours. It doesn't
apply to a write that only narrows a label, to a write that leaves the labels
alone, to a writer at or above the page's tier, or to your own edits (a file
you edit and sync, `gbrain repair visibility`).

Labels you set on an agent's page hold too. `gbrain repair visibility` (and
its `--readers` setter, and `gbrain repair private-labels`) keeps the page's
agent tier, but it raises the page's label guard to your tier, so a later agent
write at the page's tier that drops or widens your labels is held the same way.
The guard is kept in the database and set only by a label repair run after the
upgrade, so labels you set earlier, and a managed Git brain rebuilt from a
clone, start without it. Run the label repair again to set it: on a page that
already has the labels, `gbrain repair visibility --slug <page>` (for a private
page) or `--readers <list>` (with the readers the page already names) lists it
as `... kept, label guard raised` and raises the guard without changing the
labels or writing the page. `gbrain repair private-labels` raises it only on
pages it writes. A repair that leaves the page with no privacy label removes the
guard.

An agent also can't take you out of a page's readers. When a write below your
tier sets `readable_by` to a list that leaves you, the brain owner, out of a
page you read now, gbrain publishes the rest of the change with you still in
the list and records the readers it asked for in the page's `lower_page` item;
`gbrain trust confirm tp<id>` applies them. An agent narrowing that keeps you
in the list, your own readers changes, and a brain with
`access.owner_reads_restricted` on (you read every page anyway) are unaffected.

```bash
gbrain trust backfill --label-lowerings [--source <id>] [--json]   # read-only
```

It lists every `lower_page` item and compares the version the lowering
replaced with the page now: `label_only` when only `visibility`, `access` or
`confidentiality` and the server's stamps (`trust_tier`, `source_kind`,
`ingested_via`, `ingested_at`) changed, `content` otherwise, and
`unreadable` when the replaced version is gone. Counts are grouped by proposer
(`agent_page_edit:put_page`, `derived_page:submit_job`, ...). It changes no
tier: raising a page back is your decision in `gbrain trust review`.

<a id="refusing-writes-that-would-lower-trust"></a>
## Refusing writes that would lower trust

By default, an agent write (`put_page`, `edit_page`, `append_page`, or `put_pages`) that replaces a `user_confirmed` or `operator_curated` page lowers its trust tier and files a `lower_page` proposal in `gbrain trust review`. Curator or summary agents that should never overwrite owner-confirmed pages can opt in to `refuse_lowering: true` (CLI `--refuse-lowering`) on `put_page`, `edit_page`, `append_page`, or `put_pages` (per page or as a batch default). When set, gbrain checks the page's live trust tier inside the write transaction under the page lock — closing the race when you confirm a page without changing its revision — and refuses with `trust_lowering_refused` before writing any file, version, or `lower_page` proposal. Omitting `refuse_lowering` downgrades the page's `trust_tier` and is reserved only for intentional full-page rewrites.

On MCP connections, `put_page` and `edit_page` accept `refuse_lowering: true` across `core`, `starter`, and `full` surfaces (with zero extra schema bytes on `core` and `starter`), while `append_page`, `put_pages`, and `add_link` remain `full`-surface or CLI verbs.

**Say to your agent:** *"Update the draft notes you wrote, using `refuse_lowering: true` so you never overwrite pages I confirmed."*

<a id="scoped-status-updates"></a>
## Scoped status updates

Curated pages (`operator_curated` or `user_confirmed`) stay 100% owner-authored: gbrain never adds a trust-lowering bypass or lets an automated writer modify raw Markdown inside a curated page without lowering its trust tier. Choose the path that matches the kind of update:

- **Live mutable status tables or dashboards — linked companion status page (`<slug>-status`):** Write automated status updates to a dedicated `agent_written` companion page (using `<slug>-updates` if `<slug>` already ends in `-status`). Zero agent bytes ever enter the curated `.md` file, so automated ticks cause zero Git merge conflicts and zero 120 s `uncommitted_local_edit` blocks on your curated file.
- **Append-only dated events or structured facts — existing managed-fence verbs (`add_timeline_entry`, `remember`):** Both verbs preserve `pages.trust_tier = 'operator_curated'` by writing only inside gbrain-managed `gbrain:timeline` or `gbrain:facts` fences. Unlike a companion page, they **do** rewrite the curated `.md` file on disk (subject to normal file-lock and uncommitted-edit checks), so reserve them for dated log entries or structured facts rather than high-frequency status table ticks.

### Companion status page template

Use declared `type: note` (avoiding `page_type_undeclared` warnings from undeclared types) and set `facts_backstop: false` so automated status ticks opt out of paid LLM fact extraction (`opted_out`) at $0 model cost. Link back to the curated tracker in the body with `[[<slug>]]` rather than relying on custom frontmatter keys such as `status_for` for machine parsing over remote MCP (remote reads quote untrusted string frontmatter values):

```markdown
---
type: note
facts_backstop: false
---
# Tracker Status (Automated)

Tracks live automated status for [[projects/tracker-example]].

| Item | State | Updated (UTC) |
|---|---|---|
| build-alpha | green | 2026-12-16T16:00Z |
```

### Privacy for private or restricted trackers

Do **not** rely on `privacyLabelGuard` to protect a companion status page: `privacyLabelGuard` inspects only existing pages written locally and skips both page creation and all remote MCP writes. A new companion page defaults to `world` visibility, while setting `visibility: private` locks out non-owner remote bots on their next write.

For a private or restricted tracker, create and maintain the companion page with explicit `readable_by` matching the tracker's intended audience plus the authorized bot principal (for example `readable_by: [alice-example, bot-example]`). Remote writes enforce `readable_by` so unauthorized readers stay blocked while the authorized bot can keep updating the companion.

### Discovery, collision guard, and renames

1. **Primary deterministic discovery:** When migrating a curated tracker once, remove any stale inline bot-managed status table from `<slug>` and add a static link `[[<slug>-status]]` (or `[[<slug>-updates]]` if `<slug>` already ends in `-status`). This works uniformly on stdio, hosted `serve --http`, private trackers, and slug-fenced bots.
2. **Collision guard before first write:** Automated writers target `<slug>-status` directly and check first with `get_page` and `get_backlinks` before creating or overwriting so an unrelated existing page at that slug is never clobbered.
3. **Secondary graph discovery (`get_backlinks`):** Locally, `[[<slug>]]` links inline. Over remote MCP, mention links run as an async post-commit `links` effect (gated on `mcp.remote_auto_links`, skipping private targets and targets outside a slug-fenced writer's grant). On hosted `serve --http` without stdio sweeps, `get_backlinks` requires `gbrain sweep --once` or full-surface `add_link`.
4. **Rename hygiene:** When renaming a curated tracker, update `[[<new-slug>]]` in the companion body; the next bot write runs the `links` effect and removes the stale obsolete backlink.

### Workflow migration checklist & operator instrumentation

1. Remove any stale inline bot-managed status table from curated tracker `<slug>` and add a static `[[<slug>-status]]` link (one-time owner edit).
2. Point automated status writers at `<slug>-status` with `refuse_lowering: true`, `type: note`, `facts_backstop: false`, a `[[<slug>]]` back-reference, and explicit `readable_by` whenever the tracker is private.
3. Update reader or summary prompts to read both `<slug>` and `<slug>-status` (or follow `[[<slug>-status]]`).

Measure refusal decay after rollout without raw SQL using the existing writer failures CLI (explicit `--since 14d` overrides the 7-day default within the 30-day receipt retention window):

```bash
gbrain sources writer failures <source> --code trust_lowering_refused --state all --since 14d --json
```

Track any two-page reading friction with `gbrain friction`.

**Say to your agent:** *"Write automated build status updates to `projects/tracker-example-status` with `refuse_lowering: true` and `facts_backstop: false`, linking back to `[[projects/tracker-example]]` without touching the curated tracker."*

## Scan older memory (only when you agree)

```bash
gbrain trust scan
```

The scan runs the write gate's deterministic detector over older rows at
"written by an agent" or below. It records a receipt for each instruction-like
row. It never deletes, moves or rewrites anything. Flagged rows carry their
flag wherever they are read, and with `trust.agent_activation suppress` they
stop reaching proactive context until you confirm them. Doctor's `trust_scan`
check therefore leaves it to you (`fix.next: tell_user_to_run`): no agent
starts it.
Claim your own sources first, so your notes are not treated as unverified.

## Doctor checks

- `trust_sources_unclaimed` warns while unclaimed, non-connector sources hold
  rows from before trust tiers, with `fix.next: tell_user_to_run` naming
  `gbrain trust claim-sources`. It also warns, with the resume command, while
  a claim's lift has not finished, and names `gbrain trust claim-sources
  --relower` while rows a claim or backfill lifted rank above their own
  signals or parent page. A fresh or empty brain is ok.
- `trust_scan` warns while older rows at "written by an agent" or below have
  not been scanned. Its fix is yours to run (`tell_user_to_run`).
- `trust_tiers` reports the tier mix and recommends `gbrain trust backfill`.
  It also names how many unverified-origin pages remote MCP readers see
  quoted. The backfill classifies older rows from deterministic signals only.
- `trust_release_unpreviewed_fields` warns about facts released from a held
  `## Facts` row before the preview showed that row's fields. Those releases
  confirmed the row's confidence, notability, validity and other cells
  without showing them. Review each listed fact (`gbrain trust explain f<id>`)
  and edit the row or forget the fact if a field is wrong. The check is
  read-only and never lowers a tier.
- `write_gate_hold_ambiguous` warns while a held write from before the
  upgrade that made holds follow their page could not be tied to one page. It
  lists up to 50 of them, each with its candidate pages; every one stays held
  for all of its candidates, and a release is refused for it. Its fix is
  `gbrain trust review`, where you drop each one with `gbrain trust drop`. The
  check is read-only.
- `write_gate_holds_stranded` finds held writes (quarantined facts and takes)
  that no live page holds. A hold remembers its page by id, so renaming the
  page (a sync Git rename, `gbrain repair rename-identity`) leaves it held, and
  the check ignores every hold that a live page matches by the rule the readers
  use: a bound hold whose page exists (whatever either is called), and an
  unbound hold whose name, or whose rename record in the same source, leads to
  a live page. It lists the rest as informational only: holds for a soft-deleted
  page, and holds that name no page that exists (for example a write held
  before its page was created). None of these leaks held text, and the check
  changes nothing; the next step is the read-only `gbrain trust review`. A scan
  that stops at its 5000-row limit or its time limit warns that the count is
  unknown instead of reporting ok. So does a database role with row-level
  security active on the holds, the aliases, the rename history or the pages (a
  hidden table reads as empty, not as an error, and gbrain does not judge
  policies; run it as the table owner or a role that bypasses row security),
  and so does an engine that refuses the read.
