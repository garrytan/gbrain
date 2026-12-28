**A test now waits for a forget to finish before it checks what a later save does.**

### Fixed
- `test/forget-door-landed-gst2517.test.ts` read a write reply that was still pending as if the write had finished, and gave up after 20 immediate resubmissions. Its two write helpers now resubmit the same request after a short wait until the reply is settled, and fail with the pending reply if it never settles.
