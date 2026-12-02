# Member key refusal reasons on a multi-user Rust brain

On a multi-user Rust brain, each member connects with their own key, and the
brain decides what that key may read. When a call is refused for the key, the
error code is `permission_denied` and nothing ran. This page names the four
reasons a member's call is refused for its key, what each one means, and what
to do. Each refusal stops the call before it reads or writes anything.

**Say to your agent:** *"My brain call was refused with `member_wire_closed`.
How do I connect instead?"* or *"A member's call was refused with
`grant_moved`. What changed on their key?"*

## Where the reason appears

The reason is in the error's `detail` field as `reason=<name>`. A refusal from
the brain server (`gbrain serve`) also carries it in `reason`:

```json
{ "error": "permission_denied", "detail": "via=served reason=member_wire_closed ran=false written=nothing",
  "message": "...", "suggestion": "..." }
```

`gbrain errors permission_denied` explains the code offline. Follow the
error's `suggestion` first; the sections below say why it is the right step.

## The reasons

| Reason | Where | What happened | What to do |
|---|---|---|---|
| `member_wire_closed` | brain server (`gbrain serve`, the served wire) | The key belongs to a member. The brain server does not take member keys yet. | Point the member's agent at the brain host's HTTP MCP server (`gbrain serve --http`) with the same key. |
| `grant_moved` | HTTP MCP server (`gbrain serve --http`) | The key was rescoped, or bound to another member, after the request's key check and before the call ran. | Check the key with `gbrain access check --token <name>`. Send the call again if the new grant is the one you want. |
| `session_identity_header` | HTTP MCP server | The request named another person, audience, guest or room in a header (`x-qm-actor`, audience, on-behalf-of, guest or room). A header sent empty counts. | Send the request without those headers. |
| `session_identity_argument` | HTTP MCP server | The call named another person, audience or room in its arguments (`on_behalf_of`, `acting_user`, guest or room), or in the request's `_meta`. | Send the call without those arguments. |

### member_wire_closed

A member key opens only on the brain host's own HTTP MCP server for now. The
brain server will take member keys after it can scope every read a member's
client sends. Until then, the HTTP server is the member path, and the same key
works there. The owner's server token still connects to the brain server.

### grant_moved

The HTTP server checks the key when the request arrives, and the brain checks
it again when the call runs. A `gbrain auth rescope` or `gbrain access member`
change between the two checks refuses the call, so the call never runs with a
grant or a member that nobody checked. A change made while a call is already
running refuses that call the same way; its detail is `reason=record`. Nothing
is read as the new member.

Verify the key's current grant, then send the call again:

```bash
gbrain access check --token <name>
```

### session_identity_header and session_identity_argument

A multi-user session runs each call as its own key's member only. A call that
asks to act for someone else, or to answer for an audience, guest or room, is
refused, because the session cannot model that yet and ignoring it could show
the member more than they may read. To read as another member, connect with
that member's own key.

## Other refusals on the same code

The brain server's owner refusals (`token_missing`, `token_invalid`,
`token_not_owner`, `token_expired`, `remote_mismatch`, `probe_only`) also use
`permission_denied`; their `suggestion` names the owner token command. A key
that is not bound to an enabled member gets one message, "This credential
cannot open a multi-user session on this brain.", with detail `reason=mint`
whatever the case (unknown, revoked, unbound, or a disabled or removed
member's key), so the refusal does not say which case it hit. Bind the key
with `gbrain access member add` and
`gbrain auth rescope --token <name> --member <id>`. A key that changes while
the session is open gets the same message with `reason=revalidate`; check the
key and connect again.

Design detail: [multi-user server, I-6](../designs/rust-engine/multi-user-server.md#i-6-scope-per-user-access).
