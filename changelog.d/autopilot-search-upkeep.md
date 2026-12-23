**On a brain that autopilot maintains, saved facts now get the embeddings they need to be found by meaning.**

### Fixed

- Autopilot's brain-wide pass now embeds saved facts that have no current embedding, up to 1,000 per source per pass. Free upkeep used to be the only job doing this, and it stands aside while autopilot runs, so those facts stayed without one and `gbrain doctor` still said upkeep was fine. It uses your configured embedding model and the same `maintenance.embed_daily_usd` setting as free upkeep. To turn it off, set that to `0`. `maintenance.auto false` turns off free upkeep only, so autopilot still does this.
- Free upkeep now embeds up to 1,000 facts per source per run. Before, it stopped at 100, so a busy brain could fall further behind every day.
- On Postgres, the same pass finishes the smaller keyword table (`chunk_fts`) on brains with up to 25,000 chunks. A larger brain is left alone, and `gbrain doctor` (`keyword_plan`) now says that the table was never built and names the command, `gbrain repair chunk-fts --apply`.

<!-- behavior-change: autopilot_embeds_saved_facts -->
