**You can go on saving while `gbrain engine move` copies your Postgres brain to the opt-in Rust engine. It's closed only at the end, for what came in meanwhile.**

### Changed
- `gbrain engine move` copies and compares the whole brain first, while everybody saves. Then it closes the brain, brings over the pages and facts that were saved, changed or deleted since, compares those too, and goes on with the new one. A made-up brain of 1,000,000 pages was closed for nearly two hours before. Now that last part takes about 2 minutes when 20 pages were changed.
- A move that was stopped, or that asks for something at the end, goes on from what is copied when you run the same command again ([guide](docs/guides/move-to-rust-engine.md)).
- `scripts/rust-next-scale/move.ts` measures a move there and back with a big made-up brain, with saves going on.
