**You can tell your brain who someone is, in one line, and every agent that answers them sees it.**

### Added
- Write a line about a person with `gbrain access member add <id> --about "Our outside accountant. Works on budget and invoices."`, or change it later with `member set`. Every read made for that person carries it, so their agent can judge what to share and still do the work in full. The server instructions carry it too on a connection that always answers the same person, because Codex often prints only part of a result. [Say who someone is](docs/guides/person-line.md) explains it.
- The same note names who first saved each page in the result. A later edit or a new tag doesn't change that name.
- A group chat gets one line about the group, never a personal one. Write it on the chat's member, on a key that belongs to nobody (`gbrain auth rescope --token <name> --about "…"`), or on a local server (`gbrain serve --about "…"`).
- The line opens and closes no page. Nothing changes until you write one.

<!-- behavior-change: person_line_on_reads -->
