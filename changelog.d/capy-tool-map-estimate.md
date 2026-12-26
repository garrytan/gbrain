---
important: regression
---

**Model calls with tools work again on the gateway tool loop, with a spending limit or `spend.hook`, and from MCP agent jobs.**

### Fixed
- Since 0.60.889.0, a model call that gave the model tools failed with `{} is not iterable` before anything was sent, when it went out through the AI SDK and either `spend.hook` was set (GBrain sets one itself where you had dollar limits) or the job ran under a spending record or grant: `gbrain jobs submit subagent` and MCP `submit_agent` jobs. This hit subagent jobs on the gateway tool loop (`agent.use_gateway_loop`, which OpenAI and other non-Anthropic models need, and `openrouter:` models that route there by themselves), and `skillopt` with a hook. Anthropic models on the default loop were not affected.
- Nothing was spent or lost. A job that died on this can be run again with `gbrain jobs retry <id>`. If the nightly patterns step paused after three failures, `gbrain dream reset-key` with the key it names starts it again.

Contributed by @devty.
