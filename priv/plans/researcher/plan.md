---
name: Researcher
description: >
  The work you'd love a research analyst on staff doing daily —
  filing watches, deep reads of 200-page documents, dossiers on
  demand. The $150K+ headcount your team can't justify.
  $2,000/mo: the work, no hire.

stripe:
  lookup_key: plan_researcher_200000
  price_cents: 200000

docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest

fly:
  size: shared-cpu-8x
  memory_mb: 16384
  volume_gb: 50

inference:
  threshold_cents: 100000
---

# A brain that keeps up with your actual workload

Researcher is sized for the person whose practice depends on having
a brain that can carry more at once. Bigger context, more storage,
more parallel threads. The kind of work where you're not just
asking a question, you're running an ongoing investigation across
many sources, many weeks, many drafts.

For someone whose work IS reading, writing, and synthesizing.
