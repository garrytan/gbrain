**Keep the HTTP server responsive during background post-sync ghost-page scans.**

### Fixed
- Large scans now pause briefly between pages so the server can handle requests and respond to shutdown signals. Full audits, held pages and ambiguous storage still follow the same reporting rules.
