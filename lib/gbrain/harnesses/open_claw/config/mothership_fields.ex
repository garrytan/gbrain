defmodule GBrain.Harnesses.OpenClaw.Config.MothershipFields do
  @moduledoc """
  The mothership's authoritative declaration of every key in a brain's
  `openclaw.json` that the platform owns.

  ## Why this exists

  A brain runs one physical `openclaw.json` on its volume. The tenant
  (the openclaw daemon + the agent + the customer) writes channels,
  mcp.servers, session state, custom plugins, etc. into that file. The
  mothership stamps a small set of platform-owned keys (gateway auth,
  inference-proxy provider config, default models, mDNS off, plugin
  allow-list) on every boot via `docker/runtimes/openclaw/entrypoint.sh`.

  Two failure shapes motivated codifying this:

    1. **Tenant mid-session corruption.** An agent or a careless
       customer `jq`s a mothership-owned field and wedges the
       gateway until the next reboot.
    2. **Drift between stomp and reality.** The maxTokens fix had to
       go in via in-place `jq` on running brains because the
       mothership-owned segments don't have their own file to be
       authoritative over — and the entrypoint's stomp was the only
       place this knowledge lived, hidden inside one big jq blob.

  Per #251's "Reality check — no actual file split" section: openclaw's
  `$include` deepMerge direction makes the imagined two-file split
  impossible without an upstream patch. Instead, this module is the
  contract:

    * `stamped_keys/0` enumerates every dotted key path the entrypoint
      writes (so a contributor adding a key has one place to declare
      it).
    * `jq_filter/0` returns the jq filter the entrypoint runs at every
      boot — built from `stamped_keys/0` so the two cannot drift.
    * `entrypoint_block/0` returns the full bash snippet (the `jq`
      invocation + temp-file rename) that the entrypoint embeds. A CI
      test asserts the embedded block matches what this module would
      generate (so editing the module without regenerating the
      entrypoint breaks the build).

  ## Runtime namespacing

  This is the **openclaw runtime's** config contract. When Hermes (or
  any future runtime) lands, a parallel
  `GBrain.Harnesses.Hermes.Config.MothershipFields` will codify its
  own config shape. The structural pattern (Elixir module is truth +
  entrypoint generated from it + drift test) is the doctrine; the keys
  and the filter shape are runtime-specific.

  ## What this module does NOT cover

    * `mcp.servers.gbrain` — registered via `openclaw mcp set gbrain`
      in a separate openclaw config layer (~/.openclaw/mcp/), not the
      main `openclaw.json`. Logically mothership-owned, but lives in a
      different file the entrypoint writes via a CLI call. Listed in
      `out_of_band_stamps/0` for the inventory.
    * `mcp.servers.garryslist` — same pattern as gbrain, conditional
      on the org. Listed in `out_of_band_stamps/0`.
    * `auth-profiles.json` (the Anthropic API key under
      `~/.openclaw/agents/main/agent/`) — also a separate file the
      entrypoint writes directly; covered by its own jq.

  ## Tenant-owned (DO NOT stamp)

  The entrypoint's jq merges its writes on top of whatever's already
  in `openclaw.json` (`. as $base | $base + {...}` pattern), so every
  key path NOT covered here is preserved across boots:

    * `agents.list[].identity / groupChat / tools.alsoAllow` — per-agent
      tenant additions
    * `channels.*` — Telegram bot tokens etc.
    * `session.*`, `messages.*`, `commands.*` — runtime tenant state
    * `mcp.servers.<custom>` — anything beyond mothership-injected ones
    * `plugins.allow` entries beyond the mothership-baked allow-list
      — out of scope until #264's wrapper-script work lands
  """

  @typedoc """
  A single mothership-owned key declaration:

    * `:path` — the dotted path inside `openclaw.json` (e.g.
      `"gateway.auth.token"`). Documentation-grade; not used to
      assemble the jq itself (the filter knows the nested structure).
    * `:source` — where the stamped value originates. One of
      `:env` (passed via container env var by the mothership adapter),
      `:literal` (hardcoded platform policy, e.g. `mdns: off`), or
      `:conditional` (depends on env presence, e.g. the
      anthropic-via-mothership provider only when the proxy is on).
    * `:why` — short prose explaining why mothership owns this.
  """
  @type stamped_key :: %{
          path: String.t(),
          source: :env | :literal | :conditional,
          why: String.t()
        }

  @doc """
  Every dotted key path in `openclaw.json` the entrypoint writes on
  every boot. Editing this list is a security-review event — adding a
  key here means the tenant can no longer set it.
  """
  @spec stamped_keys() :: [stamped_key()]
  def stamped_keys do
    [
      # gateway: the brain's HTTP control plane. Mothership owns auth
      # entirely so the agent can never weaken it.
      %{
        path: "gateway.mode",
        source: :literal,
        why: "platform policy — local gateway (no remote relay)"
      },
      %{
        path: "gateway.bind",
        source: :literal,
        why: "platform policy — bind lan so mothership can reach over 6PN/loopback"
      },
      %{
        path: "gateway.auth.mode",
        source: :literal,
        why: "platform policy — token auth required (Phase 2 invariant)"
      },
      %{
        path: "gateway.auth.token",
        source: :env,
        why: "GATEWAY_AUTH_TOKEN — mothership-issued shared secret per brain"
      },
      %{
        path: "gateway.remote.token",
        source: :env,
        why: "GATEWAY_AUTH_TOKEN — same token; remote handshake on a future relay"
      },

      # models: which providers the agent can dispatch to. The standard
      # name `anthropic` is load-bearing — openclaw's anthropic plugin
      # only fires when the provider is literally named that. baseUrl +
      # apiKey are the only fields we own; openclaw maintains the model
      # catalog (contextWindow, maxTokens, reasoning, adaptive support)
      # for known models, so we don't shadow it.
      %{
        path: "models.mode",
        source: :conditional,
        why: "platform policy — \"merge\" when the mothership proxy is enabled"
      },
      %{
        path: "models.providers.anthropic.baseUrl",
        source: :conditional,
        why: "ANTHROPIC_BASE_URL — mothership inference proxy URL"
      },
      %{
        path: "models.providers.anthropic.apiKey",
        source: :conditional,
        why: "ANTHROPIC_API_KEY — per-brain minted gbi_* token; mothership-issued"
      },
      %{
        path: "models.providers.anthropic.api",
        source: :conditional,
        why: "platform policy — anthropic-messages wire protocol"
      },

      # agents.defaults.model is the ONE capability field we stamp,
      # because openclaw's natural default may not be the strongest
      # model. Everything else under agents.defaults (pdfModel,
      # thinkingDefault, timeoutSeconds) we leave for openclaw to
      # resolve — its anthropic plugin already maps sonnet-4-6 to
      # adaptive thinking, defaults pdfModel to model, etc.
      %{
        path: "agents.defaults.model",
        source: :literal,
        why: "platform default — sonnet-4-6 as the strongest base inference"
      },
      # sandbox.mode is security-adjacent: openclaw's inner sandbox
      # (docker-in-docker or host docker.sock) would be a new isolation
      # surface, but we lean on the outer Fly machine instead. Stamp
      # explicitly so a future openclaw default flip can't quietly
      # enable nested isolation under us.
      %{
        path: "agents.defaults.sandbox.mode",
        source: :literal,
        why: "platform policy — inner sandbox off; outer container IS the sandbox"
      },

      # discovery: prevent mDNS leakage of brain presence onto the
      # docker bridge / Fly 6PN. Multi-tenant invariant.
      %{
        path: "discovery.mdns.mode",
        source: :literal,
        why: "platform policy — mDNS off (multi-tenant leakage prevention)"
      },

      # tools.*: the openclaw tool-policy fence per runbook invariant #7.
      # Outer container is the sandbox; openclaw's per-tool allow-list
      # bounds what the LLM can call.
      %{
        path: "tools.profile",
        source: :literal,
        why: "platform policy — start from openclaw's tightest profile (minimal)"
      },
      %{
        path: "tools.alsoAllow",
        source: :literal,
        why: "platform policy — extend minimal with groups openclaw needs to function"
      },
      %{
        path: "tools.deny",
        source: :literal,
        why: "platform policy — explicit deny list (empty by default; deny always wins)"
      },
      %{
        path: "tools.elevated.enabled",
        source: :literal,
        why: "platform policy — exec-from-sandbox escape hatch disabled"
      },

      # plugins: the mothership-baked allow-list + load paths. Tenant
      # additions land via the sudo wrapper (invariant #9), unioned
      # below by the entrypoint before writing plugins.allow.
      %{
        path: "plugins.allow",
        source: :literal,
        why: "platform allow-list of vendored plugins (acpx + openclaw-to-gbrain-host)"
      },
      %{
        path: "plugins.load.paths",
        source: :literal,
        why: "platform-controlled load path for openclaw-to-gbrain-host"
      }
    ]
  end

  @doc """
  Mothership-owned config that lives OUTSIDE `openclaw.json` — separate
  CLI invocations in the entrypoint. Listed here for the inventory so
  every mothership-stamped key has a single source of truth, even
  though these don't flow through `jq_filter/0`.
  """
  @spec out_of_band_stamps() :: [stamped_key()]
  def out_of_band_stamps do
    [
      %{
        path: "mcp.servers.gbrain (via `openclaw mcp set`)",
        source: :literal,
        why: "platform-injected gbrain MCP server (~/.openclaw/mcp/ layer)"
      },
      %{
        path: "mcp.servers.garryslist (via `openclaw mcp set`)",
        source: :conditional,
        why: "platform-injected for the GL org only (env-gated)"
      },
      %{
        path: "~/.openclaw/agents/main/agent/auth-profiles.json",
        source: :env,
        why: "ANTHROPIC_API_KEY for the anthropic:default profile — separate file"
      }
    ]
  end

  @doc """
  The jq filter the entrypoint runs to stomp every key in
  `stamped_keys/0` onto the brain's `openclaw.json`. Generated from a
  structural map so adding a key is a one-line edit here.

  The filter preserves tenant-owned keys by merging on top of `$base`
  (the existing config) rather than replacing it.

  Input expectations (jq args the entrypoint passes):

    * `--arg token <GATEWAY_AUTH_TOKEN>`
    * `--arg anthropic_base <ANTHROPIC_BASE_URL or "">`
    * `--arg anthropic_key <ANTHROPIC_API_KEY or "">`
    * `--argjson use_proxy <0 or 1>`
    * `--argjson mothership_plugins <jsonl array of mothership-baked plugin names>`
    * `--argjson tenant_plugins <jsonl array of tenant-added plugin names>`

  ## Migration

  Brains provisioned before 2026-05-27 stored a custom
  `anthropic-via-mothership` provider entry. The standard `anthropic`
  provider with a `baseUrl` override does the same job AND unlocks
  openclaw's anthropic plugin (model catalog, adaptive thinking).
  The filter's first phase drops the orphan entry and rewrites any
  `agents.defaults.model` that pointed at it. `pdfModel` is dropped
  instead of rewritten so openclaw's `pdfModel = model` default fires.

  ## NB: no jq comments

  The filter is passed to `jq` inside a single-quoted bash arg. jq
  itself accepts `#` comments, but bash single-quotes can't contain
  apostrophes — and any jq comment with an apostrophe (`openclaw's`,
  `Brad's`, `don't`) would terminate the bash string. Keep the
  filter literal apostrophe-free; explanation lives here.
  """
  @spec jq_filter() :: String.t()
  def jq_filter do
    """
    . as $base
    | del(.models.providers."anthropic-via-mothership")
    | (if (.agents.defaults.model // "") | startswith("anthropic-via-mothership/")
        then .agents.defaults.model |= sub("^anthropic-via-mothership/"; "anthropic/")
        else . end)
    | (if (.agents.defaults.pdfModel // "") | startswith("anthropic-via-mothership/")
        then del(.agents.defaults.pdfModel)
        else . end)
    | . as $base
    | $base + {
        "gateway": (($base.gateway // {}) + {
          "mode": "local",
          "bind": "lan",
          "auth": {"mode": "token", "token": $token},
          "remote": (($base.gateway // {}).remote // {} | . + {"token": $token})
        }),
        "discovery": (($base.discovery // {}) + {
          "mdns": {"mode": "off"}
        }),
        "tools": (($base.tools // {}) + {
          "profile": "minimal",
          "alsoAllow": ["group:fs", "group:web", "group:runtime", "group:sessions", "group:memory"],
          "deny": [],
          "elevated": {"enabled": false}
        }),
        "plugins": (($base.plugins // {}) + {
          "allow": ($mothership_plugins + $tenant_plugins | unique),
          "load": ((($base.plugins // {}).load // {}) + {
            "paths": ["/opt/openclaw-plugins/openclaw-to-gbrain-host"]
          })
        }),
        "models": (if $use_proxy == 1 then
          (($base.models // {}) + {
            "mode": "merge",
            "providers": ((($base.models // {}).providers // {}) + {
              "anthropic": (((($base.models // {}).providers // {}).anthropic // {}) + {
                "baseUrl": $anthropic_base,
                "apiKey": $anthropic_key,
                "api": "anthropic-messages"
              })
            })
          })
        else
          ($base.models // {})
        end),
        "agents": (($base.agents // {}) + {
          "defaults": ((($base.agents // {}).defaults // {}) + {
            "model": "anthropic/claude-sonnet-4-6",
            "sandbox": {"mode": "off"}
          })
        })
      }
    """
    |> String.trim_trailing()
  end

  @begin_marker "# BEGIN MOTHERSHIP_STOMP (generated by GBrain.Harnesses.OpenClaw.Config.MothershipFields)"
  @end_marker "# END MOTHERSHIP_STOMP"

  @doc """
  Markers the entrypoint uses to delimit the generated block. The
  generator overwrites everything between (and including) these lines.
  """
  def markers, do: {@begin_marker, @end_marker}

  @doc """
  The full bash snippet the entrypoint embeds between the markers.
  Includes the jq invocation, all `--arg`/`--argjson` bindings, and
  the temp-file rename.

  Self-contained: a contributor reading this returns exactly what they
  see in `entrypoint.sh` between the two markers.
  """
  @spec entrypoint_block() :: String.t()
  def entrypoint_block do
    """
    #{@begin_marker}
    # The bash setup + jq filter + arg list below are generated from
    # `GBrain.Harnesses.OpenClaw.Config.MothershipFields`. To change
    # what gets stamped, edit the module and run
    # `mix gbrain.runtime.entrypoint.gen`. A CI test fails the build
    # if the embedded block drifts from the generator output.

    # Plugin allowlist materialization. The mothership-baked list is
    # fixed (vendored at image-build time). Tenants can add their own
    # plugins via the `openclaw-allowlist-add` sudo wrapper, which
    # appends names to `$HOME/.openclaw/tenant-allowlist-additions.txt`.
    # We read both here so the jq below can union them into
    # plugins.allow without the tenant ever editing openclaw.json
    # directly (the mothership stomp would clobber their write).
    tenant_additions_file="$HOME/.openclaw/tenant-allowlist-additions.txt"
    mothership_plugins_json='["acpx", "openclaw-to-gbrain-host"]'
    if [ -f "$tenant_additions_file" ]; then
      tenant_plugins_json=$(grep -vE '^\\s*(#|$)' "$tenant_additions_file" \\
        | head -32 \\
        | jq -R . \\
        | jq -s 'unique')
    else
      tenant_plugins_json='[]'
    fi

    echo "$current_config" | jq \\
      --arg token "$GATEWAY_AUTH_TOKEN" \\
      --arg anthropic_base "${ANTHROPIC_BASE_URL:-}" \\
      --arg anthropic_key "${ANTHROPIC_API_KEY:-}" \\
      --argjson use_proxy "$use_proxy" \\
      --argjson mothership_plugins "$mothership_plugins_json" \\
      --argjson tenant_plugins "$tenant_plugins_json" \\
      '#{jq_filter()}' > "$config_file.tmp" && mv "$config_file.tmp" "$config_file"
    #{@end_marker}
    """
    |> String.trim_trailing()
  end

  @doc """
  Splice `entrypoint_block/0` into `entrypoint.sh` between the
  markers. Returns the new file contents. Idempotent: running it
  twice produces the same output.

  Raises if either marker is missing — the entrypoint must already
  contain the marker pair (one-time hand-edit at adoption time).
  """
  @spec render_entrypoint(String.t()) :: String.t()
  def render_entrypoint(current_contents) when is_binary(current_contents) do
    unless String.contains?(current_contents, @begin_marker) do
      raise "MothershipFields: entrypoint missing BEGIN marker (#{@begin_marker})"
    end

    unless String.contains?(current_contents, @end_marker) do
      raise "MothershipFields: entrypoint missing END marker (#{@end_marker})"
    end

    # Match the block between markers (inclusive). DOTALL via the `s`
    # flag so `.` crosses newlines. The marker lines themselves get
    # replaced too (the generator owns them).
    pattern =
      Regex.compile!(
        Regex.escape(@begin_marker) <> ".*?" <> Regex.escape(@end_marker),
        "s"
      )

    Regex.replace(pattern, current_contents, fn _ -> entrypoint_block() end)
  end
end
