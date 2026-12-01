---
kind: fix
---
gbrain apply-migrations no longer asks a source with no content root and no pages, such as the conversation archive's source before its first archived day, for a database-only export of v0.53.0: there is nothing to export, so its inventory stage now reads no_pages and the source owes no host work until it holds a page or gains a root; then doctor warns again until that work is done: the database-only export for a source with no root, or a gbrain apply-migrations --yes run for one that gained a root. gbrain doctor stops warning minions_migration (migration_host_work_pending) for a stored report that asked such a source for that export, with no run needed, and gbrain doctor --only minions_migration now reads the brain like the full doctor run, so the two agree.
