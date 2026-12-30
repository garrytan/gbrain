**In a copy of your brain on the Rust engine, every page that a search finds can be opened, and a search for something with other names is much faster.**

### Fixed
- `gbrain engine copy` leaves out the file of a page that can't be written as one, for example because its name has two hyphens in a row. Such a page was found but couldn't be opened in the copy. Now it's read like every other page, by whoever may read it. Changing it is still refused.
- A search that also looks for other names of a person or company no longer reads every passage of each long page it finds. The answers are the same.
