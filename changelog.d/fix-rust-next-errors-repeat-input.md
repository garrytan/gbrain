**Errors from the `rust-next/` crates repeat what they were given.**

### Changed
- Errors no longer replace what looks like a key or a password with `***`. That could hide what an error was about: the question before a permanent delete left out the name of a page called `sk-learn-cheatsheet`. These crates hold no key or password of their own. Markers that could open or close an agent block are still made harmless. No brain in use changes, because nothing active calls these crates.
