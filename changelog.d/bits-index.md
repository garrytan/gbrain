**Searches limited by date, type or source are answered faster on large Postgres brains.**

### Added
- When the vector index is larger than Postgres' memory, a new question with `--since`, `--type` or a small source had to read ten thousand of its blocks and more from disk, because it passed every passage the limit drops. GBrain now builds a second, small index on such a brain by itself, about a twentieth of the size, so it stays in memory. It picks the passages worth a look, and those are scored with the whole vectors as before.
- @@NUMBERS@@
- It is built in the background while searches and saves go on, and those searches use it once it is complete. Searches over the whole brain stay on the full index. `gbrain doctor` and `gbrain embeddings bits status` say what it is doing. Turn it off with `gbrain config set search.vector_bits_index false`. Small brains and PGLite stay as they are.
- It also builds on managed databases, where nobody can read the server's free disk.

<!-- behavior-change: vector_bits_index_default_on -->
