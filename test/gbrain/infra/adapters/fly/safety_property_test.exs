defmodule GBrain.Infra.Adapters.Fly.SafetyPropertyTest do
  @moduledoc """
  Property-based tests for the Fly safety layer. Hand-rolled tests in
  `safety_test.exs` cover specific known cases; these generate random
  inputs to flush out regex-edge-case bugs the static tests can't
  anticipate.
  """
  use ExUnit.Case, async: true
  use ExUnitProperties

  alias GBrain.Infra.Adapters.Fly.Safety

  @control_plane_apps ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime gbrain-production-runtime)

  property "app_name!/1 always produces a name that passes assert_safe!" do
    check all(machine_id <- positive_integer()) do
      name = Safety.app_name!(machine_id)
      assert Safety.assert_safe!(name) == name
      assert name == "gbrain-app-#{machine_id}"
    end
  end

  property "machine_name!/1 always produces a name that passes assert_safe_machine_name!" do
    check all(machine_id <- positive_integer()) do
      name = Safety.machine_name!(machine_id)
      assert Safety.assert_safe_machine_name!(name) == name
      assert name == "gbrain-machine-#{machine_id}"
    end
  end

  property "machine_id_from_app! round-trips with app_name!" do
    check all(machine_id <- positive_integer()) do
      name = Safety.app_name!(machine_id)
      assert Safety.machine_id_from_app!(name) == machine_id
    end
  end

  property "assert_safe! REJECTS every control-plane name" do
    check all(name <- member_of(@control_plane_apps)) do
      assert_raise RuntimeError, fn -> Safety.assert_safe!(name) end
    end
  end

  property "assert_safe! REJECTS arbitrary garbage strings" do
    check all(
            garbage <- string(:printable),
            not Regex.match?(~r/^gbrain-app-\d+$/, garbage)
          ) do
      assert_raise RuntimeError, fn -> Safety.assert_safe!(garbage) end
    end
  end

  property "assert_belongs_to_machine!/2 raises unless name matches machine_name!(machine_id)" do
    check all(
            machine_id <- positive_integer(),
            offset <- positive_integer()
          ) do
      other_id = machine_id + offset
      mine = Safety.machine_name!(machine_id)
      not_mine = Safety.machine_name!(other_id)

      assert Safety.assert_belongs_to_machine!(%{"name" => mine}, machine_id) == :ok

      assert_raise RuntimeError, fn ->
        Safety.assert_belongs_to_machine!(%{"name" => not_mine}, machine_id)
      end
    end
  end
end
