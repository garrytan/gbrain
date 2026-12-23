---
kind: fix
---
A tag you remove in a note's file now leaves its page when gbrain syncs from a checkout it reads but does not commit to, if the note once had that tag; tags the note never had stay. Pages an older version locked this way (writes refused with source_changed) accept writes again. Run gbrain sync --full --source <id> once before writing to them, or the first write puts the old tag back into the note. Two more changes: edit_page removes a tag its edit deletes from the frontmatter, and sync now reports a page as file_drift instead of up to date when you undid an agent's edit in the file but the page still holds it. gbrain repair file-drift --prefer file takes the undone text off the page; --prefer database puts it back in the file. Sync does neither by itself.
