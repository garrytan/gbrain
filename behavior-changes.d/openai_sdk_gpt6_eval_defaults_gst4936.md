---
kind: default
---
Upgrading @ai-sdk/openai to 3.0.147 preserves reasoningEffort on GPT-6 models instead of dropping it with an unsupported warning. Under thinking off, gpt-6-luna, gpt-6-sol, and gpt-6.1-terra send reasoningEffort none at the requested output cap, gpt-6.2-sol, gpt-6-astra, and gpt-6.2-astra send reasoningEffort low with the 32,000-token reasoning headroom, and gpt-6.1-sol sends reasoningEffort low at the requested cap. The default judge panels for gbrain eval takes-quality and gbrain eval cross-modal now follow the model-config.ts defaults (openai:gpt-6.2-sol and anthropic:claude-opus-5-5 instead of openai:gpt-5.2 and anthropic:claude-opus-4-7); pass --models or --slot-a-model and --slot-b-model to pin an older panel.
