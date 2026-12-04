---
kind: fix
---
Adding a local directory source with gbrain sources add now refuses with overlapping_path when live pages from that directory already exist in another source from an earlier gbrain import, so syncing does not silently create duplicate copies; inspect the earlier source or pass --force to register alongside and verify synced copies before removing stale duplicates. When duplicate copies already exist, gbrain sync warns about the overlap, unqualified gbrain get, search, query, and recall prefer the fresher synced source over an unsynced default copy while honoring explicit --source flags and newer edits on default, and CLI search, query, explain, and recall results now include the source id on every hit.
