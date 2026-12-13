**Doctor keeps routine reports short and flags incomplete checks.**

### Fixed

- Doctor summarizes past changes instead of printing every release on each run. Use `gbrain doctor --only behavior_changes` for the full list. Contributed by @DaCal90 (#11611) and @Masashi-Ono0611 (#11624).
- Doctor counts only eligible pages when ranking a Git sample, distinguishes oversized files from missing ones, and warns when older sync deletions remain unchecked. Contributed by @Masashi-Ono0611 (#11653, #11591, #11647).
- An invalid save cursor no longer records edits during a skill refresh. An unknown onboarding mode stops before any work starts, even with a spending cap. Contributed by @Masashi-Ono0611 (#11631, #11562).
- An embedding repair preview counts only effects queued for another attempt. One effect can cover several pages. When you ask who wrote several rows, the suggested retry uses the first row you named. Recalled facts omit spaced Markdown dividers. Contributed by @Masashi-Ono0611 (#11651, #11656, #11557).
- Search no longer suggests a page type just because its name appears inside an identifier like `event_id`. Contributed by @smdesai27 (#11691).

<!-- behavior-change: doctor_coverage_and_disclosure -->
<!-- behavior-change: skill_save_and_onboard_validation -->
<!-- behavior-change: search_and_repair_hints -->
