---
bump: patch
---

**`gbrain calibration --undo-wave` works on brains with managed writes.**

### Fixed
- `gbrain calibration --undo-wave` was refused with `writer_coordinator_required` on a brain with managed writes once a grade had been applied. It now takes each grade off its page and out of the database together. If a page can't be saved, its grade stays in both places, the command names the page and exits 1, and running it again tries that page again. The same goes for a deleted page: restore it and run the command again (#13326).

### To take advantage
- To take grades back that gbrain wrote to your pages, run `gbrain calibration --undo-wave v0.36.1.0`. Add `--dry-run` first to see how many.

<!-- behavior-change: undo_wave_managed_13326 -->
