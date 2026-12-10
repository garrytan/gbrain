<!-- public-surface: no-behavior-change: align get_page context parameter description with existing grep requirement (#11360); runtime validation unchanged -->
**Hardened link, paging, slice, open-loops, doctor, worker claim, belief-ledger, Life Chronicle, OpenClaw turn-rule, MiniMax M4, and chunked-upload behaviors across community wave 6.**

### Fixed
- Refused empty or whitespace `--link-type` and `--link-source` selectors on `remove_link`, `get_links`, `get_backlinks`, and `traverse_graph` so empty inputs no longer widen listings or deletions (#11363, contributed by @Masashi-Ono0611).
- Enforced strict canonical base64url round-trip decoding on link listing continuations so altered cursor text fails with `link_cursor_invalid` (#11365, contributed by @Masashi-Ono0611).
- Reported explicit doctor `warn` checks (`check_errored`) when folder access policy inventory reads fail instead of treating an unreadable inventory as a clean empty list (#11366, contributed by @Masashi-Ono0611).
- Surfaced doctor warnings in `brainstorm_health` when `search.track_retrieval` or `calibration_profiles` queries fail while preserving compatibility for genuinely missing pre-v0.36.1 `calibration_profiles` tables (#11367, contributed by @Masashi-Ono0611).
- Matched `get_page` grep terms across long-line piece boundaries, tracked CommonMark fence lengths with `stepCodeFence` so shorter inner fences no longer split fenced paragraphs into table rows, and clarified the `context` parameter help to distinguish CLI/direct rejection from MCP `appliesWith` ignoring without `grep` (#11359, #11360, #11361, contributed by @Masashi-Ono0611).
- Rejected `known_names` continuation cursors whose ordinal is at or beyond the current roster length with `invalid_params` instead of returning a complete empty page (#11362, contributed by @Masashi-Ono0611).
- Rejected impossible calendar dates on `open_loops` `as_of` timestamps with `invalid_params` instead of rolling them into the next month (#11364, contributed by @Masashi-Ono0611).
- Recovered committed job claims by queue and lock token when `CONNECTION_STUCK` or a retryable database connection drop loses the `UPDATE ... RETURNING` reply (#11354, contributed by @Kkkkkuro).
- Wrapped `replaceConceptProvenanceLinks` link mutations in `lockedBeliefBatch` with post-commit `markBeliefCommits` so concept synthesis keeps zero belief-ledger drift (#11211, contributed by @Kkkkkuro).
- Stopped `writeEventPage` from writing the parser-reserved `type` key into event frontmatter and recognized as-written event hashes on both managed and unmanaged Life Chronicle paths so unchanged rewrites keep ownership without holding generations as `no_proof` (#11370, contributed by @benlim-a11y).
- Updated the OpenClaw per-turn rule and docs to name `tool_search`, `tool_describe`, and `dispatch_action` alongside the Code Mode `exec` / `catalog.search` / `MCP.<server>` route instead of a nonexistent `tool_call` tool (#11371, contributed by @liupeitao).
- Forwarded `content_origin` through `uploadPageBody` and `runPutFile` chunked uploads onto `commit_page_upload` and applied the origin-aware trust writer across local streamed `put --file` and streamed upload preparation so explicit trust declarations are preserved regardless of file size or transport.

### Added
- Offered `MiniMax-M4` in the built-in MiniMax chat provider recipe and unpriced-model list (#11347, contributed by @octo-patch).
