**Eliminate cross-scope rule existence oracle, add constant silent wire normalizer, and fix entity-scoped standing-rule matching.**

<!-- behavior-change: memory_moment_silent_wire_normalizer -->

### Fixed
- Restrict `resolveRuleCandidatesPure` `revision_digest` hashing to in-scope matched candidates so adding or editing rules in another project or entity never changes silent `revision_digest` or `evaluation_fingerprint` values.
- Add `normalizeSilentWireResponse` in `pre-action-check.ts` emitting a constant byte-identical `bounded-memory-v1` silent wire envelope across empty, unauthorized, wrong-scope, and withdrawn states while recording `rule_removed_or_revoked` strictly off-wire via `internal_silence_reason`.
- Set `action_class: '*'` on entity-scoped confirmed standing rules in `appendStandingRuleCandidates` so entity-targeted standing rules resolve on action-class queries without global standing rules matching unrelated turns.
- Add dual-engine PGLite and PostgreSQL 16 regression tests covering cross-scope digest invariance, byte-identical silent wire equality, withdrawal non-resurrection, and entity-scoped standing-rule matching.
