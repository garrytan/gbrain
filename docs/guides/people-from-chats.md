# People from your chats

People you talk about keep turning up in the facts gbrain extracts from your chat transcripts ("Alice Example joined
Acme Example", "my sister started a bakery"), but nobody made them a page, so those facts hang off a bare name.
`gbrain people candidates` lists the people who come up often enough to deserve a page. You approve each one:
`gbrain people promote` makes the page and moves the facts onto it, `reject` and `hold` set a name aside, and
`undo` reverses a promote exactly. Nothing is created on its own.

## Who can run it

Only the brain's owner, at a shell on the brain host. MCP callers, remote and thin-client CLIs, and member launchers
(`GBRAIN_ENFORCED_MEMBER`) are refused with `people_owner_only`. The tables behind it are readable by the brain's own
database role only. It works the same on a brain with no git repository; on a brain with one, nothing it writes about
private chat facts is committed to git.

## Candidates

```bash
gbrain people candidates            # the default source
gbrain people candidates --json     # evidence, digests and counts for scripts
```

A candidate is a name, a first name ("Carol") or a relationship ("my sister") that your chat facts mention in at least
3 conversations, 5 facts and over 7 days, and that has no page yet. Each one shows its facts, the conversations they
came from, any existing page with the same name, a model label if the [model check](#model-check) ran, and the digest
promote needs. Names below the thresholds are counted, not listed. Change the thresholds with
`gbrain config set people.candidates.min_conversations|min_facts|min_span_days <n>`. Listing is free and only reads.

## Promote

```bash
gbrain people promote <candidate> --dry-run                 # shows the page and the facts it would move, plus a digest
gbrain people promote <candidate> --expect <digest>         # does exactly what the dry run showed
gbrain people promote <candidate> --into people/alice-example --alias "Alice" --expect <digest>
gbrain people promote relationship/sister --slug people/dana-example --name "Dana Example" --expect <digest>
```

The dry run is the preview; the real run needs its digest and refuses with `preview_changed` if the facts moved since.
Promote makes a person page, or with `--into` adds to a page you already have, and moves the listed facts onto it in
one step. A first name or a relationship needs `--slug` and `--name`, because the right page name is yours to say.
Aliases are added only when you pass `--alias`, and each must appear in one of the facts the promote moves; a model's
suggested aliases are shown, never applied. Adding them, and `undo` removing them, changes only the page's aliases: the
page keeps its trust tier, body, timeline and tags, and no trust proposal is filed. Promote also refuses (`readers_widen`) while any token or OAuth client
reads private pages in the source: no credential but the owner reads chat facts, so it would read names taken from them.
A fact from a private conversation counts as private here, whatever its own visibility, and facts from a deleted
conversation are not counted or listed at all.

On a multi-source brain where chats live in per-platform sources (such as `chatgpt-web` or `claude-web`) and canonical `people/` pages live in `default`, `gbrain people candidates --source <chat-source>` also checks `default` (or `--into-source <id>`) for existing person pages, and `gbrain people promote --source <chat-source> --into people/<slug>` automatically resolves a live page in `default` or accepts an explicit `--into-source <id>`.

By default, a newly created page is private and lives in the database only, and `world` facts never move onto a private page. On a single-owner personal brain with `brain.audience` explicitly set to `personal` (`gbrain config set brain.audience personal`), pass `--visibility world` to create a world page when every selected fact is `world`. Private facts and facts from private conversations never widen onto a world page; pass `--facts <id,id,...>` to promote only world rows while keeping private facts strictly private. Lines the assistant or someone else said stay where they are, and the preview says so.

**Say to your agent:** *"Show me which chat people candidates match my existing `default` people pages, then preview promoting them."*

Each promote writes a receipt, printed at the end,
which `undo` takes. If a promote stops partway (a crash, a pending write), running the same command again finishes it.

## Reject and hold

`gbrain people reject <candidate>` hides a name that is not a person worth a page (a product, a band, a support bot).
`gbrain people hold <candidate>` marks a name two different people share: it then moves only with
`--facts <id,id,...>` naming one person's rows, and never onto a page that would answer for both. Each verdict is a
decision you reverse with `gbrain dedupe undo <decision id>`. A verdict about private facts stays in the database and
names no one. If an earlier verdict for the same name is already committed to git, a database-only one refuses
(`people_verdict_refused`); undo the committed one first.

## Undo

```bash
gbrain people undo <receipt>
```

Moves back the facts the promote moved, removes the aliases it added and deletes the page it created, if nothing
changed them since; anything that changed is left alone and listed. A created page that other facts now link to (a
later `--into` merge, or a conversation extracted again, whose new rows keep the promote's link) is kept
(`kept_in_use`). After an undo the same candidate can be promoted again to the same page name. When a moved fact or the page was purged, the receipt is cleared with it and undo refuses
with reason `purged`. While a write of the promote is still queued, undo refuses with reason `write_pending`: wait for it
with `gbrain write-request <id>`, then undo again. A promote and an undo of the same receipt never run at the same
time; the second one is refused as busy until the first finishes.

## Unsettled promotes

`gbrain doctor` reports `people_promotions_pending` when a promote stopped before it finished. Each one holds its
candidate, so a second promote of it is busy (`people_promote_busy`). Finish it with the promote command doctor
prints, or release it with `gbrain people undo <receipt>`.

## Model check

Off by default. When on, the `synthesize_people` step of the nightly cycle asks a small model to label each candidate
(person, public figure, service contact, assistant, not a person) and suggest up to 3 aliases. The list and the
promote preview show the label; it only informs them, and you still approve every page.

```bash
gbrain config set cycle.synthesize_people.enabled true
```

Turning it on prints which provider and model will receive each candidate's name and up to 8 of its facts, private
ones included, and for which sources, and records your consent to exactly that. A different model, a new source or a
recreated source sends nothing until you turn it on again, and turning it off stops a run that is already going
before its next call. Guest sources are never included. Spend is capped at $0.25 a day
(`cycle.synthesize_people.max_daily_cost_usd`). Pick the model with `cycle.synthesize_people.model`.
`cycle.synthesize_people.route batch` asks for the batch lane, which this build does not have, so the step skips.
