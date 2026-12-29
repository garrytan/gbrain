**A dropped connection to GitHub's artifact service no longer fails a test run whose tests passed.**

Uploads and downloads in the `Test` and `E2E Tests` workflows are tried up to three times, and losing a timing file never fails a job. No test is repeated by this. The `pages move` test now waits for the old page's removal to be saved, not only for its file to be gone, before it looks at Git.
