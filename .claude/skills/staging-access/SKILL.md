---
name: staging-access
description: Mint a gate-bypass token for staging so a browser (or headless agent) can reach gbrain.lol while the closed gate is up
user_invocable: true
---

# Staging access (gate-bypass tokens)

Staging is walled by the `:closed` gate — anonymous traffic to `gbrain.lol` gets redirected to `/closed`. Signed-in users in the allow-list (`*@overton.xyz`, `*@garryslist.org`, etc.) pass through; everyone else needs a bypass token.

This skill is for the *everyone else* case — typically:

- **AI-driven browser tests** (the agent has no Google account)
- **Headless smoke runs** from CI or a local script
- **Sharing staging temporarily** with a partner who isn't on the allow-list

If you have an allow-listed Google account, just sign in at https://gbrain.lol — no token needed.

## Mint a token

```bash
TARGET=staging TTL=15m LABEL=cypress-tests mix gbrain.gate.mint
```

Outputs the JWT and the URL to use. The token is signed with `targets/staging/credentials.yml.enc` → `gate_secret`, so this command only works for someone with the credentials key (the team).

### Args

- `TARGET` — `staging` (or any other target with a `gate_secret` in its credentials)
- `TTL` — token lifetime. Accepts `15m`, `1h`, `300s`. The **gate's** max-TTL policy is the upper bound — currently **30 minutes**. A token claiming longer than that is rejected on presentation, regardless of signature validity. This is intentional: it caps blast radius if a gate secret leaks.
- `LABEL` — short note describing why this token was minted (lands in the audit log when used). Examples: `cypress-tests`, `recipe-smoke-2026-05-19`, `agent-walkthrough`.

## Use a token

Append `?gate_token=<jwt>` to any URL on the target's host:

```
https://gbrain.lol/?gate_token=eyJhbGciOi…
```

On first arrival the gate plug:

1. Verifies the token (signature + audience + TTL).
2. Sets a signed cookie (`gbrain_gate_pass`) scoped to the token's lifetime.
3. Redirects to the same URL **without the `gate_token=` param** so the secret doesn't linger in browser history, server logs, or `Referer:` chains.

After that, the browser carries the cookie and reaches every gated route normally. When the cookie expires, the browser hits `/closed` again — mint a fresh token.

## Browser-test usage (Cypress, Playwright, agent-driven Puppeteer)

The token works with any tool that can hit a URL. Pattern:

```js
// playwright example
test('marketing renders past the closed gate', async ({ page }) => {
  const jwt = process.env.GBRAIN_GATE_TOKEN;
  await page.goto(`https://gbrain.lol/?gate_token=${jwt}`);
  // page is now past the gate; the cookie carries the rest of the session
  await expect(page).toHaveTitle(/gbrain/);
});
```

Mint the token in your CI setup step:

```bash
# in CI, before the test job
export GBRAIN_GATE_TOKEN=$(TARGET=staging TTL=15m LABEL=ci-smoke mix gbrain.gate.mint 2>&1 | grep -v '^#' | grep -v '^$' | head -1)
```

If your tests take longer than 15 minutes, mint a fresh token between test files. Don't bump the TTL above 30 min — the gate will reject.

## Hand a token to a partner

Same flow:

```bash
TARGET=staging TTL=30m LABEL="alice@example.org demo" mix gbrain.gate.mint
```

Send them the `Use:` URL. The token works in their browser exactly as it does in yours, and expires automatically.

## Security properties

- **Per-target secret.** A staging token can't be replayed against production (different `gate_secret`, different `aud`).
- **Bound to the host.** A token minted for `gbrain.lol` is rejected at `gbrain.io`.
- **Capped TTL.** Even if a secret leaks, an attacker can't mint a year-long token — the gate's max is 30 min.
- **Audit logged.** Every accepted token lands in the app log with `label`, `host`, `exp`, and source IP. Search the logs for `[gate.closed] token accepted` to see who punched in.

## Lifting / lowering the wall

The wall is engaged by `:closed` in the target's manifest:

```
# targets/staging/manifest.exs
gates: [:closed]
```

To open staging fully: remove `:closed` from the list and redeploy. Production runs with `gates: []` — fully open.
