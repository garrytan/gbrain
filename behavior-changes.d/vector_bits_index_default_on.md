---
kind: default
---
On large Postgres brains (pgvector 0.8 or newer, up to 2,000 dimensions, at least 375,000 passages, a vector index larger than half of shared_buffers) GBrain now builds a second, small vector index by itself, idx_chunks_embedding_bits, so searches by meaning are answered faster. The build runs in the background, about 400 MB of disk and 5 to 10 minutes per million passages at 1,024 dimensions, while searches and saves go on. Searches use it once it is complete, keep their exact scores and every access rule, and use the full index until then. See how far it is with gbrain embeddings bits status or gbrain doctor. Stop it with gbrain config set search.vector_bits_index false, and remove it with gbrain embeddings bits drop. Small brains and PGLite change nothing.
