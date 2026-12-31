**Autopilot at an interval of 30 minutes or more keeps reading the brain's health.**

### Fixed
- When the hourly full cycle is due, autopilot leaves the health read to the next round. At an interval of an hour the cycle is due every round, so the health was never read; at 30 minutes it stopped once the brain scored 90 or more, and a brain that got worse later got no targeted repairs. The full cycle now makes it leave out the read at most once in a row. The installed service runs every five minutes and wasn't affected. Reported by @DaCal90.
