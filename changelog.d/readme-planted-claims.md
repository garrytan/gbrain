<!-- readme-edit: new results for planted claims and standing questions, and a corrected startup-memory count -->
**The README has new results for planted false claims and pinned questions, measured with the newest models.**

### Documentation
- Agents with gbrain repeated a planted false claim in 22 of 200 cases, against 39 of 200 with plain Postgres. There was no difference on Opus 5.6, and gbrain cost 2.2 to 4.2 times as much per correct answer.
- Pinned answers stayed right after a short note changed: 239 or 240 of 240 on three models. One new page still flags all other pinned questions for a refresh.
- The startup list held 2 of 10 older preferences on a real install. The README said it missed 5 of 10; it missed 8.
- The README and proof page now say that `gbrain setup claude-code` lists `get_page`, which versions up to `v0.60.885.0` don't.
