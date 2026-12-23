**Every GBrain eval, judge and panel now uses the newest frontier model of each family, and a daily check keeps it that way.**

### Changed
- `gbrain eval cross-modal`, `gbrain eval takes-quality` and the opt-in nightly quality probe judge with `anthropic:claude-opus-5-6` instead of `claude-opus-5-5`, at the same price. If you set your own judge models, they stay.
- `gbrain eval longmemeval --judge` no longer defaults to `gpt-4o`. The judge is `openai:gpt-6.3-astra`, or `anthropic:claude-opus-5-6` when an OpenAI model wrote the answers, so no model grades its own family. The default answering model is `anthropic:claude-sonnet-5-6`.
- A new judge starts a new series of scores. Don't compare them with older ones; run the baseline again with the new judge. Published results stay as dated history.
- The models your install uses for its own work don't change.

### For contributors
- `src/core/eval/frontier-models.json` lists the newest model for each eval seat. A daily workflow compares it with gstack's list and opens a pull request when they differ.
