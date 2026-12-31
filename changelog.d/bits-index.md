**New questions are answered faster on large Postgres brains, with and without `--since`.**

### Added
- When the vector index is larger than Postgres' memory, every new question had to read thousands of its blocks from disk. GBrain now builds a second, small index on such a brain by itself, about a twentieth of the size, so it stays in memory. It picks the passages worth a look, and those are scored with the whole vectors as before.
- @@NUMBERS@@
- It is built in the background while searches and saves go on, and searches use it once it is complete. `gbrain doctor` and `gbrain embeddings bits status` say what it is doing. Turn it off with `gbrain config set search.vector_bits_index false`. Small brains and PGLite stay as they are.
- It also builds on managed databases, where the half-precision index waited for good because nobody could read the server's free disk. Up to 2,000 dimensions it takes that index's place, unless that one is already there or was chosen.

<!-- behavior-change: vector_bits_index_default_on -->
