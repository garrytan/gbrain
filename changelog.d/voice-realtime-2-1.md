**Browser calls with the voice recipe connect again, on OpenAI's `gpt-realtime-2.1`.** Before this version, browser calls with the default settings didn't work: OpenAI shut the default model down on May 7, 2026.

### Fixed
- The voice recipe's default model, `gpt-4o-realtime-preview`, was shut down by OpenAI on May 7, 2026, so every call failed with a 404. The default is now `gpt-realtime-2.1`. Its audio costs 20% less than the old model's did; text it writes, including its reasoning, costs 20% more. `OPENAI_REALTIME_MODEL` still overrides it.
- Mars and Venus asked OpenAI for two Gemini voices, which it refuses. In browser calls they now use OpenAI's `cedar` and `marin`.
- The code lives in your own repository: run `gbrain integrations install agent-voice --target <your repo> --refresh` to get the fix. If you set `OPENAI_REALTIME_MODEL=gpt-4o-realtime-preview` yourself, remove it.
- The Twilio recipe names the same model and shows today's prices.
