**The experimental Rust engine now answers the trust review's flagged-page list and its flagged-proposal marks, so `trust review` no longer leaves them out when the engine's catalog does not list the receipts table.**

### Changed
- Both engines gain two storage reads, `listFlaggedPages` and `listActivationSuppressedPageIds`. The trust review uses them in place of its two raw statements, so PGLite and Postgres answer exactly as before, and every engine answers the same whether or not its catalog lists `write_gate_receipts`.
