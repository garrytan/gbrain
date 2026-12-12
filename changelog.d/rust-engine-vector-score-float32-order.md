**On the experimental Rust engine, a vector score now equals PGLite's to the last digit.**

### Fixed
- The Rust store summed a cosine in eight float64 lanes, so a printed score could differ from PGLite's in its last digits. It now adds float32 products one element after another, as pgvector does, and reads a 0/0 cosine back as NaN.
