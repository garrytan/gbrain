**Facts saved with a page can now be found by meaning right away.**

### Fixed

- When you save a page that has a facts table, its facts now get their embedding together with the page. Before, only the page's text did, so on a brain with coordinated writes those facts could not be found by meaning until a separate job embedded them. Each fact is sent once. One save embeds up to 500 facts, the newest first, and leaves the rest to upkeep, so a page with thousands of facts doesn't hold up the next save. A later save sends only the facts that changed or are still waiting. Nothing is sent for a page with `embed_skip`, or while embedding is turned off.
- Autopilot's brain-wide pass now embeds saved facts that have no current embedding, up to 1,000 per source per pass. Free upkeep used to be the only job doing this, and it stands aside while autopilot runs, so those facts stayed without one and `gbrain doctor` still said upkeep was fine. It uses your configured embedding model and the same `maintenance.embed_daily_usd` setting as free upkeep. To turn it off, set that to `0`, or set `maintenance.auto` to `false`.
- Free upkeep now embeds up to 1,000 facts per source per run. Before, it stopped at 100, so a busy brain could fall further behind every day.
- On Postgres, the same pass finishes the smaller keyword table (`chunk_fts`) on brains with up to 25,000 chunks, also when `maintenance.auto` is `false`, because it costs nothing. A larger brain is left alone, and `gbrain doctor` (`keyword_plan`) now says that the table was never built and names the command, `gbrain repair chunk-fts --apply`.

<!-- behavior-change: autopilot_embeds_saved_facts -->
