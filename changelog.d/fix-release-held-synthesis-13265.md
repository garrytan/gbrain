**`gbrain repair generations --mode release-held` works again for held dream synthesis, and a release no longer drops pages you edited.**

### Fixed
- On a brain without a managed writer, `gbrain repair generations --kind synthesis --mode release-held` refused every held result, so the duplicate pages it was meant to replace stayed. It releases a transcript's held synthesis again and removes the retired pages' files. If one of the new pages was edited or deleted since the hold, nothing is retired and the command says which page changed. Reported by @DaCal90 (#13265).
- Releasing a held result, for atoms as well as synthesis pages, retires or overwrites only pages that still say what gbrain recorded. A page you edited, or one gbrain has no record of, stays live and the result lists it under `kept_edited`. Before, an edited atom could be soft-deleted with the rest and purged after the restore window, on managed and unmanaged brains (#13549).
- A held atom result is no longer released once its origin page has changed. The next extraction reads the page again.
- A retired page's file that holds an edit gbrain has not synced yet is left on disk, listed under `file_holds`, and the next sync brings the page back.
- A release previewed by an older gbrain must be previewed again before it is applied.
