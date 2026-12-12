**Retire stale generated concepts, converge host-only shared skills, fix nightly probe judging, exclude assistant turns from chronicle extraction, and clarify Windows native-lock, ingestion, and trust docs.**

### Fixed
- Retired stale generated concept pages whose live atom count dropped below threshold through the new `concept` generation adapter with soft-delete versioning and restore support, while leaving human-authored and curated concept pages untouched (#9652).
- Converged shared-skill enrollment when every blocked skill is unservable only on the current host surface, keeping blocked skills out of `active.json` and refused by admission while preventing indefinite enrollment stalls (#9062).
- Forwarded `question_date` through LongMemEval nightly probe rows and judge tasks, tightened the direct reader prompt and directness rubric, and replaced the placeholder city in the nightly fixture (#7501).
- Surfaced actionable OS error details when the native lock addon fails to load on Windows (including Smart App Control and `ERR_DLOPEN_FAILED`) instead of falling back to a generic reinstall message, and documented the Windows Postgres vs PGLite guidance in `docs/ENGINES.md` (#10967).
- Excluded assistant turns deterministically when building chronicle judge input on conversation pages, retired prior events when direct extraction sees an assistant-only conversation, and attached speaker attribution to extracted events while leaving meeting transcripts untouched (#7937).
- Clarified `docs/guides/data-ingestion.md` and ingestion module comments so they reflect that no production ingestion CLI or daemon runner is wired yet (#8812), and documented sync-managed frontmatter provenance re-flagging in `docs/guides/memory-trust.md` (#6919).
