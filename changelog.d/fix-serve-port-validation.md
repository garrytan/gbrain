**`gbrain serve --http` now refuses a `--port` outside 1 to 65535 before it opens the brain.**

### Fixed
- `gbrain serve --http --port` only had to be a number. `0` started the server on 3131, and `1e3` or `1.5` on port 1. `-1` and `70000` reached the issuer URL or listen and failed there as `Invalid URL` or `serve_port_in_use`. All of this happened after the CLI had connected to the brain, so on PGLite the bad value could take the writer lock first. The CLI now refuses such a value with `invalid_params` and exit 2, before it connects, for the full server and the status-only server: `--port must be an integer from 1 to 65535; got '0'.` A non-numeric value or a missing one was already refused this way. Leaving `--port` out still means 3131. Port 0 (an OS-chosen port) is not supported.
- Curated help flags of type `number` can declare `min` and `max`. The CLI then requires an integer in that range and says so in the error.

<!-- behavior-change: serve_port_refuses_invalid -->
