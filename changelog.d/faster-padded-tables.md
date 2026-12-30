**Reading a note as a conversation no longer slows down on tables padded with many spaces.**

### Changed
- The check for Signal exports went through a long run of spaces again from each space in it. It now goes through the run once. In a test with a table of 200 rows, each padded with 1,000 spaces, reading the note went from about 130 ms to 16 ms. What is read from a note is the same as before.
