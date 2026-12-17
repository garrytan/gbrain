**Preserve `trust_lowering_refused` guidance across persistence receipts, allow `refuse_lowering` on default MCP surfaces, remove large-file CLI drop-flag nudges, and document the companion status page pattern (GST-7048).**

### Fixed
- Propagated closed `TrustLoweringRefusalDetail` metadata through `persistence_requests.error_detail`, `writeResponse`, `put_pages` batch item rendering, and `error-registry.ts` so `trust_lowering_refused` never collapses to `storage_error` or `host_admin` recovery guidance across local and remote writes (GST-7048).
- Allowlisted `refuse_lowering` in `STARTER_CALLABLE_PARAMS` for `put_page` and `edit_page` with zero added `tools/list` schema bytes so default `core` and `starter` MCP installs accept `refuse_lowering` without `param_not_on_surface` errors (GST-7048).
- Replaced the generic `Drop those flags` suggestion in large-file `gbrain append --file` and `gbrain put --file` refusals with trust-preserving guidance whenever `--refuse-lowering` is passed (GST-7048).

### Documentation
- Added the `Scoped status updates` guide in `docs/guides/memory-trust.md` covering linked `<slug>-status` companion pages (`note` type, opted-out `facts_backstop`, explicit `readable_by` privacy inheritance, collision guard, rename hygiene, ENG-1 fence boundary, and `sources writer failures` instrumentation) and registered `trust_lowering_refused` in `docs/guides/write-refusals.md` (GST-7048).
