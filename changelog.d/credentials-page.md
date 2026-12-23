**The dashboard's Keys page is now called Credentials, and it saves website logins too.** You also stay signed in for 24 hours.

### Added
- Save a website login with its website, username and password, or a key with its website or host and key ID. Any name works. The list of suggested uses is gone.
- Change the name, website, username or note without typing the key or password again.
- Below the saved credentials, the page lists each active agent login with its name, creation date, last use, sign-in type and scope. The login's own key can't be shown, because GBrain keeps only a fingerprint of it. Changes stay on the Agents page.
- **Log out** ends your sign-in in this browser only. The menu now also shows on a phone.

### Changed
- Signing in to the dashboard lasts 24 hours and survives a restart of the server. Before, a restart signed you out, and a login link lasted 7 days. A new owner credential in `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` still ends every sign-in.
- Two GBrain dashboards on one computer no longer sign each other out.
- Adding a key under a name that is taken saves it beside the first one. Links that say `#keys` still open the page.

<!-- behavior-change: owner_dashboard_sign_in_24_hours_gbra2075 -->
