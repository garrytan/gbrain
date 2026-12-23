---
bump: patch
important: data-loss
---

**Undoing a learned fact no longer erases other facts with it, and the learning note shows each fact once.**

### Fixed
- `learned_undo` is now refused while it would also remove another active fact. That can be a copy, or a fact whose text differs only in capitals or punctuation, such as `-5ms` and `5ms`. Before, it removed all of them and blocked them from being saved again. A fact saved while the undo is running is noticed too. The refusal does not name the other facts, because the reader may not be allowed to see them. Undoing a fact that stands alone works as before, and `forget` still removes every copy when the user wants them all gone.
- `learned` no longer lists the same fact several times, or lists a claim that a newer one has already ended. Keeping a listed fact also settles its copies.

### Known limits
- Facts whose text differs only in capitals or punctuation are still one fact when they are saved, recalled, repaired, forgotten or purged. Saving `5ms` after `-5ms` is reported as a duplicate, as before.
- When two pages state the same fact, GBrain still stores it under only one of them. If that page is deleted or purged, the fact goes with it. This release does not change that.

Contributed by @thebergerking91 and @DaCal90
Related to #6333
