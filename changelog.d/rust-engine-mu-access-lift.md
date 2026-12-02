**On a multi-user Rust brain, a member's own key is checked against the access the store holds for that member; on the served wire it stays off until the server pins for the remaining reads land.**

### Added
- The Rust brain server knows a member's own key. A live key bound to an enabled member of a multi-user brain gets the member's stored grant, the access record the brain host's HTTP server builds for that member, and the member's source claim. The member's client sends no record and no claim; a frame that sends a different record is refused. The hello tells the client its connection is remote, so every call, a local CLI's too, runs as a remote caller's, and a frame that says otherwise is refused. A whole operation runs under the stored grant, not the one the client sends.
- Until the server pins land, the hello refuses a member key with `member_wire_closed`. The message names the brain host's `gbrain serve --http`, which serves members with the same key.

### Fixed
- A member's request that sends an on-behalf-of, room, guest or actor header empty is refused, the same as one that names someone. Before, an empty header counted as no header.
- A key rebound to another member while a request is in flight is refused for that request, instead of answered as the new member.
- A member's reads on the brain host's HTTP server now appear in `gbrain access who-read`.

### Known losses
- Three gaps stay open and must close before member keys open on the served wire (~Dec 8); they are due by Dec 6. Inside a member's session, the engine's own page read returns a page the member may not read when the caller does not ask it to hide private pages. None of the member page-reading tools the tests call reaches that read today, except the company policy read, which returns policy state, not the page; a test fails if one of them starts to. On the served member wire, which stays off, a whole operation is admitted by the key's kind without the read scope or the allowed-operations list, and a call that waits in the queue keeps the claim and access record it was sent with.
- Member keys do not work on the served wire until L3's B pins land. The multi-user ~Dec 9 date now depends on those pins landing by ~Dec 8. That is the critical path.
- a1-arg-guards.tsv has 178 rows, not 176; the trunk merge added 2. The two rows are `hasNonOwnerAccessHolder` (the client picks the owner member id) and `listKnownNames` (the client picks the source ids, types and policy).
- When the wire opens, the server still refuses 27 reads that member flows send, until the server pins for them land (~Dec 8–9). By flow: page reads (`get_page`, fuzzy too) stop on `getConfig` and the access-folder read; search, query, `list_pages`, `find_pages`, backlinks, links, timeline, tags, recall and entity stop on the access-folder read; `put_page`, `remember` and `add_tag` stop on `getConfigValues`. The full list: countKeywordPages, countPendingProjectionPages, findPages, findPagesByTitles, getBacklinks, getConfig, getConfigValues, getLinks, getTags, getTimeline, hasNotifierCoverage, hasUnsealedPages, listConfigKeys, listFactsByEntity, listPages, projectionRebuildProgress, readFolderAccess, readHeldCoverageRows, readPageSnapshot, readPageSnapshotsBatch, readProjectionReadiness, readProjectionReadinessGeneration, resolveAliases, resolveCaseSensitiveAliases, resolveSlugs, searchKeyword and searchTitles.
- A served HTTP front sends members no record yet, so members open only on the brain host's own HTTP server.
- Members whose answer depends on relaxed remote privacy answer less than `get_page` does. A filtered prefix scan can return fewer rows than its limit. The access-member read shows co-readers' ids only and hides every email but the caller's own. Write-attribution names come back only for ids on pages the caller can read. A member read the server cannot yet scope is denied to remote callers. A rename can show one bit about a page the caller cannot read.
- The member record is built with no private sources and not read-only, so a member key loses private-page grant reads and lineage on this path.
- Keys that act for another member are not admitted on the wire.
- A key bound to a removed member gets token_invalid, not token_not_owner.
- An OAuth client key bound to a member is not admitted by the Rust store on either front; only access-token keys are.
