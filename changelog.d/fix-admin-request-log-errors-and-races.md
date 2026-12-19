**Surface load errors with retry and prevent stale filter races in the admin Request Log and Dashboard.**

### Fixed
- **Admin Request Log error handling and stale-filter race guard** — Replace the silent catch on `/admin/api/requests` in `admin/src/pages/RequestLog.tsx` with an actionable alert and Retry button keyed to the active filter and page, guard responses with a monotonic sequence counter and `AbortController` so older slow filter responses cannot overwrite newer selections, and preserve known agent options in the filter selector.
- **Admin Dashboard, Calibration, and HarnessGuides error handling** — Replace silent catches on `/admin/api/stats`, `/admin/api/health-indicators`, and `/admin/api/grant-catalog` with visible alerts, Retry buttons, and request cancellation/unmount guards, and add an unmount cleanup guard to the Calibration profile effect.
- **Browser and unit regression tests** — Add Playwright regression tests in `admin/e2e/admin.pw.ts` and unit tests in `test/admin-error-handling.test.ts` covering failed-load retry recovery, stale filter protection, request abort cleanup, and Dashboard metric error recovery.
