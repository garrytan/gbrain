**System One no longer holds your own private pages, facts and conversations back from the decision provider you configured.**

### Changed

- An unset `decide.egress.private` now means allow. Search ranking, answerability, triage and the contradiction sweep judge private pages and facts like all others, where a TypeSafe provider used to be refused with `egress_private_denied` or skip them without a score. A `deny` you saved keeps working, and so do `decide.egress.deny_sources` and the daily cap.
- An unset `decide.egress.typesafe.query`, `.candidates`, `.facts` or `.conversation` means allow too. Set one to `deny` to turn that kind of text off for TypeSafe.
- `gbrain decide probe --query` no longer leaves private results out of its preview.

<!-- behavior-change: system_one_private_default -->
