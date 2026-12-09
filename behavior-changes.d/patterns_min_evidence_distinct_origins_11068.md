---
kind: fix
---
The dream patterns phase now counts dream.patterns.min_evidence over distinct origin transcripts instead of individual reflection pages, using stored frontmatter.raw_source provenance first and falling back to the trailing six-hex transcript hash in the reflection slug. One conversation that produces several reflections now counts once toward the minimum threshold across both owner and external passes.
