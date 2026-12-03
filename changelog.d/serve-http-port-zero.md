**`gbrain serve --http --port 0` now listens on a free port the operating system picks, and reports that port, instead of using 3131.**

### Fixed
- `gbrain serve --http --port 0` asked for any free port but read the 0 as "no port given" and used 3131. With 3131 already taken, the server refused to start with `serve_port_in_use`. It now listens on the port the operating system picks. The startup output, the OAuth URLs, the status marker and the status-only listener all name that port.
- No `--port` flag, or a value that is not a number, still means 3131. `gbrain mcp expose --port 0` is unchanged: it still refuses 0 and asks for a port from 1 to 65535.
