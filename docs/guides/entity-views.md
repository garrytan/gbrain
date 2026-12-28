# Entity views: conflicts and timeline

Two read-only views show what your brain says about one entity (a person,
company, project or other page) when notes disagree or change over time.
Both are built on every read from what the brain already stores: page text,
facts and timeline entries. They make no model call, add nothing to writes,
and work the same on PGLite, Postgres and a brain with no git repository.

```bash
gbrain conflicts companies/acme-example            # attributes with more than one value
gbrain entity-timeline companies/acme-example      # dated events, oldest first
gbrain entity-timeline people/alice-example --after 2026-01-01 --limit 20
```

Over MCP they are `find_conflicts` and `entity_timeline` (read scope, included on the default `starter` and `full` surfaces).

## Citations

Every value and event names where it came from:

| Field | Meaning |
|---|---|
| `page_slug` | The page the text is on (for a fact: the page it was taken from, if any) |
| `paragraph_id` | `p-<12 hex>`, a hash of the paragraph's text |
| `anchor` | `<page_slug>#<paragraph_id>` |
| `fact_id`, `timeline_id` | The fact or timeline row, when the item is one |
| `event_ts` | The page's date (frontmatter `date`, else its last change), the fact's `valid_from`, or the timeline date |
| `quote` | The sentence, up to 240 characters |

A paragraph is a block of text between blank lines. Headings, comments and
gbrain-managed blocks such as the facts fence are not paragraphs, though the
enclosing heading stack supplies entity context for pronoun or subject-omitted
notes underneath it without entering the hash. Because the id is a hash of the
paragraph text alone, it stays the same while the paragraph is unchanged,
whatever else happens to the page, and a changed paragraph gets a new id.
Read the paragraph with `gbrain get <page_slug>`.

## Conflicts

`gbrain conflicts <slug>` reads the entity page, pages that name or link to
it (the newest 100), and its active facts. It lists each attribute that has
two or more values:

```json
{ "attribute": "builds widgets in", "kind": "text", "newest_value": "Porto",
  "values": [
    { "value": "Porto", "newest_event_ts": "2026-03-01T00:00:00.000Z", "change_cue": true,
      "citations": [{ "page_slug": "notes/acme-example-press", "anchor": "notes/acme-example-press#p-…", "quote": "…" }] },
    { "value": "Lisbon", "newest_event_ts": "2024-01-10T00:00:00.000Z", "change_cue": false, "citations": ["…"] } ] }
```

An attribute is found three ways:

- `text`: the words in front of a capitalized or numeric value in a sentence
  that names the entity ("Acme example builds widgets in **Porto**" gives
  `builds widgets in` = `Porto`; the entity is written `@`, and a number
  takes the next word: `@ employs _ people`);
- `dimension`: a fact's typed slot, `dimension:<name>`;
- `claim`: a fact's typed claim, `claim:<metric>|<unit>|<period>`.

Values are newest first. `change_cue` is true when a sentence stating that
value also says something changed ("moved", "no longer", "became"), a hint
that it replaces the older one. The view never picks a winner: read the
citations before you state the value. `limit` (default 20, at most 100)
caps the conflicts returned; `truncated` says when there were more, or when
the page or fact window was full.

## Timeline

`gbrain entity-timeline <slug>` lists the entity page's timeline entries,
timeline entries on other pages that name the entity, and the entity's dated
facts, oldest first. A fact that a newer fact replaced has `status:
superseded`, one past its `valid_until` has `status: ended`; forgotten
facts are left out. `--after` and `--before` take YYYY-MM-DD dates.
`limit` (default 50, at most 200) keeps the newest events, and `truncated`
says when older ones were left out. For one page's own timeline rows, use
`gbrain timeline <slug>`.

## Who sees what

A local CLI call reads everything. A remote MCP caller reads through the
same rules as its page and fact reads. Pages it cannot read (private pages,
pages limited to other readers, quarantined pages) and facts that are not
`world` visibility never contribute a value, citation or event. A
slug-bound connection only sees pages under its prefixes, and facts taken
from pages outside them are left out.

## Pinned questions

Pinned answers use the same paragraph citations and attributes: a sentence
whose cited paragraph is unchanged but which newer evidence contradicts reads
stale with reason `contradicted` and the conflicting citations
([pinned questions](pinned-questions.md#contradicted-sentences)).
