---
kind: fix
---
When Postgres can't be reached, a call ends within seconds instead of minutes, with the database's own error (database_error or unavailable), and gbrain serve works again by itself once the server is back. A write that sent nothing says "Nothing was saved" and carries not_admitted: true; a write that may have reached the database says the outcome isn't known, so repeat it with the same request_id. A silent connection is given up after about 13 seconds when the server answers no new connection either, logged as pg_connection_stuck reason=unreachable. A stdio call whose source can't be read because of the outage is refused instead of using the default source. Nothing to configure.
