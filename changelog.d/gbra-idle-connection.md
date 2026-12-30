**`gbrain serve --http` no longer drops a connection just as a client reuses it.**

### Fixed
- The HTTP server now keeps an idle connection open for 65 seconds instead of about 6. A client that called again after a short pause could get `ECONNRESET` ("the socket connection was closed unexpectedly").
- The weekly CI health report reads the jobs of failed runs eight at a time, so it finishes inside its time limit again (#14728).
