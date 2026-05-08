defmodule GBrain.Infra.Adapters.Fly.SafetyPropertyTest do
  @moduledoc """
  Property-based tests for the Fly safety layer. Hand-rolled
  tests in `safety_test.exs` cover specific known cases; these
  generate random inputs to flush out regex-edge-case bugs the
  static tests can't anticipate.

  Each property runs against thousands of inputs per CI run.
  Failure prints the minimal counter-example StreamData found.
  """
  use ExUnit.Case, async: false
  use ExUnitProperties

  alias GBrain.Infra.Adapters.Fly.Safety

  @valid_targets ~w(staging production)
  @control_plane_apps ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime gbrain-production-runtime)

  setup do
    previous = Application.get_env(:gbrain, :target)
    on_exit(fn -> Application.put_env(:gbrain, :target, previous) end)
    :ok
  end

  property "tenant_app_name!/1 always produces a name that passes assert_safe!" do
    check all(
            target <- member_of(@valid_targets),
            harness_id <- positive_integer()
          ) do
      Application.put_env(:gbrain, :target, target)
      name = Safety.tenant_app_name!(harness_id)
      assert Safety.assert_safe!(name) == name
      assert name == "gbrain-tenant-#{target}-#{harness_id}"
    end
  end

  property "assert_safe! REJECTS every peer-target tenant" do
    check all(
            running_target <- member_of(@valid_targets),
            harness_id <- positive_integer()
          ) do
      Application.put_env(:gbrain, :target, running_target)

      peer = if running_target == "staging", do: "production", else: "staging"
      peer_name = "gbrain-tenant-#{peer}-#{harness_id}"

      assert_raise RuntimeError, fn -> Safety.assert_safe!(peer_name) end
    end
  end

  property "assert_safe! REJECTS every control-plane name regardless of target" do
    check all(
            target <- member_of(@valid_targets),
            name <- member_of(@control_plane_apps)
          ) do
      Application.put_env(:gbrain, :target, target)
      assert_raise RuntimeError, fn -> Safety.assert_safe!(name) end
    end
  end

  property "assert_safe! REJECTS arbitrary garbage strings" do
    # `string(:printable)` covers UTF-8 weirdness, control chars,
    # angle brackets, anything we wouldn't ever construct ourselves.
    check all(
            garbage <- string(:printable),
            # Avoid the (rare) case where StreamData generates a
            # validly-shaped tenant name by chance.
            not Regex.match?(~r/^gbrain-tenant-(staging|production)-\d+$/, garbage)
          ) do
      Application.put_env(:gbrain, :target, "staging")
      assert_raise RuntimeError, fn -> Safety.assert_safe!(garbage) end
    end
  end

  property "is_tenant_app?/1 agrees with assert_safe!: true iff assert_safe! does not raise" do
    # Mix of well-formed names, peer-target names, control-plane
    # names, and garbage. is_tenant_app? must never disagree with
    # assert_safe! about whether a string is a usable tenant app
    # for the current process.
    inputs =
      one_of([
        # Well-formed for either target.
        gen_well_formed_tenant_name(),
        # Garbage.
        string(:printable),
        # Control-plane names.
        member_of(@control_plane_apps)
      ])

    check all(
            target <- member_of(@valid_targets),
            name <- inputs
          ) do
      Application.put_env(:gbrain, :target, target)

      assert_safe_ok? =
        try do
          Safety.assert_safe!(name)
          true
        rescue
          _ -> false
        end

      assert Safety.is_tenant_app?(name) == assert_safe_ok?
    end
  end

  property "assert_belongs_to_harness!/2 raises unless app_name matches tenant_app_name!(harness_id)" do
    check all(
            target <- member_of(@valid_targets),
            harness_id <- positive_integer(),
            offset <- positive_integer()
          ) do
      Application.put_env(:gbrain, :target, target)
      other_id = harness_id + offset
      mine = Safety.tenant_app_name!(harness_id)
      not_mine = Safety.tenant_app_name!(other_id)

      assert Safety.assert_belongs_to_harness!(%{"app_name" => mine}, harness_id) == :ok

      assert_raise RuntimeError, fn ->
        Safety.assert_belongs_to_harness!(%{"app_name" => not_mine}, harness_id)
      end
    end
  end

  # ── generators ───────────────────────────────────────────────────

  defp gen_well_formed_tenant_name do
    gen all(
          target <- member_of(@valid_targets),
          harness_id <- positive_integer()
        ) do
      "gbrain-tenant-#{target}-#{harness_id}"
    end
  end
end
