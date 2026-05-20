defmodule GBrain.Workers.DeleteHarnessTest do
  @moduledoc """
  Worker perform/1 surface — the enqueue path is already covered via
  harnesses_test.exs. Here we pin what the worker does once Oban
  pulls the job:

    - Harness still present → calls Harnesses.delete + maps :ok / error
    - Harness already gone (Harnesses.get returns nil) → :ok (so
      Oban doesn't retry forever)
  """

  use GBrain.DataCase, async: false

  alias GBrain.Workers.DeleteHarness

  import GBrain.TestHelpers

  describe "perform/1" do
    test "no-op + :ok when the harness id doesn't resolve (already gone)" do
      # Use an id no fixture would have generated; the worker should
      # short-circuit so Oban marks the job complete.
      job = %Oban.Job{args: %{"harness_id" => -1, "confirmed_by_user_id" => nil}}
      assert :ok = DeleteHarness.perform(job)
    end

    test "delegates to Harnesses.delete when the harness exists" do
      harness = harness_fixture(org_fixture())
      job = %Oban.Job{args: %{"harness_id" => harness.id, "confirmed_by_user_id" => nil}}

      # Harnesses.delete handles the no-machine path cleanly (returns :ok).
      assert :ok = DeleteHarness.perform(job)

      # Row is gone — the soft-delete cascade ran.
      refute GBrain.Repo.get(GBrain.Harnesses.Harness, harness.id)
    end
  end
end
