**Three ways a cleanup or an upload could lose something for good are closed.**
<!-- behavior-change: purge_job_keeps_archived_sources -->

- A plain purge job no longer deletes archived sources. It did when it named no `scope`, although `gbrain sources archived` says they stay until someone deletes one; name `sources` or `all` to include them. Reported by @DaCal90.
- An upload no longer replaces the stored file of a deleted page that can still be brought back. It could once a new page of the same name had stored the same file; the next version then overwrote it.
- Removing a source through `sources_remove` now asks first when the source has no pages but still holds kept copies of deleted ones, as `gbrain sources remove` does. The answer to a remote caller says nothing about the copies.
