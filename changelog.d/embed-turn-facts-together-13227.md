**The facts found in one conversation turn are now embedded in one request instead of one request per fact.**

### Fixed

- After the model finds the facts of a turn, gbrain now sends their texts to the embedding provider together. Before, ten facts meant ten requests, one after another. When a session was compacted, which has an 8-second limit, slow embedding requests could use up the time, and none of the facts were saved until a later run paid for the model again. The number of embedded tokens stays the same. (#13227)
- If the provider refuses a request because of one text, gbrain sends each text on its own, so only the refused fact is stored without an embedding. (#13227)

Contributed by @DaCal90.
