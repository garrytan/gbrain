---
kind: fix
---
list_pages paging with sort updated_asc over several sources no longer skips a page when two sources hold the same slug with the same updated_at. The continuation now also carries the last row's source in updated_after_source_id, and the list_pages tool accepts that optional parameter. A call that passes only updated_after and updated_after_slug behaves as before.
