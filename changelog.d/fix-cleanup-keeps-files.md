**Cleanups, uploads and purges no longer take along what nobody asked them to.**
<!-- behavior-change: purge_job_keeps_archived_sources -->

- A plain purge job no longer deletes archived sources. It did when it named no `scope`, although `gbrain sources archived` says they stay until someone deletes one; name `sources` or `all` to include them. Reported by @DaCal90.
- An upload no longer replaces the stored file of a deleted page that can still be brought back. It could once a new page of the same name had stored the same file; the next version then overwrote it.
- Removing a source through `sources_remove` now asks first when the source has no pages but still holds kept copies of deleted ones, as `gbrain sources remove` does. A remote caller is now asked for `confirm_destructive` for every source, an empty one included, so the question says nothing about the copies.
- `gbrain delete <slug> --purge --dry-run` now names the pages made from this one, which the purge would hide too, and the command it prints refuses when one of those pages was added or edited in between. A purge that names only the page's own revision runs as before.
- Purging an event page now also hides a drift report written from that event's entry on another page's timeline. The report stayed readable before.
