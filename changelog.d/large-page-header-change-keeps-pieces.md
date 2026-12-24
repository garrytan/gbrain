**Changing only the header of a large page no longer rewrites the whole page in the database.**

### Fixed
- A page over 1 MiB is stored in pieces, and a change should touch only the pieces whose text changed. A page saved by a version before 0.60.814.0 lost that: the next change, even one line in its header, deleted and stored every piece again with its vectors. On a busy database that ran past the two-minute limit, the file was tried again from the start, and it ended on hold as `preparation_stalled`. Such a page now keeps every piece whose text is the same.
- Before it saves a file, sync checks whether the file changed at all. For a large page, that check stored the changed pieces, threw them away, and the save stored them again. The check now stores nothing, so a change to a large page writes about half as much.
- When a page over 1 MiB moved from the older one-part storage to pieces, it lost all its vectors, and an embedding provider had to compute them again. Pieces whose text is the same now keep their vector.
