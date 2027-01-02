# Multi-source brains

**A single gbrain database can hold multiple knowledge repos.** Each one
is a `source`: a logical brain-within-the-brain with its own slug
namespace, its own sync state, and its own federation policy. The rest
of this guide walks the three canonical scenarios.

(Sources are the *within-one-database* axis. If you want to connect a
whole separate database — a team-published brain with its own access
policy — that's the *brain* axis: `gbrain mounts add`. See
`docs/architecture/brains-and-sources.md` for the two-axis topology.)

## The three scenarios

### 1. Unified knowledge recall (wiki + gstack)

You have a personal wiki and a `gstack` checkout. Both belong to you,
both are knowledge you want your agent to recall across. When you ask
"what did I learn about X?" you want the best hit whether it lives in
the wiki or in a gstack plan.

```bash
# Register the gstack source, federate so it joins cross-source search
gbrain sources add gstack --path ~/.gstack --federated

# Pin the directory so `gbrain sync` knows which source it's walking
cd ~/.gstack && gbrain sources attach gstack

# Initial sync
gbrain sync --source gstack

# Now `gbrain search "retry budgets"` returns hits from BOTH wiki and
# gstack. Each result includes source_id so the agent can cite properly.
```

Result: wiki pages and gstack plans are separate (different source_ids,
different slug namespaces) but share the search surface.

### 2. Purpose-separated brains (news-desk + essays)

You run two completely different content pipelines on the same backend.
`news-desk` covers company news and founder profiles. `essays` is
personal writing. You explicitly DON'T want them mixed in search — news
content leaking into essay searches is a bug, not a feature.

```bash
# Two sources, both isolated (federated=false)
gbrain sources add news-desk --path ~/news-desk --no-federated
gbrain sources add essays --path ~/writing --no-federated

# Pin each checkout directory
(cd ~/news-desk && gbrain sources attach news-desk)
(cd ~/writing && gbrain sources attach essays)

# Sync each independently
gbrain sync --source news-desk
gbrain sync --source essays
```

Result: searching from neither directory returns the `default` source
(your main brain). Searching from inside `~/news-desk` returns only
news-desk hits. Searching from inside `~/writing` returns only essays.
Federation is opt-in, not leaked.

To search across every source explicitly on demand (trusted local CLI;
`--source` takes exactly one id):

```bash
gbrain search "tech layoffs" --source-id __all__
```

### 3. Mixed (wiki federated + sessions isolated)

Your main wiki is federated with a few trusted sources. Your session
transcripts (`gbrain transcripts` ingests them) land in a separate
isolated source so they don't dominate every search result.

```bash
# Federated sources
gbrain sources add gstack --path ~/.gstack --federated

# Isolated source for session transcripts
gbrain sources add sessions --path ~/.claude/sessions --no-federated
```

## Resolution priority

When any command needs to pick a source, gbrain walks this list (highest
first):

1. Explicit `--source <id>` flag.
2. `GBRAIN_SOURCE` environment variable.
3. `.gbrain-source` dotfile in CWD or any ancestor directory.
4. A registered source whose `local_path` contains the CWD (longest
   prefix wins for nested checkouts).
5. The brain-level default set via `gbrain sources default <id>`.
6. The seeded `default` source.

If the source that step 3, 4 or 5 names was archived or removed, commands
and the stdio MCP server refuse with `unknown_source` and don't move on to the
next step. The error says which setting names the source. Bring the source back
with `gbrain sources restore <id>`, or change that setting: for the brain-level
default, `gbrain sources default <id>` or `gbrain config unset sources.default`.
An agent can still call `whoami` and `sources_list`, and tools that name a
source in the call work.

So inside `~/.gstack/plans/` on a brain that pinned `gstack` to
`~/.gstack` via `.gbrain-source`, `gbrain put` implicitly writes to
the `gstack` source. Otherwise, a put uses the source selected by routing.
A put run from inside a source's checkout counts as naming that source, the
same way a flag, `GBRAIN_SOURCE` or a `.gbrain-source` file does: it writes
there and is never refused for it. If nothing named or implied a source (no
flag, env, dotfile or checkout) and the put goes to the brain default or to
the only git source, then a trusted local put whose target has no row for the
slug, while exactly one other source readable by the local writer holds it
live, is refused with `invalid_params` (`detail: slug_in_other_source`),
including with `--force`. Repeat the same put with `--source-id <holder>`
to target the existing page, or name the intended target explicitly to
create a separate copy. `gbrain put-pages` applies the same check to each
page (a refused page is reported in the receipt and the other pages are
still written). Unsourced local `edit_page`, `append_page`, and
`begin_page_upload` (mode `create`, plus `replace` or `append` when the
target page is absent live in the implicit source) and `commit_page_upload`
apply the same check; for `edit_page`, `append_page`, and non-create
`begin_page_upload`, it also refuses when multiple other readable sources hold
the slug live so you can name the canonical target (`--source-id` for
`edit`, `--source` for `append`). `commit_page_upload` takes no
source of its own, so to commit a deliberate separate copy name the source
again with the global `--source <id>` flag. A commit writes to the source
fixed when the upload began, so running it from inside a source's checkout
does not count as naming a source; only the flag, `GBRAIN_SOURCE` or a
`.gbrain-source` file does.

Over MCP the check is narrower. A `put_page`, `put_pages`, `capture` or
`begin_page_upload` (mode `create`) without `source_id` is refused with the
same `detail` when the write source has no page with that slug and the caller
can read a private page with it in another source: one marked private, or any
page in a [private source](#private-sources). Otherwise an agent that reads a
private page and saves it back would leave an open copy in the shared source.
To change the page, repeat the call with `source_id` set to the source the
refusal names, over a connection that may write there. For a separate page,
pass the write source as `source_id`. An open page in another source stops
nothing, and a caller who can't read the private page isn't told about it.

In addition, an unsourced local mutating CLI command (`put`, `edit`,
`append`, `call`, `correct`, `rules approve`, `rules retire`,
`questions pin`, or `sync`) run from a secondary clone (full or sparse) that
shares a normalized Git `origin` with a registered canonical source—and
explicit-path `gbrain sync --repo`, `gbrain import`, or `sync_brain` with
`repo` targeting such a clone or linked worktree—refuses before writing with
`invalid_params` (`noncanonical_sparse_checkout` or
`noncanonical_duplicate_checkout`). Ordinary non-sparse linked code-repo Git
worktrees and read-only, code, or storage-manifest mirror sources stay
unblocked when resolving from the ambient working directory; `gbrain import
--allow-noncanonical-root` overrides the check deliberately.

## Private sources

A private source is one whose Git repository belongs to one person. On a
[git-canonical](git-canonical.md) source gbrain keeps private pages out of
Git, because others may be able to read the repository. In a private source it
commits them like any other page:

```bash
gbrain sources set-private private-notes --to owner --dry-run
gbrain sources set-private private-notes --to owner
```

`--to` takes `owner` (the brain's owner) or a member ID, and is stored as
`config.private_to`. What it changes:

- **Files and commits.** New and changed private pages get a file and a
  commit, and are pushed when the source pushes. Everyone who can read that
  repository can read them, so check who has access to it first.
- **Pages saved earlier** have no file yet.
  `gbrain sources canonical <id> --to git --dry-run` lists them, and the same
  command with `--apply` adds them.
- **One person, two pages.** When a person or project has a page under the same
  name in the private source and in one other source, `recall` gives the facts
  of both, each with its `source_id`, as far as the caller may read them.
  Between other sources the same name still counts as two different people
  until you link them with `entity_identity_link`.
- **Not who reads through gbrain.** It grants no access. The private mark on
  each page still decides who gets it.

`default`, a federated source, a read-only mirror and a second private source
for the same person are refused. A private source can't be federated, and one
that was archived comes back unfederated when you restore it.
`--off` turns it off: files and commits stay, and the next change to a private
page takes its file out of the repository again. Earlier commits keep the
text.

## Move a page to another source

`gbrain pages move` takes a page out of one source and puts it into another
source of the same brain, file and all:

```bash
gbrain pages move notes/plan --from default --to private-notes
gbrain pages move notes/plan --from default --to private-notes --apply --expect <hash>
```

The first command only shows what would move and prints the second. It runs on
the machine that holds both checkouts, with managed writes on, for up to 200
pages at a time.

Don't move a page by hand, by saving a copy and deleting the original: its links,
versions, takes and facts stay behind, and `gbrain delete --purge` can't be undone.

**What goes along.** The page keeps its ID, so its links, tags, timeline,
takes, versions, chunks and vectors stay attached, and nothing is embedded or
paid for again. Its facts move, those gbrain read out of its text included, and
so do the atoms and life events gbrain made from this page alone. A fact you withdrew stays withdrawn in both
sources. The file goes to the other repository byte for byte, and each
repository gets its commit.

**What stays.** Facts that other pages hold about it stay with those pages;
if the page is private, they are marked private, so its move doesn't open them.
The owner's kept copies of an earlier deletion stay listed under the old source,
and a purge of the moved page erases them too.
The old repository's earlier commits still contain the text, and so does
every copy of that repository: a move tidies up, it doesn't take back what
somebody already has.

**If it is interrupted.** The page is always whole in one of the two sources.
Run the same preview again: it shows a move that was started and not finished,
and `--apply` finishes that one instead of starting another.

**Who can read it.** A move opens nothing. When a page is private only because
of the page it was made from, and the two get separated, it gets
`visibility: private` first. A page that leaves a private source gets that mark
too, and so does a page that would get new readers: the new source is federated
and the old one isn't, the old one belongs to one member, or a connection may
read the new one and not the old one. The preview says who they are, and a move
stops when somebody gets access after it. `--open`
moves the page without the mark; what the old source remembers about it besides
the page then stays there. Between two sources with the same readers nothing
is marked.

**Facts saved later.** When you save a fact in another source about somebody
whose page here is private or limited to some people, `remember` saves it private and says so. To keep it
with the page, pass this source as `source_id`; to share it, pass
`visibility: "world"`. `gbrain repair visibility --class other-source` lists the
open facts other sources already hold about such pages.

**Links.** Pages in a private source link to pages in the default source as
usual. A link from a page in the default source to a moved page disappears
from the graph the next time that page is saved, unless
`link_resolution.cross_source` is on.

**What it refuses,** with the reason and the way out: a page whose move the
other way isn't finished, a name that is taken in
the other source (also by a page deleted less than 72 hours ago), a file with
changes that aren't imported yet, a path the other repository ignores, a page
that only some readers may read (`readable_by` or an access rule), a source
that is all the owner's (`owner_only`), a text erased there for good with `--purge`, and a page
over 1 MiB.

**The way back** is the same command with the two sources swapped, plus
`--open` for a page that everyone could read before. The output of `--apply`
prints it. Two things don't come back by themselves. Facts about an open page
that aren't on the page stay in the private source, and the preview counts
them. Facts on other pages that were marked private stay private.

If the old file was edited while the page moved, it stays where it is and the
command says so. If gbrain stops halfway, the page is already complete in its
new source, and the old file is removed when the writer runs again. If that
fails, the command says so: run it again before the next sync, which would read
the old file as a new page.

## Federation flag

Every source row stores `config.federated: boolean` in its JSONB config.

| Value | Meaning |
|-------|---------|
| `true` | Source participates in unqualified `gbrain search "X"` results. |
| `false` or unset | Source only searched when explicitly named via `--source <id>` or qualified citation. |

A new source added without `--federated` or `--no-federated` is federated on
a brain only you use (`access.serves` is one, `brain.audience` reads personal,
and you are not on a thin client). On a shared brain it stays unset, and
`sources add` and `sync --source <id>` print a `source_not_in_default_search`
notice whose fix is `gbrain sources federate <id>`, marked `ask_user`: it asks
whether the source should be shared with every connection that reads default
search, and a source meant to stay private (a member's personal source, say)
needs nothing. Sources you added before this change keep their setting.

The seeded `default` source is `federated=true` so single-source brains
behave as you'd expect — every page appears in search.

Flip later with `gbrain sources federate <id>` / `unfederate <id>`. Federating
a source (or restoring it, which re-federates any but a private source) lets every connection with no
source grant read it (except a key bound to another member when the source is
someone's personal source; see below), including pages a member-bound credential wrote there
without `readable_by`. The command still federates, and it lists the pages a
remote token or OAuth client wrote there without readers (count, a few slugs
with the member each credential is bound to now, `pages_exposed` under `--json`)
with `gbrain access who-can-read` to check one and `gbrain access rule add` to
keep a folder to its member.

### An unscoped connection whose sources hold no pages

A remote token minted without `--sources`, or an agent stdio connection with
no binding, has no source grant: it reads the `default` source plus every
federated source. Because a new source is not federated, a brain whose pages
all live in such sources would answer that connection's every search with an
empty result that reads like a clean miss.

So an unscoped `search`, `query`, `recall` or `list_pages` from such a
connection that comes back empty is refused with `sources_not_readable` when
the sources it reads hold no page that every reader of the source can read (for `recall` and `query`, no active world fact either)
while other sources on the brain hold pages. Quarantined pages count on neither
side, and neither do pages kept to named readers (a member's own pages
included) or private pages, so a member can be refused while its own pages
sit in `default`. The check is one yes/no about the whole brain, independent of the query:
whether another source holds pages. It never says another source matches the
question, and it never names a source or page the connection cannot read. Its fix is host-side: the
user picks the source these connections should read and the brain host runs
`gbrain sources federate <source>`, or grants the connection its sources
(`gbrain auth rescope --token <name> --sources <ids>`).

Nothing else changes. A read whose sources hold pages but match nothing
answers empty, as does a brain where no source holds a page. A token granted
sources, an OAuth client, a bound connection and a read that names
`source_id` or `source_ids` are never refused: the refusal only ever stops a
call, never widens what it reads. Federating a source never shows its
`visibility: private` pages to a remote connection.

On a brain that is not managed, `gbrain sources add` without `--federated` or `--no-federated` warns on stderr that the new source is not federated, and
when the sources an unscoped connection reads hold no page it also prints the
next step on stdout (`next: gbrain sources federate <id>`), and as `next`
(`command`, `argv`, `why`) under `--json`. A managed brain's `sources add`
prints its lifecycle receipt instead, without the warning or the next step.

### Explicit reads from a bound agent connection

An agent connection started with `GBRAIN_SOURCE=<id>` (or inside a
directory pinned by `.gbrain-source`) is bound to that source. Its
unqualified reads stay on the bound source. It may still name another
source in an explicit `source_id` read (`search`, `query`, `get_page`,
`list_pages`, `resolve_slugs`, `recall`, `get_links`, `get_backlinks`,
`traverse_graph`) when that source is
`federated=true`; the result holds only the named source's rows. Writes
still go to the bound source only.

| Refusal hint | Why | Fix (on the brain host) |
|--------------|-----|-------------------------|
| `<id> is not federated` | The named source is not federated. | `gbrain sources federate <id>`, or start the connection without the binding. |
| `<id> opted out of federation` | The named source was unfederated. | `gbrain sources federate <id>` if it should be readable from other sources. |
| `<bound> opted out of federation …, so it reads no other source` | The bound source itself is isolated (`federated=false`), so it never reads another source. | `gbrain sources federate <bound>`, or start the connection without the binding. |
| `Your token is not granted <id>` | An HTTP token or OAuth client whose grant does not include the source. | `gbrain auth rescope-client <client_id> --federated-read <ids>` for an OAuth client; `gbrain auth rescope-token <name> --sources <ids>` for a legacy bearer token. |

`search_by_image`, `open_loops` and the code-intel tools keep their stricter
rule: an explicit `source_id` must be inside the connection's own source or
grant.

### Narrow one request with `source_ids`

`search`, `query`, `recall`, `memory_recall` and `list_pages` take `source_ids`, a list of
source ids (CLI: `--source-ids source-a,source-b`). The request reads only
those sources:

- Each id is checked exactly like an explicit `source_id`. A remote agent
  naming a source outside its grant gets `permission_denied` (`scope_denied`
  from `recall`) for the whole request, and a removed or archived source gets
  `unknown_source` (`not_found` from `recall`). So the
  list can narrow a request but never widen it.
- Omitting `source_ids`, or passing `[]` or a blank string, reads every
  source the caller can read, as before.
- With `source_id` as well, the request reads the sources in both
  (`source_id: "__all__"` keeps the list). If none are left, nothing is
  searched: the result is empty with an `empty_retrieval` notice, never a
  fallback to the wider scope.
- `__all__` and malformed ids in the list are `invalid_params`.
- On the starter surface, `recall` and `list_pages` accept `source_ids` but
  leave it out of their listed schema to keep the tool list small; harness
  code sets it, and `request_tools` returns the full schema.

Every part of the request reads the narrowed sources: keyword, vector and
title matches, other names, entity anchoring, saved facts, the CRAG re-run,
think escalation and evidence delivery; on `recall`, every fact arm and the
page-search arm.

**Say to your agent:** *"Search my brain for the acme-example renewal, but
only in source-a."*

### A bot acting for many members

A shared brain often holds one source per member or project, with one bot
answering for several people. Give each member their own token, granted only
the sources that member may read, and send each member's requests with that
member's token. This is the supported production setup today: one
`serve-http` API key per member, each with its own source grant. The server
never learns who is asking from the request itself.

```bash
gbrain auth create bot-alice-example --member alice-example
gbrain auth rescope --token bot-alice-example --sources source-a
# OAuth client instead of a bearer token:
gbrain auth rescope --client <client_id> --sources source-a --member alice-example
```

Once the brain has two or more enabled members (or config `access.serves` is
`several`), a remote read through a token, OAuth client or stdio server bound to
no member is refused with
[`requester_scope_required`](write-refusals.md#requester_scope_required), and
`gbrain auth create` refuses an unbound token. A connection that existed when the
brain started serving several people reads for 14 more days, with a notice on
every answer (`_meta.access.requester_scope`) naming the date and the command that
binds it. Bind every member's token with `--member`. A brain for one person sees
no change, however many sources it holds.

The token's grant is the security boundary: the server scopes every call to
the grant of the token that made it, whatever the call's arguments say.
`source_ids` is a convenience inside that boundary. A bot holding one token
granted several sources can pass `source_ids` to keep one request to the
current member's sources, but a prompt-injected or buggy bot can omit it, so
it does not separate members who must not see each other's pages. Use
per-member tokens for that, and `source_ids` to narrow further.

A trusted system that names the person on each call (QM's `x-qm-actor`) can
share one client instead: grant it every member's source and bind each source
to its member (`gbrain access member source add alice-example dm-alice-example`).
An attested call then reads the grant minus sources bound to other members,
and so does a key bound to a member other than the owner that has no source
list. Binding never adds a source to a grant
([QM guide](qm.md#each-persons-own-sources)).

### Lay out sources by who may read them

Source grants are the coarse boundary: without page readers, two pages in one
source are readable by exactly the same tokens. Inside one source, a page that
names readers in frontmatter `readable_by` is read only by credentials bound to
a listed member, and a folder rule (`gbrain access rule add`) does the same for
a whole prefix ([Model C](../tutorials/company-brain.md#two-scoping-models-pick-the-one-that-matches-your-shape));
both only narrow a grant, never widen it. Either way, put content in sources by
who may read it, before any member's bot connects:

- **One source per channel, team or member.** Give a channel's pages a source
  of their own (`channel-a`), a team's documents theirs (`team-a`), and each
  member a private one (`private-alice-example`). Content everyone may read
  goes in a shared source (`public`).
- **One grant per member.** Grant each member's token or client every source
  that member may read, and nothing else:

  ```bash
  gbrain auth rescope --token bot-alice-example --sources private-alice-example,channel-a,team-a,public
  gbrain auth rescope --client <client_id> --sources private-alice-example,channel-a,team-a,public
  ```

  The first id is the token's write source, so a member's saved memories land
  in their own private source. Keep that source unfederated: federating it
  later makes the pages already written there readable by every credential
  without a source grant, since they carry no `readable_by`.

  To let a member's key read every shared source without listing each one,
  and without re-granting it when a source is shared later, give it a write
  source and turn on the read-shared switch:

  ```bash
  gbrain auth create bot-alice-example --member alice-example --sources private-alice-example --read-shared on
  gbrain auth rescope --token bot-alice-example --read-shared on
  gbrain auth register-client client-alice-example --grant-types client_credentials --scopes read --source private-alice-example --member alice-example --read-shared on
  ```

  It reads its listed sources plus `default` and every federated source,
  never a guest source or (unless it is the brain owner's key) another
  member's own source, and it still writes
  only to its write source. Private pages and private facts stay closed in a
  source the key reaches only through the switch. A token needs a source
  list (`read_shared_needs_source`): a token with no `--sources` already reads
  every shared source. To narrow a switched key to no source, turn the switch
  off in the same command (`--sources none --read-shared off`).

  A credential bound to a member (`--member`) whose write source is `default`
  (a token with no `--sources` or with `--sources default`, or an OAuth client
  left at its registration default) or a federated source writes where every
  credential without a source grant reads. A page such a credential creates is therefore written
  with `readable_by: [member:<id>]`, readable only by that member (and the
  local CLI); rewriting it without `readable_by` keeps those readers, and the
  member shares it by naming readers (`readable_by: [alice-example,
  group:team-a]`). An edit to an existing page that names no readers leaves it
  shared. A member's credential may add readers to a page and take itself out,
  never anyone else: only the owner's credential does, or a member's in a
  source bound to that member (`gbrain access member source`). `POST /ingest` refuses such a credential. Pages derived from such a
  page (extracted atoms, chronicle events, `derived_from` pages, and a
  synthesized concept that uses it) are readable by no remote caller, the
  writer included. A page teammates should read (a shared `people/` or
  `companies/` page, or a page in a folder a rule scopes to a group) names its
  readers when it is created; otherwise the first member to create a slug
  keeps it, and every other remote credential writing that slug gets
  `page_not_found` until the operator adds `readable_by` on the brain host.
  Before this release those
  pages named no readers, so other members and unbound tokens read them:
  check pages a member wrote with `gbrain access who-can-read <slug>` and add
  `readable_by` on the brain host to any that should stay private.
- **Let each member read their own private pages (optional).** Remote
  reads hide every `visibility: private` page by default, even in a granted
  source. To let a member's agent read the private pages in the sources its
  grant names, and no others, opt that token or client in:

  ```bash
  gbrain auth rescope --token bot-alice-example --private-pages granted-sources
  gbrain auth rescope --client <client_id> --private-pages granted-sources
  ```

  A token with no source grant, a federated source the grant does not name,
  and a request's `source_ids` never add a source. The grant applies to
  search, query, recall, entity and the page, chunk, version, timeline, link
  and graph reads; `context_pack`, `delta`, `think`, recorded-time reads
  (`known_as_of`) and writes keep hiding private pages even in a granted
  source, so a page the agent can open may read as missing there. In a
  named source the grant also opens pages with a privacy alias (`access`,
  `confidentiality`), atoms, concepts and events derived from private or
  unknown origins, and pages whose declared lineage is private; pinned
  questions stay owner-only. `--private-pages none` hides them again on the
  next request, and `gbrain auth list` shows each token's setting. A harness
  token rotation (`gbrain setup`, `gbrain bootstrap harness`) does not carry
  the grant; it prints the rescope that grants it again.
- **Let a member's agent read private facts (optional).** Facts saved
  `private` stay hidden from remote reads by default. `gbrain auth rescope
  --token bot-alice-example --private-facts granted-sources` (or `--client
  <client_id>`) lets that one credential read them in the sources its grant
  names, and no others. It never opens a fact held on, provenanced from or
  about a private, `readable_by`, folder-ruled, quarantined or member page, a
  fact with no page to check, or a transcript fact; `context_pack`, `delta`
  and writes stay world-only. `--private-facts none` turns it off on the next
  request. Details: [MCP administration](../mcp/ADMIN.md).
- **On a personal brain, name the owner instead.** `gbrain access owner set
  <member>` lets every credential bound to that member read the private pages
  in all the sources its grant reads. What each designation means for each
  caller: [access designations](access-designations.md).

> **Warning: one shared source has no boundary inside it.** A bot that answers
> everyone with one unscoped token over a single source exposes everything in
> that source to every requester. Neither `source_ids` nor a search limit can
> narrow a read inside one source: `source_ids` chooses whole sources, and a
> limit only shortens a ranked list, which can still start with a page the
> requester should not see. Semantic search makes this more visible, because
> it returns related pages that a keyword search would not match. Split the
> content into sources first, then grant per member.

### Links, backlinks and the graph across sources

`gbrain links`, `gbrain backlinks` and `gbrain graph` (MCP: `get_links`,
`get_backlinks`, `traverse_graph`) read the same sources as `search` for the
same caller:

| Caller | Unqualified read | `--source <id>` / `--source-id <id>` | `--all-sources` |
|--------|------------------|--------------------------------------|-----------------|
| Local CLI, source not pinned | Every federated source: one read per source, merged | That source | Every source |
| Local CLI, pinned by `--source`, `GBRAIN_SOURCE` or `.gbrain-source` | The pinned source | That source | Every source |
| Remote agent with no source grant | Every federated source | A federated source | Every federated source |
| Remote agent with a grant | Its granted sources (never wider) | A granted source | Its granted sources |

```bash
gbrain backlinks companies/acme-example                     # resolved scope
gbrain backlinks companies/acme-example --source business   # one source
gbrain links people/alice-example --all-sources --json      # every source
gbrain graph people/alice-example --depth 2 --all-sources
```

Each call returns at most 500 rows (`--limit N`, up to 5000), merged across
sources and identity members in link order before the cut. When more match, the
last row carries `truncated: true` and `next_cursor`; continue with
`--cursor <next_cursor>` and the same flags, or pass `--all` to page through
every row.

`get_links` keeps working as an alias of `links`. Passing `--source` together
with `--source-id` or `--all-sources` is an error. A source that does not exist
or is archived answers `unknown_source`; a remote agent naming a source outside
its grant or federated set gets `permission_denied` with the fix, even when that
source is archived. Private pages stay hidden from remote agents exactly as in
`search`.

Graph output carries source ids: each `gbrain graph` node has `source_id`, and
each edge returned to agents has `from_source_id` / `to_source_id`. The same slug
in two sources is two nodes or two edges.

When a local unqualified read finds nothing but the page has links in a source
outside the read (a non-federated source), the CLI prints the per-source counts
and the exact rerun command on stderr, for example
`gbrain backlinks companies/acme-example --source priv`; stdout stays the empty
result and `--json` prints no hint. Remote agents never get this hint, so a
source they cannot read stays indistinguishable from an empty one.

On a thin-client install the link commands send an ambient `GBRAIN_SOURCE` or
`.gbrain-source` binding as `source_id`, so they are narrowed the same way
`search` is. An empty narrowed result says which binding scoped it and prints
the `--all-sources` rerun command. If the brain host is older and ignores
`source_id` or `--all-sources`, the command fails with "the brain host does not
support … upgrade the host" instead of printing an unscoped result. Hosts that
predate unknown-parameter warnings cannot be detected; upgrade the host first.

**Say to your agent:** *"Show me everything that links to acme-example across my sources."*

**Say to your agent:** *"Which pages does alice-example link to in the business source only?"*

## Commands

The most-used subcommands (run `gbrain sources --help` for the full,
always-current reference — it also covers `status`, `current`,
`set-cr-mode`, and the `push`/`pull` durability surface).

Changing the contextual retrieval mode, per source with `gbrain sources
set-cr-mode <id> <mode>` or brain-wide with `gbrain config set
search.contextual_retrieval <mode>`, does not restamp existing pages: each
keeps the mode recorded when it was imported, and the new mode applies to
pages imported from then on. Both commands print this after the write, with
`gbrain repair contextual-mode [--source <id>] --apply` for pages that have no
recorded mode (preview it first without `--apply`; see
[repair](repair.md)).


```
gbrain sources add <id> --path <p> [--name <n>] [--federated|--no-federated] [--force] [--json]
                               Register a source. id: [a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?
                               --path must be a git repo (or a subdirectory of one) — see
                               "The git requirement for --path sources" below. --force
                               registers a plain directory: sync imports its files without
                               Git, and a file removed from it keeps its page.
gbrain sources add <id> --url <git-url> [--pat-file <p>] [--clone-dir <path>] [--no-harden]
                               Clone + register a remote repo in one step; auto-hardens
                               for durability when a PAT is provided (see "Durability" below).
gbrain sources list [--json]   List all sources with page counts + federation state.
gbrain sources archive <id> [--dry-run|--preview] [--json]
                               Soft-delete: hide from search and from every read
                               (API tokens included); its data stays stored until
                               you purge it. Prefer this over `remove`.
gbrain sources restore <id>    Un-archive, at any time. `gbrain sources archived` lists them;
                               `gbrain sources purge [<id>] [--dry-run|--preview] [--confirm-destructive] [--keep-storage] [--json]`
                               permanently deletes a specific archived source or all expired archives
                               (and tears down local durability hooks/cron) —
                               except sources still referenced by a registered OAuth client
                               (reported as `Blocked:`, sweep continues); revoke or rescope
                               the client (`gbrain auth revoke-client <id>`) and re-run.
gbrain sources remove <id> [--confirm-destructive] [--dry-run|--preview] [--keep-storage]
                               Permanently cascade-delete a source (pages, chunks,
                               timeline, attached files in the file storage). Shows
                               an impact preview first. --keep-storage leaves the
                               stored files and a clone gbrain made.
gbrain sources rename <id> <new-name>
                               Change display name only; id is immutable.
gbrain sources default <id>    Set the brain-level default.
gbrain sources attach <id> [--dry-run|--preview] [--json]
                               Write .gbrain-source in CWD (like kubectl context).
gbrain sources detach [--dry-run|--preview] [--json]
                               Remove .gbrain-source from CWD.
gbrain sources federate <id>
gbrain sources unfederate <id>
gbrain sources mirror-readonly <id>
gbrain sources mirror-writable <id>
gbrain sources record-origin <id>... --remote|--local [--apply] [--json]
                               Record who added older URL sources (doctor
                               url_source_origin); preview unless --apply. See
                               docs/guides/repair.md#url-source-origin.
gbrain sources refresh <id> [--dry-run] [--resume|--abandon]   Managed brains: fast-forward the checkout and sync.
gbrain sources set-strategy <id> <markdown|code|auto>
gbrain sources set-sync <id> <on|off> [--dry-run] [--expect <on|off>]
                               Include or exclude the source from automatic sync
                               (config.syncEnabled; an explicit gbrain sync --source
                               still runs). --dry-run prints the apply command, which
                               carries --expect; a moved state refuses preview_changed.
                               Off: autopilot cycles work only on pages changed since
                               the last cycle, so a file edited on disk is picked up
                               by the next explicit sync, not by the cycle.
gbrain sources set-extract-atoms <id> <on|off> [--dry-run] [--expect <on|off>]
                               Include or keep the source out of provider-based atom
                               extraction (config.extract_atoms; default on). Off: its
                               pages stay synced and searchable, the cycle, dream
                               --drain and the auto-drain skip it, and doctor counts
                               its pages apart instead of warning. Preview-first like
                               set-sync.
gbrain sources set-private <id> --to <owner|member> | --off [--dry-run] [--json]
                               Say whose private repository the source is, so
                               pages marked private are committed there too
                               (see Private sources above).
gbrain sources rebind <id> [--expect <current-push-urls>] [--yes] [--json]
                               iMessage sources: record a changed push destination
                               for the source's .gbrain-owned/ folder. Previews
                               without --yes; see docs/guides/apple-setup.md#where-the-pages-live.
gbrain sources host-repo <id> --dir <path> [--push-remote <url>] [--dry-run | --expect <plan_hash>]
                               Managed brains: host a new, empty source in a bare
                               repository under <path> (see below). Previews without --expect.
gbrain sources canonical <id> --to git|mixed [--dry-run [--list-out <file>] [--approval-out <file>] | --apply (--expect <hash> | --approved <file>)] [--decisions <file>] [--json]
                               Managed brains: convert a source to git-canonical or back
                               to mixed. Previews without --apply (review list, decisions
                               and approvals: docs/guides/git-canonical.md); the apply prints progress
                               on stderr and, if stopped, where it stopped
                               (docs/designs/GIT_CANONICAL_MEMORY.md#conversion).
```

### Hosted repositories

`gbrain sources host-repo` gives a new, empty source its own bare repository
(`<path>/repo.git`) that people clone and fetch from, and checks it out once
as a linked worktree gbrain owns (`<path>/worktree`), claimed as the source's
canonical worktree like any other. The source becomes git-canonical
(`canonical: git`), so every page write, remote ones included, commits there
through the door before the database indexes it. A pre-receive hook refuses
every push into the repository; `--push-remote` names a repository of your own
that the push effect publishes to once Git durability is enabled
(`gbrain sources writer git-durability <id> --enable`).

It runs only from the trusted local CLI on the brain host. The preview says in
words that the source becomes strict and prints the apply command with its
`--expect <plan_hash>`; a plan that moved refuses `preview_changed`. It refuses
a source that is bound or already has pages (moving existing pages into a
hosted repository is conversion, a later wave), and a directory that is not
empty or sits inside a checkout or another source's directory. On a hosted
source the preview reports the hook and the worktree link, and the apply
reinstalls a missing or changed hook. An agent runs it on a production brain
only with the user's explicit yes, one source at a time.

### Read-only mirror sources

A source whose Git remote is the source of truth (a code or docs repository
you keep current from upstream) can be marked a read-only mirror:

```bash
gbrain sources mirror-readonly <id>
```

On a managed brain, sync then imports canonical metadata (a default title,
type, tags kept in the brain) into the database only and never writes a file
back into that checkout, so `git status` stays clean and the next fast-forward
pull succeeds. A page write into the source (`put_page`, a timeline entry, a
maintenance write) is stored database-only too; its receipt says
`storage: "database_only"` with `write_through.skipped: "mirror_read_only"`.
`gbrain sources list --json` shows `mirror_read_only` per source. Undo it with
`gbrain sources mirror-writable <id>`. Pages created while the source was a
mirror have no file in the checkout and stay database-only. Other writes
resume under the source's usual rules: if a non-default checkout is not
Git-canonical and this host does not commit to it, managed atom writes and
sync's metadata updates still stay in the database (`foreign_checkout`).
Git effects of a mirror's
writes (for example a `forget`) complete as skipped. The flag is off by default.
With `sync.write_through` off, sync keeps that canonical metadata in the
database for every source, mirror or not, and never rewrites a checkout file.

On a brain without managed persistence the flag holds the same way: page
write-through (`sync --full` re-exports, `brainstorm --save`), fact fences,
timeline entries, `forget`, the extract cycle's fence pass and owner trust
repairs leave the checkout untouched and keep the write in the database (a
trust repair is listed `needs_review` instead), reporting `mirror_read_only`
(#7098). The dream cycle leaves such a checkout alone too: its synthesis,
patterns and cycle-summary pages stay in the database, retired pages' files
are kept, and no fallback file is written under `.sources/` inside it (#8935).

A managed brain never pulls inside a cycle. Advance a managed checkout with
one command on its owner host:

```bash
gbrain sources refresh <id>
```

It refuses new writes to every source that shares the checkout until queued
ones finish, fast-forwards it with `git merge --ff-only`, then syncs each of
those sources without pulling. Sources bound to one checkout (for example
`notes/` and `docs/` of the same repository) are refreshed together, because a
merge rewrites files of all of them. `--dry-run` previews the incoming commit;
refusals are listed under
[worktree refresh refusals](write-refusals.md#worktree-refresh-refusals). A
brain that is not managed keeps pulling inside `gbrain sync --source <id>`.

The autopilot cycle syncs the checkout as it is and reports
`upstream_refresh: "skipped_managed"`; `gbrain doctor` (`sync_freshness`) says
"upstream unknown" when the checkout was not fetched in the last 24 hours. See
[`managed_pull_skipped`](write-refusals.md#managed_pull_skipped).

### Code sources: persist the sync strategy

Every sync of a source (`sync --all`, autopilot, the dream cycle, the MCP
`sync` op) uses the strategy stored on the source when the call names none.
Unset, that is `markdown`, which imports only Markdown and deletes the page of
a code file that changes. Record `code` (code only) or `auto` (Markdown and
code) once for a code repository:

```bash
gbrain sources set-strategy api code
gbrain sync --source api --full   # re-classify files unchanged since the last sync
```

`gbrain sources list --json` shows `strategy` per source (`null` when unset).
An explicit `gbrain sync --strategy` still wins for what that run imports, but
on classic sync the stored strategy still decides which pages the source keeps: a narrower
one-off override never soft-deletes a page the stored strategy selects, and a
file removed from Git since the last sync is still retired (a `--full` run
under an override reconciles only the files its own strategy selects). That run does not import those files,
so an edit to one lands when a later sync sees the file change again, or now
with `gbrain sync --source <id> --full`. A source with an
unfinished managed sync run refuses the change (`sync_run_unfinished`) until
the run finishes (`gbrain sync --source <id> --no-pull` resumes it) or is
retired ([managed sync orphans](repair.md#managed-sync-orphans)): that run's
frozen manifest was classified under the old strategy. Connector sources
(GitHub, Google) materialize Markdown and take no strategy.

## The git requirement for --path sources

A plain folder that is not inside any git repository registers as is: sync
imports its files without Git, so there is no git history, and a file you
remove from the folder keeps its page.
[Your files keep every byte](#an-import-keeps-your-files-as-you-wrote-them)
when they are imported. A `--path` inside a git repository
(or a subdirectory of one) needs at least one committed, tracked file under
that path. `gbrain sources add` validates this at registration time and
refuses a repository that doesn't qualify — a `git init` with no commit yet,
or a commit made before `git add` — with an actionable error instead of silently registering a source that will fail
(or worse, "succeed" while importing nothing) on its first `gbrain sync`.
Fix it with:

```bash
git -C <path> init
git -C <path> add -A   # gbrain-allow-shared-tree-git: first commit of a brand-new repo nobody else writes yet
git -C <path> commit -m "initial import"
gbrain sources add <id> --path <path>
```

## An import keeps your files as you wrote them

`gbrain sync`, `gbrain import` and the queued import job read a note that is
already in its source folder and leave it alone. Comments, key order, leading
zeros, dates, line endings, spacing and a missing header all stay. gbrain adds
to the file only what the page has and the file doesn't say: a tag that was set
in the database, or the corrected cells of a facts or takes table. If that
can't be written without rewriting or losing other text, the file stays as it is
and the import prints `was left as it is`. A remark you wrote between the rows of
such a table is one example.

If such a file still holds a facts or takes row you withdrew or purged, the page
drops the row and the file keeps it. gbrain doesn't commit that file for you.
Remove the row, or commit the file yourself. A git-canonical source refuses the
import with `git_home_required` until you do.

In a Git checkout, an edit that changes only a comment or the layout leaves the
page as it was, so the import doesn't commit it. Commit such an edit yourself.

A write to the page itself, such as `put_page` or `add_timeline_entry`, still
writes the note's file.

### Text an older version changed

Older versions rewrote each note on import (#13398). The brain's database keeps
the text each import read for 30 days, or for 7 days when its write journal is
over 8 GiB. After that it is gone. To get it back:

1. Keep it from expiring. This works on older versions too:

   ```bash
   gbrain config set persistence.receipt_retention_days 365
   ```

2. Update gbrain before you restore anything. An older version changes a
   restored note again.
3. List the notes that differ from what an import read, then write those
   texts to a new folder outside your notes:

   ```bash
   gbrain repair import-originals --source <source-id>
   gbrain repair import-originals --source <source-id> --out <new-folder>
   ```

   Each note gets a folder of its own name, with one file per text.
   `exact bytes` means the file is byte for byte what the note was before that
   import. The command never changes a note and never overwrites a file. It
   can't tell gbrain's rewrite from your own later edit. It also lists a note
   you imported from another folder, where your own file never changed. It
   doesn't list text you had committed to Git, because that is in your Git
   history.
4. Compare each text with its note, and copy back what you want. In a Git
   checkout, commit the notes you copied back: a sync reads committed files.
5. Run `gbrain sync --source <source-id>`. The restored notes stay as they are.
6. Run `gbrain config unset persistence.receipt_retention_days`, or keep the
   longer time. Keeping it makes the database grow more.

Until you are done, don't purge these pages, and don't run
`gbrain repair receipt-compaction --force`. Both delete the stored text.

Two details that are easy to miss:

- **Files must actually be committed, not just present.** The sync walker
  reads files through git objects, so `git init` alone — even followed by an
  empty commit (`git commit --allow-empty`) — isn't enough. Registration
  checks for real tracked content (`git ls-tree HEAD` scoped to the path),
  not just a resolvable `HEAD`, so this footgun is caught immediately
  instead of surfacing later as a sync that imports nothing. For files that
  are deliberately untracked or `.gitignore`d but should still sync, use
  `gbrain sync --include-gitignored` — it forces a full filesystem walk so
  periodic syncs see ignored/untracked syncable content the git-object walk
  skips (`gbrain import <dir> --include-gitignored` is the one-shot import
  equivalent). A managed brain refuses the flag: commit the file there. Doctor's `multi_source_drift` advice names this case:
  a slug stuck at `default` whose file is untracked won't be recreated by a
  plain re-sync, so reach for the flag (or commit the file). The page at
  `default` stays after the re-sync, and doctor doesn't tell you to delete it:
  its links, timeline, facts and history may exist nowhere else.
- **`--force` registers the source anyway**, skipping the check. Use this if
  you're registering a path before an automated pipeline gets around to
  `git init`-ing it. GBrain never auto-`git init`s a `--path` source for
  you — it's your directory, not a gbrain-managed clone (same consent
  boundary as sync-time self-heal, which also never mutates a `--path`
  source without an explicit ask).

**If sync ever reports a problem with the sync anchor** (`last_commit`) —
after a force-push, a history rewrite, or a from-scratch `git init` on a
directory that was synced before — you do not need to reset anything by
hand. `gbrain sync` detects an unreachable or non-ancestor anchor
automatically and recovers: either a full reimport (anchor object missing)
or a direct tree-to-tree diff against the orphaned bookmark (anchor present
but rewritten), advancing the anchor to the new HEAD when it completes.
When the anchor is missing only because the clone was made again and holds
just the newest commit, sync fetches the full history first, so notes deleted
or renamed upstream are deleted and renamed here too. If the history can't be
fetched, or upstream no longer has that commit, sync keeps the pages whose
file is gone, names them and writes no file for them.

## Sources in a Git subfolder

A `--path` source can point at a subfolder of a Git repository, for example
`gbrain sources add vault-notes --path ~/vault/notes` where `~/vault` holds
the `.git` directory. Such a source has two possible roots for its slugs and
stored file paths, called its **slug-root mode**:

| Mode | `~/vault/notes/people/alice-example.md` becomes | When it is chosen |
| --- | --- | --- |
| `source-root` | slug `people/alice-example`, stored path `people/alice-example.md` | The default for a new subfolder source: the same slugs a plain `gbrain import ~/vault/notes` would give. |
| `git-root` | slug `notes/people/alice-example`, stored path `notes/people/alice-example.md` | When you sync with `gbrain sync --repo ~/vault --src-subpath notes` (you named the Git root as the base), or when the source already has pages whose slugs carry the `notes/` prefix. |

The mode is decided once, by the first real sync or the first coordinated page
write (such as `put_page`) that records a new file path, and pinned in the
source's configuration. A few write paths, such as saved brainstorm
ideas, follow an existing pin but do not set one. Every later sync,
write and reader obeys the pin, so an existing brain never has its slugs
renamed. `gbrain sync --dry-run` works out the mode without pinning it. A
source at the root of its repository, or outside Git, has only one root and no
mode to choose.

**Say to your agent:** *"Add my ~/vault/notes folder as its own source and
keep its slugs relative to that folder."*

**Write-through.** When a write creates a page in a subfolder source,
gbrain writes `<source path>/<slug>.md` and records the stored path in the
source's mode. In `source-root` mode the next sync of that file finds the
same page instead of creating a twin. In `git-root` mode the recorded path
adds the subfolder prefix that the unprefixed slug lacks, so the next sync
can refuse that file with a slug/origin mismatch; there, add new pages as
files in the checkout and sync them. Pages that already have a stored path
keep writing to that file.

**Older stored paths.** Releases before v0.60.5.0 recorded Git-root-style
paths (`notes/people/alice-example.md`) for pages in `source-root` sources.
Sync accepts that form when the rest of the path names the same page, and
rewrites it on the next import. No command is needed.

**`ambiguous_source_path`.** If both readings of an old stored path exist as
files, for example `~/vault/notes/people/alice-example.md` and
`~/vault/notes/notes/people/alice-example.md`, sync refuses instead of
guessing. Rename or move one of the two files, commit, then run
`gbrain sync --source vault-notes --no-pull`. The other
refusal reasons are listed in [write refusal reasons](write-refusals.md).

## Citation format for agents

When agents receive multi-source results they MUST cite pages in
`[source-id:slug]` form. Example:

> You told me about the distillation protocol — see [wiki:topics/ai]
> and [gstack:plans/multi-repo] for where this came from.

The citation key is `sources.id` (immutable). Renaming a source via
`gbrain sources rename` changes the display name only; existing
citations keep working.

## Writing to a specific source

```bash
# Pass --source explicitly
gbrain put topics/ai ... --source wiki

# Or rely on the dotfile / env / CWD match
cd ~/.gstack && gbrain put plans/multi-repo ...
# → source auto-resolves to gstack
```

Reads span federated sources by default. Writes require a resolved
source (explicit, inferred, or default). The resolver never picks a
source silently when ambiguous — it errors with a clear fix.

Unscoped writes are also guarded against landing in the wrong place. On a
brain with at least one other source and more pages outside `default` than
in it, an unscoped
`gbrain sync` refuses (pass `--source <id>` to redirect it), `gbrain import`
warns, and MCP stdio prints a once-per-process advisory when a write actually
resolves to the default tier. `gbrain sync --dry-run` previews the run and
prints the same routing guidance instead of refusing;
`GBRAIN_ALLOW_DEFAULT_WRITE=1` is the escape hatch when `default` really is
the intended target. **Say to your agent:** *"Show me what a sync would do
without writing anything"* — your agent runs `gbrain sync --dry-run`.

## Durability: keep a brain repo in sync (auto-harden)

This hardening path applies to unmanaged worktrees. After activating managed
writers, Git effects belong to the persistence outbox; generated legacy push
helpers refuse to run rather than bypass that ownership boundary. See the
[concurrent-write guide](concurrent-writes.md). On a managed root the owner
commits and pushes page writes (`gbrain sources writer git-durability <source>
--enable`), files that are not pages are committed with
`gbrain git commit-push -m "<msg>" -- <paths>` and ride the owner's next push, the checkout is never pulled or rebased, and the durability
block below is regenerated in its managed form by that verb; see
[files that are not pages](../architecture/topologies.md#files-that-are-not-pages).

A long-lived agent that writes to a knowledge-wiki git repo needs three
things to never lose work: pull before it edits, push every write, and not
go stale while it sits idle. `gbrain sources harden` installs all of that,
idempotently. The moment you add a brain repo with a token, it runs
automatically:

```bash
# Clone + register a GitHub repo, then auto-harden it for durability.
# Use a fine-grained PAT scoped to just this repo.
gbrain sources add wiki --url https://github.com/you/brain-wiki.git --pat-file ~/.secrets/wiki-pat
#   → clones, then installs: local auto-push hook, scripts/brain-commit-push.sh,
#     always-on durability rules in AGENTS.md/RESOLVER.md, a 30-min pull cron,
#     and a repo-scoped credential. Verifies push works before declaring done.

# Run the same audit on an existing source any time (idempotent):
gbrain sources harden wiki --pat-file ~/.secrets/wiki-pat

# Pull on demand (the cron calls the --path form, which never opens the DB):
gbrain sources pull wiki

# Remove the durability scaffolding (also runs automatically on `sources remove` and `sources purge`).
# From then on no gbrain hook pushes this repository, also when another brain shares its hooks folder; harden takes it up again:
gbrain sources unharden wiki
```

What hardening guarantees:

- **Pull-first, safe in a shared checkout.** Nothing rebases or stashes the
  working tree. A pull fetches, then, under the checkout's writer lock,
  fast-forwards, or for a diverged branch merges the remote commits in memory
  into a merge commit (`gbrain: merge origin/<branch> into <branch>`) and
  fast-forwards to it. A real conflict changes nothing and is flagged for
  attention ([conflicts](shared-checkout-git.md#conflicts)). `gbrain sources
  pull`, which the unattended 30-minute cron runs, keeps its conservative
  rule: a checkout with any local edit is skipped (`skipped_dirty`), so it
  never moves files under a writer, until it has been behind for an hour; then
  it moves past every file the pull does not have to change, merges the local
  edits that [merge with the new version](shared-checkout-git.md#merged-edits),
  and names what is left in the way. A checkout whose writer lock is busy
  is skipped until the next run. An explicit `scripts/brain-commit-push.sh --pull`
  (or `gbrain git commit-push --pull`) advances a dirty checkout unless a
  dirty file is one the pull must change and can't merge; then it changes
  nothing and its notice names the files. `gbrain sources set-pull-strategy <id> <rebase|merge>`
  is still accepted and recorded, but both strategies now integrate by merge,
  because the shared tree is never rebased. A force-pushed upstream is never
  merged: `gbrain sync` reports `upstream_rewritten` and, after the user
  agrees, `gbrain sources reset-upstream <id> --expect-local <sha> --expect-upstream <sha>`
  moves the checkout to the new upstream and keeps the old history under a
  backup ref ([upstream rewritten](troubleshooting.md#upstream-rewritten)).
- **Push is never deferred.** `scripts/brain-commit-push.sh "<msg>" <path>`
  delegates to `gbrain git commit-push`: it takes the checkout's writer lock,
  commits only the named paths, merges a rejected push in memory, and refuses
  to report success without a push the remote accepted. Other agents'
  uncommitted files are never staged, stashed or touched. The post-commit
  hook is a best-effort background fallback (it only publishes, never pulls);
  the helper is the guarantee. Outcomes and what to do on each:
  [shared-checkout git](shared-checkout-git.md#outcomes).
- **One writer at a time per checkout.** Harden also sets
  `rebase.autoStash=false`, `merge.autoStash=false` and `pull.ff=only` in the
  checkout's local git config, so a stray `git pull` refuses instead of
  autostashing. Host daemons that commit the same checkout join through the
  [lock contract](shared-checkout-git.md#lock-contract).
- **No silent staleness.** A 30-minute background pull keeps an idle session
  current. It runs DB-free, so it never contends with a live brain for the
  PGLite single-writer lock.

Flags: `--no-cron` skips the scheduled pull, `--no-verify` skips the push
probe, `--dry-run` (or `--preview`, also supported on `sources pull` and
`sources unharden`) reports what would change without mutating disk, hooks, or
cron, `--json` emits a machine report, `--all` hardens every source with a
remote (same-account only).
`--no-harden` on `sources add` opts out of auto-harden.

After upgrading GBrain, run `gbrain sources harden <source-id>` on each machine
with an already-hardened source to refresh its local hook and
`scripts/brain-commit-push.sh`. Upgrading the CLI alone does not update those
installed scripts. Existing repo-local credentials are reused; no new token
is required when that credential still works.

Security: the push automation is installed locally per machine (never
committed into the repo), the token is wired per-repo (an existing
credential helper is reused when present), and it never appears in the repo,
the remote URL, logs, or the JSON report. For a self-hosted git server
reachable only over a filesystem path, set `GBRAIN_GIT_ALLOW_FILE_TRANSPORT=1`
(default is HTTPS-only).

### Backup stays on after a source is removed

The push hook and the saved credential belong to the whole Git repository. When a
source is a folder inside a larger repository, or when anyone else could be using
the hook, `gbrain sources remove`, `unharden`, `purge` and `set-path` change neither.
The first line says that commits there are still pushed, or that gbrain couldn't
tell. The rest names the hook, the credential and the folder, lists the other
sources that use them, and gives the commands to turn them off with what each one
does. With `--json`, `remove`, `unharden` and `set-path` return the same as
`backup_still_on`; its `fix.next` is `ask_user`.

- **Nobody else uses it:** the commands move the hook to `post-commit.gbrain-off`,
  so a copy stays, and take gbrain's credential out of the repository's Git config.
- **Another source uses it:** one command takes only this folder out of what gets
  pushed (`gbrain.sourceRoot`), and the other source's backup stays on. If someone
  later commits a change in that folder, gbrain holds back that push and the ones
  after it until you decide.
- **The other source is in a linked worktree of the same repository:** there is no
  command, because the worktrees share these Git settings and a change for one
  could change what the other pushes.
- **The hook is in a folder other repositories share** (`core.hooksPath`): there is
  no command, because moving the hook would turn it off for them too. When the source
  is the whole repository and gbrain knows no other source that uses the hook, the hook
  stays and skips this repository from then on, until you run `gbrain sources harden`.
  When it does know one, you can do the same by hand in the repository:
  `git config --local gbrain.unhardened true`.

gbrain can't see other brains or tools that rely on the hook, so ask before you run
the commands. `gbrain doctor` shows `backup_still_on` until it's off.

When the source is the whole repository and gbrain knows nobody else who uses it,
removing it turns backup off, as before. A pull script or macOS job that isn't what
this gbrain version writes is kept as `<file>.removed`.

## Upgrading an existing brain

`gbrain upgrade` runs the needed schema migrations automatically. Your
existing pages all live under `source_id='default'`. Behavior is
unchanged until you add a second source.

To add one:

```bash
gbrain sources add gstack --path ~/.gstack --federated
cd ~/.gstack && gbrain sources attach gstack && gbrain sync
```

Two commands. The existing default source is untouched.

## Related features that build on sources

- **Session transcript ingest** — `gbrain transcripts` (server-private:
  raw chat exports stay on the host machine).
- **Per-source retention** — `gbrain sources archive` / `archived` /
  `purge` (soft-delete with a TTL grace window).
- **One-shot remote bootstrap** — `gbrain sources add <id> --url <git-url>`
  (clone + register + auto-harden).
- **Access control across brains** — the *brain* axis (`gbrain mounts`);
  see `docs/architecture/brains-and-sources.md`.
