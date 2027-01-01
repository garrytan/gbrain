**You can see which addresses use each of your keys.**

### Added
- `gbrain serve --http` writes down for every call it lets in which address it came from, what kind it is (public, Tailscale, private network, this computer) and what the client calls itself. The Request Log page of the dashboard shows it when you open a call.
- `GET /admin/api/requests/addresses?agent=<key>` lists the addresses that used one key, with first and last use, calls and failed calls. `GET /admin/api/requests` has the three new fields on every call and takes `&address=`. Both need the owner's admin sign-in, and nothing else returns an address.
- A caller can't choose the address: a forwarded one counts only from a proxy on the same computer or one you named in `GBRAIN_HTTP_TRUST_PROXY`, and only the address that proxy saw.
- Addresses are deleted with the request log, after 90 days unless you set something else. Calls from before this version say "not recorded". Calls refused with 401 or 429 aren't in the log.

### Changed
- What arrives at `/ingest` no longer keeps the sender's address in its job.

<!-- behavior-change: request_log_client_address -->
