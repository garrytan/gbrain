---
kind: fix
---
find_conflicts and entity_timeline are now included on the default starter MCP surface and named in MCP initialize instructions on both starter and full surfaces. Deterministic conflict and timeline extraction now ignores temporal adverbs such as now and currently when building attribute keys, catches subject-position role flips, preserves numeric polarity signs (+12% vs -12%), normalizes common relocation and verb paraphrases, stops attributing co-mentioned entities to the queried entity, and carries enclosing section heading context into pronoun or subject-omitted notes without altering immutable paragraph IDs.
