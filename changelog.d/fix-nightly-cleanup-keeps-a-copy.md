---
important: data-loss
---
**The nightly cleanup keeps a copy of every page it erases, and it no longer erases archived sources.**

<!-- behavior-change: deleted_pages_keep_a_copy -->

### Changed
- The nightly cleanup erases a deleted page after 72 hours, and only a backup or Git could bring it back. Now it keeps a copy first that only you can see. `gbrain pages kept` lists the copies and `gbrain pages kept restore <id>` brings a page back, never more open than it was. Links, facts and older versions don't come back by themselves yet; they're in the copy.
- An archived source stays stored until you delete it for good with `gbrain sources purge <id>`. Before, the nightly run erased it 72 hours after you archived it (#13875).
- A purge you order keeps no copy and removes older ones: `gbrain delete <slug> --purge`, `gbrain pages purge-deleted`, `gbrain maintain --purge` and `gbrain forget <id> --purge`.
- **If you counted on deleted text being gone after 72 hours,** use `gbrain delete <slug> --purge` for a page, `gbrain pages kept erase <id>` for a copy and `gbrain sources purge <id>` for an archived source.

Reported by @DaCal90.
