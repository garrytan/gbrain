---
name: Explorer
description: >
  The work you'd love an executive assistant for — reading long
  emails, prepping you before every meeting, keeping notes on
  every person. The $80K hire that never quite makes sense.
  $200/mo: the work, no hire.

stripe:
  lookup_key: plan_explorer_20000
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

# A brain you can think out loud with

Explorer is sized for one person's regular use. Drop in notes, point
it at documents, ask it anything you'd ask a smart friend who's read
everything you've shown it. It remembers across sessions, searches
its own memory, and stays out of your way.

For someone learning a new field, working a side project, or
keeping a second mind on the material they're already reading.
