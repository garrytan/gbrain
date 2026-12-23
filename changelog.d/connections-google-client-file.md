**A web page can now connect a Google account with the owner's own Google client.**

### Added
- `POST /admin/api/v1/connections/google:<email>/client` takes the client file Google downloads for a Web application. It checks that the file lists the page's return address, never returns the secret, and saves the client only together with a finished sign-in, so a failed one leaves the account's earlier connection working. `features.oauth_client_file` in `/admin/api/v1/capabilities` says that a server has it.
