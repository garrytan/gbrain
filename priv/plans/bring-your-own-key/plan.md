---
name: Use your own key
description: >
  Comp / trial tier. The customer provides their own Anthropic or
  OpenAI API key, so their inference cost lands on their account
  rather than the mothership's. Not sold via Stripe — only minted
  by `mix gbrain.promo.mint` and redeemed via /gratis/:token.

stripe:
  lookup_key: plan_customer_key_internal
  price_cents: 0

docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest

fly:
  size: shared-cpu-2x
  memory_mb: 4096
  volume_gb: 10

inference:
  customer_key: true
  threshold_cents: 0
---

# Use your own key

The hackathon / trial tier. The harness boots with the same compute
profile as Explorer; the difference is that inference calls hit the
customer's own provider key rather than the shared mothership key.
