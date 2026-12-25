**A turn context cut short by the serve's assembly deadline now reports itself degraded instead of an empty real answer.**

### Fixed
- When the serve's turn-context deadline stops an arm (including the owner corrections arm), the response carries `degradedReason: server_budget`, so the hook records a degraded heartbeat and a saved owner correction is not silently missing from a slow turn.
