**A facts search on an engine that refuses one of its reads now says so, instead of returning unfiltered results.**

### Fixed
- The fact source-page step and the slot-history entity lookup caught every error and carried on, so a refused read (`engine_capability_missing`, as the Rust engine answers) looked like "no pages" or "one slug". They now let the refusal through; any other read error still falls open.
