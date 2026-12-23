**Held pages in `dream` take extraction after three repeated truncated or unparseable replies so broken pages stop re-billing on every cycle.**

### Fixed
- Hold pages whose `propose_takes` reply repeatedly fails with double-truncated output or unparseable prose-only output after 3 counted runs (releasable with `gbrain takes propose --retry-failed`, or automatically retried when the page body or prompt version changes).
- Keep the 5-page failure-streak halt and combined systemic breaker active across single-code and mixed `output_truncated`/`malformed` dead extractor lanes so a broken model lane halts instead of mass-holding pages. With four pages or fewer left in a run, an outage can still mark good pages as failed (this also happens at the default budget), with no page text lost and full recovery via `gbrain takes propose --retry-failed`.
