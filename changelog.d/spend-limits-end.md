**GBrain's own spending limits go away in a release on or after January 12, 2027.** Every limit you set works until then. Limits GBrain set by itself can end sooner; a notice says so each time.

### Deprecated
- **The dollar settings, the limits GBrain sets when you set none, and guests' daily budgets.** After the removal, what your models may cost is up to you. If you want a limit, name your own program with `gbrain config set spend.hook`. [examples/spend-limits](examples/spend-limits/README.md) is an unsupported example. See [what goes and what replaces it](docs/operations/spend-controls.md#the-built-in-limits-end).
- **`--max-usd` stays, but changes.** GBrain will pass the amount to your program, and refuse it when you have none.
- A step you turned off stays off, also with an amount of 0.
- Setting one of these limits, or typing one for a command, now says so.

<!-- behavior-change: spend_limits_end_20270112 -->
