---
important: data-loss
---
**A repair no longer holds up your saves, and imports and conversions keep files other people wrote.**

### Fixed
- **Saves during a repair.** `gbrain repair ... --apply` and the nightly dream queued up to 64 pages at once, and a page you saved meanwhile waited for all of them. They queue at most 8 now. Your save keeps its place in the order, and the repair finishes behind it.
- **Images beside notes.** Importing `plan.png` replaced the page of a note saved as `plan.png.md`, or of an image whose name differed only in upper and lower case. The image is skipped now, with a message that names both files, as text and code files already were. This happened on brains that aren't managed. Contributed by @Barack-zero-to-one (#14947).
- **Converting a source to Git.** `gbrain sources canonical` looks at each file again right before it writes it. A file you saved while the conversion was reading keeps your text, and the command stops with `preview_changed`. Reported by @DaCal90 (#14295).
- **`gbrain quarantine scan`** reads Markdown pages only. With `--apply` it turned code pages into plain text, so `code-def` found nothing, and it dropped the vectors of images. Reported by @DaCal90 (#13354), contributed by @Masashi-Ono0611 (#14068). After an older version did this, `gbrain sync --full` brings the code pages back.
- **Usage counts.** A new install in Guadeloupe, Martinique, French Guiana, Saint Martin, Réunion or Mayotte asks before it turns them on, as in the rest of the EU.
