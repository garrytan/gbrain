**A dropped connection to GitHub's artifact service no longer fails a test run whose tests passed.**

Uploads and downloads in the `Test` and `E2E Tests` workflows are tried up to three times, and losing a timing file never fails a job. No test is repeated by this.
