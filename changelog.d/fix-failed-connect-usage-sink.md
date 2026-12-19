**An engine whose connection attempt fails is no longer kept in memory for the life of the process, so a degraded `gbrain serve` stops growing while its database is down or refuses its credentials.**

### Fixed
- Every engine `createEngine` makes puts its chat-usage sink on a process-wide stack, which only `disconnect()` cleared. Nothing disconnects an engine whose connect threw (a degraded serve's reconnect attempts, `connectEngine`, a mount that fails to open), so each failed attempt kept its engine, pool counters and closures for good: a serve whose database refused its password held one more engine every five seconds while clients kept calling. An engine whose first connect fails now leaves the stack; a connected engine keeps its entry across a failed reconnect, as before.
