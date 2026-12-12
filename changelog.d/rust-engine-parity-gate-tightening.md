**The Rust engine parity checks now credit a method only when a test case calls it and gets the same answer as the reference engine.**

### Fixed
- The Rust-arm parity gate used to credit every method a test file declared as served, even when no case called it or the Rust engine refused the call. A method now earns credit only when a case calls it and the Rust result equals the reference result; a call that was refused is counted as refused, and a declared method that no case calls fails the file. Fourteen test files gained cases so that every method they declare is now called.
- The Rust CLI parity test now compares the exact bytes a command prints, replacing only values that change from run to run (ids, timestamps, durations) and allowing a 1e-6 difference only on the time-decayed scores of the commands that compute them. It used to normalize the output so much that different output could pass.
- The CLI parity test now fails when a command is refused for a method or option that is not on the written refusal list, and when a listed refusal no longer happens. A run that answered with no engine after the setup chose the Rust engine, or a refusal that names no method, also fails.
