**Moving a very large brain to the Rust engine gets through while agents go on saving, and the engine keeps taking saves right after the move.**

Found with a made-up brain of a million pages, five repositories and agents that never stop.

### Fixed
- **`gbrain engine move` no longer stops for what happens while it looks at your repositories.** It goes by the commit it began with. Commits and saves that gbrain makes meanwhile, pages that are deleted, purged or renamed, files that go away and a repository that Git packs anew are all brought over, and none of them asks you for a sync. Only pages that changed are held against their files again.
- **A Google source that was only ever synced, never added by hand, no longer stops the move.**
- **The move stops catching up once a round has as much to bring over as the one before.** Until now it went on for five rounds.
- **Rust engine: saves no longer stand still for minutes** after one commit with thousands of saves in it, or when thousands of saves wait for a folder that `gbrain.yml` keeps out of Git.
- **Rust engine: `gbrain sync` of a Google source finds each page by its name.** It went through the whole brain for every message, event and contact.
- The guide says once what happens to a page's timeline.

The same test, step by step, is in `test/rust-next-move-engine.test.ts`.
