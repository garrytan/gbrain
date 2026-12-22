**`gbrain claims check` no longer approves `85 %` when the allowed line says `8,5 %`.**

### Fixed
- `gbrain claims check` and the `check_claims` tool now read numbers the way the text writes them, such as `8,5 %`, `1.250.000`, `1 250`, `2,5 Millionen` and `3億円`. Before, `85 %` was approved by a line that says `8,5 %`, and `2,5 Milliarden` by `2,5 Millionen` (#13177).
- A number that can be read two ways, such as `1.250` in a Spanish sentence, is no longer approved by a guess. It comes back `not_found` with both readings.
- Drafts in Japanese, Chinese, Korean, Russian and other scripts are now compared. Before, every number in them was `not_found`.
- English sentences get the same answers as before.

<!-- behavior-change: claims_check_reads_numbers_13177 -->
