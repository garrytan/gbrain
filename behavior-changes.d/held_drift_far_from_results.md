---
kind: fix
---
search and query no longer show the held_files notice because of a page sync kept as it is (a file_drift hold) that is not in the answer. Such a page has been read by the search like any other, so it counts in _meta.retrieval.coverage.could_affect only when it is returned, when the query holds every word of its name, or when nothing was found. Other held files count as before, and coverage.held_files still gives the total.
