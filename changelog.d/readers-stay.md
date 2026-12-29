---
important: security
---
**On a brain several people share, only the owner takes readers away from a page.**

<!-- behavior-change: members_take_no_reader_away -->

### Fixed
- A member's key may add readers to a page and take itself out, but nobody else. Naming readers on a page everyone reads, or making it private, counts as taking the others away. GBrain refuses it with `readable_by_invalid` and says who can do it: "Only the owner can take readers away: ask the brain's owner to change them."
- The owner's own key and the command line on the brain's machine still change readers freely, and so does a member in a source that belongs to that member (`gbrain access member source`). A member still chooses the readers of a page it creates. Reported by @oakleaf.
