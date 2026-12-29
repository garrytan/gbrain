---
important: data-loss
---
**Undoing an edit with `gbrain revert` no longer takes away what was saved on the page after it.**

<!-- behavior-change: revert_keeps_later_rows_13053 -->

### Fixed
- `gbrain revert` put back the whole page, so every fact, take, link and timeline line saved since that version vanished with the edit. Now the text goes back and those stay. A withdrawn fact stays withdrawn, a resolved take stays resolved, an ended link stays ended.
- The answer names what it kept (`saved_since_kept`), so you can drop a row you no longer want.

### Known limits
- If the edit you undo reworded a fact or take, you see both wordings afterwards. Drop the one you don't want.
- If one of the page's tables is damaged, or the version's is, the revert stops and changes nothing until you repair it.
- What an earlier revert already took away is still in the page's history: go back to the version from just before that revert.

Contributed by @DaCal90.
