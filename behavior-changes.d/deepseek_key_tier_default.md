---
kind: fix
---
Installs with DEEPSEEK_API_KEY set and no Anthropic or OpenAI key now resolve bare-tier chat and utility defaults to DeepSeek (deepseek:deepseek-flash and deepseek:deepseek-v4-pro) instead of falling back to the unkeyed Anthropic default. To opt out while keeping DEEPSEEK_API_KEY for pinned evals, pin both chat_model and expansion_model to another usable provider or unset DEEPSEEK_API_KEY in the ordinary process environment.
