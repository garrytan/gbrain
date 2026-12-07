# Sign in to GBrain MCP with your own identity provider (external OIDC)

`gbrain serve --http` can accept access tokens issued by an OpenID Connect
provider you already run — Pocket ID, Zitadel, Keycloak, Authentik and so on —
the same way a self-hosted photo or file app lets you "Sign in with SSO". An MCP
client (Claude Code, a claude.ai connector) sends the person to your provider's
login page, and GBrain checks the resulting token and the person's groups.

**Say to your agent:** *"Connect GBrain to our company login so teammates in the
brain-readers group get read access through their own accounts."*

**Say to your agent:** *"Show me which GBrain client the brain-admins group of
our identity provider maps to, and how long a removed member keeps access."*

It is off by default. With `GBRAIN_OIDC_CONFIG` unset nothing changes: GBrain's
own OAuth, owner consent and legacy bearer tokens work exactly as before, and
they keep working side by side when it is set.

## How authorization works

The identity provider answers only **who** is calling and **which groups or
roles** they hold. It never decides what they may do in the brain.

What they may do is the stored grant of an **existing GBrain OAuth client**:
you map each group to one client, and that client's grant (scopes, write source,
federated reads, slug fence, tool surface, takes holders, private pages, read
floor, token TTL, operation allow-list) applies unchanged, through the same code
that serves the client's own tokens. Rescope the client and every person mapped
to it gets the new grant on their next request.

- Mappings are checked in the order you list them; the **first** group the
  person holds wins. `"group": "*"` matches every authenticated person (useful
  as a last, read-only entry).
- A person in no mapped group gets **403**.
- The owner dashboard, owner consent and the bootstrap credential are **never**
  federated; administration still needs the owner credential.

```text
MCP client ──login──▶ your IdP ──JWT access token──▶ client ──Bearer──▶ /mcp
                                                              │
               signature (issuer JWKS) · iss · aud · exp/nbf/iat · azp
                                                              │
                     groups ─▶ first matching mapping ─▶ OAuth client grant
```

## Configure

`GBRAIN_OIDC_CONFIG` holds the configuration as inline JSON or as the path of a
JSON file. Set it in the service environment (systemd unit, container env); a
`.env` file in the working directory is ignored for this variable.

```json
{
  "issuer": "https://auth.example.com",
  "audiences": ["https://brain.example.com/mcp"],
  "group_claims": ["groups"],
  "mappings": [
    { "group": "brain-admins",  "client": "<client id of the operator client>" },
    { "group": "brain-writers", "client": "<client id of the writer client>" },
    { "group": "brain-readers", "client": "<client id of the reader client>" }
  ]
}
```

| Key | Default | Meaning |
|---|---|---|
| `issuer` | required | The exact `iss` of the tokens; https only. Discovery is read from `<issuer>/.well-known/openid-configuration` (then RFC 8414). |
| `audiences` | `["<public url>/mcp"]` | At least one must appear in the token's `aud`. Use gbrain's `/mcp` URL (RFC 8707 resource) and/or gbrain's client id at the IdP. |
| `algorithms` | every asymmetric JWS algorithm | Allow-list; `none` and `HS*` are always refused. |
| `clock_skew_seconds` | `60` (max 300) | Tolerance for `exp`, `nbf`, `iat`. |
| `required_azp` | none | If set, the token's `azp` (or `client_id`) must be one of these client ids. |
| `group_claims` | `["groups"]` | Where groups are read: claim names, dotted paths (`realm_access.roles`), `*` wildcards inside a name. Values may be a string, a list, or an object whose keys are the names (Zitadel roles). |
| `groups_from` | `"token"` | `"userinfo"` reads groups from the IdP's userinfo endpoint instead (see Pocket ID). |
| `userinfo_cache_seconds` | `60` (max 600) | How long a userinfo answer is reused for the same token (never past its `exp`). |
| `mappings` | required | Ordered `{ "group", "client" }` list. Every client must exist when the server starts. |
| `advertise` | `true` | Name the provider in the protected-resource metadata so MCP clients log in there. |
| `scopes` | `openid profile email groups offline_access` | Scopes advertised to MCP clients (metadata and the `WWW-Authenticate` hint). |

Unknown keys, http URLs, symmetric algorithms, an empty mapping list, a mapping
to a client that does not exist and a discovery document naming another issuer
all **refuse to start** the server. An unreachable provider at startup only
warns; discovery is retried on the first token.

### Create the clients you map to

A mapped client is a grant template. Create one per access level with the
usual tools, for example:

```bash
gbrain mcp grant brain-readers-sso --harness generic --profile memory-reader \
  --source default --url https://brain.example.com/mcp \
  --admin-token-file /absolute/private/admin-token \
  --credentials-out /absolute/private/brain-readers-sso.json --json
```

Put its `client_id` in a mapping. Nobody needs its secret: delete the
credentials file (or keep it offline) so the client is only reachable through
the mapping. Prefer member-less clients without the `admin` scope; the server
warns at startup when a mapped client holds `admin`.

## Discovery and client registration

With `advertise` on, `/.well-known/oauth-protected-resource/mcp` lists your
provider's issuer first (GBrain's own issuer stays second, so existing clients
keep working), and the `401` challenge hints the OIDC scopes. The MCP client
then reads the provider's own metadata (RFC 8414, or OpenID discovery) and
sends the person to the provider's login page.

GBrain names the provider as itself, never through an alias on the GBrain
host: MCP clients compare the `iss` of the authorization response (RFC 9207)
with the issuer they discovered, so an alias fails at every provider that
sends `iss` (Pocket ID, Keycloak).

Most providers do not offer open dynamic client registration. Create one
**public** client (PKCE, no secret) at the provider for MCP, and give its client
id to the MCP client (see [Connecting a client](#connecting-a-client)). Which
redirect URIs work is decided by that client's settings at the provider.

Tokens are minted and signed only by the provider; GBrain never sees a
password and never signs anything for this path.

## Pocket ID

Pocket ID publishes RFC 8414 metadata but has no dynamic registration, and by
default puts `groups` in the ID token and userinfo, not in the access token.

1. In Pocket ID create an OIDC client "GBrain MCP", **public** (PKCE). Callback
   URLs: `http://localhost:*/callback` (Claude Code) and
   `https://claude.ai/api/mcp/auth_callback` (claude.ai connectors). Restrict it
   to the groups that may use the brain.
2. If your Pocket ID version supports API resources, add an API whose
   resource is `https://brain.example.com/mcp` and allow the client
   (user-delegated access). MCP clients send that `resource` (RFC 8707), and
   Pocket ID refuses the login with `invalid_request` ("The 'resource' or
   'scope' parameter is invalid") until the client is allowed. Tokens then
   carry it as `aud`. On a version without API resources the access token's
   `aud` is the client id: put the client id in `audiences` and in
   `required_azp`.
3. Configure:

```json
{
  "issuer": "https://auth.example.com",
  "audiences": ["https://brain.example.com/mcp", "<pocket id client id>"],
  "required_azp": ["<pocket id client id>"],
  "groups_from": "userinfo",
  "mappings": [
    { "group": "brain-admins", "client": "<operator client id>" },
    { "group": "brain-readers", "client": "<reader client id>" }
  ]
}
```

Instead of `groups_from: "userinfo"` you can add a claim mapping in Pocket ID
that also puts `groups` in the access token; then keep the default `"token"`
and no userinfo request is made.

## Zitadel

Zitadel publishes only OpenID discovery (no RFC 8414 document; MCP clients
fall back to it) and has no open dynamic registration.

1. In your project, create a **User Agent / PKCE** application with
   `Auth Token Type: JWT`, redirect URIs as above (enable dev mode for
   `http://localhost` redirects), and turn on "Assert roles on authentication".
2. Create project roles (`brain-admins`, `brain-readers`) and grant them.
3. Configure:

```json
{
  "issuer": "https://acme-example.zitadel.cloud",
  "audiences": ["<project id>"],
  "required_azp": ["<application client id>"],
  "group_claims": ["urn:zitadel:iam:org:project:roles", "urn:zitadel:iam:org:project:*:roles"],
  "scopes": ["openid", "profile", "email", "offline_access", "urn:zitadel:iam:org:projects:roles"],
  "mappings": [
    { "group": "brain-admins", "client": "<operator client id>" },
    { "group": "brain-readers", "client": "<reader client id>" }
  ]
}
```

Opaque Zitadel access tokens are not accepted; the application must issue JWTs.
Zitadel answers a dead refresh token with `invalid_request` rather than
`invalid_grant`, so some MCP clients show an error instead of starting a new
login; reconnect (in Claude Code, `/mcp` and authenticate again).

## Connecting a client

Claude Code, with the client id of the public client from your provider:

```bash
claude mcp add --transport http --client-id <provider client id> gbrain https://brain.example.com/mcp
```

then `/mcp` to log in. If the provider only allows fixed redirect URIs, add
`--callback-port <port>` and register `http://localhost:<port>/callback`.
claude.ai: add a custom connector with the `/mcp` URL and the client id in its
advanced OAuth settings.

## Security model and threat notes

- **Token confusion.** Several apps usually share one provider. A token minted
  for another app is refused because its `aud` does not name GBrain; keep
  `audiences` specific (GBrain's `/mcp` URL or GBrain's own client id) and set
  `required_azp` when the audience is a client id. ID tokens are refused even
  when their audience matches.
- **Signatures.** Only asymmetric algorithms from the allow-list, only keys
  from the issuer's https key set. A token naming an unknown key id refetches
  the key set at most once every 30 seconds (key rotation without a refetch
  storm); the last good key set keeps working while the provider is down.
- **Routing.** Only a JWT whose `iss` is the configured issuer is checked by
  this path; every other bearer token is verified exactly as before, so
  enabling OIDC cannot change how GBrain's own tokens are judged.
- **Revocation.** Removing someone from a group, or disabling their account,
  takes effect when their current access token expires (or at the next
  userinfo check with `groups_from: "userinfo"`). Keep provider access-token
  lifetimes short (5 to 15 minutes); the mapped client's token TTL also caps
  each token's lifetime from its `iat`. Deleting or rescoping the mapped client
  takes effect on the next request.
- **Shared clients.** Everyone mapped to one client shares its grant, its
  rate-limit and concurrency budget, and its member binding. Per-client state a
  caller can change (for example a tool-surface request) changes it for all of
  them. Use separate clients when people need separate limits.
- **Attribution.** Page writes are attributed to the mapped client (as for its
  own tokens). The request log and live activity feed record the person as
  `<client name> (oidc:<issuer hash>:<sub>)`; tokens are never logged. Denials
  are logged with issuer, subject and groups.
- **Never federated:** the owner dashboard, owner consent, client
  administration and the bootstrap credential. An OIDC caller never holds the
  attest right (`x-qm-actor`).
- **Opaque tokens and introspection** are not supported: a provider that only
  issues opaque access tokens cannot be used. This keeps the request path free
  of a per-request call to the provider.
