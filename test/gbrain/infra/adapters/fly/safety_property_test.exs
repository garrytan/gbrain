defmodule GBrain.Infra.Adapters.Fly.SafetyPropertyTest do
  @moduledoc """
  Property-based tests for the Fly safety layer. Hand-rolled
  tests in `safety_test.exs` cover specific known cases; these
  generate random inputs to flush out regex-edge-case bugs the
  static tests can't anticipate.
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

  property "app_name!/0 always produces a name that passes assert_safe!" do
    check all(target <- member_of(@valid_targets)) do
      Application.put_env(:gbrain, :target, target)
      name = Safety.app_name!()
      assert Safety.assert_safe!(name) == name
      assert name == "gbrain-machines-#{target}"
    end
  end

  property "machine_name!/1 always produces a name that passes assert_safe_machine_name!" do
    check all(machine_id <- positive_integer()) do
      name = Safety.machine_name!(machine_id)
      assert Safety.assert_safe_machine_name!(name) == name
      assert name == "gbrain-machine-#{machine_id}"
    end
  end

  property "assert_safe! REJECTS the peer-target shared app" do
    check all(running_target <- member_of(@valid_targets)) do
      Application.put_env(:gbrain, :target, running_target)

      peer = if running_target == "staging", do: "production", else: "staging"
      peer_name = "gbrain-machines-#{peer}"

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
    check all(
            garbage <- string(:printable),
            not Regex.match?(~r/^gbrain-machines-(staging|production)$/, garbage)
          ) do
      Application.put_env(:gbrain, :target, "staging")
      assert_raise RuntimeError, fn -> Safety.assert_safe!(garbage) end
    end
  end

  property "is_shared_app?/1 agrees with assert_safe!: true iff assert_safe! does not raise" do
    inputs =
      one_of([
        gen_well_formed_app_name(),
        string(:printable),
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

      assert Safety.is_shared_app?(name) == assert_safe_ok?
    end
  end

  property "assert_belongs_to_machine!/2 raises unless name matches machine_name!(machine_id)" do
    check all(
            target <- member_of(@valid_targets),
            machine_id <- positive_integer(),
            offset <- positive_integer()
          ) do
      Application.put_env(:gbrain, :target, target)
      other_id = machine_id + offset
      mine = Safety.machine_name!(machine_id)
      not_mine = Safety.machine_name!(other_id)

      assert Safety.assert_belongs_to_machine!(%{"name" => mine}, machine_id) == :ok

      assert_raise RuntimeError, fn ->
        Safety.assert_belongs_to_machine!(%{"name" => not_mine}, machine_id)
      end
    end
  end

  defp gen_well_formed_app_name do
    gen all(target <- member_of(@valid_targets)) do
      "gbrain-machines-#{target}"
    end
  end
end
