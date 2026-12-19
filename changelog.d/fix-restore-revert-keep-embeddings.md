**Restoring a deleted page, or reverting a page to an earlier version, no longer pays the embedding provider again for chunks whose text it already has vectors for.**

### Fixed
- `restore_page` and `revert_version` republish the page through `put_page`'s import with a forced re-chunk, and that switch also turned off the import's vector reuse (and a soft-deleted page's chunks, which the delete keeps with their vectors, were never read for it). Every chunk of a restored or reverted page went back to the provider: restoring an unchanged page re-embedded all of it, and a revert re-embedded the chunks `put_page` of the same text keeps. Both writes now keep the stored vector of each chunk whose text and embedding input are unchanged, as `put_page` does.
