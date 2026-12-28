**On the opt-in rust-next engine, what you save is now found by its meaning too, not only by its words.**

### Added
- After a save, GBrain has the new passages embedded with the model your config names. A save never waits for the model and never fails because of it: what is missing is caught up later.
- `gbrain embed` catches up now. `gbrain embed --dry-run` says what is missing, what it would cost and why the last try failed. Above $0.50 it asks first.
