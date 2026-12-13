**A checkout refresh no longer makes concept maintenance count a refused first write as a failure.**

### Fixed
- When a refresh blocks a concept write before the writer queues it, maintenance warns and considers the concept again on its normal schedule. Earlier commits stand. A later run may repeat synthesis, including a paid model call.

<!-- behavior-change: concept_refresh_refusal -->
