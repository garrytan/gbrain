---
name: Savant
description: >
  The work you'd build a whole research team to do — parallel
  investigations across dozens of sources, the editorial agenda
  drafted Sunday night, first drafts in your team's voice ready
  by Monday standup. The $500K headline that gets shelved every
  year. $10,000/mo: the team's output, no team.

stripe:
  lookup_key: plan_savant_1000000
  price_cents: 1000000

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
