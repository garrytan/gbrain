**Setting `GBRAIN_F6=1` extracts structured facts from conversation pages as soon as they are saved or synced, making new conversation facts queryable immediately without waiting for a bulk extraction run.**

### Added
- Opt-in inline conversation fact extraction under `GBRAIN_F6=1` across incremental page writes (`put_page`, `edit_page`, `capture`, `append_page`, `put_pages`) and incremental `sync` runs, covering both repo-less and git-backed brains.
- Spend and runtime guardrails (`GBRAIN_F6_EXTRACT_CAP_USD`, `GBRAIN_F6_INCREMENTAL_TIMEOUT_MS`, `GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS`) that fail open on provider errors, missing API keys, exhausted budgets, or timeouts without rolling back committed page writes.
- Fail-closed trust boundaries that keep inline extraction off for remote HTTP callers, subagents, confined writers, guest writes, internal repair writes, excluded pages, and managed local-stdio writes, while leaving default behavior unchanged with zero model calls when `GBRAIN_F6` is unset or off.
