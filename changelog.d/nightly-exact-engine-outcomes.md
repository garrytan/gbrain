**The nightly engine check now fails when an engine stops, skips checks, or refuses something that is not on its exact list of known gaps.**

### Changed
- Nightly engine checks now fail when an expected-pass engine stops, refuses, skips checks, or returns incomplete retrieval. Exact named refusal rows (scripts/engine-pregate-expected-refusals.json) remain separate from passing answers. Stale refusal rows fail. Issue routing recomputes the same policy instead of accepting a capability-wide known-gap label.
- A pull request that edits the refusal list or its policy module runs the nightly check, and a red run still saves its embedding cache.
- Each engine must now report every one of the 32 conformance checks exactly once, with real scores on every search arm, and only the privacy-fence check on the trusted CLI may differ. A nightly baseline update takes only results that pass the same rule. A run whose only failures are the listed refusals now updates the standing known-red issue instead of opening a new one.
- A refusal counts as a listed gap only when the engine says nothing ran, every engine must answer the run's whole question sample, a missing or broken score can no longer be averaged in as zero, and `--engines` with no value is refused instead of running every engine.
