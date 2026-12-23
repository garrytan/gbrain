---
kind: add
---
An agent can now say whether a memory gbrain pushed to it helped. When volunteer_context returns pages, it also returns report_outcome: an id and one short line asking for a report. The agent may answer with the new memory_outcome tool, or gbrain memory-outcome <id> <used|knew|no_change|outdated> [slug]. gbrain volunteer-context --stats counts the answers; no answer counts as unknown, never as no change. An answer is only stored: "outdated" does not change, hide or down-rank the page. Answers stay in your database and no model is called. It is on by default; turn it off with gbrain config set context.memory_outcomes false.
