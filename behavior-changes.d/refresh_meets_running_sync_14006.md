---
kind: fix
---
gbrain sources refresh now completes when another sync of one of its sources is running. It reports status sync_deferred, names that source in sync_deferred and exits 1, as it already did when a source ran out of time. It used to report status syncing and leave the refresh open, which held or refused saves to every source in the checkout until another sync or refresh finished it. The checkout is at the upstream commit either way, and the running sync or the next one imports it.
