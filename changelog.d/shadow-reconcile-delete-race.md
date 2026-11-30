**A page deleted while the shadow copy is being checked no longer fails the whole check, and a failed full check is tried again within minutes.**

### Fixed
- A shadow reconcile pass that read a slice of a table hanging off pages, while one of those pages was deleted and followed into the Rust copy, failed the whole pass with `page_not_found`. It now reads the slice again with a newer generation, up to three more times, and fails the pass with `page_not_found` only if the store still refuses after that.
- A full reconcile pass that failed (including a failed allocator check or probe, a watermark restore that failed or was refused, and a pass that skipped its restore because a write invalidated the watermark while it ran) waited for the hourly check before another try, and the copy stayed invalid meanwhile. It is now tried again after a minute, then two, four and eight, and never less often than every 15 minutes. The retry walks the whole brain again, and a full pass queued behind another no longer leaves the earlier pass's retry behind.
- A shadow process that closes while its full pass is asking for the final coverage restore no longer records a failed restore or ends the clean streak, and the next process repeats only that restore instead of walking the whole brain again. A pass that had already repaired a row still goes on record as stopped.
- After a refused coverage restore, `gbrain engine shadow status` shows reconcile state error, and the pass does not count as clean.
- A one-shot `gbrain engine shadow reconcile` that races a write, or that has to move rows aside, now exits 1, not 0.
- A full catch-up pass that had to move rows aside no longer counts as a clean pass; `gbrain engine shadow status` shows reconcile state error for it.
- A resumed full pass that had moved rows aside before the restart still shows reconcile state error and does not count as clean. A resume point left by an older build is not continued, so that pass starts again from the beginning.
- A full pass still skips rows whose sort key it cannot verify; they do not count against a clean pass. Owner: this lane; ruling or fix by 6 PM PST Fri Dec 4.
