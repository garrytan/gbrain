---
kind: fix
---
The extraction review queue (extraction_pending, gbrain extraction-pending) now lists, for a remote connection, only the auto-extracted pages that connection may read: the same pages list_pages and get_page show it. A connection no longer sees the slug, title or source of a private page, a page under a folder rule or readable_by list that does not name it, or a page in an owner-only source, and the queue's count no longer counts them. The local command line sees the same queue as before, and a remote owner sees the same pages list_pages shows it.
