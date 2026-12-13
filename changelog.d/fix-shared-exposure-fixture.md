**The shared access warning test now keeps its sample pages in a temporary PGLite database.**

### Fixed
- The test uses the same isolated CLI helper to write and read its two sample chats, even when the test runner sets a database URL.
