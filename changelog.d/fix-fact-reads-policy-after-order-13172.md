**Saved facts reach the agent again on Postgres brains with tens of thousands of recent facts and few withdrawn ones.**

### Fixed
- The prompt hook, `context_pack` and `delta` read the newest or oldest facts in index order and check the read policy on each one until the limit is met. Before, Postgres checked the policy on every fact in the window, so a brain with 16,000 to 64,000 facts saved in the last 90 days missed the hook's 300 ms and the agent got no saved facts. A brain with thousands of withdrawn facts can still miss it, because each check scans the withdrawals; the index for that check follows separately (#13172).
- `query` and `recall` rank facts by words or by vector first and check the read policy best match first. A remote caller's nearest-facts read uses the vector index, and runs the query from before this change again when the index walk returns fewer facts than asked. That query is approximate too, so it can still return fewer.
- A caller with a trust floor (`min_trust`, `gbrain auth create --min-trust`, `trust.read_policy=filter`) has the read policy checked only on facts at or above the floor.
- Every read still returns only the facts the caller's read policy admits.
