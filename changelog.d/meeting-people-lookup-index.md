**Linking a meeting to the people who were there no longer reads every person page for each name.**

### Fixed
- For each name, first name or email address in a meeting, GBrain compared the title and aliases of every person page. Accents, capitals and spacing have to be ignored, and no index could do that. A new index on person pages now holds each page's names and email addresses in that form, so GBrain reads only the pages that match. With 31,000 made-up people among 210,000 pages on Postgres, looking up a name went from about 800 ms to 1 ms, and from 3,472 database pages read to 17. The same people are linked as before, and two people with the same name still count as unclear. (#12202)

The upgrade builds the index while GBrain keeps running. In that test it took 2 seconds and 9 MB.
