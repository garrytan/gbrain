---
kind: fix
---
On a Postgres brain with hundreds of thousands of chunks, a search with `since`, `until`, `type` or `types` now finds its closest matches through the vector index instead of comparing every chunk the filter keeps. Such a search used to run out of time and return word matches only. When time still runs out, the nearest matches found so far come back, marked as incomplete. Smaller brains and PGLite are unchanged.
