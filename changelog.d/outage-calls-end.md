**When Postgres goes away, an agent's calls end within seconds with the reason, say whether a save was kept, and work again by themselves once it's back.**

<!-- behavior-change: postgres_outage_calls_end_13838 -->

### Fixed
- During an outage one read could take a minute, and one on a connection that died silently took minutes. Now the first call ends when the connection attempt does (10 seconds, up to about 25 on a connection that went silent), later ones within 2 seconds, and a server that restarts within 2 seconds is waited for. No restart of `gbrain serve` is needed afterwards (#13838, #6801).
- A write that never reached the database says that nothing was saved. One that may have reached it says that isn't known and asks for a repeat with the same `request_id`, which is saved once.
- A server that starts while the database is down reports the outage on a write, not an internal error about `capabilities` (#13838).
- Over HTTP a request whose token can't be checked says that the database can't be reached and that nothing was saved, not only "Internal Server Error".
- A stdio call made while the source can't be read is refused instead of running against the `default` source.

Contributed by @DaCal90, who found the growing pause and the `capabilities` error, and @zellik32, who reported calls that hung for over an hour.
