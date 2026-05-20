defmodule GBrain.Workers.DeleteOrgTest do
  @moduledoc """
  Coverage for the org-teardown Oban worker. Snooze + retry semantics
  are the load-bearing part of this module — pin them.
  """

  use GBrain.DataCase, async: false

  alias GBrain.Workers.DeleteOrg
  alias GBrain.Orgs.Org

  import GBrain.TestHelpers

  describe "perform/1" do
    test ":ok when the org id doesn't resolve (already deleted)" do
      job = %Oban.Job{
        args: %{"org_id" => -1, "confirmed_by_user_id" => nil},
        attempt: 1
      }

      assert :ok = DeleteOrg.perform(job)
    end

    test ":ok when the org has no harnesses (immediate delete succeeds)" do
      org = org_fixture()
      {:ok, %Org{}} = GBrain.Orgs.mark_deleting(org)

      job = %Oban.Job{
        args: %{"org_id" => org.id, "confirmed_by_user_id" => nil},
        attempt: 1
      }

      assert :ok = DeleteOrg.perform(job)
      refute GBrain.Repo.get(Org, org.id)
    end

    test "snoozes when harnesses are still present (cascade not done)" do
      org = org_fixture()
      _h = harness_fixture(org)
      {:ok, %Org{}} = GBrain.Orgs.mark_deleting(org)

      job = %Oban.Job{
        args: %{"org_id" => org.id, "confirmed_by_user_id" => nil},
        attempt: 1
      }

      # The cascade-not-done path is `:brains_remaining` → {:snooze, 15}.
      # Oban will re-enqueue after 15s; this is the contract that
      # keeps the worker waiting for per-harness delete jobs.
      assert {:snooze, 15} = DeleteOrg.perform(job)
    end

    test "gives up after 60 attempts with an explicit error (operator hand-off)" do
      org = org_fixture()
      _h = harness_fixture(org)
      {:ok, %Org{}} = GBrain.Orgs.mark_deleting(org)

      job = %Oban.Job{
        args: %{"org_id" => org.id, "confirmed_by_user_id" => nil},
        attempt: 60
      }

      assert {:error, msg} = DeleteOrg.perform(job)
      assert msg =~ "brains still remaining"
      assert msg =~ "60"
    end
  end
end
