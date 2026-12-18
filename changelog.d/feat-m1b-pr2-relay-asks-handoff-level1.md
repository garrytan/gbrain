**Add Level 1 relay asks, epoch-fenced thread state, `/admin/handoff` lifecycle routes, and run-scoped participation verification to the opt-in relay store.**

### Added
- Added Level 1 relay ask and exchange state transitions, epoch-fenced thread state checkpoints, `/admin/handoff` lifecycle routes, and `verifyLevel1Participation` verification with cross-run isolation, grant-bound lease and reply guards, poison-pill handoff expiry, and post-handoff participation correlation (#12260).
- Kept `/admin/grants` and `/admin/handoff` opt-in when `options.relayStore` is configured so default `gbrain serve --http` continues returning `503 RELAY_UNAVAILABLE`.
