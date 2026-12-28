---
kind: fix
---
Keyword search pagination (match keyword) now carries active where, source_ids, and min_trust filters in every next response and binds them canonically into the paging cursor checksum so follow-up pages stay within the original filter set. Zero-filter cursors remain wire-compatible across rolling upgrades, while older cursors reused with active filters or cursors sent with changed filters now fail with invalid_params and concrete page-1 restart arguments without cursor or offset.
