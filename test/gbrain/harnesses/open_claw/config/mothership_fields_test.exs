defmodule GBrain.Harnesses.OpenClaw.Config.MothershipFieldsTest do
  use ExUnit.Case, async: true

  alias GBrain.Harnesses.OpenClaw.Config.MothershipFields

  @entrypoint_path Path.expand("../../../../../docker/runtimes/openclaw/entrypoint.sh", __DIR__)

  describe "stamped_keys/0" do
    test "every entry has path, source, and why" do
      for entry <- MothershipFields.stamped_keys() do
        assert is_binary(entry.path) and entry.path != "", "path missing: #{inspect(entry)}"

        assert entry.source in [:env, :literal, :conditional],
               "bad source #{inspect(entry.source)} in #{inspect(entry)}"

        assert is_binary(entry.why) and entry.why != "", "why missing: #{inspect(entry)}"
      end
    end

    test "covers the load-bearing security keys (regression pins)" do
      # If one of these vanishes from the list, the tenant can stomp
      # mothership-owned config mid-session. Hard-pin so a careless
      # refactor blows up here, not in production.
      paths = MothershipFields.stamped_keys() |> Enum.map(& &1.path) |> MapSet.new()

      for must_have <- [
            "gateway.auth.token",
            "gateway.auth.mode",
            "gateway.bind",
            "gateway.mode",
            "gateway.remote.token",
            "models.providers.anthropic.baseUrl",
            "models.providers.anthropic.apiKey",
            "models.providers.anthropic.api",
            "agents.defaults.model",
            "discovery.mdns.mode",
            "tools.profile",
            "plugins.allow",
            "plugins.load.paths"
          ] do
        assert MapSet.member?(paths, must_have),
               "stamped_keys/0 is missing #{must_have} — tenant could shadow it"
      end
    end

    test "no duplicate paths" do
      paths = MothershipFields.stamped_keys() |> Enum.map(& &1.path)

      duplicates = paths -- Enum.uniq(paths)

      assert duplicates == [], "duplicate stamped paths: #{inspect(duplicates)}"
    end
  end

  describe "out_of_band_stamps/0" do
    test "documents the gbrain + garryslist + auth-profiles writers" do
      paths = MothershipFields.out_of_band_stamps() |> Enum.map(& &1.path)

      assert Enum.any?(paths, &String.contains?(&1, "gbrain")),
             "out-of-band inventory should mention the gbrain MCP server"

      assert Enum.any?(paths, &String.contains?(&1, "garryslist")),
             "out-of-band inventory should mention the garryslist MCP server"

      assert Enum.any?(paths, &String.contains?(&1, "auth-profiles.json")),
             "out-of-band inventory should mention the anthropic auth-profiles file"
    end
  end

  describe "jq_filter/0" do
    test "is non-empty and references all stamped key roots" do
      filter = MothershipFields.jq_filter()
      assert is_binary(filter) and filter != ""

      # The filter is structured as `. as $base | $base + {<top-level keys>}`.
      # Every top-level key from stamped_keys/0 (i.e. the first dotted
      # segment) must appear as a string literal in the filter, otherwise
      # the corresponding subtree never gets stamped.
      top_keys =
        MothershipFields.stamped_keys()
        |> Enum.map(&(&1.path |> String.split(".") |> hd()))
        |> Enum.uniq()

      for top <- top_keys do
        assert filter =~ ~s|"#{top}":|,
               "jq_filter/0 missing top-level key #{inspect(top)}"
      end
    end

    test "preserves tenant-owned keys via the . as $base merge pattern" do
      filter = MothershipFields.jq_filter()

      # The filter rebinds $base after the migration phase (del +
      # rewrite of legacy keys), then merges onto it. Either ordering
      # is valid as long as $base is on the receiving side of the +.
      assert filter =~ ~r/\$base\s*\+\s*\{/s,
             "filter must merge onto $base so tenant-owned keys survive"
    end

    test "stamps the load-bearing gateway auth secret from the $token arg" do
      filter = MothershipFields.jq_filter()

      assert filter =~ ~s|"token": $token|,
             "gateway.auth.token must come from the $token jq arg, not be hardcoded"
    end

    test "stamps the mDNS-off platform policy" do
      filter = MothershipFields.jq_filter()

      assert filter =~ ~s|"mdns": {"mode": "off"}|
    end

    test "stamps the default model as sonnet-4-6 under the standard anthropic provider name" do
      filter = MothershipFields.jq_filter()

      # The provider name is load-bearing: openclaw's anthropic plugin
      # (model catalog, adaptive thinking, every Anthropic-specific
      # behavior) only fires when the provider is literally named
      # "anthropic". The previous custom name "anthropic-via-mothership"
      # silently disqualified us. Pin both pieces here.
      assert filter =~ ~s|"model": "anthropic/claude-sonnet-4-6"|,
             "default model must be the standard anthropic provider + sonnet-4-6"

      # The legacy name MAY appear inside the migration block (del +
      # sub against existing brains), but it must not be stamped into
      # any provider entry the brain reads at runtime.
      refute filter =~ ~r/"anthropic-via-mothership":\s*\{/,
             "must not stamp a provider entry under the legacy custom name"
    end

    test "migrates legacy `anthropic-via-mothership` references on existing brains" do
      filter = MothershipFields.jq_filter()

      assert filter =~ ~s|del(.models.providers."anthropic-via-mothership")|,
             "filter must delete the orphan custom-named provider on every boot"

      assert filter =~ ~s|sub("^anthropic-via-mothership/"; "anthropic/")|,
             "filter must rewrite agents.defaults.model from the old prefix"
    end

    test "stays out of openclaw's lane on capability/UX (no per-model catalog stamping)" do
      filter = MothershipFields.jq_filter()

      # These are openclaw's to own — every time we stamped them, an
      # upstream version tightened the schema and the brain wedged.
      # See docs/architecture/managed-harness.md "mothership stamp
      # owns security/billing; runtime owns capability/UX."
      refute filter =~ ~s|"maxTokens"|,
             "openclaw catalog owns maxTokens; stamping shadows the upstream model list"

      refute filter =~ ~s|"contextWindow"|,
             "openclaw catalog owns contextWindow"

      refute filter =~ ~s|"thinkingDefault"|,
             "openclaw resolves thinking per model (adaptive for sonnet-4-6)"

      refute filter =~ ~s|"pdfModel"|,
             "openclaw defaults pdfModel to model"

      refute filter =~ ~s|"timeoutSeconds"|,
             "openclaw default; not a security/billing concern"

      # sandbox: stamped defensively (security-adjacent, see
      # stamped_keys/0 comment), but ONLY mode=off — never any
      # config that would turn the inner sandbox on. Drift-pin both.
      assert filter =~ ~s|"sandbox": {"mode": "off"}|,
             "sandbox.mode = off must be stamped (defensive: openclaw default may flip; we never want inner isolation enabled)"

      refute filter =~ ~s|"allowBundled"|,
             "openclaw's curated bundled-skill list — not ours to override"
    end
  end

  describe "entrypoint_block/0" do
    test "is wrapped by the BEGIN / END markers from markers/0" do
      {begin_marker, end_marker} = MothershipFields.markers()
      block = MothershipFields.entrypoint_block()

      assert String.starts_with?(block, begin_marker),
             "block must start with the BEGIN marker so render_entrypoint/1 can find it"

      assert String.ends_with?(block, end_marker),
             "block must end with the END marker so render_entrypoint/1 can find it"
    end

    test "passes the expected jq args" do
      block = MothershipFields.entrypoint_block()

      for arg <- [
            ~s|--arg token "$GATEWAY_AUTH_TOKEN"|,
            ~s|--arg anthropic_base "${ANTHROPIC_BASE_URL:-}"|,
            ~s|--arg anthropic_key "${ANTHROPIC_API_KEY:-}"|,
            ~s|--argjson use_proxy "$use_proxy"|,
            ~s|--argjson mothership_plugins "$mothership_plugins_json"|,
            ~s|--argjson tenant_plugins "$tenant_plugins_json"|
          ] do
        assert String.contains?(block, arg),
               "entrypoint_block missing required jq arg: #{arg}"
      end
    end

    test "writes atomically via .tmp + rename" do
      block = MothershipFields.entrypoint_block()

      assert block =~ ~s|> "$config_file.tmp" && mv "$config_file.tmp" "$config_file"|,
             "block must use atomic tmp+rename so a half-written file never trips openclaw boot"
    end
  end

  describe "render_entrypoint/1" do
    test "round-trips an existing entrypoint unchanged" do
      current = File.read!(@entrypoint_path)
      rendered = MothershipFields.render_entrypoint(current)

      assert rendered == current,
             "render_entrypoint must be idempotent — diff suggests the on-disk entrypoint.sh has drifted from the generator. Run `mix gbrain.runtime.entrypoint.gen`."
    end

    test "rewrites the block when it drifts" do
      sentinel = "MOTHERSHIP_STOMP_DRIFT_SENTINEL_#{:rand.uniform(1_000_000)}"

      tampered =
        @entrypoint_path
        |> File.read!()
        |> String.replace(
          MothershipFields.jq_filter(),
          sentinel
        )

      # Sanity: the tampering actually inserted the sentinel
      assert String.contains?(tampered, sentinel)

      restored = MothershipFields.render_entrypoint(tampered)

      refute String.contains?(restored, sentinel),
             "render_entrypoint/1 should overwrite tampering inside the marker block"

      assert restored == File.read!(@entrypoint_path),
             "restored file should match the on-disk (in-sync) entrypoint"
    end

    test "raises if a marker is missing" do
      {begin_marker, _end} = MothershipFields.markers()

      tampered =
        @entrypoint_path
        |> File.read!()
        |> String.replace(begin_marker, "# OOPS_MARKER_GONE")

      assert_raise RuntimeError, ~r/missing BEGIN marker/, fn ->
        MothershipFields.render_entrypoint(tampered)
      end
    end
  end

  describe "entrypoint.sh on disk" do
    @tag :runtime_image
    test "between-marker block is byte-identical to entrypoint_block/0" do
      # The hard drift gate. If this fails: someone edited the
      # generator (MothershipFields) without running
      # `mix gbrain.runtime.entrypoint.gen`, or hand-edited the block
      # in entrypoint.sh. Either is wrong — the module is the truth.
      current = File.read!(@entrypoint_path)

      {begin_marker, end_marker} = MothershipFields.markers()

      [_before, rest] = String.split(current, begin_marker, parts: 2)
      [embedded, _after] = String.split(rest, end_marker, parts: 2)

      embedded_block = begin_marker <> embedded <> end_marker

      assert embedded_block == MothershipFields.entrypoint_block(),
             """
             docker/runtimes/openclaw/entrypoint.sh is out of sync with
             GBrain.Harnesses.OpenClaw.Config.MothershipFields. Run:

                 mix gbrain.runtime.entrypoint.gen

             and commit the regenerated file.
             """
    end
  end
end
