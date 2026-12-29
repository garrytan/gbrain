# Entity recall: everything the brain says about an account

GBrain links every page that names an entity to that entity's page: by its
title, by the subject of a record title (`CRM record: Acme Example` → "Acme
Example"), by a frontmatter alias, or by a code the page declares (`Account
code: ACMX`). The `entity` card then lists those pages grouped by type, newest
first, with a short preview, and `get_backlinks` pages through the rest. An
agent briefing on an account sees all of its tickets, meetings and mail
instead of whichever few a search ranks first. The MCP initialize
instructions tell agents to start such a brief with `entity` (`include_meta: true` over remote MCP) and walk
`referenced_by` (or `get_backlinks`, where it is served) by type.

**Say to your agent:** *"brief me on the Acme Example account"* —
*"list every open ticket for ACMX"* — *"why isn't this meeting linked to Acme?"*

## Try it (keyless, under a minute)

Nothing here calls a model or needs an API key.

```bash
mkdir -p brain/crm brain/tickets brain/meetings
cat > brain/crm/acme-example.md <<'EOF'
---
type: crm
title: "CRM record: Acme Example"
---
Account code: ACMX
Owner: Alice Example
EOF
for i in 1 2 3; do cat > brain/tickets/ticket-$i.md <<EOF
---
type: ticket
title: "Ticket $i"
date: 2026-0$i-15
---
Customer: ACMX Opened: 2026-0$i-15
Status: $([ $i = 3 ] && echo Open || echo Closed)
EOF
done
cat > brain/meetings/2026-04-03.md <<'EOF'
---
type: meeting
title: "Meeting: Acme Example renewal prep"
---
Renewal blocker: the security review. acmx in lowercase is not the code.
EOF

gbrain init --pglite --no-embedding
gbrain import brain --no-embed
gbrain extract --stale
gbrain entity ACMX
```

`gbrain extract --stale` reports `Mentions: 4 link(s) added, 0 removed from 5 page(s).` and the card reads:

```
CRM record: Acme Example (crm/acme-example) [crm]
  Account code: ACMX
  aka: acme example, acmx
  backlinks: 0 | active facts: 0
  referenced by 4 page(s):
    meeting (1): meetings/2026-04-03
    ticket (3): tickets/ticket-3, tickets/ticket-2, tickets/ticket-1
```

Over MCP with `include_meta: true` (or locally with `gbrain entity ACMX --json`), the card carries the rows (lean remote MCP defaults to `referenced_by_count` only and omits `referenced_by` and complete non-degraded `coverage`):

```json
"referenced_by_count": 4,
"referenced_by": [
  { "canonical_type": "ticket", "total": 3, "rows": [
    { "slug": "tickets/ticket-3", "title": "Ticket 3", "type": "ticket", "canonical_type": "ticket",
      "date": "2026-03-15T00:00:00.000000Z", "date_source": "date",
      "preview": "Customer: ACMX Opened: 2026-03-15 Status: Open" } ] }
],
"coverage": { "state": "complete", "pending_pages": 0, "last_pass_at": "2026-10-04T18:59:54.807Z" }
```

`backlink_count` counts explicit links only; `referenced_by_count` counts every
page that links here, mentions included. A preview is a hint, not evidence:
fetch the page before stating a status or a date.

## Paging a big group

A group shows at most 10 rows and a card at most 50. A truncated group carries
the exact call for the rest:

```json
"next": { "tool": "get_backlinks", "arguments": { "slug": "crm/acme-example", "source_id": "default",
  "type": "ticket", "group": "page", "limit": 50, "cursor": "WyIy..." } }
```

```bash
gbrain backlinks crm/acme-example --type ticket --group page --limit 2
```

returns `{rows, total, truncated, cursor, coverage}`, newest first by
`(date, source, slug)`; pass `cursor` back to continue. Without `group`,
`get_backlinks` returns link rows, 500 per call by default (`limit`, up to 5000):
when more match, the last row carries `truncated: true` and `next_cursor`, which
you pass back as `cursor`. `type` filters each page of rows, so a page can hold
fewer rows than `limit` while the cursor continues. `type` takes a schema-pack type, one of its aliases (`crm` and
`account` both mean the account group), a type seen on a referring page
(`ticket`), or `untyped`.

## Coverage

`coverage.state` says whether the list can be trusted as complete for names the
brain recognizes in your source:

| State | Meaning | What to do |
|---|---|---|
| `complete` | Every page is scanned at its current content. | Nothing. |
| `pending` | Pages were written since the last pass, no pass ran yet, or the entity name list changed and pages have not been checked against it yet. | `gbrain extract --stale --catch-up` (free). |
| `failed` | The last pass could not build the name index, or stopped on an error (the status error names the step). | Read `gbrain doctor --only links_extraction_lag --json`, fix, rerun. |
| `disabled` | `auto_link` or `mentions.auto_link` is `false`. | The user's choice; `gbrain config set mentions.auto_link true` reverses it. |
| `type_not_linkable` | Nothing links to this page type by name. | `gbrain config set mentions.entity_types +<type>`. |

Any state but `complete` adds a `[gbrain notice mention_index]` block, so an
agent never reads a short list as "nothing else exists".

## Make your records findable by name

- Give a record page a linkable type. Under the default `gbrain-base-v2` pack
  those are `person`, `company` (and its aliases such as `startup`), `account`
  (alias `crm`), `organization` and `entity`. Other packs add their own
  `primitive: entity` types.
- Put the name in the title, or after a prefix: `CRM record: Acme Example`.
- Declare other names in the body (see [How gbrain learns an alias](#how-gbrain-learns-an-alias)).
- Or list names in frontmatter `aliases: [Acme, Acme Inc]`.
- Put a person's X handle in frontmatter `x_handle:` (or `twitter:`,
  `twitter_handle:` or `x:`; an `x.com/<handle>` URL works too): text that
  writes `@handle` links to that page. `unknown`, `0` and other placeholders
  are ignored.

A frontmatter alias or handle outranks a page of the same kind that is only
titled with that name: when `people/alice-example` declares `x_handle:
alicetweets`, a thin `people/alicetweets` page stops collecting the mentions
and they link to `people/alice-example`. The thin page itself is not changed.

Names are never linked when they are shorter than 4 characters, a generic word
("Will", "Team"), the first word of a longer entity name ("Quormiro" alone when
"Quormiro Capital" and "Quormiro Labs" both exist; a one-word person page
titled "Alice" when "Alice Example" exists), claimed by two unrelated pages, or
inside a private facts or takes fence. Contracts and other non-entity pages
that repeat a code do not claim it.

## How gbrain learns an alias

**Say to your agent:** *"Make sure gbrain knows every name the Acme account goes by."*

```markdown
Acme Example (formerly Gearbox Labs), also known as Blue Harbor, goes by ACMX.
Internal nickname: Copper Fox
| Former legal name | Gearbox Labs Inc |
```

gbrain reads prose cues (`also known as`, `aka`, `nicknamed`, `goes by`,
`formerly`, `doing business as`, ...), label lines and table rows whose label
names an alias field (`nickname`, `alias`, `trading name`, `account code`, ...),
and a quoted defined term after the page's own name. A name is a quoted name or
up to 4 capitalized or code words; lowercase words, possessives, common words
(`the Board`, `Q3 Plan`) and names after `competitor`/`partner`/... are
rejected. The full list is the [alias conventions spec](../../internal/docs/designs/ALIAS_CONVENTIONS.md).
`mentions.alias_deny` (or frontmatter `alias_deny:`) drops a name. The card's
`identity_excerpt` (local or `include_meta: true` over remote MCP) shows other name-like lines verbatim.

**Identity siblings.** `Account sheet: Acme Example` and `CRM record: Acme
Example` are shown together (`identity_siblings`, never merged); a document
naming only "Acme Example" links to both. People are never siblings; frontmatter
`identity: separate` keeps a page out. `search`, `query` and
`recall` also search up to 4 other names of the entity a question names; those
rows carry `matched_alias`.

## When a name does not link

```bash
gbrain extract mentions --explain acmx --page meetings/2026-04-03
```

```
acmx (source default): case_mismatch
  entry: "ACMX" → crm/acme-example (declared, case-sensitive)
  page meetings/2026-04-03: linked
  This alias is case-sensitive (a single-word declared code) and the text uses a different case.
```

The reason codes are `ambiguous_first_word`, `below_min_length`,
`generic_token`, `alias_collision`, `case_mismatch`, `type_not_linkable`,
`linking_disabled`, `pending`, `ignored_by_page`, `ignored_by_config`,
`excluded_by_config`, `denied_by_config` and `not_a_known_name`. Only `pending`
is fixed by running `gbrain extract --stale`. Given a slug
(`gbrain extract mentions --explain crm/acme-example`), it also lists every name
the page derives with its origin and declaring line, each rejected candidate
with its reason, and the identity-sibling decision.

## Questions that name no entity

`recall` with a `question` and no `entity` ranks facts across every entity, so
two clients' figures can come back side by side. To have them grouped:

```bash
gbrain config set recall.group_by_entity on
```

Each entity's facts then sit together, facts saved with no entity form their
own group, and `facts_groups` lists the groups. When facts from two or more
entities answer, `entity_unspecified` names them and the `entity_unspecified`
notice offers the same recall with `entity` set for each, so the agent can
ask which one was meant. A call that passes `entity` is never grouped. Off by
default.

## Settings

| Key | Default | Effect |
|---|---|---|
| `mentions.auto_link` | `true` | `false` removes mention links and derived names on the next sweep; `true` relinks everything on the next sweep. `auto_link=false` also turns it off. |
| `mentions.newer_on_cards` | `true` | `context_pack` cards list up to 8 pages that mention the entity and are dated after the entity's own page, newest first, each with its date, slug, title and the `referenced_by` preview (2,000 characters per card, 6,000 per pack, under the same read policy as the `entity` card). `false` leaves them off. |
| `mentions.entity_types` | none | `+type` adds a linkable type, `-type` removes one (person, company, organization and entity always stay). |
| `mentions.ignore` | none | Names never auto-linked by plain-text mentions (overrides existing pages and `mentions.allow`), comma-separated or a JSON array. |
| `mentions.allow` | none | Single-word names explicitly opted into plain-text auto-mentions (overrides the common-word gate and `DEFAULT_IGNORE_LIST`; `mentions.ignore` and `mentions.exclude_slugs` still win), comma-separated or a JSON array. |
| `mentions.exclude_slugs` | none | Pages never linked by any of their names (title or alias), comma-separated or a JSON array of slugs. Use it for an entity whose name is also a common word, such as a person titled 인하 against "로 인하여" ("due to"). The next sweep removes mention links already written to the page. |
| frontmatter `mention_ignore: [names]` | none | Names not linked from that one page. |
| `mentions.alias_deny` | none | Names never derived as an alias (comma list or JSON array); frontmatter `alias_deny:` does the same for one page. |
| `mentions.multiword_aliases` | `true` | `false` derives one-word declared aliases only. |
| `mentions.sibling_merge` | `true` | `false` stops showing identity siblings and linking a shared name to each sibling; frontmatter `identity: separate` does it for one page. |
| `search.alias_fanout_max` | `4` | Other names `search`, `query` and `recall` also search per call; `0` turns the fan-out off. |

Single-word common English words, stopwords, punctuated words (such as `this.`), pure numbers, and built-in `DEFAULT_IGNORE_LIST` names are suppressed from the shared mention gazetteer (plain-text auto-mentions, typed NER extraction, and meeting-timeline entity mentions) even when capitalized in headings or sentences or when a page with that title exists. Opt individual single-word names back in with `mentions.allow`. Explicit `[[wikilinks]]`, `[markdown](links)`, manual `add_link`, and multi-word aliases are unaffected. Existing plain-text auto-mentions pointing to suppressed single-word targets can be previewed and pruned in bounded batches with `gbrain repair prune-noisy-mentions` (dry-run by default or with `--dry-run`; pass `--apply` to prune).

A name written only in Katakana must stand as a whole Katakana run: デン
links 「デン」, デンに, 喫茶デン and デン・カフェ, but not インシデント or デンタル.
Katakana, small kana, ー and voicing marks continue a run; Hiragana, Han,
Latin, punctuation and ・ end it. A short name inside a real Katakana compound
is refused too, so add the compound as its own alias when it names the entity.

Mention links written inside a longer Hangul word, or across a space, by a
matcher older than the Hangul boundary rule (#5829), and links written inside a
longer Katakana word by a matcher older than the Katakana rule (#6843), are stale:
`gbrain doctor` counts them in `stale_mentions`, and
`gbrain extract links --by-mention --rebuild --source db` removes them while
keeping real mentions. A name that is also a common word (a person titled
인하 against "로 인하여") needs `mentions.exclude_slugs`.

## How it stays current

`gbrain extract --stale` (and the autopilot cycle, and the managed-brain stale
path) runs the mention pass after link extraction. It rescans only pages whose
content changed, plus pages a new, removed or renamed entity name can affect,
and it never reruns link or timeline extraction. Sync's own inline extraction
stays link-only. A budgeted cycle gives the mention pass half its time while
pages are due. `gbrain extract --stale --dry-run` shows `mention_due_pages` and
the last pass time.

An archived source supplies no names: with `link_resolution.cross_source` on, a
mention links to the active page that has the name. Its own links, and existing
links into it, are kept until it is restored or purged (turning mention links off
still removes the active pages' own). The next pass
after a restore links its names again.

## Upgrading an existing brain

| Brain | What changes |
|---|---|
| `gbrain-base-v2` (the `init` default) | `account` (alias `crm`) is a new linkable type; CRM rows link by name and code. |
| Legacy `gbrain-base` | Its entity types (person, company, yc, civic, ...) link; no `account` type. Switch packs or add types with `mentions.entity_types`. |
| Custom pack | Every type marked `primitive: entity`, plus its aliases, links. |

After upgrading, `gbrain post-upgrade` names the one command to run:

```bash
gbrain extract --stale --catch-up
```

It reads every page once (free, no model calls). The pass also runs from
autopilot cycles if you skip it.
