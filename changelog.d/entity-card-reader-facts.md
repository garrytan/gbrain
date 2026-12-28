**Entity cards show every fact the reader may read again.**

### Fixed
- `entity`, `context_pack` and `delta` left out a member's own saved facts, and the private facts of a key made with `--private-facts granted-sources`, when the entity had no fact everybody may read. `recall` showed them. Contributed by @DaCal90.
