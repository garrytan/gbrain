**A fan-out aggregator that runs a second time still reports its children's results.**

### Fixed
- The `subagent_aggregator` job read its children's `child_done` messages through `readInbox`, which marks them read. When the aggregator ran again (its first attempt failed after the read and was retried, the stall sweep requeued it after its worker died, or `gbrain jobs retry` re-ran it), it found no message for any child and completed with every child `failed` ("no child_done message observed in inbox"), dropping the answers the children had returned. It now reads them with the queue's non-consuming `readChildCompletions`, so every run aggregates the same children.
