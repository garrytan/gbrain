---
kind: default
---
The default judge panels for gbrain eval cross-modal and gbrain eval takes-quality now use google:gemini-4-neon, anthropic:claude-opus-5-5, and deepseek:deepseek-v4-pro instead of openai:gpt-6.2-sol (with deepseek:deepseek-v4-pro replacing google:gemini-3.5-flash-lite in takes-quality so both panels span three distinct provider families). Under thinking off, google:gemini-4-neon sends thinkingLevel low with a 32,000-token output cap floor, so pre-flight estimates reflect that ceiling. Pass --slot-a-model / --slot-b-model / --slot-c-model, models.eval.cross_modal.slot_*, or --models to pin a different panel.
