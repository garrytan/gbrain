**A page's long numbers, such as the 19-digit ID of a post, keep every digit when a page is read, tagged, saved or synced.**

### Fixed
- A whole number with more digits than JavaScript keeps (about 16) was rounded whenever GBrain read a page's fields from the database, and the next save, tag or timeline entry stored the rounded number: `1234567890123456789` became `1234567890123456800`. GBrain now reads such a number as text with all its digits, on Postgres and PGLite, just as it already did from a page's file. Numbers that JavaScript keeps stay numbers.
- Where an earlier version already stored a number rounded and the page's file still has the right one, a save keeps the file's digits. Before, such a page usually refused every save, tag and timeline entry with "The canonical file contains an uncoordinated local edit". The rounded number in the database stays until the page is imported from its file again.
- `where` finds a long number by its exact digits, whether it is stored as a number or as text.
