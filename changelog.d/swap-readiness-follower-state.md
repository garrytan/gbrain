**`gbrain engine swap --plan` no longer says READY while the shadow follower is stopped or the seed needs a reseed.**

### Fixed
- The first swap criterion (shadow duration) now reads the follower's own state. A shadow that is switched off, a follower that has not written in over a minute, a seed taken before row digests were kept, and an unseeded or unknown follower each make the plan NOT READY with `follower_behind`, and the criterion names the state. Before, the plan ignored that state and could say READY while nothing was following. A healthy, following shadow still reads READY.
- A malformed count in the shadow status no longer counts as evidence. Counts must be whole numbers of zero or more, recall values must be between 0 and 1, and lag values must be zero or more; any other value reads as missing, as does a read row with a bad `successful` or `minimum`.
