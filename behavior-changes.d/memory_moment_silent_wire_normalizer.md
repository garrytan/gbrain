---
kind: fix
---
Rule resolution now hashes only in-scope matched rules when computing revision_digest instead of all candidates across other projects or entities, eliminating an out-of-scope existence oracle on silent responses. Pre-action memory checks also expose a constant byte-identical silent wire normalizer (stripping evaluation_fingerprint, silence_reason, and freshness_as_of on silent and unauthorized responses while keeping rule_removed_or_revoked as an internal off-wire diagnostic) and match entity-scoped confirmed standing rules across action classes without letting global standing rules hijack unrelated turns.
