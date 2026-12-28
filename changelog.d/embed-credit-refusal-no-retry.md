**An embedding request the provider refuses for lack of credit fails at once instead of being retried for five minutes.**

### Fixed

- When an embedding provider refused a request because the account was out of credit (HTTP 402, or OpenAI's HTTP 429 with the error type `insufficient_quota`), gbrain treated the 429 as a rate limit: it sent the same request six times and waited about five minutes before giving up, once for every page of an import, a sync or a `gbrain embed --stale` run. It now stops at the first refusal. The page's text is saved as before, and its chunks stay queued for `gbrain embed --stale` once the account has credit again.
- After an HTTP 402, `gbrain embed` no longer sends the page again one chunk at a time. Every chunk gets the same refusal, so a 12-chunk page made 13 requests where 1 says everything.
- A rate limit is retried as before, also when the provider words it as an exceeded quota: the response status and the provider's error type decide, never the message.
