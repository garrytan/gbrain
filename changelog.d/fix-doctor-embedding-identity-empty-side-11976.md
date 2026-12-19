**`gbrain doctor` no longer calls an `embedding_model` row with an empty provider or model provider-qualified.**

### Fixed
- **`embedding_identity_unqualified` and an empty side** — The check passed any `embedding_model` row with a `:` or `/` anywhere, so `:text-embedding-3-small` or `openai:` was reported as recorded with its provider, while managed fact extraction refuses such a row (`embedding_configuration`) and the check's own rewrite preview needs a name on both sides. A row now passes only with a provider and a model around the first separator, as gbrain splits model ids elsewhere; `provider:model` and the slash spelling still pass, and the preview for a row with an empty provider names the configured model without calling it a model switch. (#11976)
