---
kind: default
---
Signing in to the owner dashboard now lasts 24 hours however you sign in, and it survives a restart of the server. Before, a restart signed everyone out, and a sign-in through a login link lasted 7 days. To end it earlier, use Log out for this browser, Sign out everywhere for all of them, or set a new GBRAIN_ADMIN_BOOTSTRAP_TOKEN and restart. The server keeps a hash of each sign-in in ~/.gbrain/serve, which can't be used to sign in.
