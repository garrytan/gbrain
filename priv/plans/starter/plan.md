---
name: Starter
description: Enough to get going — connects your email and calendar.

stripe:
  lookup_key: plan_starter_20000
  price_cents: 20000

docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest

fly:
  size: shared-cpu-2x
  memory_mb: 4096
  volume_gb: 10

inference:
  threshold_cents: 10000
---

# An agent that keeps up

Good for one person who wants their agent reading email and calendar,
keeping notes on people, and surfacing what matters before meetings.

Steady daily use without worrying about limits.
