**GBrain no longer forgets a mail it could not read for promises. It tries again by itself, and until then `gbrain waiting` says what is missing instead of "You are clean".**

### Fixed
- **A promise in imported mail is found even when the first try was lost.** That happened after a sync was stopped, when the day's amount was used up, without a chat model key, when the model call kept failing, and when a label changed during the call. The thread was then never read again unless somebody wrote in it. Now later syncs queue it again: after an hour, then once a day, five tries in all, within the same daily amount. (#13281)
- **`gbrain waiting` and `open_loops` answer `partial` while mail of the last 30 days was imported but not read for promises,** with the number of threads per source and the command that tries again. If you turned reading mail off, nothing changes. (#13281)
- **`gbrain sync --source <id> --full` tries every thread that was not read again,** also one that failed five times.

### Things to watch
- **The first syncs after this update look once for mail of the last 30 days that was never read, and read it with your chat model,** within `loops.extraction_max_usd_per_day` ($2.00 a day by default). This can cost something once. A thread that was already read is not paid for again. To prevent it, run `gbrain config set loops.extraction_enabled false` before you update; that turns off reading mail for promises. On PGLite, mail from before `loops.mail_read_since` still waits for `gbrain loops read-older`.
- **On a brain without a chat model key that syncs Gmail, `gbrain waiting` is now `partial`** and says that a key is needed. `gbrain config set loops.extraction_enabled false` ends that.

<!-- behavior-change: unread_mail_is_retried_13281 -->
