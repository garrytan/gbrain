---
kind: breaking
exception: data-loss
---
gbrain backup restore and gbrain beliefs replay-purges --purge-mirror --apply now stop for the owner when the purge record may be an older copy: the record or the backup knows of a purge, and the original brain's database was not there to compare. At a terminal they ask once whether a later purge was made. Without that answer they exit 19 and every source stays closed to other connections until the owner runs gbrain beliefs open at a terminal; it used to exit 0 with "complete as of" the record's date. A restore of a Rust brain publishes nothing in that case and exits 3 with restore_step_unsupported, reason purge_record_open. For an unattended restore, keep the original database in its place (or, on PostgreSQL, use --from-url-env). Unchanged: a brain that never purged anything restores without a question.
