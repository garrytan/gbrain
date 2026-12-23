**Commands run while `gbrain serve` holds a local PGLite brain now say what happened to them, wait their turn, and no longer tell you to stop your agent's server.**

### Fixed
- **Writes through a running server keep their notices.** `gbrain put`, `remember`, `capture`, `append`, `takes`, `forget` and `call` print the notices the same command prints with no server running, such as "saved but hidden from search" and the question to ask before creating a page. The suggested command names the right source. `capture`, `append` and `call` now print these notices without a server too (#12387).
- **Many commands at once no longer lose their answer.** A command past the server's eight running requests waits for a turn instead of being cut off with "Submission state is unknown". One that never gets a turn ends with `queue_capacity` and `not_admitted: true`, so nothing was written; a refused retry says its earlier attempt may already be saved (#12507).
- **A provider key set in only one environment no longer blocks plain reads.** `list`, `tags`, `links`, `backlinks`, `timeline`, `history`, `graph`, `find`, `whois`, `entity`, `search-exact`, `waiting` and `search --match keyword` run through the server. `search` and `query` still refuse, and now name the variable that differs and how to run the command without stopping the server (#12508).
- **One long call no longer blocks every other client.** Between the statements of a long call such as `run_doctor`, the server answers other clients and `/health`. A single long statement still blocks them until it ends (#12377).

<!-- behavior-change: live_serve_cli_answers_12387 -->
