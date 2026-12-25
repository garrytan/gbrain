---
kind: fix
---
On Postgres, a keyword, title or vector search step that hits its time limit now answers from the matches it can read quickly instead of returning nothing. Such a search reports keyword_candidates_incomplete or vector_candidates_incomplete with the reason timeout, where it used to report keyword_arm_failed. The rows are real matches, but better ones can be missing, so repeat the search a little later when completeness matters. The time limit itself and every visibility rule are unchanged.
