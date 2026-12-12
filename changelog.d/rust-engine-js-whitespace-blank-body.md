**The Rust engine now treats blank text the way JavaScript does, and lists tags in the same order as PGLite.**

### Fixed
- A body of only a byte-order mark (U+FEFF) no longer overwrites a page on the Rust engine. PGLite and Postgres already refused it as an empty overwrite.
- A body of only U+0085 (next line) is now content on the Rust engine, as it is on PGLite and Postgres, so it replaces a page and an empty body over it is refused.
- `getTags` on the Rust engine lists tags in UTF-8 byte order, as PGLite does. The adapter had re-sorted them by UTF-16 code unit, which put a character outside the BMP before U+FF21.

### Added
- A table of the characters JavaScript's `trim` strips, shared by the Rust store, pinned to the running JavaScript for every code point, and a ratchet so raw Rust `trim` calls in the store only fall.
