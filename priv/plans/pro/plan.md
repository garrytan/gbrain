---
name: Pro
description: For power users — more tokens, more connections, faster.

stripe:
  lookup_key: plan_pro_29900
  price_cents: 29900

docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest

fly:
  size: shared-cpu-8x
  memory_mb: 16384
  volume_gb: 1
---

# A harness that works as hard as you do

Everything in Starter, plus room to connect Slack, process more
files, and run heavier workloads. 16 GB machine.

Good for founders, execs, or anyone whose inbox is a full-time job.
