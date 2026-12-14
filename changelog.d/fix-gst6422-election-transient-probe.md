**Background workers recover cleanly when a database pool limit interrupts consumer election.**

### Fixed
- Retries startup consumer-election probes when the database pool hits its session limit instead of immediately locking a background worker into a permanent secondary consumer.
- Promotes after three consecutive pool-cap or mixed probe misses and drains back to waiter-only once the same live full owner answers for three consecutive ticks, even when other promoted peers remain listed or a stale owner appears.
- Keeps checking the single-consumer switch on every probing retry so turning it off during startup recovery takes effect immediately.
