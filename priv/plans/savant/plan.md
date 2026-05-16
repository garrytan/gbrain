---
name: Savant
description: A brain for the rare polymathic workload. Cross-domain depth, no ceiling that matters.

stripe:
  lookup_key: plan_savant_1000000
  price_cents: 1000000
  was_price_cents: 1200000

docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest

fly:
  size: performance-4x
  memory_mb: 32768
  volume_gb: 200

inference:
  threshold_cents: 500000
---

# A brain you can put through anything

Savant is the most demanding configuration we offer. Dedicated
compute, generous storage, room for parallel deep dives across
many fields at once. For someone whose work involves synthesizing
across domains that don't usually talk to each other, and whose
brain has to keep all of it in working memory.

If you're not sure you need this tier, you don't.
