**Switch default eval judge panels from GPT-6.2 Sol to Gemini 4 Neon across cross-modal and takes-quality evals.**

<!-- behavior-change: eval_defaults_gemini_4_neon_gst5321 -->

### Changed
- Replace `openai:gpt-6.2-sol` with `google:gemini-4-neon` in the default judge panels for `gbrain eval cross-modal` and `gbrain eval takes-quality`, using `deepseek:deepseek-v4-pro` as the third provider in `takes-quality` so both panels span Google, Anthropic, and DeepSeek while keeping runtime OpenAI provider defaults untouched (GST-5321).
- Cap an omitted `--limit` in `gbrain eval cross-modal --batch` to fit under the default `--max-usd` guard when `--yes` is not passed, while preserving explicit `--limit` values and the nightly quality probe's 10-question `--yes` runs (GST-5321).
- Add a pre-flight quorum check in `gbrain eval takes-quality run` that fails fast before any paid judge call when fewer than two panel models have configured provider keys, naming the missing keys and `--models` override (GST-5321).
- Update active eval docs and tests for the new default panel, pre-flight cost estimates, and `--slot-a-model` / `--models` override paths (GST-5321).
