**gbrain doctor now defaults to a concise summary of headline scores, warnings, and failures (--verbose lists all checks), stops penalizing keyless-by-choice brains in brain_score, and fixes skill_currency claiming it runs inside the gbrain repo on global installs.**

<!-- behavior-change: doctor_summary_keyless_score_gst4900 -->

### Changed
- Plain `gbrain doctor` now prints headline scores, top issues, warnings, and failures with a single count line for passing and informational checks instead of dumping over 300 lines. Pass `--verbose` to list every check, while `--only` and `--json` keep their full output.
- The doctor `brain_score` check excludes the 35-point embedding component and rescales the four active graph components when embeddings are disabled by choice, so a healthy zero-key setup is no longer warned at 50/100.

### Fixed
- The `skill_currency` doctor check now reports that it is using bundled skills from the gbrain install when invoked from a global install or outside a repository checkout instead of claiming it is running inside the gbrain repo.
