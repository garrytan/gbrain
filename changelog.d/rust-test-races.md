**Two tests of the opt-in Rust engine no longer fail when Git is still at work in the background.**

### Tests
- The test of kills at every step copied a repository while Git tidied it up, and the test of an older program on a newer brain read a repository that a killed engine's Git was still changing. Neither failure was the engine's.

<!-- public-surface: no-behavior-change: only tests -->
