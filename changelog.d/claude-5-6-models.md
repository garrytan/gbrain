**Claude Opus 5.6 and Sonnet 5.6 now work in every GBrain call, with the right prices and context size.**

### Fixed
- Calls that ask a model to skip thinking, such as fact tagging, page summaries and repairs, no longer fail with an error on `anthropic:claude-opus-5-6` and `anthropic:claude-sonnet-5-6`. These two models always think, so GBrain now asks for the lowest effort and leaves room for it. Reported by @thebergerking91 (#13105).
- A `provider_chat_options` setting that turns thinking off or gives it a token budget no longer breaks chats with these two models. GBrain sends the setting they accept instead.
- Cost estimates and spending limits know the price of both models, including cache reads.

### Added
- Both models are in the model lists for `anthropic` and `claude-cli`, with their context size of 1,000,000 tokens. Nobody's current model changes. `gbrain models` now names them as the newer version when you use an older Opus or Sonnet.
