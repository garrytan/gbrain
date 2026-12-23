---
important: data-loss
bump: patch
---

**A child's safety alert that the parent's program missed is now sent again until it arrives.**

### Fixed
- `gbrain relay listen` gave up after one try when the parent's program (`--openclaw-bin`) failed or took longer than 10 seconds, so a safety alert, channel request, chore check-in, reward, note or video request could be lost without anyone being told. The card is now handed over again about every minute until the program takes it, the child cancels it, or it expires (#13791).
- A slow program gets each card once, and a hung program no longer stops the listener. Safety alerts go ahead of all other cards.

### Added
- `gbrain doctor` has a `relay_parent_cards` check. It fails when a safety alert has waited more than 5 minutes or never reached the parent, and warns about other cards that never arrived in the last 7 days. Alerts lost in the week before this upgrade show up too.
