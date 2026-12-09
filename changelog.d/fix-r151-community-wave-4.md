**Fix four community-reported bugs across engine migration, Unicode search truncation, Hermes transcript imports, and page-write fact attribution.**

### Fixed
- Engine migration now normalizes target slugs consistently across page copies, links, event timelines, and rederive marks while rejecting case-colliding source slugs instead of overwriting pages (#11326, contributed by @RYN6666999 and @Masashi-Ono0611).
- Search result truncation now respects UTF-16 surrogate boundaries across snippet capping, alias hops, exact lookups, redirect collapse, transcript previews, evidence delivery, privacy notices, and fact follow-up hints so emoji and non-BMP characters never split into lone surrogates (#11325, contributed by @dheerajc8073).
- Hermes transcript imports now filter injected async delegation reports and context-compaction summaries stored under the user role while preserving real user messages after merged compaction markers and existing skill filters (#10828, contributed by @thebergerking91).
- Page-write fact extraction now clears model-guessed user speaker attribution to null when no captured-session speaker is present while keeping assistant and third-party labels and leaving conversation captures unchanged (#10848, contributed by @thebergerking91 and @Masashi-Ono0611).
