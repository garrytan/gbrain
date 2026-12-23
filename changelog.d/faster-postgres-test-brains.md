**GBrain's PostgreSQL tests spend much less time setting up.**

### Changed
- Each PostgreSQL test copies one prepared database instead of running all migrations again. The tests themselves are unchanged.
