defmodule GBrainWeb.HarnessComponentsTest do
  use ExUnit.Case, async: true

  alias GBrain.Harnesses.Machine
  alias GBrainWeb.HarnessComponents

  describe "status_kind/1 totality" do
    @derived_only [:no_machine, :unreachable]

    test "covers every atom derive_status/1 can return" do
      universe = Enum.uniq(Machine.statuses() ++ @derived_only)

      uncovered =
        Enum.reject(universe, fn status ->
          try do
            HarnessComponents.status_kind(status) in [:ready, :building, :silent, :terminal]
          rescue
            FunctionClauseError -> false
          end
        end)

      assert uncovered == [],
             """
             status_kind/1 missing clauses for: #{inspect(uncovered)}.
             A LiveView pattern-matching on status_kind/1 will crash for these atoms.
             Add clauses to lib/gbrain_web/components/brain.ex.
             """
    end

    test "covers every label and dot class" do
      universe = Enum.uniq(Machine.statuses() ++ @derived_only)

      for status <- universe do
        assert is_binary(HarnessComponents.status_label(status)),
               "missing status_label/1 clause for #{inspect(status)}"

        assert is_binary(HarnessComponents.status_dot_class(status)),
               "missing status_dot_class/1 clause for #{inspect(status)}"
      end
    end
  end
end
