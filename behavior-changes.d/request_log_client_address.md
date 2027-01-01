---
kind: add
---
gbrain serve --http now writes down for every call it lets in which network address it came from and what the client calls itself, so you can see who uses each of your keys. Only your own admin sign-in can read it, on the Request Log page of the dashboard. It is deleted with the rest of the request log, after 90 days unless you changed cycle.purge.mcp_request_log_retention_days. Behind a proxy on another computer, name that proxy in GBRAIN_HTTP_TRUST_PROXY, or every call shows the proxy's address.
