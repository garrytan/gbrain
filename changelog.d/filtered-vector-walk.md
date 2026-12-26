**On a large Postgres brain, a search with a date or type filter returns its closest matches in time instead of losing them.**
<!-- behavior-change: filtered_search_keeps_vector_results -->

### Fixed
- **A search with `since`, `until`, `type` or `types` no longer loses its vector results on a brain with hundreds of thousands of chunks (#14551).** GBrain compared your question with every chunk the filter kept, which on a slow disk took longer than the 8 seconds allowed, and the search came back with word matches only. It now follows the vector index from the nearest match outward and skips what the filter excludes. If time still runs out, you get the nearest matches found so far, marked as incomplete. Smaller brains and PGLite work as before. Reported and measured by @AnobleSCM. Contributed by @AnobleSCM.
