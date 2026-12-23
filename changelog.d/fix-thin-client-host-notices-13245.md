**A machine connected to a remote brain now shows every notice that brain sends with an answer.**

### Fixed
- **Notices from the brain host reach the thin client.** `gbrain put` saves a page whose `access: personal` label hides nothing and asks whether to make it private; run from a machine connected to a remote brain, that warning was dropped, and so was every other notice: a page saved but hidden from search, a list cut at its limit, a page whose text is untrusted. Each command now prints them where the host itself does, under `notices` in a `--json` document it prints, otherwise on stderr. `gbrain notices mute` on this machine silences the ones it may; safety notices always show. Reported by @DaCal90 (#13245).
- **Two commands beside a running local server also print them.** `gbrain waiting` and `gbrain forget --purge` show the notices the server sent with its answer (#13245).
- **"Ask the user first" survives the trip to a thin client.** When the brain host refused a read and its fix was for the user to decide, `--json` on a connected machine could label the same fix as one to run, or only to report. The label now matches the host's. Refused saves already kept it (#13245).

<!-- behavior-change: thin_client_host_notices_13245 -->
