**The forecast journal and `gbrain takes grades` now show one fixed newest grade when two grades of a take share a timestamp.**

### Fixed
- When two cached grades of one take had the same `graded_at`, the grade that `gbrain takes journal` and `gbrain takes grades` showed was left to the database, so it followed insertion or physical row order and could differ between brains holding the same grades. The grade with the earliest key (prompt version, judge model, evidence signature) in byte order now wins on PGLite and Postgres, whatever the database collation. Takes whose newest grade has its own timestamp show the same grade as before, and no stored data changes.
