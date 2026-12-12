**The forecast journal and `gbrain takes grades` now show one fixed newest grade when two grades of a take share a timestamp.**

### Fixed
- When two cached grades of one take had the same `graded_at`, the grade that `gbrain takes journal` and `gbrain takes grades` showed depended on insertion order and the database's collation, so two runs or two engines could show different verdicts. The grade with the earliest key (prompt version, judge model, evidence signature) in byte order now wins on every engine. Takes whose newest grade has its own timestamp show the same grade as before, and no stored data changes.
