**A permanent embedding error is no longer retried for minutes because its message happens to contain the digits of a retryable status.**

### Fixed

- The embed retry looked for `429`, `502`, `503` and `504` anywhere in an error's message, so the same digits inside a longer number counted as a rate limit or a gateway outage: a token count such as `150342`, a request id, the last characters of an API key. A request the provider had refused for good (a 400 or a 401) was then sent five more times, with waits of two to five minutes in all, before the page was left for `gbrain embed --stale`. A status in a message now has to stand alone. A status the provider reports as a status is read as before.
