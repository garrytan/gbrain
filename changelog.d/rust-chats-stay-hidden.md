**On the opt-in Rust engine, a login that was hidden in a saved chat stays hidden, also after `gbrain engine move` and `gbrain engine back`.**

### Fixed
- **What was hidden in a chat stays hidden on the Rust engine.** When a chat went on, `gbrain transcripts archive run` could save a login in clear that it had hidden in the same chat before. Now the brain's folder keeps a record of what is hidden, `chats.redacted/`, with salted hashes and no text, as the other engines do.
- **`gbrain engine move` and `gbrain engine back` take that record along.** If you have already moved a brain, the next `gbrain transcripts archive run` gets it from the old one. While the old brain can't be opened, no chat is saved, and the run says why.

Contributed by @DaCal90, who found this and tried it on made-up brains.
