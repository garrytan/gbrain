---
surface: cli-command
name: gbrain extract-entities
replacement: docs/guides/entity-detection.md#deciding-who-gets-a-page
owner: garrytan
remove_after: 2027-01-12
---
`gbrain extract-entities` guesses the names of people and companies from how a text is spelled and makes a page for each. Instead your agent reads the text, looks each name up, and writes a page only for someone the text says something real about; docs/guides/entity-detection.md shows how. Pages it made stay, and extraction_pending and extraction_review keep working for the ones you haven't reviewed. If you do nothing, calls to it stop working after that date.
