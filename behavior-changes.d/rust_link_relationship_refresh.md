---
kind: fix
---
Rust link additions, removals and derived-link replacements now rebuild temporal relationship state in the same transaction. The Rust stale-relationship sweep returns an explicit capability refusal; existing stale state and origin/privacy changes still receive no periodic repair.
