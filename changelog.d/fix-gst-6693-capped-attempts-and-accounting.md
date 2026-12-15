**Budget-capped model calls now run one attempt per reservation and keep failed-call spend on the books.**

### Fixed
- Capped chat calls and evaluation judges no longer issue hidden SDK retries or unreserved schema-fallback retries behind a single budget reservation, while uncapped calls preserve their default retry behavior.
- Failed calls across content repair, fence repair, people synthesis, and metered daily-ledger callers now preserve sanitized reported token usage and long-prompt floors instead of dropping usage or clearing holds on HTTP status alone.
- Capped cross-modal evaluation batches without `--yes` now refuse unpriced paid or router-backed judge models and unreadable configured pricing overrides before dispatching, while continuing to allow truly local zero-cost models and valid price overrides.
- LongMemEval judge rows, QA accuracy summaries, and takes-quality evaluation runs now keep known numeric spend intact while exposing optional unknown-bill attempt counts and conservative holds whenever an attempt fails without usable billing data.
