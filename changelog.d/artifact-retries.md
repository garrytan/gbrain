**A dropped connection to GitHub's artifact service no longer fails a test run whose tests passed.**

Uploads and downloads in the `Test` and `E2E Tests` workflows are tried up to three times, and losing a timing file no longer fails a unit, serial or Postgres job. No test is repeated by this.

Two tests that failed by chance no longer do: one about sign-in details in saved chats left a page in a state no real page has, and one about OpenClaw's skill picker gave a busy machine 150 ms for the rest of the turn.
