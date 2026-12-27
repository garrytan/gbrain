**A search by meaning on Postgres no longer fills its answer with far pages when the vector index misses near ones.**

### Fixed
- On Postgres the walk of the vector index can stop early with enough pages to fill the answer, but not the nearest ones: six results could hold five unrelated pages. Such an answer is now checked against an exact scan. The scan gets 0.3 s, so on a very large brain, where it can't finish in that time, the search answers as before. Ordinary searches don't take this path and cost nothing extra. (#14616)

Contributed by @mmy-001
