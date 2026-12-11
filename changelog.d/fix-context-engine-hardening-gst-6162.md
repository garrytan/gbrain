**Harden OpenClaw context folding across multi-worker sessions and omitted budgets, fix unnamed MCP trailer stripping in prior-context parsing, and silence benign subagent-spawn workspace warnings.**

### Fixed
- Carry the planned tail-adjusted room into pending compaction execution so follow-up `assemble()` calls that omit `tokenBudget` still enforce the planned reservation while tightening when a smaller limit is passed (GST-6162).
- Persist pending compaction intent under the session lock in `pending-fold.json` before returning `compacted: true` for multi-worker and cross-restart handoff, delegating when staging cannot persist (GST-6162).
- Limit fold freshness touches to the session ownership marker without stamping unloaded `index.json` signatures onto stale maps, and invalidate cached fold maps while preserving the fold ID high-water mark when a sibling worker prunes `index.json` (GST-6162).
- Strip `[gbrain ...]` notice trailers per content block before joining and match single-newline, CRLF, and space-joined trailers in `prior-context.ts` fallback parsers so unnamed `list_pages` results no longer suppress proactive pointers and opened pages still suppress accurately (GST-6162).
- Defer the missing-`workspaceDir` warning in `gbrain-context-engine` until a workspace-requiring turn or compaction method runs so multi-agent `prepareSubagentSpawn` probes log zero spurious warnings without weakening main-turn diagnostics (GST-6162).
