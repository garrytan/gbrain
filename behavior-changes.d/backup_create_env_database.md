---
kind: breaking
exception: data-loss
---
gbrain backup create now refuses with exit code 1 and the reason pglite_required when GBRAIN_DATABASE_URL, DATABASE_URL or .env in the gbrain home points gbrain at a Postgres database. Before, if config.json still named a local brain, it copied that one, which no other command was using, and said "Backup created". A scheduled backup that did this now fails. Its archives do not hold the brain you use: take a pg_dump of the Postgres database, as the refusal shows. To copy the local brain on purpose, take the variable out and run the command again.
