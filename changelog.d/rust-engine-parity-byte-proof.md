**The Rust engine parity tests now compare raw output bytes, and only a byte-equal command counts as proven.**

### Changed
- The Rust CLI parity test compares the exact bytes of CLI and JSON output, MCP replies and exported markdown between a Rust brain and a PGLite brain. It no longer sorts keys, masks ids and clocks broadly or accepts nearby floats. A short named list of masks remains, each with its reason, such as the temporary brain path and the server process id.
- A command the Rust engine refuses is listed by name with the refused member, and the job summary shows the refused count. A refused command does not fail the run, and it never counts as proven. Two runs that both fail are not proven and fail the run, because the error text on stderr is not compared.
- The run fails when a command gives different bytes, when a command is not proven, or when fewer commands than a pinned minimum (21 today) give the same bytes. The minimum only goes up, in the change that adds the new equal commands.
- A brain still switches to the Rust engine only when every one of its commands gives the same bytes. A refused command blocks the switch.
- Each mask applies only to the JSON fields of the cases that carry the value, never to a page body or an exported file. A literal placeholder such as `<db>` in the output no longer matches a masked path.
- An MCP case now compares every line the server prints up to its reply, so an extra line from one engine fails the case. A server that exits with an error, on a signal or after the time limit fails every MCP case.
- The engine parity harness accepts a refusal only after the case's target ran. That means every declared member was called, or a declared member was called and raised the refusal itself. A refusal from an earlier step, such as a setup write, while a declared member has not run fails the case as not proven.
