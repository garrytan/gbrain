# Entity-scoped facts: a different answer per client

When the same question has a different answer for each customer ("what price
did we quote?"), save each answer as a fact about that customer. gbrain stores
the customer on every fact (`entity_slug`), and recall for one customer reads
only that customer's facts, so client A's price never shows up when you ask
about client B.

**Say to your agent:** *"Remember that we quoted client-a-example $5,000 a
year and client-b-example $10,000. When I ask about a client's price, recall
that client's facts, not all prices."*

## Walkthrough

The output below is from a keyless PGLite brain (no embedding provider), so the
question ranking runs on keywords and says so.

**1. Each client has a page.** Pass `entity` as the page slug with its folder.
A name without a folder must match exactly one page: `--entity Client` here is
refused with `entity_unverified` and both client slugs as candidates, and
nothing is saved.

```bash
printf -- '---\ntype: company\ntitle: Client A Example\n---\nA prospect.\n' | gbrain put companies/client-a-example
printf -- '---\ntype: company\ntitle: Client B Example\n---\nA prospect.\n' | gbrain put companies/client-b-example
```

**2. Save each price with its client.**

```bash
gbrain remember 'Quoted annual price is $5,000'  --entity companies/client-a-example --provenance "pricing call 2026-10-20"
gbrain remember 'Quoted annual price is $10,000' --entity companies/client-b-example --provenance "pricing call 2026-10-21"
```

Over MCP it is `remember {fact, entity, provenance}`. Each fact becomes a row
in the client page's `## Facts` table, so it lives in that page's file
([anatomy of a page](page-anatomy.md#facts-and-takes-fences)).

**3. Ask about one client.**

```text
$ gbrain recall companies/client-b-example
📌 id=2 [default] [companies/client-b-example] Quoted annual price is $10,000 (fact, conf 1.00)

$ gbrain recall "Client A Example"
📌 id=1 [default] [companies/client-a-example] Quoted annual price is $5,000 (fact, conf 1.00)
```

`recall {entity}` reads that entity's facts only; the name resolves to the
page by slug, title or alias. Add `question` to rank within the client's facts
(`gbrain recall --entity companies/client-a-example --question "annual price"`
returns the $5,000 row alone).

## Names that look alike

A fact stays with the name you save it for. `dana-example.md` is a file and
"Dana Example, MD" is a person; `C`, `C++` and `C#` are three names. Each keeps
its own facts, also when a page for one of them is added later.

When `remember` can't tell which page a name means, it saves nothing, lists the
pages and shows the `entity` value for each. A page outside the entity folders
is written with a leading slash: `--entity /guide-md`.

A name with a folder in front is a page address: `projects/C++` means the page
`projects/c`.

Facts saved before this rule keep the key they had. `gbrain recall "C++"` finds
the old facts saved for `C++`, and also those saved for `C`, because both were
stored under `c`. Save new facts and they stay apart.

## When no client is named

`recall {question}` with no entity ranks every fact the caller can read. Today
the result is one flat list, and each row carries its `entity_slug`:

```text
$ gbrain recall --question "annual price"
Facts (ranked by relevance to the question):
  #3 [fact] [default] Standard annual price is $10,000 unless a client has its own quote — pricing policy 2026-10-01 (relevance 0.67)
  #2 [fact] [default] (companies/client-b-example) Quoted annual price is $10,000 — pricing call 2026-10-21 (relevance 0.67)
  #1 [fact] [default] (companies/client-a-example) Quoted annual price is $5,000 — pricing call 2026-10-20 (relevance 0.67)
note: fact ranking degraded (keyword_only_embedding_disabled)
```

gbrain does not merge different claims: each row names its client
(`entity_slug` in `--json` and MCP results), and a row with `entity_slug: null`
was saved with no entity. The same claim saved for several entities can come
back as one row; it then lists every entity in `entity_slugs` with a
`collapsed_count`. Choosing between them is the agent's job, so the agent should:

1. Name the client whenever the conversation is about one, and call
   `recall {entity}`.
2. When no client is named, read `entity_slug` on each row and answer per
   client, or ask which client the person means. Never quote one client's row
   as the answer for another.

Remote (MCP) callers see `world` facts only, so a fact saved `--visibility
private` never reaches them.

## A default for everyone else

A rule like "the standard price is $10,000 unless a client has its own quote"
belongs on a page of its own, so it lives in a file and recall can read it by
name:

```bash
printf -- '---\ntype: concept\ntitle: Pricing policy\n---\nHow we price.\n' | gbrain put concepts/pricing
gbrain remember 'Standard annual price is $10,000' --entity concepts/pricing --provenance "pricing policy 2026-10-01"
```

The agent then checks the client first (`recall companies/client-a-example`)
and falls back to the policy (`recall concepts/pricing`) when the client has
no price of its own. gbrain has no built-in "default unless the entity says
otherwise" rule; the two calls are that rule.

Without `entity`, `remember` attaches the fact to a page only when the text
names exactly one entity page (`entity_inferred: "mention"`; `--infer-entity
false` turns that off). A fact that ends up with no entity, or with an entity
slug that has no page, still saves and still shows up in question recall, but
it has no file to live in: its only copy is in the database
([where your memory lives](where-your-memory-lives.md)). Create the page first.

<a id="facts-about-connector-pages"></a>
A fact about a page a connector writes is also in the database only. These are
the contacts, events and mail threads of Google, GitHub issues and pull
requests, meetings, Slack days, iMessage chats, Apple Contacts and published
works. The connector rewrites such a page from the service, so gbrain adds no
facts to its text or its file. This holds for facts you save and for facts
gbrain finds itself.

- The reply says so: `database_only: true` and a `note`. `recall`, `forget` and
  a replacement work as usual.
- Rebuilding the brain from its files loses these facts. A
  [database backup](memory-boundaries.md#full-backup) keeps them. After a
  rebuild gbrain can also find a claim again that you had forgotten, if the
  source still states it.
- A `## Facts` table that an earlier version put on such a page stays, and is
  still read. `forget` and a replacement strike its rows as before. If a row of
  it was so far only in the database's copy of the page, it goes into the file
  when the connector next rewrites the page. Git history keeps the old text of a
  file, also after a purge.
- A fact that waited on `memory/unattributed` for its page moves into the
  database once a connector writes that page.
- A labelled-only member doesn't read these facts, also not with
  `gbrain access members-read-lineage on`: such a member reads only facts from
  a table on a page that names them.
- To have a fact in a file, save it about a page you wrote yourself.

The reply tells you when that happened. A fact that landed on a page names it
in `page`. A fact saved for an entity with no page has no `page`, and its
`write_through` reads `{"written": false, "skipped": "entity_page_missing"}`;
each item of an `items` batch says the same for itself. If the brain's pages
are in a Git repository, the reply also carries an `entity_page_missing`
notice whose step is `ask_user`: tell the user the fact is saved in the
database only and ask whether to create a page for the entity (its
`user_message` says this); if they agree, its fix is the `put_page` call that
creates the page. Once the page exists,
the next maintenance cycle (`gbrain dream`) writes the facts saved under its
slug into the page's Facts table and its file. Facts saved under a bare name
stay where they are, because the page may be about someone else of that name:
recall still finds them, `gbrain doctor` counts them, and
`gbrain repair facts-rehome` lists them with the page each may be about and
moves them once the user agrees. An old slug that only one page ever had names
that page, so a fact saved under it is filed there. If another page has had the
slug too, the slug names the page that holds it now, if any, and a fact that may
be about either is written to neither; the repair lists it as `old_slug_reused`
([repair runbook](../reference/repair-runbook.md#facts-rehome)). When a bare
name was a page's name before a rename, the notice names that page and asks
whether the fact is about it. On a source whose pages are
canonical in Git (`canonical: git`), the fact is not left in the database
alone: it is committed to Git as a row of `memory/unattributed` whose `entity`
column names the entity, before the reply returns. The reply then names
`page: memory/unattributed`, `persistence: {"mode": "filesystem"}` and
`write_through: {"written": true, "held_for": "<entity>"}`. Once the entity
has a page, the next maintenance cycle moves the row into it in one commit
and strikes the held row (`moved to <entity>`; a restricted page's held row is
removed instead); a page kept out of Git does not take it, and the run warns
`HELD_FACT_UNMOVABLE`. An entity under a folder access rule is held on its
folder's own holding page instead (`partners/memory/unattributed` for
`partners/acme-example`): the rules covering the entity cover that page by
path, so the fact has exactly the readers the entity's page would have, and a
folder kept out of Git keeps the page database-only. A rule added later moves
the held rows it covers there in its own apply; the shared page's row is then
removed, so the shared page never names the ruled entity. An entity under an
exact page rule is refused with `git_home_required` (reason `facts_lane`):
create its page with `put_page`, then remember the fact again. A fact the
Google loops extraction finds for such an entity is refused the same way and
nothing is stored for it; the loop is still recorded, and the job's log names
the refusal and the page. Forgetting or
replacing a held fact strikes its row too. A brain with no Git
repository gets no notice: there the database is the record, and the fact is
as safe as everything else in it.

## Related

- [Entity recall](entity-recall.md): how gbrain resolves a name to an entity.
- [MCP tool reference: `recall`](../mcp/TOOL_REFERENCE.md#recall) and
  [`remember`](../mcp/TOOL_REFERENCE.md#remember): every parameter.
- [Fence format](fence-format.md): the facts table columns.
