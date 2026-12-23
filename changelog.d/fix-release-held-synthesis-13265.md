**`gbrain repair generations --mode release-held` works again for held dream synthesis, and a release no longer drops pages you edited.**

### Fixed
- On a brain without a managed writer, `gbrain repair generations --kind synthesis --mode release-held` refused every held result, so the duplicate pages it was meant to replace stayed. It releases a transcript's held synthesis again. If one of the new pages was edited or deleted since the hold, nothing is retired and the command says which page changed. Reported by @DaCal90 (#13265).
- Releasing a held result, for atoms as well as synthesis pages, retires or overwrites only pages that still say what gbrain recorded. A page you edited, or one gbrain has no record of, stays live and the result lists it under `kept_edited`. Before, an edited atom could be soft-deleted with the rest and purged after the restore window, on managed and unmanaged brains (#13549).
- A held atom result is no longer released once its origin page has changed. The next extraction reads the page again.
- When Git refuses `gbrain git commit-push --untrack`, a change you staged for the same file in the meantime stays staged. Before, putting the old state back could overwrite it.

### Changed
- On a brain with atoms from before gbrain kept a record of them, the first release of an origin leaves those atoms live with their old text, because gbrain can't tell whether you edited them. You have to deal with them by hand. The release lists each one under `kept_edited` in its output; compare it with the new atoms and run `gbrain delete <slug>` on the ones you don't want.
- A release deletes no file. The files of retired synthesis pages move into the folder `gbrain-released` inside the checkout's `.git` directory, and the result names it under `files_moved_to`. gbrain never empties that folder. A file with an edit that is staged, uncommitted or not synced yet stays where it is, listed under `file_holds`, and so does every file outside a Git checkout.
- A release previewed by an older gbrain must be previewed again before it is applied.
