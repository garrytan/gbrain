**On a large Postgres brain, a search with a date or type filter keeps its closest matches far more often.**
<!-- behavior-change: filtered_search_keeps_vector_results -->

### Fixed
- **A search with `since`, `until`, `type` or `types` keeps its vector results far more often on a brain with hundreds of thousands of chunks (#14551).** GBrain compared your question with every chunk the filter kept, which on a slow disk took longer than the 8 seconds allowed, and the search came back with word matches only. When the filter keeps about 3% of the chunks or more, it now follows the vector index from the nearest match outward and skips what the filter excludes. If time still runs out, you get the nearest matches found so far, marked as incomplete. A narrower filter works as before and can still run out of time on a slow disk; then a short look near the question adds what it finds. Smaller brains and PGLite work as before. Reported and measured by @AnobleSCM. Contributed by @AnobleSCM.
