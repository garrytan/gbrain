**A claim you corrected no longer comes back when its old note is read again, and a claim the automatic purge removed no longer blocks new facts about the same person.**

### Fixed
- Automatic extraction leaves out a claim that `remember` with `replaces` corrected when it reads the same note again, on managed and unmanaged brains. The rest of the note is still saved, another note can still state the claim, and `remember` still brings it back on purpose. The old words typed into the same note again without a later date stay out, for example "Alice is the finance lead" after you corrected it (#13259).
- On a managed brain, a claim that went with a deleted note in the 72-hour purge is refused alone. Before, it refused every new fact about the same person found in the same note. The purge that `gbrain forget <id> --purge` runs still refuses the whole group (#13259).

### Added
- Extraction results name both kinds of claim under `skipped_claims`, with the entity, the claim and the reason (`claim_replaced` or `purged_content`).
- `gbrain doctor` lists corrected claims that were left out in the last 30 days, also by a background sync, with the note and the `gbrain remember` command that saves one after all. Remote callers see only the count.

### Known issues
- **Known issue (also in v0.60.882.0):** On a managed brain, one fact from a note can be missed. This needs three things in a row: the 72-hour purge removes a claim while that note's facts are being saved, gbrain stops right then, and the next extraction finds fewer facts in the note. The note itself is unchanged. To save the fact, state it with `gbrain remember` or edit the note.

<!-- behavior-change: replaced_and_expired_claims_13259 -->
