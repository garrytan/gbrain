**On the opt-in Rust engine, a correction made in two calls keeps what was true before.**

### Fixed
- When your agent saved the new fact first and then said which old one it replaces, the page got the new fact twice and the old one dropped out of the timeline. Now the row that is there already takes the old one's place, with its own first day.

Contributed by @DaCal90.
