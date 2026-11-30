**Shadow mode's repair passes no longer pile up and fail when the follow helper process is gone or busy.**

### Fixed
- When the process that applies writes to the shadow copy was stopped (for example by the system running out of memory) or restarted, every repair pass queued behind it failed at once. On a very large brain that was hundreds of failed passes in half a second, and none of the repairs finished. A repair pass that finds no helper now waits 1 second before the next one, then 2, doubling up to 60 seconds, and starts over at 1 second after the helper answers. The relations that still need repair stay on the list, so nothing is skipped.
- At most one extra repair pass waits behind the one that is running. It picks up every relation marked as needing repair at the moment it starts, instead of a list fixed when it was queued.
- The checks a pass makes before and after it repairs (the helper's state, its repair plan and the coverage restore) used to give up after a flat 30 seconds, even when the helper was busy with a long queue of writes ahead of them. They now wait 30 seconds plus a quarter of a second for each queued write, up to 5 minutes. A check that still times out counts as a busy helper, so the next pass waits as above.
- Nothing about what the shadow copy stores changes, and the swap checks read the same values as before.
