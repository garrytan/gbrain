---
name: Bring Your Own Key
description: >
  We host the brain. You pay your AI provider direct, with your own
  API key. Lower platform fee, no margin on inference.
image: /branding/plans/explorer.png

stripe:
  lookup_key: plan_byok_15000
  price_cents: 15000

docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest

fly:
  size: shared-cpu-2x
  memory_mb: 4096
  volume_gb: 10

inference:
  byok: true
---

# Use your own Anthropic or OpenAI key

Same brain, same abilities, same hosting. The difference is who pays
for inference: you do, directly, with a key you control. We don't
mark up tokens; you watch usage in the provider's dashboard you
already have open.

Best when you already pay one of the big providers and want a hosted
agent that runs on top of your existing relationship, your existing
budget, your existing rate limits.
