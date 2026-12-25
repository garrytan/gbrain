---
kind: default
---
A purge job that names no scope (gbrain jobs submit purge, or the submit_job tool) now only erases deleted pages past their restore window. It used to also delete every archived source whose 72 hours were over, although gbrain sources archived says those stay until someone deletes them. To delete archived sources in the job too, name them: gbrain jobs submit purge --params '{"scope":"all"}', or "sources" for only those. One source at a time still works with gbrain sources purge <id> --confirm-destructive. Two smaller changes in the same release: sources_remove asks for confirm_destructive when a source without pages still holds kept copies of deleted pages, and an upload no longer replaces a stored file that such a copy still needs; give the new file another name.
