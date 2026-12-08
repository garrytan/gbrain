**The engine nightly now reports whether import, search, query, get, remember and recall work on brand-new PGLite and Rust brains, through both the CLI and MCP.**

Add a report-only fresh-init diagnostic to the existing engine nightly. It uses public init and the C1 seven-page fixture to report import, search, query, get, remember and recall on CLI and MCP for PGLite and Rust. MCP import uses put_pages on a separate empty brain. The diagnostic publishes per-call outcomes and comparison results without changing existing gates or thresholds.
