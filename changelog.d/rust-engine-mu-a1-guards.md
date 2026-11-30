**A remote caller on the Rust engine now reads only the sources it may read through the first set of guarded reads.**

### Fixed
- The guarded remote reads of a page, a fact, a source or a link answer only what the connection's sources allow. A read the connection may not make gives the same empty answer the member would get for a page that does not exist, and a link whose origin lies outside the caller's sources is not counted.
- The page-id reads guarded by `remote-arg-scope.ts` read nothing when the call carries no member claim.
- A remote core-page read with no member claim, or with an empty source list, now reads nothing instead of failing or returning the whole grant, as it does in process.
- A member claim that lists more than 4096 sources is refused with `claim_invalid` and never answers silently empty.
- A remote context pack for a caller bound to one source, with no source allowlist, now matches the in-process answer, including the default-source core block and no private core page.
- Promoting a guest note on a served Rust brain now works when the note's page was soft-deleted, and a guest note's reference pages read for a remote caller show only pages that caller may read, never a page a purge hid. A reference page deleted while the read runs is left out.
- When the brain refuses a guest marks read, the read now fails with that refusal instead of showing guest words with no guest mark.
- A remote fact read no longer names a private page's title through a fuzzy entity match.
- A remote open-loops read on a served Rust brain no longer returns a loop's verbatim quote, message id or mail thread id, which only a local caller sees.
- A remote core-memory read on a served Rust brain no longer returns the stored text of a page that a forget covers.
- A remote caller on a served Rust brain can no longer read the host paths, membership or full config of a source outside its grant, or the shared skill pack roots of such a source.
- A remote caller on a served Rust brain can no longer read another credential's write grant, slug fence or write requests. It reads only its own.
- A stdio MCP server that joins a multi-user Rust brain through its owner process still reads its own batch progress and write receipts under this guard. Every other local writer stays refused.
- A remote caller on a served Rust brain lists only the pinned questions of its own sources, even when it names another source.
- A remote caller on a served Rust brain no longer learns, through a person or company name lookup, a candidate page in a source outside its grant or a private page it may not read.
- A remote backlinks read on a served Rust brain names only the sources the caller may read whose target page it may read.
- A remote version history read on a served Rust brain no longer names who wrote a version's reason. Every reason is shown quoted, as text from an unknown writer.
- A remote page read on a served Rust brain no longer suggests a near-match slug whose page the caller may not read or that lies outside its grant.
- A remote write on a served Rust brain is refused for a source outside the caller's grant, and always runs the full page check within the grant.
- On a served Rust brain that hides private pages, a credential bound to the brain owner can list its pinned questions again, as it can in process.
- A remote call on a served Rust brain that carries no member claim, or names no source in its grant, now reads nothing and gets the answer for a scope with no readable source. The "no readable source" notice is no longer hidden from it.
- A remote read on a served Rust brain now reads the sources the caller named that are in its grant, instead of the whole grant. An empty source list reads nothing.
- A remote read by page id on a served Rust brain is refused for a page outside the caller's sources, even when the page itself is readable.
- A remote caller bound to one source reads only the core pages of the default source by page id, as in process, and no other default-source page. The check reads only the pages the call names, so it stays cheap on a large brain.
- The private-slug check behind a remote page lookup on a served Rust brain now refuses a list of more than 64 slugs or a slug longer than 4096 bytes, and checks pages in batches bounded by count and size, reads a repeated source once, refuses a check that is too large in all, and stops when the call is cancelled, also inside a transaction the client holds (where a call cancelled or past its deadline before it starts never runs, a deadline weeks away no longer ends the call at once, and a call, a replayed request or a transaction step that reuses a running call's id is refused), so one call cannot make the brain host build a very large list or keep it busy. A private page in the trash now answers that check as a missing page does. The backlinks target check has the same bounds.
- On a served Rust brain whose operator lets remote callers read private pages, remote reads now show those pages as they do in process.

### Changed
- Four reads are now refused for remote callers: `getPageTimestamps`, `getTakeEmbeddings`, `resolveSlugWithAliasDetailed` and `searchKeywordChunks`. Local callers keep the read treatment they had for these reads.
- Other remote reads are not guarded yet, and the multi-user server stays owner-only until they are. New tests pin the rule on the served brain, and the multi-user server design now states the readable-target rule, the empty answers and the two-read gap.
- One known limit remains. A remote context pack for a caller whose federation or connection binding gives a source allowlist without the default source omits the default-source core block, so that caller gets less core memory than in process, never more. An older owner-socket client that sends no member claim reads nothing from the guarded reads.
