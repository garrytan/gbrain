defmodule GBrain.WipeTest do
  @moduledoc """
  End-to-end-ish coverage for the bulk wipe entry point. `io:` is
  redirected to a list to assert progress lines without printing.
  """

  use GBrain.DataCase, async: false

  alias GBrain.Wipe

  import GBrain.TestHelpers

  defp capture_io_sink do
    parent = self()
    {parent, fn line -> send(parent, {:io, line}) end}
  end

  defp drain_io({parent, _sink}) do
    drain([], parent)
  end

  defp drain(acc, parent) do
    receive do
      {:io, line} -> drain([line | acc], parent)
    after
      0 -> Enum.reverse(acc)
    end
  end

  describe "run/1" do
    test "empty fleet → ok=0 failed=[]" do
      {_p, io} = capture_io_sink()
      result = Wipe.run(io: io)

      assert result == %{ok: 0, failed: [], reconcile: []}
    end

    test "deletes every harness and counts successes" do
      org_a = org_fixture()
      org_b = org_fixture()
      _h1 = harness_fixture(org_a, name: "First")
      _h2 = harness_fixture(org_b, name: "Second")

      {p, sink} = capture_io_sink()
      result = Wipe.run(io: sink, skip_stripe: true)

      assert result.ok == 2
      assert result.failed == []

      lines = drain_io({p, sink})
      summary = Enum.join(lines, "\n")
      assert summary =~ "Wipe plan"
      assert summary =~ "harnesses=2"
      assert summary =~ "Wipe summary: ok=2 failed=0"
    end

    test "reconcile: true triggers Machines.reconcile_orphans (Docker → no orphans)" do
      org = org_fixture()
      _h = harness_fixture(org)

      {p, sink} = capture_io_sink()
      result = Wipe.run(io: sink, skip_stripe: true, reconcile: true)

      # Docker adapter's audit_drift returns :not_applicable, so the
      # reconcile_orphans wrapper returns []; the wipe should land
      # cleanly with an empty reconcile bucket.
      assert result.reconcile == []

      lines = drain_io({p, sink}) |> Enum.join("\n")
      assert lines =~ "Reconcile: no orphans."
    end

    test "reconcile: false (default) skips the reconcile call entirely" do
      org = org_fixture()
      _h = harness_fixture(org)

      {p, sink} = capture_io_sink()
      _result = Wipe.run(io: sink, skip_stripe: true)

      lines = drain_io({p, sink}) |> Enum.join("\n")
      refute lines =~ "Reconcile"
    end
  end
end
