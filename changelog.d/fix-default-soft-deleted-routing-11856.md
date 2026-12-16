**Soft-deleting the last live page in your default brain no longer reroutes bare commands into a side Git repository.**

### Fixed
- Keep bare `gbrain restore`, `gbrain put`, `gbrain delete --purge`, `gbrain get --include-deleted`, and `gbrain list --include-deleted` targeting the `default` source while recoverable soft-deleted pages remain in `default`, preventing `restore` from failing with `page_not_found` and preventing `put` from writing untracked files into a side Git source checkout.
- Preserve the single-source fallback once the last tombstone in `default` is permanently purged, and match this behavior across PostgreSQL, PGLite, the Rust store, and the OpenClaw context-engine adapter.
- Bound the legacy fallback page count probe to doctor statement deadlines and request cancellation, and propagate operational database errors instead of failing open into a side source.
