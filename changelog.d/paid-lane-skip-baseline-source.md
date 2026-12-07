**Show disabled paid coverage as skipped and record baseline source commits.**

The E2E summary preserves a disabled paid lane as skipped instead of rewriting its result to success. Required non-paid checks still gate the aggregate. New nightly quality baselines record the gbrain-evals source commit; historical baseline provenance remains unchanged.
