**A dream answer you already paid for is saved after a checkout refresh instead of being lost and paid for again.**

### Fixed
- When `gbrain sources refresh` starts while dream synthesis waits for its model, the finished answer is kept. The same run saves it once the refresh ends, or the next run does, without a second model call. This also holds for a refresh that was interrupted or that needs you to resolve it: no later run pays for the same transcript again. (#13989)
- Synthesis, `gbrain enrich`, atoms and concept pages check for a running refresh before they pay a model. They wait up to 10 minutes per run and otherwise leave the work for the next run. (#13967)
- A refresh at the last step of synthesis puts that step off to the next run instead of failing the phase.

Contributed by @DaCal90 (#13967).

<!-- behavior-change: paid_results_survive_refresh_13989 -->
