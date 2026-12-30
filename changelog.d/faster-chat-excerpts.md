**Cutting excerpts from very long chats for a search answer takes less time when the answer has a size limit.**

### Changed
- With `packing` set to `breadth_capped`, GBrain now adds up an excerpt line by line instead of counting the whole excerpt again for each line. In a test with three chats of 2,400 short messages, this step went from about 510 ms to 29 ms. The excerpts are the same as before, and short chats take as long as they did.
