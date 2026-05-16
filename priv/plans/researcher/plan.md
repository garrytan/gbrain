---
name: Researcher
description: >
  Deep reads of 200-page filings. Dossiers on demand. The
  agendas, filings, and dockets your team should be reading
  every morning.
image: /branding/plans/researcher.png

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
