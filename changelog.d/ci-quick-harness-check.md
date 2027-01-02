**The required `keyless` check answers in under two minutes instead of about eleven.**

### Changed
- For contributors: `keyless` checks the same things on the same brains (479 member-scoped calls, 36 assertions, no page outside a grant) but fetches, builds and probes side by side on a 16-core machine: 110 seconds from push to result, where it took 9 to 12 minutes. It reads the public g-harness-evals, so it no longer needs a token, and no longer skips itself when one is missing.
