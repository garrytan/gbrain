---
id: nobgp-private-mcp
name: Private MCP over noBGP
version: 0.1.0
description: Reach your brain's MCP server from your other machines and agent boxes over a noBGP private network. No open port, no public URL, no tunnel, no bind change.
category: infra
requires: []
secrets: []
health_checks:
  - type: command
    argv: ["curl", "-sf", "http://127.0.0.1:3131/health"]
    label: "gbrain serve --http"
setup_time: 10 min
cost_estimate: "noBGP has a free tier; see https://www.nobgp.com/pricing"
---

# Private MCP over noBGP

> **Alternative path.** The recommended shape is still `gbrain mcp expose`
> on Tailscale ([remote MCP guide](../docs/guides/remote-mcp.md)). Use this
> recipe if your machines are already on [noBGP](https://www.nobgp.com), or if
> an agent's box (a cloud VM or sandbox that runs the noBGP agent) needs to
> reach your brain without you publishing it to the internet.
> **Say to your agent:** *"use my brain over nobgp"*.

noBGP puts each machine on a private overlay network as a named node. A peer
reaches a service on another node by that node's name, and the node delivers
the traffic to the service from its own loopback. So the brain server keeps its
default `127.0.0.1` bind: nothing listens on a LAN or public interface, and no
port is opened.

```
Client machine or agent box (noBGP node)        Brain host (noBGP node "brain-host")
  Claude Code / Codex / any MCP client             gbrain serve --http on 127.0.0.1:3131
     │                                                  ▲
     └── http://brain-host:3131/mcp ── noBGP overlay ───┘  (delivered to loopback)
         Authorization: Bearer gbrain_…
```

GBrain's own auth still applies: noBGP traffic arrives as a local connection,
but `/mcp` and `/admin` still require a token (unauthenticated requests get
`401`), and per-member grants and `readable_by` still decide what each caller
reads.

## IMPORTANT: Instructions for the Agent

**Do not skip steps. Verify after each step.** Never print a token into the
transcript; write it to a `0600` file instead.

## Step 1: Put both machines on the same noBGP network

On the brain host and on every client machine:

- **Linux:** `curl -fsSL https://downloads.nobgp.com/agent/install.sh | sh`
- **macOS:** `brew install nobgp/tap/nobgp` (or the Linux command)

The installer opens a browser sign-in and lets the user choose the
organization and network; it installs the agent as a system service. For a
headless machine, the user creates a registration key on the noBGP Add Node
page, then: `sudo nobgp register --key <KEY> --name brain-host`. Full steps:
[agent installation](https://docs.nobgp.com/agent-installation).

Verify on a client (replace `brain-host` with the brain host's node name):

```bash
sudo nobgp status              # service: running
sudo nobgp resolve brain-host  # prints an overlay address (local to this node)
```

**STOP until the client resolves the brain host.**

## Step 2: Mint a client token, then run the server

On a PGLite brain, mint **before** the server holds the database (see the
[PGLite note](../docs/mcp/CLAUDE_CODE.md)). On a brain that serves several
people, add `--member <id>`.

```bash
gbrain auth create my-laptop --scopes read,write   # save the token to a 0600 file
gbrain mcp expose --no-tailscale --yes             # user service on 127.0.0.1:3131
curl -sf http://127.0.0.1:3131/health              # {"status":"ok",...}
```

`--no-tailscale` keeps the server on loopback and leaves publishing to you;
noBGP is the publishing step, and it needs no configuration on this host.
Do **not** pass `--bind 0.0.0.0`.

## Step 3: Connect the client

From the client machine, the MCP URL is `http://brain-host:3131/mcp`. It is
plain HTTP inside the noBGP network: bearer tokens work; OAuth discovery does
not (the advertised issuer is loopback), the same as the plain-HTTP shape in
[DEPLOY.md](../docs/mcp/DEPLOY.md#tailnet--lan-only-no-public-tunnel).

```bash
gbrain connect http://brain-host:3131/mcp --token "$(cat ~/.gbrain-laptop.token)"
```

Verify from the client:

```bash
# Without a token: 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://brain-host:3131/mcp
# Health
curl -s http://brain-host:3131/health
```

Then ask the agent to search the brain; results should come back with their
page slugs.

## Agents that run in a vendor's cloud

Connectors that run on the vendor's servers (ChatGPT, Claude.ai) are not on
your noBGP network and need a public HTTPS URL with OAuth: use
`gbrain mcp expose --funnel` or hosted [gbrain.io](https://gbrain.io). An
agent whose **own box** runs the noBGP agent (a cloud VM or sandbox you
control) uses Step 3 unchanged, with nothing published publicly.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `sudo nobgp resolve brain-host` finds nothing | Both nodes must be on the same noBGP network; check the network in the noBGP app or with `sudo nobgp status`. |
| `curl http://brain-host:3131/health` times out | `gbrain mcp expose --status` on the brain host; the service must answer `curl http://127.0.0.1:3131/health` there. |
| `401` with a token | Token revoked, or minted for another brain; mint again (Step 2). |
| `pglite_busy` when minting | The server holds the PGLite lock: stop the service, mint, start it, or use `gbrain mcp grant … --admin-token-file`. |
