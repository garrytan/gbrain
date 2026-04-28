---
name: Starter
description: Enough to get going — connects your email and calendar.

stripe:
  lookup_key: plan_starter_16900
  price_cents: 16900

docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest

fly:
  size: shared-cpu-4x
  memory_mb: 8192
  volume_gb: 1
---

# A brain that keeps up

Good for one person who wants their brain reading email and calendar,
keeping notes on people, and surfacing what matters before meetings.

Runs on an 8 GB machine — enough for steady daily use without
worrying about limits.
