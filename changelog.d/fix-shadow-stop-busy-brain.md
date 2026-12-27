**`gbrain engine shadow stop` no longer stops halfway on a brain that is at work.**

### Fixed
- On a Postgres brain, `gbrain engine shadow stop` could lose a deadlock against gbrain's own background indexing while removing the old shadow triggers, and remove none of them. It now takes one table at a time and tries again when the brain is busy. If it still cannot, it says so, and running it again finishes the job. No data was lost: a stopped run removed nothing or part of the triggers, and changed no page.
