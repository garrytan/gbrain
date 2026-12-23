**The owner dashboard has a Keys page.** You can save an API key or a password there without pasting it into a chat, and look at it again later.

### Added
- The Keys page saves, replaces, removes and shows saved keys, and switches the ones GBrain uses itself on or off.
- An agent can send you a link such as `/admin/#keys?add=exa`, which opens the form for that key after you sign in.
- Every look at a key, and every change made on the page, is written to the request log with the key's name, never the key. These rows are never pruned.

### Security
- Before, a saved key could never be read back through the dashboard. Now anyone signed in to the dashboard as the owner can read every API key and password saved in GBrain. Google and chat sign-ins are not shown, and an MCP login can't use the page.
- Until you confirm a recovery key, GBrain keeps saved keys as plain text in a file on the computer that runs it, which only the user account GBrain runs under can open. The page says so, and links to the steps that encrypt them.
- Keys are shown only when the server is reached over a private address. `GBRAIN_ADMIN_SHOW_KEYS_PUBLICLY=1` allows it on a public one.

<!-- behavior-change: owner_dashboard_shows_saved_keys_gbra2075 -->
