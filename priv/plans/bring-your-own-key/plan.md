---
name: Bring your own key
description: >
  Comp / trial tier. The customer brings their own Anthropic or
  OpenAI API key, so their inference cost lands on their account
  rather than the mothership's. Not sold via Stripe — only minted
  by `mix gbrain.promo.mint` and redeemed via /gratis/:token.

stripe:
  lookup_key: plan_bring_your_own_key_internal
  price_cents: 0

docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest

fly:
  size: shared-cpu-2x
  memory_mb: 4096
  volume_gb: 10

inference:
  bring_your_own_key: true
  threshold_cents: 0
---

# Bring your own key

The hackathon / trial tier. The harness boots with the same compute
profile as Explorer; the difference is that inference calls hit the
customer's own provider key rather than the shared mothership key.
