**A Rust brain stores an entity identity's confidence exactly, including NaN and infinite values.**

### Fixed
- On a Rust brain, linking an entity identity with a confidence of NaN, Infinity or -Infinity stored an empty value. The Rust store now keeps these values, and it still reads older records whose confidence is empty.
