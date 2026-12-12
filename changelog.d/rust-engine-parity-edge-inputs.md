**A Rust brain now treats meeting pages whose type has a byte-order mark or a next-line character the same way PGLite and Postgres do.**

### Fixed
- Tell meeting pages apart from other pages the same way on a Rust brain as on PGLite and Postgres, even when the page type is padded with a byte-order mark or a next-line character. New parity tests cover odd text, number and key inputs on all three engines.
