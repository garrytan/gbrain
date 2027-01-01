**Four long tests are split, and the entity card's speed test no longer fails because of a busy machine.**

### Changed
- Four serial test files that took up to 234 of their 300 seconds on a slow machine are two files each now, with the same checks.
- The speed test of the entity card takes a second look when the card reads over its limit: it compares the card with a fixed query on the same database, which a busy machine slows just as much. The limit itself is unchanged, and a card that is 40% slower still fails.
