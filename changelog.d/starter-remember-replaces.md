**Starter connections can now use the `remember` fix that `correct` gives for a fact with no rule.**

### Fixed
- On the starter MCP surface, `remember` now accepts `replaces` (single and batch items), so the `remember {fact, replaces}` call that `correct`'s rule-less refusal names works there instead of being refused as off the surface. The target checks still apply, and a lower-trust write is still held for the owner. (GST-4356)
- The correction-pipeline skill sends a fact fix with no stated rule to `remember` with `replaces`, instead of inventing a rule. (GST-4356)
