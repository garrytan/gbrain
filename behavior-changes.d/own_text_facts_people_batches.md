---
kind: default
---
Three places no longer hold private text back from the models you configured. gbrain facts relink sends private facts to the fact-extraction model (--include-private is no longer needed; --no-llm still keeps the run free of model calls). The people model check, if you turned it on, follows a model or source you change later instead of stopping until you turn it on again. If you turned on the Anthropic batch route, private pages, owner-only sources and chat transcripts now go into batches too, without gbrain batch allow; Anthropic keeps a batch for up to 29 days and gbrain deletes it once the answers are stored. To stop batching, run gbrain config set cycle.extract_atoms.route sync. Spending caps are unchanged.
