**On a large brain, autopilot no longer slows searches down by reading whole tables every few minutes.**

### Fixed
- Autopilot reads the brain's health before each round to decide what needs repair. On a test brain of 800,000 pages that read took 25 to 38 seconds and went through the chunks table once and the pages table twice, every five minutes. It now rests a hundred times as long as the last read took, at most an hour; a small brain is still read every round. New commits, retried syncs and the hourly full cycle don't wait for it.
