---
kind: fix
---
Installs with DEEPSEEK_API_KEY set and no Anthropic or OpenAI key now resolve bare-tier chat defaults to DeepSeek (deepseek:deepseek-flash and deepseek:deepseek-v4-pro) instead of falling back to the unkeyed Anthropic default. Set an explicit chat_model pin or remove DEEPSEEK_API_KEY if you only want DeepSeek used for pinned eval runs.
