**The opt-in Rust engine opens the code passage it found, says when a remote can't be read, and `gbrain engine back` keeps the day a page was made.**

### Fixed
- **`gbrain engine back` keeps the day of what you made on the Rust engine.** Pages and facts from there got the day of the return, so a search until an earlier day missed them.
- **`get_page` with `around_chunk_id` opens passages of code in a moved brain.** It said that the page has no such passage, and now and then it opened another part of the page. Now it opens the right lines or says that the passage is gone.
- **A page's name typed with capitals finds the same after `gbrain engine move` as before.** `gbrain backlinks`, `graph`, `entity-timeline`, `list --slug-prefix` and `salience` found nothing for `People/Alice-Example`.
- **`gbrain sync` exits 1 when it can't read a source's remote,** as on the other engines, and names the source and the reason first. So `gbrain doctor` warns instead of saying that `gbrain autopilot` keeps the brain up to date. `gbrain sync --no-pull` doesn't ask the remote.
- `gbrain doctor` shows its other checks too when the settings for saved chats can't be read.
- **What somebody took out of a remote stays out however long ago it came there.** The engine looked only at the newest 1,000 fetches and the first, so in a repository that is fetched often it could send older commits back.

Contributed by @DaCal90, who found all of these and tried a repair for each.
