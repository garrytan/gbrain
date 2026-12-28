---
kind: fix
---
In a source kept in Git (canonical: git), a fact taken from a private page is now saved in the database only and never written into a page's file, also when it is about a person or project with an open page; it used to go into that page's Facts table or memory/unattributed as a private row. You still find it with recall. gbrain doctor counts such facts under strict_facts_outside_git without a warning, and gbrain repair facts-home lists them in the group private_origin and leaves them; a database backup keeps them, a rebuild from Git alone does not. A fact stored on a private page is now always private. For facts saved before, run gbrain repair visibility, then the same with --apply. Rows already committed stay in the file and in Git history.
