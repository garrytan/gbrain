**Switch default eval judge panels from GPT-6.2 Sol to Gemini 4 Neon across cross-modal and takes-quality evals.**

<!-- behavior-change: eval_defaults_gemini_4_neon_gst5321 -->

### Changed
- Replace `openai:gpt-6.2-sol` with `google:gemini-4-neon` in the default judge panels for `gbrain eval cross-modal` and `gbrain eval takes-quality`, using `deepseek:deepseek-v4-pro` as the third provider in `takes-quality` so both panels span Google, Anthropic, and DeepSeek while keeping runtime OpenAI provider defaults untouched (GST-5321).
- Update active eval docs and tests for the new default panel, including the `google:gemini-4-neon` low-thinking 32,000-token output cap pre-flight estimate note and `--slot-a-model` / `--models` override paths (GST-5321).
