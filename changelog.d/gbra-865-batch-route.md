**Atom extraction can run through Anthropic's batch API at half the per-token price, with atoms arriving on a later run; it is off until you turn it on.**

### Added
- `gbrain config set cycle.extract_atoms.route batch` sends the `extract_atoms` dream phase's model calls through Anthropic Message Batches (half the normal per-token price; answers usually within an hour, at most a day). A run stores each page's exact request, leaves the page unmarked and sends one batch; a later run collects the results first and applies each answer through the same code as the normal route, so the atoms match. Needs a native Anthropic model, `ANTHROPIC_API_KEY` and no custom base URL; otherwise the run prints `model_batch_route_unavailable` and uses the normal route. (#9820)
- Each request's worst case is held at the batch price against `cycle.extract_atoms.budget_usd` before anything is sent, and what Anthropic bills is recorded when the results arrive.
- Only pages everyone in the brain can read are batched by default. Private and owner-only pages and chat transcripts need `gbrain batch allow <source> --yes`, which first prints Anthropic's 29-day batch retention terms; the grant covers the source as it exists now, and `gbrain batch revoke` undoes it. Every batch is deleted at Anthropic once its answers are stored, and purging a page clears its stored answer.
- `gbrain batch status | pickup [--wait <s>] | cancel | allow | revoke` manage batches, and `gbrain doctor` reports unconfirmed, quarantined, expired or unapplied batches as `model_batches_stuck`. A drain whose remaining pages wait on a batch stops `batch_pending`. Works the same on brains with no git repository. Guide: docs/guides/batch-route.md.

<!-- behavior-change: extract_atoms_batch_route_9820 -->
