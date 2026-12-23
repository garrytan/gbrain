---
kind: fix
---
Rewrites targeting a takes fence or facts fence now fail closed when the fence holds content that re-rendering would drop, including non-table lines inside a takes or facts fence, non-canonical or extra takes header columns, non-empty trailing cells past the header, unrecognized takes quality values, and non-canonical numeric value cells. Classic takes write-through, managed takes operations, remember, dream consolidation, and repair planners refuse with location-only guidance instead of silently deleting rows or columns, purge overlays surgically strip only purged lines on lossy fences while preserving surviving content byte-for-byte, and renderTakesFence preserves resolution columns whenever any resolution field is populated.
