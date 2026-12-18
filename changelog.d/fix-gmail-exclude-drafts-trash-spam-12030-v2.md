**Excluded unsent Gmail drafts, trash, and spam messages from synced thread pages and open-loop detection.**

### Fixed
- Filtered unsent `DRAFT` messages (including drafts moved to `TRASH` or `SPAM`) and `TRASH` / `SPAM` messages out of `GmailClient.getThread` and `GbrainioGmailReader.getThread` while keeping `metadataOnly` attachment backfill intact (#12030, supersedes #11905).
- Added defense-in-depth exclusion in `renderThreadPage`, `detectThreadLoop`, `applyThreadLoopVerdict`, `loopExtractionEligibility`, and `classifyThreadTier` so unsent drafts and trashed or spam messages never render as replies, shift thread dates or labels, leak draft-only recipients, close reply-owed loops, or open false outbound loops.
- Skipped draft-only, trash-only, and spam-only threads cleanly during Gmail sync without creating phantom pages or disturbing sync cursors, and verified re-sync cleanup of stale draft loops and metadata.
