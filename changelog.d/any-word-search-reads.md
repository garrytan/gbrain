**A plain question to a large Postgres brain is answered in about half the time.**

### Changed
- A new question without a date or type had to read thousands of blocks from disk once the brain was larger than the database's memory. On a test brain of about two million public web passages, with 3,000 reads a second and nothing else in memory, 40 such questions took 1.8 s at the median instead of 3.9 s; nine of ten were done in 2.6 s instead of 9.9 s.
- The search by meaning picks its passages from the small index that GBrain already builds by itself on such brains, not only for questions with a date, type or source. It scores four for each one it needs with the whole vectors, and finds the same share of the true nearest 10, 20 and 50 passages as the full index does.
- When no passage holds all the words of a question, word search looks first for passages and titles that hold several of them, and for the rarest word. It used to read every passage with any one of its rarer words.
- The database reads that didn't depend on each other now run side by side.
- Brains below 20,000 passages, and PGLite, search as before. Turn the small index off with `gbrain config set search.vector_bits_index false`.

### Fixed
- A background facts job that names its pages (`gbrain extract-conversation-facts --slug <page> --background`) reads them in any source, also one left out of the nightly work, as the same command does in the foreground. Contributed by @DaCal90.
- `gbrain doctor` counts conversations without facts only in the sources its recommended job reads, so that job clears the warning. Contributed by @DaCal90.
