**A test now waits for a forget to finish before it checks what a later save does.**

### Fixed
- `test/forget-door-landed-gst2517.test.ts` read a write reply that was still pending as if the write had finished, and gave up after 20 immediate resubmissions. It now resubmits the same request with a short wait until the write settles, and fails with the pending reply if it never does, so the test never checks a later save against a forget that hasn't committed.
