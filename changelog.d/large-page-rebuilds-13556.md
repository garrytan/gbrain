**Very large pages now get their queued search-text rebuilds too (#13556).**

### Fixed
- When a row of the facts table on a page stored in segments changed state without an edit of the page, gbrain queued a rebuild of the page's search text but never did it. The page kept its old search text. The rebuild now happens, and it replaces only the passages that hold a changed row. All other passages keep their embeddings.
- An edit, append, tag change or restore of such a page no longer cancels a rebuild that is still waiting.
- Large pages that missed a rebuild in an earlier version get it on their own, in small steps and without provider calls. Passages whose text changed get their new embedding in your normal embed run.
