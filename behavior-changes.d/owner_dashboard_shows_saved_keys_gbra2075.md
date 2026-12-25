---
kind: add
---
The owner dashboard has a Keys page, where the owner saves, replaces, removes and looks at the API keys and passwords stored in GBrain. Before, a saved key could not be read back. Now anyone signed in to the dashboard as the owner can read them, so treat that sign-in like the keys themselves. Every look is written to the request log. Google and chat sign-ins are not shown, and an MCP login can't use the page. Keys are shown only when the server is reached over a private address, such as this computer, your local network or your tailnet. To allow it on a public address, start the server with GBRAIN_ADMIN_SHOW_KEYS_PUBLICLY=1.
