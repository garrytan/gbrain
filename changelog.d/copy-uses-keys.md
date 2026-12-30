**Copying a large Postgres brain to the opt-in Rust engine no longer stands still before the first page.**

### Fixed
- `gbrain engine copy` and `gbrain engine move` read what facts and pages were made from in seconds. In a brain with hundreds of thousands of pages and many such notes, that one step took hours, because Postgres went through every page for each of them. What is copied is the same as before.
