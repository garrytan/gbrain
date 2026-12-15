REVIEWED_TREE: 5d3a5ffa8f927e58a4b62b772efe10ee2b641fb1 /var/tmp/c1/wt
REVIEW_VERDICT: blocking=1 at=test/c1-carry-fresh-rust-mcp-lineage.test.ts:118

1. **Search assertions depend on the parent process’s configuration.** `test/c1-carry-fresh-rust-mcp-lineage.test.ts:118` — `openFreshBrain` initializes with `--no-embedding`, but `callTool` omits the generated configuration and runs outside the temporary home. Dispatch consequently reads the parent’s configuration. With `GBRAIN_HOME` pointing to an existing keyless brain, `embedding-disabled.ts` recognizes the explicit opt-out and `degraded-stamp.ts` suppresses `embed_unavailable` and `keyword_zero`, failing both new assertions. The default isolated run instead pins a missing-provider notice that misrepresents the initialized brain. Scope dispatch to the fixture home and regenerate the expected responses.
   
   Severity: Medium  
   Blocks: yes

2. **Failed fixture initialization leaks resources.** `test/c1-carry-fresh-rust-mcp-lineage.test.ts:87` — The helper creates a temporary directory and opens an engine before transferring cleanup responsibility to its caller. If page insertion, alias creation, or token insertion throws, neither caller receives the resources to clean up. The Rust teardown can additionally call `rmSync` with an undefined path. Clean up partially initialized fixtures inside the helper before rethrowing.
   
   Severity: Low  
   Blocks: no

Static review only. Tests were not executed.

Recommendation: Request changes because the new MCP search assertions can fail under an existing keyless configuration and pin the wrong behavior for the initialized brain.
VERDICT: FINDINGS