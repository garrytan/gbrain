**A claim you corrected no longer comes back when its old note is read again, and a claim the automatic purge removed no longer blocks new facts about the same person.**

### Fixed
- Automatic extraction leaves out a claim that `remember` with `replaces` corrected when it reads the same note again, on managed and unmanaged brains. The rest of the note is still saved, another note can still state the claim, and `remember` still brings it back on purpose (#13259).
- On a managed brain, a claim that went with a deleted note in the 72-hour purge is refused alone. Before, it refused every new fact about the same person found in the same note. The purge that `gbrain forget <id> --purge` runs still refuses the whole group (#13259).

### Added
- Extraction results name both kinds of claim under `skipped_claims`, with the entity, the claim and the reason (`claim_replaced` or `purged_content`).

<!-- behavior-change: replaced_and_expired_claims_13259 -->
