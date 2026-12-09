# Scratch audit backup — never merge into a PR

This branch only preserves the ownership audit script, its manifest, and the original 291-method ledger. Do not merge or cherry-pick this branch into a product cut or PR.

Run from a checkout with Bun and repository dependencies:

```bash
bun .scratch/parts89-surface/parts89-surface-audit.ts \
  --repo /absolute/path/to/the/cut \
  --manifest .scratch/parts89-surface/rust-cut-plan-source.json \
  --output /var/tmp/surface-audit.json
```

The script reads the supplied checkout's current interface collector and test files. It does not build or load a Rust addon. It does not connect to a database or use credentials. The result changes as real test coverage changes.

The manifest preserves the approved historical ownership map. Three method assignments use Ember's later caller-based Part 6 ruling, explicitly recorded by the script and ledger.

## Strict denominator

The audit unions the current interface with callable method units promised by the ownership manifest. Promised methods absent from the checkout remain gaps even when tests mention them. `source.absent_method_count` and rows marked `absent:` expose these gaps. The audit records static references, not passing three-engine parity or tested typed refusals. Runtime evidence remains mandatory; no zero-gap result alone proves readiness.
