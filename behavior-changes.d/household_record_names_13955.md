---
kind: fix
---
household_add and gbrain household add now keep the letters of every script in a record's page name. Before, a title with no letters from a to z was always saved as "record", so a second one was refused as already recorded, and a title with a dot before a space, such as "Dr. Patel checkup", was refused too. A record already saved as "record" keeps that name; adding its title again makes a second record, so mark the existing one instead.
