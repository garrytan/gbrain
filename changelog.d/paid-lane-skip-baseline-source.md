**Show disabled paid coverage as skipped and record baseline source commits.**

The E2E summary preserves a disabled paid lane as skipped instead of rewriting its result to success. Required non-paid checks still gate the aggregate. New nightly quality baselines record the verified gbrain-evals commit and evaluator content hash per engine. Partial refreshes preserve each retained engine’s provenance, or mark legacy provenance as unknown. The runner checks source identity before module loading and after measurement.
