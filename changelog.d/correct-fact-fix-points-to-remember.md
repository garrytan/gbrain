**A correction with no stated rule now points the agent at remember instead of a refusal it retries.**

<!-- behavior-change: correct_fact_fix_points_to_remember_gst4356 -->

### Fixed
- `correct` called with `fact_id` and `corrected_fact` but no `rule` still refuses (`invalid_params`), and the refusal now names the `remember` call (`fact` plus `replaces`) that fixes the fact, so agents stop retrying `correct` or inventing a rule. Its tool text says `rule` is required and is the user's own words. (GST-4356)
- `entity` called with `name` and an empty `names` list returns the single card instead of refusing. (GST-4356)
