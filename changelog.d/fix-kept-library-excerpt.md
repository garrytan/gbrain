---
bump: patch
---

**A library excerpt you asked your agent to keep is your own memory, and conversations that find it are saved whole.**

### Fixed

- An excerpt saved with `remember` and `promote_from_library: true` is now an ordinary fact, with its words and its citation. Before, every conversation in which `search`, `query` or `recall` found it was saved without the assistant's later replies, and its page couldn't be written back whole (`library_promotion_forbidden`). It also stays when the library is disconnected or access to it ends. An excerpt nobody agreed to keep is handled as before.
