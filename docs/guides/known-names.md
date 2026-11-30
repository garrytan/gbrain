# Known names: the people a brain knows, for a local privacy check

`gbrain known-names --json` (MCP tool `known_names`) returns every name the brain knows a person by: the page title, the
`aliases` in its frontmatter, its declared aliases and its X handle. A tool that is about to publish text (gskills before
it shares a skill) compares that text against the list **on its own machine**. The brain never sees the text, keeps no
copy of the list, writes no file and never logs a name; the request log records the call, not its result.

```bash
gbrain known-names --json                       # every source you may read
gbrain known-names --json --source source-a     # one source
gbrain known-names --json --types person,company
gbrain known-names --json --if-digest <digest> --brain-scope <brain_scope>   # one small reply when nothing changed
```

## What you get

```json
{
  "schema": "gbrain.known_names.v1",
  "brain_scope": "<sha256>",
  "digest": "<sha256>",
  "total_people": 2,
  "complete": true,
  "next_cursor": null,
  "people": [
    { "slug": "people/alice-example", "source_id": "source-a",
      "names": [ { "text": "Alice Example", "kind": "title", "single_token": false },
                 { "text": "Ali", "kind": "alias", "single_token": true },
                 { "text": "@alice_ex", "kind": "handle", "single_token": true } ] },
    { "slug": "people/old-bob-example", "source_id": "source-a", "former": true,
      "names": [ { "text": "Bob Old-Example", "kind": "title", "single_token": false } ] }
  ]
}
```

- **Which pages.** Live person-like pages: each source's schema pack says which types are people (a pack type with
  `aliases: [person]` counts). `types` replaces that with the types you name; `person` in the list still means every
  person-like type, so `person,company` adds companies without dropping anyone. Pages in archived sources, pages a purge
  holds for re-derivation and pages below your trust floor are left out. A retired page (merged into another, superseded,
  an alias page) is kept with `former: true`: its names are former names of a person.
- **Which names.** Text is NFKC-normalized with whitespace collapsed. Names that differ only in case appear once; the
  spelling kept is the first in canonical order, so the same records always give the same list.
- **Canonical order and digest.** People are ordered by `source_id`, then `slug`, by Unicode code point; names by kind
  (title, alias, handle), then text. `digest` is a sha256 over the schema, `brain_scope` and one JSON line per person in
  that order, so it is the same on PGLite and Postgres.
- **`brain_scope`** binds the list to one brain, one caller class (the local CLI, the owner, a member), one source scope
  and one type list. Keep your cache per `brain_scope`.
- **Unchanged.** Send `if_digest` and `brain_scope` from your last complete read: when both still match, the reply is
  `unchanged: true` with no `people`.
- **Pages.** A reply is cut by its encoded size under the connection's response cap. Pass `next_cursor` back as
  `cursor` until `complete: true`. A cursor is opaque (scope, digest, position; never a name). If the list changes
  between pages, the next page refuses `known_names_changed`: start again.

## Where it runs

- **Laptop with `gbrain serve` running (PGLite).** The CLI sends the call to the serve over its private persistence
  socket, so it never fails with `pglite_busy`, even when your shell's model or embedding settings differ from the
  serve's. Only `GBRAIN_SCHEMA_PACK` must match (it decides who counts as a person); when it differs the call refuses
  `known_names_schema_mismatch` instead of opening the brain beside the serve. An older serve without the op answers
  `owner_unavailable`: restart it after upgrading.
- **Thin client.** The call goes to the remote brain over MCP, and the remote answers only from pages your credential
  can already read.
- **Rust engine.** Not supported yet: it refuses `engine_capability_missing` before reading anything.
- **Repo-less brains** work the same as repo brains: the list comes from the database.

The default reads every source you may read. On the CLI, a `GBRAIN_SOURCE` variable or a `.gbrain-source` pin in the
current directory does not narrow it; only an explicit `--source` does. A local MCP (stdio) connection, or a token with
no source grant, reads by default only its default source and the sources federated to it (under a pin: the pinned source
and the sources its binding admits). When another source holds pages, its default read refuses `known_names_unavailable`
(reason `source_bound`) instead of answering for part of the brain: run `gbrain known-names` on the CLI, or pass
`source_id` to check one source on purpose.

## Who may read the list

A bulk list of every readable person name is more than page-by-page reading shows at once, so remote callers need one of:

- the brain owner's own connection (a credential bound to the owner member);
- on a brain that serves one person (no members, no restricted pages), any credential the operator minted from the CLI
  (`gbrain auth create`, `gbrain auth register-client`, the stdio registration). An app that registered itself
  (dynamic client registration) is not one of them;
- the `known_names` scope, or `admin`.

Everything else refuses `known_names_not_granted`. The brain owner grants the scope on the brain host, keeping the
connection's current scopes:

```bash
gbrain auth list                                         # current scopes of a token
gbrain auth rescope --token <name> --scopes read,known_names

gbrain auth clients                                      # current scopes of an OAuth client
gbrain auth rescope --client <client-id> --scopes read,known_names
```

The scope can't be self-registered: dynamic client registration stays capped at `read write`.

If the connection has an operation list (or a starter tool surface) that leaves `known_names` out, the tool looks
missing. `whoami`, which every surface includes, says `features.known_names_v1: true` when the brain has it; the thin
CLI then refuses `known_names_surface_hidden`. `--operations` replaces the whole list, so pass the current list plus
`known_names`, read from `gbrain auth clients` (or `gbrain auth list`):

```bash
gbrain auth rescope --client <client-id> --operations <current operations>,known_names
```

## Member reads

`gbrain known-names --as <member>` reads as that member would. While a serve holds the PGLite brain it refuses
`known_names_owner_busy` instead of waiting on the lock or asking the serve, which answers only as the owner: read
through the member's own MCP connection, or stop the serve. An enforced member CLI (`GBRAIN_ENFORCED_MEMBER`) refuses the
command; members use their MCP connection, where the read policy and the grant above apply.

## Cannot-check codes

Treat each of these as "names could not be checked" and do not publish on the strength of the reply. Also treat any
reply without `complete: true` across all its pages the same way.

| Code | Meaning |
|---|---|
| `known_names_unavailable` | No stored brain identity, a schema pack in scope did not load, one person has more names than fit in one reply, or a source-pinned MCP connection cannot read every source that holds pages (`reason`). |
| `known_names_changed` | The list changed between pages: read again from the start. |
| `known_names_not_granted` | This connection needs the `known_names` scope (above). |
| `known_names_surface_hidden` | The brain has the tool, but this connection's surface or operation list leaves it out. |
| `known_names_owner_busy` | A member read (`--as`) while a serve holds the brain. |
| `known_names_schema_mismatch` | Your `GBRAIN_SCHEMA_PACK` differs from the running serve's. |
| `engine_capability_missing` | The engine (Rust) has no reader for this yet. |
| `owner_unavailable` | The serve or the remote brain runs a gbrain without the op. |
| `sources_not_readable` | An unscoped connection's sources hold no readable page while other sources do. |
| `result_too_large` | The reply did not fit this connection's response cap. |
| `unknown_tool` | The server doesn't offer the tool to this connection. |
