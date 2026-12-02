---
kind: fix
---
A purge approval now binds each page's soft-delete time to the microsecond, so two deletes of the same page within one millisecond are different approvals. A purge you approved before this upgrade but have not run yet matches no page and purges nothing: run the purge again to get a new approval request, and approve that one with gbrain policy approve.
