**A saved question can say which period it is about.**

### Added
- `gbrain questions pin` and `questions_pin` take `since` and `until`: only pages dated inside the period are evidence. `30d`, `2w` or `1y` is counted back from each refresh, so a question about the last month stays current.
- **Set it once on saved questions about a period you already have.** Search no longer reads dates out of the wording, so without them such a question finds fewer pages from its period (53 of 98 instead of 82 in our comparison; 97 with them). `gbrain questions list` shows the ids; then run `gbrain questions pin --id <id> --since 30d`. gbrain sets nothing on its own.

<!-- behavior-change: saved_question_period -->
