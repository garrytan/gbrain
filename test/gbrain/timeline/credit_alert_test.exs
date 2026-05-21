defmodule GBrain.Timeline.CreditAlertTest do
  @moduledoc """
  State-machine changeset tests for the credit-alert body.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Timeline
  alias GBrain.Timeline.CreditAlert

  setup do
    brain = harness_fixture(org_fixture())
    {:ok, brain: brain}
  end

  describe "resolve_changeset/1" do
    test "flips state to :resolved with timestamp", %{brain: brain} do
      {:ok, event} = Timeline.create_credit_alert(brain, %{level: :exhausted})

      cs = CreditAlert.resolve_changeset(event.body)
      assert {:ok, updated} = Repo.update(cs)

      assert updated.state == :resolved
      assert updated.resolved_at
    end
  end

  describe "create_changeset/1" do
    test "requires :level", %{} do
      cs = CreditAlert.create_changeset(%{})
      refute cs.valid?
      assert cs.errors[:level]
    end
  end
end
