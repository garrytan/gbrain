**On a Rust brain, a long title-in-query lookup that repeats one character no longer reads the same title entries again for each character.**

### Fixed
- The title-in-query lookup (`listPagesTitledIn`) on a Rust brain merges the key ranges it reads, so each title entry is read once. On 10,000 pages titled `aaa`, a 512-character query of `a` went from 508 ms to 26 ms. Answers are unchanged.
