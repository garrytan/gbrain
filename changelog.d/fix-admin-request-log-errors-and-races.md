**Surface load errors with retry and prevent stale filter races in the admin Request Log and Dashboard.**

### Fixed
- **Admin Request Log error handling and stale-filter race guard** — Replace the silent catch on `/admin/api/requests` in `admin/src/pages/RequestLog.tsx` with an actionable alert and Retry button that stays distinct from an empty log, guard responses with a monotonic sequence counter and `AbortController` so older slow filter responses cannot overwrite newer selections, and preserve known agent options in the filter selector.
- **Admin Dashboard, Calibration, and HarnessGuides error handling** — Replace silent catches on `/admin/api/stats`, `/admin/api/health-indicators`, and `/admin/api/grant-catalog` with visible alerts and Retry buttons, and add an unmount cleanup guard to the Calibration profile effect.
- **Browser regression tests** — Add Playwright regression coverage in `admin/e2e/request-log.pw.ts` verifying failed-load retry recovery, failed filter isolation, stale slow-response protection, and Dashboard metric error recovery.
