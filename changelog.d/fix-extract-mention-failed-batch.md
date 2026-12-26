**Interrupted link extraction no longer skips pages whose links failed to save.**

### Fixed
- `gbrain extract links --by-mention` no longer marks a page done in its checkpoint when a link write for that page fails. Before, a run that stopped early left those pages marked done, so the next run skipped them and their links were never written. Now the next run scans those pages again. The link write only adds rows, so the rescan adds no duplicate links.
