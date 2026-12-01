**The Rust engine parity tests now compare raw output bytes and count a refused command as not proven.**

### Changed
- The Rust CLI parity test compares the exact bytes of CLI and JSON output, MCP replies and exported markdown between a Rust brain and a PGLite brain. It no longer sorts keys, masks ids and clocks broadly or accepts nearby floats. A short named list of masks remains, each with its reason, such as the temporary brain path and the server process id.
- A command the Rust engine refuses now fails the test as not proven, instead of being skipped. Two runs that both fail are also not proven, because the error text on stderr is not compared.
- Each mask applies only to the JSON fields of the cases that carry the value, never to a page body or an exported file. A literal placeholder such as `<db>` in the output no longer matches a masked path.
- An MCP case now compares every line the server prints up to its reply, so an extra line from one engine fails the case. A server that exits with an error, on a signal or after the time limit fails every MCP case.
- The test fails when fewer cases than a pinned minimum print the same bytes, so a change that quietly stops comparing cases is caught.
- The engine parity harness first checks that the case's target member ran on the Rust arm, and only then accepts a declared refusal.

### For contributors
- The Rust CLI parity test and the Rust arm of engine parity are red on purpose until the Rust engine serves the members it refuses today. Each refused member is listed by name in the test output.
