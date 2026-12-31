**Searches limited by date, type or source are answered faster on large Postgres brains.**

### Added
- When the vector index is larger than Postgres' memory, a new question with `--since`, `--type` or a small source had to read ten thousand of its blocks and more from disk, because it passed every passage the limit drops. GBrain now builds a second, small index on such a brain by itself, from 375,000 passages on, about a twentieth of the size, so it stays in memory. It picks the passages worth a look, and those are scored with the whole vectors as before.
- On a test brain of a million passages with real embeddings, 17 GB of memory and an ordinary cloud disk, new questions with `--since` that keeps 4 % of the brain took a third to a quarter of the time: 1.7 s instead of 5.6 s soon after a database restart, 0.7 s instead of 2.2 s after some fifty questions. They also found more: 98.5 % of the 20 nearest passages instead of 96.6 %. The index took 414 MB beside 7.8 GB.
- It is built in the background while searches and saves go on, and those searches use it once it is complete. Searches over the whole brain stay on the full index. `gbrain doctor` and `gbrain embeddings bits status` say what it is doing. Turn it off with `gbrain config set search.vector_bits_index false`. Small brains and PGLite stay as they are.
- It also builds on managed databases, where nobody can read the server's free disk.

<!-- behavior-change: vector_bits_index_default_on -->
