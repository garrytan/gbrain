**GBrain's database tests spend much less time setting up.**

### Changed
- Each PostgreSQL test copies one prepared database instead of running all migrations again. The tests themselves are unchanged.
- The prepared PGLite test brain is saved after a checkpoint, so opening a copy no longer replays its whole setup.
